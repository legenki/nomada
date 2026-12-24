import { resolve } from 'path';
import { build } from 'vite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLACE_OFF, placeFiles } from '../src/lib/place-files';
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

// WebKit forgets removed scripts only in the tabs it knows: ones opened later still run
// every version that was ever registered, in that order (WebExtensionContext keeps them in
// m_injectedScriptsPerPatternMap). So the last version registered has the last word.
describe('applySpoof in Safari', () => {
  let versions: Script[]; // what a tab opened later runs
  let knowsFrames: boolean;
  let applySpoof: (config: SpoofConfig | null) => Promise<void>;

  beforeEach(async () => {
    versions = [];
    knowsFrames = true;
    const area = chrome.storage.session;
    Object.assign(chrome.storage, { local: area });
    const { registerContentScripts: register, updateContentScripts: update } = chrome.scripting;
    const check = (list: Script[]) => {
      if (!knowsFrames && list.some(s => 'matchOriginAsFallback' in s)) throw new Error("'matchOriginAsFallback' is not supported");
    };
    chrome.scripting.registerContentScripts = async (add: Script[]) => { check(add); versions.push(...add); await register(add); };
    chrome.scripting.updateContentScripts = async (list: Script[]) => {
      check(list);
      await update(list);
      versions.push(...list.map(c => scripts.find(s => s.id === c.id)!));
    };
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      define: { __TARGET__: JSON.stringify('safari') },
      build: { write: false, minify: false, lib: { entry: resolve(__dirname, '../src/background/spoof.ts'), formats: ['iife'], name: 'spoof' } },
    });
    const [{ output }] = result as Extract<typeof result, unknown[]>;
    applySpoof = new Function(`${output[0].code}; return spoof.applySpoof`)();
  });

  const lastBridge = () => versions.filter(s => s.world === 'ISOLATED').at(-1)!.js;

  it('leaves word that Nomada is off for tabs opened later, and removes the scripts', async () => {
    await applySpoof(NZ);
    expect(lastBridge()).toEqual(bridgeFiles(NZ));
    await applySpoof(null);
    expect(lastBridge()).toEqual([PLACE_OFF, 'spoof-bridge.js']);
    expect(scripts).toEqual([]);
    expect(stored).toEqual({});
    await applySpoof(AR);
    expect(lastBridge()).toEqual(bridgeFiles(AR));
  });

  it('registers nothing when Nomada was off all along', async () => {
    await applySpoof(null);
    expect(versions).toEqual([]);
  });

  it('still switches off if leaving word fails', async () => {
    await applySpoof(NZ);
    chrome.scripting.updateContentScripts = async () => { throw new Error('no'); };
    await applySpoof(null);
    expect(scripts).toEqual([]);
    expect(stored).toEqual({});
  });

  it('covers empty iframes too, and does without in versions that don\'t know the setting', async () => {
    await applySpoof(NZ);
    expect(scripts.map(s => s.matchOriginAsFallback)).toEqual([true, true]);
    await applySpoof(null);
    knowsFrames = false;
    await applySpoof(NZ);
    await applySpoof(AR);
    expect(scripts.map(s => s.js!.at(-1))).toEqual(['spoof-main.js', 'spoof-bridge.js']);
    expect(lastBridge()).toEqual(bridgeFiles(AR));
  });
});
