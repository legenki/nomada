import Foundation

public final class SharedStore: @unchecked Sendable {
    public static let appGroupID = "group.com.legenki.nomada"

    private enum Key {
        static let config = "nomada.tunnelConfig"
        static let errorCount = "nomada.errorCount"
        static let lastError = "nomada.lastError"
    }

    private let defaults: UserDefaults
    private let lock = NSLock()

    public init(defaults: UserDefaults? = nil) {
        if let defaults {
            self.defaults = defaults
        } else {
            self.defaults = UserDefaults(suiteName: Self.appGroupID) ?? .standard
        }
    }

    public func saveConfig(_ config: TunnelConfig) {
        lock.lock()
        defer { lock.unlock() }
        if let data = try? JSONEncoder().encode(config) {
            defaults.set(data, forKey: Key.config)
        }
    }

    public func loadConfig() -> TunnelConfig? {
        lock.lock()
        defer { lock.unlock() }
        guard let data = defaults.data(forKey: Key.config) else { return nil }
        return try? JSONDecoder().decode(TunnelConfig.self, from: data)
    }

    public func clearConfig() {
        lock.lock()
        defer { lock.unlock() }
        defaults.removeObject(forKey: Key.config)
    }

    public func recordError(_ message: String) {
        lock.lock()
        defer { lock.unlock() }
        let next = defaults.integer(forKey: Key.errorCount) + 1
        defaults.set(next, forKey: Key.errorCount)
        defaults.set(message, forKey: Key.lastError)
    }

    public func resetErrors() {
        lock.lock()
        defer { lock.unlock() }
        defaults.set(0, forKey: Key.errorCount)
        defaults.removeObject(forKey: Key.lastError)
    }

    /// The proxy errors since the last call: each one is reported once, so Safari can
    /// stop the extension's worker at any time without it losing count.
    public func takeStatus(connected: Bool) -> TunnelStatusResponse {
        lock.lock()
        defer { lock.unlock() }
        defer {
            defaults.set(0, forKey: Key.errorCount)
            defaults.removeObject(forKey: Key.lastError)
        }
        return TunnelStatusResponse(
            connected: connected,
            errorCount: defaults.integer(forKey: Key.errorCount),
            lastError: defaults.string(forKey: Key.lastError)
        )
    }
}
