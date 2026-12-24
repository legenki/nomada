import { beforeEach, describe, expect, it, vi } from 'vitest';
import { placeFiles } from '../src/lib/place-files';
import type { SpoofConfig } from '../src/types';

let applySpoof: typeof import('../src/background/spoof').applySpoof;

const NZ: SpoofConfig = { timezone: 'Pacific/Auckland', locale: 'en-NZ', languages: ['en-NZ', 'en'], lat: -36.8, lon: 174.7 };
const AR: SpoofConfig = { timezone: 'America/Argentina/Buenos_Aires', locale: 'es-AR', languages: ['es-AR', 'es'], lat: -34.6, lon: -58.4 };

type Script = chrome.scripting.RegisteredContentScript;
let scripts: Script[];
let stored: Record<string, unknown>;

beforeEach(async () => {
  scripts = [];
  stored = {};
  vi.stubGlobal('chrome', {
    storage: { session: {
      setAccessLevel: async () => {},
      set: async (v: object) => { Object.assign(stored, v); },
      remove: async (k: string) => { delete stored[k]; },
    } },
    declarativeNetRequest: { ResourceType: { MAIN_FRAME: 'main_frame' }, updateSessionRules: async () => {} },
    scripting: {
      getRegisteredContentScripts: async () => scripts,
      registerContentScripts: async (add: Script[]) => { scripts = [...scripts, ...add]; },
      updateContentScripts: async (changes: Script[]) => {
        // An updated script goes to the end of Chrome's list.
        for (const c of changes) scripts = [...scripts.filter(s => s.id !== c.id), { ...scripts.find(s => s.id === c.id), ...c }];
      },
      unregisterContentScripts: async ({ ids }: { ids: string[] }) => { scripts = scripts.filter(s => !ids.includes(s.id)); },
    },
  });
  ({ applySpoof } = await import('../src/background/spoof')); // reads chrome.* as it loads
});

const bridgeFiles = (c: SpoofConfig) => [...placeFiles(c), 'spoof-bridge.js'];

describe('applySpoof', () => {
  it('registers the page script before the bridge, by list order and by id (Chrome sorts by id)', async () => {
    await applySpoof(NZ);
    expect(scripts.map(s => s.world)).toEqual(['MAIN', 'ISOLATED']);
    expect(scripts[0].id < scripts[1].id).toBe(true);
  });

  it('puts the place in the bridge\'s files, out of the page\'s world', async () => {
    await applySpoof(NZ);
    expect(scripts[0].js).toEqual(['spoof-main.js']);
    expect(scripts[1].js).toEqual(bridgeFiles(NZ));
  });

  it('changes the place without a moment when pages go without the scripts', async () => {
    await applySpoof(NZ);
    const unregister = vi.spyOn(chrome.scripting, 'unregisterContentScripts');
    await applySpoof(AR);
    expect(unregister).not.toHaveBeenCalled();
    expect(scripts.map(s => s.world)).toEqual(['MAIN', 'ISOLATED']);
    expect(scripts[1].js).toEqual(bridgeFiles(AR));
    expect(scripts[1].runAt).toBe('document_start');
    expect(stored).toEqual({ nomadaSpoof: AR });
  });

  it('removes everything when off', async () => {
    await applySpoof(NZ);
    await applySpoof(null);
    expect(scripts).toEqual([]);
    expect(stored).toEqual({});
  });
});
