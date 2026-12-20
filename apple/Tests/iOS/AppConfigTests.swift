import SpringbudKit
import Testing
@testable import Springbud

@Suite struct AppConfigTests {
    @Test func appGroupComesFromTheBuildSettings() throws {
        let group = try #require(AppConfig.appGroup)
        #expect(group.hasPrefix("group."))
        #expect(group.hasSuffix(".springbud"))
    }
}
