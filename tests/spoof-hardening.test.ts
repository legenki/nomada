// What a page can do to the functions spoof-main.js replaces: call them in unusual ways, or
// replace the built-ins under them. Runs the shipped script in a window of its own.
import { execFileSync } from 'child_process';
import { resolve } from 'path';
import { createContext, runInContext } from 'vm';
import { build } from 'vite';
import { beforeAll, describe, expect, it } from 'vitest';

process.env.TZ = 'Europe/Rome'; // where the computer is
const NZ = { timezone: 'Pacific/Auckland', locale: 'en-NZ', languages: ['en-NZ', 'en'], lat: -36.8, lon: 174.7 };
let code: string;

beforeAll(async () => {
  const result = await build({
    configFile: resolve(__dirname, '../vite.config.content.ts'),
    mode: 'spoof-main',
    logLevel: 'silent',
    define: { __TARGET__: JSON.stringify('safari') }, // it has the WebRTC part too
    build: { write: false },
  });
  code = (result as { output: { code: string }[] }[])[0].output[0].code;
});

const WINDOW = `
  globalThis.window = globalThis;
  globalThis.Navigator = class Navigator { get language() { return 'it-IT'; } get languages() { return ['it-IT']; } };
  globalThis.navigator = new Navigator();
  globalThis.Geolocation = class Geolocation { getCurrentPosition(ok) { ok({ coords: { latitude: 41.9 } }); } };
  globalThis.RTCPeerConnection = class RTCPeerConnection { constructor(c) { this.c = c; } setConfiguration(c) { this.c = c; } };
  globalThis.Document = class Document { get lastModified() { return '01/15/2026 00:00:00'; } }; // local time
  Object.defineProperty(Document.prototype, 'defaultView', { get() { return this.view; }, configurable: true });
  globalThis.document = new Document();
  globalThis.HTMLIFrameElement = class HTMLIFrameElement { get contentWindow() { return this.w; } get contentDocument() { return this.w.document; } };
  globalThis.CustomEvent = class CustomEvent { constructor(detail) { this.d = detail; } get detail() { return this.d; } preventDefault() {} };
  globalThis.Event = CustomEvent;
  globalThis.addEventListener = (type, fn) => { listeners[type] = fn; };
  globalThis.dispatchEvent = () => true;
  globalThis.setTimeout = fn => fn();
`;

/** Runs code in a page that sees the proxy's place, on a computer in another one. */
function page() {
  const listeners: Record<string, (e: unknown) => void> = {};
  const context = createContext({ listeners, console });
  runInContext(WINDOW, context);
  // Two iframes that the page can reach and the browser has run nothing in.
  context.frames = [0, 1].map(() => {
    const frame = createContext({});
    runInContext(`${WINDOW} document.view = globalThis;`, frame);
    return runInContext('globalThis', frame) as unknown;
  });
  runInContext(code, context);
  const send = (type: string, detail: string) => { context.detail = detail; listeners[type](runInContext('new CustomEvent(detail)', context)); };
  send('nomada:key', 'key');
  const run = (js: string) => runInContext(js, context) as unknown;
  return { run, configure: (config: object | null) => send('key', config ? JSON.stringify(config) : '') };
}
function see(js: string): unknown {
  const p = page();
  p.configure(NZ);
  return p.run(js);
}

const AT = Date.UTC(2026, 0, 14, 11); // midnight in Auckland
const ZONE = 'resolvedOptions().timeZone';
const LOCALE = 'resolvedOptions().locale';

describe('a page can\'t get the real time zone by', () => {
  it.each([
    ['giving Date a String object', `+new Date(new String('2026-01-15T00:00:00'))`, AT],
    ['giving Date something that turns into a text', `+new Date({ [Symbol.toPrimitive]: () => '2026-01-15T00:00:00' })`, AT],
    ['giving Date something whose text changes', `{ let i = 0; +new Date({ toString: () => i++ ? '2020-01-01T00:00:00' : '2026-01-15T00:00:00' }) }`, AT],
    ['giving Date.parse something whose text changes', `{ let i = 0; Date.parse({ toString: () => i++ ? '2020-01-01T00:00:00Z' : '2026-01-15T00:00:00' }) }`, AT],
    ['a year that looks like an offset', `+new Date('01-15-2026')`, AT],
    ['a zone in a comment', `Date.parse('Jan 15 2026 00:00 (Z')`, AT],
    ['a zone before the date', `Date.parse('GMT Jan 15 2026 00:00')`, AT],
    // Clocks in Rome skip this hour, in Auckland they don't.
    ['a time its clocks skip', `[new Date('2026-03-29T02:30:00').getHours(), new Date('2026-03-08T02:30:00').getHours(), new Date('2026-10-04T02:30:00').getHours()].join()`, '2,2,2'],
    ['a number for options', `new Intl.DateTimeFormat('en', 5).${ZONE}`, NZ.timezone],
    ['a function for options', `new Intl.DateTimeFormat('en', () => {}).${ZONE}`, NZ.timezone],
    ['a time zone that changes', `{ let i = 0; new Intl.DateTimeFormat('en', { get timeZone() { return i++ ? undefined : 'Asia/Tokyo'; } }).${ZONE} }`, 'Asia/Tokyo'],
    ['a function for options of toLocaleString', `new Date(${AT}).toLocaleTimeString('en-GB', () => {})`, '00:00:00'],
    ['document.lastModified', `document.lastModified`, '01/15/2026 12:00:00'],
  ])('%s', (_, js, expected) => expect(see(js)).toBe(expected));

  it.skipIf(!('Temporal' in globalThis))('asking Temporal', () => {
    expect(see('Temporal.Now.timeZoneId()')).toBe(NZ.timezone);
    expect(see('Temporal.Now.zonedDateTimeISO().timeZoneId')).toBe(NZ.timezone);
    expect(see('Temporal.Now.zonedDateTimeISO("Asia/Tokyo").timeZoneId')).toBe('Asia/Tokyo');
    for (const part of ['plainDateISO', 'plainDateTimeISO', 'plainTimeISO']) {
      expect(see(`String(Temporal.Now.${part}()).slice(0, 10) === String(Temporal.Now.${part}('${NZ.timezone}')).slice(0, 10)`)).toBe(true);
    }
    expect(see(`Temporal.Instant.fromEpochMilliseconds(${AT}).toLocaleString('en', { timeZoneName: 'long' })`)).toContain('New Zealand');
    expect(see(`Temporal.Now.zonedDateTimeISO('UTC').toLocaleString('en', { timeZoneName: 'short' })`)).toContain('UTC');
  });
});

it('reads a date the same wherever the computer is', () => {
  const texts = ['2026-01-15', ' 2026-01-15', '2026-1-15', '01-15-2026', 'Jan 15 2026 2:30 AM Z', 'Jan 15 2026 02:30 PM', '2026-03-29T02:30:00', '2026-03-08T02:30:00', 'Jan 15 2026 00:00 (Z', '15 Jan 2026 -8'];
  // A process each: Node reads TZ once in a worker.
  const answers = ['UTC', 'Europe/Rome', 'America/Los_Angeles', 'Pacific/Kiritimati'].map(TZ => execFileSync(process.execPath, ['-'], {
    env: { ...process.env, TZ },
    encoding: 'utf8',
    input: `const listeners = {}; const zone = Intl.DateTimeFormat().resolvedOptions().timeZone; ${WINDOW} ${code}
      listeners['nomada:key'](new CustomEvent('key')); listeners.key(new CustomEvent(${JSON.stringify(JSON.stringify(NZ))}));
      console.log(zone + '\\n' + ${JSON.stringify(texts)}.map(t => t + ' ' + Date.parse(t)).join('\\n'));`,
  }).split('\n'));
  expect(answers.map(a => a[0])).toEqual(['UTC', 'Europe/Rome', 'America/Los_Angeles', 'Pacific/Kiritimati']);
  for (const answer of answers) expect(answer.slice(1)).toEqual(answers[0].slice(1));
});

it('still reads the zone of a date that names one', () => {
  for (const text of ['2026-01-14T11:00:00Z', '2026-01-14T12:00:00+01:00', 'Wed, 14 Jan 2026 11:00:00 GMT', 'Jan 14 2026 12:00:00 GMT+0100 (Central European Standard Time)',
    'Jan 14 2026 06:00 EST', 'Wed Jan 14 11:00:00 GMT 2026', 'Jan 14 2026 11:00 UTC', 'January 14, 2026 3:00 AM PST']) {
    expect([text, see(`Date.parse('${text}')`)]).toEqual([text, Date.parse(text)]);
    expect([text, see(`+new Date('${text}')`)]).toEqual([text, AT]);
  }
  expect(see(`+new Date('2026-01-15')`)).toBe(Date.UTC(2026, 0, 15)); // UTC by the standard
  expect(see(`+new Date(new Date(5))`)).toBe(5);
  expect(see(`+new Date({ valueOf: () => 5 })`)).toBe(5);
  expect(see(`+new Date('nonsense')`)).toBeNaN();
  expect(see(`+new Date(2026, 0)`)).toBe(Date.UTC(2025, 11, 31, 11));
  expect(see(`+new Date(2026, undefined)`)).toBeNaN();
  expect(() => see(`new Date(Symbol())`)).toThrow(/Symbol/);
  expect(() => see(`new Date(2026, 1n)`)).toThrow(/BigInt/);
  expect(() => see(`new Date({ [Symbol.toPrimitive]: () => ({}) })`)).toThrow(/primitive/);
  expect(() => see(`new Intl.DateTimeFormat('en', null)`)).toThrow();
  expect(see(`new Intl.DateTimeFormat('en', Object.create({ timeStyle: 'short' })).resolvedOptions().timeStyle`)).toBe('short');
});

describe('a page can\'t get the real language by', () => {
  const services = ['DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules', 'RelativeTimeFormat', 'ListFormat', 'Segmenter', 'DurationFormat'].filter(k => k in Intl);
  // A language the engine doesn't know makes it use its own; here that's what Node runs in.
  it.each(services)('asking %s for one that doesn\'t exist', name => {
    const p = page();
    p.configure({ ...NZ, locale: 'pt-BR', languages: ['pt-BR'] });
    const own = p.run(`new Intl.${name}('pt-BR').${LOCALE}`); // some answer with just the language
    for (const locales of ['', `'zz'`, `['zz', 'yy']`, '[]', '{ length: 0 }', '5']) {
      expect([locales, p.run(`new Intl.${name}(${locales}).${LOCALE}`)]).toEqual([locales, own]);
    }
    expect(p.run(`new Intl.${name}(['zz', 'fr']).${LOCALE}`)).toBe('fr');
    expect(p.run(`new Intl.${name}('fr').${LOCALE}`)).toBe('fr');
    const plain = page(); // spoofing off
    for (const wrong of [`'not a tag'`, `['not a tag']`, 'null', '[5]']) {
      const error = (where: typeof p) => where.run(`(() => { try { new Intl.${name}(${wrong}); return 'none'; } catch (e) { return String(e); } })()`);
      expect([wrong, error(p)]).toEqual([wrong, error(plain)]);
      expect(error(plain)).not.toBe('none');
    }
    // Some languages of the world are missing from some services.
    p.configure({ ...NZ, locale: 'zz-ZZ', languages: ['zz-ZZ'] });
    expect(p.run(`new Intl.${name}().${LOCALE}`)).toMatch(/^en/);
  });

  it('formatting with one that doesn\'t exist', () => {
    const p = page();
    p.configure({ ...NZ, locale: 'pt-BR', languages: ['pt-BR'] });
    expect(p.run(`(1234.5).toLocaleString('zz')`)).toBe('1.234,5');
    expect(p.run(`(1234n).toLocaleString({ length: 0 })`)).toBe('1.234');
    expect(p.run(`new Date(${AT}).toLocaleDateString('zz')`)).toBe('15/01/2026');
    p.configure({ ...NZ, locale: 'tr-TR', languages: ['tr-TR'] });
    expect(p.run(`['i'.toLocaleUpperCase(), 'i'.toLocaleUpperCase([]), 'i'.toLocaleUpperCase('en'), 'i'.toLocaleUpperCase('zz')].join()`)).toBe('İ,İ,I,I');
  });
});

// Everything the replaced functions do, as a page would use them.
const USE = `
  const d = new Date(${AT}), out = [];
  for (const name of Object.getOwnPropertyNames(Date.prototype)) {
    if (name === 'constructor' || /^set/.test(name)) continue;
    use(() => d[name]());
  }
  for (const name of ['setFullYear', 'setMonth', 'setDate', 'setHours', 'setMinutes', 'setSeconds']) use(() => new Date(${AT})[name](3, 2, 1));
  use(() => new Date(NaN).setFullYear(2026)); use(() => new Date(NaN).getHours());
  for (const text of ['2026-01-15T00:00:00', 'Jan 15, 2026 12:00', '2026-01-15', '2026-01-15T00:00:00Z', '01-15-2026', 'x', 'Jan 15 2026 (a (b) c) 10:00']) {
    use(() => +new Date(text)); use(() => Date.parse(text));
    const object = Object(text); use(() => +new Date(object));
  }
  use(() => +new Date(2026, 0, 15)); use(() => +new Date(26, 0)); use(() => +new Date(NaN, 0)); use(() => typeof Date()); use(() => +new Date(d));
  use(() => { class Sub extends Date {} return +new Sub(2026, 0, 1); });
  for (const name of ['DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules', 'RelativeTimeFormat', 'ListFormat', 'Segmenter', 'DurationFormat']) {
    if (!Intl[name]) continue;
    for (const locales of [undefined, 'fr', ['zz', 'fr'], []]) for (const options of [undefined, Object.create(null)]) use(() => new Intl[name](locales, options).resolvedOptions().locale);
  }
  use(() => Intl.DateTimeFormat().resolvedOptions().timeZone); use(() => new Intl.DateTimeFormat('en', { __proto__: null, timeZone: 'UTC' }).resolvedOptions().timeZone);
  use(() => (1.5).toLocaleString()); use(() => 15n.toLocaleString('fr')); use(() => 'a'.localeCompare('b')); use(() => 'a'.localeCompare('b', 'fr', { __proto__: null, numeric: true }));
  use(() => 'i'.toLocaleUpperCase()); use(() => 'I'.toLocaleLowerCase(['tr']));
  use(() => navigator.language); use(() => navigator.languages.length); use(() => document.lastModified);
  use(() => { let got; navigator.geolocation.getCurrentPosition(p => { got = p.coords.latitude + ' ' + (p.timestamp > 0); }); return got; });
  use(() => { const c = new RTCPeerConnection({ iceServers: [] }); c.setConfiguration(); return c.c.iceTransportPolicy; });
  use(() => Date.prototype.getHours.toString()); use(() => \`\${Date}\`); use(() => (() => 1).toString());
  const [one, two] = frames.map(w => Object.assign(new HTMLIFrameElement(), { w }));
  use(() => { const w = one.contentWindow; return new w.Intl.DateTimeFormat().resolvedOptions().timeZone + new w.Date(${AT}).getHours() + w.navigator.language; });
  use(() => { const w = two.contentDocument.view; return new w.Intl.DateTimeFormat().resolvedOptions().timeZone + new w.Date(${AT}).getHours() + w.navigator.language; });
  if (typeof Temporal !== 'undefined') { use(() => Temporal.Now.timeZoneId()); use(() => Temporal.Now.zonedDateTimeISO().timeZoneId); use(() => Temporal.Instant.fromEpochMilliseconds(5).toLocaleString()); }
`;

describe('the replaced functions', () => {
  /** Runs USE, wrapping each call into on() and off(); returns what came out. */
  const use = (p: ReturnType<typeof page>, spoil: string) => {
    p.run('navigator.geolocation = new Geolocation(); globalThis.on = () => {}; globalThis.off = () => {};');
    return JSON.parse(p.run(`(() => {
      ${spoil}
      const results = [];
      const use = f => { let r; on(); try { r = f(); } catch (e) { r = 'threw'; } finally { off(); } results[results.length] = r; };
      ${USE.replace('for (const name of Object.getOwnPropertyNames(Date.prototype))', 'const names = Object.getOwnPropertyNames(Date.prototype).filter(n => n !== "toJSON"); for (const name of names)')}
      return JSON.stringify(results.map(r => typeof r === 'bigint' ? String(r) : r));
    })()`) as string) as unknown[];
  };
  // Every function of every built-in, swapped while one of ours runs.
  const SPIES = `
    const called = globalThis.called = new Set(), swaps = [];
    const real = Reflect.apply, make = Reflect.construct, define = Object.defineProperty;
    let ours = false;
    const spy = (owner, key, label) => {
      const d = Object.getOwnPropertyDescriptor(owner, key);
      if (!d?.configurable && !d?.writable) return;
      for (const part of ['value', 'get']) {
        if (typeof d[part] !== 'function') continue;
        const was = d[part];
        const is = function (...a) { if (ours) { ours = false; called.add(label); ours = true; } return new.target ? make(was, a) : real(was, this, a); };
        if (part === 'value' && was.prototype) is.prototype = was.prototype;
        swaps.push([owner, key, d, { ...d, [part]: is }]);
      }
    };
    const SKIP = /^(Date|navigator|document|frames|Navigator|Document|HTMLIFrameElement|Geolocation|RTCPeerConnection|globalThis|window|on|off|called|listeners|console|eval|Temporal)$/;
    for (const name of [...Object.getOwnPropertyNames(globalThis), 'Reflect', 'Math', 'JSON']) {
      if (SKIP.test(name)) continue;
      const o = globalThis[name];
      if (o === null || (typeof o !== 'object' && typeof o !== 'function')) continue;
      for (const [owner, label] of [[o, name], [o.prototype, name + '.prototype']]) if (owner) for (const key of Reflect.ownKeys(owner)) {
        if (key === 'constructor' || key === 'prototype' || (name === 'Intl' && key !== 'getCanonicalLocales')) continue;
        if (/^(String|Number|BigInt)\\.prototype\\.(toLocale|localeCompare)|^Function\\.prototype\\.toString$/.test(label + '.' + String(key))) continue; // ours
        if (/^String\\.prototype\\.(toString|valueOf)$/.test(label + '.' + String(key))) continue; // new Date(new String()) calls them by the standard
        spy(owner, key, label + '.' + String(key));
      }
      if (typeof o === 'function') spy(globalThis, name, name);
    }
    for (const name of ['DateTimeFormat', 'NumberFormat', 'Collator']) for (const key of ['formatToParts', 'format', 'resolvedOptions']) if (key in Intl[name].prototype && name === 'DateTimeFormat' && key === 'formatToParts') spy(Intl[name].prototype, key, name + '.prototype.' + key);
    for (const name of ['DateTimeFormat', 'NumberFormat']) spy(Intl[name], 'supportedLocalesOf', name + '.supportedLocalesOf');
    const it = Object.getPrototypeOf([][Symbol.iterator]()); spy(it, 'next', 'ArrayIterator.next');
    // What a plain {} or [] would pick up from its prototype.
    for (const key of ['get', 'set', 'value', 'writable', 'enumerable', 'configurable', 'timeZone', 'hour12', 'calendar', 'numberingSystem', 'fractionalSecondDigits', 'localeMatcher', 'has', 'getPrototypeOf', 'getOwnPropertyDescriptor', 'defineProperty', 'lat', 'exec', 'length'])
      if (!(key in Object.prototype)) swaps.push([Object.prototype, key, null, { configurable: true, get() { if (ours) { ours = false; called.add('{}.' + key); ours = true; } }, set(v) { if (ours) { ours = false; called.add('{}.' + key + ' ='); ours = true; } define(this, key, { __proto__: null, value: v, writable: true, configurable: true, enumerable: true }); } }]);
    for (const key of [0, 1, 2]) swaps.push([Array.prototype, key, null, { configurable: true, get() { if (ours) { ours = false; called.add('[].' + key); ours = true; } }, set(v) { if (ours) { ours = false; called.add('[].' + key + ' ='); ours = true; } define(this, key, { __proto__: null, value: v, writable: true, configurable: true, enumerable: true }); } }]);
    const swap = to => { for (let i = 0; i < swaps.length; i++) { const s = swaps[to ? i : swaps.length - 1 - i]; const d = to ? s[3] : s[2]; if (d) define(s[0], s[1], d); else delete s[0][s[1]]; } };
    const frozen = swaps.map(([o, k, a, b]) => [o, k, a && Object.assign(Object.create(null), a), Object.assign(Object.create(null), b)]);
    swaps.length = 0; swaps.push(...frozen);
    globalThis.on = () => { swap(true); ours = true; };
    globalThis.off = () => { ours = false; swap(false); };
  `;

  it('call nothing that a page could have replaced', () => {
    const plain = page(), spied = page();
    plain.configure(NZ);
    spied.configure(NZ);
    const expected = use(plain, '');
    const got = use(spied, SPIES);
    expect(expected.filter(r => r === 'threw')).toEqual([]);
    expect(spied.run('[...called].sort().join("\\n")')).toBe('');
    expect(got).toEqual(expected);
    expect(got.filter(r => r === 'Pacific/Auckland0en-NZ')).toHaveLength(2); // both iframes
  });
});
