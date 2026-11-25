# Safari version (macOS & iOS) — design

Date: 2026-11-25

## Goal

Ship Nomada for Safari on **macOS and iOS** (App Store) from the same TypeScript codebase (`TARGET=safari`), with full functional parity with Chrome and Firefox: HTTP, HTTPS, SOCKS5 (with username/password), PAC URLs, routing rules, Auto proxy detection, Failover (including fail-closed `exhausted` mode), and full page identity spoofing (geolocation, timezone, `navigator.language(s)`, `Accept-Language`).

## Platform constraints & decisions

Safari Web Extensions lack `browser.proxy`, `webRequest.onAuthRequired`, and `privacy.network.webRTCIPHandlingPolicy`. Inside the macOS and iOS App Store sandboxes, the only App Store–compatible mechanism to route Safari traffic through arbitrary proxies is a **Network Extension (`NEPacketTunnelProvider`)**.

- **One codebase, build-time target:** `TARGET=safari` → `__TARGET__ === 'safari'`, output `dist-safari/`, manifest `manifest.safari.json`. Chrome and Firefox builds remain unchanged.
- **Native container & tunnel (`safari/`):** Multiplatform Xcode project (macOS 13.3+ / Safari 16.4+ and iOS 16.4+), base bundle ID `com.legenki.nomada`, App Group `group.com.legenki.nomada`, `DEVELOPMENT_TEAM` kept out of git in `safari/Config/Local.xcconfig` (with `Local.xcconfig.example` checked in).
- **Pure-Swift proxy relay inside `NEPacketTunnelProvider`:** Uses Apple's `Network.framework` (`NWListener` + `NWConnection`) with zero external C/Rust/Go dependencies to stay well within iOS's 50 MB Network Extension memory limit and keep App Store review straightforward.
- **WebRTC trade-off:** `NEProxySettings` routes all HTTP, HTTPS, and WebSocket traffic through the local relay, but does not intercept raw UDP (WebRTC). Safari hides local IPs by default via mDNS; full UDP tunneling is out of scope for v1.

## Differences from Chrome and Firefox

| Area | Chrome | Firefox | Safari |
|---|---|---|---|
| Background | service worker | event page (`scripts`) | service worker (`type: module`) |
| Routing | `proxy.settings` | `proxy.onRequest` | `sendNativeMessage` → `NEPacketTunnelProvider` + local Swift relay |
| SOCKS5 login | unsupported | `ProxyInfo` + `proxyDNS` | supported in Swift relay (RFC 1928/1929, `ATYP=0x03`) |
| PAC profiles | `proxy.settings` | unsupported | `NEProxySettings.proxyAutoConfigurationURL` |
| Auto probe | temporary PAC | `onRequest` probe state | direct Swift socket probe (`ProxyProbe`) — active tunnel untouched |
| Proxy errors / Failover | `proxy.onProxyError` | `webRequest.onErrorOccurred` | `ProxyRelay` error counter in App Group + `chrome.alarms` / popup status poll |
| Auth listener | `webRequest.onAuthRequired` | `webRequest.onAuthRequired` | handled natively by `ProxyRelay` (`Proxy-Authorization` / RFC 1929) |
| Spoof config storage | `storage.session` | `storage.local` | `storage.local` |
| DNR resource types | `ResourceType` enum | explicit Firefox list | explicit Safari list |
| Host access | granted at install | revocable → popup "Allow" | per-site / revocable → popup "Allow" |
| WebRTC policy | `privacy.network` | `privacy.network` | not available (skipped) |

## Architecture

### 1. Web Extension layer (`src/` & build)

- **`vite.target.ts` & `src/env.d.ts`:** Extend target union to `'chrome' | 'firefox' | 'safari'`; `TARGET=safari` outputs to `dist-safari/` and copies `manifest.safari.json`.
- **`src/lib/platform.ts`:**
  - `SOCKS_LOGIN = __TARGET__ === 'firefox' || __TARGET__ === 'safari'`
  - `SUPPORTS_PAC = __TARGET__ === 'chrome' || __TARGET__ === 'safari'`
- **`manifest.safari.json`:**
  - `manifest_version: 3`, `background: { service_worker: "background.js", type: "module" }`, `options_ui: { page: "options.html", open_in_tab: true }`.
  - `permissions`: `["storage", "scripting", "declarativeNetRequestWithHostAccess", "nativeMessaging", "alarms"]`.
  - `host_permissions`: `["<all_urls>"]`.
- **`src/background/safari-proxy.ts`:**
  - Thin wrapper around `chrome.runtime.sendNativeMessage('com.legenki.nomada', message)`.
  - Exports `applySafariProxy(profile, options?)`, `disableSafariProxy()`, `detectSafariProxy(target, realIp?)`, and `getSafariProxyStatus()`.
- **`src/background/proxy.ts`:** On Safari, validates server/PAC, delegates to `safari-proxy.ts` (passing `blockAll: true` when `failover.exhausted` is set), and skips `applyWebRtcPolicy()`.
- **`src/background/detect.ts`:** On Safari, delegates `detectProxyType()` to `detectSafariProxy()` so `ProxyProbe` tests `http` → `socks5` → `https` directly without disturbing the active tunnel.
- **`src/background/spoof.ts` & `src/content/spoof-bridge.ts`:**
  - Use `chrome.storage.local` on Safari (same as Firefox).
  - Use an explicit Safari `ALL_RESOURCE_TYPES` list (`main_frame`, `sub_frame`, `stylesheet`, `script`, `image`, `font`, `object`, `xmlhttprequest`, `ping`, `csp_report`, `media`, `websocket`, `other`).
  - Omit `matchOriginAsFallback` in `registerContentScripts` on Safari for Safari 16.4 compatibility.
- **`src/background/index.ts` & `src/popup/index.ts`:**
  - Tree-shake out `chrome.proxy.*` and `chrome.webRequest.*` listeners on Safari.
  - Enable the `<all_urls>` host-permission check, `permissions.onRemoved` listener, and popup "Allow" banner for Safari (same as Firefox).
  - Schedule a `chrome.alarms` check while Nomada is enabled with Failover on Safari: poll `getSafariProxyStatus()`, trigger `failover.onFailure()` if `errorCount` increased, and reconcile to `enabled: false` if the user manually disconnected the VPN in system settings.
  - Ensure popup CSS stays responsive (`max-width: 100vw`) inside the iOS Safari extension sheet.

### 2. Native Swift layer (`safari/`)

Multiplatform Xcode project (`safari/Nomada.xcodeproj`) with a local Swift package (`safari/NomadaCore/`) imported by all 6 targets (macOS + iOS: App, Safari Extension, Packet Tunnel), sharing App Group `group.com.legenki.nomada`:

- **`safari/NomadaCore/Sources/NomadaCore/ProxyModels.swift`:** Codable models matching the TS IPC payloads (`ProxyProfilePayload`, `RoutingRulesPayload`, `NativeRequest`, `NativeResponse`, `TunnelStatus`, `ProbeResult`).
- **`safari/NomadaCore/Sources/NomadaCore/SharedStore.swift`:** App Group `UserDefaults` persistence for the active proxy profile, `blockAll` flag, and upstream error tracking (`errorCount`, `lastError`).
- **`safari/NomadaCore/Sources/NomadaCore/RoutingMatcher.swift`:** Pure-Swift `shExpMatch` glob matcher for whitelist/blacklist routing rules (matching `firefox-proxy.ts` / PAC semantics).
- **`safari/NomadaCore/Sources/NomadaCore/ProxyRelay.swift`:**
  - Local `NWListener` on `127.0.0.1` (ephemeral port).
  - Handles HTTP requests (`GET`/`POST`/etc. with absolute URI) and `CONNECT host:port` tunnels (HTTPS / WebSocket).
  - Evaluates `RoutingMatcher`: excluded hosts connect `DIRECT`; proxied hosts connect to the configured upstream:
    - **HTTP:** forwards request or `CONNECT` with optional `Proxy-Authorization: Basic`.
    - **HTTPS:** same over TLS (`NWProtocolTLS.Options`).
    - **SOCKS5:** RFC 1928 greeting → optional RFC 1929 username/password auth → `CONNECT` with `ATYP=0x03` (domain name resolved by proxy).
  - **Fail-closed:** if `blockAll` is true or upstream fails / rejects auth, responds `502 Bad Gateway` and closes the connection (never falls back to `DIRECT`), incrementing `errorCount` and recording `lastError` in `SharedStore`.
- **`safari/NomadaCore/Sources/NomadaCore/ProxyProbe.swift`:**
  - Reuses the HTTP/HTTPS/SOCKS5 handshake helpers from `ProxyRelay` to issue a single `GET https://ipwho.is/` through candidate types (`http`, `socks5`, `https`) in order.
  - Classifies `timeout`, `auth_required`, `auth_rejected`, `unreachable`, or returns `{ type, rawPlace }` for TS `toPlace()` parsing.
- **`safari/NomadaCore/Sources/NomadaCore/TunnelController.swift`:**
  - Manages `NETunnelProviderManager` (find existing Nomada manager, start/stop tunnel, hot-reload profile via `sendProviderMessage` without tearing down an active tunnel).
  - Returns `code: "VPN_PERMISSION_REQUIRED"` if no VPN configuration has been installed yet via the containing app.
- **`safari/Shared (App)/ContentView.swift`:** Minimal SwiftUI onboarding app (macOS + iOS) showing VPN configuration status (with one-tap "Enable VPN Configuration" button calling `NETunnelProviderManager.saveToPreferences()`) and Safari Extension setup guidance.
- **`safari/Shared (Extension)/SafariWebExtensionHandler.swift`:** Handles `sendNativeMessage` requests (`applyProxy`, `disableProxy`, `detectProxy`, `getStatus`).
- **`safari/Shared (Tunnel)/PacketTunnelProvider.swift`:** `NEPacketTunnelProvider` subclass that starts `ProxyRelay`, applies `NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")` with `NEProxySettings` (`httpServer`/`httpsServer` pointing to `127.0.0.1:<port>` with `matchDomains = [""]`, or `proxyAutoConfigurationURL` for PAC profiles), and handles `handleAppMessage` for live profile / `blockAll` updates.

### 3. Native messaging contract

| `action` | Payload | Response |
|---|---|---|
| `applyProxy` | `{ profile: ProxyProfilePayload \| null, blockAll?: boolean }` | `{ success: boolean, error?: string, code?: "VPN_PERMISSION_REQUIRED" }` |
| `disableProxy` | `{}` | `{ success: boolean, error?: string }` |
| `detectProxy` | `{ target: ProbeTarget }` | `{ success: boolean, type?: "http" \| "https" \| "socks5", rawPlace?: unknown, error?: string }` |
| `getStatus` | `{}` | `{ connected: boolean, errorCount: number, lastError?: string }` |

## Error handling & edge cases

- **VPN not configured yet:** `applyProxy` returns `VPN_PERMISSION_REQUIRED`; Nomada stays off and popup displays `"Open the Nomada app once to allow the VPN configuration"`.
- **VPN turned off externally in system settings:** `getStatus` reports `connected: false`; background reconciles state to `enabled: false` so the UI never shows false protection.
- **All failover proxies down (`exhausted`):** `applyProxy` sends `blockAll: true`; tunnel remains up and relay returns `502`, preventing IP leaks until the user switches to Direct.
- **Host permission revoked:** `permissions.onRemoved` disables Nomada; popup shows the "Allow" banner.

## Build & testing

- **Build scripts (`package.json`):**
  - `build:safari`: `TARGET=safari npm run build` + sync `dist-safari/` into `safari/Shared (Extension)/Resources/`.
- **TypeScript unit tests (`vitest`):**
  - `tests/safari-proxy.test.ts`: native messaging payloads/responses, `VPN_PERMISSION_REQUIRED`, `blockAll`, `detectSafariProxy`, `getSafariProxyStatus`, `probeOrder`/`validateProfile` with Safari capabilities.
- **Swift unit tests (`swift test` via `safari/NomadaCore/Package.swift`):**
  - Unit tests for `ProxyModels` JSON round-trip, `RoutingMatcher` glob rules, `ProxyRelay` (loopback HTTP/HTTPS/SOCKS5 mock upstreams, auth, fail-closed `502` on dead upstream), and `ProxyProbe` error classification.
- **Xcode build verification:**
  - `xcodebuild` for macOS and iOS Simulator schemes with `CODE_SIGNING_ALLOWED=NO` to verify all 6 targets compile cleanly.
