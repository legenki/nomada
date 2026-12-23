// The content scripts as they ship. spoof-main.js runs in the page's own world,
// where a global would tell any site that Nomada is there (and hand it the exports).
import { resolve } from 'path';
import { createContext, runInContext } from 'vm';
import { build, parseAst } from 'vite';
import { describe, expect, it } from 'vitest';

async function bundle(mode: string): Promise<string> {
  const result = await build({
    configFile: resolve(__dirname, '../vite.config.content.ts'),
    mode,
    logLevel: 'silent',
    build: { write: false },
  });
  const [{ output }] = result as Extract<typeof result, unknown[]>;
  return output[0].code;
}

// Just enough of a page for all three scripts to run to the end.
const PAGE = `
  globalThis.window = globalThis;
  globalThis.EventTarget = class EventTarget { dispatchEvent() { return true; } };
  globalThis.Navigator = class Navigator { get language() { return 'en-US'; } get languages() { return ['en-US']; } };
  globalThis.navigator = new Navigator();
  globalThis.CustomEvent = class CustomEvent {};
  globalThis.listeners = [];
  globalThis.addEventListener = type => { listeners.push(type); };
  globalThis.dispatchEvent = () => true;
  globalThis.localStorage = { getItem: () => null };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
  globalThis.document = { documentElement: { dataset: {} } };
  globalThis.chrome = { storage: {
    session: { get: () => { listeners.push('storage.get'); return Promise.resolve({}); } },
    onChanged: { addListener() {} },
  } };
`;

/** Names the script adds to `window`, non-enumerable ones and symbols included. */
function newGlobals(code: string): { added: PropertyKey[]; listeners: string[] } {
  const context = createContext({});
  runInContext(PAGE, context);
  const keys = () => runInContext('Reflect.ownKeys(globalThis)', context) as PropertyKey[];
  const before = new Set(keys());
  runInContext(code, context);
  return { added: keys().filter(k => !before.has(k)), listeners: [...context.listeners] };
}

describe.each([
  // __nomada_installed__ is deliberate: it keeps a parent page's copy and an iframe's own copy from both patching it.
  { mode: 'spoof-main', ran: 'nomada:config', allowed: ['__nomada_installed__'] },
  { mode: 'spoof-bridge', ran: 'storage.get', allowed: [] },
  { mode: 'theme', ran: 'storage', allowed: [] },
])('$mode bundle', ({ mode, ran, allowed }) => {
  it('leaves no global behind', async () => {
    const code = await bundle(mode);
    const { added, listeners } = newGlobals(code);
    expect(listeners).toContain(ran); // it did run
    expect(added).toEqual(allowed);
    // A top-level const, let or class isn't on window, but other scripts see it all the same.
    expect(parseAst(code).body.map(node => node.type)).toEqual(['ExpressionStatement']);
  });
});
