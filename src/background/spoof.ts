import type { SpoofConfig } from '../types';
import { acceptLanguageFor } from '../lib/country-locales';
import { PLACE_OFF, placeFiles } from '../lib/place-files';

// Shared with src/content/spoof-bridge.ts.
const CONFIG_KEY = 'nomadaSpoof';
// Content scripts read the config from here. Firefox can't open session storage
// to them (no setAccessLevel), and Safari's session access level is inconsistent
// across versions, so both use local storage (cleared when spoofing stops).
const configArea = () => (__TARGET__ === 'chrome' ? chrome.storage.session : chrome.storage.local);
const ACCEPT_LANGUAGE_RULE = 1;
// Order matters: the page-world script must be listening before the bridge speaks.
// Chrome runs scripts registered together in order of id, and an updated one last.
const BRIDGE = 'nomada-2-bridge';
const scriptsFor = (config: SpoofConfig) => [
  { id: 'nomada-1-main', js: ['spoof-main.js'], world: 'MAIN' },
  { id: BRIDGE, js: [...placeFiles(config), 'spoof-bridge.js'], world: 'ISOLATED' },
].map(s => ({
  ...s,
  matches: ['<all_urls>'],
  runAt: 'document_start',
  allFrames: true,
  matchOriginAsFallback: true, // about:blank / srcdoc frames
  persistAcrossSessions: false, // re-registered by the startup reconcile
} as chrome.scripting.RegisteredContentScript));

type SetScripts = (scripts: chrome.scripting.RegisteredContentScript[]) => Promise<void>;

/** Older Safari versions may not know matchOriginAsFallback: better without it than no scripts at all. */
async function withFrames(set: SetScripts, scripts: chrome.scripting.RegisteredContentScript[]): Promise<void> {
  try {
    await set(scripts);
  } catch (e) {
    if (__TARGET__ !== 'safari') throw e;
    await set(scripts.map(({ matchOriginAsFallback: _, ...rest }) => rest));
  }
}

async function removeScripts(registered: chrome.scripting.RegisteredContentScript[]): Promise<void> {
  if (!registered.length) return;
  // WebKit removes scripts only from the tabs it has: ones opened later still run every
  // version ever registered, oldest first. So the last version has to say "off", or their
  // first scripts would see the last proxy's place.
  if (__TARGET__ === 'safari' && registered.some(s => s.id === BRIDGE)) {
    await chrome.scripting.updateContentScripts([{ id: BRIDGE, js: [PLACE_OFF, 'spoof-bridge.js'] }]).catch(() => {});
  }
  await chrome.scripting.unregisterContentScripts({ ids: registered.map(s => s.id) });
}

// Every request type each browser knows (they differ, and an unknown one is an error).
// Safari takes `object` and `csp_report` too, but either one silently disables the whole rule.
const ALL_RESOURCE_TYPES = (__TARGET__ === 'firefox'
  ? ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'imageset', 'font', 'object', 'object_subrequest',
    'xmlhttprequest', 'xslt', 'ping', 'beacon', 'xml_dtd', 'media', 'websocket', 'csp_report', 'web_manifest',
    'speculative', 'json', 'other']
  : __TARGET__ === 'safari'
    ? ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font',
      'xmlhttprequest', 'ping', 'media', 'websocket', 'other']
    : Object.values(chrome.declarativeNetRequest.ResourceType)) as chrome.declarativeNetRequest.ResourceType[];

/**
 * Make pages see `config` (or nothing, when null): page scripts are registered
 * only while spoofing so OFF injects nothing, and Accept-Language is rewritten
 * at the network layer where pages can't race it.
 */
export async function applySpoof(config: SpoofConfig | null): Promise<void> {
  if (__TARGET__ === 'chrome') {
    await chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });
  }
  const registered = await chrome.scripting.getRegisteredContentScripts();

  if (!config) {
    await removeScripts(registered);
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ACCEPT_LANGUAGE_RULE] });
    // Open tabs drop their overrides through the bridge's storage listener.
    await configArea().remove(CONFIG_KEY);
    return;
  }

  await configArea().set({ [CONFIG_KEY]: config });
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [ACCEPT_LANGUAGE_RULE],
    addRules: [{
      id: ACCEPT_LANGUAGE_RULE,
      priority: 1,
      // Plain strings: Firefox has no RuleActionType / HeaderOperation enum objects.
      action: {
        type: 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType,
        requestHeaders: [{
          header: 'accept-language',
          operation: 'set' as chrome.declarativeNetRequest.HeaderOperation,
          value: acceptLanguageFor(config.locale),
        }],
      },
      condition: { resourceTypes: ALL_RESOURCE_TYPES },
    }],
  });
  const [main, bridge] = scriptsFor(config);
  if (registered.length === 2 && registered.some(s => s.id === BRIDGE)) {
    await withFrames(s => chrome.scripting.updateContentScripts(s), [bridge]); // the place may have changed
  } else {
    await removeScripts(registered);
    await withFrames(s => chrome.scripting.registerContentScripts(s), [main, bridge]);
  }
}
