import Foundation

public enum TunnelPhase: Sendable {
    case down, changing, up
}

/// Polls `phase` until the tunnel gets to `goal`. False if it didn't in time, or
/// if it began to start and went down again.
func waitForTunnel(
    _ goal: TunnelPhase,
    timeout: TimeInterval,
    interval: TimeInterval = 0.1,
    phase: () -> TunnelPhase
) async -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    var started = false
    while true {
        let now = phase()
        if now == goal { return true }
        if goal == .up {
            if now == .changing { started = true }
            if now == .down && started { return false }
        }
        if Date() >= deadline { return false }
        try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
    }
}
