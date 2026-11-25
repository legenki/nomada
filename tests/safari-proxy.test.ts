import { describe, it, expect, vi } from 'vitest';
import type { ProxyProfile } from '../src/types';
import {
  NATIVE_APP_ID,
  applySafariProxy,
  detectSafariProxy,
  getSafariProxyStatus,
  reconcileSafariStatus,
  type NativeMessenger,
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

  it('reconcileSafariStatus detects manual VPN disconnect and errorCount increases', () => {
    expect(reconcileSafariStatus({ connected: false, errorCount: 0 }, 2)).toEqual({
      disconnected: true,
      failed: false,
      nextErrorCount: 0,
    });
    expect(reconcileSafariStatus({ connected: true, errorCount: 3, lastError: 'timeout' }, 1)).toEqual({
      disconnected: false,
      failed: true,
      nextErrorCount: 3,
    });
    expect(reconcileSafariStatus({ connected: true, errorCount: 1 }, 1)).toEqual({
      disconnected: false,
      failed: false,
      nextErrorCount: 1,
    });
    expect(reconcileSafariStatus(null, 1)).toEqual({
      disconnected: false,
      failed: false,
      nextErrorCount: 1,
    });
  });
});
