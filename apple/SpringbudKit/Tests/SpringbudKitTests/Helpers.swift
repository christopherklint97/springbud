import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import SpringbudKit

/// Records requests and answers them with `handler`.
final class MockTransport: HTTPTransport, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest, Int) throws -> (Int, Data, [String: String])
    private let lock = NSLock()
    private var _requests: [URLRequest] = []
    private let handler: Handler

    init(_ handler: @escaping Handler) {
        self.handler = handler
    }

    var requests: [URLRequest] { lock.withLock { _requests } }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let index = lock.withLock { () -> Int in
            _requests.append(request)
            return _requests.count - 1
        }
        let (status, body, headers) = try handler(request, index)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        return (body, response)
    }
}

struct OfflineError: Error {}

let base = URL(string: "https://springbud.example.com")!

func noteJSON(id: String = "0193a5b0-0000-7000-8000-000000000001", status: String = "queued", duplicate: Bool? = nil) -> Data {
    var s = """
    {"id":"\(id)","status":"\(status)","createdAt":"2026-12-20T12:00:00.000Z","updatedAt":"2026-12-20T12:00:01.500Z",
     "finishedAt":null,"language":"sv","transcript":"Lägg till smör","target":null,"instruction":null,"risk":null,
     "approvalReason":null,"summary":null,"result":null,"error":null,"hasAudio":true,"actions":null
    """
    if let duplicate { s += ",\"duplicate\":\(duplicate)" }
    return Data((s + "}").utf8)
}

func tempDir() -> URL {
    let url = FileManager.default.temporaryDirectory.appending(path: "springbud-tests-\(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

func makeAudio(in dir: URL, bytes: Int = 64) -> URL {
    let url = dir.appending(path: "clip-\(UUID().uuidString).m4a")
    var data = Data([0, 0, 0, 0x18]) + Data("ftypM4A ".utf8)
    data += Data(repeating: 7, count: bytes)
    try! data.write(to: url)
    return url
}

/// A clock tests can move.
final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var t: Date
    init(_ start: Date = Date(timeIntervalSince1970: 1_800_000_000)) { t = start }
    var now: Date { lock.withLock { t } }
    func advance(_ s: TimeInterval) { lock.withLock { t = t.addingTimeInterval(s) } }
}
