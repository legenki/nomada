import Foundation

public enum ProxyType: String, Codable, Equatable, Sendable {
    case http
    case https
    case socks5
    case pac
}

public struct ProxyAuthPayload: Codable, Equatable, Sendable {
    public let username: String
    public let password: String

    public init(username: String = "", password: String = "") {
        self.username = username
        self.password = password
    }
}

public struct RoutingRulesPayload: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let mode: String
    public let domains: [String]

    public init(enabled: Bool = false, mode: String = "whitelist", domains: [String] = []) {
        self.enabled = enabled
        self.mode = mode
        self.domains = domains
    }
}

public struct ProxyProfilePayload: Codable, Equatable, Sendable {
    public let id: String
    public let type: ProxyType
    public let host: String
    public let port: Int
    public let auth: ProxyAuthPayload
    public let pacUrl: String
    public let routingRules: RoutingRulesPayload

    public init(
        id: String,
        type: ProxyType,
        host: String,
        port: Int,
        auth: ProxyAuthPayload = ProxyAuthPayload(),
        pacUrl: String = "",
        routingRules: RoutingRulesPayload = RoutingRulesPayload()
    ) {
        self.id = id
        self.type = type
        self.host = host
        self.port = port
        self.auth = auth
        self.pacUrl = pacUrl
        self.routingRules = routingRules
    }
}

public struct ProbeTargetPayload: Codable, Equatable, Sendable {
    public let host: String
    public let port: Int
    public let username: String
    public let password: String

    public init(host: String, port: Int, username: String = "", password: String = "") {
        self.host = host
        self.port = port
        self.username = username
        self.password = password
    }
}

public struct TunnelConfig: Codable, Equatable, Sendable {
    public let profile: ProxyProfilePayload?
    public let blockAll: Bool

    public init(profile: ProxyProfilePayload?, blockAll: Bool = false) {
        self.profile = profile
        self.blockAll = blockAll
    }
}

public struct NativeResponse: Codable, Equatable, Sendable {
    public let success: Bool
    public let error: String?
    public let code: String?

    public init(success: Bool, error: String? = nil, code: String? = nil) {
        self.success = success
        self.error = error
        self.code = code
    }

    public func toDictionary() -> [String: Any] {
        var dict: [String: Any] = ["success": success]
        if let error { dict["error"] = error }
        if let code { dict["code"] = code }
        return dict
    }
}

public struct TunnelStatusResponse: Codable, Equatable, Sendable {
    public let connected: Bool
    public let errorCount: Int
    public let lastError: String?

    public init(connected: Bool, errorCount: Int, lastError: String? = nil) {
        self.connected = connected
        self.errorCount = errorCount
        self.lastError = lastError
    }

    public func toDictionary() -> [String: Any] {
        var dict: [String: Any] = [
            "connected": connected,
            "errorCount": errorCount,
        ]
        if let lastError { dict["lastError"] = lastError }
        return dict
    }
}
