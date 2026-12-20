import Foundation
import Testing
@testable import SpringbudKit

@Suite struct PairingTests {
    @Test func parsesServerQRCodeLink() throws {
        let input = try #require(Pairing.parse("https://Springbud.Example.com/pair#code=7KQ2M9XA"))
        #expect(input.code == "7KQ2M9XA")
        #expect(input.serverURL?.absoluteString == "https://springbud.example.com")
    }

    @Test func parsesLinkWithPathPrefixAndQueryCode() throws {
        let input = try #require(Pairing.parse("https://example.com/springbud/pair?code=ab-cd 12"))
        #expect(input.code == "ABCD12")
        #expect(input.serverURL?.absoluteString == "https://example.com/springbud")
    }

    @Test func parsesBareCode() throws {
        let input = try #require(Pairing.parse("  7kq2-m9xa \n"))
        #expect(input.code == "7KQ2M9XA")
        #expect(input.serverURL == nil)
    }

    @Test func rejectsLinksWithoutCodeAndJunk() {
        #expect(Pairing.parse("https://example.com/pair") == nil)
        #expect(Pairing.parse("") == nil)
        #expect(Pairing.parse("not a code!") == nil)
        #expect(Pairing.parse("ab") == nil)
    }

    @Test(arguments: [
        ("springbud.example.com", "https://springbud.example.com"),
        ("https://springbud.example.com/", "https://springbud.example.com"),
        ("https://springbud.example.com/pair", "https://springbud.example.com"),
        ("HTTPS://Springbud.Example.com:8443/x/", "https://springbud.example.com:8443/x"),
        ("http://localhost:3310", "http://localhost:3310"),
    ])
    func normalizesServerURL(input: String, expected: String) {
        #expect(Pairing.normalizeServerURL(input)?.absoluteString == expected)
    }

    @Test func refusesPlainHTTPAndCredentialsInURL() {
        #expect(Pairing.normalizeServerURL("http://springbud.example.com") == nil)
        #expect(Pairing.normalizeServerURL("https://user:pw@springbud.example.com") == nil)
        #expect(Pairing.normalizeServerURL("ftp://springbud.example.com") == nil)
        #expect(Pairing.normalizeServerURL("two words") == nil)
    }
}

@Suite struct DeepLinkTests {
    @Test func parsesLinks() {
        #expect(DeepLink(url: URL(string: "springbud://record")!) == .record)
        #expect(DeepLink(url: URL(string: "springbud://history")!) == .history)
        #expect(DeepLink(url: URL(string: "springbud://note/abc")!) == .note("abc"))
        #expect(DeepLink(url: URL(string: "springbud://note")!) == nil)
        #expect(DeepLink(url: URL(string: "https://record")!) == nil)
    }
}
