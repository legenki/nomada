import { describe, it, expect } from 'vitest';
import { localesFor, withRelayOnly, normalizeYear, install } from '../src/content/spoof-main';
import type { SpoofConfig } from '../src/types';

const config: SpoofConfig = {
  timezone: 'America/Argentina/Buenos_Aires',
  locale: 'es-AR',
  languages: ['es-AR', 'es'],
  lat: -34.61,
  lon: -58.38,
};

describe('withRelayOnly', () => {
  it('leaves WebRTC alone while Nomada is off', () => {
    const rtc = { iceServers: [] };
    expect(withRelayOnly(rtc, null)).toBe(rtc);
    expect(withRelayOnly(undefined, null)).toBeUndefined();
  });

  it('keeps the page settings but allows relays only', () => {
    const iceServers = [{ urls: 'stun:stun.example.com' }];
    expect(withRelayOnly({ iceServers, iceTransportPolicy: 'all' }, config)).toEqual({ iceServers, iceTransportPolicy: 'relay' });
    expect(withRelayOnly(undefined, config)).toEqual({ iceTransportPolicy: 'relay' });
  });

  it('lets the engine reject nonsense', () => {
    expect(withRelayOnly(5, config)).toBe(5);
  });
});

describe('localesFor', () => {
  const withLocale = localesFor(Intl.NumberFormat);

  it('returns untouched locales when config is null', () => {
    expect(withLocale(undefined, null)).toBeUndefined();
    expect(withLocale([], null)).toEqual([]);
  });

  it('replaces undefined with config.locale', () => {
    expect(withLocale(undefined, config)).toBe('es-AR');
  });

  it('replaces an empty list too, so Intl does not leak system locale', () => {
    expect(withLocale([], config)).toBe('es-AR');
  });

  it('preserves explicitly specified non-empty locales', () => {
    expect(withLocale('fr-FR', config)).toBe('fr-FR');
    expect(withLocale(['de-DE'], config)).toEqual(['de-DE']);
  });
});

describe('normalizeYear', () => {
  it('truncates floats and maps 0-99 to 1900-1999 according to ECMA-262', () => {
    expect(normalizeYear(99)).toBe(1999);
    expect(normalizeYear(99.9)).toBe(1999);
    expect(normalizeYear(0)).toBe(1900);
    expect(normalizeYear(0.5)).toBe(1900);
    expect(normalizeYear(2026)).toBe(2026);
    expect(normalizeYear(-10)).toBe(-10);
  });
});

describe('install', () => {
  it('leaves dispatchEvent alone and patches a window once', () => {
    class FakeEventTarget {
      dispatchEvent() { return true; }
    }
    const { dispatchEvent } = FakeEventTarget.prototype;
    function FakeDate() {}
    FakeDate.prototype = {};
    function FakeDTF() {}
    FakeDTF.prototype = {};

    const fakeWin = {
      Date: FakeDate,
      Intl: { DateTimeFormat: FakeDTF },
      Function: { prototype: {} },
      EventTarget: FakeEventTarget,
      Navigator: { prototype: {} },
    } as unknown as Window & typeof globalThis;

    const keys = Reflect.ownKeys(fakeWin);
    install(fakeWin);
    expect(Reflect.ownKeys(fakeWin)).toEqual(keys); // nothing a page could recognise Nomada by

    // One that answers differently to our event names would show pages that Nomada is there.
    expect(FakeEventTarget.prototype.dispatchEvent).toBe(dispatchEvent);

    // Second call on already installed window is a no-op
    const { Date: patchedDate } = fakeWin;
    install(fakeWin);
    expect(fakeWin.Date).toBe(patchedDate);
  });
});
