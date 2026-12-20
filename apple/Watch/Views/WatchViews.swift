import SpringbudKit
import SwiftUI

struct WatchRootView: View {
    @Environment(WatchModel.self) private var model
    @State private var page = WatchPage.record

    var body: some View {
        if model.paired == nil {
            NotPairedView()
        } else {
            TabView(selection: $page) {
                RecordView().tag(WatchPage.record)
                RecentView().tag(WatchPage.recent)
            }
            .tabViewStyle(.verticalPage)
            .onAppear {
                if model.demo == .history { page = .recent }
            }
        }
    }
}

enum WatchPage: Hashable { case record, recent }

struct NotPairedView: View {
    @Environment(WatchModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                Image(systemName: "iphone.and.arrow.forward")
                    .font(.title)
                    .foregroundStyle(Color.accentColor)
                    .accessibilityHidden(true)
                Text("Pair Springbud on your iPhone first. The watch gets the pairing from it.")
                    .multilineTextAlignment(.center)
                Button("Try again") { model.askPhoneForCredentials() }
                    .disabled(model.waitingForPhone)
            }
        }
    }
}

struct RecordView: View {
    @Environment(WatchModel.self) private var model

    var body: some View {
        let recording = model.recorder.isRecording
        VStack(spacing: 6) {
            if recording {
                Text(model.recorder.elapsed.watchClock)
                    .font(.system(.title3, design: .rounded).weight(.semibold))
                    .monospacedDigit()
                    .accessibilityLabel(Text("Recording time \(model.recorder.elapsed.watchClock)"))
            }
            Button {
                model.toggleRecording()
            } label: {
                ZStack {
                    Circle().fill(recording ? Color.red : Color.accentColor)
                    Image(systemName: recording ? "stop.fill" : "mic.fill")
                        .font(.system(size: 34, weight: .semibold))
                        .foregroundStyle(.white)
                }
            }
            .buttonStyle(.plain)
            .frame(maxWidth: 110, maxHeight: 110)
            .handGestureShortcut(.primaryAction)
            .accessibilityLabel(recording ? Text("Stop and send") : Text("Record a note"))
            .accessibilityHint(Text("Double tap your fingers to start and stop."))

            if recording {
                LevelBars(levels: Array(model.recorder.levels.suffix(16)))
                    .frame(height: 18)
                Button("Discard", role: .destructive) { model.recorder.cancel() }
                    .font(.footnote)
                    .buttonStyle(.borderless)
            } else if let message = model.errorMessage {
                Text(message).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center)
            } else if let entry = model.lastEntry {
                WatchStatusLine(entry: entry)
            } else {
                Text("Tap or double tap").font(.footnote).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 4)
    }
}

struct LevelBars: View {
    let levels: [Float]

    var body: some View {
        HStack(alignment: .center, spacing: 2) {
            ForEach(Array(levels.enumerated()), id: \.offset) { _, level in
                Capsule()
                    .fill(Color.accentColor)
                    .frame(width: 3, height: max(CGFloat(level) * 18, 2))
            }
        }
        .accessibilityHidden(true)
    }
}

struct WatchStatusLine: View {
    let entry: TimelineEntry

    var body: some View {
        VStack(spacing: 2) {
            Label {
                Text(entry.status.watchLabel)
            } icon: {
                Image(systemName: entry.status.watchSymbol)
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(entry.status.watchTint)
            if let text = entry.summary ?? entry.transcript {
                Text(text).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .multilineTextAlignment(.center)
        .accessibilityElement(children: .combine)
    }
}

struct RecentView: View {
    @Environment(WatchModel.self) private var model

    var body: some View {
        NavigationStack {
            List {
                if model.timeline.isEmpty {
                    Text("No notes yet").foregroundStyle(.secondary)
                }
                ForEach(model.timeline.prefix(20)) { entry in
                    NavigationLink(value: entry.id) {
                        VStack(alignment: .leading, spacing: 2) {
                            Label(entry.status.watchLabel, systemImage: entry.status.watchSymbol)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(entry.status.watchTint)
                            Text(entry.transcript ?? String(localized: "Voice note"))
                                .font(.footnote)
                                .lineLimit(2)
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            .navigationTitle("Recent")
            .navigationDestination(for: String.self) { id in
                WatchNoteView(id: id)
            }
        }
        .task { await model.refresh() }
    }
}

struct WatchNoteView: View {
    @Environment(WatchModel.self) private var model
    let id: String

    var body: some View {
        if let entry = model.entry(id) {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    WatchStatusLine(entry: entry).frame(maxWidth: .infinity)
                    if let transcript = entry.transcript {
                        Text(verbatim: "“\(transcript)”").font(.footnote)
                    }
                    if let reason = entry.note?.approvalReason, entry.status == .needsApproval {
                        Text(reason).font(.footnote).foregroundStyle(.orange)
                    }
                    if let result = entry.note?.result ?? entry.errorText {
                        Text(result).font(.footnote).foregroundStyle(.secondary)
                    }
                    if entry.status == .needsApproval, let noteID = entry.note?.id {
                        Button("Approve") { Task { await model.perform(.approve, on: noteID) } }
                            .tint(.green)
                        Button("Reject", role: .destructive) { Task { await model.perform(.reject, on: noteID) } }
                    }
                    if entry.status == .queued {
                        Button("Send now") { model.retryNow() }
                    }
                }
            }
        } else {
            Text("Note not found")
        }
    }
}

extension DisplayStatus {
    var watchLabel: LocalizedStringKey {
        switch self {
        case .queued: "Waiting to send"
        case .sending: "Sending"
        case .relayed: "Sent via iPhone"
        case .sent: "Sent"
        case .working: "Working"
        case .done: "Done"
        case .needsApproval: "Needs approval"
        case .rejected: "Rejected"
        case .failed: "Failed"
        }
    }

    var watchSymbol: String {
        switch self {
        case .queued: "clock"
        case .sending: "arrow.up.circle"
        case .relayed: "iphone"
        case .sent: "checkmark.circle"
        case .working: "gearshape.2"
        case .done: "checkmark.seal.fill"
        case .needsApproval: "hand.raised.fill"
        case .rejected: "xmark.circle"
        case .failed: "exclamationmark.triangle.fill"
        }
    }

    var watchTint: Color {
        switch self {
        case .working: .blue
        case .done: .green
        case .needsApproval: .orange
        case .failed: .red
        default: .secondary
        }
    }
}

extension TimeInterval {
    var watchClock: String {
        let s = Int(self.rounded(.down))
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}
