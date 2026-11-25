// Which browser a build is for. `TARGET=firefox` builds into dist-firefox/,
// `TARGET=safari` builds into dist-safari/; anything else builds Chrome into dist/.
export type Target = 'chrome' | 'firefox' | 'safari';
export const target: Target = process.env.TARGET === 'firefox'
  ? 'firefox'
  : process.env.TARGET === 'safari'
    ? 'safari'
    : 'chrome';
export const outDir = target === 'chrome' ? 'dist' : `dist-${target}`;
export const manifestFile = target === 'chrome' ? 'manifest.json' : `manifest.${target}.json`;
// Compile-time constant, so other browsers' code drops out of the bundle.
export const define = { __TARGET__: JSON.stringify(target) };
