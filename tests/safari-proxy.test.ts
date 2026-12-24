import { describe, it, expect, vi } from 'vitest';
import type { ProxyProfile } from '../src/types';
import {
  NATIVE_APP_ID,
  applySafariProxy,
  detectSafariProxy,
  getSafariProxyStatus,
  createTunnelWatch,
  type NativeMessenger,
  type SafariProxyStatus,
} from '../src/background/safari-proxy';

const sampleProfile: ProxyProfile = {
  id: 'p1',
  name: 'Frankfurt',
  description: '',
  color: '#000',
  config: {
    type: 'socks5',
    host: 'proxy.example.com',
    port: 1080,
    auth: { username: 'alice', password: 'secret' },
    pacUrl: '',
    bypassList: [],
    routingRules: { enabled: true, mode: 'blacklist', domains: ['*.local'] },
  },
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  tags: [],
};

describe('safari-proxy', () => {
  it('applySafariProxy sends profile payload with blockAll=false by default', async () => {
    const send = vi.fn<Parameters<NativeMessenger>, ReturnType<NativeMessenger>>()
      .mockResolvedValue({ success: true });

    const res = await applySafariProxy(sampleProfile, undefined, send);
    expect(res).toEqual({ success: true });
    expect(send).toHaveBeenCalledWith({
      action: 'applyProxy',
      blockAll: false,
      profile: {
        id: 'p1',
        type: 'socks5',
        host: 'proxy.example.com',
        port: 1080,
        auth: { username: 'alice', password: 'secret' },
        pacUrl: '',
        routingRules: { enabled: true, mode: 'blacklist', domains: ['*.local'] },
      },
    });
  });

  it('applySafariProxy passes blockAll=true when exhausted', async () => {
    const send = vi.fn<Parameters<NativeMessenger>, ReturnType<NativeMessenger>>()
      .mockResolvedValue({ success: true });

    await applySafariProxy(sampleProfile, { blockAll: true }, send);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      action: 'applyProxy',
      blockAll: true,
    }));
  });

  it('applySafariProxy(null) sends disableProxy', async () => {
    const send = vi.fn<Parameters<NativeMessenger>, ReturnType<NativeMessenger>>()
      .mockResolvedValue({ success: true });

    const res = await applySafariProxy(null, undefined, send);
    expect(res).toEqual({ success: true });
    expect(send).toHaveBeenCalledWith({ action: 'disableProxy' });
  });

  it('maps VPN_PERMISSION_REQUIRED to user-facing onboarding error', async () => {
    const send = vi.fn<Parameters<NativeMessenger>, ReturnType<NativeMessenger>>()
      .mockResolvedValue({ success: false, code: 'VPN_PERMISSION_REQUIRED' });

    const res = await applySafariProxy(sampleProfile, undefined, send);
    expect(res).toEqual({
      success: false,
      error: 'Open the Nomada app once to allow the VPN configuration',
    });
  });

  it('detectSafariProxy parses rawPlace via toPlace and rejects realIp leak', async () => {
    const rawPlace = {
      success: true,
      ip: '198.51.100.42',
      country: 'Germany',
      country_code: 'DE',
      city: 'Frankfurt',
      latitude: 50.11,
      longitude: 8.68,
      timezone: { id: 'Europe/Berlin' },
    };
    const send = vi.fn<Parameters<NativeMessenger>, ReturnType<NativeMessenger>>()
      .mockResolvedValue({ success: true, type: 'socks5', rawPlace });

    const ok = await detectSafariProxy(
      { host: 'proxy.example.com', port: 1080, username: 'alice', password: 'secret' },
      '203.0.113.1',
      send,
    );
    expect(ok.success).toBe(true);
    expect(ok.type).toBe('socks5');
    expect(ok.place?.city).toBe('Frankfurt');
    expect(ok.place?.countryCode).toBe('DE');

    const leaked = await detectSafariProxy(
      { host: 'proxy.example.com', port: 1080, username: 'alice', password: 'secret' },
      '198.51.100.42',
      send,
    );
    expect(leaked.success).toBe(false);
  });

  it('detectSafariProxy propagates native error messages', async () => {
    const send = vi.fn<Parameters<NativeMessenger>, ReturnType<NativeMessenger>>()
      .mockResolvedValue({ success: false, error: 'The proxy rejected the username or password.' });

    const res = await detectSafariProxy(
      { host: 'proxy.example.com', port: 1080, username: 'alice', password: 'bad' },
      undefined,
      send,
    );
    expect(res).toEqual({
      success: false,
      error: 'The proxy rejected the username or password.',
    });
  });

  it('getSafariProxyStatus parses native tunnel status', async () => {
    const send = vi.fn<Parameters<NativeMessenger>, ReturnType<NativeMessenger>>()
      .mockResolvedValue({ connected: true, errorCount: 2, lastError: 'refused' });

    const status = await getSafariProxyStatus(send);
    expect(status).toEqual({ connected: true, errorCount: 2, lastError: 'refused' });
    expect(NATIVE_APP_ID).toBe('com.legenki.nomada');
  });

  describe('createTunnelWatch', () => {
    const setup = (status: SafariProxyStatus | null, on = true) => {
      const deps = {
        isOn: vi.fn(async () => on),
        status: vi.fn(async () => status),
        onDown: vi.fn(async () => {}),
        onErrors: vi.fn(),
      };
      return { deps, watch: createTunnelWatch(deps) };
    };

    it('reports a tunnel switched off outside Nomada', async () => {
      const { deps, watch } = setup({ connected: false, errorCount: 3 });
      await watch.check();
      expect(deps.onDown).toHaveBeenCalledTimes(1);
      expect(deps.onErrors).not.toHaveBeenCalled();
    });

    it('reports proxy errors while the tunnel is up', async () => {
      const { deps, watch } = setup({ connected: true, errorCount: 1 });
      await watch.check();
      expect(deps.onErrors).toHaveBeenCalledTimes(1);
      expect(deps.onDown).not.toHaveBeenCalled();
    });

    it('stays quiet when all is well, unknown, or Nomada is off', async () => {
      for (const { deps, watch } of [
        setup({ connected: true, errorCount: 0 }),
        setup(null),
        setup({ connected: false, errorCount: 0 }, false),
      ]) {
        await watch.check();
        expect(deps.onDown).not.toHaveBeenCalled();
        expect(deps.onErrors).not.toHaveBeenCalled();
      }
    });

    it("doesn't mistake a tunnel that is still starting for one that was switched off", async () => {
      const { deps, watch } = setup({ connected: false, errorCount: 0 });
      let started = () => {};
      const change = watch.during(() => new Promise<void>(resolve => { started = resolve; }));
      await watch.check();
      expect(deps.status).not.toHaveBeenCalled();
      started();
      await change;
      expect(deps.onDown).not.toHaveBeenCalled();
    });

    it('ignores an answer from before a change', async () => {
      const { deps, watch } = setup({ connected: true, errorCount: 0 });
      deps.status.mockImplementation(async () => {
        await watch.during(async () => {}); // the user switches proxies meanwhile
        return { connected: false, errorCount: 2 };
      });
      await watch.check();
      expect(deps.onDown).not.toHaveBeenCalled();
      expect(deps.onErrors).not.toHaveBeenCalled();
    });

    it('watches again after a change that failed', async () => {
      const { deps, watch } = setup({ connected: false, errorCount: 0 });
      await expect(watch.during(async () => { throw new Error('no'); })).rejects.toThrow('no');
      await watch.check();
      expect(deps.onDown).toHaveBeenCalledTimes(1);
    });
  });
});
