// Time-zone arithmetic for the page-level spoofing script. Built only on the
// *original* Date and Intl.DateTimeFormat, captured before anything is patched,
// so it never calls back into its own overrides, or into what the page put in
// place of a built-in (see natives.ts for what that rules out here).
import { abs, bare, isFinite, round, trunc, uncurry } from './natives';

/** Local wall-clock fields: [year, month0, day, hours, minutes, seconds, ms, weekday]. */
export type Fields = [number, number, number, number, number, number, number, number];

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad(n: number, w = 2): string {
  let s = `${abs(n)}`;
  while (s.length < w) s = `0${s}`;
  return s;
}

export function createTz(RealDate: DateConstructor, RealDTF: typeof Intl.DateTimeFormat) {
  const P = RealDate.prototype;
  const getTime = uncurry(P.getTime);
  const setTime = uncurry(P.setTime);
  const getUTCFullYear = uncurry(P.getUTCFullYear);
  const getUTCMonth = uncurry(P.getUTCMonth);
  const getUTCDate = uncurry(P.getUTCDate);
  const getUTCHours = uncurry(P.getUTCHours);
  const getUTCMinutes = uncurry(P.getUTCMinutes);
  const getUTCSeconds = uncurry(P.getUTCSeconds);
  const getUTCMilliseconds = uncurry(P.getUTCMilliseconds);
  const getUTCDay = uncurry(P.getUTCDay);
  const setUTCFullYear = uncurry(P.setUTCFullYear);
  const setUTCHours = uncurry(P.setUTCHours);
  const formatToParts = uncurry(RealDTF.prototype.formatToParts);
  const scratch = new RealDate(0);

  const partsCache: Record<string, Intl.DateTimeFormat> = bare({});
  const nameCache: Record<string, Intl.DateTimeFormat> = bare({});

  const partsFormatter = (tz: string): Intl.DateTimeFormat =>
    partsCache[tz] ??= new RealDTF('en-US', bare<Intl.DateTimeFormatOptions>({
      timeZone: tz, hourCycle: 'h23', era: 'short',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }));

  function part(parts: Intl.DateTimeFormatPart[], type: string): string | undefined {
    for (let i = 0; i < parts.length; i++) if (parts[i].type === type) return parts[i].value;
    return undefined;
  }

  /** UTC ms for the given fields read as UTC (full years, no 0–99 → 19xx quirk). */
  function utcFromFields(y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number): number {
    setUTCFullYear(scratch, y, mo, d);
    setUTCHours(scratch, h, mi, s, ms);
    return getTime(scratch);
  }

  /** Minutes to add to UTC to get local time in `tz` at instant `t`. */
  function offsetMinutes(t: number, tz: string): number {
    if (!isFinite(t)) return NaN;
    const parts = formatToParts(partsFormatter(tz), t);
    const get = (type: string) => +part(parts, type)!;
    const era = part(parts, 'era');
    let year = get('year');
    if (era === 'BC' || era === 'B') year = 1 - year;
    const local = utcFromFields(year, get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'), 0);
    const utcSecond = t - (((t % 1000) + 1000) % 1000);
    return round((local - utcSecond) / 60000);
  }

  /** Wall-clock time in `tz` (expressed as if it were UTC ms) → real UTC ms. */
  function wallToUtc(wall: number, tz: string): number {
    if (!isFinite(wall)) return NaN;
    const first = wall - offsetMinutes(wall, tz) * 60000;
    return wall - offsetMinutes(first, tz) * 60000;
  }

  /** The fields of `t` read as UTC. */
  function utcFields(t: number): Fields {
    setTime(scratch, t);
    return [
      getUTCFullYear(scratch), getUTCMonth(scratch), getUTCDate(scratch),
      getUTCHours(scratch), getUTCMinutes(scratch), getUTCSeconds(scratch),
      getUTCMilliseconds(scratch), getUTCDay(scratch),
    ];
  }

  const fields = (t: number, tz: string): Fields => utcFields(t + offsetMinutes(t, tz) * 60000);

  function zoneName(t: number, tz: string, locale: string): string {
    const key = `${tz}|${locale}`;
    let f = nameCache[key];
    if (!f) {
      const options = bare<Intl.DateTimeFormatOptions>({ timeZone: tz, timeZoneName: 'long' });
      try {
        f = new RealDTF(locale, options);
      } catch {
        f = new RealDTF('en-US', options);
      }
      nameCache[key] = f;
    }
    return part(formatToParts(f, t), 'timeZoneName') ?? tz;
  }

  function yearString(y: number): string {
    return y < 0 ? `-${pad(y, 6)}` : pad(y, 4);
  }

  /** Same shape as Date.prototype.toDateString: "Tue Oct 22 2026". */
  function dateString(t: number, tz: string): string {
    const f = fields(t, tz);
    return `${WEEKDAYS[f[7]]} ${MONTHS[f[1]]} ${pad(f[2])} ${yearString(f[0])}`;
  }

  /** Same shape as Date.prototype.toTimeString: "14:32:10 GMT-0300 (Argentina Standard Time)". */
  function timeString(t: number, tz: string, locale: string): string {
    const f = fields(t, tz);
    const off = offsetMinutes(t, tz);
    const sign = off < 0 ? '-' : '+';
    const gmt = `GMT${sign}${pad(trunc(abs(off) / 60))}${pad(abs(off) % 60)}`;
    return `${pad(f[3])}:${pad(f[4])}:${pad(f[5])} ${gmt} (${zoneName(t, tz, locale)})`;
  }

  /** Same shape as document.lastModified: "10/22/2026 14:32:10". */
  function documentString(t: number, tz: string): string {
    const f = fields(t, tz);
    return `${pad(f[1] + 1)}/${pad(f[2])}/${pad(f[0], 4)} ${pad(f[3])}:${pad(f[4])}:${pad(f[5])}`;
  }

  return { offsetMinutes, wallToUtc, fields, utcFields, utcFromFields, dateString, timeString, documentString };
}

export type Tz = ReturnType<typeof createTz>;
