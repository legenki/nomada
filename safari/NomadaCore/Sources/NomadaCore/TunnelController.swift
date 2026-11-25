import Foundation
#if canImport(NetworkExtension)
import NetworkExtension

public final class TunnelController: @unchecked Sendable {
    public static let defaultTunnelBundleID = "com.legenki.nomada.tunnel"
    public static let vpnPermissionRequiredCode = "VPN_PERMISSION_REQUIRED"
    public static let vpnPermissionRequiredMessage = "Open the Nomada app once to allow the VPN configuration"

    private let store: SharedStore
    private let tunnelBundleID: String

    public init(
        store: SharedStore = SharedStore(),
        tunnelBundleID: String = TunnelController.defaultTunnelBundleID
    ) {
        self.store = store
        self.tunnelBundleID = tunnelBundleID
    }

    public func hasVPNConfiguration() async -> Bool {
        return (await loadManager()) != nil
    }

    public func installAndEnableVPN() async throws {
        let manager = (await loadManager()) ?? NETunnelProviderManager()
        let proto = (manager.protocolConfiguration as? NETunnelProviderProtocol) ?? NETunnelProviderProtocol()
        proto.providerBundleIdentifier = tunnelBundleID
        proto.serverAddress = "Nomada Local Proxy"
        manager.protocolConfiguration = proto
        manager.localizedDescription = "Nomada"
        manager.isEnabled = true

        try await savePreferences(manager)
        try await loadPreferences(manager)
    }

    public func apply(profile: ProxyProfilePayload?, blockAll: Bool) async -> NativeResponse {
        guard let manager = await loadManager() else {
            return NativeResponse(
                success: false,
                error: Self.vpnPermissionRequiredMessage,
                code: Self.vpnPermissionRequiredCode
            )
        }

        let config = TunnelConfig(profile: profile, blockAll: blockAll)
        store.saveConfig(config)
        store.resetErrors()

        do {
            if !manager.isEnabled {
                manager.isEnabled = true
                try await savePreferences(manager)
                try await loadPreferences(manager)
            }

            let status = manager.connection.status
            if status == .connected || status == .connecting || status == .reasserting {
                if let session = manager.connection as? NETunnelProviderSession,
                   let data = try? JSONEncoder().encode(config) {
                    try sendMessage(session, data: data)
                }
            } else {
                try manager.connection.startVPNTunnel()
            }
            return NativeResponse(success: true)
        } catch {
            return NativeResponse(success: false, error: error.localizedDescription)
        }
    }

    public func disable() async -> NativeResponse {
        store.clearConfig()
        store.resetErrors()
        if let manager = await loadManager() {
            manager.connection.stopVPNTunnel()
        }
        return NativeResponse(success: true)
    }

    public func status() async -> TunnelStatusResponse {
        let manager = await loadManager()
        let s = manager?.connection.status ?? .invalid
        let connected = (s == .connected || s == .connecting || s == .reasserting)
        return store.status(connected: connected)
    }

    private func loadManager() async -> NETunnelProviderManager? {
        let managers: [NETunnelProviderManager] = await withCheckedContinuation { cont in
            NETunnelProviderManager.loadAllFromPreferences { list, _ in
                cont.resume(returning: list ?? [])
            }
        }
        return managers.first { manager in
            (manager.protocolConfiguration as? NETunnelProviderProtocol)?.providerBundleIdentifier == tunnelBundleID
        } ?? managers.first
    }

    private func savePreferences(_ manager: NETunnelProviderManager) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            manager.saveToPreferences { error in
                if let error { cont.resume(throwing: error) }
                else { cont.resume() }
            }
        }
    }

    private func loadPreferences(_ manager: NETunnelProviderManager) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            manager.loadFromPreferences { error in
                if let error { cont.resume(throwing: error) }
                else { cont.resume() }
            }
        }
    }

    private func sendMessage(_ session: NETunnelProviderSession, data: Data) throws {
        try session.sendProviderMessage(data) { _ in }
    }
}
#endif
