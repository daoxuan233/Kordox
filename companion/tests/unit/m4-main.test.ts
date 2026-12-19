// M4-M01 ②：经 main.tsx 的真实启动路径实测 Service Worker 注册（F4-47）——
// - 原生宿主已报告 Android（插件缺失 / 仅 UA 标记）：detectPlatformKind 在注册之前同步判定为 'android-shell'，
//   navigator.serviceWorker.register 调用 0 次（不等待 getPlatform()，无竞态），平台为 fail-closed；
// - 浏览器对照：生产构建下按构建哈希注册恰好 1 次（零行为变化）。
// 每个用例 vi.resetModules() 后重新导入 main.tsx（平台记忆化随之重置）；bootLive 以替身代替（不启动 live 运行时）。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as LiveModule from '../../src/app/live';
import { KORDOX_SHELL_UA_MARKER } from '../../src/platform/types';

const BUILD_HASH = 'a'.repeat(64);

interface Started {
  readonly register: ReturnType<typeof vi.fn>;
  readonly fetch: ReturnType<typeof vi.fn>;
  readonly bootLive: ReturnType<typeof vi.fn>;
}

async function startMain(): Promise<Started> {
  const bootLive = vi.fn();
  vi.doMock('../../src/app/live', async (importOriginal) => ({
    ...(await importOriginal<typeof LiveModule>()),
    bootLive,
  }));
  const register = vi.fn(async () => ({}));
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { register, ready: new Promise(() => undefined) },
  });
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ buildHash: BUILD_HASH }) }));
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('PROD', true);
  await import('../../src/main');
  return { register, fetch, bootLive };
}

/** 让启动路径上的全部微任务与一轮宏任务走完（registerServiceWorker 只有 await 链，无定时器）。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.doUnmock('../../src/app/live');
  delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
});

describe('② main.tsx never registers a service worker inside the Android shell', () => {
  it('host reports Android while Plugins.KordoxPlatform is missing: register spy 0 calls, fail-closed platform', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {} });
    const started = await startMain();
    await settle();
    expect(started.register).toHaveBeenCalledTimes(0);
    expect(started.fetch).toHaveBeenCalledTimes(0);
    expect(started.bootLive).toHaveBeenCalledTimes(1);
    const { getPlatform } = await import('../../src/platform');
    const platform = await getPlatform();
    expect(platform.kind).toBe('android-shell');
    expect(platform.serviceWorker).toBe(false);
    expect(platform.capabilities).toEqual({
      kind: 'android-shell',
      webauthn: { path: 'none', reason: 'bridge-unavailable' },
      push: { mode: 'none', reason: 'bridge-unavailable' },
      share: 'none',
    });
  });

  it('only the UA marker identifies the shell: register spy 0 calls', async () => {
    const userAgent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(`Mozilla/5.0 ${KORDOX_SHELL_UA_MARKER}`);
    const started = await startMain();
    await settle();
    expect(started.register).toHaveBeenCalledTimes(0);
    userAgent.mockRestore();
  });

  it('a plugin that answers with the wrong contract still never registers', async () => {
    const plugin = {
      getCapabilities: vi.fn(async () => ({ contract: 2, sdkInt: 34, webauthn: { path: 'webview' }, push: { mode: 'none' }, share: true })),
      addListener: vi.fn(async () => ({ remove: async () => undefined })),
    };
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: { KordoxPlatform: plugin } });
    const started = await startMain();
    await settle();
    expect(started.register).toHaveBeenCalledTimes(0);
    // 首屏握手：启动即经 getPlatform() 调用一次 getCapabilities()。
    expect(plugin.getCapabilities).toHaveBeenCalledTimes(1);
  });

  it('browser control: the production build registers sw.js exactly once with the build hash', async () => {
    const started = await startMain();
    await vi.waitFor(() => expect(started.register).toHaveBeenCalledTimes(1));
    const [url, options] = started.register.mock.calls[0] as [string, { scope: string }];
    expect(url).toContain(`sw.js?build=${BUILD_HASH.slice(0, 16)}`);
    expect(options.scope).toBeTypeOf('string');
  });
});
