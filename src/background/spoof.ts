import type { SpoofConfig } from '../types';
import { acceptLanguageFor } from '../lib/country-locales';
import { placeFiles } from '../lib/place-files';

// Shared with src/content/spoof-bridge.ts.
const CONFIG_KEY = 'nomadaSpoof';
// Content scripts read the config from here. Firefox can't open session storage
// to them (no setAccessLevel), and Safari's session access level is inconsistent
// across versions, so both use local storage (cleared when spoofing stops).
const configArea = () => (__TARGET__ === 'chrome' ? chrome.storage.session : chrome.storage.local);
const ACCEPT_LANGUAGE_RULE = 1;
// Order matters: the page-world script must be listening before the bridge speaks.
// Chrome runs scripts registered together in order of id, and an updated one last.
const scriptsFor = (config: SpoofConfig) => [
  { id: 'nomada-1-main', js: ['spoof-main.js'], world: 'MAIN' },
  { id: 'nomada-2-bridge', js: [...placeFiles(config), 'spoof-bridge.js'], world: 'ISOLATED' },
].map(s => ({
  ...s,
  matches: ['<all_urls>'],
  runAt: 'document_start',
  allFrames: true,
  ...(__TARGET__ === 'safari' ? {} : { matchOriginAsFallback: true }), // about:blank / srcdoc frames
  persistAcrossSessions: false, // re-registered by the startup reconcile
} as chrome.scripting.RegisteredContentScript));

// Every request type each browser knows (they differ, and an unknown one is an error).
const ALL_RESOURCE_TYPES = (__TARGET__ === 'firefox'
  ? ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'imageset', 'font', 'object', 'object_subrequest',
    'xmlhttprequest', 'xslt', 'ping', 'beacon', 'xml_dtd', 'media', 'websocket', 'csp_report', 'web_manifest',
    'speculative', 'json', 'other']
  : __TARGET__ === 'safari'
    ? ['main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
      'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'other']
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
    if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered.map(s => s.id) });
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
  if (registered.length === 2 && registered.some(s => s.id === bridge.id)) {
    await chrome.scripting.updateContentScripts([bridge]); // the place may have changed
  } else {
    if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered.map(s => s.id) });
    await chrome.scripting.registerContentScripts([main, bridge]);
  }
}
