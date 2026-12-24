import XCTest
import Network
@testable import NomadaCore

final class ProxyRelayTests: XCTestCase {
    private let queue = DispatchQueue(label: "com.legenki.nomada.test", attributes: .concurrent)

    private func startMockServer(handler: @escaping (NWConnection) -> Void) async throws -> (NWListener, UInt16) {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        listener.newConnectionHandler = { conn in
            conn.start(queue: self.queue)
            handler(conn)
        }
        let port: UInt16 = try await withCheckedThrowingContinuation { cont in
            let lock = NSLock()
            var resumed = false
            listener.stateUpdateHandler = { state in
                lock.lock()
                defer { lock.unlock() }
                if resumed { return }
                if case .ready = state, let p = listener.port?.rawValue {
                    resumed = true
                    cont.resume(returning: p)
                } else if case .failed(let e) = state {
                    resumed = true
                    cont.resume(throwing: e)
                }
            }
            listener.start(queue: queue)
        }
        return (listener, port)
    }

    func testConnectThroughMockHttpProxyWithBasicAuth() async throws {
        let expectedAuth = "Basic " + Data("alice:secret".utf8).base64EncodedString()
        let (mockListener, mockPort) = try await startMockServer { conn in
            Task {
                let (header, _) = try await NWConnectionIO.receiveUntilHeaderEnd(conn, queue: self.queue, timeout: 5)
                let text = String(data: header, encoding: .utf8) ?? ""
                guard text.contains("CONNECT target.test:443 HTTP/1.1"),
                      text.contains("Proxy-Authorization: \(expectedAuth)") else {
                    try? await NWConnectionIO.send(conn, data: Data("HTTP/1.1 407 Proxy Auth Required\r\n\r\n".utf8))
                    conn.cancel()
                    return
                }
                try await NWConnectionIO.send(conn, data: Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8))
                let payload = try await NWConnectionIO.receive(conn, queue: self.queue, timeout: 5)
                try await NWConnectionIO.send(conn, data: Data("ECHO:".utf8) + payload)
                conn.cancel()
            }
        }
        defer { mockListener.cancel() }

        let relay = ProxyRelay()
        let profile = ProxyProfilePayload(
            id: "http1",
            type: .http,
            host: "127.0.0.1",
            port: Int(mockPort),
            auth: ProxyAuthPayload(username: "alice", password: "secret")
        )
        let relayPort = try await relay.start(config: TunnelConfig(profile: profile, blockAll: false))
        defer { relay.stop() }

        let client = try await UpstreamDialer.connectDirect(host: "127.0.0.1", port: relayPort, queue: queue)
        defer { client.cancel() }

        try await NWConnectionIO.send(client, data: Data("CONNECT target.test:443 HTTP/1.1\r\nHost: target.test:443\r\n\r\n".utf8))
        let (respHeader, _) = try await NWConnectionIO.receiveUntilHeaderEnd(client, queue: queue, timeout: 5)
        XCTAssertTrue(String(data: respHeader, encoding: .utf8)?.contains("200") == true)

        try await NWConnectionIO.send(client, data: Data("ping".utf8))
        let echoed = try await NWConnectionIO.receive(client, queue: queue, timeout: 5)
        XCTAssertEqual(String(data: echoed, encoding: .utf8), "ECHO:ping")
    }

    func testConnectThroughMockSocks5ProxyWithAuth() async throws {
        let (mockListener, mockPort) = try await startMockServer { conn in
            Task {
                // 1. Greeting: 05 02 00 02
                let greet = try await NWConnectionIO.receiveExact(conn, count: 4, queue: self.queue, timeout: 5)
                guard greet == Data([0x05, 0x02, 0x00, 0x02]) else { conn.cancel(); return }
                try await NWConnectionIO.send(conn, data: Data([0x05, 0x02]))

                // 2. RFC 1929 auth
                let verUlen = try await NWConnectionIO.receiveExact(conn, count: 2, queue: self.queue, timeout: 5)
                let user = try await NWConnectionIO.receiveExact(conn, count: Int(verUlen[1]), queue: self.queue, timeout: 5)
                let plen = try await NWConnectionIO.receiveExact(conn, count: 1, queue: self.queue, timeout: 5)
                let pass = try await NWConnectionIO.receiveExact(conn, count: Int(plen[0]), queue: self.queue, timeout: 5)
                guard String(data: user, encoding: .utf8) == "bob",
                      String(data: pass, encoding: .utf8) == "pw" else {
                    try? await NWConnectionIO.send(conn, data: Data([0x01, 0x01]))
                    conn.cancel()
                    return
                }
                try await NWConnectionIO.send(conn, data: Data([0x01, 0x00]))

                // 3. CONNECT ATYP=0x03
                let reqHead = try await NWConnectionIO.receiveExact(conn, count: 5, queue: self.queue, timeout: 5)
                guard reqHead[0] == 0x05, reqHead[1] == 0x01, reqHead[3] == 0x03 else { conn.cancel(); return }
                let hostAndPort = try await NWConnectionIO.receiveExact(conn, count: Int(reqHead[4]) + 2, queue: self.queue, timeout: 5)
                let host = String(data: hostAndPort.prefix(Int(reqHead[4])), encoding: .utf8)
                guard host == "socks.test" else { conn.cancel(); return }
                try await NWConnectionIO.send(conn, data: Data([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]))

                let payload = try await NWConnectionIO.receive(conn, queue: self.queue, timeout: 5)
                try await NWConnectionIO.send(conn, data: Data("SOCKS:".utf8) + payload)
                conn.cancel()
            }
        }
        defer { mockListener.cancel() }

        let relay = ProxyRelay()
        let profile = ProxyProfilePayload(
            id: "s1",
            type: .socks5,
            host: "127.0.0.1",
            port: Int(mockPort),
            auth: ProxyAuthPayload(username: "bob", password: "pw")
        )
        let relayPort = try await relay.start(config: TunnelConfig(profile: profile, blockAll: false))
        defer { relay.stop() }

        let client = try await UpstreamDialer.connectDirect(host: "127.0.0.1", port: relayPort, queue: queue)
        defer { client.cancel() }

        try await NWConnectionIO.send(client, data: Data("CONNECT socks.test:443 HTTP/1.1\r\nHost: socks.test:443\r\n\r\n".utf8))
        let (respHeader, _) = try await NWConnectionIO.receiveUntilHeaderEnd(client, queue: queue, timeout: 5)
        XCTAssertTrue(String(data: respHeader, encoding: .utf8)?.contains("200") == true)

        try await NWConnectionIO.send(client, data: Data("hello".utf8))
        let echoed = try await NWConnectionIO.receive(client, queue: queue, timeout: 5)
        XCTAssertEqual(String(data: echoed, encoding: .utf8), "SOCKS:hello")
    }

    func testFailClosedWhenBlockAllEnabled() async throws {
        let relay = ProxyRelay()
        let profile = ProxyProfilePayload(id: "p1", type: .http, host: "127.0.0.1", port: 9)
        let relayPort = try await relay.start(config: TunnelConfig(profile: profile, blockAll: true))
        defer { relay.stop() }

        let client = try await UpstreamDialer.connectDirect(host: "127.0.0.1", port: relayPort, queue: queue)
        defer { client.cancel() }

        try await NWConnectionIO.send(client, data: Data("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n".utf8))
        let (respHeader, _) = try await NWConnectionIO.receiveUntilHeaderEnd(client, queue: queue, timeout: 5)
        XCTAssertTrue(String(data: respHeader, encoding: .utf8)?.contains("502 Bad Gateway") == true)
    }

    func testFailClosedAndRecordsErrorWhenUpstreamUnreachable() async throws {
        let suite = "nomada.relay.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = SharedStore(defaults: defaults)

        let relay = ProxyRelay(store: store)
        // Port 1 on loopback is closed -> connection refused
        let profile = ProxyProfilePayload(id: "dead", type: .http, host: "127.0.0.1", port: 1)
        let relayPort = try await relay.start(config: TunnelConfig(profile: profile, blockAll: false))
        defer { relay.stop() }

        let client = try await UpstreamDialer.connectDirect(host: "127.0.0.1", port: relayPort, queue: queue)
        defer { client.cancel() }

        try await NWConnectionIO.send(client, data: Data("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n".utf8))
        let (respHeader, _) = try await NWConnectionIO.receiveUntilHeaderEnd(client, queue: queue, timeout: 5)
        XCTAssertTrue(String(data: respHeader, encoding: .utf8)?.contains("502 Bad Gateway") == true)
        XCTAssertEqual(store.takeStatus(connected: true).errorCount, 1)
    }

    func testBlacklistHostGoesDirect() async throws {
        let (echoListener, echoPort) = try await startMockServer { conn in
            Task {
                let data = try await NWConnectionIO.receive(conn, queue: self.queue, timeout: 5)
                try await NWConnectionIO.send(conn, data: Data("DIRECT:".utf8) + data)
                conn.cancel()
            }
        }
        defer { echoListener.cancel() }

        let relay = ProxyRelay()
        // Dead proxy, but 127.0.0.1 is blacklisted (should bypass proxy and connect directly)
        let profile = ProxyProfilePayload(
            id: "dead",
            type: .http,
            host: "127.0.0.1",
            port: 1,
            routingRules: RoutingRulesPayload(enabled: true, mode: "blacklist", domains: ["127.0.0.1"])
        )
        let relayPort = try await relay.start(config: TunnelConfig(profile: profile, blockAll: false))
        defer { relay.stop() }

        let client = try await UpstreamDialer.connectDirect(host: "127.0.0.1", port: relayPort, queue: queue)
        defer { client.cancel() }

        try await NWConnectionIO.send(client, data: Data("CONNECT 127.0.0.1:\(echoPort) HTTP/1.1\r\nHost: 127.0.0.1:\(echoPort)\r\n\r\n".utf8))
        let (respHeader, _) = try await NWConnectionIO.receiveUntilHeaderEnd(client, queue: queue, timeout: 5)
        XCTAssertTrue(String(data: respHeader, encoding: .utf8)?.contains("200") == true)

        try await NWConnectionIO.send(client, data: Data("ok".utf8))
        let echoed = try await NWConnectionIO.receive(client, queue: queue, timeout: 5)
        XCTAssertEqual(String(data: echoed, encoding: .utf8), "DIRECT:ok")
    }
}
