// The settings page as it ships. The gallery of public proxies stays out of the Safari build:
// the App Store version only sets up a proxy that the user brings.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

async function settingsPage(target: string): Promise<{ html: string; js: string }> {
  const outDir = mkdtempSync(join(tmpdir(), 'nomada-options-'));
  try {
    await build({
      configFile: resolve(__dirname, '../vite.config.options.ts'),
      logLevel: 'silent',
      define: { __TARGET__: JSON.stringify(target) },
      build: { outDir },
    });
    const read = (test: RegExp) => readdirSync(outDir).filter(f => test.test(f)).map(f => readFileSync(join(outDir, f), 'utf8')).join('\n');
    return { html: read(/\.html$/), js: read(/\.js$/) };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

describe('the gallery of public proxies', () => {
  it.each(['chrome', 'firefox'])('is on the settings page in %s', async target => {
    const { html, js } = await settingsPage(target);
    expect(html).toContain('id="gallery"');
    expect(js).toContain('proxy-list/proxies.json');
  });

  it('is not in the Safari build: neither its section, nor its code, nor the address of the list', async () => {
    const { html, js } = await settingsPage('safari');
    expect(html).toContain('id="proxiesTitle"');
    expect(html).toContain('<dialog');
    expect(html).not.toMatch(/public|gallery|SOCKS-List|db-ip/i);
    expect(js).not.toMatch(/proxies\.json|publicFilters|Couldn't load the list/);
  });
});
