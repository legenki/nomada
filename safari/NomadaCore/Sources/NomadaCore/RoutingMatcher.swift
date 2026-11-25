import Foundation

public enum RoutingMatcher {
    /// Matches a host against a PAC `shExpMatch`-style glob pattern (`*` and `?`), case-insensitively.
    public static func matchesGlob(_ host: String, pattern: String) -> Bool {
        let trimmed = pattern.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        var regex = "^"
        for ch in trimmed {
            switch ch {
            case "*":
                regex += ".*"
            case "?":
                regex += "."
            default:
                regex += NSRegularExpression.escapedPattern(for: String(ch))
            }
        }
        regex += "$"

        guard let expr = try? NSRegularExpression(pattern: regex, options: [.caseInsensitive]) else {
            return false
        }
        let range = NSRange(host.startIndex..<host.endIndex, in: host)
        return expr.firstMatch(in: host, options: [], range: range) != nil
    }

    /// Returns `true` if `host` should be routed through the proxy under `rules`, `false` for DIRECT.
    public static func shouldProxy(host: String, rules: RoutingRulesPayload?) -> Bool {
        guard let rules, rules.enabled, !rules.domains.isEmpty else {
            return true
        }
        let matched = rules.domains.contains { matchesGlob(host, pattern: $0) }
        if rules.mode == "blacklist" {
            return !matched
        }
        return matched
    }
}
