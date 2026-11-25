import { defineConfig } from 'vite';
import { resolve } from 'path';
import { define, outDir, target } from './vite.target';

export default defineConfig({
  define,
  build: {
    outDir,
    // First of the three builds: start from a clean dist so removed files don't ship.
    emptyOutDir: true,
    lib: {
      entry: resolve(__dirname, 'src/background/index.ts'),
      formats: [target === 'safari' ? 'iife' : 'es'],
      name: 'nomada_background',
      fileName: () => 'background.js',
    },
    rollupOptions: { external: [] },
  },
});
