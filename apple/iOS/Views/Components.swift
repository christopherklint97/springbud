import SpringbudKit
import SwiftUI

extension DisplayStatus {
    var label: LocalizedStringKey {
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

    var symbol: String {
        switch self {
        case .queued: "clock.arrow.circlepath"
        case .sending: "arrow.up.circle"
        case .relayed: "iphone.and.arrow.forward"
        case .sent: "checkmark.circle"
        case .working: "gearshape.2"
        case .done: "checkmark.seal.fill"
        case .needsApproval: "hand.raised.fill"
        case .rejected: "xmark.circle"
        case .failed: "exclamationmark.triangle.fill"
        }
    }

    var tint: Color {
        switch self {
        case .queued, .sending, .relayed, .sent: .secondary
        case .working: .blue
        case .done: .green
        case .needsApproval: .orange
        case .rejected: .secondary
        case .failed: .red
        }
    }

    var isActive: Bool { self == .sending || self == .working }
}

struct StatusBadge: View {
    let status: DisplayStatus

    var body: some View {
        Label {
            Text(status.label)
        } icon: {
            if status.isActive {
                ProgressView().controlSize(.mini)
            } else {
                Image(systemName: status.symbol)
            }
        }
        .font(.footnote.weight(.semibold))
        .foregroundStyle(status.tint)
        .accessibilityElement(children: .combine)
    }
}

/// Live input level bars, newest on the right.
struct Waveform: View {
    let levels: [Float]
    var color: Color = .accentColor

    var body: some View {
        GeometryReader { geo in
            let count = max(levels.count, 1)
            let spacing: CGFloat = 3
            let width = max((geo.size.width - spacing * CGFloat(count - 1)) / CGFloat(count), 1)
            HStack(alignment: .center, spacing: spacing) {
                ForEach(Array(levels.enumerated()), id: \.offset) { _, level in
                    Capsule()
                        .fill(color)
                        .frame(width: width, height: max(CGFloat(level) * geo.size.height, 3))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
        }
        .accessibilityHidden(true)
    }
}

extension TimeInterval {
    /// "0:07", "1:42".
    var clock: String {
        let s = Int(self.rounded(.down))
        return String(format: "%d:%02d", s / 60, s % 60)
    }
}

/// One timeline entry in a list.
struct EntryRow: View {
    let entry: TimelineEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                StatusBadge(status: entry.status)
                Spacer()
                Text(entry.createdAt, style: .relative)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            }
            Text(entry.transcript.map { "“\($0)”" } ?? String(localized: "Voice note"))
                .font(.body)
                .lineLimit(3)
                .foregroundStyle(entry.transcript == nil ? .secondary : .primary)
            if let summary = entry.summary ?? entry.note?.approvalReason ?? entry.errorText {
                Text(summary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

/// A small card with a title row, used for banners on the Talk tab.
struct Banner: View {
    let systemImage: String
    let text: Text
    var tint: Color = .orange
    var actionLabel: LocalizedStringKey?
    var action: (() -> Void)?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: systemImage).foregroundStyle(tint)
            text.font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
            if let actionLabel, let action {
                Button(actionLabel, action: action).font(.subheadline.weight(.semibold))
            }
        }
        .padding(12)
        .background(tint.opacity(0.12), in: .rect(cornerRadius: 12))
        .accessibilityElement(children: .combine)
    }
}
