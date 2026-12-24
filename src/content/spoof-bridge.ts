// Runs in the extension's isolated world next to spoof-main.ts. Page scripts
// can't reach chrome.storage, so this reads the spoof config and hands it to
// the page-world script — again whenever it changes, so switching proxies or
// turning Nomada off takes effect in already-open tabs without a reload.
// Storage answers too late for the page's first scripts, so the time zone and
// languages come from the files that ran just before this one (see place-files.ts).
import { readPlace } from '../lib/place-files';
import type { SpoofConfig } from '../types';

const KEY = 'nomadaSpoof';
const EVENT = 'nomada:config';
// Firefox and Safari keep the config in local storage (cleared when spoofing stops).
const AREA = __TARGET__ === 'chrome' ? 'session' : 'local';

/** For a place the files can't tell: nobody's in particular until storage answers, never the real one. */
const UNKNOWN_PLACE: SpoofConfig = { timezone: 'UTC', locale: 'en-US', languages: ['en-US', 'en'] };

let latest: SpoofConfig | null | undefined;

function send(config: SpoofConfig | null | undefined): void {
  latest = config;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: config ? JSON.stringify(config) : '' }));
}

const world = globalThis as { nomadaPlace?: unknown[] | null };
send(world.nomadaPlace === null ? null : readPlace(world.nomadaPlace) ?? UNKNOWN_PLACE);
delete world.nomadaPlace;
// Safari runs this script and the page-world one in either order; if this one was
// first, nobody was listening yet, and the other asks once it is. "Off" is an answer
// too: a copy left from an earlier registration may just have named its old place.
if (__TARGET__ === 'safari') window.addEventListener('nomada:ready', () => send(latest));

chrome.storage[AREA].get(KEY).then(r => send(r[KEY] as SpoofConfig | undefined), () => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === AREA && KEY in changes) send(changes[KEY].newValue as SpoofConfig | undefined);
});
