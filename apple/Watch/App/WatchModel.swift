import Foundation
import Observation
import SpringbudKit
import WatchKit

/// The watch app's state. Recordings go straight to the server over Wi-Fi or cellular; when
/// that fails they are handed to the iPhone (WatchConnectivity), which sends them on. Either
/// way the recording stays in the watch's outbox until the server or the iPhone has it.
@MainActor
@Observable
final class WatchModel {
    static let shared = WatchModel()

    let recorder = Recorder()
    let credentials: CredentialStore
    let outbox: Outbox

    private(set) var paired: PairedServer?
    private(set) var notes: [Note] = []
    private(set) var outboxItems: [OutboxItem] = []
    private(set) var lastClipID: String?
    private(set) var waitingForPhone = false
    var errorMessage: String?
    private(set) var demo: WatchDemoScreen?

    @ObservationIgnored private var pumping = false
    @ObservationIgnored private var pollTask: Task<Void, Never>?

    private init() {
        credentials = CredentialStore(secrets: KeychainSecretStore(), defaultsSuite: AppConfig.appGroup)
        let base = AppConfig.appGroup.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }
            ?? URL.applicationSupportDirectory
        outbox = Outbox(directory: base.appending(path: "Outbox"))
        demo = WatchDemoScreen.fromLaunchArguments()
        if let demo {
            WatchDemo.apply(demo, to: self)
            return
        }
        paired = credentials.state
        recorder.onEvent = { [weak self] event in self?.handle(event) }
        Task { [weak self, outbox] in
            for await items in await outbox.updates() {
                self?.outboxItems = items
            }
        }
    }

    var timeline: [TimelineEntry] { Timeline.merge(outbox: outboxItems, notes: notes) }

    var lastEntry: TimelineEntry? {
        guard let lastClipID else { return nil }
        return timeline.first { $0.local?.id == lastClipID || $0.id == lastClipID }
    }

    func entry(_ id: String) -> TimelineEntry? {
        timeline.first { $0.id == id || $0.local?.id == id }
    }

    var client: APIClient? { credentials.client(userAgent: "Springbud-watchOS") }

    // MARK: Pairing (from the iPhone)

    /// Takes the server and token the iPhone sent. A nil token unpairs.
    func receiveCredentials(serverURL: URL?, token: String?, deviceID: String?) {
        guard demo == nil else { return }
        waitingForPhone = false
        if let serverURL, let token {
            if credentials.serverURL == serverURL, credentials.token == token { return }
            try? credentials.save(serverURL: serverURL, token: token, deviceID: deviceID, deviceName: nil, isAdmin: false)
            paired = credentials.state
            Task {
                try? await outbox.resumeAfterPairing()
                await pump()
                await refresh()
            }
        } else if paired != nil {
            credentials.clear()
            paired = nil
            notes = []
        }
    }

    func askPhoneForCredentials() {
        waitingForPhone = true
        PhoneLink.shared.requestCredentials()
    }

    // MARK: Recording

    func toggleRecording() {
        if recorder.isRecording {
            recorder.stop()
        } else {
            Task { await startRecording() }
        }
    }

    func startRecording() async {
        guard demo == nil, !recorder.isRecording, paired != nil else { return }
        errorMessage = nil
        do {
            try await recorder.start()
        } catch Recorder.RecorderError.permissionDenied {
            errorMessage = String(localized: "Allow the microphone in the Watch app on your iPhone.")
            WKInterfaceDevice.current().play(.failure)
        } catch {
            errorMessage = String(localized: "Recording couldn't start.")
            WKInterfaceDevice.current().play(.failure)
        }
    }

    private func handle(_ event: Recorder.Event) {
        switch event {
        case .started:
            WKInterfaceDevice.current().play(.start)
        case .nearLimit:
            WKInterfaceDevice.current().play(.notification)
        case let .finished(clip):
            WKInterfaceDevice.current().play(.stop)
            Task { await keep(clip) }
        case .discarded:
            WKInterfaceDevice.current().play(.retry)
        case .speechStarted:
            break
        }
    }

    private func keep(_ clip: Recorder.Clip) async {
        do {
            let item = try await outbox.enqueue(
                audio: clip.url,
                durationMs: Int(clip.duration * 1000),
                language: Locale.preferredLanguages.first?.hasPrefix("sv") == true ? "sv" : nil,
                source: .watch
            )
            lastClipID = item.id
            await pump()
        } catch {
            errorMessage = String(localized: "The recording couldn't be saved.")
        }
    }

    // MARK: Sending

    /// Sends everything that is due: to the server first, to the iPhone when the server can't
    /// be reached from the watch.
    func pump() async {
        guard demo == nil, !pumping else { return }
        pumping = true
        defer { pumping = false }
        try? await outbox.recoverInterrupted(stillInFlight: PhoneLink.shared.relayingIDs())
        while let item = try? await outbox.claimDue(limit: 1).first {
            let audioURL = await outbox.audioURL(for: item.id)
            var outcome: UploadOutcome = .retryable(reason: "Not paired", retryAfter: nil)
            if let client {
                outcome = await DirectUploader(client: client).upload(item, audioURL: audioURL)
            }
            if case .retryable = outcome, let audioURL, PhoneLink.shared.canRelay {
                // The item stays "uploading" until the iPhone has the file.
                PhoneLink.shared.relay(item, file: audioURL)
                continue
            }
            await finish(item.id, outcome)
            if case .unauthorized = outcome {
                askPhoneForCredentials()
                break
            }
            if case .retryable = outcome { break }
        }
        schedulePoll()
    }

    func finish(_ id: String, _ outcome: UploadOutcome) async {
        try? await outbox.complete(id, outcome: outcome)
        switch outcome {
        case let .accepted(_, note):
            if let note { Timeline.upsert(note, into: &notes) }
            if id == lastClipID { WKInterfaceDevice.current().play(.success) }
        case .relayed:
            if id == lastClipID { WKInterfaceDevice.current().play(.success) }
        case .rejected:
            if id == lastClipID { WKInterfaceDevice.current().play(.failure) }
        case .retryable, .unauthorized:
            break
        }
    }

    func retryNow() {
        Task {
            try? await outbox.retryAllNow()
            await pump()
        }
    }

    // MARK: Server notes

    func refresh() async {
        guard demo == nil, let client else { return }
        if let page = try? await client.notes(limit: 30) {
            for note in page.notes { Timeline.upsert(note, into: &notes) }
        }
        try? await outbox.prune()
    }

    func perform(_ action: APIClient.NoteAction, on id: String) async {
        guard let client else { return }
        do {
            let note = try await client.perform(action, note: id)
            Timeline.upsert(note, into: &notes)
            WKInterfaceDevice.current().play(.success)
        } catch {
            errorMessage = String(localized: "That didn't work. Try again.")
            WKInterfaceDevice.current().play(.failure)
        }
    }

    /// While a note is on its way or being worked on, check every few seconds (only while the
    /// app is open; there is no stream on the watch).
    private func schedulePoll() {
        pollTask?.cancel()
        let busy = timeline.prefix(5).contains { !$0.status.isFinal && $0.status != .needsApproval && $0.status != .queued }
        guard busy else { return }
        pollTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled, let self else { return }
            await self.refresh()
            self.schedulePoll()
        }
    }

    func becameActive() {
        guard demo == nil else { return }
        paired = credentials.state
        if paired == nil {
            askPhoneForCredentials()
            return
        }
        Task {
            await pump()
            await refresh()
            schedulePoll()
        }
    }

    func becameInactive() {
        pollTask?.cancel()
    }

    func open(_ link: DeepLink) {
        if case .record = link { Task { await startRecording() } }
    }

    // MARK: Demo

    func setDemoState(paired: PairedServer?, notes: [Note], outbox: [OutboxItem], lastClipID: String?) {
        self.paired = paired
        self.notes = notes
        self.outboxItems = outbox
        self.lastClipID = lastClipID
    }
}
