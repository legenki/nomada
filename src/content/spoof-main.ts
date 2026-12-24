// Runs in the page's own JS world at document_start (registered only while
// Nomada is ON). Makes the page see the proxy's timezone, locale and location.
// The config arrives from spoof-bridge.ts (isolated world) through DOM events,
// before the page's first script. With no config every hook passes through.
// Hooks run when the page may have replaced any built-in: see natives.ts before editing.
import type { SpoofConfig } from '../types';
import {
  abs, apply, bare, construct, create, define, descriptorOf, freeze, isFinite, isObject, min, RealProxy, toObject, toPrimitive, trunc, uncurry,
} from './natives';
import { createTz } from './tz';

let cfg: SpoofConfig | null = null;
let frozenLanguages: readonly string[] | null = null;
/** Location answers held back until the proxy's coordinates are known. */
let waiting: (() => void)[] = [];
const later = globalThis.setTimeout;

// Sources shown by Function.prototype.toString for our replacements.
const disguised = new WeakMap<object, string>();
const disguise = uncurry(disguised.set);
const disguiseOf = uncurry(disguised.get);
const installed = new WeakSet<object>();
const isInstalled = uncurry(installed.has);
const markInstalled = uncurry(installed.add);

type AnyFn = (...args: never[]) => unknown;

function each<T>(list: readonly T[], f: (item: T) => void): void {
  for (let i = 0; i < list.length; i++) f(list[i]);
}

/** A non-constructible, prototype-less function with a native-looking name — like real built-ins. */
function nativeLike<F extends AnyFn>(name: string, length: number, impl: F): F {
  const fn = { [name](this: unknown, ...args: unknown[]) { return apply(impl, this, args); } }[name];
  define(fn, 'length', { value: length, configurable: true });
  disguise(disguised, fn, `function ${name}() { [native code] }`);
  return fn as unknown as F;
}

function replaceMethod(obj: object, key: string, make: (orig: AnyFn) => AnyFn): void {
  const d = descriptorOf(obj, key);
  if (!d || typeof d.value !== 'function') return;
  const orig = d.value as AnyFn;
  define(obj, key, { ...d, value: nativeLike(key, orig.length, make(orig)) });
}

function replaceGetter(obj: object, key: string, make: (orig: () => unknown) => () => unknown): void {
  const d = descriptorOf(obj, key);
  if (!d?.get) return;
  const getter = nativeLike(`get ${key}`, 0, make(d.get));
  disguise(disguised, getter, `function get ${key}() { [native code] }`);
  define(obj, key, { ...d, get: getter });
}

/** Replace a global constructor with a Proxy that rewrites its arguments (into a literal, which no setter can catch). */
function proxyConstructor<C extends AnyFn & { prototype: object }>(
  holder: object, key: string, rewrite: (...args: unknown[]) => unknown[],
  onApply?: () => unknown,
): void {
  const target = (holder as Record<string, unknown>)[key] as C | undefined;
  if (typeof target !== 'function') return;
  // A trap missing here would be looked for on Object.prototype, and given the real constructor.
  const proxy: C = new RealProxy(target, bare<ProxyHandler<C>>({
    construct: (t, args, newTarget): object =>
      construct(t, cfg ? apply(rewrite, undefined, args) : args, newTarget === proxy ? t : newTarget),
    apply: (t, thisArg, args) =>
      cfg && onApply ? onApply() : apply(t, thisArg, cfg ? apply(rewrite, undefined, args) : args),
  }));
  disguise(disguised, proxy, `function ${key}() { [native code] }`);
  define(target.prototype, 'constructor', { value: proxy, writable: true, configurable: true, enumerable: false });
  define(holder, key, { value: proxy, writable: true, configurable: true, enumerable: false });
}

export const withTimeZone = (options: unknown, c: SpoofConfig | null = cfg): unknown => {
  if (!c || options === null) return options; // null: let the engine throw as usual
  if (options === undefined) return bare({ timeZone: c.timezone });
  // The engine takes any other value too, so it's never passed on without a zone. The zone
  // is read once, here: a getter could give the engine another answer.
  const o = toObject(options) as { timeZone?: unknown };
  const { timeZone } = o;
  return { __proto__: o, timeZone: timeZone === undefined ? c.timezone : timeZone };
};

interface Service { supportedLocalesOf(locales: string[]): string[] }

/**
 * The locales to ask an Intl service for. It falls back to the browser's own language when
 * it's given none or knows none of them; here that is the proxy's (English if it lacks that).
 * With no service, any language will do.
 */
export function localesFor(service?: Service) {
  const { getCanonicalLocales } = Intl;
  const supported = service && uncurry(service.supportedLocalesOf);
  const known: Record<string, boolean> = bare({});
  const knows = (tag: string): boolean => {
    try {
      return !supported || (known[tag] ??= supported(service, [tag]).length > 0);
    } catch {
      return true; // not a language tag at all: let the engine throw as usual
    }
  };
  return (locales?: unknown, c: SpoofConfig | null = cfg): unknown => {
    if (!c) return locales;
    if (typeof locales === 'string' && knows(locales)) return locales;
    if (locales !== undefined && typeof locales !== 'string') {
      const list = getCanonicalLocales(locales as string[]); // read once, and throws what the service would
      for (let i = 0; i < list.length; i++) if (knows(list[i])) return list;
    }
    return knows(c.locale) ? c.locale : 'en-US';
  };
}

/** WebRTC settings that keep to relay servers, so a page can't learn the real IP from a STUN server. */
export const withRelayOnly = (config: unknown, c: SpoofConfig | null = cfg): unknown => {
  if (!c || (config !== undefined && config !== null && !isObject(config))) return config;
  return bare({ ...(config as object | null | undefined), iceTransportPolicy: 'relay' });
};

/** ECMAScript ToIntegerOrInfinity mapping for 2-digit years. */
export function normalizeYear(val: number): number {
  const y = trunc(val);
  return y >= 0 && y <= 99 ? y + 1900 : y;
}

const sameList = (a: readonly string[] = [], b: readonly string[] = []): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/**
 * Runs when the page may already have replaced any built-in, so it calls none, not
 * even an array's iterator: the page would see the call, or throw to keep the config out.
 */
export function applyConfig(newCfg: SpoofConfig | null): void {
  // Like the real one, navigator.languages stays the same object while nothing changes.
  if (!sameList(newCfg?.languages, cfg?.languages)) frozenLanguages = null;
  cfg = newCfg;
  const answers = waiting;
  waiting = [];
  // Later, on their own: these call the page back, and it may throw.
  for (let i = 0; i < answers.length; i++) later(answers[i]);
}

export function install(win: Window & typeof globalThis): void {
  // Per copy of this script: an iframe may also be patched by its own copy, which is
  // harmless, while a mark on the window would show pages that Nomada is there.
  if (isInstalled(installed, win)) return;
  markInstalled(installed, win);

  // Capture originals before anything in this window is patched.
  const RealDate = win.Date;
  const RealDTF = win.Intl.DateTimeFormat;
  const tz = createTz(RealDate, RealDTF);
  const DP = RealDate.prototype;
  const getTime = uncurry(DP.getTime);
  const setTime = uncurry(DP.setTime);
  const realTzOffset = uncurry(DP.getTimezoneOffset);
  const realParse = RealDate.parse;
  const dateLocales = localesFor(RealDTF);
  const nowString = (t: number, c: SpoofConfig) =>
    `${tz.dateString(t, c.timezone)} ${tz.timeString(t, c.timezone, dateLocales() as string)}`;

  // ── Function.prototype.toString: keep replacements looking native ──────
  replaceMethod(win.Function.prototype, 'toString', orig => function (this: unknown) {
    return (isObject(this) ? disguiseOf(disguised, this) : undefined) ?? apply(orig, this, []);
  });

  // ── Date: local-time getters ───────────────────────────────────────────
  const FIELDS = ['getFullYear', 'getMonth', 'getDate', 'getHours', 'getMinutes', 'getSeconds', '', 'getDay'];
  for (let i = 0; i < FIELDS.length; i++) {
    replaceMethod(DP, FIELDS[i], orig => function (this: Date) {
      const t = getTime(this); // throws on non-dates, like the original
      if (!cfg) return apply(orig, this, []);
      return isFinite(t) ? tz.fields(t, cfg.timezone)[i] : NaN;
    });
  }
  replaceMethod(DP, 'getYear', orig => function (this: Date) {
    const t = getTime(this);
    if (!cfg) return apply(orig, this, []);
    return isFinite(t) ? tz.fields(t, cfg.timezone)[0] - 1900 : NaN;
  });
  replaceMethod(DP, 'getTimezoneOffset', orig => function (this: Date) {
    const t = getTime(this);
    if (!cfg) return apply(orig, this, []);
    return isFinite(t) ? -tz.offsetMinutes(t, cfg.timezone) : NaN;
  });

  // ── Date: local-time setters ───────────────────────────────────────────
  // Name, the first field it sets, how many it can set.
  const SETTERS = [['setFullYear', 0, 3], ['setMonth', 1, 2], ['setDate', 2, 1], ['setHours', 3, 4], ['setMinutes', 4, 3], ['setSeconds', 5, 2]] as const;
  each(SETTERS, setter => {
    const name = setter[0], start = setter[1], max = setter[2];
    replaceMethod(DP, name, orig => function (this: Date, ...args: unknown[]) {
      let t = getTime(this);
      if (!cfg) return apply(orig, this, args);
      if (!isFinite(t)) {
        if (name !== 'setFullYear') return NaN;
        t = tz.wallToUtc(0, cfg.timezone); // spec: an invalid date's year is set from local +0
      }
      const f = tz.fields(t, cfg.timezone);
      const n = args.length ? min(args.length, max) : 1;
      let valid = true;
      for (let i = 0; i < n; i++) {
        f[start + i] = +(args[i] as number);
        valid &&= isFinite(f[start + i]);
      }
      if (!valid) return setTime(this, NaN);
      const wall = tz.utcFromFields(f[0], f[1], f[2], f[3], f[4], f[5], f[6]);
      return setTime(this, tz.wallToUtc(wall, cfg.timezone));
    });
  });

  // ── Date: string forms ─────────────────────────────────────────────────
  replaceMethod(DP, 'toString', orig => function (this: Date) {
    const t = getTime(this);
    if (!cfg) return apply(orig, this, []);
    return isFinite(t) ? nowString(t, cfg) : 'Invalid Date';
  });
  replaceMethod(DP, 'toDateString', orig => function (this: Date) {
    const t = getTime(this);
    if (!cfg) return apply(orig, this, []);
    return isFinite(t) ? tz.dateString(t, cfg.timezone) : 'Invalid Date';
  });
  replaceMethod(DP, 'toTimeString', orig => function (this: Date) {
    const t = getTime(this);
    if (!cfg) return apply(orig, this, []);
    return isFinite(t) ? tz.timeString(t, cfg.timezone, dateLocales() as string) : 'Invalid Date';
  });
  each(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'], name => {
    replaceMethod(DP, name, orig => function (this: Date, locales?: unknown, options?: unknown) {
      return apply(orig, this, [dateLocales(locales), withTimeZone(options)]);
    });
  });

  // ── Date: constructor and parse (local-time inputs) ────────────────────
  const exec = uncurry(RegExp.prototype.exec);
  const UTC_BY_STANDARD = /^(?:\d{4}|[+-]\d{6})(?:-\d{2}){0,2}$/; // ISO dates without a time
  const LOOSE_ISO_DATE = /^\s*(?:\d{1,4}|[+-]\d{6})(?:-\d{2}){0,2}$/;
  // A zone's name after a number, or an offset after the time (the end of 01-15-2026 is none).
  const NAMES_ZONE = /(?:\d|[AP]M)\s*Z\b|\d.*\b(?:GMT|UTC?|[ECMP][SD]T)\b|:\d{2}(?:[:.,]\d+)*\s*(?:[AP]M\s*)?[+-]\s*\d/i;
  // WebKit reads these in the real zone even when they name another (it takes no UTC there), unless padded.
  const UNPADDED = /^\s*(?!\d{4}-\d\d-\d\d)(\d{1,4})-(\d\d?)-(\d\d?)(?!\d)\s*(.*)$/;
  const DAY = 86400000;

  /** Engines skip what is in parentheses, closed or not. */
  function withoutComments(str: string): string {
    let text = '', depth = 0;
    for (let i = 0; i < str.length; i++) {
      if (str[i] === '(') depth++;
      else if (str[i] === ')' && depth) depth--;
      else if (!depth) text += str[i];
    }
    return text;
  }

  let dropsZone: boolean | undefined;
  const zeros = (s: string, width: number): string => (s.length < width ? zeros(`0${s}`, width) : s);

  function parseLocal(given: string): number {
    const parts = cfg && (dropsZone ??= !isFinite(realParse('2026-1-15 00:00 UTC'))) && exec(UNPADDED, given);
    const str = parts ? `${zeros(parts[1], 4)}-${zeros(parts[2], 2)}-${zeros(parts[3], 2)} ${parts[4] || '00:00'}` : given;
    const t = realParse(str);
    if (!isFinite(t) || !cfg || exec(UTC_BY_STANDARD, str)) return t;
    const text = withoutComments(str);
    if (exec(NAMES_ZONE, text)) return t;
    // The engine read it as wall time in the *real* zone; reinterpret in the spoofed one.
    // Read as UTC it gives that wall time, even in the hour that real clocks skip in spring.
    let wall = realParse(`${text}Z`);
    if (!isFinite(wall)) wall = realParse(`${text} UTC`);
    // WebKit refuses both of those after a bare year or a spaced ISO date, and reads these as UTC.
    if (!isFinite(wall) && exec(LOOSE_ISO_DATE, str)) return t;
    if (!isFinite(wall)) wall = t - realTzOffset(new RealDate(t)) * 60000;
    // Unless the engine found a zone in it after all: then the difference isn't the real offset.
    const isReal = (at: number) => abs((t - wall) / 60000 - realTzOffset(new RealDate(at))) < 1;
    return isReal(t - DAY) || isReal(t + DAY) ? tz.wallToUtc(wall, cfg.timezone) : t;
  }

  define(RealDate, 'parse', {
    value: nativeLike('parse', 1, (s: unknown) => parseLocal(`${s as string}`)),
    writable: true, configurable: true, enumerable: false,
  });

  proxyConstructor(win, 'Date', (...args) => {
    if (args.length === 0) return args;
    if (args.length === 1) {
      let v = args[0];
      if (isObject(v)) {
        try {
          return [getTime(v)];
        } catch {
          v = toPrimitive(v); // or the engine would read the text it turns into
        }
      }
      return [typeof v === 'string' ? parseLocal(v) : v];
    }
    const f = [NaN, 0, 1, 0, 0, 0, 0];
    let valid = true;
    for (let i = 0; i < min(args.length, 7); i++) {
      f[i] = +(args[i] as number);
      valid &&= isFinite(f[i]);
    }
    if (!valid) return [NaN];
    return [tz.wallToUtc(tz.utcFromFields(normalizeYear(f[0]), f[1], f[2], f[3], f[4], f[5], f[6]), cfg!.timezone)];
  }, () => nowString(getTime(new RealDate()), cfg!)); // Date() without new: the current time as a string

  // ── Temporal ───────────────────────────────────────────────────────────
  const Temporal = (win as unknown as { Temporal?: Record<string, { prototype: object } | undefined> }).Temporal;
  if (Temporal?.Now) {
    replaceMethod(Temporal.Now, 'timeZoneId', orig => function (this: unknown) {
      return cfg ? cfg.timezone : apply(orig, this, []);
    });
    each(['zonedDateTimeISO', 'plainDateTimeISO', 'plainDateISO', 'plainTimeISO'], name => {
      replaceMethod(Temporal.Now!, name, orig => function (this: unknown, zone?: unknown) {
        return apply(orig, this, [cfg && zone === undefined ? cfg.timezone : zone]);
      });
    });
    each(['Instant', 'ZonedDateTime', 'PlainDateTime', 'PlainDate', 'PlainTime', 'PlainYearMonth', 'PlainMonthDay', 'Duration'], name => {
      const proto = Temporal[name]?.prototype;
      if (!proto) return;
      replaceMethod(proto, 'toLocaleString', orig => function (this: unknown, locales?: unknown, options?: unknown) {
        // Only an instant is shown in the browser's zone; the others have their own or none.
        return apply(orig, this, [dateLocales(locales), name === 'Instant' ? withTimeZone(options) : options]);
      });
    });
  }

  // ── document.lastModified: local time as a string ──────────────────────
  if (win.Document) {
    replaceGetter(win.Document.prototype, 'lastModified', orig => function (this: Document) {
      const real = apply(orig, this, []) as string;
      const t = cfg ? realParse(real) : NaN;
      return cfg && isFinite(t) ? tz.documentString(t, cfg.timezone) : real;
    });
  }

  // ── Intl: default locale and timezone ──────────────────────────────────
  const intl = win.Intl as unknown as Record<string, Service>;
  proxyConstructor(intl, 'DateTimeFormat', (locales, options) => [dateLocales(locales), withTimeZone(options)]);
  const numberLocales = localesFor(intl.NumberFormat);
  const textLocales = localesFor(intl.Collator);
  const anyLocales = localesFor();
  each(['NumberFormat', 'Collator', 'PluralRules', 'RelativeTimeFormat', 'ListFormat', 'DisplayNames', 'Segmenter', 'DurationFormat'], name => {
    if (!intl[name]) return;
    const fix = localesFor(intl[name]);
    proxyConstructor(intl, name, (locales, options) => [fix(locales), options]);
  });
  each([win.Number, win.BigInt], Class => {
    if (!Class) return;
    replaceMethod(Class.prototype, 'toLocaleString', orig => function (this: unknown, locales?: unknown, options?: unknown) {
      return apply(orig, this, [numberLocales(locales), options]);
    });
  });
  if (win.String) {
    replaceMethod(win.String.prototype, 'localeCompare', orig => function (this: unknown, that?: unknown, locales?: unknown, options?: unknown) {
      return apply(orig, this, [that, textLocales(locales), options]);
    });
    each(['toLocaleUpperCase', 'toLocaleLowerCase'], name => {
      replaceMethod(win.String.prototype, name, orig => function (this: unknown, locales?: unknown) {
        return apply(orig, this, [anyLocales(locales)]);
      });
    });
  }

  // ── navigator.language(s) ──────────────────────────────────────────────
  const NP = win.Navigator.prototype;
  replaceGetter(NP, 'language', orig => function (this: Navigator) {
    return cfg ? cfg.languages[0] : apply(orig, this, []);
  });
  replaceGetter(NP, 'languages', orig => function (this: Navigator) {
    return cfg ? frozenLanguages ??= freeze(cfg.languages) : apply(orig, this, []);
  });

  // ── Geolocation: same permission flow, the proxy's coordinates ─────────
  const GeoPosition = (win as unknown as Record<string, { prototype: object } | undefined>).GeolocationPosition;
  const GeoCoords = (win as unknown as Record<string, { prototype: object } | undefined>).GeolocationCoordinates;
  const { now } = RealDate;
  const ObjectPrototype = win.Object?.prototype;
  function fakePosition(c: SpoofConfig): GeolocationPosition {
    const coordsData = {
      latitude: c.lat!, longitude: c.lon!, accuracy: 20,
      altitude: null, altitudeAccuracy: null, heading: null, speed: null,
    };
    const timestamp = now();
    const show = (o: object, key: string, value: unknown) => define(o, key, { value, enumerable: true });
    const coords = create(GeoCoords?.prototype ?? ObjectPrototype) as GeolocationCoordinates;
    each(['latitude', 'longitude', 'accuracy', 'altitude', 'altitudeAccuracy', 'heading', 'speed'] as const, k => show(coords, k, coordsData[k]));
    define(coords, 'toJSON', { value: () => ({ ...coordsData }) });
    const pos = create(GeoPosition?.prototype ?? ObjectPrototype) as GeolocationPosition;
    show(pos, 'coords', coords);
    show(pos, 'timestamp', timestamp);
    define(pos, 'toJSON', { value: () => ({ coords: { ...coordsData }, timestamp }) });
    return pos;
  }
  const GP = win.Geolocation?.prototype;
  if (GP) {
    each(['getCurrentPosition', 'watchPosition'], name => {
      replaceMethod(GP, name, orig => function (this: Geolocation, success?: unknown, error?: unknown, options?: unknown) {
        if (!cfg || typeof success !== 'function') return apply(orig, this, [success, error, options]);
        const c = cfg;
        const answer = (asIs: () => void): void => {
          const known = c.lat === undefined ? cfg : c;
          if (!known) asIs(); // switched off meanwhile
          else if (known.lat === undefined) define(waiting, waiting.length, { value: () => answer(asIs), writable: true, enumerable: true, configurable: true });
          else (success as PositionCallback)(fakePosition(known));
        };
        // Keep the real permission prompt; only a denial is passed through as-is.
        return apply(orig, this, [
          (pos: GeolocationPosition) => answer(() => (success as PositionCallback)(pos)),
          (err: GeolocationPositionError) => {
            const fail = () => (error as PositionErrorCallback | undefined)?.(err);
            if (err.code === 1) fail();
            else answer(fail);
          },
          options,
        ]);
      });
    });
  }

  // ── WebRTC: Safari has no browser setting for this (see applyWebRtcPolicy) ──
  if (__TARGET__ === 'safari') {
    proxyConstructor(win, 'RTCPeerConnection', config => [withRelayOnly(config)]);
    const PC = (win as unknown as Record<string, { prototype: object } | undefined>).RTCPeerConnection;
    if (PC) {
      replaceMethod(PC.prototype, 'setConfiguration', orig => function (this: unknown, config?: unknown) {
        return apply(orig, this, [withRelayOnly(config)]);
      });
    }
  }

  // ── Same-origin iframes: patch them as soon as the page touches them ───
  const viewOf = win.Document && descriptorOf(win.Document.prototype, 'defaultView')?.get;
  each([win.HTMLIFrameElement, win.HTMLFrameElement], Frame => {
    if (!Frame) return;
    replaceGetter(Frame.prototype, 'contentWindow', orig => function (this: HTMLIFrameElement) {
      const w = apply(orig, this, []) as (Window & typeof globalThis) | null;
      try { if (w) install(w); } catch { /* cross-origin */ }
      return w;
    });
    replaceGetter(Frame.prototype, 'contentDocument', orig => function (this: HTMLIFrameElement) {
      const d = apply(orig, this, []) as Document | null;
      try {
        const w = d && viewOf && apply(viewOf, d, []) as (Window & typeof globalThis) | null;
        if (w) install(w);
      } catch { /* cross-origin */ }
      return d;
    });
  });
}

if (typeof window !== 'undefined') {
  try {
    install(window);
  } catch {
    // Never break the page.
  }

  // Taken before the page can put its own here and have a say in what the config is.
  const { parse } = JSON;
  const getDetail = descriptorOf(CustomEvent.prototype, 'detail')!.get!;
  const detailOf = (e: Event) => apply(getDetail, e, []) as string;

  // Any page can send events, and listen to those whose name it knows. So the only one with
  // a fixed name comes before the page's scripts and brings a random name for all the others.
  window.addEventListener('nomada:key', keyEvent => {
    keyEvent.preventDefault(); // tells the bridge that it was heard
    window.addEventListener(detailOf(keyEvent), e => {
      const config = detailOf(e);
      applyConfig(config ? parse(config) as SpoofConfig : null);
    }, true);
  }, { capture: true, once: true });
  if (__TARGET__ === 'safari') window.dispatchEvent(new Event('nomada:ready')); // see spoof-bridge.ts
}
