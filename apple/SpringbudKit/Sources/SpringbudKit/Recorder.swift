#if os(iOS) || os(watchOS)
import AVFoundation
import Foundation
import Observation

/// Records one voice note: AAC in .m4a, mono, 16 kHz, 32 kbit/s (about 4 KB per second), with
/// metering for the waveform and `SilenceDetector` for auto-stop.
@MainActor
@Observable
public final class Recorder {
    public enum Phase: Equatable, Sendable {
        case idle
        case recording
    }

    public enum FinishReason: Equatable, Sendable {
        case user
        case silence
        case limit
        case noSpeech
        case interrupted
        case cancelled
    }

    public struct Clip: Sendable, Equatable {
        public var url: URL
        public var duration: TimeInterval
        public var reason: FinishReason
        public var heardSpeech: Bool
    }

    public enum Event: Sendable, Equatable {
        case started
        case speechStarted
        case nearLimit
        /// Recording ended and the clip is worth sending.
        case finished(Clip)
        /// Recording ended without anything worth sending (no speech, too short, or cancelled).
        case discarded(FinishReason)
    }

    public enum RecorderError: Error, Equatable {
        case permissionDenied
        case couldNotStart
    }

    public private(set) var phase: Phase = .idle
    public private(set) var elapsed: TimeInterval = 0
    /// Recent levels, 0…1, oldest first.
    public private(set) var levels: [Float] = []
    public private(set) var heardSpeech = false
    public var config = SilenceDetector.Config()
    public var autoStop = true
    /// Called on the main actor for every event.
    public var onEvent: ((Event) -> Void)?

    private var recorder: AVAudioRecorder?
    private var detector = SilenceDetector()
    private var startedAt: Date?
    private var meterTask: Task<Void, Never>?
    private var interruptionObserver: (any NSObjectProtocol)?
    private let levelCount = 48

    public init() {}

    public var isRecording: Bool { phase == .recording }

    public static func requestPermission() async -> Bool {
        await AVAudioApplication.requestRecordPermission()
    }

    public static var permissionGranted: Bool {
        AVAudioApplication.shared.recordPermission == .granted
    }

    public func start() async throws {
        guard phase == .idle else { return }
        guard await Self.requestPermission() else { throw RecorderError.permissionDenied }

        let session = AVAudioSession.sharedInstance()
        do {
            #if os(iOS)
            try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.allowBluetoothHFP, .defaultToSpeaker])
            #else
            try session.setCategory(.record, mode: .default)
            #endif
            try session.setActive(true)
        } catch {
            throw RecorderError.couldNotStart
        }

        let url = FileManager.default.temporaryDirectory
            .appending(path: "springbud-\(UUID().uuidString.lowercased()).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 32_000,
            AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
        ]
        guard let recorder = try? AVAudioRecorder(url: url, settings: settings) else {
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            throw RecorderError.couldNotStart
        }
        recorder.isMeteringEnabled = true
        guard recorder.record() else {
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            throw RecorderError.couldNotStart
        }
        self.recorder = recorder
        detector = SilenceDetector(config: config)
        startedAt = Date()
        elapsed = 0
        levels = Array(repeating: 0, count: levelCount)
        heardSpeech = false
        phase = .recording
        observeInterruptions()
        onEvent?(.started)

        meterTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(50))
                guard let self, !Task.isCancelled else { return }
                self.tick()
            }
        }
    }

    /// Stops and keeps the clip if it has speech.
    public func stop() {
        finish(.user)
    }

    /// Stops and throws the clip away.
    public func cancel() {
        finish(.cancelled)
    }

    private func tick() {
        guard let recorder, phase == .recording, let startedAt else { return }
        recorder.updateMeters()
        let level = recorder.averagePower(forChannel: 0)
        elapsed = Date().timeIntervalSince(startedAt)
        levels.append(LevelMeter.normalized(level))
        if levels.count > levelCount { levels.removeFirst(levels.count - levelCount) }
        let event = detector.process(level: level, at: elapsed)
        heardSpeech = detector.heardSpeech
        switch event {
        case .speechStarted: onEvent?(.speechStarted)
        case .nearLimit: onEvent?(.nearLimit)
        case .stopForSilence: if autoStop { finish(.silence) }
        case .discardNoSpeech: if autoStop || elapsed >= config.maxDuration { finish(.noSpeech) }
        case .stopAtLimit: finish(.limit)
        case nil: break
        }
    }

    private func finish(_ reason: FinishReason) {
        guard phase == .recording, let recorder else { return }
        meterTask?.cancel()
        meterTask = nil
        let duration = recorder.currentTime > 0 ? recorder.currentTime : elapsed
        recorder.stop()
        self.recorder = nil
        phase = .idle
        if let interruptionObserver { NotificationCenter.default.removeObserver(interruptionObserver) }
        interruptionObserver = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)

        let speech = detector.heardSpeech
        let url = recorder.url
        if reason == .cancelled || reason == .noSpeech || ClipFilter.shouldDiscard(duration: duration, heardSpeech: speech) {
            try? FileManager.default.removeItem(at: url)
            onEvent?(.discarded(reason == .user ? .noSpeech : reason))
        } else {
            onEvent?(.finished(Clip(url: url, duration: duration, reason: reason, heardSpeech: speech)))
        }
    }

    private func observeInterruptions() {
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            let began = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
                .flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .began
            guard began else { return }
            MainActor.assumeIsolated {
                // Keep what was said so far: losing a thought is worse than a short clip.
                self?.finish(.interrupted)
            }
        }
    }

    // MARK: Demo

    /// A fake recording for screenshots and previews (no microphone).
    public func showDemo(elapsed: TimeInterval) {
        phase = .recording
        self.elapsed = elapsed
        heardSpeech = true
        levels = (0..<levelCount).map { i in
            let x = Float(i) / Float(levelCount)
            return max(0.08, abs(sin(x * 19) * cos(x * 7)) * 0.9)
        }
    }

    public func resetDemo() {
        phase = .idle
        elapsed = 0
        levels = []
    }
}
#endif
