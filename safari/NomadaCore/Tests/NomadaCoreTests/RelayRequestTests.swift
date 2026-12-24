import XCTest
import Network
@testable import NomadaCore

/// What the relay sends upstream, and which failures it blames on the proxy.
final class RelayRequestTests: XCTestCase {
    private let queue = DispatchQueue(label: "com.legenki.nomada.requesttest", attributes: .concurrent)
    private var listeners: [NWListener] = []
    private var relays: [ProxyRelay] = []
    private var clients: [NWConnection] = []

    override func tearDown() {
        clients.forEach { $0.cancel() }
        relays.forEach { $0.stop() }
        listeners.forEach { $0.cancel() }
        clients = []; relays = []; listeners = []
    }

    /// Everything a mock server was sent, in order.
    private final class Log: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [Data] = []
        func add(_ data: Data) { lock.lock(); items.append(data); lock.unlock() }
        var all: [Data] { lock.lock(); defer { lock.unlock() }; return items }
        var text: [String] { all.map { String(decoding: $0, as: UTF8.self) } }
    }

    private func serve(_ handler: @escaping @Sendable (NWConnection) async throws -> Void) async throws -> Int {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        listeners.append(listener)
        let queue = self.queue
        listener.newConnectionHandler = { conn in
            conn.start(queue: queue)
            Task { do { try await handler(conn) } catch { conn.cancel() } }
        }
        let ready = expectation(description: "listening")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        listener.start(queue: queue)
        await fulfillment(of: [ready], timeout: 5)
        return Int(listener.port!.rawValue)
    }

    /// An HTTP server (or HTTP proxy) that logs each request head and gives a fixed answer.
    private func httpServer(_ log: Log, answer: String) async throws -> Int {
        let queue = self.queue
        return try await serve { conn in
            while true {
                let (head, _) = try await NWConnectionIO.receiveUntilHeaderEnd(conn, queue: queue, timeout: 5)
                log.add(head)
                try await NWConnectionIO.send(conn, data: Data(answer.utf8))
            }
        }
    }

    private func relay(_ profile: ProxyProfilePayload, store: SharedStore? = nil) async throws -> ProxyRelay {
        let relay = ProxyRelay(store: store)
        relays.append(relay)
        _ = try await relay.start(config: TunnelConfig(profile: profile))
        return relay
    }

    private func client(of relay: ProxyRelay) async throws -> NWConnection {
        let conn = try await UpstreamDialer.connectDirect(host: "127.0.0.1", port: relay.port!, queue: queue)
        clients.append(conn)
        return conn
    }

    private func ask(_ conn: NWConnection, _ request: String) async throws -> String {
        try await NWConnectionIO.send(conn, data: Data(request.utf8))
        let (head, _) = try await NWConnectionIO.receiveUntilHeaderEnd(conn, queue: queue, timeout: 5)
        return String(decoding: head, as: UTF8.self)
    }

    private func store() -> SharedStore {
        let suite = "nomada.request.test.\(UUID().uuidString)"
        addTeardownBlock { UserDefaults().removePersistentDomain(forName: suite) }
        return SharedStore(defaults: UserDefaults(suiteName: suite)!)
    }

    /// Everything goes direct: the proxy itself is a closed port.
    private let direct = ProxyProfilePayload(
        id: "direct", type: .http, host: "127.0.0.1", port: 1,
        routingRules: RoutingRulesPayload(enabled: true, mode: "blacklist", domains: ["*"])
    )

    private let ok = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n"

    // MARK: Plain HTTP

    func testPlainRequestKeepsItsPathExactly() async throws {
        let log = Log()
        let port = try await httpServer(log, answer: ok)
        let conn = try await client(of: relay(direct))
        _ = try await ask(conn, "GET http://127.0.0.1:\(port)/a%20b/c%2Fd/?q=%20x&y HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n\r\n")
        XCTAssertEqual(log.text.first?.components(separatedBy: "\r\n").first, "GET /a%20b/c%2Fd/?q=%20x&y HTTP/1.1")
    }

    func testPlainConnectionIsNotReusedForAnotherSite() async throws {
        let log = Log()
        let port = try await httpServer(log, answer: ok)
        let conn = try await client(of: relay(direct))
        let answer = try await ask(conn, "GET http://127.0.0.1:\(port)/ HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nConnection: keep-alive\r\n\r\n")
        // The next request on this connection could be for a different host, which
        // would reach this one: both sides must be told to close it.
        XCTAssertTrue(answer.contains("Connection: close"), answer)
        XCTAssertFalse(answer.lowercased().contains("keep-alive"), answer)
        XCTAssertTrue(log.text[0].contains("Connection: close"), log.text[0])
        XCTAssertFalse(log.text[0].lowercased().contains("keep-alive"), log.text[0])
    }

    func testPlainRequestGoesToHttpProxyWithoutConnect() async throws {
        let log = Log()
        let port = try await httpServer(log, answer: ok)
        let proxy = ProxyProfilePayload(id: "p", type: .http, host: "127.0.0.1", port: port,
                                        auth: ProxyAuthPayload(username: "alice", password: "secret"))
        let conn = try await client(of: relay(proxy))
        let answer = try await ask(conn, "GET http://site.test/x HTTP/1.1\r\nHost: site.test\r\n\r\n")
        XCTAssertTrue(answer.hasPrefix("HTTP/1.1 200"), answer)
        // Many HTTP proxies only allow CONNECT to port 443.
        XCTAssertTrue(log.text[0].hasPrefix("GET http://site.test/x HTTP/1.1\r\n"), log.text[0])
        XCTAssertTrue(log.text[0].contains("Proxy-Authorization: Basic \(Data("alice:secret".utf8).base64EncodedString())"), log.text[0])
    }

    func testRejectedLoginOnPlainRequestFailsClosedAndCounts() async throws {
        let log = Log(), store = store()
        let port = try await httpServer(log, answer: "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\nContent-Length: 0\r\n\r\n")
        let proxy = ProxyProfilePayload(id: "p", type: .http, host: "127.0.0.1", port: port)
        let conn = try await client(of: relay(proxy, store: store))
        let answer = try await ask(conn, "GET http://site.test/ HTTP/1.1\r\nHost: site.test\r\n\r\n")
        XCTAssertTrue(answer.hasPrefix("HTTP/1.1 502"), answer)
        XCTAssertEqual(store.takeStatus(connected: true).errorCount, 1)
    }

    // MARK: SOCKS5 addresses

    private func socksServer(_ log: Log, reply: UInt8) async throws -> Int {
        let queue = self.queue
        return try await serve { conn in
            _ = try await NWConnectionIO.receiveExact(conn, count: 3, queue: queue, timeout: 5)
            try await NWConnectionIO.send(conn, data: Data([0x05, 0x00]))
            log.add(try await NWConnectionIO.receive(conn, queue: queue, timeout: 5))
            try await NWConnectionIO.send(conn, data: Data([0x05, reply, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            // Then echo, for as long as the other side keeps the connection open.
            while true {
                let data = try await NWConnectionIO.receive(conn, queue: queue, timeout: 30)
                if data.isEmpty { return conn.cancel() }
                try await NWConnectionIO.send(conn, data: data)
            }
        }
    }

    func testSocksSendsAddressesAsAddresses() async throws {
        let log = Log()
        let port = try await socksServer(log, reply: 0)
        let relay = try await relay(ProxyProfilePayload(id: "s", type: .socks5, host: "127.0.0.1", port: port))
        for target in ["192.0.2.7:443", "[2001:db8::1]:443", "name.test:443"] {
            let answer = try await ask(try await client(of: relay), "CONNECT \(target) HTTP/1.1\r\nHost: \(target)\r\n\r\n")
            XCTAssertTrue(answer.hasPrefix("HTTP/1.1 200"), answer)
        }
        let v6: [UInt8] = [0x20, 0x01, 0x0D, 0xB8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]
        XCTAssertEqual(log.all[0], Data([5, 1, 0, 1, 192, 0, 2, 7, 1, 187]))
        XCTAssertEqual(log.all[1], Data([5, 1, 0, 4] + v6 + [1, 187]))
        XCTAssertEqual(log.all[2], Data([5, 1, 0, 3, 9] + Array("name.test".utf8) + [1, 187]))
    }

    // MARK: Whose fault it is

    func testDeadSiteIsNotAProxyError() async throws {
        let store = store()
        let socks = try await socksServer(Log(), reply: 4) // host unreachable
        let http = try await httpServer(Log(), answer: "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
        for profile in [
            ProxyProfilePayload(id: "s", type: .socks5, host: "127.0.0.1", port: socks),
            ProxyProfilePayload(id: "h", type: .http, host: "127.0.0.1", port: http),
        ] {
            let conn = try await client(of: relay(profile, store: store))
            let answer = try await ask(conn, "CONNECT dead.test:443 HTTP/1.1\r\nHost: dead.test:443\r\n\r\n")
            XCTAssertTrue(answer.hasPrefix("HTTP/1.1 502"), answer)
        }
        XCTAssertEqual(store.takeStatus(connected: true).errorCount, 0)
    }

    func testErrorsAreReportedOnce() {
        let store = store()
        store.recordError("refused")
        XCTAssertEqual(store.takeStatus(connected: true).errorCount, 1)
        XCTAssertEqual(store.takeStatus(connected: true), TunnelStatusResponse(connected: true, errorCount: 0))
    }

    // MARK: Switching proxies

    func testSwitchingProxyDropsOpenConnections() async throws {
        let log = Log()
        let port = try await socksServer(log, reply: 0)
        let first = ProxyProfilePayload(id: "a", type: .socks5, host: "127.0.0.1", port: port)
        let relay = try await relay(first)
        let conn = try await client(of: relay)
        let answer = try await ask(conn, "CONNECT site.test:443 HTTP/1.1\r\nHost: site.test:443\r\n\r\n")
        XCTAssertTrue(answer.hasPrefix("HTTP/1.1 200"), answer)

        // The same settings again leave it alone...
        relay.update(config: TunnelConfig(profile: first))
        try await NWConnectionIO.send(conn, data: Data("x".utf8))
        let echo = try await NWConnectionIO.receive(conn, queue: queue, timeout: 2)
        XCTAssertEqual(echo, Data("x".utf8))

        // ...a new proxy must not leave the browser talking through the old one.
        relay.update(config: TunnelConfig(profile: ProxyProfilePayload(id: "b", type: .socks5, host: "127.0.0.1", port: 1)))
        do {
            let rest = try await NWConnectionIO.receive(conn, queue: queue, timeout: 2)
            XCTAssertEqual(rest, Data())
        } catch UpstreamError.timeout {
            XCTFail("The old connection is still open")
        } catch {}
    }
}
