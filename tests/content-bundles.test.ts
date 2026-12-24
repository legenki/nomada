// The content scripts as they ship. spoof-main.js runs in the page's own world,
// where a global would tell any site that Nomada is there (and hand it the exports).
import { resolve } from 'path';
import { createContext, runInContext } from 'vm';
import { build, parseAst } from 'vite';
import { describe, expect, it } from 'vitest';
import { PLACE_FILES, PLACE_OFF, placeFiles } from '../src/lib/place-files';

async function bundle(mode: string, target = 'chrome'): Promise<string> {
  const result = await build({
    configFile: resolve(__dirname, '../vite.config.content.ts'),
    mode,
    logLevel: 'silent',
    define: { __TARGET__: JSON.stringify(target) },
    build: { write: false },
  });
  const [{ output }] = result as Extract<typeof result, unknown[]>;
  return output[0].code;
}

// Just enough of a page for all three scripts to run to the end.
const PAGE = `
  globalThis.window = globalThis;
  globalThis.EventTarget = class EventTarget { dispatchEvent() { return true; } };
  globalThis.Navigator = class Navigator { get language() { return 'en-US'; } get languages() { return ['en-US']; } };
  globalThis.navigator = new Navigator();
  globalThis.CustomEvent = class CustomEvent {};
  globalThis.listeners = [];
  globalThis.configure = [];
  globalThis.addEventListener = (type, fn) => {
    listeners.push(type);
    if (type === 'nomada:config') configure.push(detail => fn({ detail, stopImmediatePropagation() {} }));
  };
  globalThis.dispatchEvent = () => true;
  globalThis.localStorage = { getItem: () => null };
  globalThis.timers = [];
  globalThis.setTimeout = fn => { timers.push(fn); };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.document = { documentElement: { dataset: {} } };
  globalThis.chrome = { storage: {
    session: { get: () => { listeners.push('storage.get'); return Promise.resolve({}); } },
    onChanged: { addListener() {} },
  } };
`;

/** Names the script adds to `window`, non-enumerable ones and symbols included. */
function newGlobals(code: string): { added: PropertyKey[]; listeners: string[] } {
  const context = createContext({});
  runInContext(PAGE, context);
  const keys = () => runInContext('Reflect.ownKeys(globalThis)', context) as PropertyKey[];
  const before = new Set(keys());
  runInContext(code, context);
  return { added: keys().filter(k => !before.has(k)), listeners: [...context.listeners] };
}

describe.each([
  { mode: 'spoof-main', ran: 'nomada:config' },
  { mode: 'spoof-bridge', ran: 'storage.get' },
  { mode: 'theme', ran: 'storage' },
])('$mode bundle', ({ mode, ran }) => {
  it('leaves no global behind', async () => {
    const code = await bundle(mode);
    const { added, listeners } = newGlobals(code);
    expect(listeners).toContain(ran); // it did run
    expect(added).toEqual([]);
    // A top-level const, let or class isn't on window, but other scripts see it all the same.
    expect(parseAst(code).body.map(node => node.type)).toEqual(['ExpressionStatement']);
  });
});

// An iframe can be patched twice: by its own copy of the script and by the parent page's.
describe('two copies of spoof-main in one window', () => {
  const NZ = JSON.stringify({ timezone: 'Pacific/Auckland', locale: 'en-NZ', languages: ['en-NZ', 'en'], lat: -36.8, lon: 174.7 });
  const VALUES = `JSON.stringify([
    Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language, navigator.languages,
    new Date(2026, 0, 15, 12).getTime(), Date.parse('2026-01-15T12:00:00'), new Date('Jan 15, 2026 12:00').getTime(),
    new Date(1768431600000).toString(), new Date(1768431600000).toLocaleString(), new Date(1768431600000).getTimezoneOffset(),
    new Date(new Date(1768431600000).setHours(5)).toISOString(), (1234.5).toLocaleString(),
    String(Date), String(Intl.DateTimeFormat), String(Date.prototype.getHours), String(Function.prototype.toString),
    new Date() instanceof Date, new Date().constructor === Date,
  ])`;

  /** What the page sees once each copy, in order of installation, has got its config. */
  function valuesWith(code: string, configs: (string | null)[]): string {
    const context = createContext({});
    runInContext(PAGE, context);
    for (const _ of configs) runInContext(code, context);
    configs.forEach((c, i) => { if (c !== null) context.configure[i](c); });
    return runInContext(VALUES, context) as string;
  }

  it('show the page the same values as one copy does', async () => {
    const code = await bundle('spoof-main');
    const one = valuesWith(code, [NZ]);
    expect(one).toContain('Pacific/Auckland');
    expect(valuesWith(code, [NZ, NZ])).toBe(one);
    // The copies get their config separately, so one can be waiting for it.
    expect(valuesWith(code, [NZ, ''])).toBe(one);
    expect(valuesWith(code, ['', NZ])).toBe(one);
    // Safari can run a copy left from an earlier registration; only the first one hears the config.
    expect(valuesWith(code, [NZ, null])).toBe(one);
    expect(valuesWith(code, [null])).toBe(valuesWith(code, ['']));
    expect(valuesWith(code, ['', ''])).toBe(valuesWith(code, ['']));
  });
});

// The page's own scripts run right after ours, so everything here happens before any await.
describe('the first script of a page', () => {
  const NZ = { timezone: 'Pacific/Auckland', locale: 'en-NZ', languages: ['en-NZ', 'en'], lat: -36.8, lon: 174.7 };
  const SEEN = `[Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language, new Date(1768431600000).getHours()].join()`;

  /** A page on an Italian computer, with our scripts run the way the browser does. */
  async function openPage(files: string[], stored?: object, { target = 'chrome', bridgeFirst = false, left = [] as string[][] } = {}) {
    const [main, bridge] = await Promise.all([bundle('spoof-main', target), bundle('spoof-bridge', target)]);
    const page = createContext({});
    runInContext(PAGE, page);
    runInContext(`
      Object.defineProperty(Navigator.prototype, 'language', { get: () => 'it-IT', configurable: true });
      globalThis.Geolocation = class Geolocation { getCurrentPosition(ok) { ok({ coords: { latitude: 41.9, longitude: 12.5 } }); } };
      navigator.geolocation = new Geolocation();
    `, page);
    let answer!: (stored: object) => void;
    const area = { get: () => new Promise(r => { answer = r; }) };
    const asked: (() => void)[] = [];
    page.dispatchEvent = (e: { type: string }) => { if (e.type === 'nomada:ready') asked.forEach(fn => fn()); return true; };
    page.Event = class { constructor(readonly type: string) {} };
    const world = createContext({
      addEventListener: (type: string, fn: () => void) => { if (type === 'nomada:ready') asked.push(fn); },
      CustomEvent: class { constructor(readonly type: string, readonly init: { detail: string }) {} },
      dispatchEvent: (e: { init: { detail: string } }) => { for (const fn of page.configure) fn(e.init.detail); },
      chrome: { storage: { session: area, local: area, onChanged: { addListener() {} } } },
    });
    runInContext('globalThis.window = globalThis', world);
    const runBridge = () => {
      for (const version of [...left, files]) {
        for (const f of version) runInContext(PLACE_FILES[f], world);
        runInContext(bridge, world);
      }
    };
    if (bridgeFirst) runBridge();
    runInContext(main, page);
    if (!bridgeFirst) runBridge();
    return {
      see: (code = SEEN) => runInContext(code, page) as string,
      world,
      asks: () => asked.length > 0,
      storageAnswers: async () => { answer({ nomadaSpoof: stored }); await new Promise(r => setTimeout(r)); },
    };
  }

  it('sees the proxy\'s place at once', async () => {
    const page = await openPage(placeFiles(NZ), NZ);
    expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
    await page.storageAnswers();
    expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
  });

  it('sees nobody\'s place, not the real one, if the browser didn\'t say which', async () => {
    const page = await openPage([], NZ);
    expect(page.see()).toBe('UTC,en-US,23');
    await page.storageAnswers();
    expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
  });

  it('gets the real values back once Nomada is off', async () => {
    const page = await openPage(placeFiles(NZ));
    await page.storageAnswers();
    expect(page.see('navigator.language')).toBe('it-IT');
  });

  it('keeps one navigator.languages when the rest of the config arrives', async () => {
    const page = await openPage(placeFiles(NZ), NZ);
    page.see('globalThis.first = navigator.languages; ""');
    await page.storageAnswers();
    expect(page.see('String(navigator.languages === first)')).toBe('true');
  });

  it('waits for the proxy\'s coordinates instead of getting made-up or real ones', async () => {
    const page = await openPage(placeFiles(NZ), NZ);
    page.see('globalThis.got = []; navigator.geolocation.getCurrentPosition(p => got.push(p.coords.latitude, p.coords.longitude)); ""');
    expect(page.see('got.join()')).toBe('');
    await page.storageAnswers();
    page.see('timers.forEach(fn => fn()); ""');
    expect(page.see('got.join()')).toBe('-36.8,174.7');
  });

  it('can\'t switch the spoofing off by throwing when the coordinates come', async () => {
    const page = await openPage(placeFiles(NZ), NZ);
    page.see('navigator.geolocation.getCurrentPosition(() => { throw new Error("from the page"); }); ""');
    await page.storageAnswers();
    expect(() => page.see('timers.forEach(fn => fn()); ""')).toThrow('from the page');
    expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
  });

  // Safari runs the two scripts in either order.
  it.each([false, true])('sees the proxy\'s place at once in Safari, bridge first: %s', async bridgeFirst => {
    const page = await openPage(placeFiles(NZ), NZ, { target: 'safari', bridgeFirst });
    expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
    await page.storageAnswers();
    page.see('dispatchEvent(new Event("nomada:ready")); ""'); // asking again gets the whole config, not the first part
    page.see('globalThis.got = []; navigator.geolocation.getCurrentPosition(p => got.push(p.coords.latitude)); ""');
    expect(page.see('got.join()')).toBe('-36.8');
  });

  // It also goes on running versions registered earlier (see spoof-registration.test.ts).
  describe.each([false, true])('in a Safari tab with earlier versions left, bridge first: %s', bridgeFirst => {
    const AR = { timezone: 'America/Argentina/Buenos_Aires', locale: 'es-AR' };

    it('sees the real place once Nomada is off', async () => {
      const page = await openPage([PLACE_OFF], undefined, { target: 'safari', bridgeFirst, left: [placeFiles(AR), placeFiles(NZ)] });
      expect(page.see('navigator.language')).toBe('it-IT');
      await page.storageAnswers();
      expect(page.see('navigator.language')).toBe('it-IT');
    });

    it('sees the proxy\'s place once Nomada is on again', async () => {
      const page = await openPage(placeFiles(NZ), NZ, { target: 'safari', bridgeFirst, left: [placeFiles(AR), [PLACE_OFF]] });
      expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
      await page.storageAnswers();
      expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
    });
  });

  it('has no second event to overhear in Chrome and Firefox, which keep the order', async () => {
    for (const target of ['chrome', 'firefox']) expect((await openPage(placeFiles(NZ), NZ, { target })).asks()).toBe(false);
  });

  it('leaves nothing behind for the next page in the same window', async () => {
    const { world } = await openPage(placeFiles(NZ), NZ);
    expect('nomadaPlace' in world).toBe(false);
  });
});
