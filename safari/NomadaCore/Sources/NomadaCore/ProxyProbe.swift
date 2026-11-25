import Foundation

public struct ProbeResponse: @unchecked Sendable {
    public let success: Bool
    public let type: ProxyType?
    public let rawPlace: [String: Any]?
    public let error: String?

    public init(success: Bool, type: ProxyType? = nil, rawPlace: [String: Any]? = nil, error: String? = nil) {
        self.success = success
        self.type = type
        self.rawPlace = rawPlace
        self.error = error
    }

    public func toDictionary() -> [String: Any] {
        var dict: [String: Any] = ["success": success]
        if let type { dict["type"] = type.rawValue }
        if let rawPlace { dict["rawPlace"] = rawPlace }
        if let error { dict["error"] = error }
        return dict
    }
}

/// Probes a candidate proxy server (`http` -> `socks5` -> `https`) by running an ephemeral
/// local `ProxyRelay` and issuing a single `ipwho.is` request through `URLSession`.
public enum ProxyProbe {
    private final class ErrorBox: @unchecked Sendable {
        private let lock = NSLock()
        private var errors: [UpstreamError] = []

        func append(_ error: UpstreamError) {
            lock.lock()
            errors.append(error)
            lock.unlock()
        }

        func snapshot() -> [UpstreamError] {
            lock.lock()
            defer { lock.unlock() }
            return errors
        }
    }

    public static func detect(
        target: ProbeTargetPayload,
        lookupURL: URL? = nil,
        timeout: TimeInterval = 6
    ) async -> ProbeResponse {
        let host = target.host.trimmingCharacters(in: .whitespacesAndNewlines)
        let address = "\(host):\(target.port)"
        let checkAddress = "Check the host and port — the proxy may also be down or accept only whitelisted IPs."
        let url = lookupURL ?? URL(string: "https://ipwho.is/?_=\(Int(Date().timeIntervalSince1970 * 1000))")!
        let order: [ProxyType] = [.http, .socks5, .https]

        for candidate in order {
            let errorBox = ErrorBox()
            let relay = ProxyRelay { err in
                errorBox.append(err)
            }
            let profile = ProxyProfilePayload(
                id: "probe",
                type: candidate,
                host: host,
                port: target.port,
                auth: ProxyAuthPayload(username: target.username, password: target.password)
            )

            let relayPort: UInt16
            do {
                relayPort = try await relay.start(config: TunnelConfig(profile: profile, blockAll: false))
            } catch {
                return ProbeResponse(success: false, error: "Could not start local probe relay: \(error.localizedDescription)")
            }
            defer { relay.stop() }

            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = timeout
            config.timeoutIntervalForResource = timeout
            config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            config.connectionProxyDictionary = [
                "HTTPEnable": 1,
                "HTTPProxy": "127.0.0.1",
                "HTTPPort": Int(relayPort),
                "HTTPSEnable": 1,
                "HTTPSProxy": "127.0.0.1",
                "HTTPSPort": Int(relayPort),
            ]

            let session = URLSession(configuration: config)
            defer { session.invalidateAndCancel() }

            do {
                let (data, response) = try await session.data(from: url)
                if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   json["success"] as? Bool == true {
                    return ProbeResponse(success: true, type: candidate, rawPlace: json)
                }
            } catch {
                // Fall through to inspect recorded upstream errors below.
            }

            let errors = errorBox.snapshot()
            if errors.contains(.authRejected) {
                return ProbeResponse(success: false, error: "The proxy rejected the username or password.")
            }
            if errors.contains(.authRequired) {
                return ProbeResponse(success: false, error: "This proxy needs a username and password.")
            }
            if errors.contains(.timeout) {
                return ProbeResponse(success: false, error: "\(address) didn't answer. \(checkAddress)")
            }
            if errors.contains(where: { if case .unreachable = $0 { return true }; return false }) {
                return ProbeResponse(success: false, error: "Can't connect to \(address). \(checkAddress)")
            }
        }

        let fallback = target.username.isEmpty
            ? "Couldn't get through as HTTP, SOCKS5 or HTTPS. Check the host and port, or pick the type yourself."
            : "Couldn't get through as HTTP, SOCKS5 or HTTPS. Check the host and port, and the username and password."
        return ProbeResponse(success: false, error: fallback)
    }
}
