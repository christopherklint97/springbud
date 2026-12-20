import Foundation

/// Decides when a recording should stop, from the microphone level over time.
///
/// - Never stops for silence before speech has started.
/// - After speech, stops once it has been quiet for `silenceWindow` (2.5 s by default).
/// - With no speech at all for `noSpeechTimeout` (8 s), the clip is discarded.
/// - Stops at `maxDuration`, with a warning `warnBefore` seconds earlier.
///
/// "Speech" is a level clearly above the background noise: the detector tracks a noise floor
/// and needs the level to stay `speechMargin` dB above it (and above `absoluteFloor`) for
/// `speechOnset` seconds before it counts as speech, so a cough or a tap doesn't start it.
public struct SilenceDetector: Sendable {
    public struct Config: Sendable, Equatable {
        public var silenceWindow: TimeInterval = 2.5
        public var noSpeechTimeout: TimeInterval = 8
        public var maxDuration: TimeInterval = 120
        public var warnBefore: TimeInterval = 10
        public var speechMargin: Float = 12
        public var absoluteFloor: Float = -48
        public var speechOnset: TimeInterval = 0.15
        /// Speech-level frames needed in total before the clip counts as having speech.
        public var minSpeech: TimeInterval = 0.3
        /// The assumed noise floor at the start (a quiet room), in dBFS.
        public var initialFloor: Float = -55
        /// How fast the noise floor may rise, in dB per second.
        public var floorRise: Float = 3

        public init() {}

        public init(silenceWindow: TimeInterval, noSpeechTimeout: TimeInterval = 8, maxDuration: TimeInterval = 120) {
            self.silenceWindow = silenceWindow
            self.noSpeechTimeout = noSpeechTimeout
            self.maxDuration = maxDuration
        }
    }

    public enum Event: Sendable, Equatable {
        case speechStarted
        case nearLimit
        case stopForSilence
        case discardNoSpeech
        case stopAtLimit
    }

    public let config: Config
    public private(set) var noiseFloor: Float?
    public private(set) var speechStartedAt: TimeInterval?
    public private(set) var lastSpeechAt: TimeInterval?
    public private(set) var speechTime: TimeInterval = 0
    public private(set) var finished = false
    private var lastTime: TimeInterval?
    private var aboveSince: TimeInterval?
    private var warned = false

    public init(config: Config = Config()) {
        self.config = config
    }

    public var heardSpeech: Bool { speechStartedAt != nil && speechTime >= config.minSpeech }

    /// The level (dBFS, about -160…0) at `time` seconds since the start. Returns at most one
    /// event; `stop…`/`discard…` events end the detector.
    public mutating func process(level rawLevel: Float, at time: TimeInterval) -> Event? {
        guard !finished else { return nil }
        let level = rawLevel.isFinite ? max(rawLevel, -120) : -120
        let dt = max(time - (lastTime ?? time), 0)
        lastTime = time

        let floor = noiseFloor ?? min(level, config.initialFloor)
        let threshold = max(floor + config.speechMargin, config.absoluteFloor)
        let loud = level >= threshold

        if loud {
            aboveSince = aboveSince ?? time
            if speechStartedAt != nil { speechTime += dt }
        } else {
            aboveSince = nil
        }
        // Minimum tracking: the floor follows dips at once and creeps up slowly, so steady
        // background noise stops counting as speech after a few seconds while the pauses
        // between words keep the floor below the voice.
        noiseFloor = level < floor ? level : min(floor + config.floorRise * Float(dt), level)

        var event: Event?
        if loud, let since = aboveSince, time - since >= config.speechOnset {
            lastSpeechAt = time
            if speechStartedAt == nil {
                speechStartedAt = since
                speechTime = time - since
                event = .speechStarted
            }
        }

        if time >= config.maxDuration {
            finished = true
            return heardSpeech ? .stopAtLimit : .discardNoSpeech
        }
        if let last = lastSpeechAt, heardSpeech, time - last >= config.silenceWindow {
            finished = true
            return .stopForSilence
        }
        if !heardSpeech, time >= config.noSpeechTimeout, aboveSince == nil {
            finished = true
            return .discardNoSpeech
        }
        if event == nil, !warned, time >= config.maxDuration - config.warnBefore {
            warned = true
            return .nearLimit
        }
        return event
    }
}

/// Whether a finished clip is worth sending: an accidental trigger gives a very short clip or one
/// without speech.
public enum ClipFilter {
    public static let minimumDuration: TimeInterval = 0.8

    public static func shouldDiscard(duration: TimeInterval, heardSpeech: Bool) -> Bool {
        duration < minimumDuration || !heardSpeech
    }
}

/// Maps a dBFS level to 0…1 for a waveform.
public enum LevelMeter {
    public static func normalized(_ db: Float, floor: Float = -60) -> Float {
        guard db.isFinite else { return 0 }
        if db <= floor { return 0 }
        if db >= 0 { return 1 }
        return (db - floor) / -floor
    }
}
