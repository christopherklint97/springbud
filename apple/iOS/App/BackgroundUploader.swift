import Foundation
import SpringbudKit
import Synchronization

/// Uploads the outbox with a background `URLSession`: uploads continue while the app is
/// suspended or after it is killed, wait for a connection by themselves, and retries are
/// scheduled with `earliestBeginDate`, so an offline note goes out as soon as the iPhone is back
/// online even if the app isn't running.
final class BackgroundUploader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    static let identifier = (Bundle.main.bundleIdentifier ?? "springbud") + ".uploads"

    private let outbox: Outbox
    private let client: @Sendable () -> APIClient?
    private let onOutcome: @Sendable (String, UploadOutcome) async -> Void
    private let onEventsFinished: @Sendable () -> Void
    private let bodies: URL
    private let buffers = Mutex<[Int: Data]>([:])
    private let pumping = Mutex<(running: Bool, again: Bool)>((false, false))
    private var _session: URLSession?
    private let sessionLock = NSLock()

    init(
        outbox: Outbox,
        client: @escaping @Sendable () -> APIClient?,
        onOutcome: @escaping @Sendable (String, UploadOutcome) async -> Void,
        onEventsFinished: @escaping @Sendable () -> Void
    ) {
        self.outbox = outbox
        self.client = client
        self.onOutcome = onOutcome
        self.onEventsFinished = onEventsFinished
        bodies = URL.cachesDirectory.appending(path: "upload-bodies")
        super.init()
        try? FileManager.default.createDirectory(at: bodies, withIntermediateDirectories: true)
    }

    var session: URLSession {
        sessionLock.withLock {
            if let _session { return _session }
            let config = URLSessionConfiguration.background(withIdentifier: Self.identifier)
            config.isDiscretionary = false
            config.sessionSendsLaunchEvents = true
            config.allowsCellularAccess = true
            config.timeoutIntervalForResource = 24 * 3600
            let s = URLSession(configuration: config, delegate: self, delegateQueue: nil)
            _session = s
            return s
        }
    }

    /// Starts every pending item (due now or later). Safe to call often: calls made while a pump
    /// runs are folded into one more pass.
    func pump() async {
        let first = pumping.withLock { state -> Bool in
            if state.running { state.again = true; return false }
            state.running = true
            return true
        }
        guard first else { return }
        repeat {
            await pumpOnce()
        } while pumping.withLock { state -> Bool in
            if state.again { state.again = false; return true }
            state.running = false
            return false
        }
    }

    private func pumpOnce() async {
        guard let client = client(), await !outbox.needsPairing else { return }
        let tasks = await session.allTasks
        let inFlight = Set(tasks.compactMap(\.taskDescription))
        try? await outbox.recoverInterrupted(stillInFlight: inFlight)
        guard let claimed = try? await outbox.claimDue(limit: 20, until: .distantFuture) else { return }
        for item in claimed {
            await start(item, client: client)
        }
    }

    private func start(_ item: OutboxItem, client: APIClient) async {
        var audio: Data?
        if let url = await outbox.audioURL(for: item.id) {
            audio = try? Data(contentsOf: url)
            if audio == nil {
                await finish(item.id, .rejected(reason: "The recording file is missing."))
                return
            }
        }
        let form = NoteUploadBody.make(for: item, audio: audio)
        let bodyURL = bodies.appending(path: "\(item.id).body")
        do {
            try form.encoded().write(to: bodyURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            await finish(item.id, .retryable(reason: error.localizedDescription, retryAfter: nil))
            return
        }
        let request = client.noteUploadRequest(idempotencyKey: item.id, boundary: form.boundary)
        let task = session.uploadTask(with: request, fromFile: bodyURL)
        task.taskDescription = item.id
        if let next = item.nextAttemptAt, next > Date() { task.earliestBeginDate = next }
        task.resume()
    }

    private func finish(_ id: String, _ outcome: UploadOutcome) async {
        try? await outbox.complete(id, outcome: outcome)
        try? FileManager.default.removeItem(at: bodies.appending(path: "\(id).body"))
        await onOutcome(id, outcome)
        // A retryable failure is rescheduled straight away, with its backoff as the begin date.
        if case .retryable = outcome { await pump() }
    }

    // MARK: URLSessionDataDelegate

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        buffers.withLock { $0[dataTask.taskIdentifier, default: Data()].append(data) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let body = buffers.withLock { $0.removeValue(forKey: task.taskIdentifier) } ?? Data()
        guard let id = task.taskDescription else { return }
        let outcome: UploadOutcome
        if let error {
            if (error as NSError).code == NSURLErrorCancelled { return }
            outcome = UploadOutcome.classify(error: error)
        } else if let http = task.response as? HTTPURLResponse {
            outcome = UploadOutcome.classify(
                status: http.statusCode, body: body,
                retryAfter: http.value(forHTTPHeaderField: "Retry-After")
            )
        } else {
            outcome = .retryable(reason: "No response", retryAfter: nil)
        }
        Task { await self.finish(id, outcome) }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        onEventsFinished()
    }

    /// Starts every waiting upload now instead of at its scheduled retry (the user tapped
    /// "Send now", or the device was paired again and old tasks carry the old token).
    func retryNow() async {
        let tasks = await session.allTasks
        var cancelled: Set<String> = []
        for task in tasks where task.state == .suspended || (task.earliestBeginDate ?? .distantPast) > Date() {
            if let id = task.taskDescription { cancelled.insert(id) }
            task.cancel()
        }
        let inFlight = Set(tasks.compactMap(\.taskDescription)).subtracting(cancelled)
        try? await outbox.recoverInterrupted(stillInFlight: inFlight)
        try? await outbox.retryAllNow()
        await pump()
    }

    /// Cancels everything (unpairing).
    func cancelAll() async {
        for task in await session.allTasks { task.cancel() }
    }
}
