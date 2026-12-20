import Foundation

/// Messages between the iPhone and watch apps over WatchConnectivity. Plain property-list
/// dictionaries, so both sides can decode them without sharing types at runtime.
public enum WatchMessage: Equatable, Sendable {
    /// Watch → iPhone: send me the server and a token.
    case requestCredentials
    /// iPhone → watch: the server and the watch's token. `token == nil` means "unpaired".
    case credentials(serverURL: URL?, token: String?, deviceID: String?)
    /// iPhone → watch: the relayed recording `id` is safely in the iPhone's outbox (or on the
    /// server, as `noteID`).
    case relayAck(id: String, noteID: String?)

    public var dictionary: [String: Any] {
        switch self {
        case .requestCredentials:
            return ["type": "requestCredentials"]
        case let .credentials(url, token, deviceID):
            var d: [String: Any] = ["type": "credentials"]
            if let url { d["serverURL"] = url.absoluteString }
            if let token { d["token"] = token }
            if let deviceID { d["deviceID"] = deviceID }
            return d
        case let .relayAck(id, noteID):
            var d: [String: Any] = ["type": "relayAck", "id": id]
            if let noteID { d["noteID"] = noteID }
            return d
        }
    }

    public init?(_ d: [String: Any]) {
        switch d["type"] as? String {
        case "requestCredentials":
            self = .requestCredentials
        case "credentials":
            self = .credentials(
                serverURL: (d["serverURL"] as? String).flatMap(URL.init(string:)),
                token: d["token"] as? String,
                deviceID: d["deviceID"] as? String
            )
        case "relayAck":
            guard let id = d["id"] as? String else { return nil }
            self = .relayAck(id: id, noteID: d["noteID"] as? String)
        default:
            return nil
        }
    }
}

/// Metadata sent with a relayed recording (`WCSession.transferFile(_:metadata:)`).
public struct RelayMetadata: Equatable, Sendable {
    public var id: String
    public var createdAt: Date
    public var durationMs: Int?
    public var language: String?

    public init(id: String, createdAt: Date, durationMs: Int?, language: String?) {
        self.id = id
        self.createdAt = createdAt
        self.durationMs = durationMs
        self.language = language
    }

    public var dictionary: [String: Any] {
        var d: [String: Any] = [
            "type": "recording",
            "id": id,
            "createdAt": createdAt.timeIntervalSince1970,
        ]
        if let durationMs { d["durationMs"] = durationMs }
        if let language { d["language"] = language }
        return d
    }

    public init?(_ d: [String: Any]?) {
        guard let d, d["type"] as? String == "recording", let id = d["id"] as? String,
              let created = d["createdAt"] as? Double
        else { return nil }
        // Ids become file names and idempotency keys: allow only what the server accepts.
        guard id.range(of: "^[A-Za-z0-9_-]{8,128}$", options: .regularExpression) != nil else { return nil }
        self.id = id
        self.createdAt = Date(timeIntervalSince1970: created)
        self.durationMs = d["durationMs"] as? Int
        self.language = d["language"] as? String
    }
}
