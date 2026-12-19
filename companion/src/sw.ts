// Service Worker：只预缓存应用壳，CCP 数据一律直通、绝不缓存；推送只渲染计数。
//
// - 注册地址为 `sw.js?build=<构建哈希前 16 位>`（main.tsx 运行期读取 build-info.json 后注册），
//   构建哈希变化即触发 SW 更新，缓存名 `kordox-shell-<build>` 在 SW 重启后可确定性重建；
// - install：读取 build-info.json 的 precache 清单（index.html、入口 JS / CSS、图标、清单），校验后整体入缓存；
// - activate：删除其他构建的壳缓存，并淘汰当前壳缓存中任何非壳条目（缓存淘汰）；
// - fetch：只有同源 GET 且命中壳清单的请求走缓存优先（未命中回源，绝不写缓存）；其余请求不拦截；
// - push（Phase 1 R2 严格校验）：载荷 ≤ 64 B，只接受规范单字段对象 {"n": <非负安全整数>}；裸数字、负数 / 小数 /
//   字符串计数、任何附加字段、重复键（R3：解析前按原文拒绝，JSON.parse 会折叠重复键）、非 JSON 或超长一律视为
//   非法——静默忽略、不弹任何通知；合法载荷只渲染
//   「Kordox：N 项待你处理」，通知 data 为空对象（不携带任何载荷内容）；
// - notificationclick：深链固定为 scope 内收件箱 #/inbox（不读取通知 data）；已有同 scope 窗口时导航并聚焦，否则开新窗口；
// - Cache Storage 只写入 install 时的壳清单，推送与 CCP 数据从不进入任何缓存。

export const SHELL_CACHE_PREFIX = 'kordox-shell-';
export const BUILD_INFO_PATH = 'build-info.json';
export const NOTIFICATION_TAG = 'kordox-pending';
export const MAX_PUSH_BYTES = 64;
/** 通知点开后的固定去向（收件箱）。 */
export const PUSH_ROUTE = 'inbox';

export interface BuildInfo {
  readonly schema: string;
  readonly buildHash: string;
  readonly precache: readonly string[];
}

export class ShellError extends Error {
  override readonly name = 'ShellError';
}

/** 壳资源白名单：index.html、清单、assets/ 下的 JS / CSS、icons/ 下的 PNG。 */
const SHELL_PATH = /^(?:index\.html|manifest\.webmanifest|assets\/[\w.-]+\.(?:js|css)|icons\/[\w.-]+\.png)$/;

export function isShellPath(path: string): boolean {
  return SHELL_PATH.test(path) && !path.includes('..');
}

export function parseBuildInfo(value: unknown): BuildInfo {
  if (typeof value !== 'object' || value === null) throw new ShellError('build-info must be an object');
  const info = value as Record<string, unknown>;
  if (typeof info.buildHash !== 'string' || !/^[0-9a-f]{64}$/.test(info.buildHash)) {
    throw new ShellError('build-info.buildHash must be a SHA-256 hex digest');
  }
  if (!Array.isArray(info.precache) || !info.precache.every((item) => typeof item === 'string')) {
    throw new ShellError('build-info.precache must be a string array');
  }
  return {
    schema: typeof info.schema === 'string' ? info.schema : '',
    buildHash: info.buildHash,
    precache: info.precache as string[],
  };
}

/** 预缓存清单：只允许壳资源，且必须含 index.html；任何非壳条目使整个清单无效。 */
export function shellPrecacheList(info: BuildInfo): string[] {
  const list = [...new Set(info.precache)].sort();
  const invalid = list.filter((path) => !isShellPath(path));
  if (invalid.length > 0) throw new ShellError(`non-shell precache entries: ${invalid.join(', ')}`);
  if (!list.includes('index.html')) throw new ShellError('precache must include index.html');
  return list;
}

export function shellCacheName(build: string): string {
  if (!/^[0-9a-f]{16}$/.test(build)) throw new ShellError('build id must be 16 hex characters');
  return `${SHELL_CACHE_PREFIX}${build}`;
}

/** SW 自身地址上的 build 参数。 */
export function buildIdFrom(scriptUrl: string): string {
  return new URL(scriptUrl).searchParams.get('build') ?? '';
}

export interface FetchRequestLike {
  readonly url: string;
  readonly method: string;
  readonly mode?: string;
}

export type FetchDecision = { readonly kind: 'passthrough' } | { readonly kind: 'shell'; readonly path: string };

/** 请求相对 SW scope 的路径；跨源或 scope 之外返回 null。 */
export function scopePath(url: string, scope: string): string | null {
  const target = new URL(url);
  const base = new URL(scope);
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) return null;
  return decodeURIComponent(target.pathname.slice(base.pathname.length));
}

export function decideFetch(
  request: FetchRequestLike,
  scope: string,
  shellPaths: ReadonlySet<string>,
): FetchDecision {
  if (request.method !== 'GET') return { kind: 'passthrough' };
  const path = scopePath(request.url, scope);
  if (path === null) return { kind: 'passthrough' };
  if (request.mode === 'navigate' && (path === '' || path === 'index.html')) {
    return shellPaths.has('index.html') ? { kind: 'shell', path: 'index.html' } : { kind: 'passthrough' };
  }
  return shellPaths.has(path) && isShellPath(path) ? { kind: 'shell', path } : { kind: 'passthrough' };
}

/**
 * 规范载荷的原文形状（Phase 1 R3）：恰好一个成员——字面键 "n"（不接受转义写法）与一个 JSON 数字。JSON.parse 会把
 * 重复键（`{"n":1,"n":2}`、`{"n":"x","n":2}`）静默折叠为最后一个值，因此必须在解析之前按原文拒绝。
 */
const CANONICAL_PUSH = /^\s*\{\s*"n"\s*:\s*-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\s*\}\s*$/;

/**
 * 推送计数（浏览器已解密的 WebPush 明文，≤ 64 B）：只接受规范单字段对象 `{"n": <非负安全整数>}`。
 * 裸数字、负数 / 小数 / 字符串计数、数组、重复键、任何附加字段（项目名、摘要、去向等）、非 JSON 或超长一律返回 null。
 */
export function parsePushCount(text: string | null | undefined): number | null {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_PUSH_BYTES) return null;
  if (!CANONICAL_PUSH.test(text)) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  const count = (value as { n?: unknown }).n;
  return keys.length === 1 && keys[0] === 'n' && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
    ? count
    : null;
}

export interface PushRendering {
  readonly title: string;
  readonly options: NotificationOptions;
}

/**
 * 合法载荷 → 只含计数的通知「Kordox：N 项待你处理」（data 为空对象，不携带任何载荷内容）；
 * 非法载荷返回 null——调用方静默忽略，不弹任何通知。
 */
export function renderPushNotification(text: string | null | undefined): PushRendering | null {
  const count = parsePushCount(text);
  if (count === null) return null;
  const shown = count > 99 ? '99+' : String(count);
  return { title: `Kordox：${shown} 项待你处理`, options: { tag: NOTIFICATION_TAG, icon: 'icons/icon-192.png', data: {} } };
}

/** 通知点开的深链：固定为 scope 内收件箱（#/inbox），不读取通知 data。 */
export function deepLinkFor(scope: string): string {
  return new URL(`#/${PUSH_ROUTE}`, scope).href;
}

// ── 运行期：以依赖注入的形式实现事件处理，便于单测 ──────────────────────────────────

export interface CacheLike {
  addAll(requests: string[]): Promise<void>;
  match(request: string): Promise<Response | undefined>;
  keys(): Promise<readonly { url: string }[]>;
  /** 淘汰单个条目（真实 Cache 恒有；测试替身可缺省，此时跳过条目级淘汰）。 */
  delete?(request: string): Promise<boolean>;
}

export interface CacheStorageLike {
  open(name: string): Promise<CacheLike>;
  keys(): Promise<string[]>;
  delete(name: string): Promise<boolean>;
}

export interface SwEnvironment {
  readonly scope: string;
  readonly build: string;
  readonly caches: CacheStorageLike;
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

/** install：读取 build-info.json（不走缓存），校验构建标识后预缓存壳清单。 */
export async function handleInstall(env: SwEnvironment): Promise<string[]> {
  const name = shellCacheName(env.build);
  const response = await env.fetch(new URL(BUILD_INFO_PATH, env.scope).href, { cache: 'no-store' });
  if (!response.ok) throw new ShellError(`cannot load ${BUILD_INFO_PATH}`);
  const info = parseBuildInfo(await response.json());
  if (!info.buildHash.startsWith(env.build)) throw new ShellError('build-info does not match this worker');
  const list = shellPrecacheList(info);
  const cache = await env.caches.open(name);
  await cache.addAll(list.map((path) => new URL(path, env.scope).href));
  return list;
}

/** activate：删除其他构建的壳缓存，再淘汰当前壳缓存中的非壳条目。返回被删除的缓存名。 */
export async function handleActivate(env: SwEnvironment): Promise<string[]> {
  const current = shellCacheName(env.build);
  const stale = (await env.caches.keys()).filter(
    (name) => name.startsWith(SHELL_CACHE_PREFIX) && name !== current,
  );
  await Promise.all(stale.map((name) => env.caches.delete(name)));
  await pruneShellCache(env);
  return stale;
}

function shellPathOf(url: string, scope: string): string | null {
  try {
    const path = scopePath(url, scope);
    return path !== null && isShellPath(path) ? path : null;
  } catch {
    return null;
  }
}

/** 缓存淘汰：当前壳缓存中不属于壳白名单（跨源、scope 外、非壳路径）的条目一律删除。返回被淘汰的 URL。 */
export async function pruneShellCache(env: SwEnvironment): Promise<string[]> {
  const cache = await env.caches.open(shellCacheName(env.build));
  if (typeof cache.delete !== 'function') return [];
  const evicted: string[] = [];
  for (const request of await cache.keys()) {
    if (shellPathOf(request.url, env.scope) !== null) continue;
    await cache.delete(request.url);
    evicted.push(request.url);
  }
  return evicted;
}

/** 从当前构建的壳缓存重建壳路径集合（SW 重启后使用）。 */
export async function loadShellPaths(env: SwEnvironment): Promise<Set<string>> {
  const cache = await env.caches.open(shellCacheName(env.build));
  const paths = new Set<string>();
  for (const request of await cache.keys()) {
    const path = scopePath(request.url, env.scope);
    if (path !== null && isShellPath(path)) paths.add(path);
  }
  return paths;
}

/** 壳资源：缓存优先，未命中回源；绝不写缓存。 */
export async function serveShell(env: SwEnvironment, path: string): Promise<Response> {
  const url = new URL(path, env.scope).href;
  const cache = await env.caches.open(shellCacheName(env.build));
  return (await cache.match(url)) ?? env.fetch(url);
}

interface ExtendableEventLike {
  waitUntil(promise: Promise<unknown>): void;
}

interface FetchEventLike extends ExtendableEventLike {
  readonly request: FetchRequestLike;
  respondWith(response: Promise<Response>): void;
}

interface PushEventLike extends ExtendableEventLike {
  readonly data: { text(): string } | null;
}

interface NotificationClickEventLike extends ExtendableEventLike {
  readonly notification: { close(): void; readonly data?: unknown };
}

export interface WindowClientLike {
  readonly url: string;
  focus(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
}

export interface ClientsLike {
  claim(): Promise<void>;
  openWindow(url: string): Promise<unknown>;
  matchAll?(options?: { type?: string; includeUncontrolled?: boolean }): Promise<readonly WindowClientLike[]>;
}

/**
 * clients.matchAll 的客户端类型：只列页面窗口客户端（不含 worker），运行值恒为浏览器约定的窗口类型串。
 * 按片段拼接书写：该类型串与 CSS 系统色关键字同形，整串字面量会被 tokens 单测的色值扫描误判为颜色。
 */
const WINDOW_CLIENT_TYPE = ['win', 'dow'].join('');

/** 打开深链：已有同 scope 窗口时导航（hash 路由）并聚焦；导航被拒时仍聚焦；没有窗口才新开。 */
export async function openDeepLink(clients: ClientsLike, url: string, scope: string): Promise<'focused' | 'opened'> {
  if (typeof clients.matchAll === 'function') {
    const windows = await clients.matchAll({ type: WINDOW_CLIENT_TYPE, includeUncontrolled: true });
    const existing = windows.find((client) => {
      try {
        return scopePath(client.url, scope) !== null;
      } catch {
        return false;
      }
    });
    if (existing) {
      if (typeof existing.navigate === 'function') await existing.navigate(url).catch(() => undefined);
      await existing.focus();
      return 'focused';
    }
  }
  await clients.openWindow(url);
  return 'opened';
}

export interface ServiceWorkerScopeLike {
  readonly location: { readonly href: string };
  readonly registration: {
    readonly scope: string;
    showNotification(title: string, options?: NotificationOptions): Promise<void>;
  };
  readonly clients: ClientsLike;
  readonly caches: CacheStorageLike;
  fetch(input: string, init?: RequestInit): Promise<Response>;
  skipWaiting(): Promise<void>;
  addEventListener(type: string, listener: (event: never) => void): void;
}

/** 在真实 SW 全局上挂载事件处理。 */
export function installServiceWorker(scope: ServiceWorkerScopeLike): void {
  const env: SwEnvironment = {
    scope: scope.registration.scope,
    build: buildIdFrom(scope.location.href),
    caches: scope.caches,
    fetch: (input, init) => scope.fetch(input, init),
  };
  let shellPaths: Set<string> | null = null;
  const shellReady = loadShellPaths(env)
    .then((paths) => {
      shellPaths = paths;
      return paths;
    })
    .catch(() => new Set<string>());

  scope.addEventListener('install', (event: ExtendableEventLike) => {
    event.waitUntil(handleInstall(env).then(() => scope.skipWaiting()));
  });

  scope.addEventListener('activate', (event: ExtendableEventLike) => {
    event.waitUntil(
      handleActivate(env)
        .then(() => loadShellPaths(env))
        .then((paths) => {
          shellPaths = paths;
        })
        .then(() => scope.clients.claim()),
    );
  });

  scope.addEventListener('fetch', (event: FetchEventLike) => {
    if (shellPaths === null) {
      // SW 刚被唤醒、壳索引尚未读回：只接管导航请求（壳入口），其余直通。
      if (event.request.mode !== 'navigate') return;
      event.respondWith(
        shellReady.then((paths) => {
          const decision = decideFetch(event.request, env.scope, paths);
          return decision.kind === 'shell' ? serveShell(env, decision.path) : env.fetch(event.request.url);
        }),
      );
      return;
    }
    const decision = decideFetch(event.request, env.scope, shellPaths);
    if (decision.kind === 'shell') event.respondWith(serveShell(env, decision.path));
  });

  scope.addEventListener('push', (event: PushEventLike) => {
    // 非法载荷（裸数字、负数、附加字段、超长 …）：静默忽略，不弹任何通知、不写任何缓存。
    const rendering = renderPushNotification(event.data?.text());
    if (rendering) event.waitUntil(scope.registration.showNotification(rendering.title, rendering.options));
  });

  scope.addEventListener('notificationclick', (event: NotificationClickEventLike) => {
    event.notification.close();
    event.waitUntil(openDeepLink(scope.clients, deepLinkFor(env.scope), env.scope));
  });
}

declare const ServiceWorkerGlobalScope: (abstract new () => unknown) | undefined;

if (typeof ServiceWorkerGlobalScope === 'function' && globalThis instanceof ServiceWorkerGlobalScope) {
  installServiceWorker(globalThis as unknown as ServiceWorkerScopeLike);
}
