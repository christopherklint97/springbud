import Foundation

/// The one status the user sees for a note, combining the device's outbox and the server.
///
/// queued → sent → working → done / needs approval / failed
public enum DisplayStatus: String, Sendable, Equatable, Codable, CaseIterable {
    /// Saved on the device, waiting for a connection (or a retry).
    case queued
    /// Uploading now.
    case sending
    /// Handed to the iPhone (watch only).
    case relayed
    /// The server has it and is transcribing or routing it.
    case sent
    /// An agent is working on it.
    case working
    case done
    case needsApproval
    case rejected
    /// The server failed it (it can be retried), or it refused the upload.
    case failed

    public init(server status: NoteStatus) {
        switch status {
        case .queued, .transcribing, .routing, .unknown: self = .sent
        case .working: self = .working
        case .needsApproval: self = .needsApproval
        case .done: self = .done
        case .rejected: self = .rejected
        case .failed: self = .failed
        }
    }

    public var isFinal: Bool { self == .done || self == .rejected || self == .failed }
    /// Something the user should act on.
    public var needsAttention: Bool { self == .needsApproval || self == .failed }
}

/// A row in the history: a server note, or a recording the server doesn't have yet.
public struct TimelineEntry: Sendable, Identifiable, Equatable {
    /// The server note id, or the outbox id while it is local only.
    public var id: String
    public var createdAt: Date
    public var status: DisplayStatus
    public var note: Note?
    public var local: OutboxItem?

    public var transcript: String? { note?.transcript ?? local?.transcript }
    public var summary: String? { note?.summary }
    public var errorText: String? { note?.error ?? (status == .failed || status == .queued ? local?.lastError : nil) }
}

public enum Timeline {
    /// Merges the outbox with the server's notes, newest first. A server note wins over the
    /// outbox item it came from.
    public static func merge(outbox: [OutboxItem], notes: [Note], now: Date = Date()) -> [TimelineEntry] {
        var entries: [TimelineEntry] = []
        let byServerID = Dictionary(
            outbox.compactMap { item in item.serverNoteID.map { ($0, item) } },
            uniquingKeysWith: { a, _ in a }
        )
        let noteIDs = Set(notes.map(\.id))
        for note in notes {
            let local = byServerID[note.id]
            entries.append(TimelineEntry(
                id: note.id,
                createdAt: local?.createdAt ?? note.createdAt,
                status: DisplayStatus(server: note.status),
                note: note,
                local: local
            ))
        }
        for item in outbox {
            if let sid = item.serverNoteID, noteIDs.contains(sid) { continue }
            let status: DisplayStatus
            switch item.state {
            case .pending: status = .queued
            case .uploading: status = (item.nextAttemptAt ?? .distantPast) > now ? .queued : .sending
            case .sent: status = .sent
            case .relayed: status = .relayed
            case .rejected: status = .failed
            }
            entries.append(TimelineEntry(
                id: item.serverNoteID ?? item.id,
                createdAt: item.createdAt,
                status: status,
                note: nil,
                local: item
            ))
        }
        return entries.sorted { $0.createdAt > $1.createdAt }
    }

    /// Replaces or inserts `note` in a list, keeping the newest version.
    public static func upsert(_ note: Note, into notes: inout [Note]) {
        if let i = notes.firstIndex(where: { $0.id == note.id }) {
            if notes[i].updatedAt <= note.updatedAt { notes[i] = note }
        } else {
            notes.append(note)
            notes.sort { $0.createdAt > $1.createdAt }
        }
    }
}
