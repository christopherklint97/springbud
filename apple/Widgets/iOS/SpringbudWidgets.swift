import ActivityKit
import AppIntents
import SpringbudKit
import SwiftUI
import WidgetKit

@main
struct SpringbudWidgets: WidgetBundle {
    var body: some Widget {
        RecordWidget()
        RecordControl()
        RecordingLiveActivity()
    }
}

// MARK: Lock Screen and Home Screen widget

struct SnapshotEntry: WidgetKit.TimelineEntry {
    let date: Date
    let snapshot: WidgetSnapshot
}

struct SnapshotProvider: TimelineProvider {
    func placeholder(in context: Context) -> SnapshotEntry {
        SnapshotEntry(date: Date(), snapshot: .placeholder)
    }

    func getSnapshot(in context: Context, completion: @escaping (SnapshotEntry) -> Void) {
        completion(entry())
    }

    func getTimeline(in context: Context, completion: @escaping (WidgetKit.Timeline<SnapshotEntry>) -> Void) {
        // The app reloads the timeline when something changes.
        completion(WidgetKit.Timeline(entries: [entry()], policy: .never))
    }

    private func entry() -> SnapshotEntry {
        SnapshotEntry(date: Date(), snapshot: WidgetSnapshot.load(suite: AppConfig.appGroup) ?? WidgetSnapshot(paired: false))
    }
}

/// Opens the app straight into recording, and shows what is waiting.
struct RecordWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "record", provider: SnapshotProvider()) { entry in
            RecordWidgetView(snapshot: entry.snapshot)
                .widgetURL(AppConfig.recordURL)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("Record a note")
        .description("Opens Springbud and starts recording.")
        .supportedFamilies([.accessoryCircular, .accessoryRectangular, .accessoryInline, .systemSmall])
    }
}

struct RecordWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let snapshot: WidgetSnapshot

    var body: some View {
        switch family {
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: "mic.fill").font(.title2)
            }
            .accessibilityLabel(Text("Record a note"))
        case .accessoryInline:
            Label(inlineText, systemImage: "mic.fill")
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 2) {
                Label("Springbud", systemImage: "mic.fill").font(.headline).widgetAccentable()
                Text(statusText).font(.caption)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        default:
            VStack(alignment: .leading, spacing: 8) {
                Image(systemName: "mic.circle.fill")
                    .font(.system(size: 44))
                    .foregroundStyle(Color.accentColor)
                Spacer(minLength: 0)
                Text("Record a note").font(.headline)
                Text(statusText).font(.caption).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }

    private var inlineText: LocalizedStringKey {
        snapshot.needsYou > 0 ? "\(snapshot.needsYou) need you" : "Record a note"
    }

    private var statusText: LocalizedStringKey {
        if !snapshot.paired { return "Not paired" }
        if snapshot.needsYou > 0 { return "\(snapshot.needsYou) need you" }
        if snapshot.waiting > 0 { return "\(snapshot.waiting) waiting to send" }
        return "Tap to talk"
    }
}

// MARK: Control (Control Center, Lock Screen, Action Button)

struct RecordControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "record-control") {
            ControlWidgetButton(action: RecordNoteIntent()) {
                Label("Record a note", systemImage: "mic.fill")
            }
        }
        .displayName("Record a note")
        .description("Records a voice note for Springbud.")
    }
}

// MARK: Live Activity

struct RecordingLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: RecordingActivityAttributes.self) { context in
            LockScreenActivityView(state: context.state)
                .padding()
                .activityBackgroundTint(nil)
                .widgetURL(AppConfig.historyURL)
        } dynamicIsland: { context in
            let state = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: state.phase.symbol)
                        .font(.title2)
                        .foregroundStyle(state.phase.tint)
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if state.phase == .recording {
                        Text(timerInterval: state.startedAt...Date.distantFuture, countsDown: false)
                            .monospacedDigit()
                            .frame(width: 56)
                    }
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(state.phase.label).font(.headline)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    if state.phase == .recording {
                        Button(intent: StopRecordingIntent()) {
                            Label("Stop and send", systemImage: "stop.fill")
                        }
                        .tint(.red)
                    } else if let summary = state.summary {
                        Text(summary).font(.caption).lineLimit(2)
                    }
                }
            } compactLeading: {
                Image(systemName: state.phase.symbol).foregroundStyle(state.phase.tint)
            } compactTrailing: {
                if state.phase == .recording {
                    Text(timerInterval: state.startedAt...Date.distantFuture, countsDown: false)
                        .monospacedDigit()
                        .frame(maxWidth: 40)
                } else {
                    Text(state.phase.shortLabel).font(.caption2)
                }
            } minimal: {
                Image(systemName: state.phase.symbol).foregroundStyle(state.phase.tint)
            }
            .widgetURL(AppConfig.historyURL)
        }
    }
}

struct LockScreenActivityView: View {
    let state: RecordingActivityAttributes.ContentState

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: state.phase.symbol)
                .font(.title)
                .foregroundStyle(state.phase.tint)
                .frame(width: 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(state.phase.label).font(.headline)
                if state.phase == .recording {
                    Text(timerInterval: state.startedAt...Date.distantFuture, countsDown: false)
                        .monospacedDigit()
                        .font(.subheadline)
                } else if let summary = state.summary {
                    // The summary can be private: hidden while the device is locked.
                    Text(summary).font(.subheadline).lineLimit(2).privacySensitive()
                }
            }
            Spacer()
            if state.phase == .recording {
                Button(intent: StopRecordingIntent()) {
                    Image(systemName: "stop.fill")
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .accessibilityLabel(Text("Stop and send"))
            }
        }
    }
}

extension RecordingActivityAttributes.Phase {
    var label: LocalizedStringKey {
        switch self {
        case .recording: "Recording"
        case .sending: "Sending"
        case .queued: "Waiting to send"
        case .sent: "Sent"
        case .working: "Working"
        case .done: "Done"
        case .needsApproval: "Needs approval"
        case .failed: "Failed"
        case .discarded: "Nothing heard. Not sent."
        }
    }

    var shortLabel: LocalizedStringKey {
        switch self {
        case .done: "Done"
        case .needsApproval: "Approve"
        case .failed: "Failed"
        default: "…"
        }
    }

    var symbol: String {
        switch self {
        case .recording: "mic.fill"
        case .sending: "arrow.up.circle"
        case .queued: "clock.arrow.circlepath"
        case .sent: "checkmark.circle"
        case .working: "gearshape.2"
        case .done: "checkmark.seal.fill"
        case .needsApproval: "hand.raised.fill"
        case .failed: "exclamationmark.triangle.fill"
        case .discarded: "mic.slash"
        }
    }

    var tint: Color {
        switch self {
        case .recording: .red
        case .working: .blue
        case .done: .green
        case .needsApproval: .orange
        case .failed: .red
        default: .secondary
        }
    }
}
