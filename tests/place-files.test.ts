import { readdirSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';
import { languagesFor, localeForCountry } from '../src/lib/country-locales';
import { PLACE_FILES, placeFiles, readPlace } from '../src/lib/place-files';
import { TIME_ZONES } from '../src/lib/time-zones';

/** What the bridge reads after the browser has run these files. */
function run(files: string[]) {
  const world: { nomadaPlace?: unknown[] } = {};
  for (const f of files) new Function('globalThis', PLACE_FILES[f])(world);
  return readPlace(world.nomadaPlace);
}

describe('place files', () => {
  it('carry every time zone', () => {
    for (const timezone of TIME_ZONES) {
      expect(run(placeFiles({ timezone, locale: 'en-NZ' }))).toEqual({ timezone, locale: 'en-NZ', languages: ['en-NZ', 'en'] });
    }
  });

  it('carry every locale a proxy place can have', () => {
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    for (const country of letters.flatMap(a => letters.map(b => a + b))) {
      for (const own of ['it', 'fil']) {
        const locale = localeForCountry(country, own);
        expect(run(placeFiles({ timezone: 'UTC', locale }))).toEqual({ timezone: 'UTC', locale, languages: languagesFor(locale) });
      }
    }
  });

  it('list no file twice: Chrome runs a file once per page', () => {
    const files = placeFiles({ timezone: 'America/Argentina/Buenos_Aires', locale: 'es-AR' });
    expect(files.length).toBeGreaterThan(0);
    expect(new Set(files).size).toBe(files.length);
  });

  it('say nothing rather than something wrong', () => {
    expect(placeFiles({ timezone: 'Mars/Olympus_Mons', locale: 'en-NZ' })).toEqual([]);
    expect(placeFiles({ timezone: 'Pacific/Auckland', locale: 'english' })).toEqual([]);
    expect(readPlace(undefined)).toBeNull();
    expect(readPlace(Array(34).fill(1))).toBeNull();
  });
});

describe('the Xcode project', () => {
  it('ships the files in their folder, for macOS and iOS', () => {
    const spec = readFileSync(resolve('safari/Nomada/project.yml'), 'utf8');
    expect(spec.match(/path: Shared \(Extension\)\/Resources\/place\n\s+type: folder/g)).toHaveLength(2);
    const tracked = readdirSync(resolve('safari/Nomada/Shared (Extension)/Resources/place')).map(f => `place/${f}`);
    expect(tracked.sort()).toEqual(Object.keys(PLACE_FILES).sort());
  });
});

describe('TIME_ZONES', () => {
  it('has each name once, with today\'s and older spellings', () => {
    expect(new Set(TIME_ZONES).size).toBe(TIME_ZONES.length);
    expect(TIME_ZONES).toEqual(expect.arrayContaining([
      'UTC', 'Pacific/Auckland', 'America/Argentina/Buenos_Aires', 'America/Buenos_Aires', 'Asia/Kolkata', 'Asia/Calcutta', 'Europe/Kyiv', 'Europe/Kiev',
    ]));
  });
});
