import Foundation
import Network

public enum UpstreamError: Error, Equatable, Sendable {
    case authRequired
    case authRejected
    case unreachable(String)
    case protocolError(String)
    /// The proxy works, but it couldn't get to this site.
    case targetRefused(String)
    case timeout

    var isProxyFault: Bool {
        if case .targetRefused = self { return false }
        return true
    }
}

/// Lets only the first of several callbacks through.
final class OnceFlag: @unchecked Sendable {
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

extension ProxyAuthPayload {
    /// The header that logs in to an HTTP proxy, if there is a login.
    var basicHeader: String? {
        guard !username.isEmpty else { return nil }
        return "Proxy-Authorization: Basic " + Data("\(username):\(password)".utf8).base64EncodedString()
    }
}

/// Async stream helpers over `NWConnection` with explicit timeouts.
public enum NWConnectionIO {
    public static func waitReady(_ connection: NWConnection, queue: DispatchQueue, timeout: TimeInterval) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            let once = OnceFlag()
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + timeout)
            timer.setEventHandler {
                if once.claim() {
                    connection.stateUpdateHandler = nil
                    connection.cancel()
                    cont.resume(throwing: UpstreamError.timeout)
                }
            }
            timer.resume()

            connection.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if once.claim() {
                        timer.cancel()
                        connection.stateUpdateHandler = nil
                        cont.resume()
                    }
                case .failed(let error):
                    if once.claim() {
                        timer.cancel()
                        connection.stateUpdateHandler = nil
                        cont.resume(throwing: UpstreamError.unreachable(error.localizedDescription))
                    }
                case .waiting(let error):
                    if once.claim() {
                        timer.cancel()
                        connection.stateUpdateHandler = nil
                        connection.cancel()
                        cont.resume(throwing: UpstreamError.unreachable(error.localizedDescription))
                    }
                case .cancelled:
                    if once.claim() {
                        timer.cancel()
                        connection.stateUpdateHandler = nil
                        cont.resume(throwing: UpstreamError.unreachable("cancelled"))
                    }
                default:
                    break
                }
            }
            connection.start(queue: queue)
        }
    }

    public static func send(_ connection: NWConnection, data: Data) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            connection.send(content: data, completion: .contentProcessed { error in
                if let error {
                    cont.resume(throwing: UpstreamError.unreachable(error.localizedDescription))
                } else {
                    cont.resume()
                }
            })
        }
    }

    public static func receive(
        _ connection: NWConnection,
        min: Int = 1,
        max: Int = 16_384,
        queue: DispatchQueue,
        timeout: TimeInterval
    ) async throws -> Data {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, Error>) in
            let once = OnceFlag()
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + timeout)
            timer.setEventHandler {
                if once.claim() {
                    connection.cancel()
                    cont.resume(throwing: UpstreamError.timeout)
                }
            }
            timer.resume()

            connection.receive(minimumIncompleteLength: min, maximumLength: max) { data, _, isComplete, error in
                if !once.claim() { return }
                timer.cancel()
                if let error {
                    cont.resume(throwing: UpstreamError.unreachable(error.localizedDescription))
                } else if let data, !data.isEmpty {
                    cont.resume(returning: data)
                } else if isComplete {
                    cont.resume(returning: Data())
                } else {
                    cont.resume(returning: Data())
                }
            }
        }
    }

    public static func receiveExact(
        _ connection: NWConnection,
        count: Int,
        queue: DispatchQueue,
        timeout: TimeInterval
    ) async throws -> Data {
        var buffer = Data()
        buffer.reserveCapacity(count)
        while buffer.count < count {
            let chunk = try await receive(connection, min: 1, max: count - buffer.count, queue: queue, timeout: timeout)
            if chunk.isEmpty {
                throw UpstreamError.protocolError("Unexpected EOF while reading \(count) bytes")
            }
            buffer.append(chunk)
        }
        return buffer
    }

    public static func receiveUntilHeaderEnd(
        _ connection: NWConnection,
        startingWith initial: Data = Data(),
        maxBytes: Int = 65_536,
        queue: DispatchQueue,
        timeout: TimeInterval
    ) async throws -> (header: Data, overflow: Data) {
        let delimiter = Data([0x0D, 0x0A, 0x0D, 0x0A])
        var buffer = initial
        while buffer.count < maxBytes {
            if let range = buffer.range(of: delimiter) {
                let header = Data(buffer[..<range.upperBound])
                let overflow = Data(buffer[range.upperBound...])
                return (header, overflow)
            }
            let chunk = try await receive(connection, min: 1, max: 4_096, queue: queue, timeout: timeout)
            if chunk.isEmpty {
                throw UpstreamError.protocolError("Connection closed before header end")
            }
            buffer.append(chunk)
        }
        throw UpstreamError.protocolError("HTTP header exceeded \(maxBytes) bytes")
    }
}

public enum UpstreamDialer {
    public struct DialResult {
        public let connection: NWConnection
        public let overflow: Data
    }

    /// Nomada's own connections must not go through the proxy it has set in the system.
    private static func open(_ host: String, _ port: NWEndpoint.Port, _ params: NWParameters) -> NWConnection {
        params.preferNoProxies = true
        return NWConnection(host: NWEndpoint.Host(host), port: port, using: params)
    }

    /// TLS to an address, with the certificate checked against the server's name.
    private static func tls(for host: String) -> NWParameters {
        let options = NWProtocolTLS.Options()
        if !ProxyResolver.isAddress(host) {
            sec_protocol_options_set_tls_server_name(options.securityProtocolOptions, host)
        }
        return NWParameters(tls: options)
    }

    public static func connectDirect(
        host: String,
        port: UInt16,
        queue: DispatchQueue = DispatchQueue(label: "com.legenki.nomada.dialer", qos: .userInitiated),
        timeout: TimeInterval = 8
    ) async throws -> NWConnection {
        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            throw UpstreamError.protocolError("Invalid port \(port)")
        }
        let connection = open(host, nwPort, .tcp)
        try await NWConnectionIO.waitReady(connection, queue: queue, timeout: timeout)
        return connection
    }

    /// A connection to the proxy server itself, before any request.
    static func connectToProxy(
        _ profile: ProxyProfilePayload, queue: DispatchQueue, timeout: TimeInterval
    ) async throws -> NWConnection {
        guard profile.port >= 1, profile.port <= 65_535,
              let port = NWEndpoint.Port(rawValue: UInt16(profile.port)) else {
            throw UpstreamError.protocolError("Invalid proxy port \(profile.port)")
        }
        let addresses = Array(await ProxyResolver.shared.addresses(of: profile.host).prefix(3))
        var failure: Error = UpstreamError.unreachable("Can't find \(profile.host)")
        for address in addresses {
            let connection = open(address, port, profile.type == .https ? tls(for: profile.host) : .tcp)
            do {
                try await NWConnectionIO.waitReady(connection, queue: queue, timeout: timeout / Double(addresses.count))
                return connection
            } catch {
                connection.cancel()
                failure = error
            }
        }
        ProxyResolver.shared.forget(profile.host)
        throw failure
    }

    public static func connect(
        targetHost: String,
        targetPort: UInt16,
        via profile: ProxyProfilePayload,
        queue: DispatchQueue = DispatchQueue(label: "com.legenki.nomada.dialer", qos: .userInitiated),
        timeout: TimeInterval = 8
    ) async throws -> DialResult {
        let connection = try await connectToProxy(profile, queue: queue, timeout: timeout)

        do {
            switch profile.type {
            case .http, .https:
                return try await handshakeHTTPConnect(
                    connection: connection,
                    targetHost: targetHost,
                    targetPort: targetPort,
                    auth: profile.auth,
                    queue: queue,
                    timeout: timeout
                )
            case .socks5:
                try await handshakeSOCKS5(
                    connection: connection,
                    targetHost: targetHost,
                    targetPort: targetPort,
                    auth: profile.auth,
                    queue: queue,
                    timeout: timeout
                )
                return DialResult(connection: connection, overflow: Data())
            case .pac:
                throw UpstreamError.protocolError("PAC profile cannot be dialed directly")
            }
        } catch UpstreamError.unreachable(let reason) {
            // TCP already connected (waitReady succeeded): a reset/close during handshake
            // means the server speaks a different protocol, not that it is unreachable.
            connection.cancel()
            throw UpstreamError.protocolError(reason)
        } catch {
            connection.cancel()
            throw error
        }
    }

    private static func handshakeHTTPConnect(
        connection: NWConnection,
        targetHost: String,
        targetPort: UInt16,
        auth: ProxyAuthPayload,
        queue: DispatchQueue,
        timeout: TimeInterval
    ) async throws -> DialResult {
        let authority = targetHost.contains(":") ? "[\(targetHost)]:\(targetPort)" : "\(targetHost):\(targetPort)"
        let lines = ["CONNECT \(authority) HTTP/1.1", "Host: \(authority)", auth.basicHeader].compactMap { $0 }
        let req = lines.joined(separator: "\r\n") + "\r\n\r\n"

        try await NWConnectionIO.send(connection, data: Data(req.utf8))
        let (header, overflow) = try await NWConnectionIO.receiveUntilHeaderEnd(connection, queue: queue, timeout: timeout)
        guard let headerText = String(data: header, encoding: .utf8),
              let firstLine = headerText.components(separatedBy: "\r\n").first else {
            throw UpstreamError.protocolError("Invalid HTTP proxy response")
        }
        let parts = firstLine.split(separator: " ", maxSplits: 2)
        guard parts.count >= 2, let statusCode = Int(parts[1]) else {
            throw UpstreamError.protocolError("Malformed HTTP status line: \(firstLine)")
        }
        if statusCode == 407 {
            throw auth.username.isEmpty ? UpstreamError.authRequired : UpstreamError.authRejected
        }
        if (502...504).contains(statusCode) {
            throw UpstreamError.targetRefused("HTTP proxy returned \(statusCode)")
        }
        guard (200...299).contains(statusCode) else {
            throw UpstreamError.protocolError("HTTP proxy returned \(statusCode)")
        }
        return DialResult(connection: connection, overflow: overflow)
    }

    private static func handshakeSOCKS5(
        connection: NWConnection,
        targetHost: String,
        targetPort: UInt16,
        auth: ProxyAuthPayload,
        queue: DispatchQueue,
        timeout: TimeInterval
    ) async throws {
        let hasAuth = !auth.username.isEmpty
        let greeting: [UInt8] = hasAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]
        try await NWConnectionIO.send(connection, data: Data(greeting))

        let choice = try await NWConnectionIO.receiveExact(connection, count: 2, queue: queue, timeout: timeout)
        guard choice[0] == 0x05 else {
            throw UpstreamError.protocolError("Invalid SOCKS5 version \(choice[0])")
        }
        let method = choice[1]
        if method == 0xFF {
            throw hasAuth ? UpstreamError.authRejected : UpstreamError.authRequired
        }
        if method == 0x02 {
            let userBytes = Array(auth.username.utf8)
            let passBytes = Array(auth.password.utf8)
            guard userBytes.count <= 255, passBytes.count <= 255 else {
                throw UpstreamError.protocolError("SOCKS5 credentials too long")
            }
            var authPacket: [UInt8] = [0x01, UInt8(userBytes.count)]
            authPacket.append(contentsOf: userBytes)
            authPacket.append(UInt8(passBytes.count))
            authPacket.append(contentsOf: passBytes)
            try await NWConnectionIO.send(connection, data: Data(authPacket))

            let authReply = try await NWConnectionIO.receiveExact(connection, count: 2, queue: queue, timeout: timeout)
            guard authReply[1] == 0x00 else {
                throw UpstreamError.authRejected
            }
        } else if method != 0x00 {
            throw UpstreamError.protocolError("Unsupported SOCKS5 auth method \(method)")
        }

        let connectReq: [UInt8] = try [0x05, 0x01, 0x00] + socksAddress(targetHost)
            + [UInt8(targetPort >> 8), UInt8(targetPort & 0xFF)]
        try await NWConnectionIO.send(connection, data: Data(connectReq))

        let replyHeader = try await NWConnectionIO.receiveExact(connection, count: 4, queue: queue, timeout: timeout)
        guard replyHeader[0] == 0x05 else {
            throw UpstreamError.protocolError("Invalid SOCKS5 reply version")
        }
        if (0x03...0x06).contains(replyHeader[1]) { // network or host unreachable, refused, TTL expired
            throw UpstreamError.targetRefused("SOCKS5 connect failed with code \(replyHeader[1])")
        }
        guard replyHeader[1] == 0x00 else {
            throw UpstreamError.unreachable("SOCKS5 connect failed with code \(replyHeader[1])")
        }

        switch replyHeader[3] {
        case 0x01:
            _ = try await NWConnectionIO.receiveExact(connection, count: 6, queue: queue, timeout: timeout)
        case 0x04:
            _ = try await NWConnectionIO.receiveExact(connection, count: 18, queue: queue, timeout: timeout)
        case 0x03:
            let lenByte = try await NWConnectionIO.receiveExact(connection, count: 1, queue: queue, timeout: timeout)
            _ = try await NWConnectionIO.receiveExact(connection, count: Int(lenByte[0]) + 2, queue: queue, timeout: timeout)
        default:
            throw UpstreamError.protocolError("Unknown SOCKS5 address type \(replyHeader[3])")
        }
    }

    /// Names go to the proxy as names (it resolves them); addresses as addresses.
    private static func socksAddress(_ host: String) throws -> [UInt8] {
        if host.split(separator: ".").count == 4, let v4 = IPv4Address(host) { return [0x01] + v4.rawValue }
        if host.contains(":"), let v6 = IPv6Address(host) { return [0x04] + v6.rawValue }
        let name = Array(host.utf8)
        guard name.count <= 255 else { throw UpstreamError.protocolError("Target host too long") }
        return [0x03, UInt8(name.count)] + name
    }
}
