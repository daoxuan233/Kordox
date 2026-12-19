// M4-M01 平台适配层（w2 §0.2 / §0.3）：
// ① detectPlatformKind 判定表（F4-47）与 getPlatform 记忆化；
// ② 壳平台 fail-closed 负例（插件缺失 / getCapabilities 拒绝 / 握手超时 / contract = 2 / getPlatform() !== 'android' /
//    android-shell 懒块导入失败）、WebAuthn 路径 A / B / none、路径 B JSON 严格校验且合成对象可被既有
//    parseRegistration / parseAssertion 消费、AbortSignal → credentialsCancel、pushEnable pending 后「事件到达 / 30 s 超时」
//    两分支、{endpoint} 包络解包、openRoute 只置 #/inbox、no-distributor / pending 文案、分享双重闸零调用；
// ③ 浏览器平台各项等于现状（navigator.credentials 直通、Web Push、分享模式、存储、生命周期空操作、serviceWorker）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUSH_OUTCOME_TEXT } from '../../src/app/live-ui';
import { toBase64Url } from '../../src/crypto/bytes';
import { assertPasskey, P256_SPKI_PREFIX, registerPasskey } from '../../src/crypto/webauthn';
import { createAndroidShellPlatform } from '../../src/platform/android-shell';
import { createBrowserPlatform } from '../../src/platform/browser';
import { detectPlatformKind, PlatformError } from '../../src/platform/index';
import {
  KORDOX_SHELL_UA_MARKER,
  PLATFORM_HANDSHAKE_TIMEOUT_MS,
  type KordoxPlatform,
  type KordoxPlatformPlugin,
  type NativeCapabilities,
  type PlatformCapabilities,
} from '../../src/platform/types';

// ── 夹具 ─────────────────────────────────────────────────────────────────────────

type Listener = (data?: unknown) => void;

interface FakeBridge {
  readonly plugin: KordoxPlatformPlugin;
  readonly fns: Record<string, ReturnType<typeof vi.fn>>;
  readonly listeners: Map<string, Set<Listener>>;
  emit(event: string, data?: unknown): void;
}

const ENDPOINT = { endpoint: 'https://push.example.com/up/abc', p256dh: 'BPk-key', auth: 'auth-secret' };

function fakeBridge(caps: Partial<NativeCapabilities> = {}, overrides: Record<string, ReturnType<typeof vi.fn>> = {}): FakeBridge {
  const listeners = new Map<string, Set<Listener>>();
  const fns: Record<string, ReturnType<typeof vi.fn>> = {
    getCapabilities: vi.fn(async () => ({
      contract: 1,
      sdkInt: 34,
      webauthn: { path: 'webview' },
      push: { mode: 'unifiedpush' },
      share: true,
      ...caps,
    })),
    credentialsCreate: vi.fn(async () => ({ responseJson: '{}' })),
    credentialsGet: vi.fn(async () => ({ responseJson: '{}' })),
    credentialsCancel: vi.fn(async () => undefined),
    pushEnable: vi.fn(async () => ({ state: 'pending' })),
    pushTakeEndpoint: vi.fn(async () => ({ endpoint: null })),
    pushDisable: vi.fn(async () => ({ state: 'unregistered' })),
    share: vi.fn(async () => ({ shared: true })),
    addListener: vi.fn(async (event: string, listener: Listener) => {
      const set = listeners.get(event) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(event, set);
      return { remove: vi.fn(async () => void set.delete(listener)) };
    }),
    ...overrides,
  };
  return {
    plugin: fns as unknown as KordoxPlatformPlugin,
    fns,
    listeners,
    emit: (event, data) => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(data);
    },
  };
}

/** 原生宿主全局（Capacitor 已注入；navigator 取 jsdom 的，location 独立以便断言路由）。 */
function androidHost(platform = 'android', extra: Record<string, unknown> = {}): typeof globalThis {
  return {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => platform },
    navigator: globalThis.navigator,
    location: { hash: '#/today' },
    ...extra,
  } as unknown as typeof globalThis;
}

const FAIL_CLOSED: PlatformCapabilities = {
  kind: 'android-shell',
  webauthn: { path: 'none', reason: 'bridge-unavailable' },
  push: { mode: 'none', reason: 'bridge-unavailable' },
  share: 'none',
};

async function expectFailClosed(platform: KordoxPlatform, bridge?: FakeBridge): Promise<void> {
  expect(platform.kind).toBe('android-shell');
  expect(platform.capabilities).toEqual(FAIL_CLOSED);
  expect(platform.serviceWorker).toBe(false);
  expect(platform.share.mode).toBe('none');
  await expect(platform.credentials.create({})).rejects.toMatchObject({ name: 'PlatformError', code: 'UNAVAILABLE' });
  await expect(platform.credentials.get({})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  expect(await platform.push.subscribe('vapid-key')).toEqual({ kind: 'unavailable', outcome: 'unsupported' });
  expect(await platform.share.share({ reportState: 'enabled', text: 'x', title: null })).toBe('unavailable');
  if (bridge) {
    for (const name of ['credentialsCreate', 'credentialsGet', 'pushEnable', 'share', 'addListener']) {
      expect(bridge.fns[name], name).not.toHaveBeenCalled();
    }
  }
}

function defineNavigator(name: string, value: unknown): void {
  Object.defineProperty(globalThis.navigator, name, { configurable: true, value });
}

function clearNavigator(...names: string[]): void {
  for (const name of names) delete (globalThis.navigator as unknown as Record<string, unknown>)[name];
}

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('../../src/platform/android-shell');
  vi.resetModules();
  clearNavigator('credentials', 'clipboard', 'share', 'serviceWorker');
});

// ── ① 身份判定 ───────────────────────────────────────────────────────────────────

describe('① detectPlatformKind (F4-47: identity first, plugins never decide it)', () => {
  const host = (capacitor: unknown, userAgent = 'Mozilla/5.0 (Linux; Android 14) Chrome/131'): typeof globalThis =>
    ({ Capacitor: capacitor, navigator: { userAgent } }) as unknown as typeof globalThis;
  /** 读取 Capacitor 即抛错的宿主（按需构造：用例表格式化标题时不得触发 getter）。 */
  const throwingHost = (): typeof globalThis =>
    Object.defineProperty({ navigator: { userAgent: '' } }, 'Capacitor', {
      get() {
        throw new Error('host object exploded');
      },
    }) as unknown as typeof globalThis;

  const CASES: readonly (readonly [string, () => typeof globalThis, 'browser' | 'android-shell'])[] = [
    ['no Capacitor and no UA marker → browser', () => host(undefined), 'browser'],
    [
      'isNativePlatform() = false and getPlatform() = web → browser',
      () => host({ isNativePlatform: () => false, getPlatform: () => 'web' }),
      'browser',
    ],
    [
      'isNativePlatform() = true on any platform (ios) → android-shell',
      () => host({ isNativePlatform: () => true, getPlatform: () => 'ios' }),
      'android-shell',
    ],
    ['getPlatform() = android → android-shell', () => host({ getPlatform: () => 'android' }), 'android-shell'],
    [
      'only the UA marker → android-shell',
      () => host(undefined, `Mozilla/5.0 (Linux; Android 14) ${KORDOX_SHELL_UA_MARKER}`),
      'android-shell',
    ],
    [
      'isNativePlatform() throws → android-shell',
      () =>
        host({
          isNativePlatform: () => {
            throw new Error('bridge');
          },
        }),
      'android-shell',
    ],
    ['reading Capacitor throws → android-shell', throwingHost, 'android-shell'],
    [
      'the host reports Android but Plugins.KordoxPlatform is missing → android-shell',
      () => host({ isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {} }),
      'android-shell',
    ],
  ];

  it.each(CASES.map(([name, make, kind]) => ({ name, make, kind })))('$name', ({ make, kind }) => {
    expect(detectPlatformKind(make())).toBe(kind);
  });

  it('defaults to globalThis (jsdom is a browser) and getPlatform() memoizes one Promise', async () => {
    expect(detectPlatformKind()).toBe('browser');
    vi.resetModules();
    const fresh = await import('../../src/platform/index');
    const first = fresh.getPlatform();
    expect(fresh.getPlatform()).toBe(first);
    expect((await first).kind).toBe('browser');
    expect(fresh.getPlatform()).toBe(first);
  });
});

// ── ② 壳平台 ─────────────────────────────────────────────────────────────────────

describe('② android-shell fails closed whenever the bridge cannot be trusted', () => {
  it('plugin missing', async () => {
    await expectFailClosed(await createAndroidShellPlatform(undefined, androidHost()));
  });

  it('getCapabilities() rejects', async () => {
    const bridge = fakeBridge({}, { getCapabilities: vi.fn(async () => Promise.reject(new Error('BRIDGE'))) });
    await expectFailClosed(await createAndroidShellPlatform(bridge.plugin, androidHost()), bridge);
  });

  it(`getCapabilities() does not answer within PLATFORM_HANDSHAKE_TIMEOUT_MS (${PLATFORM_HANDSHAKE_TIMEOUT_MS} ms)`, async () => {
    vi.useFakeTimers();
    const bridge = fakeBridge({}, { getCapabilities: vi.fn(() => new Promise(() => undefined)) });
    const pending = createAndroidShellPlatform(bridge.plugin, androidHost());
    await vi.advanceTimersByTimeAsync(PLATFORM_HANDSHAKE_TIMEOUT_MS - 1);
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await expectFailClosed(await pending, bridge);
  });

  it('contract = 2', async () => {
    const bridge = fakeBridge({ contract: 2 });
    await expectFailClosed(await createAndroidShellPlatform(bridge.plugin, androidHost()), bridge);
  });

  it("Capacitor.getPlatform() !== 'android'", async () => {
    const bridge = fakeBridge();
    await expectFailClosed(await createAndroidShellPlatform(bridge.plugin, androidHost('ios')), bridge);
  });

  it('getPlatform(): the android-shell lazy chunk fails to load → inline fail-closed platform, never the browser one', async () => {
    const bridge = fakeBridge();
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { KordoxPlatform: bridge.plugin } });
    vi.resetModules();
    vi.doMock('../../src/platform/android-shell', () => {
      throw new Error('Failed to fetch dynamically imported module');
    });
    const fresh = await import('../../src/platform/index');
    await expectFailClosed(await fresh.getPlatform(), bridge);
    expect(bridge.fns.getCapabilities).not.toHaveBeenCalled();
  });

  it('getPlatform(): host reports Android without the plugin → fail-closed (kind stays android-shell)', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {} });
    vi.resetModules();
    const fresh = await import('../../src/platform/index');
    await expectFailClosed(await fresh.getPlatform());
  });

  it('a healthy bridge reports kind android-shell, unifiedpush, native sheet and never a service worker', async () => {
    const bridge = fakeBridge();
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    expect(platform.capabilities).toEqual({
      kind: 'android-shell',
      webauthn: { path: 'webview' },
      push: { mode: 'unifiedpush' },
      share: 'native-sheet',
    });
    expect(platform.serviceWorker).toBe(false);
    expect(bridge.fns.getCapabilities).toHaveBeenCalledTimes(1);
  });
});

// ── ② WebAuthn 路径 ──────────────────────────────────────────────────────────────

const SPKI = new Uint8Array(91);
SPKI.set(P256_SPKI_PREFIX, 0);
SPKI[P256_SPKI_PREFIX.length] = 0x04;
for (let i = P256_SPKI_PREFIX.length + 1; i < SPKI.length; i += 1) SPKI[i] = i;
const RAW_ID = Uint8Array.of(9, 8, 7, 6);
const b64 = (bytes: Uint8Array): string => toBase64Url(bytes);

function registrationJson(patch: Record<string, unknown> = {}, response: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: b64(RAW_ID),
    rawId: b64(RAW_ID),
    type: 'public-key',
    response: {
      clientDataJSON: b64(Uint8Array.of(1, 2, 3)),
      attestationObject: b64(Uint8Array.of(4, 5, 6)),
      publicKey: b64(SPKI),
      publicKeyAlgorithm: -7,
      transports: ['internal', 'hybrid'],
      ...response,
    },
    ...patch,
  });
}

const REGISTRATION_INPUT = {
  rpId: 'pwa-preview.example.com',
  rpName: 'Kordox',
  userId: Uint8Array.of(1, 2, 3, 4),
  userName: 'demo-phone',
  userDisplayName: '我的手机',
  challenge: new Uint8Array(32).fill(7),
};

describe('② WebAuthn path selection on the shell', () => {
  it("path A ('webview') goes straight to navigator.credentials", async () => {
    const credentials = { create: vi.fn(async () => null), get: vi.fn(async () => null) };
    defineNavigator('credentials', credentials);
    const bridge = fakeBridge({ webauthn: { path: 'webview' } });
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    await platform.credentials.get({ publicKey: { challenge: new Uint8Array(32) } });
    expect(credentials.get).toHaveBeenCalledTimes(1);
    expect(bridge.fns.credentialsGet).not.toHaveBeenCalled();
  });

  it("path 'none' keeps the native reason and rejects create / get with UNAVAILABLE", async () => {
    const bridge = fakeBridge({ webauthn: { path: 'none', reason: 'no-device-lock' } });
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    expect(platform.capabilities.webauthn).toEqual({ path: 'none', reason: 'no-device-lock' });
    await expect(platform.credentials.create({})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(bridge.fns.credentialsCreate).not.toHaveBeenCalled();
  });

  it("path B ('credential-manager') round-trips WebAuthn L3 JSON and parseRegistration consumes the synthesized credential", async () => {
    const bridge = fakeBridge({ webauthn: { path: 'credential-manager' } });
    bridge.fns.credentialsCreate.mockResolvedValue({ responseJson: registrationJson() });
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    const registration = await registerPasskey(platform.credentials, REGISTRATION_INPUT);
    expect(registration).toEqual({
      credId: b64(RAW_ID),
      publicKeySpki: b64(SPKI),
      alg: -7,
      transports: ['hybrid', 'internal'],
    });
    const request = JSON.parse((bridge.fns.credentialsCreate.mock.calls[0][0] as { requestJson: string }).requestJson);
    expect(request).toMatchObject({
      rp: { id: 'pwa-preview.example.com', name: 'Kordox' },
      user: { id: b64(REGISTRATION_INPUT.userId), name: 'demo-phone', displayName: '我的手机' },
      challenge: b64(REGISTRATION_INPUT.challenge),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      attestation: 'none',
    });
  });

  it.each([
    ['a missing publicKey', registrationJson({}, { publicKey: undefined })],
    ['a missing clientDataJSON', registrationJson({}, { clientDataJSON: undefined })],
    ['publicKeyAlgorithm = -257', registrationJson({}, { publicKeyAlgorithm: -257 })],
    ["type other than 'public-key'", registrationJson({ type: 'password' })],
    ['a missing rawId', registrationJson({ rawId: undefined })],
    ['transports that are not a string list', registrationJson({}, { transports: 'internal' })],
    ['a response that is not JSON', '{"id":'],
  ])('path B registration with %s → INVALID_RESPONSE', async (_name, responseJson) => {
    const bridge = fakeBridge({ webauthn: { path: 'credential-manager' } });
    bridge.fns.credentialsCreate.mockResolvedValue({ responseJson });
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    const attempt = registerPasskey(platform.credentials, REGISTRATION_INPUT);
    await expect(attempt).rejects.toBeInstanceOf(PlatformError);
    await expect(attempt).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
    expect(bridge.fns.credentialsCreate).toHaveBeenCalledTimes(1);
  });

  it('path B assertion JSON is consumed by the existing assertion parser', async () => {
    const bridge = fakeBridge({ webauthn: { path: 'credential-manager' } });
    const authenticatorData = new Uint8Array(37).fill(5);
    bridge.fns.credentialsGet.mockResolvedValue({
      responseJson: JSON.stringify({
        id: b64(RAW_ID),
        rawId: b64(RAW_ID),
        type: 'public-key',
        response: {
          clientDataJSON: b64(Uint8Array.of(1)),
          authenticatorData: b64(authenticatorData),
          signature: b64(Uint8Array.of(2, 2)),
          userHandle: null,
        },
      }),
    });
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    const nonce = b64(new Uint8Array(32).fill(3));
    const assertion = await assertPasskey(platform.credentials, {
      rpId: 'pwa-preview.example.com',
      challenge: new Uint8Array(32).fill(1),
      credId: b64(RAW_ID),
      nonce,
    });
    expect(assertion).toEqual({
      credId: b64(RAW_ID),
      nonce,
      authenticatorData: b64(authenticatorData),
      clientDataJSON: b64(Uint8Array.of(1)),
      signature: b64(Uint8Array.of(2, 2)),
    });
    const request = JSON.parse((bridge.fns.credentialsGet.mock.calls[0][0] as { requestJson: string }).requestJson);
    expect(request).toMatchObject({
      rpId: 'pwa-preview.example.com',
      userVerification: 'required',
      allowCredentials: [{ type: 'public-key', id: b64(RAW_ID) }],
    });
  });

  it('path B assertion without signature or with type password → INVALID_RESPONSE', async () => {
    for (const body of [
      { id: 'a', rawId: 'a', type: 'public-key', response: { clientDataJSON: 'AQ', authenticatorData: 'AQ', userHandle: null } },
      { id: 'a', rawId: 'a', type: 'password', response: { clientDataJSON: 'AQ', authenticatorData: 'AQ', signature: 'AQ', userHandle: null } },
    ]) {
      const bridge = fakeBridge({ webauthn: { path: 'credential-manager' } });
      bridge.fns.credentialsGet.mockResolvedValue({ responseJson: JSON.stringify(body) });
      const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
      await expect(platform.credentials.get({ publicKey: { challenge: new Uint8Array(32) } })).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    }
  });

  it('path B: an AbortSignal cancels the native ceremony through credentialsCancel', async () => {
    const bridge = fakeBridge({ webauthn: { path: 'credential-manager' } });
    let rejectCall: (error: unknown) => void = () => undefined;
    bridge.fns.credentialsGet.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectCall = reject;
        }),
    );
    bridge.fns.credentialsCancel.mockImplementation(async () => rejectCall({ code: 'CANCELLED', message: 'cancelled' }));
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    const controller = new AbortController();
    const pending = platform.credentials.get({ publicKey: { challenge: new Uint8Array(32) }, signal: controller.signal });
    await vi.waitFor(() => expect(bridge.fns.credentialsGet).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'PlatformError', code: 'CANCELLED' });
    expect(bridge.fns.credentialsCancel).toHaveBeenCalledTimes(1);
  });
});

// ── ② 推送 ──────────────────────────────────────────────────────────────────────

describe('② UnifiedPush adapter', () => {
  const wire = { endpoint: ENDPOINT.endpoint, keys: { p256dh: ENDPOINT.p256dh, auth: ENDPOINT.auth } };

  it('subscribe(null) → no-key without touching the plugin', async () => {
    const bridge = fakeBridge();
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    expect(await platform.push.subscribe(null)).toEqual({ kind: 'unavailable', outcome: 'no-key' });
    expect(bridge.fns.pushEnable).not.toHaveBeenCalled();
  });

  it('pending → the pushEndpoint event arrives → subscription', async () => {
    const bridge = fakeBridge();
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    const pending = platform.push.subscribe('vapid-key');
    await vi.waitFor(() => expect(bridge.listeners.get('pushEndpoint')?.size).toBe(1));
    expect(bridge.fns.pushEnable).toHaveBeenCalledWith({ vapidPublicKey: 'vapid-key' });
    bridge.emit('pushEndpoint', ENDPOINT);
    expect(await pending).toEqual({ kind: 'subscription', subscription: wire });
    await vi.waitFor(() => expect(bridge.listeners.get('pushEndpoint')?.size).toBe(0));
  });

  it('pending → pushTakeEndpoint() already holds the endpoint: the {endpoint} envelope is unwrapped', async () => {
    const bridge = fakeBridge();
    bridge.fns.pushTakeEndpoint.mockResolvedValue({ endpoint: ENDPOINT });
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    expect(await platform.push.subscribe('vapid-key')).toEqual({ kind: 'subscription', subscription: wire });
    expect(await platform.push.current()).toEqual(wire);
    bridge.fns.pushTakeEndpoint.mockResolvedValue({ endpoint: null });
    expect(await platform.push.current()).toBeNull();
  });

  it('pending → nothing within 30 s → pending', async () => {
    vi.useFakeTimers();
    const bridge = fakeBridge();
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    const pending = platform.push.subscribe('vapid-key');
    await vi.advanceTimersByTimeAsync(29_999);
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ kind: 'unavailable', outcome: 'pending' });
  });

  it.each(['no-distributor', 'denied', 'failed'] as const)('pushEnable → %s is passed through', async (state) => {
    const bridge = fakeBridge();
    bridge.fns.pushEnable.mockResolvedValue({ state });
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    expect(await platform.push.subscribe('vapid-key')).toEqual({ kind: 'unavailable', outcome: state });
  });

  it('an endpoint that is not https:// → failed', async () => {
    const bridge = fakeBridge();
    bridge.fns.pushTakeEndpoint.mockResolvedValue({ endpoint: { ...ENDPOINT, endpoint: 'http://push.example.com/x' } });
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    expect(await platform.push.subscribe('vapid-key')).toEqual({ kind: 'unavailable', outcome: 'failed' });
  });

  it('unsubscribe → pushDisable; rotation listeners see only valid endpoints', async () => {
    const bridge = fakeBridge();
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    await platform.push.unsubscribe();
    expect(bridge.fns.pushDisable).toHaveBeenCalledTimes(1);
    const seen: unknown[] = [];
    const stop = platform.push.onSubscriptionChange((subscription) => seen.push(subscription));
    await vi.waitFor(() => expect(bridge.listeners.get('pushEndpoint')?.size).toBe(1));
    bridge.emit('pushEndpoint', ENDPOINT);
    bridge.emit('pushEndpoint', { ...ENDPOINT, endpoint: 'http://insecure.example.com' });
    expect(seen).toEqual([wire]);
    stop();
    await vi.waitFor(() => expect(bridge.listeners.get('pushEndpoint')?.size).toBe(0));
  });

  it('no-distributor / pending have their own wording', () => {
    expect(PUSH_OUTCOME_TEXT['no-distributor']).toBe('推送未启用（未安装 UnifiedPush 分发器）');
    expect(PUSH_OUTCOME_TEXT.pending).toBe('正在等待推送分发器响应');
  });
});

// ── ② 生命周期与分享闸 ──────────────────────────────────────────────────────────────

describe('② lifecycle and the share gate on the shell', () => {
  it('openRoute only ever sets #/inbox; resume reaches onResume listeners', async () => {
    const bridge = fakeBridge();
    const g = androidHost();
    const platform = await createAndroidShellPlatform(bridge.plugin, g);
    const resumed = vi.fn();
    platform.lifecycle.onResume(resumed);
    await vi.waitFor(() => expect(bridge.listeners.get('openRoute')?.size).toBe(1));
    bridge.emit('openRoute', { route: 'settings' });
    expect(g.location.hash).toBe('#/today');
    bridge.emit('openRoute', { route: 'inbox', payload: { project: 'demo-secret' } });
    expect(g.location.hash).toBe('#/inbox');
    await vi.waitFor(() => expect(bridge.listeners.get('resume')?.size).toBe(1));
    bridge.emit('resume');
    expect(resumed).toHaveBeenCalledTimes(1);
  });

  it('closed gate (disabled / null / empty text) and oversized text never reach the plugin or the clipboard', async () => {
    const writeText = vi.fn(async () => undefined);
    defineNavigator('clipboard', { writeText });
    const bridge = fakeBridge();
    const platform = await createAndroidShellPlatform(bridge.plugin, androidHost());
    for (const request of [
      { reportState: 'disabled', text: '战绩摘要', title: null },
      { reportState: 'enabled', text: null, title: null },
      { reportState: 'enabled', text: '', title: null },
    ] as const) {
      expect(await platform.share.share(request)).toBe('disabled');
      expect(await platform.share.copy(request)).toBe('disabled');
    }
    const huge = { reportState: 'enabled', text: '战'.repeat(21_846), title: null } as const;
    expect(new TextEncoder().encode(huge.text).length).toBeGreaterThan(65_536);
    expect(await platform.share.share(huge)).toBe('failed');
    expect(await platform.share.copy(huge)).toBe('failed');
    expect(bridge.fns.share).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(await platform.share.share({ reportState: 'enabled', text: '战绩摘要', title: null })).toBe('shared');
    expect(bridge.fns.share).toHaveBeenCalledWith({ text: '战绩摘要' });
    expect(await platform.share.copy({ reportState: 'enabled', text: '战绩摘要', title: null })).toBe('copied');
    expect(writeText).toHaveBeenCalledWith('战绩摘要');
  });
});

// ── ③ 浏览器平台 ─────────────────────────────────────────────────────────────────

describe('③ browser platform equals the current behaviour', () => {
  beforeEach(() => {
    clearNavigator('credentials', 'clipboard', 'share', 'serviceWorker');
  });

  it('credentials pass straight through to navigator.credentials; missing → none + UNAVAILABLE', async () => {
    const platform = createBrowserPlatform();
    expect(platform.kind).toBe('browser');
    expect(platform.capabilities.webauthn).toEqual({ path: 'none', reason: 'unsupported-runtime' });
    await expect(platform.credentials.get({})).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const credentials = { create: vi.fn(async () => null), get: vi.fn(async () => null) };
    defineNavigator('credentials', credentials);
    expect(platform.capabilities.webauthn).toEqual({ path: 'browser' });
    const options = { publicKey: { challenge: new Uint8Array(32) } };
    await platform.credentials.get(options);
    expect(credentials.get).toHaveBeenCalledWith(options);
  });

  it('push: no service worker → none / unsupported; with one → webpush, permission → subscribe → wire', async () => {
    const platform = createBrowserPlatform();
    expect(platform.capabilities.push).toEqual({ mode: 'none', reason: 'unsupported' });
    expect(await platform.push.subscribe('BPk')).toEqual({ kind: 'unavailable', outcome: 'unsupported' });
    await expect(platform.push.unsubscribe()).resolves.toBeUndefined();
    const subscription = {
      toJSON: () => ({ endpoint: 'https://push.example.com/send/abc', keys: { p256dh: 'BPk-key', auth: 'auth-secret' } }),
      unsubscribe: vi.fn(async () => true),
    };
    let current: typeof subscription | null = null;
    const pushManager = {
      getSubscription: vi.fn(async () => current),
      subscribe: vi.fn(async () => (current = subscription)),
    };
    defineNavigator('serviceWorker', { ready: Promise.resolve({ pushManager }) });
    vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn(async () => 'granted') });
    vi.stubGlobal('PushManager', class FakePushManager {});
    expect(platform.capabilities.push).toEqual({ mode: 'webpush' });
    expect(platform.serviceWorker).toBe(true);
    expect(await platform.push.subscribe(null)).toEqual({ kind: 'unavailable', outcome: 'no-key' });
    expect(await platform.push.subscribe('BPk')).toEqual({
      kind: 'subscription',
      subscription: { endpoint: 'https://push.example.com/send/abc', keys: { p256dh: 'BPk-key', auth: 'auth-secret' } },
    });
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(platform.push.onSubscriptionChange(() => undefined)).toBeTypeOf('function');
    await platform.push.unsubscribe();
    expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('share mode follows navigator.share → clipboard → none; storage and lifecycle are unchanged', async () => {
    const platform = createBrowserPlatform();
    expect(platform.share.mode).toBe('none');
    expect(await platform.share.copy({ reportState: 'enabled', text: 'x', title: null })).toBe('unavailable');
    defineNavigator('clipboard', { writeText: vi.fn(async () => undefined) });
    expect(platform.share.mode).toBe('clipboard');
    const share = vi.fn(async () => undefined);
    defineNavigator('share', share);
    expect(platform.share.mode).toBe('web-share');
    expect(await platform.share.share({ reportState: 'disabled', text: 'x', title: null })).toBe('disabled');
    expect(share).not.toHaveBeenCalled();
    expect(await platform.share.share({ reportState: 'enabled', text: 'x', title: null })).toBe('shared');
    expect(share).toHaveBeenCalledWith({ text: 'x' });
    expect(platform.storage.indexedDB()).toBe(globalThis.indexedDB ?? null);
    const added = vi.spyOn(globalThis, 'addEventListener');
    const off = [platform.lifecycle.onResume(() => undefined), platform.lifecycle.onOpenRoute(() => undefined)];
    expect(added).not.toHaveBeenCalled();
    for (const stop of off) expect(stop()).toBeUndefined();
    expect(platform.serviceWorker).toBe('serviceWorker' in navigator);
  });
});
