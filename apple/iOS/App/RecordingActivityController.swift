import ActivityKit
import Foundation
import SpringbudKit
import UIKit

/// Runs the Live Activity (Lock Screen and Dynamic Island) for a recording: recording with a
/// timer and a stop button, then the note's progress. While the app is in the foreground it
/// follows the note until the agent is done; once the app is in the background (no live
/// updates without push) it ends when the server has the note.
@MainActor
final class RecordingActivityController {
    static let shared = RecordingActivityController()

    private var activity: Activity<RecordingActivityAttributes>?
    private var clipID: String?
    private var startedAt = Date()
    private var state = RecordingActivityAttributes.ContentState(phase: .recording, startedAt: Date())

    func attach(to model: AppModel) {
        model.onRecordingEvent = { [weak self] event, _ in self?.recordingEvent(event) }
        model.onClipStatus = { [weak self] id, status, note in self?.clipStatus(id, status, note) }
        // Activities left over from a previous run (the app was killed) are stale.
        for old in Activity<RecordingActivityAttributes>.activities {
            Task { await old.end(nil, dismissalPolicy: .immediate) }
        }
    }

    private func recordingEvent(_ event: Recorder.Event) {
        switch event {
        case .started:
            start()
        case .finished:
            update(.sending)
        case .discarded:
            update(.discarded)
            end(after: 2)
        case .speechStarted, .nearLimit:
            break
        }
    }

    private func clipStatus(_ id: String, _ status: DisplayStatus, _ note: Note?) {
        guard activity != nil else { return }
        if clipID == nil { clipID = id }
        guard id == clipID else { return }
        let phase = RecordingActivityAttributes.Phase(status)
        update(phase, summary: note?.summary)
        let background = UIApplication.shared.applicationState == .background
        if status.isFinal || status == .needsApproval {
            end(after: 15 * 60)
        } else if background, status == .sent {
            end(after: 5 * 60)
        }
    }

    private func start() {
        end(after: 0)
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        startedAt = Date()
        clipID = nil
        state = RecordingActivityAttributes.ContentState(phase: .recording, startedAt: startedAt)
        activity = try? Activity.request(
            attributes: RecordingActivityAttributes(),
            content: ActivityContent(state: state, staleDate: Date().addingTimeInterval(30 * 60)),
            pushType: nil
        )
    }

    private func update(_ phase: RecordingActivityAttributes.Phase, summary: String? = nil) {
        guard let activity else { return }
        state = RecordingActivityAttributes.ContentState(phase: phase, startedAt: startedAt, summary: summary)
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(30 * 60))
        Task { await activity.update(content) }
    }

    private func end(after seconds: TimeInterval) {
        guard let activity else { return }
        self.activity = nil
        clipID = nil
        let policy: ActivityUIDismissalPolicy = seconds <= 0 ? .immediate : .after(Date().addingTimeInterval(seconds))
        let content = ActivityContent(state: state, staleDate: nil)
        Task { await activity.end(content, dismissalPolicy: policy) }
    }
}
