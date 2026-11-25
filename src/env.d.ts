/** Replaced at build time with the browser the build is for (see vite.target.ts). */
declare const __TARGET__: 'chrome' | 'firefox' | 'safari';

// Firefox-only parts of the proxy API, which @types/chrome doesn't describe.
declare namespace chrome.proxy {
  interface FirefoxProxyInfo {
    type: 'direct' | 'http' | 'https' | 'socks' | 'socks4';
    host?: string;
    port?: number;
    /** SOCKS only. */
    username?: string;
    password?: string;
    /** SOCKS only: resolve host names through the proxy. */
    proxyDNS?: boolean;
    failoverTimeout?: number;
  }

  interface FirefoxRequestDetails {
    requestId: string;
    url: string;
    tabId: number;
    originUrl?: string;
  }

  /**
   * undefined: the browser's own setting. null: direct. A list: proxies to try
   * in order, where a trailing null means "no failover" (fail closed).
   */
  type FirefoxProxyAnswer = FirefoxProxyInfo | (FirefoxProxyInfo | null)[] | null | undefined;

  const onRequest: {
    addListener(
      listener: (details: FirefoxRequestDetails) => FirefoxProxyAnswer | Promise<FirefoxProxyAnswer>,
      filter: { urls: string[] },
    ): void;
  };
}
