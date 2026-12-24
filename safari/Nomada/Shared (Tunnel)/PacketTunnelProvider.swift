import Foundation
import NetworkExtension
import NomadaCore

final class PacketTunnelProvider: NEPacketTunnelProvider {
    private let store = SharedStore()
    private lazy var relay = ProxyRelay(store: store)
    private var currentConfig = TunnelConfig(profile: nil)
    /// How long the tunnel holds the default route when it starts (see `startTunnel`).
    private static let takeOverTime: UInt64 = 200_000_000

    override func startTunnel(options: [String: NSObject]?, completionHandler: @escaping (Error?) -> Void) {
        // Switched on in the system settings while Nomada is off: there is nowhere to
        // send traffic, and an idle tunnel would block all of it.
        guard let config = store.loadConfig(), config.profile != nil || config.blockAll else {
            completionHandler(TunnelError.nomadaIsOff)
            return
        }
        currentConfig = config
        relay.onListenerFailure = { [weak self] in self?.restartRelay() }

        Task {
            do {
                let port = try await relay.start(config: config)
                // A new proxy setting only affects new connections: Safari would go on using
                // the ones it has open, and those sites would still see the real address.
                // Holding the default route for a moment (with `enforceRoutes`) cuts them.
                try await applySettings(for: config, relayPort: port, takeOver: TakeOver(dnsServers: SystemDNS.servers()))
                try await Task.sleep(nanoseconds: Self.takeOverTime)
                try await applySettings(for: config, relayPort: port)
                store.resetErrors() // requests cut off just now aren't the proxy's fault
                completionHandler(nil)
            } catch {
                relay.stop()
                completionHandler(error)
            }
        }
    }

    override func stopTunnel(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        relay.stop()
        completionHandler()
    }

    override func handleAppMessage(_ messageData: Data, completionHandler: ((Data?) -> Void)?) {
        guard let next = try? JSONDecoder().decode(TunnelConfig.self, from: messageData), let port = relay.port else {
            completionHandler?(nil)
            return
        }
        let settingsChanged = Self.systemPAC(for: currentConfig) != Self.systemPAC(for: next)
        currentConfig = next
        relay.update(config: next)
        guard settingsChanged else {
            completionHandler?(Data("ok".utf8))
            return
        }
        Task {
            do {
                try await applySettings(for: next, relayPort: port)
                completionHandler?(Data("ok".utf8))
            } catch {
                completionHandler?(nil)
            }
        }
    }

    /// The relay's socket is gone. Requests fail until it listens again (on a new port).
    private func restartRelay() {
        let config = currentConfig
        Task {
            do {
                relay.stop()
                let port = try await relay.start(config: config)
                try await applySettings(for: config, relayPort: port)
            } catch {
                cancelTunnelWithError(error)
            }
        }
    }

    /// The PAC script the system should run itself, if that's how this config routes.
    private static func systemPAC(for config: TunnelConfig) -> URL? {
        guard !config.blockAll, let profile = config.profile, profile.type == .pac else { return nil }
        return URL(string: profile.pacUrl)
    }

    private func applySettings(for config: TunnelConfig, relayPort: UInt16, takeOver: TakeOver? = nil) async throws {
        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")
        settings.mtu = 1500

        let ipv4 = NEIPv4Settings(addresses: ["198.18.0.1"], subnetMasks: ["255.255.255.0"])
        ipv4.includedRoutes = []
        if let takeOver {
            ipv4.includedRoutes = [.default()]
            ipv4.excludedRoutes = takeOver.excludedIPv4.map {
                NEIPv4Route(destinationAddress: $0.address, subnetMask: $0.subnetMask)
            }
            let ipv6 = NEIPv6Settings(addresses: ["fd6e:6f6d:6164::1"], networkPrefixLengths: [64])
            ipv6.includedRoutes = [.default()]
            ipv6.excludedRoutes = takeOver.excludedIPv6.map {
                NEIPv6Route(destinationAddress: $0.address, networkPrefixLength: NSNumber(value: $0.prefix))
            }
            settings.ipv6Settings = ipv6
            if !takeOver.dnsServers.isEmpty {
                settings.dnsSettings = NEDNSSettings(servers: takeOver.dnsServers)
            }
        }
        settings.ipv4Settings = ipv4

        let proxy = NEProxySettings()
        if let pacURL = Self.systemPAC(for: config) {
            proxy.autoProxyConfigurationEnabled = true
            proxy.proxyAutoConfigurationURL = pacURL
            proxy.httpEnabled = false
            proxy.httpsEnabled = false
        } else {
            let local = NEProxyServer(address: "127.0.0.1", port: Int(relayPort))
            proxy.httpEnabled = true
            proxy.httpServer = local
            proxy.httpsEnabled = true
            proxy.httpsServer = local
            proxy.autoProxyConfigurationEnabled = false
        }
        proxy.matchDomains = [""]
        settings.proxySettings = proxy

        try await setTunnelNetworkSettings(settings)
    }
}

private enum TunnelError: LocalizedError {
    case nomadaIsOff

    var errorDescription: String? { "Turn Nomada on in Safari instead" }
}
