import Foundation
import NetworkExtension
import NomadaCore

final class PacketTunnelProvider: NEPacketTunnelProvider {
    private let store = SharedStore()
    private lazy var relay = ProxyRelay(store: store)
    private var currentConfig: TunnelConfig = TunnelConfig(profile: nil, blockAll: false)

    override func startTunnel(options: [String: NSObject]?, completionHandler: @escaping (Error?) -> Void) {
        let config = store.loadConfig() ?? TunnelConfig(profile: nil, blockAll: false)
        currentConfig = config

        Task {
            do {
                let port = try await relay.start(config: config)
                try await applySettings(for: config, relayPort: port)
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
        guard let nextConfig = try? JSONDecoder().decode(TunnelConfig.self, from: messageData) else {
            completionHandler?(nil)
            return
        }
        let prevPac = currentConfig.profile?.type == .pac
        let nextPac = nextConfig.profile?.type == .pac
        let pacChanged = prevPac != nextPac || (nextPac && currentConfig.profile?.pacUrl != nextConfig.profile?.pacUrl)

        currentConfig = nextConfig
        relay.update(config: nextConfig)

        if pacChanged, let port = relay.port {
            Task {
                try? await applySettings(for: nextConfig, relayPort: port)
                completionHandler?(Data("ok".utf8))
            }
        } else {
            completionHandler?(Data("ok".utf8))
        }
    }

    private func applySettings(for config: TunnelConfig, relayPort: UInt16) async throws {
        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")
        settings.mtu = 1500

        let ipv4 = NEIPv4Settings(addresses: ["198.18.0.1"], subnetMasks: ["255.255.255.0"])
        ipv4.includedRoutes = []
        settings.ipv4Settings = ipv4

        let proxy = NEProxySettings()
        if !config.blockAll,
           let profile = config.profile,
           profile.type == .pac,
           let pacURL = URL(string: profile.pacUrl) {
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
