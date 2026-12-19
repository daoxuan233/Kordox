// 平台适配层入口（w2 §0.3）：
// - detectPlatformKind：身份判定是同步纯函数，只看原生宿主标记（Capacitor.isNativePlatform() / getPlatform() === 'android' /
//   UA 含 KORDOX_SHELL_UA_MARKER），插件是否存在不参与；读取或调用抛错一律按 'android-shell'（fail-closed，F4-47）；
// - getPlatform：记忆化的同一 Promise；'browser' → 静态 browser.ts；'android-shell' → 动态 import('./android-shell')（懒块）
//   以注入的 Capacitor.Plugins.KordoxPlatform 构造；懒块加载或构造失败 → 随入口静态打包的 fail-closed 平台，绝不回退浏览器；
// - 本模块与 browser.ts 进入入口块（入口增量 ≤ 1,000 B）；不 import 任何 @capacitor/*。

import { createBrowserPlatform } from './browser';
import { failClosedPlatform } from './common';
import { KORDOX_SHELL_UA_MARKER, type CapacitorGlobalLike, type KordoxPlatform, type PlatformKind } from './types';

export { PlatformError } from './common';

type CapacitorHost = { readonly Capacitor?: CapacitorGlobalLike };

export function detectPlatformKind(g: typeof globalThis = globalThis): PlatformKind {
  try {
    const capacitor = (g as CapacitorHost).Capacitor;
    return capacitor?.isNativePlatform?.() === true ||
      capacitor?.getPlatform?.() === 'android' ||
      String(g.navigator?.userAgent ?? '').includes(KORDOX_SHELL_UA_MARKER)
      ? 'android-shell'
      : 'browser';
  } catch {
    return 'android-shell';
  }
}

let platform: Promise<KordoxPlatform> | null = null;

export function getPlatform(): Promise<KordoxPlatform> {
  platform ??=
    detectPlatformKind(globalThis) === 'browser'
      ? Promise.resolve(createBrowserPlatform())
      : import('./android-shell')
          .then((shell) => shell.createAndroidShellPlatform((globalThis as CapacitorHost).Capacitor?.Plugins?.KordoxPlatform))
          .catch(failClosedPlatform);
  return platform;
}
