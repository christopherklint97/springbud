#if os(iOS)
import ActivityKit
import Foundation

/// The Live Activity shown while recording from an intent (required by `AudioRecordingIntent`)
/// and, after that, the note's progress until the agent is done.
public struct RecordingActivityAttributes: ActivityAttributes {
    public enum Phase: String, Codable, Hashable, Sendable {
        case recording
        case sending
        case queued
        case sent
        case working
        case done
        case needsApproval
        case failed
        case discarded
    }

    public struct ContentState: Codable, Hashable, Sendable {
        public var phase: Phase
        public var startedAt: Date
        /// Shown when done. Kept short; the Lock Screen view hides it while locked.
        public var summary: String?

        public init(phase: Phase, startedAt: Date, summary: String? = nil) {
            self.phase = phase
            self.startedAt = startedAt
            self.summary = summary
        }
    }

    public init() {}
}

extension RecordingActivityAttributes.Phase {
    public init(_ status: DisplayStatus) {
        switch status {
        case .queued: self = .queued
        case .sending: self = .sending
        case .relayed, .sent: self = .sent
        case .working: self = .working
        case .done: self = .done
        case .needsApproval: self = .needsApproval
        case .rejected, .failed: self = .failed
        }
    }
}
#endif
