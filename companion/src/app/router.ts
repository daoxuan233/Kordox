// 约 1 KB 的 hash 路由：语义化 hash（#/today、#/inbox …），不以屏编号作 URL；页面标题为自然中文。

import { createStore, type Store } from './store';

export const ROUTES = [
  { id: 'today', title: '今天' },
  { id: 'compose', title: '下发任务' },
  { id: 'pair', title: '扫码配对' },
  { id: 'inbox', title: '收件箱' },
  { id: 'decision', title: '待拍板' },
  { id: 'budget', title: '熔断与预算' },
  { id: 'boundary', title: '红线边界' },
  { id: 'diff', title: '差异与合入' },
  { id: 'sign', title: '所见即所签' },
  { id: 'evidence', title: '证据与席位' },
  { id: 'resume', title: '抢批与续传' },
  { id: 'settings', title: '设置' },
  { id: 'race', title: '赛马战绩' },
  { id: 'memory', title: '记忆沉淀' },
] as const;

export type RouteId = (typeof ROUTES)[number]['id'];

export const DEFAULT_ROUTE: RouteId = 'today';

const ROUTE_IDS: ReadonlySet<string> = new Set(ROUTES.map((route) => route.id));

export function isRouteId(value: string): value is RouteId {
  return ROUTE_IDS.has(value);
}

/** `#/inbox?x=1` → 'inbox'；未知或缺省 → today。 */
export function parseHash(hash: string): RouteId {
  const id = hash.replace(/^#\/?/, '').split(/[/?]/)[0];
  return isRouteId(id) ? id : DEFAULT_ROUTE;
}

export function hrefFor(id: RouteId): string {
  return `#/${id}`;
}

export function titleFor(id: RouteId): string {
  return ROUTES.find((route) => route.id === id)?.title ?? '';
}

export interface RouteState {
  readonly route: RouteId;
}

export const routeStore: Store<RouteState> = createStore<RouteState>({ route: DEFAULT_ROUTE });

interface HashWindow {
  readonly location: { hash: string };
  addEventListener(type: 'hashchange', listener: () => void): void;
  removeEventListener(type: 'hashchange', listener: () => void): void;
}

/** 绑定 hashchange；返回解绑函数。 */
export function startRouter(win: HashWindow, store: Store<RouteState> = routeStore): () => void {
  const sync = (): void => store.set({ route: parseHash(win.location.hash) });
  sync();
  win.addEventListener('hashchange', sync);
  return () => win.removeEventListener('hashchange', sync);
}

export function navigate(win: HashWindow, id: RouteId): void {
  win.location.hash = hrefFor(id);
}

/**
 * 程序化跳转（滑块确认、签名完成等）：先同步更新路由状态，再写回 hash；
 * 随后的 hashchange 再同步一次时结果相同（幂等），界面不依赖事件到达的时机。
 */
export function go(
  id: RouteId,
  win: { readonly location: { hash: string } } | undefined = globalThis.window,
  store: Store<RouteState> = routeStore,
): void {
  store.set({ route: id });
  if (win && win.location.hash !== hrefFor(id)) win.location.hash = hrefFor(id);
}
