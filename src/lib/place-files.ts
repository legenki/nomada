// How a page's first scripts get to see the proxy's place. Extension storage only
// answers after they have run, and registerContentScripts() takes files, not data.
// So the place is told by *which* files the browser runs just before
// spoof-bridge.js: place/7.js stands for bit 7 of the time zone and locale below.
// (Bits rather than letters, since Chrome runs a file once however often it's listed.)
// They run in the extension's isolated world, where pages can't see them.
import type { SpoofConfig } from '../types';
import { languagesFor } from './country-locales';
import { TIME_ZONES } from './time-zones';

const ZONE_BITS = 9;
const LETTER_BITS = 5;
const LETTERS = ' abcdefghijklmnopqrstuvwxyz';
const LENGTH = ZONE_BITS + 5 * LETTER_BITS; // a language of 2–3 letters and a region of 2

const toBits = (n: number, width: number) => n.toString(2).padStart(width, '0');

/** Says that Nomada is off. Only Safari needs it: see removeScripts() in background/spoof.ts. */
export const PLACE_OFF = 'place/off.js';

/** File name → source, for the build (vite.config.content.ts). */
export const PLACE_FILES: Record<string, string> = {
  ...Object.fromEntries(Array.from({ length: LENGTH }, (_, i) => [
    `place/${i}.js`,
    `// See src/lib/place-files.ts\n(globalThis.nomadaPlace ??= [])[${i}] = 1;\n`,
  ])),
  [PLACE_OFF]: '// See src/lib/place-files.ts\nglobalThis.nomadaPlace = null;\n',
};

/** The files that tell this place; none if it can't be told. */
export function placeFiles({ timezone, locale }: Pick<SpoofConfig, 'timezone' | 'locale'>): string[] {
  const zone = TIME_ZONES.indexOf(timezone);
  const [, language, region] = /^([a-z]{2,3})-([A-Z]{2})$/.exec(locale) ?? [];
  if (zone < 0 || !language) return [];
  const letters = [...language.padEnd(3), ...region.toLowerCase()];
  const bits = toBits(zone, ZONE_BITS) + letters.map(c => toBits(LETTERS.indexOf(c), LETTER_BITS)).join('');
  return Object.keys(PLACE_FILES).filter((_, i) => bits[i] === '1');
}

/** The place told by the files that ran (they fill `nomadaPlace`). */
export function readPlace(ran: ArrayLike<unknown> | undefined): SpoofConfig | null {
  if (!ran) return null;
  const bits = Array.from({ length: LENGTH }, (_, i) => (ran[i] ? '1' : '0')).join('');
  const timezone = TIME_ZONES[parseInt(bits.slice(0, ZONE_BITS), 2)];
  const letters = Array.from({ length: 5 }, (_, i) =>
    LETTERS[parseInt(bits.slice(ZONE_BITS + i * LETTER_BITS).slice(0, LETTER_BITS), 2)]).join('');
  if (!timezone || letters.length !== 5) return null;
  const locale = `${letters.slice(0, 3).trim()}-${letters.slice(3).toUpperCase()}`;
  return { timezone, locale, languages: languagesFor(locale) };
}
