// What differs between the Chrome, Firefox and Safari builds (see vite.target.ts).

export const TARGET = __TARGET__;

/** Firefox (proxy.onRequest) and Safari (native Swift relay) can log in to SOCKS5 proxies; Chrome can't. */
export const SOCKS_LOGIN = __TARGET__ === 'firefox' || __TARGET__ === 'safari';

/** Chrome (proxy.settings) and Safari (NEProxySettings) support remote PAC scripts; Firefox doesn't. */
export const SUPPORTS_PAC = __TARGET__ === 'chrome' || __TARGET__ === 'safari';

/**
 * The settings page's gallery of public proxies. Not in Safari: the App Store version only sets
 * up a proxy that the user brings (guideline 5.4 leaves offering a service to organizations).
 */
export const PUBLIC_GALLERY = __TARGET__ !== 'safari';
