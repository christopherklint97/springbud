import SpringbudKit
import SwiftUI

struct HistoryView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        NavigationStack {
            Group {
                if model.timeline.isEmpty {
                    ContentUnavailableView(
                        "No notes yet",
                        systemImage: "waveform",
                        description: Text("What you record shows up here, with what your agent did.")
                    )
                } else {
                    List {
                        let attention = model.timeline.filter { $0.status == .needsApproval }
                        if !attention.isEmpty {
                            Section("Needs you") {
                                ForEach(attention) { entry in
                                    NavigationLink(value: entry.id) { EntryRow(entry: entry) }
                                }
                            }
                        }
                        Section(attention.isEmpty ? "" : String(localized: "Recent")) {
                            ForEach(model.timeline.filter { $0.status != .needsApproval }) { entry in
                                NavigationLink(value: entry.id) { EntryRow(entry: entry) }
                                    .swipeActions {
                                        if entry.note == nil, let local = entry.local {
                                            Button("Delete", role: .destructive) { model.deleteLocal(local.id) }
                                        }
                                    }
                            }
                        }
                    }
                    .refreshable { await model.refresh() }
                }
            }
            .navigationTitle("History")
            .navigationDestination(for: String.self) { id in
                NoteDetailView(id: id)
            }
            .navigationDestination(item: $model.openNoteID) { id in
                NoteDetailView(id: id)
            }
        }
    }
}

struct NoteDetailView: View {
    @Environment(AppModel.self) private var model
    let id: String
    @State private var busy = false

    var body: some View {
        if let entry = model.entry(id) {
            content(entry)
        } else {
            ContentUnavailableView("Note not found", systemImage: "questionmark.circle")
        }
    }

    private func content(_ entry: TimelineEntry) -> some View {
        List {
            Section {
                StatusBadge(status: entry.status)
                LabeledContent("Recorded") {
                    Text(entry.createdAt, format: .dateTime.weekday().day().month().hour().minute())
                }
                if let source = entry.local?.source {
                    LabeledContent("From") { Text(source.label) }
                }
                if let target = entry.note?.target {
                    LabeledContent("Agent") { Text(target) }
                }
            }

            Section("You said") {
                Text(entry.transcript ?? String(localized: "Not transcribed yet."))
                    .foregroundStyle(entry.transcript == nil ? .secondary : .primary)
                    .textSelection(.enabled)
            }

            if let note = entry.note, entry.status == .needsApproval {
                approvalSection(note)
            }

            if let summary = entry.summary {
                Section("Summary") { Text(summary).textSelection(.enabled) }
            }
            if let result = entry.note?.result {
                Section("Result") { Text(result).textSelection(.enabled) }
            }
            if let error = entry.errorText {
                Section("What went wrong") {
                    Text(error).foregroundStyle(.red).textSelection(.enabled)
                }
            }

            actions(entry)
        }
        .navigationTitle(Text(entry.status.label))
        .navigationBarTitleDisplayMode(.inline)
        .disabled(busy)
    }

    private func approvalSection(_ note: Note) -> some View {
        Section {
            if let instruction = note.instruction {
                Text(instruction).font(.headline)
            }
            if let reason = note.approvalReason {
                Label(reason, systemImage: "hand.raised").foregroundStyle(.orange)
            }
            ForEach(Array((note.actions ?? []).enumerated()), id: \.offset) { _, call in
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: "\(call.app) · \(call.tool)").font(.subheadline.weight(.semibold))
                    if let args = call.args?.compact {
                        Text(args).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(6)
                    }
                }
            }
            HStack {
                Button {
                    run(.approve, note.id)
                } label: {
                    // In a list, icons take the accent colour, which vanishes on the green button.
                    Label("Approve", systemImage: "checkmark").foregroundStyle(.white).frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                Button(role: .destructive) {
                    run(.reject, note.id)
                } label: {
                    Label("Reject", systemImage: "xmark").foregroundStyle(.red).frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
            }
            .controlSize(.large)
        } header: {
            Text("Waiting for your approval")
        }
    }

    @ViewBuilder private func actions(_ entry: TimelineEntry) -> some View {
        if let note = entry.note, note.status == .failed {
            Section {
                Button("Try again") { run(.retry, note.id) }
            }
        } else if entry.note == nil, let local = entry.local {
            Section {
                if local.state == .rejected {
                    Button("Send again") { model.requeue(local.id) }
                } else {
                    Button("Send now") { model.retryUploadsNow() }
                }
                Button("Delete recording", role: .destructive) { model.deleteLocal(local.id) }
            } footer: {
                Text("The recording stays on this iPhone until your server has it.")
            }
        }
    }

    private func run(_ action: APIClient.NoteAction, _ id: String) {
        busy = true
        Task {
            await model.perform(action, on: id)
            busy = false
        }
    }
}

extension OutboxItem.Source {
    var label: LocalizedStringKey {
        switch self {
        case .phone: "iPhone"
        case .watch: "Apple Watch"
        case .siri: "Siri or Shortcuts"
        }
    }
}
