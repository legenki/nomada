import Foundation
import Network

/// Lightweight local HTTP/CONNECT proxy relay that forwards connections to the active
/// Nomada upstream proxy (HTTP, HTTPS, or SOCKS5 with RFC 1929 auth) or fails closed.
public final class ProxyRelay: @unchecked Sendable {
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

    private let queue = DispatchQueue(label: "com.legenki.nomada.relay", qos: .userInitiated, attributes: .concurrent)
    private let lock = NSLock()
    private let store: SharedStore?
    private let onError: (@Sendable (UpstreamError) -> Void)?
    private var listener: NWListener?
    private var config: TunnelConfig = TunnelConfig(profile: nil, blockAll: false)

    public private(set) var port: UInt16?

    public init(store: SharedStore? = nil, onError: (@Sendable (UpstreamError) -> Void)? = nil) {
        self.store = store
        self.onError = onError
    }

    public func start(config: TunnelConfig) async throws -> UInt16 {
        update(config: config)
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener

        listener.newConnectionHandler = { [weak self] connection in
            self?.handleClient(connection)
        }

        let boundPort: UInt16 = try await withCheckedThrowingContinuation { cont in
            let once = OnceFlag()
            listener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if let p = listener.port?.rawValue, once.claim() {
                        cont.resume(returning: p)
                    }
                case .failed(let err):
                    if once.claim() {
                        cont.resume(throwing: err)
                    }
                case .cancelled:
                    if once.claim() {
                        cont.resume(throwing: UpstreamError.unreachable("Listener cancelled"))
                    }
                default:
                    break
                }
            }
            listener.start(queue: self.queue)
        }

        self.port = boundPort
        return boundPort
    }

    public func update(config: TunnelConfig) {
        lock.lock()
        self.config = config
        lock.unlock()
    }

    public func stop() {
        listener?.cancel()
        listener = nil
        port = nil
    }

    private func currentConfig() -> TunnelConfig {
        lock.lock()
        defer { lock.unlock() }
        return config
    }

    private func handleClient(_ client: NWConnection) {
        client.start(queue: queue)
        Task {
            await self.serve(client)
        }
    }

    private func serve(_ client: NWConnection) async {
        do {
            let (headerData, overflow) = try await NWConnectionIO.receiveUntilHeaderEnd(client, queue: queue, timeout: 15)
            guard let headerText = String(data: headerData, encoding: .utf8) else {
                await sendBadGatewayAndClose(client)
                return
            }

            let lines = headerText.components(separatedBy: "\r\n")
            guard let requestLine = lines.first else {
                await sendBadGatewayAndClose(client)
                return
            }
            let parts = requestLine.split(separator: " ", maxSplits: 2)
            guard parts.count == 3 else {
                await sendBadGatewayAndClose(client)
                return
            }

            let method = String(parts[0])
            let target = String(parts[1])
            let version = String(parts[2])

            let cfg = currentConfig()
            guard !cfg.blockAll, let profile = cfg.profile else {
                await sendBadGatewayAndClose(client)
                return
            }

            let isConnect = method.uppercased() == "CONNECT"
            let targetHost: String
            let targetPort: UInt16
            var rewrittenRequest: Data?

            if isConnect {
                guard let parsed = Self.parseHostPort(target, defaultPort: 443) else {
                    await sendBadGatewayAndClose(client)
                    return
                }
                targetHost = parsed.host
                targetPort = parsed.port
            } else {
                guard let url = URL(string: target), let host = url.host else {
                    await sendBadGatewayAndClose(client)
                    return
                }
                targetHost = host
                targetPort = UInt16(url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80))
                let path = (url.path.isEmpty ? "/" : url.path) + (url.query.map { "?\($0)" } ?? "")
                var outLines: [String] = ["\(method) \(path) \(version)"]
                for line in lines.dropFirst() where !line.isEmpty {
                    let lower = line.lowercased()
                    if lower.hasPrefix("proxy-connection:") || lower.hasPrefix("proxy-authorization:") {
                        continue
                    }
                    outLines.append(line)
                }
                rewrittenRequest = Data((outLines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
            }

            let useProxy = RoutingMatcher.shouldProxy(host: targetHost, rules: profile.routingRules)
            let upstream: NWConnection
            var upstreamOverflow = Data()

            do {
                if useProxy {
                    let result = try await UpstreamDialer.connect(
                        targetHost: targetHost,
                        targetPort: targetPort,
                        via: profile,
                        queue: queue,
                        timeout: 10
                    )
                    upstream = result.connection
                    upstreamOverflow = result.overflow
                } else {
                    upstream = try await UpstreamDialer.connectDirect(
                        host: targetHost,
                        port: targetPort,
                        queue: queue,
                        timeout: 10
                    )
                }
            } catch {
                if useProxy {
                    store?.recordError(String(describing: error))
                    if let upstreamErr = error as? UpstreamError {
                        onError?(upstreamErr)
                    } else {
                        onError?(.unreachable(error.localizedDescription))
                    }
                }
                await sendBadGatewayAndClose(client)
                return
            }

            if isConnect {
                try await NWConnectionIO.send(client, data: Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8))
                if !overflow.isEmpty {
                    try await NWConnectionIO.send(upstream, data: overflow)
                }
                if !upstreamOverflow.isEmpty {
                    try await NWConnectionIO.send(client, data: upstreamOverflow)
                }
            } else if let rewrittenRequest {
                var initial = rewrittenRequest
                if !overflow.isEmpty { initial.append(overflow) }
                try await NWConnectionIO.send(upstream, data: initial)
                if !upstreamOverflow.isEmpty {
                    try await NWConnectionIO.send(client, data: upstreamOverflow)
                }
            }

            await Self.pumpBidirectional(client, upstream)
        } catch {
            client.cancel()
        }
    }

    private func sendBadGatewayAndClose(_ client: NWConnection) async {
        let resp = Data("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
        _ = try? await NWConnectionIO.send(client, data: resp)
        client.cancel()
    }

    private static func parseHostPort(_ authority: String, defaultPort: UInt16) -> (host: String, port: UInt16)? {
        if authority.hasPrefix("["), let close = authority.firstIndex(of: "]") {
            let host = String(authority[authority.index(after: authority.startIndex)..<close])
            let rest = authority[authority.index(after: close)...]
            if rest.hasPrefix(":"), let p = UInt16(rest.dropFirst()) {
                return (host, p)
            }
            return (host, defaultPort)
        }
        if let colon = authority.lastIndex(of: ":"), let p = UInt16(authority[authority.index(after: colon)...]) {
            let host = String(authority[..<colon])
            return host.isEmpty ? nil : (host, p)
        }
        return authority.isEmpty ? nil : (authority, defaultPort)
    }

    private static func pumpBidirectional(_ a: NWConnection, _ b: NWConnection) async {
        await withTaskGroup(of: Void.self) { group in
            group.addTask { await pumpOneWay(from: a, to: b) }
            group.addTask { await pumpOneWay(from: b, to: a) }
            await group.next()
            a.cancel()
            b.cancel()
            group.cancelAll()
        }
    }

    private static func pumpOneWay(from source: NWConnection, to destination: NWConnection) async {
        while true {
            let done: Bool = await withCheckedContinuation { cont in
                source.receive(minimumIncompleteLength: 1, maximumLength: 32_768) { data, _, isComplete, error in
                    if let data, !data.isEmpty {
                        destination.send(content: data, completion: .contentProcessed { sendErr in
                            cont.resume(returning: sendErr != nil || isComplete || error != nil)
                        })
                    } else {
                        cont.resume(returning: true)
                    }
                }
            }
            if done { break }
        }
    }
}
