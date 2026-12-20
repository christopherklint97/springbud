import Foundation

/// A recording (or typed note) waiting for the server, kept on the device until the server
/// acknowledges it. The id doubles as the idempotency key, so a retry after a lost response
/// never creates a second note.
public struct OutboxItem: Codable, Sendable, Identifiable, Equatable {
    public enum State: String, Codable, Sendable {
        /// Waiting to be uploaded (first try, or a retry at `nextAttemptAt`).
        case pending
        /// An upload is in flight.
        case uploading
        /// The server has it (`serverNoteID`); the audio is gone from the device.
        case sent
        /// Handed to the paired iPhone (watch only); the iPhone uploads it.
        case relayed
        /// The server refused it for good (e.g. too long). Kept so the user can see and delete it.
        case rejected
    }

    public enum Source: String, Codable, Sendable {
        case phone, watch, siri
    }

    public let id: String
    public var createdAt: Date
    public var source: Source
    /// File name inside the outbox directory.
    public var audioFile: String?
    public var durationMs: Int?
    public var transcript: String?
    public var language: String?
    public var target: String?
    public var state: State
    public var attempts: Int
    public var nextAttemptAt: Date?
    public var lastError: String?
    public var firstFailureAt: Date?
    public var serverNoteID: String?
    public var sentAt: Date?

    public init(
        id: String = UUID().uuidString.lowercased(),
        createdAt: Date,
        source: Source,
        audioFile: String? = nil,
        durationMs: Int? = nil,
        transcript: String? = nil,
        language: String? = nil,
        target: String? = nil
    ) {
        self.id = id
        self.createdAt = createdAt
        self.source = source
        self.audioFile = audioFile
        self.durationMs = durationMs
        self.transcript = transcript
        self.language = language
        self.target = target
        self.state = .pending
        self.attempts = 0
    }

    /// Still the device's responsibility: not yet acknowledged by the server or the iPhone.
    public var isOutstanding: Bool { state == .pending || state == .uploading }
}

/// What happened to one upload attempt.
public enum UploadOutcome: Sendable, Equatable {
    /// 2xx: the server has the note (new, or a duplicate of an earlier attempt).
    case accepted(noteID: String?, note: Note?)
    /// Network error, timeout, 408/425/429 or 5xx: try again later.
    case retryable(reason: String, retryAfter: TimeInterval?)
    /// Any other 4xx: the server will never take this request.
    case rejected(reason: String)
    /// 401: the token is gone. Keep the note and wait for pairing.
    case unauthorized
    /// The iPhone took the file (watch relay).
    case relayed

    /// Classifies a finished HTTP exchange for `POST /v1/notes`.
    public static func classify(status: Int, body: Data, retryAfter: String? = nil) -> UploadOutcome {
        switch status {
        case 200..<300:
            let note = try? JSONCoding.decoder().decode(Note.self, from: body)
            return .accepted(noteID: note?.id, note: note)
        case 401:
            return .unauthorized
        case 408, 425, 429, 500...599:
            let problem = try? JSONCoding.decoder().decode(ProblemBody.self, from: body)
            return .retryable(
                reason: problem?.message ?? "HTTP \(status)",
                retryAfter: retryAfter.flatMap { TimeInterval($0.trimmingCharacters(in: .whitespaces)) }
            )
        default:
            let problem = try? JSONCoding.decoder().decode(ProblemBody.self, from: body)
            return .rejected(reason: problem?.message ?? "HTTP \(status)")
        }
    }

    public static func classify(error: any Error) -> UploadOutcome {
        .retryable(reason: (error as NSError).localizedDescription, retryAfter: nil)
    }
}

/// Exponential backoff with jitter. Uploads never give up on their own: the audio stays until
/// the server has it or the user deletes it.
public struct RetryPolicy: Sendable, Equatable {
    public var base: TimeInterval
    public var factor: Double
    public var maxDelay: TimeInterval
    /// 0…1: the delay is drawn from `[delay * (1 - jitter), delay]`.
    public var jitter: Double

    public init(base: TimeInterval = 5, factor: Double = 2, maxDelay: TimeInterval = 15 * 60, jitter: Double = 0.2) {
        self.base = base
        self.factor = factor
        self.maxDelay = maxDelay
        self.jitter = jitter
    }

    public static let standard = RetryPolicy()

    /// The delay before attempt `attempt + 1`, after `attempt` failures (1-based).
    public func delay(afterFailures attempt: Int, random: Double = Double.random(in: 0...1)) -> TimeInterval {
        let exponent = Double(max(attempt - 1, 0))
        let raw = min(base * pow(factor, min(exponent, 30)), maxDelay)
        return raw * (1 - jitter * min(max(random, 0), 1))
    }
}

/// The persistent upload queue: a directory with the audio files and one JSON index.
///
/// The outbox only keeps state; an uploader (background `URLSession` on the iPhone, a direct
/// request or WatchConnectivity on the watch) takes due items with `claimDue` and reports back
/// with `complete`. Every change is written to disk before the call returns.
public actor Outbox {
    public nonisolated let directory: URL
    private let policy: RetryPolicy
    private let now: @Sendable () -> Date
    private let random: @Sendable () -> Double
    private var items: [OutboxItem] = []
    private var loaded = false
    private var observers: [UUID: AsyncStream<[OutboxItem]>.Continuation] = [:]
    /// Set by a 401; cleared by the next accepted upload or `resumeAfterPairing`.
    public private(set) var needsPairing = false
    /// How long `sent` items are kept (to show "sent" before the server list has the note).
    public var keepSent: TimeInterval = 24 * 3600

    public init(
        directory: URL,
        policy: RetryPolicy = .standard,
        now: @escaping @Sendable () -> Date = { Date() },
        random: @escaping @Sendable () -> Double = { Double.random(in: 0...1) }
    ) {
        self.directory = directory
        self.policy = policy
        self.now = now
        self.random = random
    }

    private var indexURL: URL { directory.appending(path: "outbox.json") }

    // MARK: Loading and saving

    private func ensureLoaded() {
        guard !loaded else { return }
        loaded = true
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        if let data = try? Data(contentsOf: indexURL),
           let decoded = try? JSONCoding.decoder().decode([OutboxItem].self, from: data)
        {
            items = decoded
        }
    }

    private func save() throws {
        let data = try JSONCoding.encoder().encode(items)
        try data.write(to: indexURL, options: [.atomic])
        let snapshot = items
        for c in observers.values { c.yield(snapshot) }
    }

    /// Every change to the items, starting with the current list.
    public func updates() -> AsyncStream<[OutboxItem]> {
        ensureLoaded()
        let id = UUID()
        let (stream, continuation) = AsyncStream<[OutboxItem]>.makeStream(bufferingPolicy: .bufferingNewest(1))
        continuation.yield(items)
        observers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { await self?.removeObserver(id) }
        }
        return stream
    }

    private func removeObserver(_ id: UUID) {
        observers[id] = nil
    }

    // MARK: Reading

    public func all() -> [OutboxItem] {
        ensureLoaded()
        return items
    }

    public func item(_ id: String) -> OutboxItem? {
        ensureLoaded()
        return items.first { $0.id == id }
    }

    public func audioURL(for id: String) -> URL? {
        guard let file = item(id)?.audioFile else { return nil }
        return directory.appending(path: file)
    }

    /// Items not yet acknowledged.
    public func outstandingCount() -> Int {
        ensureLoaded()
        return items.filter(\.isOutstanding).count
    }

    /// The earliest time a pending item is due, for scheduling the next drain.
    public func nextDueDate() -> Date? {
        ensureLoaded()
        return items.filter { $0.state == .pending }.map { $0.nextAttemptAt ?? $0.createdAt }.min()
    }

    // MARK: Adding

    /// Adds a recording. The audio file is moved into the outbox first, so it survives the app
    /// being killed before the upload.
    @discardableResult
    public func enqueue(
        id: String = UUID().uuidString.lowercased(),
        audio: URL?,
        durationMs: Int?,
        transcript: String? = nil,
        language: String? = nil,
        target: String? = nil,
        source: OutboxItem.Source,
        createdAt: Date? = nil
    ) throws -> OutboxItem {
        ensureLoaded()
        if let existing = items.first(where: { $0.id == id }) {
            // The same recording arriving twice (e.g. a repeated watch transfer).
            if let audio, audio.standardizedFileURL != directory.appending(path: existing.audioFile ?? "").standardizedFileURL {
                try? FileManager.default.removeItem(at: audio)
            }
            return existing
        }
        var fileName: String?
        if let audio {
            let ext = audio.pathExtension.isEmpty ? "m4a" : audio.pathExtension
            let name = "\(id).\(ext)"
            let dest = directory.appending(path: name)
            try? FileManager.default.removeItem(at: dest)
            try FileManager.default.moveItem(at: audio, to: dest)
            Self.protect(dest)
            fileName = name
        }
        let item = OutboxItem(
            id: id,
            createdAt: createdAt ?? now(),
            source: source,
            audioFile: fileName,
            durationMs: durationMs,
            transcript: transcript,
            language: language,
            target: target
        )
        items.append(item)
        try save()
        return item
    }

    /// Adds a transcript (on-device speech-to-text) to a pending item before it is uploaded.
    public func setTranscript(_ transcript: String?, language: String?, for id: String) throws {
        ensureLoaded()
        guard let i = items.firstIndex(where: { $0.id == id }), items[i].state == .pending else { return }
        items[i].transcript = transcript
        items[i].language = language ?? items[i].language
        try save()
    }

    // MARK: Uploading

    /// Marks up to `limit` items due by `until` (default: now) as uploading and returns them.
    /// An uploader that can start a request later (a background `URLSession` task with an
    /// `earliestBeginDate`) claims with a later `until` and honours each item's `nextAttemptAt`.
    public func claimDue(limit: Int = 4, until: Date? = nil) throws -> [OutboxItem] {
        ensureLoaded()
        let t = until ?? now()
        var claimed: [OutboxItem] = []
        for i in items.indices where claimed.count < limit {
            guard items[i].state == .pending, (items[i].nextAttemptAt ?? .distantPast) <= t else { continue }
            items[i].state = .uploading
            items[i].attempts += 1
            claimed.append(items[i])
        }
        if !claimed.isEmpty { try save() }
        return claimed
    }

    /// Records an attempt's outcome.
    public func complete(_ id: String, outcome: UploadOutcome) throws {
        ensureLoaded()
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        let t = now()
        switch outcome {
        case let .accepted(noteID, _):
            items[i].state = .sent
            items[i].serverNoteID = noteID
            items[i].sentAt = t
            items[i].lastError = nil
            items[i].nextAttemptAt = nil
            deleteAudio(at: i)
            needsPairing = false
        case .relayed:
            items[i].state = .relayed
            items[i].sentAt = t
            items[i].lastError = nil
            deleteAudio(at: i)
        case let .retryable(reason, retryAfter):
            let delay = max(policy.delay(afterFailures: max(items[i].attempts, 1), random: random()), retryAfter ?? 0)
            items[i].state = .pending
            items[i].lastError = reason
            items[i].firstFailureAt = items[i].firstFailureAt ?? t
            items[i].nextAttemptAt = t.addingTimeInterval(delay)
        case .unauthorized:
            items[i].state = .pending
            items[i].lastError = "unauthorized"
            items[i].firstFailureAt = items[i].firstFailureAt ?? t
            // Wait for pairing; `resumeAfterPairing` makes everything due again.
            items[i].nextAttemptAt = t.addingTimeInterval(policy.maxDelay)
            needsPairing = true
        case let .rejected(reason):
            items[i].state = .rejected
            items[i].lastError = reason
            items[i].nextAttemptAt = nil
        }
        try save()
    }

    /// Items that were in flight when the app died go back to pending, unless the uploader still
    /// has them (`inFlight`, e.g. tasks a background `URLSession` is still running).
    public func recoverInterrupted(stillInFlight inFlight: Set<String> = []) throws {
        ensureLoaded()
        var changed = false
        for i in items.indices where items[i].state == .uploading && !inFlight.contains(items[i].id) {
            items[i].state = .pending
            items[i].nextAttemptAt = nil
            changed = true
        }
        if changed { try save() }
    }

    /// Makes every pending item due now (the user tapped "Retry now", the network came back,
    /// or the device was paired again).
    public func retryAllNow() throws {
        ensureLoaded()
        for i in items.indices where items[i].state == .pending { items[i].nextAttemptAt = nil }
        try save()
    }

    public func resumeAfterPairing() throws {
        needsPairing = false
        try retryAllNow()
    }

    /// Puts a rejected item back in the queue (the user asked to try again).
    public func requeue(_ id: String) throws {
        ensureLoaded()
        guard let i = items.firstIndex(where: { $0.id == id }), items[i].state == .rejected else { return }
        items[i].state = .pending
        items[i].nextAttemptAt = nil
        try save()
    }

    public func remove(_ id: String) throws {
        ensureLoaded()
        guard let i = items.firstIndex(where: { $0.id == id }) else { return }
        deleteAudio(at: i)
        items.remove(at: i)
        try save()
    }

    /// Drops acknowledged items older than `keepSent`, and deletes audio files nothing refers to.
    public func prune() throws {
        ensureLoaded()
        let cutoff = now().addingTimeInterval(-keepSent)
        let before = items.count
        items.removeAll { ($0.state == .sent || $0.state == .relayed) && ($0.sentAt ?? $0.createdAt) < cutoff }
        let referenced = Set(items.compactMap(\.audioFile))
        if let files = try? FileManager.default.contentsOfDirectory(atPath: directory.path()) {
            for f in files where f != "outbox.json" && !f.hasPrefix(".") && !referenced.contains(f) {
                try? FileManager.default.removeItem(at: directory.appending(path: f))
            }
        }
        if items.count != before { try save() }
    }

    private func deleteAudio(at i: Int) {
        if let file = items[i].audioFile {
            try? FileManager.default.removeItem(at: directory.appending(path: file))
        }
        items[i].audioFile = nil
    }

    private static func protect(_ url: URL) {
        #if os(iOS) || os(watchOS)
        // Readable after the first unlock, so uploads can run from the background or the lock
        // screen.
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: url.path()
        )
        #endif
    }
}
