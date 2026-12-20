import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import Testing
@testable import SpringbudKit

@Suite struct APIClientTests {
    @Test func pairPostsCodeAndNameWithoutToken() async throws {
        let mock = MockTransport { req, _ in
            (201, Data(#"{"token":"tok","device":{"id":"d1","name":"iPhone"},"isAdmin":true}"#.utf8), [:])
        }
        let client = APIClient(baseURL: base, token: nil, transport: mock)
        let res = try await client.pair(code: "ABCD1234", name: "iPhone")
        #expect(res.token == "tok")
        #expect(res.isAdmin == true)
        let req = try #require(mock.requests.first)
        #expect(req.httpMethod == "POST")
        #expect(req.url?.absoluteString == "https://springbud.example.com/v1/pair")
        #expect(req.value(forHTTPHeaderField: "Authorization") == nil)
        let body = try JSONSerialization.jsonObject(with: try #require(req.httpBody)) as? [String: String]
        #expect(body == ["code": "ABCD1234", "name": "iPhone"])
    }

    @Test(arguments: [
        (#"{"device":{"id":"d1"},"user":{"id":2,"name":"Sam","isAdmin":false}}"#, false),
        (#"{"device":{"id":"d1"},"user":{"id":1,"name":"Alex","isAdmin":true,"account":"x"},"usage":{}}"#, true),
        (#"{"device":{"id":"d1"},"isAdmin":true}"#, true),
    ])
    func meReadsTheAdminFlag(json: String, admin: Bool) async throws {
        let mock = MockTransport { _, _ in (200, Data(json.utf8), [:]) }
        let me = try await APIClient(baseURL: base, token: "t", transport: mock).me()
        #expect(me.admin == admin)
    }

    @Test func pairsACompanionWithTheCallersToken() async throws {
        let mock = MockTransport { _, _ in
            (201, Data(#"{"token":"watch","device":{"id":"d2","name":"Apple Watch"},"user":{"id":1,"name":"Alex"},"isAdmin":false}"#.utf8), [:])
        }
        let res = try await APIClient(baseURL: base, token: "phone", transport: mock).pairCompanion(name: "Apple Watch")
        #expect(res.token == "watch")
        #expect(res.device.id == "d2")
        let req = try #require(mock.requests.first)
        #expect(req.url?.path() == "/v1/devices/companion")
        #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer phone")
    }

    @Test func sendsBearerTokenAndSinceInMilliseconds() async throws {
        let mock = MockTransport { _, _ in
            (200, Data(#"{"notes":[],"now":"2026-12-20T12:00:00.000Z"}"#.utf8), [:])
        }
        let client = APIClient(baseURL: base, token: "secret", transport: mock)
        _ = try await client.notes(since: Date(timeIntervalSince1970: 1_766_232_000.5), limit: 20)
        let req = try #require(mock.requests.first)
        #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer secret")
        let comps = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)!
        #expect(comps.path == "/v1/notes")
        #expect(comps.queryItems?.first { $0.name == "since" }?.value == "1766232000500")
        #expect(comps.queryItems?.first { $0.name == "limit" }?.value == "20")
    }

    @Test func decodesNotesWithFractionalDatesAndUnknownStatus() throws {
        let note = try JSONCoding.decoder().decode(Note.self, from: noteJSON(status: "brand_new_state"))
        #expect(note.status == .unknown)
        #expect(note.transcript == "Lägg till smör")
        #expect(note.updatedAt.timeIntervalSince(note.createdAt) == 1.5)
        let approval = try JSONCoding.decoder().decode(Note.self, from: Data("""
        {"id":"n","status":"needs_approval","createdAt":"2026-12-20T12:00:00Z","updatedAt":"2026-12-20T12:00:00Z",
         "approvalReason":"Sends a message","actions":[{"app":"slack","tool":"post","args":{"channel":"#x","n":2}}]}
        """.utf8))
        #expect(approval.status == .needsApproval)
        #expect(approval.actions?.first?.args?.compact == "channel: #x, n: 2")
    }

    @Test func mapsErrors() async {
        let mock = MockTransport { req, _ in
            if req.url!.path().hasSuffix("approve") {
                return (409, Data(#"{"error":"conflict","message":"The note is done."}"#.utf8), [:])
            }
            return (401, Data(#"{"error":"unauthorized","message":"Pair this device first."}"#.utf8), [:])
        }
        let client = APIClient(baseURL: base, token: "t", transport: mock)
        await #expect(throws: APIError.unauthorized) { try await client.me() }
        await #expect(throws: APIError.http(status: 409, code: "conflict", message: "The note is done.")) {
            try await client.perform(.approve, note: "n1")
        }
    }

    @Test func sendTextUsesJSONAndIdempotencyKey() async throws {
        let mock = MockTransport { _, _ in (202, noteJSON(), [:]) }
        let client = APIClient(baseURL: base, token: "t", transport: mock)
        _ = try await client.sendText("hej", language: "sv", idempotencyKey: "key-12345678")
        let req = try #require(mock.requests.first)
        #expect(req.value(forHTTPHeaderField: "Idempotency-Key") == "key-12345678")
        #expect(req.value(forHTTPHeaderField: "Content-Type") == "application/json")
    }
}
