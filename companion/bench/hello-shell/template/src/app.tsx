// hello-shell 应用壳：hash 路由 + 3 个占位屏 + 一次 @noble/hashes SHA-256 调用（模拟密码学刚性体积）。
// 首次提交后打冷启动标记 ②；两个标记与差值只写到页面上的 #bench-marks，不外发任何数据。
// 只用 Preact 与 React 19 的交集能力（函数组件、className、useLayoutEffect），两档共用同一份源码。

import { sha256 } from '@noble/hashes/sha2';
import { createStore, useLayoutEffect, useStore } from './runtime';
import { DEFAULT_ROUTE, isRouteId, ROUTES, SCREENS, type RouteId } from './screens';

function parseHash(hash: string): RouteId {
  const id = hash.replace(/^#\/?/, '').split(/[/?]/)[0];
  return isRouteId(id) ? id : DEFAULT_ROUTE;
}

const routeStore = createStore<{ route: RouteId }>({ route: parseHash(window.location.hash) });
window.addEventListener('hashchange', () => routeStore.set({ route: parseHash(window.location.hash) }));

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** 外壳指纹：一次真实的 SHA-256 调用，把哈希实现计入两档体积。 */
const SHELL_DIGEST = toHex(sha256(new TextEncoder().encode('kordox hello-shell'))).slice(0, 16);

let firstCommit: number | null = null;

function reportMarks(entryMark: number): void {
  if (firstCommit !== null) return;
  firstCommit = performance.now();
  performance.mark('hello-shell:first-commit');
  const out = document.getElementById('bench-marks');
  if (out) {
    out.textContent = `入口 ${entryMark.toFixed(1)} ms · 首次提交 ${firstCommit.toFixed(1)} ms · 差值 ${(firstCommit - entryMark).toFixed(1)} ms`;
  }
}

export function App({ entryMark }: { entryMark: number }) {
  const route = useStore(routeStore, (state) => state.route);
  useLayoutEffect(() => reportMarks(entryMark), [entryMark]);
  const Screen = SCREENS[route];
  return (
    <div className="shell">
      <header className="shell-header">
        <h1>{ROUTES.find((item) => item.id === route)?.title}</h1>
        <span className="muted">Kordox 随行</span>
      </header>
      <main className="shell-main">
        <Screen digest={SHELL_DIGEST} />
      </main>
      <nav className="shell-nav" aria-label="主导航">
        {ROUTES.map((item) => (
          <a key={item.id} href={`#/${item.id}`} aria-current={item.id === route ? 'page' : undefined}>
            {item.title}
          </a>
        ))}
      </nav>
    </div>
  );
}
