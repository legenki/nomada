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
    expect(manifest.background).toEqual({ service_worker: 'background.js', type: 'module' });
    expect(manifest.options_ui).toEqual({ page: 'options.html', open_in_tab: true });
  });

  it('allows SOCKS5 with login and PAC when Safari capabilities are passed', () => {
    expect(probeOrder(true, true)).toEqual(['http', 'socks5', 'https']);
    expect(validateProfile('socks5', '1.2.3.4', 1080, '', 'u', true)).toBeNull();
    expect(validateProfile('pac', '', 0, 'https://example.com/p.pac', '', true)).toBeNull();
  });
});
