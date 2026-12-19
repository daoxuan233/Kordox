// 运行期读取 build-info.json 的构建哈希（设置页展示；Service Worker 注册同口径校验 64 位小写 hex）。

import { currentConfig } from './config';

type FetchLike = (url: string, init?: { cache?: 'no-store' }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

export async function fetchBuildHash(fetchImpl: FetchLike | undefined = globalThis.fetch, url?: string): Promise<string | null> {
  if (typeof fetchImpl !== 'function') return null;
  try {
    const response = await fetchImpl(url ?? currentConfig().buildInfoUrl, { cache: 'no-store' });
    if (!response.ok) return null;
    const info = (await response.json()) as { buildHash?: unknown } | null;
    const hash = info?.buildHash;
    return typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash) ? hash : null;
  } catch {
    return null;
  }
}
