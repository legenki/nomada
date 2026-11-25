# Safari Port (macOS & iOS) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a Safari Web Extension for macOS and iOS (App Store) from the existing Nomada TypeScript codebase, backed by a pure-Swift `NEPacketTunnelProvider` local proxy relay with full feature parity (HTTP, HTTPS, SOCKS5 with auth, PAC URLs, routing rules, Auto-detect, Failover, and page spoofing).

**Architecture:** `TARGET=safari` builds a Safari MV3 Web Extension (`dist-safari/`, `manifest.safari.json`) that delegates proxy routing, Auto-detect, and tunnel health checks over `chrome.runtime.sendNativeMessage` to a multiplatform Xcode project (`safari/Nomada.xcodeproj`). Shared Swift logic lives in a local Swift Package (`safari/NomadaCore`) tested with `swift test` and imported by the macOS and iOS App, Safari Extension, and Packet Tunnel targets.

**Tech Stack:** TypeScript 5.4, Vite 5, Vitest 1.6, Swift 5.9+ (`Network.framework`, `NetworkExtension`, `SafariServices`, `SwiftUI`), Xcode (macOS 13.3+ / iOS 16.4+).

**Spec:** `docs/superpowers/specs/2026-11-25-safari-port-design.md`

## Global Constraints

- Base bundle ID: `com.legenki.nomada`; App Group: `group.com.legenki.nomada`.
- Minimum deployment targets: macOS 13.3 (Safari 16.4+) and iOS 16.4.
- Zero third-party C/Rust/Go libraries in the Swift layer (pure Apple frameworks only).
- `DEVELOPMENT_TEAM` must not be committed to git; read from git-ignored `safari/Config/Local.xcconfig` (with `Local.xcconfig.example` committed).
- Chrome (`npm run build`) and Firefox (`npm run build:firefox`) builds and all existing Vitest tests must remain unchanged and passing.
- `manifest.safari.json` permissions: `["storage", "scripting", "declarativeNetRequestWithHostAccess", "nativeMessaging", "alarms"]` and `host_permissions: ["<all_urls>"]`.

## Review Focus

- `failover.exhausted` flipping `false → true` or `true → false` while `activeProfileId` stays the same must still re-invoke `applyProxy` so Safari's `blockAll` flag toggles reliably (pinned in Task 2).
- `VPN_PERMISSION_REQUIRED` returned by `applySafariProxy` must surface the exact user-facing onboarding message and keep Nomada off rather than leaving a stuck enabled state (pinned in Task 2).
- User manually disconnecting the VPN in macOS/iOS Settings while Nomada is enabled must reconcile `enabled: false` on the next `getStatus` poll without triggering false failover (pinned in Task 2).
- `ProxyRelay` must fail closed (`502 Bad Gateway`, never `DIRECT`) both when `blockAll == true` and when an upstream HTTP/SOCKS5 server is unreachable or rejects credentials, incrementing `errorCount` in `SharedStore` (pinned in Task 4).
- `RoutingMatcher` must handle case-insensitive hostnames, wildcard globs (`*.example.com`, `foo?.bar`), empty lists, and whitelist vs blacklist modes identically to `firefox-proxy.ts` (pinned in Task 3).

---

### Task 1: Safari Build Target, Manifest & Platform Capabilities

**Files:**
- Modify: `vite.target.ts`
- Modify: `src/env.d.ts`
- Modify: `src/lib/platform.ts`
- Create: `manifest.safari.json`
- Modify: `src/background/spoof.ts`
- Modify: `src/content/spoof-bridge.ts`
- Modify: `src/popup/style.css:46-56`
- Modify: `package.json`
- Create: `tests/safari-platform.test.ts`

**Interfaces:**
- Consumes: existing `vite.target.ts`, `src/lib/platform.ts`, `src/background/spoof.ts`, `src/content/spoof-bridge.ts`.
- Produces:
  - `__TARGET__: 'chrome' | 'firefox' | 'safari'`
  - `SOCKS_LOGIN = __TARGET__ === 'firefox' || __TARGET__ === 'safari'`
  - `SUPPORTS_PAC = __TARGET__ === 'chrome' || __TARGET__ === 'safari'`
  - `manifest.safari.json` and `TARGET=safari npm run build` outputting to `dist-safari/`.

- [ ] **Step 1: Write the failing test in `tests/safari-platform.test.ts`**

```ts
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { probeOrder } from '../src/background/detect';
import { validateProfile } from '../src/options/validate';

describe('Safari manifest & capabilities', () => {
  it('manifest.safari.json uses MV3 with Safari-safe permissions only', () => {
    const manifest = JSON.parse(readFileSync(resolve('manifest.safari.json'), 'utf8'));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual([
      'storage', 'scripting', 'declarativeNetRequestWithHostAccess', 'nativeMessaging', 'alarms',
    ]);
    expect(manifest.host_permissions).toEqual(['<all_urls>']);
    expect(manifest.background).toEqual({ service_worker: 'background.js', type: 'module' });
    expect(manifest.options_ui).toEqual({ page: 'options.html', open_in_tab: true });
  });

  it('allows SOCKS5 with login and PAC when Safari capabilities are passed', () => {
    expect(probeOrder(true, true)).toEqual(['http', 'socks5', 'https']);
    expect(validateProfile({ type: 'socks5', host: '1.2.3.4', port: '1080', pacUrl: '', username: 'u', password: 'p' }, true)).toBeNull();
    expect(validateProfile({ type: 'pac', host: '', port: '', pacUrl: 'https://example.com/p.pac', username: '', password: '' }, true)).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/safari-platform.test.ts`
Expected: FAIL with ENOENT for `manifest.safari.json`.

- [ ] **Step 3: Implement Safari build target, manifest, spoof storage/DNR adjustments, and responsive popup width**

1. Create `manifest.safari.json` matching the permissions, background, action, icons, and `options_ui` in the spec.
2. Update `vite.target.ts` so `TARGET=safari` resolves `target = 'safari'`, `outDir = 'dist-safari'`, `manifestFile = 'manifest.safari.json'`.
3. Update `src/env.d.ts` to declare `__TARGET__: 'chrome' | 'firefox' | 'safari'`.
4. Update `src/lib/platform.ts`: `SOCKS_LOGIN = __TARGET__ === 'firefox' || __TARGET__ === 'safari'`, `SUPPORTS_PAC = __TARGET__ === 'chrome' || __TARGET__ === 'safari'`.
5. Update `src/background/spoof.ts` and `src/content/spoof-bridge.ts`:
   - Use `chrome.storage.local` whenever `__TARGET__ !== 'chrome'`.
   - Define Safari `ALL_RESOURCE_TYPES` (`['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other']`).
   - Omit `matchOriginAsFallback` in `SCRIPTS` when `__TARGET__ === 'safari'`.
6. Update `src/popup/style.css` (`body { width: 340px; max-width: 100vw; }`) for iOS Safari extension sheet sizing.
7. Add `"build:safari:web": "TARGET=safari npm run build"` to `package.json` (the Xcode resource sync script is added in Task 6).

- [ ] **Step 4: Run tests and verify all 3 web builds compile**

Run: `npx vitest run && npm run build && npm run build:firefox && npm run build:safari:web`
Expected: All Vitest tests PASS and `dist/`, `dist-firefox/`, `dist-safari/` build cleanly with zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add vite.target.ts src/env.d.ts src/lib/platform.ts manifest.safari.json src/background/spoof.ts src/content/spoof-bridge.ts src/popup/style.css package.json tests/safari-platform.test.ts
git commit -m "feat(safari): add Safari build target, manifest, and spoofing compatibility"
```

---

### Task 2: Safari Native Messaging Adapter & Background/Popup Wiring

**Files:**
- Create: `src/background/safari-proxy.ts`
- Modify: `src/background/proxy.ts`
- Modify: `src/background/detect.ts`
- Modify: `src/background/index.ts`
- Modify: `src/popup/index.ts`
- Create: `tests/safari-proxy.test.ts`

**Interfaces:**
- Consumes: `src/types.ts` (`ProxyProfile`, `ProbeTarget`, `DetectResult`, `ActionResult`), `src/background/places.ts` (`toPlace`).
- Produces (`src/background/safari-proxy.ts`):
  - `NATIVE_APP_ID = 'com.legenki.nomada'`
  - `type NativeMessenger = (msg: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>`
  - `interface SafariProxyStatus { connected: boolean; errorCount: number; lastError?: string }`
  - `applySafariProxy(profile: ProxyProfile | null, options?: { blockAll?: boolean }, send?: NativeMessenger): Promise<ActionResult>`
  - `detectSafariProxy(target: ProbeTarget, realIp: string | undefined, send?: NativeMessenger): Promise<DetectResult>`
  - `getSafariProxyStatus(send?: NativeMessenger): Promise<SafariProxyStatus | null>`
  - `reconcileSafariStatus(status: SafariProxyStatus | null, lastErrorCount: number): { disconnected: boolean; failed: boolean; nextErrorCount: number }`

- [ ] **Step 1: Write the failing tests in `tests/safari-proxy.test.ts`**

Test cases to include (using injected `send` mock — no real browser required):
1. `applySafariProxy(profile)` sends `{ action: 'applyProxy', profile: { id, type, host, port, auth, pacUrl, routingRules }, blockAll: false }` and returns `{ success: true }`.
2. `applySafariProxy(profile, { blockAll: true })` sends `blockAll: true`.
3. `applySafariProxy(null)` sends `{ action: 'disableProxy' }`.
4. `applySafariProxy` maps native response `{ success: false, code: 'VPN_PERMISSION_REQUIRED' }` to `{ success: false, error: 'Open the Nomada app once to allow the VPN configuration' }`.
5. `detectSafariProxy` sends `{ action: 'detectProxy', target }`, parses `rawPlace` via `toPlace()`, rejects when `place.ip === realIp`, and propagates native errors (`auth_rejected`, `timeout`, etc.).
6. `reconcileSafariStatus`:
   - `connected: false` → `{ disconnected: true, failed: false, nextErrorCount: 0 }`.
   - `connected: true, errorCount: 3` with `lastErrorCount: 1` → `{ disconnected: false, failed: true, nextErrorCount: 3 }`.
   - `connected: true, errorCount: 1` with `lastErrorCount: 1` → `{ disconnected: false, failed: false, nextErrorCount: 1 }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/safari-proxy.test.ts`
Expected: FAIL because `src/background/safari-proxy.ts` does not exist.

- [ ] **Step 3: Implement `src/background/safari-proxy.ts` and wire `proxy.ts`, `detect.ts`, `index.ts`, `popup/index.ts`**

1. Implement `src/background/safari-proxy.ts` with default messenger wrapping `chrome.runtime.sendNativeMessage(NATIVE_APP_ID, msg, callback)`.
2. In `src/background/proxy.ts`:
   - Branch `if (__TARGET__ === 'safari')`: validate server/PAC when `profile` is present, call `applySafariProxy(profile, { blockAll: !!data.failover?.exhausted })`, and return its result (skipping `applyWebRtcPolicy`).
3. In `src/background/detect.ts`:
   - At the top of `detectProxyType`, `if (platform === 'safari') return detectSafariProxy(target, data.realPlace?.ip);`.
4. In `src/background/index.ts`:
   - In `commit()`: also re-apply proxy when `Boolean(prev.failover?.exhausted) !== Boolean(next.failover?.exhausted)`.
   - Enable `ALL_SITES` permission check in `enable()` and `permissions.onRemoved` listener for `__TARGET__ === 'firefox' || __TARGET__ === 'safari'`.
   - Guard `chrome.proxy.*` and `chrome.webRequest.*` listeners so they are NOT registered when `__TARGET__ === 'safari'`.
   - For `__TARGET__ === 'safari'`: add `checkSafariTunnel()` called on `chrome.alarms.onAlarm` (1-minute alarm created while enabled) and inside `getState()`:
     - Calls `getSafariProxyStatus()` + `reconcileSafariStatus(...)`.
     - If `disconnected` while `data.enabled`: commits `withDirect`.
     - If `failed` while `data.enabled && data.failover?.enabled`: calls `void failover.onFailure()`.
5. In `src/popup/index.ts`:
   - Run `checkSiteAccess()` when `TARGET === 'firefox' || TARGET === 'safari'`.

- [ ] **Step 4: Run tests and verify all 3 builds**

Run: `npx vitest run && npm run build && npm run build:firefox && npm run build:safari:web`
Expected: All Vitest tests PASS, `dist-safari/background.js` contains zero references to `chrome.proxy` or `chrome.webRequest` (verify with `grep -E "chrome\.(proxy|webRequest|privacy)" dist-safari/background.js` returning no matches).

- [ ] **Step 5: Commit**

```bash
git add src/background/safari-proxy.ts src/background/proxy.ts src/background/detect.ts src/background/index.ts src/popup/index.ts tests/safari-proxy.test.ts
git commit -m "feat(safari): add native messaging proxy adapter, failover polling, and host permission checks"
```

---

### Task 3: Swift `NomadaCore` Package — Models, `SharedStore`, and `RoutingMatcher`

**Files:**
- Create: `safari/NomadaCore/Package.swift`
- Create: `safari/NomadaCore/Sources/NomadaCore/ProxyModels.swift`
- Create: `safari/NomadaCore/Sources/NomadaCore/SharedStore.swift`
- Create: `safari/NomadaCore/Sources/NomadaCore/RoutingMatcher.swift`
- Create: `safari/NomadaCore/Tests/NomadaCoreTests/ModelsAndRoutingTests.swift`

**Interfaces:**
- Consumes: JSON contract defined in Task 2 (`safari-proxy.ts`).
- Produces (`NomadaCore` Swift module):
  - `public enum ProxyType: String, Codable, Sendable { case http, https, socks5, pac }`
  - `public struct ProxyAuthPayload: Codable, Equatable, Sendable { public let username: String; public let password: String }`
  - `public struct RoutingRulesPayload: Codable, Equatable, Sendable { public let enabled: Bool; public let mode: String; public let domains: [String] }`
  - `public struct ProxyProfilePayload: Codable, Equatable, Sendable` (`id`, `type`, `host`, `port`, `auth`, `pacUrl`, `routingRules`)
  - `public struct ProbeTargetPayload: Codable, Equatable, Sendable` (`host`, `port`, `username`, `password`)
  - `public struct TunnelConfig: Codable, Equatable, Sendable` (`profile: ProxyProfilePayload?`, `blockAll: Bool`)
  - `public final class SharedStore` (`appGroupID = "group.com.legenki.nomada"`, injectable `UserDefaults` for tests; `saveConfig`, `loadConfig`, `recordError(_:)`, `resetErrors()`, `status(connected:)`)
  - `public enum RoutingMatcher { public static func matchesGlob(_ host: String, pattern: String) -> Bool; public static func shouldProxy(host: String, rules: RoutingRulesPayload?) -> Bool }`

- [ ] **Step 1: Scaffold `safari/NomadaCore/Package.swift` and write failing `ModelsAndRoutingTests.swift`**

Tests to write:
1. `testProxyProfileJsonRoundTrip`: decodes exact JSON shape produced by `safari-proxy.ts` (`applyProxy` + `blockAll`).
2. `testRoutingMatcherGlob`: `*.example.com` matches `a.example.com` and `sub.a.example.com`, does not match `example.com` or `badexample.com`; `?` matches single char; case-insensitive.
3. `testRoutingMatcherWhitelistAndBlacklist`: disabled/empty returns `true`; whitelist proxies only matching hosts; blacklist bypasses matching hosts.
4. `testSharedStoreConfigAndErrors`: uses isolated `UserDefaults(suiteName:)` to verify `saveConfig`/`loadConfig`, `recordError` increments `errorCount` and stores `lastError`, and `resetErrors` resets count to `0`.

- [ ] **Step 2: Run `swift test` to verify it fails**

Run: `swift test --package-path safari/NomadaCore`
Expected: FAIL with missing types (`ProxyProfilePayload`, `RoutingMatcher`, `SharedStore`).

- [ ] **Step 3: Implement `ProxyModels.swift`, `SharedStore.swift`, and `RoutingMatcher.swift`**

- `Package.swift`: Swift tools version 5.9, platforms `[.macOS(.v13), .iOS(.v16)]`, library target `NomadaCore`, test target `NomadaCoreTests`.
- `RoutingMatcher.matchesGlob` converts `*` → `.*`, `?` → `.`, escapes regex metacharacters, anchors `^...$`, case-insensitive.
- `SharedStore` serializes `TunnelConfig` as JSON into `UserDefaults` under keys `nomada.tunnelConfig`, `nomada.errorCount`, `nomada.lastError`.

- [ ] **Step 4: Run `swift test` to verify it passes**

Run: `swift test --package-path safari/NomadaCore`
Expected: All tests in `ModelsAndRoutingTests` PASS.

- [ ] **Step 5: Commit**

```bash
git add safari/NomadaCore
git commit -m "feat(safari): add NomadaCore Swift package with models, SharedStore, and RoutingMatcher"
```

---

### Task 4: Swift `NomadaCore` — `UpstreamDialer` & `ProxyRelay`

**Files:**
- Create: `safari/NomadaCore/Sources/NomadaCore/UpstreamDialer.swift`
- Create: `safari/NomadaCore/Sources/NomadaCore/ProxyRelay.swift`
- Create: `safari/NomadaCore/Tests/NomadaCoreTests/ProxyRelayTests.swift`

**Interfaces:**
- Consumes: `ProxyModels.swift`, `RoutingMatcher.swift`, `SharedStore.swift`.
- Produces:
  - `public enum UpstreamError: Error, Equatable { case authRequired, authRejected, unreachable(String), protocolError(String), timeout }`
  - `public enum UpstreamDialer`:
    - `public static func connect(targetHost: String, targetPort: UInt16, via profile: ProxyProfilePayload, timeout: TimeInterval = 8) async throws -> NWConnection` (handles `http` CONNECT + Basic auth, `https` TLS + CONNECT + Basic auth, and `socks5` RFC 1928/1929 + `ATYP=0x03`).
    - `public static func connectDirect(host: String, port: UInt16, timeout: TimeInterval = 8) async throws -> NWConnection`
  - `public final class ProxyRelay`:
    - `public init(store: SharedStore? = nil)`
    - `public var port: UInt16? { get }`
    - `public func start(config: TunnelConfig) async throws -> UInt16`
    - `public func update(config: TunnelConfig)`
    - `public func stop()`

- [ ] **Step 1: Write failing loopback integration tests in `ProxyRelayTests.swift`**

Using local `NWListener` mock servers on `127.0.0.1` (no external network required):
1. `testConnectThroughMockHttpProxyWithBasicAuth`: mock HTTP proxy verifies `CONNECT target.test:443` and `Proxy-Authorization: Basic ...`, responds `200 Connection Established`, echoes payload through `ProxyRelay`.
2. `testConnectThroughMockSocks5ProxyWithAuth`: mock SOCKS5 server verifies `05 02 00 02` (or `05 01 02`), RFC 1929 username/password (`01 <ulen> <user> <plen> <pass>`), and `CONNECT` with `ATYP=0x03`, echoes payload through `ProxyRelay`.
3. `testFailClosedWhenBlockAllEnabled`: `blockAll: true` responds `HTTP/1.1 502 Bad Gateway` immediately without contacting upstream.
4. `testFailClosedAndRecordsErrorWhenUpstreamUnreachable`: dead upstream port returns `502 Bad Gateway` and increments `store.status(connected: true).errorCount`.
5. `testBlacklistHostGoesDirect`: host matching blacklist rule connects directly to local echo server, bypassing a dead upstream proxy.

- [ ] **Step 2: Run `swift test` to verify it fails**

Run: `swift test --package-path safari/NomadaCore`
Expected: FAIL with missing `ProxyRelay` / `UpstreamDialer`.

- [ ] **Step 3: Implement `UpstreamDialer.swift` and `ProxyRelay.swift`**

- `UpstreamDialer`:
  - Uses `NWConnection` with `NWParameters.tcp` (or TLS for `.https`), explicit read/write helpers with timeout.
  - HTTP/HTTPS: sends `CONNECT host:port HTTP/1.1\r\nHost: host:port\r\n[Proxy-Authorization: Basic <b64>\r\n]\r\n`, reads response status line (`407` → `.authRequired` if no username else `.authRejected`; `2xx` → ready).
  - SOCKS5: sends greeting (`0x05`, methods `[0x00]` or `[0x00, 0x02]`), performs RFC 1929 subnegotiation when server selects `0x02` (status `!= 0x00` → `.authRejected`; `0xFF` → `.authRequired`), sends `0x05 0x01 0x00 0x03 <len> <hostBytes> <portBE>`, verifies reply `0x05 0x00`.
- `ProxyRelay`:
  - `NWListener` on `NWEndpoint.Host("127.0.0.1")` with `port: .any`, returns bound `UInt16`.
  - Parses incoming request line:
    - `CONNECT host:port HTTP/1.x`: dials via `UpstreamDialer` (or `connectDirect` per `RoutingMatcher`), sends `HTTP/1.1 200 Connection Established\r\n\r\n`, pumps bytes bidirectionally until EOF/error.
    - Plain HTTP (`GET http://host[:port]/path HTTP/1.x`): extracts `host`/`port`, dials upstream/direct, rewrites request line to relative path when connected via tunnel/direct (or forwards absolute URI to HTTP/HTTPS proxy with `Proxy-Authorization`), pumps bytes bidirectionally.
  - On `blockAll` or `UpstreamError`: sends `HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, closes connection, and calls `store?.recordError(...)` (except when `blockAll` is already active).

- [ ] **Step 4: Run `swift test` to verify all tests pass**

Run: `swift test --package-path safari/NomadaCore`
Expected: All tests in `ModelsAndRoutingTests` and `ProxyRelayTests` PASS.

- [ ] **Step 5: Commit**

```bash
git add safari/NomadaCore/Sources/NomadaCore/UpstreamDialer.swift safari/NomadaCore/Sources/NomadaCore/ProxyRelay.swift safari/NomadaCore/Tests/NomadaCoreTests/ProxyRelayTests.swift
git commit -m "feat(safari): implement pure-Swift ProxyRelay and UpstreamDialer (HTTP/HTTPS/SOCKS5)"
```

---

### Task 5: Swift `NomadaCore` — `ProxyProbe` & `TunnelController`

**Files:**
- Create: `safari/NomadaCore/Sources/NomadaCore/ProxyProbe.swift`
- Create: `safari/NomadaCore/Sources/NomadaCore/TunnelController.swift`
- Create: `safari/NomadaCore/Tests/NomadaCoreTests/ProxyProbeTests.swift`

**Interfaces:**
- Consumes: `ProxyModels.swift`, `SharedStore.swift`, `UpstreamDialer.swift`.
- Produces:
  - `public struct ProbeResponse: Codable, Sendable { public let success: Bool; public let type: ProxyType?; public let rawPlace: AnyCodableValue?; public let error: String? }`
  - `public enum ProxyProbe`:
    - `public static func detect(target: ProbeTargetPayload, lookupHost: String = "ipwho.is", lookupPort: UInt16 = 443, useTLS: Bool = true) async -> ProbeResponse`
  - `public final class TunnelController` (`#if canImport(NetworkExtension)`):
    - `public init(store: SharedStore = SharedStore(), tunnelBundleID: String = "com.legenki.nomada.tunnel")`
    - `public func apply(profile: ProxyProfilePayload?, blockAll: Bool) async -> NativeResponse`
    - `public func disable() async -> NativeResponse`
    - `public func status() async -> TunnelStatusResponse`
    - `public func installAndEnableVPN() async throws` (called from the SwiftUI onboarding app)

- [ ] **Step 1: Write failing tests in `ProxyProbeTests.swift`**

Using local mock proxy servers (`useTLS: false` pointing at a local mock HTTP server returning ipwho.is JSON):
1. `testDetectsSocks5AfterHttpFails`: mock SOCKS5 server on localhost rejects HTTP text and completes SOCKS5 handshake to local mock JSON server → `ProxyProbe.detect` returns `success: true, type: .socks5` and decoded `rawPlace`.
2. `testReportsRejectedCredentials`: mock HTTP proxy returns `407 Proxy Authentication Required` when username is provided → returns `success: false, error: "The proxy rejected the username or password."`.
3. `testReportsUnreachable`: closed local port returns `success: false` with `"Can't connect to 127.0.0.1:<port>"` immediately without waiting for timeout.

- [ ] **Step 2: Run `swift test` to verify it fails**

Run: `swift test --package-path safari/NomadaCore`
Expected: FAIL with missing `ProxyProbe`.

- [ ] **Step 3: Implement `ProxyProbe.swift` and `TunnelController.swift`**

- `ProxyProbe.detect`: iterates `[.http, .socks5, .https]`, dials via `UpstreamDialer.connect`, optionally wraps the connected stream in TLS (for real `ipwho.is:443`), sends `GET /?_=<ts> HTTP/1.1\r\nHost: <lookupHost>\r\nConnection: close\r\n\r\n`, parses JSON body. Stops early on `.authRequired`, `.authRejected`, `.unreachable`, or `.timeout` with user-facing messages matching `src/background/detect.ts`.
- `TunnelController`: loads `NETunnelProviderManager.loadAllFromPreferences()`. If none exists during `apply()`, returns `NativeResponse(success: false, code: "VPN_PERMISSION_REQUIRED", error: "Open the Nomada app once to allow the VPN configuration")`. When present, saves `TunnelConfig` to `SharedStore`, starts tunnel if disconnected or sends encoded `TunnelConfig` via `session.sendProviderMessage` if already connected.

- [ ] **Step 4: Run `swift test` to verify all tests pass**

Run: `swift test --package-path safari/NomadaCore`
Expected: All tests in `NomadaCoreTests` PASS.

- [ ] **Step 5: Commit**

```bash
git add safari/NomadaCore/Sources/NomadaCore/ProxyProbe.swift safari/NomadaCore/Sources/NomadaCore/TunnelController.swift safari/NomadaCore/Tests/NomadaCoreTests/ProxyProbeTests.swift
git commit -m "feat(safari): add ProxyProbe and NETunnelProviderManager TunnelController"
```

---

### Task 6: Multiplatform Xcode Project, Native Targets, Build Sync & Verification

**Files:**
- Create: `safari/Config/Local.xcconfig.example`
- Modify: `.gitignore` (ignore `safari/Config/Local.xcconfig`, `dist-safari/`, Xcode `xcuserdata`)
- Create: `safari/Nomada.xcodeproj` (generated via `safari-web-extension-converter` + Packet Tunnel macOS/iOS targets + `NomadaCore` local package linkage)
- Create/Update: `safari/Shared (App)/ContentView.swift` & `NomadaApp.swift`
- Create/Update: `safari/Shared (Extension)/SafariWebExtensionHandler.swift`
- Create: `safari/Shared (Tunnel)/PacketTunnelProvider.swift`
- Create: entitlements files (`App`, `Extension`, `Tunnel` for macOS + iOS with `group.com.legenki.nomada` and `com.apple.developer.networking.networkextension` = `packet-tunnel-provider`)
- Create: `scripts/sync-safari-resources.mjs` (or shell script) & update `package.json` (`build:safari`)
- Modify: `PROJECT_BIBLE.md` (document Safari target and `safari/` layout)

**Interfaces:**
- Consumes: `dist-safari/` (Task 1–2) and `NomadaCore` (Tasks 3–5).
- Produces:
  - `npm run build:safari` — builds `dist-safari/` and syncs all web assets into `safari/Shared (Extension)/Resources/`.
  - Compilable macOS + iOS Xcode project with all 6 targets (`Nomada (macOS)`, `Nomada (iOS)`, `Nomada Extension (macOS)`, `Nomada Extension (iOS)`, `Nomada Tunnel (macOS)`, `Nomada Tunnel (iOS)`).

- [ ] **Step 1: Generate base Safari Web Extension Xcode project with `safari-web-extension-converter`**

Run:
```bash
npm run build:safari:web
xcrun safari-web-extension-converter dist-safari \
  --project-location safari \
  --app-name Nomada \
  --bundle-identifier com.legenki.nomada \
  --swift \
  --no-open \
  --no-prompt
```
Expected: Creates `safari/Nomada/` Xcode project with macOS and iOS App + Extension targets.

- [ ] **Step 2: Implement native target files and wire `NomadaCore` + Packet Tunnel targets**

1. Create `safari/Config/Local.xcconfig.example` (`DEVELOPMENT_TEAM = ` comment) and add `safari/Config/Local.xcconfig` to `.gitignore`.
2. Replace `SafariWebExtensionHandler.swift` to decode `{ action, profile, blockAll, target }` from `SFExtensionMessageKey`, invoke `TunnelController` / `ProxyProbe`, and reply via `NSExtensionItem`.
3. Create `PacketTunnelProvider.swift` subclassing `NEPacketTunnelProvider`:
   - `startTunnel`: loads `TunnelConfig` from `SharedStore`, starts `ProxyRelay`, applies `NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")` with `NEProxySettings` (`httpServer`/`httpsServer` → `127.0.0.1:<port>` + `matchDomains = [""]`, or `proxyAutoConfigurationURL` when `profile.type == .pac`).
   - `handleAppMessage`: decodes updated `TunnelConfig`, calls `relay.update(config:)` (and re-applies `NEProxySettings` if switching to/from `.pac`).
   - `stopTunnel`: stops `ProxyRelay`.
4. Replace the generated WebView app UI with a clean multiplatform SwiftUI `ContentView.swift` showing VPN status, "Enable VPN Configuration" button (`TunnelController.installAndEnableVPN()`), and Safari Extension setup steps (plus `SFSafariApplication.showPreferencesForExtension` on macOS).
5. Add macOS + iOS Packet Tunnel targets (`com.legenki.nomada.tunnel`), App Group + Network Extension entitlements, and link local Swift package `safari/NomadaCore` in `project.pbxproj`.
6. Add `build:safari` script in `package.json` to run `TARGET=safari npm run build` and mirror `dist-safari/` into the Extension's `Resources/` directory.
7. Update `PROJECT_BIBLE.md` with the Safari build section.

- [ ] **Step 3: Verify full test suite and Xcode builds for macOS and iOS Simulator**

Run:
```bash
npm run test
npm run build && npm run build:firefox && npm run build:safari
swift test --package-path safari/NomadaCore
xcodebuild -project safari/Nomada/Nomada.xcodeproj -scheme "Nomada (macOS)" -configuration Debug CODE_SIGNING_ALLOWED=NO build
xcodebuild -project safari/Nomada/Nomada.xcodeproj -scheme "Nomada (iOS)" -destination "generic/platform=iOS Simulator" -configuration Debug CODE_SIGNING_ALLOWED=NO build
```
Expected: All Vitest tests PASS, all 3 web builds succeed, all `NomadaCore` Swift tests PASS, and both macOS and iOS Simulator `xcodebuild` builds succeed with exit code 0.

- [ ] **Step 4: Commit**

```bash
git add .gitignore package.json PROJECT_BIBLE.md safari/
git commit -m "feat(safari): add multiplatform macOS/iOS Xcode project with PacketTunnelProvider"
```
