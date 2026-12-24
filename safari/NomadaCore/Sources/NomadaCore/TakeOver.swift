import Foundation
import Network

/// What the tunnel leaves alone while it briefly holds the default route to cut the
/// connections that are already open: the local network and the system's DNS servers.
/// Without the latter no program on the device can look up a name for several seconds.
public struct TakeOver: Equatable, Sendable {
    public struct Route: Equatable, Sendable {
        public let address: String
        public let prefix: Int

        public init(_ address: String, _ prefix: Int) {
            self.address = address
            self.prefix = prefix
        }

        /// The prefix as an IPv4 mask: 12 → "255.240.0.0".
        public var subnetMask: String {
            let bits = prefix == 0 ? 0 : UInt32.max << (32 - UInt32(min(prefix, 32)))
            return [24, 16, 8, 0].map { String((bits >> $0) & 0xff) }.joined(separator: ".")
        }
    }

    public let excludedIPv4: [Route]
    public let excludedIPv6: [Route]
    /// Name servers to keep using; empty when none can be named.
    public let dnsServers: [String]

    public init(dnsServers: [String]) {
        let v4 = dnsServers.filter { IPv4Address($0) != nil }
        // A link-local server ("fe80::1%en0") can't be handed to the tunnel, but its route is excluded.
        let v6 = dnsServers.filter { !$0.contains("%") && IPv4Address($0) == nil && IPv6Address($0) != nil }
        excludedIPv4 = [
            Route("10.0.0.0", 8), Route("100.64.0.0", 10), Route("169.254.0.0", 16),
            Route("172.16.0.0", 12), Route("192.168.0.0", 16),
        ] + v4.map { Route($0, 32) }
        excludedIPv6 = [Route("fc00::", 7), Route("fe80::", 10)] + v6.map { Route($0, 128) }
        self.dnsServers = dnsServers.filter { v4.contains($0) || v6.contains($0) }
    }
}
