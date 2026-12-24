import XCTest
@testable import NomadaCore

final class ModelsAndRoutingTests: XCTestCase {
    func testProxyProfileJsonRoundTrip() throws {
        let json = """
        {
          "profile": {
            "id": "p1",
            "type": "socks5",
            "host": "proxy.example.com",
            "port": 1080,
            "auth": { "username": "alice", "password": "secret" },
            "pacUrl": "",
            "routingRules": { "enabled": true, "mode": "blacklist", "domains": ["*.local"] }
          },
          "blockAll": true
        }
        """
        let decoded = try JSONDecoder().decode(TunnelConfig.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.blockAll)
        XCTAssertEqual(decoded.profile?.id, "p1")
        XCTAssertEqual(decoded.profile?.type, .socks5)
        XCTAssertEqual(decoded.profile?.host, "proxy.example.com")
        XCTAssertEqual(decoded.profile?.port, 1080)
        XCTAssertEqual(decoded.profile?.auth.username, "alice")
        XCTAssertEqual(decoded.profile?.routingRules.domains, ["*.local"])

        let encoded = try JSONEncoder().encode(decoded)
        let roundTrip = try JSONDecoder().decode(TunnelConfig.self, from: encoded)
        XCTAssertEqual(roundTrip, decoded)
    }

    func testRoutingMatcherGlob() {
        XCTAssertTrue(RoutingMatcher.matchesGlob("a.example.com", pattern: "*.example.com"))
        XCTAssertTrue(RoutingMatcher.matchesGlob("sub.a.EXAMPLE.com", pattern: "*.example.com"))
        XCTAssertFalse(RoutingMatcher.matchesGlob("example.com", pattern: "*.example.com"))
        XCTAssertFalse(RoutingMatcher.matchesGlob("badexample.com", pattern: "*.example.com"))
        XCTAssertTrue(RoutingMatcher.matchesGlob("foo1.bar", pattern: "foo?.bar"))
        XCTAssertFalse(RoutingMatcher.matchesGlob("foo12.bar", pattern: "foo?.bar"))
        XCTAssertFalse(RoutingMatcher.matchesGlob("example.com", pattern: ""))
    }

    func testRoutingMatcherWhitelistAndBlacklist() {
        XCTAssertTrue(RoutingMatcher.shouldProxy(host: "any.com", rules: nil))
        XCTAssertTrue(RoutingMatcher.shouldProxy(
            host: "any.com",
            rules: RoutingRulesPayload(enabled: false, mode: "whitelist", domains: ["*.only.com"])
        ))
        XCTAssertTrue(RoutingMatcher.shouldProxy(
            host: "any.com",
            rules: RoutingRulesPayload(enabled: true, mode: "whitelist", domains: [])
        ))

        let whitelist = RoutingRulesPayload(enabled: true, mode: "whitelist", domains: ["*.example.com", "ipwho.is"])
        XCTAssertTrue(RoutingMatcher.shouldProxy(host: "api.example.com", rules: whitelist))
        XCTAssertTrue(RoutingMatcher.shouldProxy(host: "ipwho.is", rules: whitelist))
        XCTAssertFalse(RoutingMatcher.shouldProxy(host: "other.org", rules: whitelist))

        let blacklist = RoutingRulesPayload(enabled: true, mode: "blacklist", domains: ["*.local", "localhost"])
        XCTAssertFalse(RoutingMatcher.shouldProxy(host: "printer.local", rules: blacklist))
        XCTAssertFalse(RoutingMatcher.shouldProxy(host: "localhost", rules: blacklist))
        XCTAssertTrue(RoutingMatcher.shouldProxy(host: "example.com", rules: blacklist))
    }

    func testSharedStoreConfigAndErrors() {
        let suite = "nomada.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = SharedStore(defaults: defaults)
        XCTAssertNil(store.loadConfig())

        let profile = ProxyProfilePayload(id: "p1", type: .http, host: "127.0.0.1", port: 8080)
        let config = TunnelConfig(profile: profile, blockAll: false)
        store.saveConfig(config)
        XCTAssertEqual(store.loadConfig(), config)

        store.recordError("refused")
        store.recordError("timeout")
        let status = store.takeStatus(connected: true)
        XCTAssertEqual(status, TunnelStatusResponse(connected: true, errorCount: 2, lastError: "timeout"))

        store.resetErrors()
        XCTAssertEqual(store.takeStatus(connected: false), TunnelStatusResponse(connected: false, errorCount: 0, lastError: nil))
    }
}
