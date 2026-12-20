import Foundation
import Testing
@testable import SpringbudKit

@Suite struct SSEParserTests {
    @Test func parsesServerEvents() {
        var p = SSEParser()
        var events: [ServerSentEvent] = []
        let stream = "retry: 3000\n: connected\n\nevent: note\ndata: {\"id\":\"a\"}\n\n: ping\n\ndata: line1\r\ndata: line2\n\n"
        for line in stream.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline) {
            if let e = p.feed(String(line)) { events.append(e) }
        }
        #expect(p.retry == 3000)
        #expect(events == [
            ServerSentEvent(event: "note", data: #"{"id":"a"}"#, id: nil),
            ServerSentEvent(event: "message", data: "line1\nline2", id: nil),
        ])
    }
}

@Suite struct TimelineTests {
    func note(_ id: String, _ status: NoteStatus, at t: TimeInterval) -> Note {
        Note(id: id, status: status, createdAt: Date(timeIntervalSince1970: t))
    }

    @Test func mergesOutboxAndServerNotes() {
        var sent = OutboxItem(id: "local-sent", createdAt: Date(timeIntervalSince1970: 300), source: .phone)
        sent.state = .sent
        sent.serverNoteID = "s3"
        let waiting = OutboxItem(id: "local-wait", createdAt: Date(timeIntervalSince1970: 400), source: .phone)
        var acked = OutboxItem(id: "local-acked", createdAt: Date(timeIntervalSince1970: 350), source: .phone)
        acked.state = .sent
        acked.serverNoteID = "s-not-listed-yet"

        let entries = Timeline.merge(
            outbox: [sent, waiting, acked],
            notes: [note("s3", .working, at: 301), note("s1", .done, at: 100), note("s2", .needsApproval, at: 200)]
        )
        #expect(entries.map(\.id) == ["local-wait", "s-not-listed-yet", "s3", "s2", "s1"])
        #expect(entries.map(\.status) == [.queued, .sent, .working, .needsApproval, .done])
        #expect(entries[2].local?.id == "local-sent", "the server note keeps its outbox item")
        #expect(entries[2].createdAt == Date(timeIntervalSince1970: 300))
    }

    @Test func statusMapping() {
        #expect(DisplayStatus(server: .transcribing) == .sent)
        #expect(DisplayStatus(server: .routing) == .sent)
        #expect(DisplayStatus(server: .working) == .working)
        #expect(DisplayStatus(server: .needsApproval).needsAttention)
        #expect(DisplayStatus(server: .failed).isFinal)
    }

    @Test func upsertKeepsNewest() {
        var notes = [note("a", .working, at: 1)]
        var newer = note("a", .done, at: 1)
        newer.updatedAt = Date(timeIntervalSince1970: 50)
        Timeline.upsert(newer, into: &notes)
        #expect(notes.first?.status == .done)
        Timeline.upsert(note("a", .working, at: 1), into: &notes)
        #expect(notes.first?.status == .done, "an older update doesn't win")
        Timeline.upsert(note("b", .queued, at: 2), into: &notes)
        #expect(notes.map(\.id) == ["b", "a"])
    }

    @Test func widgetSnapshotCountsWithoutContent() {
        let entries = Timeline.merge(
            outbox: [OutboxItem(id: "w", createdAt: Date(timeIntervalSince1970: 9), source: .phone)],
            notes: [note("x", .failed, at: 5), note("y", .needsApproval, at: 4)]
        )
        let snap = WidgetSnapshot.make(paired: true, entries: entries, now: Date(timeIntervalSince1970: 10))
        #expect(snap.waiting == 1)
        #expect(snap.needsYou == 2)
        #expect(snap.lastStatus == .queued)
    }
}

@Suite struct WatchMessageTests {
    @Test func roundTrips() {
        let messages: [WatchMessage] = [
            .requestCredentials,
            .credentials(serverURL: base, token: "t", deviceID: "d"),
            .credentials(serverURL: nil, token: nil, deviceID: nil),
            .relayAck(id: "abc", noteID: "n"),
        ]
        for m in messages { #expect(WatchMessage(m.dictionary) == m) }
        #expect(WatchMessage(["type": "nope"]) == nil)
    }

    @Test func relayMetadataValidatesIDs() {
        let m = RelayMetadata(id: "0193a5b0-0000-7000", createdAt: Date(timeIntervalSince1970: 5), durationMs: 1200, language: nil)
        #expect(RelayMetadata(m.dictionary) == m)
        var bad = m.dictionary
        bad["id"] = "../../etc"
        #expect(RelayMetadata(bad) == nil)
    }
}

@Suite struct CredentialStoreTests {
    @Test func savesAndClears() throws {
        let suite = "springbud-tests-\(UUID().uuidString)"
        let store = CredentialStore(secrets: MemorySecretStore(), defaultsSuite: suite)
        #expect(store.state == nil)
        try store.save(serverURL: base, token: "tok", deviceID: "d1", deviceName: "iPhone", isAdmin: true)
        #expect(store.state == PairedServer(serverURL: base, deviceID: "d1", deviceName: "iPhone", isAdmin: true))
        #expect(store.client()?.token == "tok")
        store.clear()
        #expect(store.state == nil)
        #expect(store.token == nil)
    }
}
