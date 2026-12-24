import XCTest
@testable import NomadaCore

final class ProxyResolverTests: XCTestCase {
    private final class Calls: @unchecked Sendable {
        private let lock = NSLock()
        private var n = 0
        var count: Int { lock.withLock { n } }
        func add() { lock.withLock { n += 1 } }
    }

    private static let silent: ProxyResolver.Lookup = { _ in
        try? await Task.sleep(nanoseconds: 20_000_000_000)
        return []
    }

    func testAsksTheNameServerItselfWhenTheSystemIsSilent() async {
        let resolver = ProxyResolver(system: Self.silent, direct: { _ in ["203.0.113.7"] }, patience: 0.05)
        let began = Date()
        let found = await resolver.addresses(of: "gate.example.com")
        XCTAssertEqual(found, ["203.0.113.7"])
        XCTAssertLessThan(Date().timeIntervalSince(began), 2)
    }

    func testPrefersTheSystem() async {
        let asked = Calls()
        let resolver = ProxyResolver(system: { _ in ["203.0.113.1"] }, direct: { _ in asked.add(); return ["203.0.113.7"] }, patience: 0.05)
        let found = await resolver.addresses(of: "gate.example.com")
        try? await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertEqual(found, ["203.0.113.1"])
        XCTAssertEqual(asked.count, 0)
    }

    func testRemembersUntilTold() async {
        let asked = Calls()
        let resolver = ProxyResolver(system: { _ in asked.add(); return ["203.0.113.1"] }, direct: { _ in [] }, patience: 0)
        for _ in 0..<3 { _ = await resolver.addresses(of: "gate.example.com") }
        XCTAssertEqual(asked.count, 1)
        resolver.forget("gate.example.com")
        _ = await resolver.addresses(of: "gate.example.com")
        XCTAssertEqual(asked.count, 2)
    }

    func testManyConnectionsShareOneLookup() async {
        let asked = Calls()
        let resolver = ProxyResolver(system: { _ in
            asked.add()
            try? await Task.sleep(nanoseconds: 50_000_000)
            return ["203.0.113.1"]
        }, direct: { _ in [] })
        await withTaskGroup(of: [String].self) { group in
            for _ in 0..<20 { group.addTask { await resolver.addresses(of: "gate.example.com") } }
            for await found in group { XCTAssertEqual(found, ["203.0.113.1"]) }
        }
        XCTAssertEqual(asked.count, 1)
    }

    func testGivesUpWhenNobodyKnows() async {
        let found = await ProxyResolver(system: { _ in [] }, direct: { _ in [] }, patience: 0).addresses(of: "nope.example")
        XCTAssertEqual(found, [])
    }

    func testAddressesNeedNoLookup() async {
        let resolver = ProxyResolver(system: { _ in XCTFail("asked"); return [] }, direct: { _ in XCTFail("asked"); return [] }, patience: 0)
        let v4 = await resolver.addresses(of: "203.0.113.1"), v6 = await resolver.addresses(of: "2001:db8::1")
        XCTAssertEqual(v4 + v6, ["203.0.113.1", "2001:db8::1"])
    }

    func testDNSQuestion() {
        let packet = DNSQuery.question("a.example", .aaaa, id: 0x1234)
        XCTAssertEqual(packet.map(Array.init), [0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0x61, 7] + Array("example".utf8) + [0, 0, 28, 0, 1])
        XCTAssertNil(DNSQuery.question(String(repeating: "a", count: 64) + ".example", .a, id: 1))
    }

    func testDNSAnswerBehindACNAME() {
        let question = [UInt8](DNSQuery.question("a.example", .a, id: 7)!.dropFirst(12))
        let cname: [UInt8] = [0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 4, 1, 0x62, 0xc0, 14]
        let address: [UInt8] = [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 203, 0, 113, 9]
        let head: [UInt8] = [0, 7, 0x81, 0x80, 0, 1, 0, 2, 0, 0, 0, 0]
        XCTAssertEqual(DNSQuery.answers(in: Data(head + question + cname + address), id: 7), ["203.0.113.9"])
        XCTAssertEqual(DNSQuery.answers(in: Data(head + question + cname + address), id: 8), [], "someone else's reply")
        let whole = head + question + cname + address
        for cut in 0..<whole.count { _ = DNSQuery.answers(in: Data(whole.prefix(cut)), id: 7) } // must not crash
    }
}
