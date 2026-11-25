import XCTest
import Network
@testable import NomadaCore

final class ProxyProbeTests: XCTestCase {
    private let queue = DispatchQueue(label: "com.legenki.nomada.probetest", attributes: .concurrent)

    private final class OnceFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var done = false
        func claim() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if done { return false }
            done = true
            return true
        }
    }

    private func startMockServer(handler: @escaping @Sendable (NWConnection) -> Void) async throws -> (NWListener, UInt16) {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        listener.newConnectionHandler = { conn in
            conn.start(queue: self.queue)
            handler(conn)
        }
        let port: UInt16 = try await withCheckedThrowingContinuation { cont in
            let once = OnceFlag()
            listener.stateUpdateHandler = { state in
                if case .ready = state, let p = listener.port?.rawValue, once.claim() {
                    cont.resume(returning: p)
                } else if case .failed(let e) = state, once.claim() {
                    cont.resume(throwing: e)
                }
            }
            listener.start(queue: queue)
        }
        return (listener, port)
    }

    func testDetectsSocks5AfterHttpFails() async throws {
        let body = #"{"success":true,"ip":"198.51.100.77","country":"Germany","country_code":"DE","city":"Berlin","latitude":52.52,"longitude":13.40,"timezone":{"id":"Europe/Berlin"}}"#
        let httpResp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"

        // Mock SOCKS5 server that rejects HTTP text and serves the JSON response over SOCKS5.
        let (mockListener, mockPort) = try await startMockServer { conn in
            let q = self.queue
            _ = Task {
                guard let first = try? await NWConnectionIO.receiveExact(conn, count: 1, queue: q, timeout: 3),
                      first[0] == 0x05 else {
                    conn.cancel()
                    return
                }
                guard let nMethods = try? await NWConnectionIO.receiveExact(conn, count: 1, queue: q, timeout: 3),
                      let _ = try? await NWConnectionIO.receiveExact(conn, count: Int(nMethods[0]), queue: q, timeout: 3) else {
                    conn.cancel()
                    return
                }
                try? await NWConnectionIO.send(conn, data: Data([0x05, 0x00]))
                guard let reqHead = try? await NWConnectionIO.receiveExact(conn, count: 5, queue: q, timeout: 3),
                      let _ = try? await NWConnectionIO.receiveExact(conn, count: Int(reqHead[4]) + 2, queue: q, timeout: 3) else {
                    conn.cancel()
                    return
                }
                try? await NWConnectionIO.send(conn, data: Data([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]))
                _ = try? await NWConnectionIO.receiveUntilHeaderEnd(conn, queue: q, timeout: 3)
                try? await NWConnectionIO.send(conn, data: Data(httpResp.utf8))
                conn.cancel()
            }
        }
        defer { mockListener.cancel() }

        let result = await ProxyProbe.detect(
            target: ProbeTargetPayload(host: "127.0.0.1", port: Int(mockPort)),
            lookupURL: URL(string: "http://ipwho.test/")!,
            timeout: 3
        )
        XCTAssertTrue(result.success)
        XCTAssertEqual(result.type, .socks5)
        XCTAssertEqual(result.rawPlace?["ip"] as? String, "198.51.100.77")
        XCTAssertEqual(result.rawPlace?["city"] as? String, "Berlin")
    }

    func testReportsRejectedCredentials() async throws {
        let (mockListener, mockPort) = try await startMockServer { conn in
            let q = self.queue
            _ = Task {
                _ = try? await NWConnectionIO.receiveUntilHeaderEnd(conn, queue: q, timeout: 3)
                try? await NWConnectionIO.send(conn, data: Data("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n".utf8))
                conn.cancel()
            }
        }
        defer { mockListener.cancel() }

        let result = await ProxyProbe.detect(
            target: ProbeTargetPayload(host: "127.0.0.1", port: Int(mockPort), username: "alice", password: "wrong"),
            lookupURL: URL(string: "http://ipwho.test/")!,
            timeout: 3
        )
        XCTAssertFalse(result.success)
        XCTAssertEqual(result.error, "The proxy rejected the username or password.")
    }

    func testReportsUnreachable() async {
        let result = await ProxyProbe.detect(
            target: ProbeTargetPayload(host: "127.0.0.1", port: 1),
            lookupURL: URL(string: "http://ipwho.test/")!,
            timeout: 3
        )
        XCTAssertFalse(result.success)
        XCTAssertTrue(result.error?.contains("Can't connect to 127.0.0.1:1") == true)
    }
}
