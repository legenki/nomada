import Foundation

/// The start line and header fields of an HTTP/1.x message. Latin-1 maps every
/// byte to one character, so nothing is lost on the way through.
struct HTTPHead {
    let startLine: String
    let fields: [String]

    init?(_ data: Data) {
        guard let text = String(data: data, encoding: .isoLatin1) else { return nil }
        let lines = text.components(separatedBy: "\r\n")
        guard let first = lines.first, !first.isEmpty else { return nil }
        startLine = first
        fields = lines.dropFirst().filter { !$0.isEmpty }
    }

    private static func name(of field: String) -> String {
        String(field.prefix { $0 != ":" }).trimmingCharacters(in: .whitespaces).lowercased()
    }

    func has(_ name: String) -> Bool {
        fields.contains { Self.name(of: $0) == name }
    }

    /// The status of a response, or nil if this isn't one.
    var statusCode: Int? {
        let parts = startLine.split(separator: " ", maxSplits: 2)
        guard parts.count >= 2, parts[0].hasPrefix("HTTP/") else { return nil }
        return Int(parts[1])
    }

    func data(startLine: String? = nil, dropping: Set<String> = [], adding: [String] = []) -> Data {
        let kept = fields.filter { !dropping.contains(Self.name(of: $0)) }
        let text = ([startLine ?? self.startLine] + kept + adding).joined(separator: "\r\n") + "\r\n\r\n"
        return text.data(using: .isoLatin1) ?? Data(text.utf8)
    }
}

/// `host[:port]` or `[v6][:port]`.
func parseHostPort(_ authority: String, defaultPort: UInt16) -> (host: String, port: UInt16)? {
    if authority.hasPrefix("["), let close = authority.firstIndex(of: "]") {
        let host = String(authority[authority.index(after: authority.startIndex)..<close])
        let rest = authority[authority.index(after: close)...]
        if rest.hasPrefix(":"), let port = UInt16(rest.dropFirst()) { return (host, port) }
        return (host, defaultPort)
    }
    if let colon = authority.lastIndex(of: ":"), let port = UInt16(authority[authority.index(after: colon)...]) {
        let host = String(authority[..<colon])
        return host.isEmpty ? nil : (host, port)
    }
    return authority.isEmpty ? nil : (authority, defaultPort)
}

/// Where a plain HTTP request to a proxy (`GET http://host/path`) is going. The path
/// is cut out of the text as is: `URL.path` would decode it and drop a final slash.
struct PlainTarget: Equatable {
    let host: String
    let port: UInt16
    let path: String

    init?(_ target: String) {
        guard let scheme = target.range(of: "http://", options: [.anchored, .caseInsensitive]) else { return nil }
        let rest = target[scheme.upperBound...]
        let end = rest.firstIndex { "/?#".contains($0) } ?? rest.endIndex
        var authority = rest[..<end]
        if let at = authority.lastIndex(of: "@") { authority = authority[authority.index(after: at)...] }
        guard let parsed = parseHostPort(String(authority), defaultPort: 80) else { return nil }
        let path = rest[end...].prefix { $0 != "#" }
        host = parsed.host
        port = parsed.port
        self.path = path.hasPrefix("/") ? String(path) : "/" + path
    }
}
