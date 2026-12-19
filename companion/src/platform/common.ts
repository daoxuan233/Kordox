// 平台适配层入口块内的共用件（不属 §0.3 三个公开模块的公开面，只被 platform/** 与 app/live-ui.ts 引用）：
// - PlatformError（index.ts 原样再导出）、分享 / 复制双重闸（D-05：关闭态在入口块内即返回，不加载任何 Web 能力模块）、
//   存储适配、推送退订限时常量；
// - fail-closed 平台（F4-47）：kind 仍为 'android-shell'，webauthn / push / share 全不可用、serviceWorker = false。它随入口
//   块静态打包，android-shell 懒块加载失败时由 index.ts 直接返回，绝不回退浏览器实现。
// Web Push 与 navigator.share / clipboard 的实际执行在懒块 web.ts 中（入口增量预算 ≤ 1,000 B，w2 §0.3）。

import type { KordoxPlatform, PlatformErrorCode, ShareOutcome, ShareRequest, StorageAdapter } from './types';

export class PlatformError extends Error {
  override readonly name = 'PlatformError';
  constructor(
    readonly code: PlatformErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

export const noop = (): void => undefined;

/** 懒块 web.ts 的唯一加载点（browser.ts 与 app/live-ui.ts 共用，入口块内只此一处动态 import()）。 */
export const loadWeb = () => import('./web');

export const unavailable = (): Promise<never> => Promise.reject(new PlatformError('UNAVAILABLE'));

/** 本机推送退订的等待上限：到点即按「未能确认退订」处理，绝不无限等待（沿用现状）。 */
export const PUSH_UNSUBSCRIBE_TIMEOUT_MS = 800;

/**
 * 双重闸：reportState 非 'enabled' 或没有文本 → 'disabled'；UTF-8 超过 65,536 B → 'failed'（不截断、不改写）；通过返回 null。
 * 闸在触达 navigator.share / navigator.clipboard / 原生插件之前执行（关闭态零外发）。
 */
export function shareGate(request: ShareRequest): ShareOutcome | null {
  if (request.reportState !== 'enabled' || !request.text) return 'disabled';
  return new TextEncoder().encode(request.text).length > 65_536 ? 'failed' : null;
}

/** 存储：indexedDB() 是 KeyStore.open 的唯一工厂来源；persist() 只在调用方显式调用时执行。 */
export function storageAdapter(): StorageAdapter {
  return {
    indexedDB: () => globalThis.indexedDB ?? null,
    async persist() {
      try {
        return (await globalThis.navigator.storage.persist()) ? 'persisted' : 'best-effort';
      } catch {
        return 'unavailable';
      }
    },
  };
}

/** 壳内插件缺失 / 握手失败 / 超时 / 契约不符 / 懒块加载失败时的平台：一切原生能力不可用，绝不注册 SW。 */
export function failClosedPlatform(): KordoxPlatform {
  const reason = 'bridge-unavailable';
  const off = (): (() => void) => noop;
  const gated = async (request: ShareRequest): Promise<ShareOutcome> => shareGate(request) ?? 'unavailable';
  return {
    kind: 'android-shell',
    capabilities: { kind: 'android-shell', webauthn: { path: 'none', reason }, push: { mode: 'none', reason }, share: 'none' },
    credentials: { create: unavailable, get: unavailable },
    push: {
      subscribe: async () => ({ kind: 'unavailable', outcome: 'unsupported' }),
      current: async () => null,
      // 桥不可用时无法确认原生侧已退订：如实拒绝，不静默假成功。
      unsubscribe: () => Promise.reject(new PlatformError('BRIDGE_UNAVAILABLE')),
      onSubscriptionChange: off,
    },
    share: { mode: 'none', share: gated, copy: gated },
    storage: storageAdapter(),
    lifecycle: { onResume: off, onOpenRoute: off },
    serviceWorker: false,
  };
}
