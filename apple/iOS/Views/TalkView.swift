import SpringbudKit
import SwiftUI

/// The main screen: one big button. Tap to talk; it stops by itself after a pause.
struct TalkView: View {
    @Environment(AppModel.self) private var model

    private var recorder: Recorder { model.recorder }

    var body: some View {
        NavigationStack {
            VStack(spacing: 24) {
                banners
                Spacer(minLength: 0)
                recordArea
                Spacer(minLength: 0)
                if let entry = model.lastEntry, !recorder.isRecording {
                    LatestCard(entry: entry)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .padding()
            .animation(.snappy, value: recorder.isRecording)
            .animation(.snappy, value: model.lastEntry?.status)
            .navigationTitle("Springbud")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    @ViewBuilder private var banners: some View {
        VStack(spacing: 8) {
            if let message = model.errorMessage {
                Banner(systemImage: "exclamationmark.triangle.fill", text: Text(message), tint: .red,
                       actionLabel: "OK") { model.errorMessage = nil }
            }
            if model.needsPairing {
                Banner(systemImage: "link.badge.plus",
                       text: Text("This iPhone isn't paired with your server any more. Recordings are kept until you pair again."),
                       actionLabel: "Pair") { model.tab = .settings }
            } else if model.waitingCount > 0, !recorder.isRecording {
                Banner(systemImage: "icloud.slash",
                       text: Text("\(model.waitingCount) waiting to send. They go out automatically when your server can be reached."),
                       tint: .secondary,
                       actionLabel: "Retry") { model.retryUploadsNow() }
            }
        }
    }

    private var recordArea: some View {
        VStack(spacing: 20) {
            Text(recorder.isRecording ? recorder.elapsed.clock : " ")
                .font(.system(.largeTitle, design: .rounded).weight(.semibold))
                .monospacedDigit()
                .contentTransition(.numericText())
                .accessibilityHidden(!recorder.isRecording)
                .accessibilityLabel(Text("Recording time \(recorder.elapsed.clock)"))

            RecordButton(isRecording: recorder.isRecording) { model.toggleRecording() }

            Group {
                if recorder.isRecording {
                    Waveform(levels: recorder.levels)
                        .frame(height: 56)
                        .padding(.horizontal)
                } else {
                    Text(model.processing ? "Preparing…" : "Tap and speak")
                        .font(.headline)
                        .foregroundStyle(.secondary)
                        .frame(height: 56)
                }
            }

            Group {
                if recorder.isRecording {
                    VStack(spacing: 12) {
                        Text(hint)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                        Button(role: .destructive) {
                            recorder.cancel()
                        } label: {
                            Label("Discard", systemImage: "trash")
                        }
                        .buttonStyle(.bordered)
                    }
                } else {
                    Color.clear.frame(height: 1)
                }
            }
            .frame(minHeight: 80, alignment: .top)
        }
    }

    private var hint: LocalizedStringKey {
        if !model.settings.autoStop { return "Tap to stop and send." }
        return recorder.heardSpeech ? "Stops when you pause. Tap to send now." : "Listening…"
    }
}

struct RecordButton: View {
    let isRecording: Bool
    let action: () -> Void

    @ScaledMetric(relativeTo: .largeTitle) private var size: CGFloat = 168

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .fill(isRecording ? Color.red : Color.accentColor)
                    .shadow(color: (isRecording ? Color.red : Color.accentColor).opacity(0.35), radius: 18, y: 6)
                Image(systemName: isRecording ? "stop.fill" : "mic.fill")
                    .font(.system(size: min(size, 240) * 0.34, weight: .semibold))
                    .foregroundStyle(.white)
                    .contentTransition(.symbolEffect(.replace))
            }
            .frame(width: min(size, 240), height: min(size, 240))
        }
        .buttonStyle(.plain)
        .sensoryFeedback(.selection, trigger: isRecording)
        .accessibilityLabel(isRecording ? Text("Stop and send") : Text("Record a note"))
        .accessibilityHint(isRecording ? Text("Sends what you said to your server.") : Text("Starts recording. It stops by itself when you pause."))
        .accessibilityAddTraits(.startsMediaSession)
    }
}

/// What happened to the latest recording.
struct LatestCard: View {
    @Environment(AppModel.self) private var model
    let entry: TimelineEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            EntryRow(entry: entry)
            if entry.status == .needsApproval, let id = entry.note?.id {
                HStack {
                    Button("Approve") { Task { await model.perform(.approve, on: id) } }
                        .buttonStyle(.borderedProminent)
                    Button("Reject", role: .destructive) { Task { await model.perform(.reject, on: id) } }
                        .buttonStyle(.bordered)
                }
            }
            if let result = entry.note?.result, entry.status == .done, result != entry.summary {
                Text(result)
                    .font(.callout)
                    .lineLimit(6)
            }
        }
        .padding()
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.regularMaterial, in: .rect(cornerRadius: 16))
        .onTapGesture {
            if let id = entry.note?.id { model.open(.note(id)) }
        }
        .accessibilityAction(named: Text("Open")) {
            if let id = entry.note?.id { model.open(.note(id)) }
        }
    }
}
