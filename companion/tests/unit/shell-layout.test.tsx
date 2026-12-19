// 应用壳版式回归（真机 Mi 11 Ultra / Android 14 WebView：长页下底部导航随内容滚出视口，无法随时切换标签）：
// - 样式：解析 src/styles/base.css 与 screens.css，锁定 .shell-nav 固定在视口底部（position: fixed + bottom: 0），
//   与 560px 居中内容列等宽对齐、让出左右 / 底部安全区；.shell 以 100dvh（先写 100vh 回退）撑满动态视口并为底栏预留
//   等高留白；聚焦滚动（html scroll-padding-bottom）与诊断叠层（.diag）按同一底栏高度避让；壳的祖先链上不出现会让
//   fixed 改以祖先为包含块（transform / filter / contain …）或把文档滚动改成内层滚动（overflow / height）的声明；
// - 结构：真渲染 AppShell，底部导航是 .shell 的最后一个直接子元素、位于 main.shell-main 之外（不属于滚动内容），
//   诊断叠层排在 main 之前（.diag ~ .shell-main 的避让留白得以命中），挂上真实样式表后底栏的计算样式为 fixed。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeStore } from '../../src/app/router';
import { resetUiState, settingsStore } from '../../src/app/ui-state';
import { AppShell } from '../../src/components/AppShell';

const STYLES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'styles');
const BASE_CSS = readFileSync(join(STYLES, 'base.css'), 'utf8');
const SCREENS_CSS = readFileSync(join(STYLES, 'screens.css'), 'utf8');

interface Declaration {
  readonly name: string;
  readonly value: string;
}

interface CssRule {
  readonly selectors: readonly string[];
  readonly declarations: readonly Declaration[];
}

/** 平铺规则解析：去注释后逐条取「选择器列表 { 声明 }」；声明按出现顺序保留（可断言回退写法的先后），值内空白归一。 */
function rulesOf(css: string): CssRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1].split(',').map((part) => part.trim()),
    declarations: match[2].split(';').flatMap((line) => {
      const colon = line.indexOf(':');
      if (colon < 0) return [];
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).replace(/\s+/g, ' ').trim();
      return name ? [{ name, value }] : [];
    }),
  }));
}

const RULES = [...rulesOf(BASE_CSS), ...rulesOf(SCREENS_CSS)];

/** 命中某选择器的全部声明（按样式表顺序，同名声明各自保留）。 */
function declarationsOf(selector: string): Declaration[] {
  return RULES.filter((rule) => rule.selectors.includes(selector)).flatMap((rule) => rule.declarations);
}

/** 某选择器上某属性的全部取值（按出现顺序）。 */
function valuesOf(selector: string, name: string): string[] {
  return declarationsOf(selector)
    .filter((declaration) => declaration.name === name)
    .map((declaration) => declaration.value);
}

/** 某选择器上某属性的生效取值（后写覆盖先写）。 */
function valueOf(selector: string, name: string): string | undefined {
  const values = valuesOf(selector, name);
  return values[values.length - 1];
}

/** 底栏高度（不含底部安全区）：上内边距 + 导航项触控目标 + 下内边距 + 上边框。 */
const NAV_HEIGHT = 'var(--space-3) + var(--touch-target) + var(--space-4) + 1px';

/** 固定底栏的祖先链（html → body → #app → .shell）。 */
const NAV_ANCESTORS = ['html', 'body', '#app', '.shell'];

/** 会让 position: fixed 改以该祖先为包含块（不再相对视口）的属性。 */
const CONTAINING_BLOCK_TRAPS = ['transform', 'perspective', 'filter', 'backdrop-filter', 'contain', 'container-type', 'will-change'];

/** 会把文档滚动改成内层滚动、或截断移动端顺滑滚动的属性。 */
const SCROLL_TRAPS = ['overflow', 'overflow-x', 'overflow-y', 'height', 'max-height'];

describe('fixed bottom navigation stylesheet', () => {
  it('pins .shell-nav to the bottom of the viewport instead of letting it scroll away with long pages', () => {
    expect(valueOf('.shell-nav', 'position')).toBe('fixed');
    expect(valueOf('.shell-nav', 'bottom')).toBe('0');
    expect(Number(valueOf('.shell-nav', 'z-index'))).toBeGreaterThan(0);
    expect(valueOf('.shell-nav', 'background')).toBe('var(--color-surface)');
    // 全部样式表中只有底栏与诊断叠层是 fixed，且无 sticky：新增浮层须同步考虑与底栏的避让。
    const fixed = RULES.filter((rule) => rule.declarations.some((d) => d.name === 'position' && d.value === 'fixed'));
    expect(fixed.map((rule) => rule.selectors)).toEqual([['.shell-nav'], ['.diag']]);
    expect(RULES.some((rule) => rule.declarations.some((d) => d.name === 'position' && d.value === 'sticky'))).toBe(false);
  });

  it('aligns the fixed bar with the centred 560 px column and the left / right safe areas', () => {
    expect(valueOf('.shell', 'max-width')).toBe('560px');
    expect(valueOf('.shell-nav', 'max-width')).toBe(valueOf('.shell', 'max-width'));
    expect(valueOf('.shell', 'margin')).toBe('0 auto');
    expect(valueOf('.shell-nav', 'margin')).toBe('0 auto');
    // body 以左右安全区内边距收窄内容列；底栏以同样的 left / right 收窄后居中，二者落在同一列。
    expect(valueOf('body', 'padding')).toBe(
      'env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)',
    );
    expect(valueOf('.shell-nav', 'left')).toBe('env(safe-area-inset-left)');
    expect(valueOf('.shell-nav', 'right')).toBe('env(safe-area-inset-right)');
    // 等分四列且列下限为 0：窄屏（≤ 360px）下标签与徽标不撑出横向溢出。
    expect(valueOf('.shell-nav', 'grid-template-columns')).toBe('repeat(4, minmax(0, 1fr))');
  });

  it('keeps nav items clear of the bottom safe area while the bar background reaches the screen edge', () => {
    expect(valueOf('.shell-nav', 'padding')).toBe(
      'var(--space-3) var(--space-4) calc(var(--space-4) + env(safe-area-inset-bottom))',
    );
    expect(valueOf('.shell-nav', 'border-top')).toMatch(/^1px solid var\(--color-[a-z-]+\)$/);
    expect(valueOf('.shell-nav a', 'min-height')).toBe('var(--touch-target)');
  });

  it('fills the dynamic viewport with 100dvh after a 100vh fallback, net of the top / bottom safe areas', () => {
    expect(valuesOf('.shell', 'min-height')).toEqual([
      'calc(100vh - env(safe-area-inset-top) - env(safe-area-inset-bottom))',
      'calc(100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom))',
    ]);
  });

  it('reserves the bar height below the content, for focus scrolling and under the diagnostics overlay', () => {
    // 长页滚到底：.shell 底部留白 = 底栏高度（底部安全区由 body 下内边距承担），最后一张卡片不被底栏遮挡。
    expect(valueOf('.shell', 'padding-bottom')).toBe(`calc(${NAV_HEIGHT})`);
    // 软键盘弹出 / Tab 聚焦：聚焦控件滚到底栏之上。
    expect(valueOf('html', 'scroll-padding-bottom')).toBe(`calc(${NAV_HEIGHT} + env(safe-area-inset-bottom))`);
    // 诊断叠层浮在底栏之上并留出间隙，让出右侧安全区，且不拦截点按。
    expect(valueOf('.diag', 'position')).toBe('fixed');
    expect(valueOf('.diag', 'bottom')).toBe(`calc(${NAV_HEIGHT} + env(safe-area-inset-bottom) + var(--space-2))`);
    expect(valueOf('.diag', 'right')).toBe('calc(var(--space-3) + env(safe-area-inset-right))');
    expect(valueOf('.diag', 'pointer-events')).toBe('none');
    // 叠层开启时页面底部再让出叠层高度，最后一张卡片可滚到叠层之上。
    expect(valueOf('.shell-main', 'padding')).toBe('0 var(--space-4) var(--space-6)');
    expect(valueOf('.diag ~ .shell-main', 'padding-bottom')).toBe('calc(var(--space-6) + var(--touch-target) * 2)');
  });

  it('never gives an ancestor of the bar a containing block or an inner scroller that would unpin it', () => {
    for (const selector of NAV_ANCESTORS) {
      for (const name of [...CONTAINING_BLOCK_TRAPS, ...SCROLL_TRAPS]) {
        expect(valuesOf(selector, name), `${selector} { ${name} }`).toEqual([]);
      }
    }
  });
});

describe('fixed bottom navigation in the rendered shell', () => {
  const LAZY_TIMEOUT = { timeout: 5000 };

  async function renderShell(): Promise<Element> {
    const { container } = render(<AppShell />);
    await waitFor(() => expect(container.querySelector('[data-screen="today"]')).not.toBeNull(), LAZY_TIMEOUT);
    return container;
  }

  beforeEach(() => {
    resetUiState();
    routeStore.set({ route: 'today' });
    window.location.hash = '';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => null })));
  });

  afterEach(() => cleanup());

  it('renders the bottom nav as the last direct child of .shell, outside the scrolling main column', async () => {
    const container = await renderShell();
    const shell = container.querySelector('.shell');
    const nav = container.querySelector('nav.shell-nav');
    expect(shell).not.toBeNull();
    expect(nav?.getAttribute('aria-label')).toBe('主导航');
    expect(nav?.parentElement).toBe(shell);
    expect(shell?.lastElementChild).toBe(nav);
    expect(nav?.closest('.shell-main')).toBeNull();
    expect(container.querySelectorAll('.shell-main nav, .shell-main .shell-nav')).toHaveLength(0);
    expect(nav?.querySelectorAll('a.nav-link')).toHaveLength(4);
  });

  it('places the diagnostics overlay before main so the overlay clearance applies', async () => {
    settingsStore.update((state) => ({ ...state, diagnostics: true }));
    const container = await renderShell();
    const overlay = container.querySelector('aside.diag');
    const main = container.querySelector('main.shell-main');
    expect(overlay?.parentElement).toBe(main?.parentElement);
    expect(main?.matches('.diag ~ .shell-main')).toBe(true);
  });

  it('computes the bar as position: fixed once the real stylesheets are applied', async () => {
    const style = document.createElement('style');
    style.textContent = `${BASE_CSS}\n${SCREENS_CSS}`;
    document.head.append(style);
    try {
      const container = await renderShell();
      const nav = container.querySelector('nav.shell-nav');
      const main = container.querySelector('main.shell-main');
      expect(nav).toBeInstanceOf(HTMLElement);
      expect(main).toBeInstanceOf(HTMLElement);
      if (nav instanceof HTMLElement) expect(getComputedStyle(nav).getPropertyValue('position')).toBe('fixed');
      // 页面内容仍走文档滚动：主列不固定。
      if (main instanceof HTMLElement) expect(getComputedStyle(main).getPropertyValue('position')).not.toBe('fixed');
    } finally {
      style.remove();
    }
  });
});
