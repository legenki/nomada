// Runs in the extension's isolated world next to spoof-main.ts. Page scripts
// can't reach chrome.storage, so this reads the spoof config and hands it to
// the page-world script — again whenever it changes, so switching proxies or
// turning Nomada off takes effect in already-open tabs without a reload.
// Storage answers too late for the page's first scripts, so the time zone and
// languages come from the files that ran just before this one (see place-files.ts).
import { readPlace } from '../lib/place-files';
import type { SpoofConfig } from '../types';

const KEY = 'nomadaSpoof';
// Firefox and Safari keep the config in local storage (cleared when spoofing stops).
const AREA = __TARGET__ === 'chrome' ? 'session' : 'local';

/** For a place the files can't tell: nobody's in particular until storage answers, never the real one. */
const UNKNOWN_PLACE: SpoofConfig = { timezone: 'UTC', locale: 'en-US', languages: ['en-US', 'en'] };

// Pages can't see this world's globals. Copies of this script can: Safari also runs the ones
// left from earlier registrations, oldest first, so they share a key and the last has the last word.
const world = globalThis as { nomadaPlace?: unknown[] | null; nomadaKey?: { name: string; told: boolean } };

// `name` is what the events with the config are called. A page that knew it could send its own
// and switch the spoofing off, so it's random and only told before the page's first script.
const key = world.nomadaKey ??= { name: crypto.getRandomValues(new Uint32Array(4)).join('-'), told: false };

/** False if a listener called preventDefault(). */
const dispatch = (type: string, detail: string) =>
  window.dispatchEvent(new CustomEvent(type, { detail, cancelable: true }));

function tellKey(): void {
  if (!dispatch('nomada:key', key.name)) key.told = true;
}

let latest: SpoofConfig | null | undefined;

function send(config: SpoofConfig | null | undefined): void {
  latest = config;
  dispatch(key.name, config ? JSON.stringify(config) : '');
}

tellKey();
send(world.nomadaPlace === null ? null : readPlace(world.nomadaPlace) ?? UNKNOWN_PLACE);
delete world.nomadaPlace;
// Safari runs this script and the page-world one in either order; if this one was first,
// nobody was listening yet, and the other asks once it is. "Off" is an answer too: a copy
// left from an earlier registration may just have named its old place. Nobody is left to
// answer once the page-world script has asked: the next to ask would be the page.
if (__TARGET__ === 'safari' && !key.told) {
  window.addEventListener('nomada:ready', () => {
    tellKey();
    send(latest);
  }, { once: true });
}

chrome.storage[AREA].get(KEY).then(r => send(r[KEY] as SpoofConfig | undefined), () => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === AREA && KEY in changes) send(changes[KEY].newValue as SpoofConfig | undefined);
});
