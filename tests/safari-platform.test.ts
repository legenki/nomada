import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { probeOrder } from '../src/background/detect';
import { validateProfile } from '../src/options/validate';

describe('Safari manifest & capabilities', () => {
  it('manifest.safari.json uses MV3 with Safari-safe permissions only', () => {
    const manifest = JSON.parse(readFileSync(resolve('manifest.safari.json'), 'utf8'));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual([
      'storage', 'scripting', 'declarativeNetRequestWithHostAccess', 'nativeMessaging', 'alarms',
    ]);
    expect(manifest.host_permissions).toEqual(['<all_urls>']);
    expect(manifest.background).toEqual({ service_worker: 'background.js' });
    expect(manifest.options_page).toBe('options.html');
  });

  it('has a name and a description that fit the App Store (40 and 112 characters)', () => {
    const { name, description } = JSON.parse(readFileSync(resolve('manifest.safari.json'), 'utf8'));
    expect(name.length).toBeLessThanOrEqual(40);
    expect(description.length).toBeLessThanOrEqual(112);
  });

  it('allows SOCKS5 with login and PAC when Safari capabilities are passed', () => {
    expect(probeOrder(true, true)).toEqual(['http', 'socks5', 'https']);
    expect(validateProfile('socks5', '1.2.3.4', 1080, '', 'u', true)).toBeNull();
    expect(validateProfile('pac', '', 0, 'https://example.com/p.pac', '', true)).toBeNull();
  });
});

describe('Safari request rules', () => {
  it("doesn't name `object` or `csp_report`: WebKit accepts such a rule and then never applies it", () => {
    const source = readFileSync(resolve('src/background/spoof.ts'), 'utf8');
    const list = /__TARGET__ === 'safari'\s*\? (\[[^\]]*\])/.exec(source)![1];
    expect(list).toContain("'main_frame'");
    expect(list).not.toMatch(/'(object|csp_report)'/);
  });
});

describe('Safari popup', () => {
  it('has a fixed width: Safari fits the window to it, so a relative one collapses', () => {
    const body = /^body \{([^}]*)\}/m.exec(readFileSync(resolve('src/popup/style.css'), 'utf8'))![1].replace(/\/\*.*?\*\//gs, '');
    expect(body).toContain('width: 340px');
    expect(body).not.toMatch(/\d(vw|%)/);
  });
});

describe('Safari Xcode project', () => {
  const json = (file: string) => JSON.parse(readFileSync(resolve(file), 'utf8'));
  const native = (file: string) => readFileSync(resolve('safari/Nomada', file), 'utf8');

  it('has the same version as the extension', () => {
    const { version } = json('manifest.json');
    expect(json('manifest.safari.json').version).toBe(version);
    expect(native('project.yml')).toContain(`MARKETING_VERSION: "${version}"`);
    for (const plist of ['macOS (App)', 'macOS (Extension)', 'iOS (App)', 'iOS (Extension)', 'Shared (Tunnel)']) {
      expect(native(`${plist}/Info.plist`)).toContain('<string>$(MARKETING_VERSION)</string>');
    }
  });

  it('tells what happens to the data before the button that sets the tunnel up', () => {
    const view = native('Shared (App)/ContentView.swift');
    expect(view).toContain('https://github.com/legenki/nomada/blob/main/PRIVACY.md');
    expect(view.indexOf('"Your data"')).toBeGreaterThan(0);
    expect(view.indexOf('"Your data"')).toBeLessThan(view.indexOf('await setupVPN()'));
  });

  it.each(['macOS (App)', 'iOS (App)'])('%s answers the export question about encryption', app => {
    expect(native(`${app}/Info.plist`)).toMatch(/<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  });

  // Without these the project still builds, but the tunnel can't start.
  it.each([
    'iOS (App)/Nomada-iOS.entitlements',
    'macOS (App)/Nomada-macOS.entitlements',
    'macOS (Extension)/NomadaExtension-macOS.entitlements',
    'Shared (Tunnel)/NomadaTunnel-macOS.entitlements',
  ])('%s allows the tunnel and the shared store', file => {
    const rights = native(file);
    expect(rights).toContain('<string>packet-tunnel-provider</string>');
    expect(rights).toContain('<string>group.com.legenki.nomada</string>');
    if (file.includes('macOS')) expect(rights).toContain('<key>com.apple.security.app-sandbox</key>');
  });
});
