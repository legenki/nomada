import { describe, it, expect } from 'vitest';
import { spoofChanged, spoofConfigOf, isFresh, withProxyPlace } from '../src/background/state-helpers';
import { migrateData } from '../src/lib/storage-migration';
import type { Place, ProxyPlace, WooPortalData } from '../src/types';

const place: ProxyPlace = {
  ip: '185.218.0.68',
  city: 'Saint Petersburg',
  country: 'Russia',
  countryCode: 'RU',
  lat: 59.93,
  lon: 30.32,
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  checkedAt: Date.now(),
  profileId: 'p1',
};

const baseData: WooPortalData = {
  version: 3,
  enabled: true,
  profiles: [
    {
      id: 'p1',
      name: 'Proxy 1',
      description: '',
      color: '#0969da',
      config: { type: 'http', host: '185.218.0.68', port: 3128, pacUrl: '', bypassList: [], auth: { username: '', password: '' }, routingRules: { enabled: false, mode: 'whitelist', domains: [] } },
      createdAt: '',
      updatedAt: '',
      tags: [],
    },
    {
      id: 'p2',
      name: 'Proxy 2',
      description: '',
      color: '#cf222e',
      config: { type: 'http', host: '185.218.0.69', port: 3128, pacUrl: '', bypassList: [], auth: { username: '', password: '' }, routingRules: { enabled: false, mode: 'whitelist', domains: [] } },
      createdAt: '',
      updatedAt: '',
      tags: [],
    },
  ],
  activeProfileId: 'p1',
  proxyPlace: place,
  settings: { notifyChange: true, notifyError: true },
};

describe('spoofConfigOf', () => {
  it('returns null when enabled is false', () => {
    expect(spoofConfigOf({ ...baseData, enabled: false })).toBeNull();
  });

  it('returns spoof config for active matching profile', () => {
    const cfg = spoofConfigOf(baseData);
    expect(cfg).toEqual({
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      languages: ['ru-RU', 'ru'],
      lat: 59.93,
      lon: 30.32,
    });
  });

  it('retains prior spoof config during profile transition so tabs do not leak real identity', () => {
    // When switching activeProfileId to 'p2' before p2 lookup completes,
    // proxyPlace still has profileId: 'p1'. It must not drop to null!
    const transitioning: WooPortalData = {
      ...baseData,
      activeProfileId: 'p2',
    };
    const cfg = spoofConfigOf(transitioning);
    expect(cfg).not.toBeNull();
    expect(cfg?.timezone).toBe('Europe/Moscow');
  });
});

describe('spoofChanged', () => {
  it('stops spoofing when a switch to a dead proxy turns Nomada off', () => {
    // Pages keep the old place during the switch, but reading the state back drops it.
    const switched = migrateData({ ...baseData, profiles: [...baseData.profiles, { ...baseData.profiles[0], id: 'dead' }], activeProfileId: 'dead' });
    expect(switched.enabled).toBe(true);
    expect(spoofConfigOf(switched)).toBeNull();
    expect(spoofChanged(switched, { ...switched, enabled: false })).toBe(true);
  });

  it('leaves the pages alone when nothing they see changes', () => {
    expect(spoofChanged(baseData, { ...baseData, settings: { notifyChange: false, notifyError: false } })).toBe(false);
    const off = { ...baseData, enabled: false };
    expect(spoofChanged(off, { ...off, realPlace: undefined })).toBe(false);
  });
});

describe('isFresh', () => {
  it('identifies places checked within 10 minutes as fresh', () => {
    const recent: Place = { ...place, checkedAt: Date.now() - 5 * 60 * 1000 };
    expect(isFresh(recent)).toBe(true);
  });

  it('identifies places older than 10 minutes as stale', () => {
    const old: Place = { ...place, checkedAt: Date.now() - 11 * 60 * 1000 };
    expect(isFresh(old)).toBe(false);
  });

  it('returns false for undefined place', () => {
    expect(isFresh(undefined)).toBe(false);
  });
});

describe('withProxyPlace', () => {
  const { profileId: _, ...berlin } = { ...place, ip: '9.9.9.9', city: 'Berlin', country: 'Germany', countryCode: 'DE' };

  it("stores the proxy's place and remembers its country on the profile", () => {
    const next = withProxyPlace(baseData, 'p2', berlin);
    expect(next.proxyPlace).toEqual({ ...berlin, profileId: 'p2' });
    expect(next.profiles[1].exitCountry).toEqual({ code: 'DE', name: 'Germany', lat: place.lat, lon: place.lon });
    expect(next.profiles[0]).toBe(baseData.profiles[0]);
  });

  it('keeps the remembered country when the lookup has none', () => {
    const known = withProxyPlace(baseData, 'p1', berlin);
    const next = withProxyPlace(known, 'p1', { ...berlin, countryCode: '' });
    expect(next.profiles[0].exitCountry).toEqual({ code: 'DE', name: 'Germany', lat: place.lat, lon: place.lon });
  });
});
