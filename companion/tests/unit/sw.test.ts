// @vitest-environment node
// Service Worker：预缓存清单只含应用壳；CCP / 中继 / build-info 等请求一律直通且不写缓存；
// 推送只渲染计数「Kordox：N 项待你处理」；install / activate / fetch / push / notificationclick 走注入环境。

import { describe, expect, it, vi } from 'vitest';
import {
  BUILD_INFO_PATH,
  buildIdFrom,
  decideFetch,
  handleActivate,
  handleInstall,
  installServiceWorker,
  isShellPath,
  loadShellPaths,
  MAX_PUSH_BYTES,
  NOTIFICATION_TAG,
  parseBuildInfo,
  parsePushCount,
  renderPushNotification,
  serveShell,
  shellCacheName,
  shellPrecacheList,
  ShellError,
  type CacheLike,
  type CacheStorageLike,
  type ServiceWorkerScopeLike,
  type SwEnvironment,
} from '../../src/sw';

const SCOPE = 'https://pwa-preview.example.com/app/';
const BUILD_HASH = '0123456789abcdef'.repeat(4);
const BUILD = BUILD_HASH.slice(0, 16);
const SHELL = [
  'index.html',
  'manifest.webmanifest',
  'assets/index-Bx1.js',
  'assets/index-Cq2.css',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

class MemoryCache implements CacheLike {
  readonly entries = new Map<string, string>();
  readonly put = vi.fn();
  async addAll(requests: string[]): Promise<void> {
    for (const url of requests) this.entries.set(url, `cached:${url}`);
  }
  async match(request: string): Promise<Response | undefined> {
    const body = this.entries.get(request);
    return body === undefined ? undefined : new Response(body);
  }
  async keys(): Promise<readonly { url: string }[]> {
    return [...this.entries.keys()].map((url) => ({ url }));
  }
}

class MemoryCacheStorage implements CacheStorageLike {
  readonly stores = new Map<string, MemoryCache>();
  async open(name: string): Promise<MemoryCache> {
    let cache = this.stores.get(name);
    if (!cache) {
      cache = new MemoryCache();
      this.stores.set(name, cache);
    }
    return cache;
  }
  async keys(): Promise<string[]> {
    return [...this.stores.keys()];
  }
  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }
}

function environment(precache: readonly string[] = SHELL, buildHash = BUILD_HASH) {
  const caches = new MemoryCacheStorage();
  const fetch = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(async (input) =>
    input.endsWith(BUILD_INFO_PATH)
      ? new Response(JSON.stringify({ schema: 'kordox.companion-build-info/1', buildHash, precache }))
      : new Response(`network:${input}`),
  );
  const env: SwEnvironment = { scope: SCOPE, build: BUILD, caches, fetch };
  return { env, caches, fetch };
}

describe('shell allow-list', () => {
  it.each(['index.html', 'manifest.webmanifest', 'assets/index-Bx1.js', 'assets/index-Cq2.css', 'icons/icon-192.png'])(
    'accepts %s',
    (path) => expect(isShellPath(path)).toBe(true),
  );

  it.each([
    'sw.js',
    BUILD_INFO_PATH,
    '.vite/manifest.json',
    '.vite/chunk-modules.json',
    'assets/index-Bx1.js.map',
    'assets/sub/chunk.js',
    'assets/../secret.js',
    'icons/icon.svg',
    'rpc',
    'v1/mailbox/AAAAAAAAAAAAAAAAAAAAAA',
    '',
  ])('rejects %s', (path) => expect(isShellPath(path)).toBe(false));

  it('builds a sorted, de-duplicated precache list containing only shell entries', () => {
    const info = parseBuildInfo({ schema: 's', buildHash: BUILD_HASH, precache: [...SHELL, 'index.html'] });
    expect(shellPrecacheList(info)).toEqual([...SHELL].sort());
  });

  it.each([['sw.js'], [BUILD_INFO_PATH], ['.vite/manifest.json'], ['assets/data.json']])(
    'invalidates the whole list when it contains %s',
    (extra) => {
      const info = parseBuildInfo({ buildHash: BUILD_HASH, precache: [...SHELL, extra] });
      expect(() => shellPrecacheList(info)).toThrow(ShellError);
    },
  );

  it('requires index.html and a well-formed build-info', () => {
    expect(() => shellPrecacheList(parseBuildInfo({ buildHash: BUILD_HASH, precache: ['icons/icon-192.png'] }))).toThrow(
      'index.html',
    );
    expect(() => parseBuildInfo({ buildHash: 'abc', precache: [] })).toThrow(ShellError);
    expect(() => parseBuildInfo({ buildHash: BUILD_HASH, precache: [1] })).toThrow(ShellError);
    expect(() => parseBuildInfo(null)).toThrow(ShellError);
  });

  it('derives the cache name from the 16-hex build id in the worker URL', () => {
    expect(buildIdFrom(`${SCOPE}sw.js?build=${BUILD}`)).toBe(BUILD);
    expect(shellCacheName(BUILD)).toBe(`kordox-shell-${BUILD}`);
    expect(() => shellCacheName('')).toThrow(ShellError);
    expect(() => shellCacheName(BUILD.toUpperCase())).toThrow(ShellError);
  });
});

describe('fetch routing', () => {
  const shellPaths = new Set(SHELL);
  const get = (url: string, mode?: string) => ({ url, method: 'GET', mode });

  it('serves shell assets and navigations from the shell cache', () => {
    expect(decideFetch(get(`${SCOPE}assets/index-Bx1.js`), SCOPE, shellPaths)).toEqual({
      kind: 'shell',
      path: 'assets/index-Bx1.js',
    });
    expect(decideFetch(get(SCOPE, 'navigate'), SCOPE, shellPaths)).toEqual({ kind: 'shell', path: 'index.html' });
    expect(decideFetch(get(`${SCOPE}?utm=1#/inbox`, 'navigate'), SCOPE, shellPaths)).toEqual({
      kind: 'shell',
      path: 'index.html',
    });
  });

  it.each([
    ['non-GET', { url: `${SCOPE}assets/index-Bx1.js`, method: 'POST' }],
    ['build-info', get(`${SCOPE}${BUILD_INFO_PATH}`)],
    ['the worker script', get(`${SCOPE}sw.js?build=${BUILD}`)],
    ['an asset outside the precache list', get(`${SCOPE}assets/lazy-Dd3.js`)],
    ['a cross-origin relay URL', get('https://relay.example.com/v1/mailbox/AAAAAAAAAAAAAAAAAAAAAA')],
    ['a same-origin path outside the scope', get('https://pwa-preview.example.com/other/index.html')],
    ['a same-origin API-like path', get(`${SCOPE}rpc`)],
  ])('passes through %s', (_name, request) => {
    expect(decideFetch(request, SCOPE, shellPaths)).toEqual({ kind: 'passthrough' });
  });
});

describe('push rendering (Phase 1 R2: canonical single-count payload only)', () => {
  it.each([
    ['{"n":3}', 'Kordox：3 项待你处理'],
    ['{"n":0}', 'Kordox：0 项待你处理'],
    ['{"n":100}', 'Kordox：99+ 项待你处理'],
  ])('renders %s as a count-only notification', (payload, title) => {
    const rendering = renderPushNotification(payload);
    expect(rendering?.title).toBe(title);
    expect(rendering?.options).toEqual({ tag: NOTIFICATION_TAG, icon: 'icons/icon-192.png', data: {} });
  });

  it.each([
    ['null payload', null],
    ['empty text', ''],
    ['a bare number', '3'],
    ['a bare zero', '0'],
    ['negative count', '{"n":-1}'],
    ['fractional count', '{"n":1.5}'],
    ['string count', '{"n":"3"}'],
    ['unsafe integer count', `{"n":${2 ** 53}}`],
    ['missing count', '{}'],
    ['an array', '[3]'],
    ['an extra project field', '{"n":2,"project":"demo-secret"}'],
    ['an extra route field', '{"n":2,"to":"diff"}'],
    ['invalid JSON', '{n:3}'],
    ['oversized payload', `{"n":1,"pad":"${'x'.repeat(MAX_PUSH_BYTES)}"}`],
  ])('ignores %s silently (no notification at all)', (_name, payload) => {
    expect(parsePushCount(payload)).toBeNull();
    expect(renderPushNotification(payload)).toBeNull();
  });

  it('never surfaces payload content: a payload carrying anything besides the count is rejected outright', () => {
    expect(renderPushNotification('{"n":2,"project":"demo-secret"}')).toBeNull();
    expect(JSON.stringify(renderPushNotification('{"n":2}'))).not.toContain('demo-secret');
  });
});

describe('push rendering (Phase 1 R3 MINOR #10: duplicate keys are refused before JSON.parse folds them)', () => {
  it.each([
    ['a repeated count', '{"n":1,"n":2}'],
    ['an identical repeated count', '{"n":2,"n":2}'],
    ['a string count shadowed by a valid one', '{"n":"secret","n":2}'],
    ['an object count shadowed by a valid one', '{"n":{"project":"demo-secret"},"n":3}'],
    ['a repeated count with whitespace', '{ "n" : 1 , "n" : 2 }'],
    ['an escaped duplicate key', '{"n":1,"\\u006e":2}'],
    ['an escaped key alone', '{"\\u006e":2}'],
  ])('ignores %s silently even though JSON.parse would yield {"n": <count>}', (_name, payload) => {
    const folded = JSON.parse(payload) as { n?: unknown };
    expect(Object.keys(folded)).toEqual(['n']);
    expect(parsePushCount(payload)).toBeNull();
    expect(renderPushNotification(payload)).toBeNull();
  });

  it.each([
    ['surrounding whitespace', ' { "n" : 5 } ', 5],
    ['an exponent that is still a safe integer', '{"n":1e2}', 100],
  ])('still accepts a canonical single member with %s', (_name, payload, count) => {
    expect(parsePushCount(payload)).toBe(count);
  });

  it('the service worker shows no notification for a duplicate-key payload', async () => {
    const shown = vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>(async () => undefined);
    const listeners = new Map<string, (event: unknown) => void>();
    const { caches, fetch } = environment();
    installServiceWorker({
      location: { href: `${SCOPE}sw.js?build=${BUILD}` },
      registration: { scope: SCOPE, showNotification: shown },
      clients: { claim: async () => undefined, openWindow: async () => null },
      caches,
      fetch,
      skipWaiting: async () => undefined,
      addEventListener: (type: string, listener: (event: never) => void) => {
        listeners.set(type, listener as (event: unknown) => void);
      },
    });
    const waits: Promise<unknown>[] = [];
    for (const text of ['{"n":1,"n":2}', '{"n":"secret","n":2}', '{"n":7}']) {
      listeners.get('push')?.({ waitUntil: (promise: Promise<unknown>) => waits.push(promise), data: { text: () => text } });
    }
    await Promise.all(waits);
    expect(shown.mock.calls.map((call) => call[0])).toEqual(['Kordox：7 项待你处理']);
  });
});

describe('install / activate / serve', () => {
  it('fetches build-info without the HTTP cache and precaches only the shell', async () => {
    const { env, caches, fetch } = environment();
    const list = await handleInstall(env);
    expect(list).toEqual([...SHELL].sort());
    expect(fetch).toHaveBeenCalledWith(`${SCOPE}${BUILD_INFO_PATH}`, { cache: 'no-store' });
    expect([...caches.stores.keys()]).toEqual([`kordox-shell-${BUILD}`]);
    const cached = [...(caches.stores.get(`kordox-shell-${BUILD}`)?.entries.keys() ?? [])];
    expect(cached).toEqual([...SHELL].sort().map((path) => `${SCOPE}${path}`));
  });

  it('refuses a build-info that belongs to another build or lists non-shell files', async () => {
    const mismatched = environment(SHELL, 'f'.repeat(64));
    await expect(handleInstall(mismatched.env)).rejects.toThrow('does not match');
    expect(mismatched.caches.stores.size).toBe(0);
    const polluted = environment([...SHELL, 'sw.js']);
    await expect(handleInstall(polluted.env)).rejects.toThrow(ShellError);
    expect(polluted.caches.stores.size).toBe(0);
  });

  it('activate deletes stale shell caches only', async () => {
    const { env, caches } = environment();
    await caches.open('kordox-shell-ffffffffffffffff');
    await caches.open(`kordox-shell-${BUILD}`);
    await caches.open('third-party');
    expect(await handleActivate(env)).toEqual(['kordox-shell-ffffffffffffffff']);
    expect((await caches.keys()).sort()).toEqual([`kordox-shell-${BUILD}`, 'third-party']);
  });

  it('serves cache-first, falls back to network and never writes to the cache', async () => {
    const { env, caches, fetch } = environment();
    await handleInstall(env);
    fetch.mockClear();
    const hit = await serveShell(env, 'assets/index-Bx1.js');
    expect(await hit.text()).toBe(`cached:${SCOPE}assets/index-Bx1.js`);
    expect(fetch).not.toHaveBeenCalled();
    const cache = caches.stores.get(`kordox-shell-${BUILD}`) as MemoryCache;
    cache.entries.delete(`${SCOPE}icons/icon-512.png`);
    const miss = await serveShell(env, 'icons/icon-512.png');
    expect(await miss.text()).toBe(`network:${SCOPE}icons/icon-512.png`);
    expect(cache.put).not.toHaveBeenCalled();
    expect(cache.entries.has(`${SCOPE}icons/icon-512.png`)).toBe(false);
  });

  it('rebuilds the shell index from the cache after a restart, ignoring foreign entries', async () => {
    const { env, caches } = environment();
    await handleInstall(env);
    const cache = caches.stores.get(`kordox-shell-${BUILD}`) as MemoryCache;
    cache.entries.set(`${SCOPE}${BUILD_INFO_PATH}`, 'stray');
    cache.entries.set('https://relay.example.com/x', 'stray');
    expect([...(await loadShellPaths(env))].sort()).toEqual([...SHELL].sort());
  });
});

describe('installServiceWorker (event wiring)', () => {
  function fakeScope() {
    const { caches, fetch } = environment();
    const listeners = new Map<string, (event: unknown) => void>();
    const scope = {
      location: { href: `${SCOPE}sw.js?build=${BUILD}` },
      registration: {
        scope: SCOPE,
        showNotification: vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>(async () => undefined),
      },
      clients: {
        claim: vi.fn(async () => undefined),
        openWindow: vi.fn<(url: string) => Promise<unknown>>(async () => null),
      },
      caches,
      fetch,
      skipWaiting: vi.fn(async () => undefined),
      addEventListener: (type: string, listener: (event: never) => void) => {
        listeners.set(type, listener as (event: unknown) => void);
      },
    } satisfies ServiceWorkerScopeLike;
    const waits: Promise<unknown>[] = [];
    const dispatch = (type: string, event: object): void => {
      const listener = listeners.get(type);
      if (!listener) throw new Error(`no listener for ${type}`);
      listener({ waitUntil: (promise: Promise<unknown>) => waits.push(promise), ...event });
    };
    const settle = async (): Promise<void> => {
      await Promise.all(waits.splice(0));
    };
    return { scope, caches, fetch, listeners, dispatch, settle };
  }

  it('registers exactly the five lifecycle listeners', () => {
    const s = fakeScope();
    installServiceWorker(s.scope);
    expect([...s.listeners.keys()].sort()).toEqual(['activate', 'fetch', 'install', 'notificationclick', 'push']);
  });

  it('installs, activates and then answers only shell requests', async () => {
    const s = fakeScope();
    installServiceWorker(s.scope);
    s.dispatch('install', {});
    await s.settle();
    expect(s.scope.skipWaiting).toHaveBeenCalledTimes(1);
    s.dispatch('activate', {});
    await s.settle();
    expect(s.scope.clients.claim).toHaveBeenCalledTimes(1);

    const responses: Promise<Response>[] = [];
    const fetchEvent = (url: string, method = 'GET', mode?: string) =>
      s.dispatch('fetch', { request: { url, method, mode }, respondWith: (r: Promise<Response>) => responses.push(r) });

    fetchEvent(`${SCOPE}assets/index-Bx1.js`);
    expect(responses).toHaveLength(1);
    expect(await (await responses[0]).text()).toBe(`cached:${SCOPE}assets/index-Bx1.js`);

    fetchEvent(`${SCOPE}${BUILD_INFO_PATH}`);
    fetchEvent(`${SCOPE}rpc`, 'POST');
    fetchEvent('https://relay.example.com/v1/mailbox/AAAAAAAAAAAAAAAAAAAAAA');
    expect(responses).toHaveLength(1);
  });

  it('serves navigations even before the shell index has been reloaded', async () => {
    const s = fakeScope();
    installServiceWorker(s.scope);
    const responses: Promise<Response>[] = [];
    s.dispatch('fetch', {
      request: { url: `${SCOPE}assets/index-Bx1.js`, method: 'GET' },
      respondWith: (r: Promise<Response>) => responses.push(r),
    });
    expect(responses).toHaveLength(0);
    s.dispatch('fetch', {
      request: { url: SCOPE, method: 'GET', mode: 'navigate' },
      respondWith: (r: Promise<Response>) => responses.push(r),
    });
    expect(responses).toHaveLength(1);
    expect(await (await responses[0]).text()).toBe(`network:${SCOPE}`);
  });

  it('shows only canonical count notifications, silently drops every other payload and always opens the inbox', async () => {
    const s = fakeScope();
    installServiceWorker(s.scope);
    s.dispatch('push', { data: { text: () => '{"n":4}' } });
    for (const text of ['3', '{"n":-1}', '{"n":2,"project":"demo-secret"}', '{"n":2,"to":"diff"}', '{n:3}']) {
      s.dispatch('push', { data: { text: () => text } });
    }
    s.dispatch('push', { data: null });
    await s.settle();
    expect(s.scope.registration.showNotification.mock.calls.map((call) => call[0])).toEqual(['Kordox：4 项待你处理']);
    expect(JSON.stringify(s.scope.registration.showNotification.mock.calls)).not.toContain('demo-secret');
    // 推送从不写 Cache Storage：未 install 时任何缓存都没有条目。
    for (const cache of s.caches.stores.values()) expect(cache.entries.size).toBe(0);
    const close = vi.fn();
    // 通知 data 即使被篡改为其他路由，深链也固定为收件箱。
    s.dispatch('notificationclick', { notification: { close, data: { route: 'diff' } } });
    await s.settle();
    expect(close).toHaveBeenCalledTimes(1);
    expect(s.scope.clients.openWindow).toHaveBeenCalledWith(`${SCOPE}#/inbox`);
  });
});
