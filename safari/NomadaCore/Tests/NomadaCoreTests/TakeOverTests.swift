import XCTest
@testable import NomadaCore

final class TakeOverTests: XCTestCase {
    func testKeepsTheNameServersReachable() {
        let plan = TakeOver(dnsServers: ["8.8.8.8", "2001:4860:4860::8888", "192.168.1.1"])
        XCTAssertEqual(plan.dnsServers, ["8.8.8.8", "2001:4860:4860::8888", "192.168.1.1"])
        XCTAssertTrue(plan.excludedIPv4.contains(.init("8.8.8.8", 32)))
        XCTAssertTrue(plan.excludedIPv4.contains(.init("192.168.1.1", 32)))
        XCTAssertTrue(plan.excludedIPv6.contains(.init("2001:4860:4860::8888", 128)))
    }

    func testLeavesTheLocalNetworkAlone() {
        let plan = TakeOver(dnsServers: [])
        XCTAssertTrue(plan.excludedIPv4.contains(.init("192.168.0.0", 16)))
        XCTAssertTrue(plan.excludedIPv4.contains(.init("10.0.0.0", 8)))
        XCTAssertTrue(plan.excludedIPv6.contains(.init("fe80::", 10)))
        XCTAssertEqual(plan.dnsServers, [])
    }

    func testSkipsServersThatCantBeHandedToTheTunnel() {
        XCTAssertEqual(TakeOver(dnsServers: ["fe80::1%en0", "not an address", "1.1.1.1"]).dnsServers, ["1.1.1.1"])
    }

    func testSubnetMasks() {
        XCTAssertEqual(TakeOver.Route("172.16.0.0", 12).subnetMask, "255.240.0.0")
        XCTAssertEqual(TakeOver.Route("100.64.0.0", 10).subnetMask, "255.192.0.0")
        XCTAssertEqual(TakeOver.Route("8.8.8.8", 32).subnetMask, "255.255.255.255")
        XCTAssertEqual(TakeOver.Route("0.0.0.0", 0).subnetMask, "0.0.0.0")
    }
}
