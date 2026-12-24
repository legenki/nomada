import XCTest
@testable import NomadaCore

/// Nomada looks up the exit location right after switching, so "on" and "off"
/// must mean the tunnel really is up or down.
final class TunnelWaitTests: XCTestCase {
    private func run(_ goal: TunnelPhase, _ phases: [TunnelPhase], timeout: TimeInterval = 1) async -> Bool {
        var left = phases
        return await waitForTunnel(goal, timeout: timeout, interval: 0.001) {
            left.count > 1 ? left.removeFirst() : left[0]
        }
    }

    func testWaitsUntilUp() async {
        let up = await run(.up, [.down, .down, .changing, .changing, .up])
        XCTAssertTrue(up)
    }

    func testGivesUpWhenStartingFails() async {
        let start = Date()
        let up = await run(.up, [.down, .changing, .down], timeout: 5)
        XCTAssertFalse(up)
        XCTAssertLessThan(Date().timeIntervalSince(start), 2)
    }

    func testGivesUpAfterTimeout() async {
        let up = await run(.up, [.changing], timeout: 0.05)
        XCTAssertFalse(up)
    }

    func testWaitsUntilDown() async {
        let down = await run(.down, [.up, .changing, .down])
        XCTAssertTrue(down)
    }
}
