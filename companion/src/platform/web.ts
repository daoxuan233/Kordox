// 浏览器 Web 能力的懒加载实现（不进入口块；由 browser.ts / app/live-ui.ts 动态 import()，android-shell.ts 静态复用）：
// - Web Push：由原 app/live-ui.ts 原样搬入的 browserPushEnvironment 与订阅 / 退订逻辑（零行为变化；退订沿用
//   PUSH_UNSUBSCRIBE_TIMEOUT_MS 限时，未能确认即以 PlatformError 拒绝，不静默假成功）；
// - 分享 / 复制的实际执行（navigator.share / navigator.clipboard.writeText）：调用方必须先过 common.ts 的 shareGate
//   （关闭态在入口块内即返回 'disabled'，根本不会加载本模块，零外发）。

import { noop, PlatformError, PUSH_UNSUBSCRIBE_TIMEOUT_MS } from './common';
import type { PushAdapter, PushSubscriptionWire, ShareOutcome, ShareRequest } from './types';

interface PushManagerLike {
  getSubscription(): Promise<BrowserPushSubscriptionLike | null>;
  subscribe(options: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer }): Promise<BrowserPushSubscriptionLike>;
}

interface BrowserPushSubscriptionLike {
  toJSON(): { endpoint?: string; keys?: Record<string, string> };
  unsubscribe(): Promise<boolean>;
}

export interface PushEnvironment {
  readonly ready: () => Promise<{ readonly pushManager: PushManagerLike }>;
  readonly permission: () => Promise<NotificationPermission>;
}

export function browserPushEnvironment(): PushEnvironment | null {
  const container = globalThis.navigator?.serviceWorker as
    | { ready: Promise<{ pushManager: PushManagerLike }> }
    | undefined;
  const notification = (globalThis as { Notification?: typeof Notification }).Notification;
  if (!container || !notification || !('PushManager' in globalThis)) return null;
  return {
    ready: () => container.ready,
    permission: async () => (notification.permission === 'granted' ? 'granted' : notification.requestPermission()),
  };
}

function base64UrlBytes(text: string): ArrayBuffer {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '=');
  const binary = globalThis.atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** 订阅 → 线类型 PushSubscription（endpoint 必须为 https:，keys 必须齐全）。 */
export function pushSubscriptionWire(json: { endpoint?: string; keys?: Record<string, string> }): PushSubscriptionWire | null {
  const { endpoint, keys } = json;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) return null;
  if (!keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/**
 * Web Push 适配：env 每次调用时求值（与原实现按调用取 browserPushEnvironment() 同口径）。
 * subscribe：通知权限 → SW 就绪 → 复用已有订阅，否则只用电脑下发的推送公钥订阅；unsubscribe：限时退订。
 */
export function webPushAdapter(env: () => PushEnvironment | null): PushAdapter {
  return {
    async subscribe(applicationServerKey) {
      const current = env();
      if (!current) return { kind: 'unavailable', outcome: 'unsupported' };
      if ((await current.permission()) !== 'granted') return { kind: 'unavailable', outcome: 'denied' };
      const { pushManager } = await current.ready();
      let subscription = await pushManager.getSubscription();
      if (!subscription) {
        if (!applicationServerKey) return { kind: 'unavailable', outcome: 'no-key' };
        subscription = await pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlBytes(applicationServerKey),
        });
      }
      const wire = pushSubscriptionWire(subscription.toJSON());
      return wire ? { kind: 'subscription', subscription: wire } : { kind: 'unavailable', outcome: 'failed' };
    },
    async current() {
      const current = env();
      const subscription = current ? await (await current.ready()).pushManager.getSubscription() : null;
      return subscription ? pushSubscriptionWire(subscription.toJSON()) : null;
    },
    unsubscribe() {
      const current = env();
      if (!current) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const fail = (): void => reject(new PlatformError('INTERNAL', 'push unsubscribe was not confirmed'));
        const timer = globalThis.setTimeout(fail, PUSH_UNSUBSCRIBE_TIMEOUT_MS);
        (async () => {
          const subscription = await (await current.ready()).pushManager.getSubscription();
          return subscription ? (await subscription.unsubscribe()) !== false : true;
        })()
          .then((done) => (done ? resolve() : fail()), fail)
          .finally(() => globalThis.clearTimeout(timer));
      });
    },
    onSubscriptionChange: () => noop,
  };
}

/** 浏览器平台的 Web Push 端口（按调用求值浏览器环境）。 */
export const webPush: PushAdapter = webPushAdapter(browserPushEnvironment);

/** 复制（闸已通过）：经 navigator.clipboard.writeText 原样写入。 */
export async function clipboardCopy(request: ShareRequest): Promise<ShareOutcome> {
  const clipboard = globalThis.navigator?.clipboard;
  if (typeof clipboard?.writeText !== 'function') return 'unavailable';
  try {
    await clipboard.writeText(request.text as string);
    return 'copied';
  } catch {
    return 'failed';
  }
}

/** 系统分享（闸已通过）：navigator.share 不可用时退回复制；用户取消 → 'dismissed'。 */
export async function webShare(request: ShareRequest): Promise<ShareOutcome> {
  const navigator = globalThis.navigator;
  if (typeof navigator?.share !== 'function') return clipboardCopy(request);
  const text = request.text as string;
  try {
    await navigator.share(request.title === null ? { text } : { text, title: request.title });
    return 'shared';
  } catch (error) {
    return (error as { name?: unknown } | null)?.name === 'AbortError' ? 'dismissed' : 'failed';
  }
}
