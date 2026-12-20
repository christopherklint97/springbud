import Foundation
import SpringbudKit
import SwiftUI
import Testing
@testable import Springbud

@Suite struct WebHandoffTests {
    @Test func originDropsPathAndKeepsPort() {
        #expect(WebHandoff.origin(of: URL(string: "https://springbud.example.com/pair#code=X")!) == "https://springbud.example.com")
        #expect(WebHandoff.origin(of: URL(string: "http://localhost:8080/x")!) == "http://localhost:8080")
    }

    @Test func tokenScriptEscapesAndChecksOrigin() throws {
        let token = "t'\"</script>\\\n"
        let script = WebHandoff.tokenScript(origin: "https://a.example", token: token)
        #expect(script.contains("location.origin !== " + WebHandoff.jsString("https://a.example")))
        // The token sits in the script as a JSON string literal that decodes back to itself.
        let prefix = "localStorage.setItem('springbud.token', "
        let start = try #require(script.range(of: prefix)).upperBound
        let end = try #require(script.range(of: "); }", range: start..<script.endIndex)).lowerBound
        let literal = String(script[start..<end])
        #expect(try JSONDecoder().decode(String.self, from: Data(literal.utf8)) == token)
        #expect(!literal.contains("\n"), "no raw newline inside the literal")
    }
}

@MainActor
@Suite struct AppSettingsTests {
    func defaults() -> UserDefaults {
        let name = "test-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    @Test func defaultsAndPersistence() {
        let d = defaults()
        let s = AppSettings(defaults: d)
        #expect(s.transcription == .auto)
        #expect(s.autoStop)
        #expect(s.silenceWindow == 2.5)
        s.silenceWindow = 4
        s.transcription = .server
        let again = AppSettings(defaults: d)
        #expect(again.silenceWindow == 4)
        #expect(again.transcription == .server)
    }

    @Test func silenceWindowIsClamped() {
        let d = defaults()
        d.set(30.0, forKey: "silenceWindow")
        #expect(AppSettings(defaults: d).silenceWindow == 6)
    }

    @Test func transcriptionLanguages() {
        #expect(AppSettings.Transcription.server.locales.isEmpty)
        #expect(AppSettings.Transcription.swedish.locales.map(\.identifier) == ["sv-SE"])
        #expect(Set(AppSettings.Transcription.auto.locales.map(\.identifier)) == ["sv-SE", "en-US"])
        #expect(OnDeviceTranscription.serverLanguage(Locale(identifier: "sv-SE")) == "sv")
        #expect(OnDeviceTranscription.serverLanguage(Locale(identifier: "en-GB")) == "en")
    }
}

@Suite struct StatusPresentationTests {
    @Test func everyStatusHasASymbol() {
        for status in DisplayStatus.allCases {
            #expect(!status.symbol.isEmpty)
        }
        #expect(DisplayStatus.needsApproval.tint == .orange)
        #expect(DisplayStatus.sending.isActive)
        #expect(!DisplayStatus.done.isActive)
    }

    @Test func clockFormatting() {
        #expect(TimeInterval(7.9).clock == "0:07")
        #expect(TimeInterval(102).clock == "1:42")
    }
}
