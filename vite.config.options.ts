import { defineConfig, type ResolvedConfig } from 'vite';
import { resolve } from 'path';
import { renameSync, rmSync } from 'fs';
import { define, outDir } from './vite.target';

function optionsPage() {
  let config: ResolvedConfig;
  return {
    name: 'options-page',
    configResolved(resolved: ResolvedConfig) { config = resolved; },
    // The Safari build has no gallery of public proxies (PUBLIC_GALLERY in src/lib/platform.ts).
    transformIndexHtml: {
      order: 'pre' as const,
      handler: (html: string) => (config.define?.__TARGET__ === '"safari"'
        ? html.replace(/\s*<!-- public proxies -->[\s\S]*<!-- \/public proxies -->/, '')
        : html),
    },
    closeBundle() {
      // Vite mirrors the source path (dist/src/options/index.html); the manifest wants dist/options.html.
      const out = resolve(__dirname, config.build.outDir);
      renameSync(resolve(out, 'src/options/index.html'), resolve(out, 'options.html'));
      rmSync(resolve(out, 'src'), { recursive: true, force: true });
    },
  };
}

export default defineConfig({
  define,
  build: {
    outDir,
    emptyOutDir: false,
    rollupOptions: {
      input: { options: resolve(__dirname, 'src/options/index.html') },
      output: {
        entryFileNames: '[name].js',
        assetFileNames: '[name].[ext]',
      },
    },
  },
  plugins: [optionsPage()],
});
