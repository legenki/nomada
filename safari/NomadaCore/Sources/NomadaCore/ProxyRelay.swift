import Foundation
import Network

/// The local HTTP proxy the tunnel points the system at. It passes every connection
/// on through the active Nomada proxy (HTTP, HTTPS or SOCKS5), or refuses it: it never
/// falls back to a direct connection.
public final class ProxyRelay: @unchecked Sendable {
    /// How long a site may take to start answering a plain HTTP request.
    private static let answerTimeout: TimeInterval = 120
    /// Fields about one connection, not about the message.
    private static let connectionFields: Set<String> = [
        "connection", "keep-alive", "proxy-connection", "proxy-authorization",
    ]

    private let queue = DispatchQueue(label: "com.legenki.nomada.relay", qos: .userInitiated, attributes: .concurrent)
    private let lock = NSLock()
    private let store: SharedStore?
    private let onError: (@Sendable (UpstreamError) -> Void)?
    private var listener: NWListener?
    private var config = TunnelConfig(profile: nil)
    private var clients: [ObjectIdentifier: NWConnection] = [:]

    /// The listener died after it had started (the system can take its socket away).
    public var onListenerFailure: (@Sendable () -> Void)?

    public private(set) var port: UInt16?

    public init(store: SharedStore? = nil, onError: (@Sendable (UpstreamError) -> Void)? = nil) {
        self.store = store
        self.onError = onError
    }

    public func start(config: TunnelConfig) async throws -> UInt16 {
        update(config: config)
        // Find the proxy while names are still looked up without it (see `ProxyResolver`).
        if let profile = config.profile, profile.type != .pac {
            _ = await ProxyResolver.shared.addresses(of: profile.host)
        }
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: params)
        self.listener = listener

        listener.newConnectionHandler = { [weak self] connection in
            self?.handleClient(connection)
        }

        let boundPort: UInt16 = try await withCheckedThrowingContinuation { cont in
            let once = OnceFlag()
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    if let p = listener.port?.rawValue, once.claim() {
                        cont.resume(returning: p)
                    }
                case .failed(let err):
                    if once.claim() {
                        cont.resume(throwing: err)
                    } else {
                        self?.onListenerFailure?()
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

    /// Browsers keep connections open for later requests. After a change of proxy those
    /// would still leave through the old one, so close them all.
    public func update(config: TunnelConfig) {
        lock.lock()
        let changed = self.config != config
        self.config = config
        let open = changed ? Array(clients.values) : []
        lock.unlock()
        open.forEach { $0.cancel() }
    }

    public func stop() {
        listener?.cancel()
        listener = nil
        port = nil
        lock.lock()
        let open = Array(clients.values)
        lock.unlock()
        open.forEach { $0.cancel() }
    }

    private func currentConfig() -> TunnelConfig {
        lock.lock()
        defer { lock.unlock() }
        return config
    }

    private func setOpen(_ client: NWConnection, _ open: Bool) {
        lock.lock()
        clients[ObjectIdentifier(client)] = open ? client : nil
        lock.unlock()
    }

    private func handleClient(_ client: NWConnection) {
        setOpen(client, true)
        client.start(queue: queue)
        Task {
            await self.serve(client)
            client.cancel()
            self.setOpen(client, false)
        }
    }

    private func serve(_ client: NWConnection) async {
        do {
            let (headData, body) = try await NWConnectionIO.receiveUntilHeaderEnd(client, queue: queue, timeout: 15)
            let config = currentConfig()
            guard let head = HTTPHead(headData), !config.blockAll, let profile = config.profile else {
                return await refuse(client)
            }
            let parts = head.startLine.split(separator: " ", maxSplits: 2).map(String.init)
            guard parts.count == 3 else { return await refuse(client) }

            if parts[0].uppercased() == "CONNECT" {
                guard let target = parseHostPort(parts[1], defaultPort: 443) else { return await refuse(client) }
                try await serveTunnel(client, to: target, via: profile, early: body)
            } else {
                guard let target = PlainTarget(parts[1]) else { return await refuse(client) }
                try await servePlain(client, head: head, request: parts, to: target, via: profile, body: body)
            }
        } catch {
            // The connection broke; serve()'s caller closes what is left of it.
        }
    }

    // MARK: HTTPS and WebSocket (CONNECT)

    private func serveTunnel(
        _ client: NWConnection, to target: (host: String, port: UInt16), via profile: ProxyProfilePayload, early: Data
    ) async throws {
        guard let dialed = await dial(target, via: profile) else { return await refuse(client) }
        let upstream = dialed.connection
        defer { upstream.cancel() }
        try await NWConnectionIO.send(client, data: Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8))
        if !early.isEmpty { try await NWConnectionIO.send(upstream, data: early) }
        if !dialed.overflow.isEmpty { try await NWConnectionIO.send(client, data: dialed.overflow) }

        await withTaskGroup(of: Void.self) { group in
            group.addTask { await Self.pump(from: client, to: upstream) }
            group.addTask { await Self.pump(from: upstream, to: client) }
            await group.next()
            client.cancel()
            upstream.cancel()
        }
    }

    // MARK: Plain HTTP

    private func servePlain(
        _ client: NWConnection, head: HTTPHead, request: [String], to target: PlainTarget,
        via profile: ProxyProfilePayload, body: Data
    ) async throws {
        let proxied = RoutingMatcher.shouldProxy(host: target.host, rules: profile.routingRules)
        // HTTP proxies take these requests as they are; many allow CONNECT to port 443 only.
        let asProxyRequest = proxied && (profile.type == .http || profile.type == .https)

        let upstream: NWConnection
        if asProxyRequest {
            do {
                upstream = try await UpstreamDialer.connectToProxy(profile, queue: queue, timeout: 10)
            } catch {
                report(error)
                return await refuse(client)
            }
        } else {
            guard let dialed = await dial((target.host, target.port), via: profile) else { return await refuse(client) }
            upstream = dialed.connection
        }
        defer { upstream.cancel() }

        // A browser may send its next request on this connection to another site, but the
        // rest of it is passed on unread: allow one request, then close. (A WebSocket
        // keeps the connection to itself.)
        var added: [String] = head.has("upgrade") ? ["Connection: Upgrade"] : ["Connection: close"]
        if asProxyRequest, let login = profile.auth.basicHeader { added.append(login) }
        let line = asProxyRequest ? head.startLine : "\(request[0]) \(target.path) \(request[2])"
        let sent = head.data(startLine: line, dropping: Self.connectionFields, adding: added)
        try await NWConnectionIO.send(upstream, data: sent + body)

        let uplink = Task {
            await Self.pump(from: client, to: upstream)
            upstream.cancel()
        }
        defer { uplink.cancel() }
        do {
            try await answer(client, from: upstream, login: asProxyRequest ? profile.auth : nil)
        } catch {
            if error as? UpstreamError == .authRequired || error as? UpstreamError == .authRejected { report(error) }
            return await refuse(client)
        }
        await Self.pump(from: upstream, to: client)
    }

    /// Pass on the head of the answer. `login` is set when an HTTP proxy is answering.
    private func answer(_ client: NWConnection, from upstream: NWConnection, login: ProxyAuthPayload?) async throws {
        var pending = Data()
        while true {
            let (data, rest) = try await NWConnectionIO.receiveUntilHeaderEnd(
                upstream, startingWith: pending, queue: queue, timeout: Self.answerTimeout
            )
            guard let head = HTTPHead(data), let status = head.statusCode else {
                throw UpstreamError.protocolError("Not an HTTP answer")
            }
            if status == 407, let login {
                throw login.username.isEmpty ? UpstreamError.authRequired : UpstreamError.authRejected
            }
            let interim = (100...199).contains(status)
            try await NWConnectionIO.send(client, data: interim ? data : head.data(
                dropping: Self.connectionFields, adding: ["Connection: close"]
            ))
            if interim && status != 101 {
                pending = rest
                continue
            }
            if !rest.isEmpty { try await NWConnectionIO.send(client, data: rest) }
            return
        }
    }

    // MARK: Helpers

    private func dial(_ target: (host: String, port: UInt16), via profile: ProxyProfilePayload) async -> UpstreamDialer.DialResult? {
        guard RoutingMatcher.shouldProxy(host: target.host, rules: profile.routingRules) else {
            let direct = try? await UpstreamDialer.connectDirect(host: target.host, port: target.port, queue: queue, timeout: 10)
            return direct.map { UpstreamDialer.DialResult(connection: $0, overflow: Data()) }
        }
        do {
            return try await UpstreamDialer.connect(
                targetHost: target.host, targetPort: target.port, via: profile, queue: queue, timeout: 10
            )
        } catch {
            report(error)
            return nil
        }
    }

    private func report(_ error: Error) {
        let known = error as? UpstreamError ?? .unreachable(error.localizedDescription)
        // A dead site says nothing about the proxy: Failover must not react to it.
        if known.isProxyFault { store?.recordError(String(describing: known)) }
        onError?(known)
    }

    private func refuse(_ client: NWConnection) async {
        let resp = Data("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8)
        _ = try? await NWConnectionIO.send(client, data: resp)
    }

    private static func pump(from source: NWConnection, to destination: NWConnection) async {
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
