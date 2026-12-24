import Foundation
#if canImport(NetworkExtension)
import NetworkExtension

public final class TunnelController: @unchecked Sendable {
    public static let defaultTunnelBundleID = "com.legenki.nomada.tunnel"
    public static let vpnPermissionRequiredCode = "VPN_PERMISSION_REQUIRED"
    public static let vpnPermissionRequiredMessage = "Open the Nomada app once to allow the VPN configuration"

    private let store: SharedStore
    private let tunnelBundleID: String
    private let lock = NSLock()
    private var known: NETunnelProviderManager?

    public init(
        store: SharedStore = SharedStore(),
        tunnelBundleID: String = TunnelController.defaultTunnelBundleID
    ) {
        self.store = store
        self.tunnelBundleID = tunnelBundleID
    }

    public func hasVPNConfiguration() async -> Bool {
        return (await knownManager()) != nil
    }

    public func installAndEnableVPN() async throws {
        let manager = (await loadManager()) ?? NETunnelProviderManager()
        let proto = (manager.protocolConfiguration as? NETunnelProviderProtocol) ?? NETunnelProviderProtocol()
        proto.providerBundleIdentifier = tunnelBundleID
        proto.serverAddress = "Nomada Local Proxy"
        proto.enforceRoutes = true
        manager.protocolConfiguration = proto
        manager.localizedDescription = "Nomada"
        manager.isEnabled = true

        try await savePreferences(manager)
        try await loadPreferences(manager)
    }

    /// Route through `profile` (or refuse everything, with `blockAll`). Returns once the
    /// tunnel really is up with these settings: the extension looks up the exit location next.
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
            // Without `enforceRoutes` the tunnel can't cut connections that are already open.
            if !manager.isEnabled || manager.protocolConfiguration?.enforceRoutes != true {
                manager.isEnabled = true
                manager.protocolConfiguration?.enforceRoutes = true
                try await savePreferences(manager)
                try await loadPreferences(manager)
            }

            let connection = manager.connection
            if connection.status == .disconnecting {
                _ = await wait(for: .down, connection)
            }
            // A tunnel that is already starting may have read the previous settings.
            let running = Self.phase(of: connection.status) != .down
            if !running { try connection.startVPNTunnel() }
            guard await wait(for: .up, connection) else {
                let reason = await lastError(of: connection)
                return NativeResponse(success: false, error: reason ?? "The Nomada tunnel didn't start")
            }
            if running, !(await send(config, to: connection)) {
                return NativeResponse(success: false, error: "The Nomada tunnel didn't take the new proxy")
            }
            return NativeResponse(success: true)
        } catch {
            return NativeResponse(success: false, error: error.localizedDescription)
        }
    }

    /// Returns once the tunnel is down, so that a look-up after it shows the real location.
    public func disable() async -> NativeResponse {
        store.clearConfig()
        store.resetErrors()
        if let manager = await loadManager(), Self.phase(of: manager.connection.status) != .down {
            manager.connection.stopVPNTunnel()
            guard await wait(for: .down, manager.connection) else {
                return NativeResponse(success: false, error: "The Nomada tunnel didn't stop")
            }
        }
        return NativeResponse(success: true)
    }

    public func isRunning() async -> Bool {
        guard let manager = await knownManager() else { return false }
        return manager.connection.status != .disconnecting && Self.phase(of: manager.connection.status) != .down
    }

    public func status() async -> TunnelStatusResponse {
        store.takeStatus(connected: await isRunning())
    }

    private static func phase(of status: NEVPNStatus) -> TunnelPhase {
        switch status {
        case .connected: return .up
        case .connecting, .reasserting, .disconnecting: return .changing
        default: return .down
        }
    }

    private func wait(for goal: TunnelPhase, _ connection: NEVPNConnection) async -> Bool {
        await waitForTunnel(goal, timeout: 15) { Self.phase(of: connection.status) }
    }

    private func lastError(of connection: NEVPNConnection) async -> String? {
        await withCheckedContinuation { cont in
            connection.fetchLastDisconnectError { cont.resume(returning: $0?.localizedDescription) }
        }
    }

    /// Hands new settings to the running tunnel; true once it uses them.
    private func send(_ config: TunnelConfig, to connection: NEVPNConnection) async -> Bool {
        guard let session = connection as? NETunnelProviderSession,
              let data = try? JSONEncoder().encode(config) else { return false }
        return await withCheckedContinuation { cont in
            let once = OnceFlag()
            DispatchQueue.global().asyncAfter(deadline: .now() + 5) {
                if once.claim() { cont.resume(returning: false) }
            }
            do {
                try session.sendProviderMessage(data) { reply in
                    if once.claim() { cont.resume(returning: reply != nil) }
                }
            } catch {
                if once.claim() { cont.resume(returning: false) }
            }
        }
    }

    /// For polling: every load creates new managers that the system keeps updating, so
    /// loading each time would pile them up. A removed configuration reads as `.invalid`.
    private func knownManager() async -> NETunnelProviderManager? {
        if let manager = lock.withLock({ known }), manager.connection.status != .invalid { return manager }
        return await loadManager()
    }

    private func loadManager() async -> NETunnelProviderManager? {
        let managers: [NETunnelProviderManager] = await withCheckedContinuation { cont in
            NETunnelProviderManager.loadAllFromPreferences { list, _ in
                cont.resume(returning: list ?? [])
            }
        }
        let manager = managers.first { manager in
            (manager.protocolConfiguration as? NETunnelProviderProtocol)?.providerBundleIdentifier == tunnelBundleID
        } ?? managers.first
        lock.withLock { known = manager }
        return manager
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
}
#endif
