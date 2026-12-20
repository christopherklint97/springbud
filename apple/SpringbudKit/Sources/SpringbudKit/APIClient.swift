import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Sends one HTTP request. `URLSession` in the apps, a mock in tests.
public protocol HTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

public struct URLSessionTransport: HTTPTransport {
    public let session: URLSession

    public init(session: URLSession = .shared) {
        self.session = session
    }

    public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        return (data, http)
    }
}

public enum APIError: Error, Equatable, Sendable {
    /// The device token is missing, wrong or revoked: pair again.
    case unauthorized
    case http(status: Int, code: String?, message: String?)
    case invalidResponse
    case decoding(String)

    public var serverMessage: String? {
        if case let .http(_, _, message) = self { return message }
        return nil
    }
}

/// The Springbud server API (see the main README's API table).
public struct APIClient: Sendable {
    public let baseURL: URL
    public let token: String?
    public let transport: any HTTPTransport
    /// Sent as the device name when pairing, and as the User-Agent's product.
    public let userAgent: String

    public init(
        baseURL: URL,
        token: String?,
        transport: any HTTPTransport = URLSessionTransport(),
        userAgent: String = "Springbud"
    ) {
        self.baseURL = baseURL
        self.token = token
        self.transport = transport
        self.userAgent = userAgent
    }

    public func withToken(_ token: String?) -> APIClient {
        APIClient(baseURL: baseURL, token: token, transport: transport, userAgent: userAgent)
    }

    // MARK: Requests

    public func url(_ path: String, query: [URLQueryItem] = []) -> URL {
        var url = baseURL.appending(path: path)
        if !query.isEmpty { url.append(queryItems: query) }
        return url
    }

    public func request(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = [],
        json: [String: String]? = nil,
        timeout: TimeInterval = 30
    ) -> URLRequest {
        var req = URLRequest(url: url(path, query: query), timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let json {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try? JSONSerialization.data(withJSONObject: json, options: [.sortedKeys])
        }
        return req
    }

    /// `POST /v1/notes` with the body in a file (multipart), for upload tasks.
    public func noteUploadRequest(idempotencyKey: String, boundary: String) -> URLRequest {
        var req = request("POST", "v1/notes", timeout: 60)
        req.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        req.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        return req
    }

    /// `GET /v1/events` (Server-Sent Events).
    public func eventsRequest() -> URLRequest {
        var req = request("GET", "v1/events", timeout: 3600)
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        return req
    }

    // MARK: Calls

    public func pair(code: String, name: String) async throws -> PairResponse {
        let req = request("POST", "v1/pair", json: ["code": code, "name": name])
        return try await decode(PairResponse.self, from: req)
    }

    /// Mints a token for a companion device of this device's user (the Apple Watch, paired
    /// through its iPhone). Servers without the endpoint answer 404.
    public func pairCompanion(name: String) async throws -> PairResponse {
        try await decode(PairResponse.self, from: request("POST", "v1/devices/companion", json: ["name": name]))
    }

    public func me() async throws -> MeResponse {
        try await decode(MeResponse.self, from: request("GET", "v1/me"))
    }

    public func notes(since: Date? = nil, limit: Int = 50) async throws -> NotesPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let since {
            query.append(URLQueryItem(name: "since", value: String(Int64(since.timeIntervalSince1970 * 1000))))
        }
        return try await decode(NotesPage.self, from: request("GET", "v1/notes", query: query))
    }

    public func note(id: String) async throws -> Note {
        try await decode(Note.self, from: request("GET", "v1/notes/\(id)"))
    }

    public enum NoteAction: String, Sendable { case approve, reject, retry }

    public func perform(_ action: NoteAction, note id: String) async throws -> Note {
        try await decode(Note.self, from: request("POST", "v1/notes/\(id)/\(action.rawValue)"))
    }

    public func targets() async throws -> [AgentTarget] {
        try await decode(TargetsResponse.self, from: request("GET", "v1/targets")).targets
    }

    /// Sends a typed or dictated note (no audio).
    public func sendText(
        _ text: String,
        language: String?,
        target: String? = nil,
        idempotencyKey: String
    ) async throws -> Note {
        var body = ["transcript": text]
        if let language { body["language"] = language }
        if let target { body["target"] = target }
        var req = request("POST", "v1/notes", json: body)
        req.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key")
        return try await decode(Note.self, from: req)
    }

    /// Unpairs this device on the server.
    public func revoke(deviceID: String) async throws {
        _ = try await send(request("DELETE", "v1/devices/\(deviceID)"))
    }

    // MARK: Plumbing

    @discardableResult
    public func send(_ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await transport.send(req)
        if (200..<300).contains(response.statusCode) { return (data, response) }
        if response.statusCode == 401 { throw APIError.unauthorized }
        let problem = try? JSONCoding.decoder().decode(ProblemBody.self, from: data)
        throw APIError.http(status: response.statusCode, code: problem?.error, message: problem?.message)
    }

    func decode<T: Decodable>(_ type: T.Type, from req: URLRequest) async throws -> T {
        let (data, _) = try await send(req)
        do {
            return try JSONCoding.decoder().decode(T.self, from: data)
        } catch {
            throw APIError.decoding(String(describing: error))
        }
    }
}
