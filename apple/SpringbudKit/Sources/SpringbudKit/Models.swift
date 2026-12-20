import Foundation

/// A note's state on the server (`server/src/notes/states.ts`).
public enum NoteStatus: String, Codable, Sendable, CaseIterable, Hashable {
    case queued
    case transcribing
    case routing
    case working
    case needsApproval = "needs_approval"
    case done
    case rejected
    case failed
    /// A state this app version doesn't know yet.
    case unknown

    public init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = NoteStatus(rawValue: raw) ?? .unknown
    }

    public var isTerminal: Bool {
        switch self {
        case .done, .rejected, .failed: true
        default: false
        }
    }
}

/// Any JSON value, for tool-call arguments shown on approvals.
public enum JSONValue: Codable, Sendable, Hashable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() {
            self = .null
        } else if let b = try? c.decode(Bool.self) {
            self = .bool(b)
        } else if let n = try? c.decode(Double.self) {
            self = .number(n)
        } else if let s = try? c.decode(String.self) {
            self = .string(s)
        } else if let a = try? c.decode([JSONValue].self) {
            self = .array(a)
        } else {
            self = .object(try c.decode([String: JSONValue].self))
        }
    }

    public func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case let .bool(b): try c.encode(b)
        case let .number(n): try c.encode(n)
        case let .string(s): try c.encode(s)
        case let .array(a): try c.encode(a)
        case let .object(o): try c.encode(o)
        }
    }

    /// A short, single-line rendering for display.
    public var compact: String {
        switch self {
        case .null: return "null"
        case let .bool(b): return b ? "true" : "false"
        case let .number(n):
            return n.rounded() == n && abs(n) < 1e15 ? String(Int64(n)) : String(n)
        case let .string(s): return s
        case let .array(a): return "[" + a.map(\.compact).joined(separator: ", ") + "]"
        case let .object(o):
            return o.keys.sorted().map { "\($0): \(o[$0]!.compact)" }.joined(separator: ", ")
        }
    }
}

/// An app tool call that waits for approval.
public struct ToolCall: Codable, Sendable, Hashable {
    public var app: String
    public var tool: String
    public var args: JSONValue?

    public init(app: String, tool: String, args: JSONValue? = nil) {
        self.app = app
        self.tool = tool
        self.args = args
    }
}

/// A note as the server returns it (`toView` in `server/src/notes/store.ts`).
public struct Note: Codable, Sendable, Identifiable, Hashable {
    public var id: String
    public var status: NoteStatus
    public var createdAt: Date
    public var updatedAt: Date
    public var finishedAt: Date?
    public var language: String?
    public var transcript: String?
    public var target: String?
    public var instruction: String?
    public var risk: String?
    public var approvalReason: String?
    public var summary: String?
    public var result: String?
    public var error: String?
    public var hasAudio: Bool?
    public var actions: [ToolCall]?
    /// Set on `POST /v1/notes` responses: true when the idempotency key was seen before.
    public var duplicate: Bool?

    public init(
        id: String,
        status: NoteStatus,
        createdAt: Date,
        updatedAt: Date? = nil,
        finishedAt: Date? = nil,
        language: String? = nil,
        transcript: String? = nil,
        target: String? = nil,
        instruction: String? = nil,
        risk: String? = nil,
        approvalReason: String? = nil,
        summary: String? = nil,
        result: String? = nil,
        error: String? = nil,
        hasAudio: Bool? = nil,
        actions: [ToolCall]? = nil,
        duplicate: Bool? = nil
    ) {
        self.id = id
        self.status = status
        self.createdAt = createdAt
        self.updatedAt = updatedAt ?? createdAt
        self.finishedAt = finishedAt
        self.language = language
        self.transcript = transcript
        self.target = target
        self.instruction = instruction
        self.risk = risk
        self.approvalReason = approvalReason
        self.summary = summary
        self.result = result
        self.error = error
        self.hasAudio = hasAudio
        self.actions = actions
        self.duplicate = duplicate
    }
}

public struct NotesPage: Codable, Sendable {
    public var notes: [Note]
    public var now: Date?
}

public struct DeviceRef: Codable, Sendable, Hashable {
    public var id: String
    public var name: String?
}

/// `POST /v1/pair` response.
public struct PairResponse: Codable, Sendable {
    public var token: String
    public var device: DeviceRef
    public var isAdmin: Bool?
}

/// `GET /v1/me` response.
public struct MeResponse: Codable, Sendable {
    public struct User: Codable, Sendable, Hashable {
        public var name: String?
        public var isAdmin: Bool?
    }

    public var device: DeviceRef?
    public var user: User?
    /// Older servers (one user per server) put the admin flag here.
    public var isAdmin: Bool?

    /// Whether this device's user is an admin of the server.
    public var admin: Bool { user?.isAdmin ?? isAdmin ?? false }
}

/// A target from `GET /v1/targets`.
public struct AgentTarget: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: String?
    public var description: String?
    public var mode: String?
}

public struct TargetsResponse: Codable, Sendable {
    public var targets: [AgentTarget]
}

/// The server's error body: `{ "error": "code", "message": "…" }`.
public struct ProblemBody: Codable, Sendable, Equatable {
    public var error: String?
    public var message: String?
}

/// JSON coding that matches the server: ISO 8601 dates with milliseconds.
public enum JSONCoding {
    public static func decoder() -> JSONDecoder {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .custom { decoder in
            let c = try decoder.singleValueContainer()
            if let ms = try? c.decode(Double.self) {
                return Date(timeIntervalSince1970: ms / 1000)
            }
            let s = try c.decode(String.self)
            if let date = parseDate(s) { return date }
            throw DecodingError.dataCorruptedError(in: c, debugDescription: "Not an ISO 8601 date: \(s)")
        }
        return d
    }

    public static func encoder() -> JSONEncoder {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .custom { date, encoder in
            var c = encoder.singleValueContainer()
            try c.encode(formatDate(date))
        }
        e.outputFormatting = [.sortedKeys]
        return e
    }

    public static func parseDate(_ s: String) -> Date? {
        if let d = try? Date(s, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) {
            return d
        }
        return try? Date(s, strategy: Date.ISO8601FormatStyle())
    }

    public static func formatDate(_ date: Date) -> String {
        date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }
}
