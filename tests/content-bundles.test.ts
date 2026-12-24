// The content scripts as they ship. spoof-main.js runs in the page's own world,
// where a global would tell any site that Nomada is there (and hand it the exports).
import { resolve } from 'path';
import { webcrypto } from 'crypto';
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

interface Sent { type: string; detail?: unknown; cancelable?: boolean; stopped?: boolean; prevented?: boolean }

/** The window both worlds share: one list of listeners, called in the order they were added. */
function createBus() {
  let listeners: { type: string; fn: unknown; once: boolean; call: (e: Sent) => void }[] = [];
  return {
    types: () => listeners.map(l => l.type),
    add: (type: string, fn: unknown, once: boolean, call: (e: Sent) => void) => { listeners.push({ type, fn, once, call }); },
    remove: (type: string, fn: unknown) => { listeners = listeners.filter(l => l.type !== type || l.fn !== fn); },
    dispatch(e: Sent): boolean {
      for (const l of [...listeners]) {
        if (l.type !== e.type || !listeners.includes(l)) continue;
        if (l.once) listeners = listeners.filter(x => x !== l);
        l.call(e);
        if (e.stopped) break;
      }
      return !e.prevented;
    },
  };
}
type Bus = ReturnType<typeof createBus>;

// Each world has its own Event classes, so a page that changes its own can't touch the bridge's.
const EVENTS = `
  globalThis.window = globalThis;
  {
    const sent = new WeakMap();
    const view = (Class, e) => { const v = Object.create(Class.prototype); sent.set(v, e); return v; };
    globalThis.Event = class Event {
      constructor(type, init) { sent.set(this, { type, detail: init?.detail ?? null, cancelable: !!init?.cancelable }); }
      get type() { return sent.get(this).type; }
      stopImmediatePropagation() { sent.get(this).stopped = true; }
      preventDefault() { const e = sent.get(this); if (e.cancelable) e.prevented = true; }
    };
    globalThis.CustomEvent = class CustomEvent extends Event { get detail() { return sent.get(this).detail; } };
    const bus = globalThis.bus;
    delete globalThis.bus;
    globalThis.addEventListener = (type, fn, options) => bus.add(type, fn, !!options?.once, e => fn(view(CustomEvent, e)));
    globalThis.removeEventListener = (type, fn) => bus.remove(type, fn);
    globalThis.dispatchEvent = event => bus.dispatch(sent.get(event));
  }
`;

// Just enough of a page for all three scripts to run to the end.
const PAGE = `
  ${EVENTS}
  globalThis.EventTarget = class EventTarget { dispatchEvent() { return true; } };
  globalThis.Navigator = class Navigator { get language() { return 'en-US'; } get languages() { return ['en-US']; } };
  globalThis.navigator = new Navigator();
  globalThis.crypto = { getRandomValues: a => a.map((_, i) => i + 1) };
  globalThis.localStorage = { getItem: () => null };
  globalThis.timers = [];
  globalThis.setTimeout = fn => { timers.push(fn); };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.document = { documentElement: { dataset: {} } };
  globalThis.chrome = { storage: {
    session: { get: () => { addEventListener('storage.get', () => {}); return Promise.resolve({}); } },
    onChanged: { addListener() {} },
  } };
`;

/** Names the script adds to `window`, non-enumerable ones and symbols included. */
function newGlobals(code: string): { added: PropertyKey[]; listeners: string[] } {
  const bus = createBus();
  const context = createContext({ bus });
  runInContext(PAGE, context);
  const keys = () => runInContext('Reflect.ownKeys(globalThis)', context) as PropertyKey[];
  const before = new Set(keys());
  runInContext(code, context);
  return { added: keys().filter(k => !before.has(k)), listeners: bus.types() };
}

describe.each([
  { mode: 'spoof-main', ran: 'nomada:key', leaves: [] },
  { mode: 'spoof-bridge', ran: 'storage.get', leaves: ['nomadaKey'] }, // in its own world, for other copies of it
  { mode: 'theme', ran: 'storage', leaves: [] },
])('$mode bundle', ({ mode, ran, leaves }) => {
  it('leaves no global a page could see', async () => {
    const code = await bundle(mode);
    const { added, listeners } = newGlobals(code);
    expect(listeners).toContain(ran); // it did run
    expect(added).toEqual(leaves);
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
    const bus = createBus();
    const context = createContext({ bus });
    runInContext(PAGE, context);
    configs.forEach((c, i) => {
      runInContext(code, context);
      if (c !== null) bus.dispatch({ type: 'nomada:key', detail: `key${i}`, cancelable: true });
    });
    configs.forEach((c, i) => { if (c !== null) bus.dispatch({ type: `key${i}`, detail: c }); });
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
    // Safari can run a copy left from an earlier registration; only the first one gets a key.
    expect(valuesWith(code, [NZ, null])).toBe(one);
    expect(valuesWith(code, [null])).toBe(valuesWith(code, ['']));
    expect(valuesWith(code, ['', ''])).toBe(valuesWith(code, ['']));
  });
});

// The page's own scripts run right after ours, so everything here happens before any await.
describe('the first script of a page', () => {
  const NZ = { timezone: 'Pacific/Auckland', locale: 'en-NZ', languages: ['en-NZ', 'en'], lat: -36.8, lon: 174.7 };
  const SEEN = `[Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language, new Date(1768431600000).getHours()].join()`;

  /**
   * A page on an Italian computer, with our scripts run the way the browser does: `m`ain, then `b`ridge.
   * Safari also runs the versions of the bridge that are `left` from earlier, before the current one.
   */
  async function openPage(files: string[], stored?: object, { target = 'chrome', left = [] as string[][], order = 'm' + 'b'.repeat(left.length + 1) } = {}) {
    const [main, bridge] = await Promise.all([bundle('spoof-main', target), bundle('spoof-bridge', target)]);
    const bus: Bus = createBus();
    const page = createContext({ bus });
    runInContext(PAGE, page);
    runInContext(`
      Object.defineProperty(Navigator.prototype, 'language', { get: () => 'it-IT', configurable: true });
      globalThis.Geolocation = class Geolocation { getCurrentPosition(ok) { ok({ coords: { latitude: 41.9, longitude: 12.5 } }); } };
      navigator.geolocation = new Geolocation();
    `, page);
    const answers: ((stored: object) => void)[] = [];
    const area = { get: () => new Promise(r => { answers.push(r); }) };
    const changed: ((changes: object, area: string) => void)[] = [];
    const world = createContext({
      bus,
      crypto: webcrypto,
      chrome: { storage: { session: area, local: area, onChanged: { addListener: (fn: typeof changed[0]) => changed.push(fn) } } },
    });
    runInContext(EVENTS, world);
    const versions = [...left, files];
    for (const script of order) {
      if (script === 'm') { runInContext(main, page); continue; }
      for (const f of versions.shift()!) runInContext(PLACE_FILES[f], world);
      runInContext(bridge, world);
    }
    return {
      /** Runs the page's own code; `busy` tells what it calls itself from what our scripts call. */
      see: (code = SEEN) => {
        page.busy = true;
        try { return runInContext(code, page) as string; } finally { page.busy = false; }
      },
      world,
      listeners: bus.types,
      change: (config?: object) => {
        for (const fn of changed) fn({ nomadaSpoof: { newValue: config } }, target === 'chrome' ? 'session' : 'local');
      },
      storageAnswers: async () => { for (const answer of answers) answer({ nomadaSpoof: stored }); await new Promise(r => setTimeout(r)); },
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

  // Asks for the key the way the page-world script does in Safari, then tries whatever it hears.
  const LEARN = `globalThis.learnt = [];
    addEventListener('nomada:key', e => { learnt.push(e.detail); dispatchEvent(new CustomEvent(e.detail, { detail: '' })); });
    for (let i = 0; i < 5; i++) dispatchEvent(new CustomEvent('nomada:ready', { cancelable: true })); ""`;

  // Safari runs the two scripts in either order.
  it.each(['mb', 'bm'])('sees the proxy\'s place at once in Safari, order %s', async order => {
    const page = await openPage(placeFiles(NZ), NZ, { target: 'safari', order });
    expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
    await page.storageAnswers();
    page.see('globalThis.got = []; navigator.geolocation.getCurrentPosition(p => got.push(p.coords.latitude)); ""');
    expect(page.see('got.join()')).toBe('-36.8');
    page.see(LEARN);
    expect(page.see('learnt.join()')).toBe('');
    page.change({ ...NZ, timezone: 'Asia/Tokyo' });
    expect(page.see()).toBe('Asia/Tokyo,en-NZ,8');
    page.change();
    expect(page.see('navigator.language')).toBe('it-IT');
  });

  // It also goes on running versions registered earlier (see spoof-registration.test.ts).
  describe.each(['mbbb', 'bbbm', 'bmbb', 'bbmb', 'mmbbb', 'bbbmm', 'mbbbm', 'bmmbb', 'bmbmb', 'mbmbb'])('in a Safari tab with earlier versions left, order %s', order => {
    const AR = { timezone: 'America/Argentina/Buenos_Aires', locale: 'es-AR' };

    it('sees the real place once Nomada is off', async () => {
      const page = await openPage([PLACE_OFF], undefined, { target: 'safari', order, left: [placeFiles(AR), placeFiles(NZ)] });
      expect(page.see('navigator.language')).toBe('it-IT');
      await page.storageAnswers();
      expect(page.see('navigator.language')).toBe('it-IT');
    });

    it('sees the proxy\'s place once Nomada is on again, and can\'t change that', async () => {
      const page = await openPage(placeFiles(NZ), NZ, { target: 'safari', order, left: [placeFiles(AR), [PLACE_OFF]] });
      expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
      page.see(LEARN);
      await page.storageAnswers();
      expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
      expect(page.see('learnt.join()')).toBe('');
      page.change();
      expect(page.see('navigator.language')).toBe('it-IT');
    });
  });

  // The first thing a page can do, before the whole config comes from storage.
  const FORGE = `for (const type of ['nomada:key', 'nomada:config', 'nomada:ready', '', 'undefined', 'null'])
    for (const detail of [undefined, '', 'null', '{}', 'nomada:key']) dispatchEvent(new CustomEvent(type, { detail, cancelable: true })); ""`;
  const replace = (on: string, name: string, instead: string) => `{
    const real = ${on}[${name}];
    ${on}[${name}] = function (...args) { if (!busy) { ${instead} } return new.target ? new real(...args) : real.apply(this, args); };
  } ""`;
  const SPOIL = {
    'sending our events itself': FORGE,
    'replacing JSON.parse': replace('JSON', '"parse"', 'return null;'),
    'making JSON.parse throw': replace('JSON', '"parse"', 'throw 1;'),
    'replacing event.detail': 'Object.defineProperty(CustomEvent.prototype, "detail", { get: () => "" }); ""',
    'making array iteration throw': replace('Array.prototype', 'Symbol.iterator', 'throw 1;'),
    'making String throw': replace('globalThis', '"String"', 'throw 1;'),
    'replacing Reflect.apply': replace('Reflect', '"apply"', 'return "";'),
  };
  it.each(['chrome', 'firefox', 'safari'].flatMap(target => Object.keys(SPOIL).map(how => ({ target, how }))))(
    'can\'t switch the spoofing off in $target by $how', async ({ target, how }) => {
      for (const order of target === 'safari' ? ['mb', 'bm'] : ['mb']) {
        const page = await openPage(placeFiles(NZ), NZ, { target, order });
        page.see(SPOIL[how as keyof typeof SPOIL]);
        expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
        await page.storageAnswers();
        page.see(FORGE);
        expect(page.see()).toBe('Pacific/Auckland,en-NZ,12');
        // The bridge itself still can, whatever the page did.
        page.change({ ...NZ, timezone: 'Asia/Tokyo' });
        expect(page.see()).toBe('Asia/Tokyo,en-NZ,8');
        page.change();
        expect(page.see('navigator.language')).toBe('it-IT');
      }
    });

  it.each(['chrome', 'firefox', 'safari'])('can\'t tell from our events that Nomada is there in %s', async target => {
    for (const order of target === 'safari' ? ['mb', 'bm'] : ['mb']) {
      const page = await openPage(placeFiles(NZ), NZ, { target, order });
      // No name left that a page could know, and none that is the same on the next page.
      const names = page.listeners();
      expect(names).toHaveLength(1);
      expect(names.join()).not.toMatch(/nomada/i);
      expect((await openPage(placeFiles(NZ), NZ, { target, order })).listeners()).not.toEqual(names);
      page.see(`globalThis.noticed = [];
        for (const type of ['nomada:key', 'nomada:config', 'nomada:ready']) {
          if (!dispatchEvent(new CustomEvent(type, { cancelable: true }))) noticed.push('answered ' + type);
          addEventListener(type, () => noticed.push('heard ' + type));
        }
        for (const [on, name] of [[JSON, 'parse'], [Reflect, 'apply'], [Array.prototype, 'join'], [Array.prototype, 'toString'],
          [Array.prototype, 'push'], [Array.prototype, Symbol.iterator], [Event.prototype, 'stopImmediatePropagation'],
          [Event.prototype, 'preventDefault'], [globalThis, 'String'], [globalThis, 'addEventListener']]) {
          const real = on[name];
          on[name] = function (...args) { if (!busy) noticed[noticed.length] = 'called ' + name.toString(); return new.target ? new real(...args) : real.apply(this, args); };
        } ""`);
      await page.storageAnswers();
      page.change({ ...NZ, languages: ['en-NZ'] });
      expect(page.see('JSON.stringify(noticed)')).toBe('[]');
    }
  });

  it('leaves nothing behind for the next page in the same window', async () => {
    const { world } = await openPage(placeFiles(NZ), NZ);
    expect('nomadaPlace' in world).toBe(false);
  });
});
