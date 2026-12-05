/**
 * 页面可见性标记（M2-FE-06 · m2-plan §4.6.2 L-β）：`document.hidden` 时在 <html> 上挂 `data-doc-hidden`，
 * base.css 据此暂停所有 CSS 动画（运行中 span 的 `.pulse`、等你回答的呼吸点、远端在线点等无限动画）；
 * 页面重新可见时移除标记，动画从暂停处继续。
 *
 * - 只读写一个布尔属性，不触发任何 IPC，也不改变布局；多个调用方共享同一个监听（引用计数）。
 * - 与「空闲时不运行动画」互补：空闲时本来就没有带无限动画的元素（.pulse 只挂在 running span 上），
 *   本标记覆盖的是「有活跃 span 但窗口被最小化 / 切到后台」的场景。
 */

import { useEffect } from 'react';

export const DOC_HIDDEN_ATTR = 'data-doc-hidden';

let subscribers = 0;

function apply(): void {
  if (typeof document === 'undefined') return;
  document.documentElement.toggleAttribute(DOC_HIDDEN_ATTR, document.hidden === true);
}

function start(): void {
  subscribers += 1;
  if (subscribers > 1) return;
  apply();
  document.addEventListener('visibilitychange', apply);
}

function stop(): void {
  subscribers = Math.max(0, subscribers - 1);
  if (subscribers > 0) return;
  document.removeEventListener('visibilitychange', apply);
  document.documentElement.removeAttribute(DOC_HIDDEN_ATTR);
}

/** 挂载期间同步 `document.hidden` → `<html data-doc-hidden>`（StrictMode 双挂载安全）。 */
export function usePageVisibilityFlag(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    start();
    return stop;
  }, []);
}
