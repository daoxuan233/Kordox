// 浏览器 PWA 平台（w2 §0.3）：现状行为的原样封装（零行为变化）。
// - credentials = navigator.credentials（不存在 → path 'none' / 'unsupported-runtime'，create / get 以 UNAVAILABLE 拒绝）；
// - push = 原 live-ui.ts 的 Web Push 逻辑（实现在懒块 web.ts；无 SW / Notification / PushManager → mode 'none' /
//   'unsupported'；onSubscriptionChange 空操作）；
// - share.mode：navigator.share 为函数 → 'web-share'，否则有 clipboard.writeText → 'clipboard'，否则 'none'；双重闸在本块内
//   先行（关闭态不加载 web.ts、不触达任何 Web API）；
// - storage.indexedDB() = globalThis.indexedDB ?? null；lifecycle 两者空操作（不注册任何监听）；
// - serviceWorker = 'serviceWorker' in navigator。capabilities / share.mode / serviceWorker 按访问时的环境求值。

import { loadWeb as web, noop, shareGate, storageAdapter, unavailable } from './common';
import type { KordoxPlatform, PlatformCapabilities, ShareMode, ShareOutcome, ShareRequest } from './types';

const nav = (): Navigator | undefined => globalThis.navigator;

function shareMode(): ShareMode {
  const navigator = nav();
  if (typeof navigator?.share === 'function') return 'web-share';
  return typeof navigator?.clipboard?.writeText === 'function' ? 'clipboard' : 'none';
}

export function createBrowserPlatform(): KordoxPlatform {
  const off = (): (() => void) => noop;
  return {
    kind: 'browser',
    get capabilities(): PlatformCapabilities {
      const navigator = nav();
      return {
        kind: 'browser',
        webauthn: navigator?.credentials ? { path: 'browser' } : { path: 'none', reason: 'unsupported-runtime' },
        // 与原 browserPushEnvironment() 同一判定：SW 容器、Notification 与 PushManager 三者齐备。
        push:
          navigator?.serviceWorker && (globalThis as { Notification?: unknown }).Notification && 'PushManager' in globalThis
            ? { mode: 'webpush' }
            : { mode: 'none', reason: 'unsupported' },
        share: shareMode(),
      };
    },
    credentials: {
      create: (options) => nav()?.credentials?.create(options) ?? unavailable(),
      get: (options) => nav()?.credentials?.get(options) ?? unavailable(),
    },
    push: {
      subscribe: async (key) => (await web()).webPush.subscribe(key),
      current: async () => (await web()).webPush.current(),
      unsubscribe: async () => (await web()).webPush.unsubscribe(),
      onSubscriptionChange: off,
    },
    share: {
      get mode() {
        return shareMode();
      },
      share: async (request: ShareRequest): Promise<ShareOutcome> => shareGate(request) ?? (await web()).webShare(request),
      copy: async (request: ShareRequest): Promise<ShareOutcome> => shareGate(request) ?? (await web()).clipboardCopy(request),
    },
    storage: storageAdapter(),
    lifecycle: { onResume: off, onOpenRoute: off },
    get serviceWorker() {
      const navigator = nav();
      return navigator !== undefined && 'serviceWorker' in navigator;
    },
  };
}
