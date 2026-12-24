# Nomada — Mac App Store listing

The Safari version: a Mac app with a Safari extension inside. How to build and upload it:
`BUILD.md`, "Releasing to the Mac App Store".

The settings page has **no gallery of public proxies** here (`PUBLIC_GALLERY` in
`src/lib/platform.ts`), so don't mention one, and don't call Nomada a VPN: guideline 5.4
lets only organizations offer a VPN service. Don't name other browsers either (2.3.10).

## Name
*Max 30 characters.*
```
Nomada: Proxy & Location Match
```

## Subtitle
*Max 30 characters.*
```
One place for every website
```

## Promotional text
*Max 170 characters. Can be changed without a review.*
```
Use your own proxy in Safari, and let your location, time zone and language follow it, so every website sees one consistent place.
```

## Description
*Max 4,000 characters, plain text.*
```
Nomada sets up your own proxy for Safari and makes the rest of the browser match it. Flip one switch: your web traffic goes through the proxy, and your geolocation, time zone and language change to the place where the proxy is.

A proxy changes your IP address, but your clock, language and location still say where you really are. Nomada keeps them in step, so a website reads one consistent place.

YOU BRING THE PROXY
Nomada is a tool for setting up a proxy that you already have: your company's, your own server's, or one from a provider you chose. It has no servers, sells no access and comes with no proxies.

SET UP IN ONE PASTE
Paste the proxy in any common format: host:port, host:port:user:pass, user:pass@host:port or socks5://… Leave the type on Auto, and Nomada checks whether it speaks HTTP, SOCKS5 or HTTPS, finds the country it exits in, and tells you plainly if it can't be reached or rejects the login. PAC scripts and SOCKS5 with a username and password work too.

EVERYTHING FOLLOWS THE PROXY
• Geolocation reports the proxy's coordinates
• The time zone and clock follow the proxy
• The language and regional formats follow the proxy's country
• WebRTC in web pages is limited to relay servers, which stops the usual check for your real IP address

BACKUP PROXIES
Put your proxies in order and turn on Failover. If one stops answering, Nomada moves to the next, and your location, time zone and language move with it. If none answers, requests are blocked rather than sent from your real address.

A GLOBE THAT SHOWS WHERE YOU ARE
See your real place while Nomada is off, and your route to the proxy while it is on, with the local time, language and IP address that websites see.

FOR
• Developers and testers checking translations, time zones and location features
• People who work through a company's or their own proxy
• Travellers who want websites to see one steady place

GOOD TO KNOW
• Safari extensions can't set a proxy themselves, so Nomada adds a VPN configuration. The tunnel starts and ends on your own Mac and only hands web traffic to your proxy. While it is on, that applies to web traffic from every app, not only Safari.
• Nomada doesn't make you anonymous. Websites can still recognise you by cookies, accounts and other signs, and whoever runs your proxy can see which sites you visit.

PRIVACY
No account, no ads, no analytics. Your proxies stay on your Mac, and a login is sent only to its own proxy. To show and match places, Nomada asks ipwho.is where an IP address is: yours while it is off, the proxy's while it is on.
```

## Keywords
*Max 100 bytes, separated by commas; don't repeat the name.*
```
socks5,http,https,pac,timezone,locale,language,geolocation,webrtc,failover,extension,qa,testing
```

## Links and other fields

| Field | Value |
|---|---|
| Bundle ID | `com.legenki.nomada` |
| SKU | `nomada-mac` |
| Primary language | English (U.S.) |
| Category | Utilities (second: Developer Tools) |
| Price | Free |
| Privacy Policy URL | https://github.com/legenki/nomada/blob/main/PRIVACY.md |
| Support URL | https://github.com/legenki/nomada/issues |
| Marketing URL | https://github.com/legenki/nomada |
| Copyright | *(the year and the name on the developer account)* |
| Age rating | Every question "No" / "None" → 4+ |
| Encryption | Already answered in `Info.plist` (`ITSAppUsesNonExemptEncryption` = false: only the system's own TLS) |
| Availability | Leave out countries that license VPN apps, China mainland first: 5.4 asks for a licence there |
| EU trader status | The account holder's own answer (Digital Services Act) |

## App Privacy
The strict answer, the same as on addons.mozilla.org (`locationInfo`):

- **Data collected:** Location → **Coarse Location**
- **Used for:** App Functionality
- **Linked to the user:** No · **Used for tracking:** No

Why: ipwho.is gets the IP address it is asked about and answers with a city, and Nomada doesn't
control how long that service keeps its logs. Nothing goes to the developer.

## Screenshots
2560×1600, in `store-assets/mac/`, in this order:

1. `1-popup.png`: the popup while Nomada is on
2. `2-proxies.png`: the list of proxies
3. `3-add-proxy.png`: adding a proxy
4. `4-app.png`: the Mac app's window

## Notes for App Review
*Fill in the test proxy before submitting: without a working one nobody can check the app.*
```
Nomada is a utility for setting up a proxy that the user already has. It is not a VPN service: we run no servers, provide or sell no access, and the app contains no proxy addresses. The user types or pastes the address of their own proxy. There is no account and no purchase.

WHY IT USES NETWORK EXTENSION
Safari web extensions have no API for setting a proxy. The app therefore contains a packet tunnel provider that sets NEProxySettings and passes web traffic to the user's proxy through a small relay on 127.0.0.1. The tunnel ends on the same Mac; no traffic goes to us. It is configured through NETunnelProviderManager (a subclass of NEVPNManager). Nomada doesn't read, change or record the traffic.

DATA
The app's first screen says what happens to the user's data, above the button that adds the VPN configuration. The only outside service is https://ipwho.is, asked where an IP address is, to show the place and match the time zone and language. Privacy policy: https://github.com/legenki/nomada/blob/main/PRIVACY.md

The extension asks for access to all websites because the time zone, language and location of the proxy have to apply on every site the user opens.

HOW TO TEST
1. Open Nomada, click Allow, and allow the VPN configuration.
2. Click "Open Safari settings", turn on the Nomada extension and allow it on all websites.
3. In Safari's toolbar click the Nomada icon, then Manage, then Add proxy.
4. Paste this test proxy and click Save: [host:port:user:pass of a proxy that stays up during the review]
5. Click the Nomada icon again and switch from Direct to Proxy. The globe shows the proxy's place, time and language.
6. Open https://ipwho.is in a tab: it shows the proxy's IP address. Switch back to Direct: it shows your own.

The versions of Nomada for other browsers also show a list of public proxies found on the internet. It is not part of this app.
```
