import type { ActionResult, DetectResult, ProbeTarget, ProxyConfig, ProxyProfile } from '../types';
import { toPlace } from './places';

export const NATIVE_APP_ID = 'com.legenki.nomada';

export type NativeMessenger = (msg: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>;

export interface SafariProxyStatus {
  connected: boolean;
  errorCount: number;
  lastError?: string;
}

const VPN_PERMISSION_ERROR = 'Open the Nomada app once to allow the VPN configuration';

function defaultSend(msg: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(NATIVE_APP_ID, msg, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response as Record<string, unknown> | undefined);
    });
  });
}

function serializeProfile(profile: ProxyProfile): Record<string, unknown> {
  const { type, host, port, auth, pacUrl, routingRules } = profile.config;
  return {
    id: profile.id,
    type,
    host: host.trim(),
    port,
    auth: { username: auth.username, password: auth.password },
    pacUrl: pacUrl.trim(),
    routingRules: {
      enabled: !!routingRules?.enabled,
      mode: routingRules?.mode ?? 'whitelist',
      domains: routingRules?.domains ?? [],
    },
  };
}

export async function applySafariProxy(
  profile: ProxyProfile | null,
  options?: { blockAll?: boolean },
  send: NativeMessenger = defaultSend,
): Promise<ActionResult> {
  try {
    const payload: Record<string, unknown> = profile
      ? { action: 'applyProxy', profile: serializeProfile(profile), blockAll: !!options?.blockAll }
      : { action: 'disableProxy' };
    const response = await send(payload);
    if (!response) return { success: false, error: 'Nomada native helper did not respond' };
    if (response.success === true) return { success: true };
    if (response.code === 'VPN_PERMISSION_REQUIRED') {
      return { success: false, error: VPN_PERMISSION_ERROR };
    }
    return { success: false, error: typeof response.error === 'string' ? response.error : 'Failed to apply Safari proxy' };
  } catch (e) {
    return { success: false, error: (e as Error).message };
  }
}

export async function detectSafariProxy(
  target: ProbeTarget,
  realIp: string | undefined,
  send: NativeMessenger = defaultSend,
): Promise<DetectResult> {
  try {
    const response = await send({
      action: 'detectProxy',
      target: {
        host: target.host.trim(),
        port: target.port,
        username: target.username,
        password: target.password,
      },
    });
    if (!response) return { success: false, error: 'Nomada native helper did not respond' };
    if (response.success !== true) {
      return {
        success: false,
        error: typeof response.error === 'string' ? response.error : "Couldn't detect proxy type",
      };
    }
    const type = response.type as Exclude<ProxyConfig['type'], 'pac'> | undefined;
    const baseLanguage = typeof navigator !== 'undefined' && navigator.language
      ? navigator.language.split('-')[0]
      : 'en';
    const place = toPlace(response.rawPlace as Parameters<typeof toPlace>[0], baseLanguage);
    if (!type || !place || (realIp && place.ip === realIp)) {
      return { success: false, error: "Couldn't verify proxy exit location" };
    }
    return { success: true, type, place };
  } catch (e) {
    return { success: false, error: (e as Error).message };
  }
}

export async function getSafariProxyStatus(
  send: NativeMessenger = defaultSend,
): Promise<SafariProxyStatus | null> {
  try {
    const response = await send({ action: 'getStatus' });
    if (!response || typeof response.connected !== 'boolean') return null;
    return {
      connected: response.connected,
      errorCount: typeof response.errorCount === 'number' ? response.errorCount : 0,
      lastError: typeof response.lastError === 'string' ? response.lastError : undefined,
    };
  } catch {
    return null;
  }
}

export function reconcileSafariStatus(
  status: SafariProxyStatus | null,
  lastErrorCount: number,
): { disconnected: boolean; failed: boolean; nextErrorCount: number } {
  if (!status) return { disconnected: false, failed: false, nextErrorCount: lastErrorCount };
  if (!status.connected) return { disconnected: true, failed: false, nextErrorCount: 0 };
  const failed = status.errorCount > lastErrorCount;
  return { disconnected: false, failed, nextErrorCount: status.errorCount };
}
