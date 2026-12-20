import Foundation

/// What the widgets and complications show, written by the app into the app group.
/// Holds no transcripts or results: widgets appear on the Lock Screen and watch face.
public struct WidgetSnapshot: Codable, Sendable, Equatable {
    public var paired: Bool
    /// Recordings on this device the server doesn't have yet.
    public var waiting: Int
    /// Notes that need the user (approval or failure).
    public var needsYou: Int
    public var lastStatus: DisplayStatus?
    public var lastAt: Date?
    public var updatedAt: Date

    public init(paired: Bool, waiting: Int = 0, needsYou: Int = 0, lastStatus: DisplayStatus? = nil, lastAt: Date? = nil, updatedAt: Date = Date()) {
        self.paired = paired
        self.waiting = waiting
        self.needsYou = needsYou
        self.lastStatus = lastStatus
        self.lastAt = lastAt
        self.updatedAt = updatedAt
    }

    public static let placeholder = WidgetSnapshot(paired: true, updatedAt: .distantPast)

    private static let key = "springbud.widgetSnapshot"

    public static func load(suite: String?) -> WidgetSnapshot? {
        let defaults = suite.flatMap { UserDefaults(suiteName: $0) } ?? .standard
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONCoding.decoder().decode(WidgetSnapshot.self, from: data)
    }

    public func save(suite: String?) {
        let defaults = suite.flatMap { UserDefaults(suiteName: $0) } ?? .standard
        if let data = try? JSONCoding.encoder().encode(self) { defaults.set(data, forKey: Self.key) }
    }

    public static func make(paired: Bool, entries: [TimelineEntry], now: Date = Date()) -> WidgetSnapshot {
        let waiting = entries.filter { $0.status == .queued || $0.status == .sending }.count
        let needsYou = entries.filter { $0.status.needsAttention }.count
        let last = entries.first
        return WidgetSnapshot(
            paired: paired, waiting: waiting, needsYou: needsYou,
            lastStatus: last?.status, lastAt: last?.createdAt, updatedAt: now
        )
    }
}

/// Values the app targets put in their Info.plist (from the `.xcconfig`).
public enum AppConfig {
    /// The app group shared by an app and its widget extension.
    public static var appGroup: String? {
        let value = Bundle.main.object(forInfoDictionaryKey: "SpringbudAppGroup") as? String
        return value?.isEmpty == false ? value : nil
    }

    /// The URL scheme the widgets use to open the app (e.g. `springbud://record`).
    public static let urlScheme = "springbud"
    public static let recordURL = URL(string: "springbud://record")!
    public static let historyURL = URL(string: "springbud://history")!

    public static func noteURL(_ id: String) -> URL {
        URL(string: "springbud://note/\(id)")!
    }
}

/// Deep links into the app.
public enum DeepLink: Equatable, Sendable {
    case record
    case history
    case note(String)

    public init?(url: URL) {
        guard url.scheme == AppConfig.urlScheme else { return nil }
        switch url.host() {
        case "record": self = .record
        case "history": self = .history
        case "note":
            let id = url.pathComponents.dropFirst().first ?? ""
            guard !id.isEmpty else { return nil }
            self = .note(id)
        default: return nil
        }
    }
}
