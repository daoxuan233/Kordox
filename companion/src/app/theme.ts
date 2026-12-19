// 主题切换：tokens.css 默认跟随系统配色；根元素 data-theme 显式指定浅色（light）或深色（dark）。

import type { ThemeChoice } from './view';

interface ThemeRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export function applyTheme(choice: ThemeChoice, root: ThemeRoot | undefined = globalThis.document?.documentElement): void {
  if (!root) return;
  if (choice === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
}
