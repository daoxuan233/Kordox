// companion-shell/capacitor.config.ts —— Capacitor 8.7.1 壳配置（M4-M02；w2 §0.4「壳层装配」、§9 规格 1；S01-D9）。
//
// - appId 只取构建环境 KORDOX_ANDROID_APP_ID；server.hostname 只取构建环境 VITE_COMPANION_RP_ID（与 companion 构建期的
//   rpId 是同一个值，页面源因而是 https://<rpId>，S01 §3.2）。任一未设置即抛错，不内置任何默认值（B-08：自建者使用
//   自己的应用 ID 与 rpId 域名）。
// - 禁明文：androidScheme 固定 'https'，android.allowMixedContent = false；不配置 server.url（不加载远端页面）、
//   server.allowNavigation（外部链接交给系统浏览器）与 server.cleartext。
// - appendUserAgent 'KordoxShell/1' 即 w2 §0.2 的 KORDOX_SHELL_UA_MARKER：页面据此判定 'android-shell'，与插件是否注册无关。
// - 只有类型导入：本文件只由 Capacitor CLI 读取；Web 包（companion/）不引用本文件，也不引用任何 @capacitor/*。

import type { CapacitorConfig } from '@capacitor/cli';

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} must be set for the Android shell build (no built-in default)`);
  }
  return value;
}

const appId = requiredEnvironment('KORDOX_ANDROID_APP_ID');
const rpId = requiredEnvironment('VITE_COMPANION_RP_ID');

if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(appId)) {
  throw new Error(`KORDOX_ANDROID_APP_ID is not a valid application id: ${appId}`);
}

// rpId 必须是裸的小写域名（不含协议、端口或路径，且至少两段）：页面源 https://<rpId> 须能发布 assetlinks.json（S01 §3.6）。
if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(rpId)) {
  throw new Error(`VITE_COMPANION_RP_ID must be a bare lowercase domain name: ${rpId}`);
}

const config: CapacitorConfig = {
  appId,
  appName: 'Kordox',
  webDir: '../target/companion-dist',
  appendUserAgent: 'KordoxShell/1',
  server: {
    androidScheme: 'https',
    hostname: rpId,
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
