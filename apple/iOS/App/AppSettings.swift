import Foundation
import Observation

/// The user's choices, kept in `UserDefaults`.
@MainActor
@Observable
final class AppSettings {
    enum Transcription: String, CaseIterable, Identifiable, Sendable {
        /// On this iPhone, choosing Swedish or English per note; the server if neither is installed.
        case auto
        case swedish
        case english
        /// Always send audio only; the server transcribes.
        case server

        var id: String { rawValue }

        /// The languages to try on the device, in order of preference.
        var locales: [Locale] {
            switch self {
            case .auto:
                let sv = Locale(identifier: "sv-SE"), en = Locale(identifier: "en-US")
                let prefersSwedish = Locale.preferredLanguages.first?.hasPrefix("sv") ?? false
                return prefersSwedish ? [sv, en] : [en, sv]
            case .swedish: return [Locale(identifier: "sv-SE")]
            case .english: return [Locale(identifier: "en-US")]
            case .server: return []
            }
        }
    }

    private let defaults: UserDefaults

    var transcription: Transcription {
        didSet { defaults.set(transcription.rawValue, forKey: "transcription") }
    }

    /// Stop after a pause; off means only a tap stops.
    var autoStop: Bool {
        didSet { defaults.set(autoStop, forKey: "autoStop") }
    }

    /// Seconds of silence after speech before the recording stops (2.5–6).
    var silenceWindow: Double {
        didSet { defaults.set(silenceWindow, forKey: "silenceWindow") }
    }

    var hasOnboarded: Bool {
        didSet { defaults.set(hasOnboarded, forKey: "hasOnboarded") }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        transcription = defaults.string(forKey: "transcription").flatMap(Transcription.init(rawValue:)) ?? .auto
        autoStop = defaults.object(forKey: "autoStop") as? Bool ?? true
        let window = defaults.double(forKey: "silenceWindow")
        silenceWindow = window == 0 ? 2.5 : min(max(window, 2.5), 6)
        hasOnboarded = defaults.bool(forKey: "hasOnboarded")
    }
}
