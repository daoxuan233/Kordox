// 应用入口：挂载应用壳（各交互屏按路由懒加载）、启动 hash 路由、应用主题；
// 生产构建下按构建哈希注册 Service Worker——注册之前同步判定平台身份（detectPlatformKind，F4-47）：Android 壳永不注册
// （不等待 getPlatform()，无竞态），浏览器另需 platform.serviceWorker。启动即取平台（壳内即首屏握手：一次 getCapabilities()）。

import './styles/tokens.css';
import './styles/base.css';
import './styles/screens.css';
import { currentConfig } from './app/config';
import { bootLive } from './app/live';
import { startRouter } from './app/router';
import { applyTheme } from './app/theme';
import { settingsStore } from './app/ui-state';
import { AppShell } from './components/AppShell';
import { detectPlatformKind, getPlatform } from './platform';
import { render } from './ui/runtime';

async function registerServiceWorker(): Promise<void> {
  if (!(await getPlatform()).serviceWorker) return;
  const config = currentConfig();
  const response = await fetch(config.buildInfoUrl, { cache: 'no-store' });
  if (!response.ok) return;
  const info = (await response.json()) as { buildHash?: unknown };
  if (typeof info.buildHash !== 'string' || !/^[0-9a-f]{64}$/.test(info.buildHash)) return;
  const url = `${config.base}sw.js?build=${info.buildHash.slice(0, 16)}`;
  await navigator.serviceWorker.register(url, { scope: config.base });
}

const shell = detectPlatformKind(globalThis) === 'android-shell';
void getPlatform();

const root = document.getElementById('app');
if (root) {
  applyTheme(settingsStore.get().theme);
  startRouter(window);
  render(<AppShell />, root);
}

if (import.meta.env.PROD) {
  if (!shell) {
    registerServiceWorker().catch((error: unknown) => {
      console.warn('service worker registration failed', error);
    });
  }
  // live 运行时为懒块：空闲时按会话票据恢复连接；未配对时保持演示数据。
  bootLive();
}
