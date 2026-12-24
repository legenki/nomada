import Foundation
import Network
#if os(macOS)
import SystemConfiguration
#endif

public enum SystemDNS {
    /// The name servers in use now. Only macOS tells.
    public static func servers() -> [String] {
        #if os(macOS)
        let dns = SCDynamicStoreCopyValue(nil, "State:/Network/Global/DNS" as CFString) as? [String: Any]
        return dns?["ServerAddresses"] as? [String] ?? []
        #else
        return []
        #endif
    }
}

/// Finds the address of the proxy server itself.
///
/// The system may look names up over HTTPS, and while Nomada is on that goes through the
/// proxy too: to find the proxy it would need the proxy. So addresses are remembered, and
/// when the system stays silent the name server is asked directly over UDP.
final class ProxyResolver: @unchecked Sendable {
    typealias Lookup = @Sendable (String) async -> [String]

    static let shared = ProxyResolver()

    private let system: Lookup
    private let direct: Lookup
    private let patience: TimeInterval
    private let maxAge: TimeInterval
    private let lock = NSLock()
    private var known: [String: (addresses: [String], at: Date)] = [:]
    private var running: [String: Task<[String], Never>] = [:]

    init(
        system: @escaping Lookup = ProxyResolver.askSystem,
        direct: @escaping Lookup = { await DNSQuery.addresses(of: $0, servers: SystemDNS.servers()) },
        patience: TimeInterval = 1.5,
        maxAge: TimeInterval = 300
    ) {
        self.system = system
        self.direct = direct
        self.patience = patience
        self.maxAge = maxAge
    }

    static func isAddress(_ host: String) -> Bool {
        host.contains(":") ? IPv6Address(host) != nil : host.split(separator: ".").count == 4 && IPv4Address(host) != nil
    }

    func addresses(of host: String) async -> [String] {
        if Self.isAddress(host) { return [host] }
        guard let hit = lock.withLock({ known[host] }) else { return await lookUp(host).value }
        // An old answer still works far more often than not: renew it for next time.
        if Date().timeIntervalSince(hit.at) > maxAge { _ = lookUp(host) }
        return hit.addresses
    }

    /// None of the remembered addresses answered: look the name up again next time.
    func forget(_ host: String) {
        lock.withLock { known[host] = nil }
    }

    /// One look-up per name at a time, however many connections wait for it.
    private func lookUp(_ host: String) -> Task<[String], Never> {
        lock.withLock {
            if let task = running[host] { return task }
            let task = Task { [self] in
                let found = await firstAnswer(host)
                lock.withLock {
                    if !found.isEmpty { known[host] = (found, Date()) }
                    running[host] = nil
                }
                return found
            }
            running[host] = task
            return task
        }
    }

    /// The system's answer or, once it has kept silent for `patience`, whichever comes first.
    private func firstAnswer(_ host: String) async -> [String] {
        await withCheckedContinuation { cont in
            let race = Race(sides: 2) { cont.resume(returning: $0) }
            Task { [system] in race.finish(await system(host)) }
            Task { [direct, patience] in
                try? await Task.sleep(nanoseconds: UInt64(patience * 1_000_000_000))
                race.finish(race.isOver ? [] : await direct(host))
            }
        }
    }

    /// Ends with the first side that found something, or when all came back empty-handed.
    private final class Race: @unchecked Sendable {
        private let lock = NSLock()
        private var left: Int
        private var done: (([String]) -> Void)?

        init(sides: Int, done: @escaping ([String]) -> Void) {
            left = sides
            self.done = done
        }

        var isOver: Bool { lock.withLock { done == nil } }

        func finish(_ found: [String]) {
            let call: (([String]) -> Void)? = lock.withLock {
                left -= 1
                guard !found.isEmpty || left == 0 else { return nil }
                defer { done = nil }
                return done
            }
            call?(found)
        }
    }

    /// `getaddrinfo` blocks, and for long when the system can't answer: never wait for it alone.
    static let askSystem: Lookup = { host in
        await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async {
                var hints = addrinfo()
                hints.ai_socktype = SOCK_STREAM
                var list: UnsafeMutablePointer<addrinfo>?
                guard getaddrinfo(host, nil, &hints, &list) == 0 else {
                    cont.resume(returning: [])
                    return
                }
                defer { freeaddrinfo(list) }
                var v4: [String] = [], v6: [String] = []
                var next = list
                while let info = next?.pointee {
                    var name = [CChar](repeating: 0, count: Int(NI_MAXHOST))
                    if getnameinfo(info.ai_addr, info.ai_addrlen, &name, socklen_t(name.count), nil, 0, NI_NUMERICHOST) == 0 {
                        let address = String(cString: name)
                        if info.ai_family == AF_INET { v4.append(address) } else { v6.append(address) }
                    }
                    next = info.ai_next
                }
                cont.resume(returning: v4 + v6)
            }
        }
    }
}

/// The smallest possible DNS client: one question, one UDP packet, one answer.
enum DNSQuery {
    enum Record: UInt16 {
        case a = 1
        case aaaa = 28
    }

    static func addresses(of host: String, servers: [String]) async -> [String] {
        for record in [Record.a, .aaaa] {
            for server in servers {
                let found = await ask(server, host, record)
                if !found.isEmpty { return found }
            }
        }
        return []
    }

    private static func ask(_ server: String, _ host: String, _ record: Record) async -> [String] {
        let id = UInt16.random(in: .min ... .max)
        guard let question = question(host, record, id: id) else { return [] }
        let params = NWParameters.udp
        params.preferNoProxies = true
        let connection = NWConnection(host: NWEndpoint.Host(server), port: 53, using: params)
        let queue = DispatchQueue(label: "com.legenki.nomada.dns")
        defer { connection.cancel() }
        do {
            try await NWConnectionIO.waitReady(connection, queue: queue, timeout: 1)
            try await NWConnectionIO.send(connection, data: question)
            return answers(in: try await NWConnectionIO.receive(connection, queue: queue, timeout: 1.5), id: id)
        } catch {
            return []
        }
    }

    static func question(_ host: String, _ record: Record, id: UInt16) -> Data? {
        let labels = host.split(separator: ".").map { Array($0.utf8) }
        guard !labels.isEmpty, labels.allSatisfy({ $0.count <= 63 }), host.utf8.count <= 253 else { return nil }
        // Header: id, "recursion desired", one question.
        var packet = Data([UInt8(id >> 8), UInt8(id & 0xff), 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0])
        for label in labels { packet.append(contentsOf: [UInt8(label.count)] + label) }
        packet.append(contentsOf: [0, 0, UInt8(record.rawValue), 0, 1])
        return packet
    }

    /// Every address in the reply (it may follow CNAMEs, which are skipped).
    static func answers(in reply: Data, id: UInt16) -> [String] {
        let bytes = [UInt8](reply)
        func number(_ at: Int) -> Int { Int(bytes[at]) << 8 | Int(bytes[at + 1]) }
        guard bytes.count >= 12, number(0) == Int(id), bytes[2] & 0x80 != 0, bytes[3] & 0x0f == 0 else { return [] }

        func afterName(_ start: Int) -> Int? {
            var at = start
            while at < bytes.count {
                if bytes[at] == 0 { return at + 1 }
                if bytes[at] & 0xc0 == 0xc0 { return at + 2 } // a pointer ends the name
                at += Int(bytes[at]) + 1
            }
            return nil
        }

        var at = 12
        for _ in 0..<number(4) {
            guard let next = afterName(at) else { return [] }
            at = next + 4
        }
        var found: [String] = []
        for _ in 0..<number(6) {
            guard let fields = afterName(at), fields + 10 <= bytes.count else { break }
            let size = number(fields + 8), data = fields + 10
            guard data + size <= bytes.count else { break }
            let value = Data(bytes[data..<(data + size)])
            switch Record(rawValue: UInt16(number(fields))) {
            case .a: if let address = IPv4Address(value) { found.append("\(address)") }
            case .aaaa: if let address = IPv6Address(value) { found.append("\(address)") }
            case nil: break
            }
            at = data + size
        }
        return found
    }
}
