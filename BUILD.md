# Building Nomada

The extension is written in TypeScript and bundled with [Vite](https://vitejs.dev)
(open source). One code base builds both browser versions; `TARGET=firefox`
selects the Firefox manifest and the Firefox-specific code paths at build time.

## Requirements

- Node.js 20 or later and npm (released builds were made with Node 26.12.1 and npm 11.20.0)
- A Unix shell with `zip` and `git` (only for the packaging scripts)

## Firefox (addons.mozilla.org)

```sh
npm ci
npm run build:firefox
```

`dist-firefox/` is the extension — the same files as in `nomada-firefox.zip`.
`npm run package:firefox` builds it and writes `nomada-firefox.zip` plus
`nomada-firefox-source.zip` (this repository at `HEAD`, for review).

`npm run lint:firefox` runs `web-ext lint`; `npm run start:firefox` opens a
Firefox profile with the built extension loaded.

## Chrome (Chrome Web Store)

```sh
npm ci
npm run build      # → dist/
npm run package    # → nomada-extension.zip
```

## Safari (macOS and iOS)

Needs Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen).

```sh
npm ci
npm run build:safari     # → dist-safari/, copied into the Xcode project
npm run generate:safari  # only after changing safari/Nomada/project.yml
swift test --package-path safari/NomadaCore
```

Copy `safari/Config/Local.xcconfig.example` to `Local.xcconfig`, put your team ID
in it, and run the "Nomada (iOS)" or "Nomada (macOS)" scheme of
`safari/Nomada/Nomada.xcodeproj`. `Info.plist` and `.entitlements` files are
written by XcodeGen: change them in `project.yml`, or the change is lost.

Safari extensions can't set a proxy, so the app contains a packet tunnel
(`NEPacketTunnelProvider`) that points the system at a small relay on 127.0.0.1.
The tunnel needs a paid developer team and doesn't run in the iOS Simulator.
While it is on, the proxy applies to web traffic from every app on the device.

To try it in Safari on a Mac, copy the signed `Nomada.app` to `/Applications`,
open it once to allow the VPN configuration, then turn the extension on in Safari
→ Settings → Extensions and let it work on all websites. Keep only one copy of
the app on the Mac: each new copy macOS finds (a build in DerivedData is enough)
restarts the extension, and Nomada switches off. Remove a build with
`lsregister -u <path>` before deleting it.

## What ends up in the package

| Output | Built from |
|---|---|
| `background.js` | `src/background/` |
| `spoof-main.js`, `spoof-bridge.js` | `src/content/` |
| `place/*.js` | `src/lib/place-files.ts`: one-line files; which of them run tells a page's first scripts the proxy's time zone and language |
| `popup.html/js/css` | `src/popup/`, `src/styles/` |
| `options.html/js/css` | `src/options/`, `src/styles/` |
| `manifest.json` | `manifest.firefox.json` (Firefox) or `manifest.json` (Chrome) |
| `icons/`, `land-110m.json`, `fonts/` | copied as is from `public/` |

Third-party code bundled in: `d3-geo` and `topojson-client` (versions pinned in
`package-lock.json`). `public/land-110m.json` is static map data (TopoJSON land
outlines). `public/fonts/TwemojiCountryFlags.woff2` is the Twemoji flag font,
see `public/fonts/LICENSE.md`.

`tools/proxy-list/` is not part of the package: it runs in GitHub Actions
(`.github/workflows/proxy-list.yml`) and publishes the public proxy list that
the settings page downloads.

`npm test` runs the unit tests (Vitest).

## Releasing to the Mac App Store

Texts, App Privacy answers and notes for the reviewer: `APP_STORE_LISTING.md`. Raise
`CURRENT_PROJECT_VERSION` in `safari/Nomada/project.yml` for every upload, then:

```sh
npm run build:safari && npm run generate:safari
xcodebuild -project safari/Nomada/Nomada.xcodeproj -scheme "Nomada (macOS)" \
  -configuration Release -destination 'generic/platform=macOS' \
  -archivePath /tmp/Nomada.xcarchive archive
xcodebuild -exportArchive -archivePath /tmp/Nomada.xcarchive \
  -exportOptionsPlist safari/Config/ExportOptions.plist \
  -exportPath /tmp/nomada-export -allowProvisioningUpdates
```

The last step signs for the store: it needs an Apple Distribution and a Mac Installer
Distribution certificate, and `-allowProvisioningUpdates` lets Xcode create them. Upload
the `.pkg` with Apple's Transporter app. Afterwards remove the archive's copy of the app
with `lsregister -u`, as above.

## Releasing

1. Bump the version in `manifest.json`, `manifest.firefox.json`,
   `manifest.safari.json`, `safari/Nomada/project.yml` (`MARKETING_VERSION`),
   `package.json` and `package-lock.json`, run `npm run build:safari` and
   `npm run generate:safari`, and commit as `chore: release X.Y.Z`.
2. Run `npm run package` and `npm run package:firefox`.
3. Upload to the Chrome Web Store and AMO; AMO also needs `nomada-firefox-source.zip`.
4. Publish the GitHub release, tagged on the release commit:

```sh
gh release create vX.Y.Z nomada-extension.zip nomada-firefox.zip \
  --title "Nomada X.Y.Z" --notes-file notes.md
```
