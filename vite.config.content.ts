import { defineConfig } from 'vite';
import { resolve } from 'path';
import { PLACE_FILES, PLACE_OFF } from './src/lib/place-files';
import { define, outDir, target } from './vite.target';

// Content scripts can't be ES modules, so each is its own IIFE bundle:
//   vite build -c vite.config.content.ts --mode spoof-main
//   vite build -c vite.config.content.ts --mode spoof-bridge
// theme.js is built the same way: it runs as a classic script before the page paints.
const entries: Record<string, string> = {
  'spoof-main': 'src/content/spoof-main-entry.ts',
  'spoof-bridge': 'src/content/spoof-bridge.ts',
  theme: 'src/lib/theme-boot.ts',
};

export default defineConfig(({ mode }) => ({
  publicDir: false,
  define,
  plugins: mode === 'spoof-bridge' ? [{
    name: 'place-files', // run before spoof-bridge.js, to tell it the place
    generateBundle() {
      for (const [fileName, source] of Object.entries(PLACE_FILES)) {
        if (fileName !== PLACE_OFF || target === 'safari') this.emitFile({ type: 'asset', fileName, source });
      }
    },
  }] : [],
  build: {
    outDir,
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, entries[mode]),
      formats: ['iife'],
      name: mode.replace(/-/g, '_'),
      fileName: () => `${mode}.js`,
    },
    // Fail the build if an entry exports anything: the IIFE would be assigned to
    // a global named `name`, and spoof-main.js shares its globals with the page.
    rollupOptions: { output: { exports: 'none' } },
  },
}));
