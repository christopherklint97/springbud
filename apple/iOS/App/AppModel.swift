import Foundation
import Observation
import SpringbudKit
import SwiftUI
import UIKit

/// The app's state: pairing, the recorder, the outbox and the server's notes.
@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    enum Tab: Hashable { case talk, history, settings }
    enum SettingsRoute: Hashable { case connections, privacy, transcription }

    /// Where a recording was started from.
    enum Origin: Sendable { case app, intent }

    let settings = AppSettings()
    let recorder = Recorder()
    let credentials: CredentialStore
    let outbox: Outbox
    @ObservationIgnored private(set) var uploader: BackgroundUploader!

    private(set) var paired: PairedServer?
    private(set) var notes: [Note] = []
    private(set) var outboxItems: [OutboxItem] = []
    private(set) var needsPairing = false
    /// The outbox id of the latest recording made here, to show its progress on the Talk tab.
    private(set) var lastClipID: String?
    /// True between the end of a recording and its upload being queued (transcription).
    private(set) var processing = false
    var tab: Tab = .talk
    var openNoteID: String?
    var settingsPath: [SettingsRoute] = []
    var errorMessage: String?
    /// Set by an intent or a deep link: start recording as soon as the UI is up.
    var pendingRecordStart = false
    /// Screenshot mode (`-SpringbudDemo <screen>`): no network, no microphone.
    private(set) var demo: DemoScreen?

    /// Hooks for the Live Activity (set by `RecordingActivityController`).
    @ObservationIgnored var onRecordingEvent: ((Recorder.Event, Origin) -> Void)?
    @ObservationIgnored var onClipStatus: ((String, DisplayStatus, Note?) -> Void)?
    /// Handed over by the system when it relaunches the app for background upload events.
    @ObservationIgnored var backgroundEventsCompletion: (() -> Void)?

    @ObservationIgnored private var live: LiveUpdates?
    @ObservationIgnored private var outboxWatcher: Task<Void, Never>?
    @ObservationIgnored private var notified: Set<String> = []
    @ObservationIgnored private var origin: Origin = .app
    @ObservationIgnored private var waitingNotified = false

    private init() {
        let group = AppConfig.appGroup
        credentials = CredentialStore(secrets: KeychainSecretStore(), defaultsSuite: group)
        let base = group.flatMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }
            ?? URL.applicationSupportDirectory
        outbox = Outbox(directory: base.appending(path: "Outbox"))
        demo = DemoScreen.fromLaunchArguments()
        if let demo {
            Demo.apply(demo, to: self)
            return
        }
        paired = credentials.state
        let credentials = self.credentials
        uploader = BackgroundUploader(
            outbox: outbox,
            client: { credentials.client() },
            onOutcome: { id, outcome in
                await AppModel.shared.uploadFinished(id, outcome)
            },
            onEventsFinished: {
                Task { @MainActor in
                    AppModel.shared.backgroundEventsCompletion?()
                    AppModel.shared.backgroundEventsCompletion = nil
                }
            }
        )
        recorder.onEvent = { [weak self] event in self?.handle(event) }
        applyRecorderSettings()
        watchOutbox()
    }

    var timeline: [TimelineEntry] {
        Timeline.merge(outbox: outboxItems, notes: notes)
    }

    var lastEntry: TimelineEntry? {
        guard let lastClipID else { return nil }
        return timeline.first { $0.local?.id == lastClipID || $0.id == lastClipID }
    }

    var waitingCount: Int {
        outboxItems.filter(\.isOutstanding).count
    }

    func entry(_ id: String) -> TimelineEntry? {
        timeline.first { $0.id == id || $0.local?.id == id }
    }

    // MARK: Pairing

    func pair(serverURL: URL, code: String) async throws {
        let client = APIClient(baseURL: serverURL, token: nil, userAgent: userAgent)
        let res = try await client.pair(code: code, name: UIDevice.current.model)
        try credentials.save(
            serverURL: serverURL, token: res.token, deviceID: res.device.id,
            deviceName: res.device.name, isAdmin: res.isAdmin ?? false
        )
        paired = credentials.state
        needsPairing = false
        try? await outbox.resumeAfterPairing()
        WatchBridge.shared.sendCredentials()
        await refresh()
        startLive()
        await uploader.retryNow()
    }

    func unpair() async {
        let client = credentials.client(userAgent: userAgent)
        await WatchCredentials.forget(using: client)
        if let client, let id = paired?.deviceID {
            try? await client.revoke(deviceID: id)
        }
        stopLive()
        await uploader.cancelAll()
        credentials.clear()
        paired = nil
        notes = []
        lastClipID = nil
        WatchBridge.shared.sendCredentials()
    }

    var client: APIClient? { credentials.client(userAgent: userAgent) }

    var userAgent: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        return "Springbud-iOS/\(version)"
    }

    // MARK: Recording

    func applyRecorderSettings() {
        var config = SilenceDetector.Config()
        config.silenceWindow = settings.silenceWindow
        recorder.config = config
        recorder.autoStop = settings.autoStop
    }

    func toggleRecording() {
        if recorder.isRecording {
            recorder.stop()
        } else {
            Task { await startRecording(from: .app) }
        }
    }

    func startRecording(from origin: Origin) async {
        guard demo == nil, !recorder.isRecording else { return }
        errorMessage = nil
        self.origin = origin
        applyRecorderSettings()
        do {
            try await recorder.start()
        } catch Recorder.RecorderError.permissionDenied {
            errorMessage = String(localized: "Springbud can't use the microphone. Allow it in Settings → Privacy & Security → Microphone.")
            Haptics.failed()
        } catch {
            errorMessage = String(localized: "Recording couldn't start. Try again.")
            Haptics.failed()
        }
    }

    private func handle(_ event: Recorder.Event) {
        onRecordingEvent?(event, origin)
        switch event {
        case .started:
            Haptics.started()
            UIAccessibility.post(notification: .announcement, argument: String(localized: "Recording"))
        case .speechStarted:
            break
        case .nearLimit:
            Haptics.queued()
        case let .finished(clip):
            Haptics.stopped()
            Task { await self.keep(clip) }
        case let .discarded(reason):
            Haptics.discarded()
            if reason == .noSpeech {
                UIAccessibility.post(notification: .announcement, argument: String(localized: "Nothing heard. Not sent."))
            }
        }
    }

    /// Saves the clip in the outbox, adds an on-device transcript if possible, and uploads it.
    private func keep(_ clip: Recorder.Clip) async {
        let background = UIApplication.shared.beginBackgroundTask(withName: "Send recording")
        defer { UIApplication.shared.endBackgroundTask(background) }
        processing = true
        defer { processing = false }
        do {
            let item = try await outbox.enqueue(
                audio: clip.url,
                durationMs: Int(clip.duration * 1000),
                source: origin == .intent ? .siri : .phone
            )
            lastClipID = item.id
            onClipStatus?(item.id, .sending, nil)
            await transcribe(item.id)
            await uploader.pump()
        } catch {
            errorMessage = String(localized: "The recording couldn't be saved.")
            Haptics.failed()
        }
    }

    /// Adds an on-device transcript to a queued item (also used for recordings from the watch).
    func transcribe(_ id: String) async {
        let locales = settings.transcription.locales
        guard !locales.isEmpty, let url = await outbox.audioURL(for: id) else { return }
        let result = await withTaskGroup(of: OnDeviceTranscription.Result?.self) { group in
            group.addTask { await OnDeviceTranscription.transcribe(url, locales: locales) }
            // Never hold a note back for long: the server can transcribe it.
            group.addTask {
                try? await Task.sleep(for: .seconds(12))
                return nil
            }
            let first = await group.next() ?? nil
            group.cancelAll()
            return first
        }
        if let result {
            try? await outbox.setTranscript(result.text, language: result.language, for: id)
        }
    }

    /// Queues a typed note (Siri, Shortcuts). False when not paired.
    func sendText(_ text: String) async -> Bool {
        guard credentials.state != nil else { return false }
        do {
            try await outbox.enqueue(audio: nil, durationMs: nil, transcript: text, source: .siri)
            await uploader?.pump()
            return true
        } catch {
            return false
        }
    }

    // MARK: Uploads

    private func uploadFinished(_ id: String, _ outcome: UploadOutcome) async {
        outboxItems = await outbox.all()
        needsPairing = await outbox.needsPairing
        switch outcome {
        case let .accepted(_, note):
            if let note { Timeline.upsert(note, into: &notes) }
            if id == lastClipID {
                Haptics.sent()
                UIAccessibility.post(notification: .announcement, argument: String(localized: "Sent"))
            }
            onClipStatus?(id, .sent, note)
            waitingNotified = false
        case .retryable:
            if id == lastClipID { onClipStatus?(id, .queued, nil) }
            notifyIfWaitingLong()
        case .rejected:
            if id == lastClipID { Haptics.failed() }
            onClipStatus?(id, .failed, nil)
        case .unauthorized:
            needsPairing = true
            onClipStatus?(id, .queued, nil)
        case .relayed:
            break
        }
    }

    private func notifyIfWaitingLong() {
        guard !waitingNotified else { return }
        let oldest = outboxItems.filter(\.isOutstanding).compactMap(\.firstFailureAt).min()
        if let oldest, Date().timeIntervalSince(oldest) > 10 * 60 {
            waitingNotified = true
            Notifications.postWaiting(count: waitingCount)
        }
    }

    private func watchOutbox() {
        outboxWatcher = Task { [weak self, outbox] in
            for await items in await outbox.updates() {
                guard let self else { return }
                self.outboxItems = items
                self.publishWidgetSnapshot()
            }
        }
    }

    func retryUploadsNow() {
        Task { await uploader.retryNow() }
    }

    func deleteLocal(_ id: String) {
        Task { try? await outbox.remove(id) }
    }

    func requeue(_ id: String) {
        Task {
            try? await outbox.requeue(id)
            await uploader.pump()
        }
    }

    // MARK: Server notes

    func refresh() async {
        guard demo == nil, let client else { return }
        do {
            let page = try await client.notes(limit: 100)
            for note in page.notes { apply(note, notify: false) }
            needsPairing = false
            if let me = try? await client.me() {
                credentials.setAdmin(me.admin)
                paired = credentials.state
            }
        } catch APIError.unauthorized {
            needsPairing = true
        } catch {}
        try? await outbox.prune()
        publishWidgetSnapshot()
    }

    func startLive() {
        guard demo == nil, let client else { return }
        stopLive()
        let live = LiveUpdates(client: client)
        self.live = live
        Task {
            await live.start { note in
                await MainActor.run { AppModel.shared.apply(note, notify: true) }
            }
        }
    }

    func stopLive() {
        if let live { Task { await live.stop() } }
        live = nil
    }

    /// Takes a note from the server (list, SSE or an action's response).
    func apply(_ note: Note, notify: Bool) {
        let previous = notes.first { $0.id == note.id }?.status
        Timeline.upsert(note, into: &notes)
        guard previous != note.status else { return }
        let display = DisplayStatus(server: note.status)
        if let local = outboxItems.first(where: { $0.serverNoteID == note.id }) {
            onClipStatus?(local.id, display, note)
            let key = "\(note.id)-\(note.status.rawValue)"
            if notify, (display.isFinal || display == .needsApproval), !notified.contains(key) {
                notified.insert(key)
                // In the foreground the Talk tab shows it; notify only when not looking.
                if UIApplication.shared.applicationState != .active || local.id != lastClipID {
                    Notifications.post(for: note)
                }
            }
        }
        publishWidgetSnapshot()
    }

    func perform(_ action: APIClient.NoteAction, on id: String) async {
        guard let client else { return }
        do {
            let note = try await client.perform(action, note: id)
            apply(note, notify: false)
            if action == .approve { Haptics.sent() }
        } catch let error as APIError {
            errorMessage = error.serverMessage ?? String(localized: "That didn't work. Try again.")
            Haptics.failed()
        } catch {
            errorMessage = String(localized: "Your server can't be reached.")
        }
    }

    // MARK: Widgets

    private func publishWidgetSnapshot() {
        guard demo == nil else { return }
        let snapshot = WidgetSnapshot.make(paired: paired != nil, entries: timeline)
        let old = WidgetSnapshot.load(suite: AppConfig.appGroup)
        guard old?.waiting != snapshot.waiting || old?.needsYou != snapshot.needsYou
            || old?.lastStatus != snapshot.lastStatus || old?.paired != snapshot.paired
        else { return }
        snapshot.save(suite: AppConfig.appGroup)
        WidgetRefresher.reload()
    }

    // MARK: Lifecycle

    func becameActive() {
        guard demo == nil else { return }
        paired = credentials.state
        guard paired != nil else { return }
        Task {
            await uploader.pump()
            await refresh()
        }
        startLive()
        if pendingRecordStart {
            pendingRecordStart = false
            Task { await startRecording(from: .app) }
        }
    }

    func enteredBackground() {
        // Keep the stream while recording in the background; otherwise rely on polling on return.
        if !recorder.isRecording { stopLive() }
    }

    func open(_ link: DeepLink) {
        switch link {
        case .record:
            tab = .talk
            if UIApplication.shared.applicationState == .active, paired != nil {
                Task { await startRecording(from: .app) }
            } else {
                pendingRecordStart = true
            }
        case .history:
            tab = .history
        case let .note(id):
            tab = .history
            openNoteID = id
        }
    }

    // MARK: Demo

    func setDemoState(paired: PairedServer?, notes: [Note], outbox: [OutboxItem], lastClipID: String?) {
        self.paired = paired
        self.notes = notes
        self.outboxItems = outbox
        self.lastClipID = lastClipID
    }
}
