import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import SpringbudKit

@Suite struct OutboxTests {
    let dir = tempDir()
    let clock = TestClock()

    func makeOutbox(policy: RetryPolicy = RetryPolicy(base: 10, factor: 2, maxDelay: 600, jitter: 0)) -> Outbox {
        let clock = self.clock
        return Outbox(directory: dir.appending(path: "outbox"), policy: policy, now: { clock.now }, random: { 0 })
    }

    @Test func enqueueMovesAudioIntoOutboxAndPersists() async throws {
        let outbox = makeOutbox()
        let audio = makeAudio(in: dir)
        let item = try await outbox.enqueue(audio: audio, durationMs: 3200, source: .phone)
        #expect(!FileManager.default.fileExists(atPath: audio.path()))
        let stored = try #require(await outbox.audioURL(for: item.id))
        #expect(FileManager.default.fileExists(atPath: stored.path()))

        // A fresh instance (the app relaunched) sees the same item.
        let reloaded = makeOutbox()
        let items = await reloaded.all()
        #expect(items.map(\.id) == [item.id])
        #expect(items.first?.durationMs == 3200)
        #expect(items.first?.state == .pending)
    }

    @Test func acceptedDeletesAudioAndRecordsServerID() async throws {
        let outbox = makeOutbox()
        let item = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 1000, source: .phone)
        let claimed = try await outbox.claimDue()
        #expect(claimed.map(\.id) == [item.id])
        #expect(claimed.first?.attempts == 1)
        #expect(try await outbox.claimDue().isEmpty, "an uploading item is not claimed twice")
        let path = try #require(await outbox.audioURL(for: item.id))
        try await outbox.complete(item.id, outcome: .accepted(noteID: "n1", note: nil))
        let done = try #require(await outbox.item(item.id))
        #expect(done.state == .sent)
        #expect(done.serverNoteID == "n1")
        #expect(done.audioFile == nil)
        #expect(!FileManager.default.fileExists(atPath: path.path()))
        #expect(await outbox.outstandingCount() == 0)
    }

    @Test func retryableBacksOffExponentiallyAndHonoursRetryAfter() async throws {
        let outbox = makeOutbox()
        let item = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 1000, source: .phone)

        _ = try await outbox.claimDue()
        try await outbox.complete(item.id, outcome: .retryable(reason: "offline", retryAfter: nil))
        var current = try #require(await outbox.item(item.id))
        #expect(current.state == .pending)
        #expect(current.nextAttemptAt == clock.now.addingTimeInterval(10))
        #expect(try await outbox.claimDue().isEmpty, "not due yet")

        clock.advance(10)
        _ = try await outbox.claimDue()
        try await outbox.complete(item.id, outcome: .retryable(reason: "offline", retryAfter: nil))
        current = try #require(await outbox.item(item.id))
        #expect(current.nextAttemptAt == clock.now.addingTimeInterval(20))
        #expect(current.firstFailureAt != nil)

        clock.advance(20)
        _ = try await outbox.claimDue()
        try await outbox.complete(item.id, outcome: .retryable(reason: "busy", retryAfter: 120))
        current = try #require(await outbox.item(item.id))
        #expect(current.nextAttemptAt == clock.now.addingTimeInterval(120))
        // The audio is still there after every failure.
        #expect(await outbox.audioURL(for: item.id).map { FileManager.default.fileExists(atPath: $0.path()) } == true)

        try await outbox.retryAllNow()
        #expect(try await outbox.claimDue().count == 1)
    }

    @Test func claimingAheadIncludesItemsWaitingForTheirRetry() async throws {
        let outbox = makeOutbox()
        let item = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 1000, source: .phone)
        _ = try await outbox.claimDue()
        try await outbox.complete(item.id, outcome: .retryable(reason: "offline", retryAfter: nil))
        #expect(try await outbox.claimDue().isEmpty)
        // A background session task can be scheduled now, to begin at `nextAttemptAt`.
        let ahead = try await outbox.claimDue(until: .distantFuture)
        #expect(ahead.map(\.id) == [item.id])
        #expect(ahead.first?.nextAttemptAt == clock.now.addingTimeInterval(10))
        let entry = Timeline.merge(outbox: await outbox.all(), notes: [], now: clock.now).first
        #expect(entry?.status == .queued, "scheduled for later reads as waiting, not sending")
    }

    @Test func unauthorizedPausesUntilPairedAgain() async throws {
        let outbox = makeOutbox()
        let item = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 1000, source: .phone)
        _ = try await outbox.claimDue()
        try await outbox.complete(item.id, outcome: .unauthorized)
        #expect(await outbox.needsPairing)
        #expect(try await outbox.claimDue().isEmpty)
        try await outbox.resumeAfterPairing()
        #expect(await outbox.needsPairing == false)
        #expect(try await outbox.claimDue().count == 1)
    }

    @Test func rejectedIsKeptForTheUserAndCanBeRequeued() async throws {
        let outbox = makeOutbox()
        let item = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 1000, source: .phone)
        _ = try await outbox.claimDue()
        try await outbox.complete(item.id, outcome: .rejected(reason: "Recordings can be at most 2 minutes."))
        #expect(await outbox.item(item.id)?.state == .rejected)
        #expect(await outbox.audioURL(for: item.id) != nil)
        try await outbox.requeue(item.id)
        #expect(try await outbox.claimDue().count == 1)
        try await outbox.remove(item.id)
        #expect(await outbox.all().isEmpty)
    }

    @Test func interruptedUploadsGoBackToPending() async throws {
        let outbox = makeOutbox()
        let a = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 1000, source: .phone)
        let b = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 1000, source: .watch)
        _ = try await outbox.claimDue()
        let relaunched = makeOutbox()
        try await relaunched.recoverInterrupted(stillInFlight: [b.id])
        #expect(await relaunched.item(a.id)?.state == .pending)
        #expect(await relaunched.item(b.id)?.state == .uploading)
    }

    @Test func enqueueingTheSameIDTwiceKeepsOneItem() async throws {
        let outbox = makeOutbox()
        let first = try await outbox.enqueue(id: "watch-clip-0001", audio: makeAudio(in: dir), durationMs: 1000, source: .watch)
        let again = try await outbox.enqueue(id: "watch-clip-0001", audio: makeAudio(in: dir), durationMs: 1000, source: .watch)
        #expect(first == again)
        #expect(await outbox.all().count == 1)
    }

    @Test func pruneDropsOldSentItemsAndOrphanFiles() async throws {
        let outbox = makeOutbox()
        let item = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 1000, source: .phone)
        _ = try await outbox.claimDue()
        try await outbox.complete(item.id, outcome: .accepted(noteID: "n1", note: nil))
        let orphan = outbox.directory.appending(path: "orphan.m4a")
        try Data([1]).write(to: orphan)
        clock.advance(25 * 3600)
        try await outbox.prune()
        #expect(await outbox.all().isEmpty)
        #expect(!FileManager.default.fileExists(atPath: orphan.path()))
    }

    /// End to end against a mock server: the first attempt fails offline, the second gets a 5xx,
    /// the third succeeds; every attempt carries the same idempotency key.
    @Test func drainRetriesWithTheSameIdempotencyKey() async throws {
        let outbox = makeOutbox()
        let item = try await outbox.enqueue(audio: makeAudio(in: dir), durationMs: 2500, transcript: "hej", language: "sv", source: .phone)
        let mock = MockTransport { req, i in
            switch i {
            case 0: throw OfflineError()
            case 1: return (503, Data(#"{"error":"busy","message":"Try later"}"#.utf8), ["Retry-After": "30"])
            default: return (202, noteJSON(id: "server-note"), [:])
            }
        }
        let uploader = DirectUploader(client: APIClient(baseURL: base, token: "t", transport: mock))
        let upload: @Sendable (OutboxItem, URL?) async -> UploadOutcome = { item, url in await uploader.upload(item, audioURL: url) }

        var outcomes = try await outbox.drain(using: upload)
        #expect(outcomes.count == 1)
        clock.advance(60)
        outcomes = try await outbox.drain(using: upload)
        #expect(outcomes == [.retryable(reason: "Try later", retryAfter: 30)])
        clock.advance(60)
        outcomes = try await outbox.drain(using: upload)
        guard case let .accepted(noteID, _) = outcomes.first else {
            Issue.record("expected accepted, got \(outcomes)")
            return
        }
        #expect(noteID == "server-note")

        let keys = mock.requests.map { $0.value(forHTTPHeaderField: "Idempotency-Key") }
        #expect(keys == [item.id, item.id, item.id])
        #expect(await outbox.item(item.id)?.state == .sent)
    }

    @Test func duplicateResponseCountsAsAccepted() {
        let outcome = UploadOutcome.classify(status: 200, body: noteJSON(id: "x", duplicate: true))
        guard case let .accepted(noteID, note) = outcome else {
            Issue.record("expected accepted")
            return
        }
        #expect(noteID == "x")
        #expect(note?.duplicate == true)
    }

    @Test(arguments: [
        (400, "rejected"), (413, "rejected"), (415, "rejected"), (404, "rejected"),
        (401, "unauthorized"), (408, "retryable"), (429, "retryable"), (500, "retryable"), (502, "retryable"),
    ])
    func classifiesStatusCodes(status: Int, kind: String) {
        let outcome = UploadOutcome.classify(status: status, body: Data())
        switch (outcome, kind) {
        case (.rejected, "rejected"), (.unauthorized, "unauthorized"), (.retryable, "retryable"): break
        default: Issue.record("\(status) gave \(outcome)")
        }
    }
}

@Suite struct UploaderTests {
    @Test func buildsMultipartWithAudioAndFields() async throws {
        let dir = tempDir()
        let audio = makeAudio(in: dir, bytes: 10)
        let mock = MockTransport { _, _ in (202, noteJSON(), [:]) }
        let uploader = DirectUploader(client: APIClient(baseURL: base, token: "t", transport: mock))
        var item = OutboxItem(id: "abcdef12-3456", createdAt: Date(), source: .phone, audioFile: "x", durationMs: 4200, transcript: "Hej då", language: "sv")
        item.target = "home"
        let outcome = await uploader.upload(item, audioURL: audio)
        guard case .accepted = outcome else {
            Issue.record("expected accepted, got \(outcome)")
            return
        }
        let req = try #require(mock.requests.first)
        #expect(req.httpMethod == "POST")
        #expect(req.url?.path() == "/v1/notes")
        #expect(req.value(forHTTPHeaderField: "Idempotency-Key") == "abcdef12-3456")
        let contentType = try #require(req.value(forHTTPHeaderField: "Content-Type"))
        #expect(contentType.hasPrefix("multipart/form-data; boundary="))
        let body = String(decoding: try #require(req.httpBody), as: UTF8.self)
        #expect(body.contains("name=\"transcript\"\r\n\r\nHej då\r\n"))
        #expect(body.contains("name=\"language\"\r\n\r\nsv\r\n"))
        #expect(body.contains("name=\"target\"\r\n\r\nhome\r\n"))
        #expect(body.contains("name=\"durationMs\"\r\n\r\n4200\r\n"))
        #expect(body.contains("name=\"audio\"; filename=\"abcdef12-3456.m4a\"\r\nContent-Type: audio/mp4"))
        #expect(body.hasSuffix("--\r\n"))
    }

    @Test func missingAudioFileIsRejectedNotRetriedForever() async {
        let mock = MockTransport { _, _ in (202, noteJSON(), [:]) }
        let uploader = DirectUploader(client: APIClient(baseURL: base, token: "t", transport: mock))
        let item = OutboxItem(createdAt: Date(), source: .phone, audioFile: "gone.m4a")
        let outcome = await uploader.upload(item, audioURL: URL(fileURLWithPath: "/nonexistent/gone.m4a"))
        #expect(outcome == .rejected(reason: "The recording file is missing."))
        #expect(mock.requests.isEmpty)
    }
}

@Suite struct RetryPolicyTests {
    @Test func growsAndCaps() {
        let p = RetryPolicy(base: 5, factor: 2, maxDelay: 60, jitter: 0)
        #expect(p.delay(afterFailures: 1) == 5)
        #expect(p.delay(afterFailures: 2) == 10)
        #expect(p.delay(afterFailures: 4) == 40)
        #expect(p.delay(afterFailures: 5) == 60)
        #expect(p.delay(afterFailures: 500) == 60)
    }

    @Test func jitterOnlyShortens() {
        let p = RetryPolicy(base: 10, factor: 2, maxDelay: 600, jitter: 0.5)
        #expect(p.delay(afterFailures: 1, random: 0) == 10)
        #expect(p.delay(afterFailures: 1, random: 1) == 5)
    }
}
