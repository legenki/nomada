// What differs between the Chrome, Firefox and Safari builds (see vite.target.ts).

export const TARGET = __TARGET__;

/** Firefox (proxy.onRequest) and Safari (native Swift relay) can log in to SOCKS5 proxies; Chrome can't. */
export const SOCKS_LOGIN = __TARGET__ === 'firefox' || __TARGET__ === 'safari';

/** Chrome (proxy.settings) and Safari (NEProxySettings) support remote PAC scripts; Firefox doesn't. */
export const SUPPORTS_PAC = __TARGET__ === 'chrome' || __TARGET__ === 'safari';
