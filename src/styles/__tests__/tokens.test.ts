/// <reference types="node" />
/**
 * FE-01 单测（src/styles/tokens.css · src/lib/theme.ts · index.html 首帧内联脚本）
 *
 * ① FA-02：暗 / 亮两套主题块键集合完全相同，只含颜色类 token；字体栈与布局尺寸只在共享 :root。
 * ② FA-03 / D-02：按 WCAG 2.x 相对亮度公式计算 --text-primary / --text-secondary / --text-muted 对
 *    6 种背景（page / sidebar / surface / card / elevated / code）的对比度，全部 ≥ 4.5:1；muted 保持色相。
 * ③ 主题偏好 system / dark / light：解析、媒体查询监听、localStorage 镜像、换色无过渡，
 *    以及 index.html 内联脚本与 theme.ts 的判定逐项一致（FA-04 无闪烁的前提）。
 *
 * FA-01：本文件不得出现颜色字面量——颜色一律写成 RGB 元组，或从 tokens.css 读取。
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTRAST_BACKGROUNDS,
  CONTRAST_TEXTS,
  DEFAULT_THEME_PREFERENCE,
  THEME_ATTR,
  THEME_PREF_ATTR,
  THEME_STORAGE_KEY,
  THEME_SWITCHING_ATTR,
  WCAG_AA_NORMAL_TEXT,
  contrastRatio,
  disposeTheme,
  getThemeBootInfo,
  getThemeState,
  initTheme,
  parseHexColor,
  parseThemePreference,
  readStoredPreference,
  relativeLuminance,
  resolveInitialPreference,
  resolveTheme,
  setThemePreference,
  subscribeTheme,
  syncThemeFromSettings,
  writeStoredPreference,
  type Rgb,
  type ThemeMatchMedia,
  type ThemeStorage,
} from '../../lib/theme';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8');

/* ───────────── tokens.css 解析 ───────────── */

interface CssBlock {
  selectors: string[];
  decls: Map<string, string>;
  duplicates: string[];
}

function parseCss(css: string): CssBlock[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => {
    const decls = new Map<string, string>();
    const duplicates: string[] = [];
    for (const raw of m[2].split(';')) {
      if (raw.trim() === '') continue;
      const colon = raw.indexOf(':');
      const name = (colon === -1 ? raw : raw.slice(0, colon)).trim();
      if (decls.has(name)) duplicates.push(name);
      decls.set(name, colon === -1 ? '' : raw.slice(colon + 1).trim());
    }
    const selectors = m[1]
      .split(',')
      .map((s) => s.trim().replace(/'/g, '"'))
      .filter(Boolean);
    return { selectors, decls, duplicates };
  });
}

const BLOCKS = parseCss(read('src/styles/tokens.css'));
const DARK_SEL = '[data-theme="dark"]';
const LIGHT_SEL = '[data-theme="light"]';
const EMPTY: CssBlock = { selectors: [], decls: new Map(), duplicates: [] };
const SHAREDS = BLOCKS.filter((b) => b.selectors.join() === ':root');
const DARKS = BLOCKS.filter((b) => b.selectors.includes(DARK_SEL));
const LIGHTS = BLOCKS.filter((b) => b.selectors.includes(LIGHT_SEL));
const SHARED = SHAREDS[0] ?? EMPTY;
const DARK = DARKS[0] ?? EMPTY;
const LIGHT = LIGHTS[0] ?? EMPTY;

const customKeys = (block: CssBlock): string[] =>
  [...block.decls.keys()].filter((key) => key.startsWith('--')).sort();

/** 尺寸 / 字体类 token：按名称或「纯长度」取值识别。 */
const SIZE_NAME_RE =
  /^--(?:font|size|space|spacing|radius|gap|pad|topbar|sidebar|drawer)(?:-|$)|-(?:w|h|width|height|size|radius|gap|gutter|pad|padding|margin|spacing|space|font)$/;
const LENGTH_RE = /^-?(?:\d+|\d*\.\d+)(?:px|rem|em|vh|vw|vmin|vmax|ch|ex|pt|%)$/;
const COLOR_LITERAL_RE = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/i;

describe('① FA-02 · tokens.css：双主题只切换颜色', () => {
  it('恰好 3 个规则块：共享 :root → 暗色（默认，同时匹配 :root）→ 亮色；块内无重复声明', () => {
    expect(BLOCKS).toHaveLength(3);
    expect([SHAREDS.length, DARKS.length, LIGHTS.length]).toEqual([1, 1, 1]);
    expect(DARK.selectors).toEqual([':root', DARK_SEL]);
    expect(LIGHT.selectors).toEqual([LIGHT_SEL]);
    // 两个主题块特异性相同（0,1,0）：亮色块必须写在后面，才能在 <html data-theme="light"> 上生效
    expect(BLOCKS.indexOf(LIGHT)).toBeGreaterThan(BLOCKS.indexOf(DARK));
    expect(BLOCKS.flatMap((b) => b.duplicates)).toEqual([]);
  });

  it('暗 / 亮两套键集合完全相同', () => {
    expect(customKeys(LIGHT)).toEqual(customKeys(DARK));
    expect(customKeys(DARK).length).toBeGreaterThanOrEqual(47);
  });

  it('主题块不含尺寸 / 字体类属性；非自定义属性只有 color-scheme', () => {
    for (const [block, scheme] of [
      [DARK, 'dark'],
      [LIGHT, 'light'],
    ] as const) {
      const offenders = [...block.decls]
        .filter(([name, value]) =>
          name.startsWith('--')
            ? SIZE_NAME_RE.test(name) || LENGTH_RE.test(value)
            : name !== 'color-scheme',
        )
        .map(([name, value]) => `${name}: ${value}`);
      expect(offenders).toEqual([]);
      expect(block.decls.get('color-scheme')).toBe(scheme);
    }
  });

  it('共享 :root 只放与主题无关的 token（字体栈 + 布局尺寸），不含颜色字面量', () => {
    expect(customKeys(SHARED)).toEqual([
      '--drawer-w',
      '--font-mono',
      '--font-sans',
      '--sidebar-w',
      '--topbar-h',
    ]);
    expect(SHARED.decls.get('--topbar-h')).toBe('48px');
    expect(SHARED.decls.get('--sidebar-w')).toBe('272px');
    expect(SHARED.decls.get('--drawer-w')).toBe('396px');
    expect(SHARED.decls.get('--font-sans')).toMatch(
      /^"IBM Plex Sans",.*"HarmonyOS Sans SC".*"Microsoft YaHei"/,
    );
    expect(SHARED.decls.get('--font-mono')).toMatch(/^"IBM Plex Mono",/);
    expect([...SHARED.decls.values()].filter((value) => COLOR_LITERAL_RE.test(value))).toEqual([]);
  });

  it('E-12 事件形状 token 在两套主题中都是 hex 颜色', () => {
    const EV = ['--ev-file', '--ev-skill', '--ev-mcp', '--ev-tool', '--ev-approval', '--ev-subtask', '--ev-stroke'];
    const missing = [DARK, LIGHT].flatMap((block) =>
      EV.filter((token) => parseHexColor(block.decls.get(token) ?? '') === null).map(
        (token) => `${block.selectors.join()} ${token}`,
      ),
    );
    expect(missing).toEqual([]);
  });

  it('所有 var(--x) 引用在对应主题下都有定义', () => {
    for (const block of [DARK, LIGHT]) {
      const defined = new Set([...customKeys(SHARED), ...customKeys(block)]);
      const missing = [...block.decls.values()]
        .flatMap((value) => [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((m) => m[1]))
        .filter((name) => !defined.has(name));
      expect(missing).toEqual([]);
    }
  });
});

/* ───────────── ② FA-03 / D-02 ───────────── */

function color(block: CssBlock, token: string): Rgb {
  const rgb = parseHexColor(block.decls.get(token) ?? '');
  if (!rgb) throw new Error(`${token} 必须是 3 / 6 位 hex（当前：${block.decls.get(token) ?? '未定义'}）`);
  return rgb;
}

/** HSL 色相（度）。 */
function hue([r, g, b]: Rgb): number {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return h * 60;
}

const THEMES: ReadonlyArray<{ id: 'dark' | 'light'; block: CssBlock; prototypeMuted: Rgb }> = [
  { id: 'dark', block: DARK, prototypeMuted: [0x70, 0x6d, 0x66] },
  { id: 'light', block: LIGHT, prototypeMuted: [0x8a, 0x84, 0x78] },
];
describe('② FA-03 · D-02 文本对比度（WCAG 2.x）', () => {
  it('公式自检：黑 / 白 = 21；灰 118 / 白 ≈ 4.54；灰 119 / 白 ≈ 4.48', () => {
    const white: Rgb = [255, 255, 255];
    const black: Rgb = [0, 0, 0];
    expect(relativeLuminance(white)).toBeCloseTo(1, 10);
    expect(contrastRatio(black, white)).toBeCloseTo(21, 10);
    expect(contrastRatio(white, black)).toBe(contrastRatio(black, white));
    expect(contrastRatio([118, 118, 118], white)).toBeCloseTo(4.54, 2);
    expect(contrastRatio([119, 119, 119], white)).toBeCloseTo(4.48, 2);
  });

  it('校验集合：3 级文本 × 6 种背景（code = --bg-inset）', () => {
    expect(CONTRAST_TEXTS.map((t) => t.token)).toEqual(['--text-primary', '--text-secondary', '--text-muted']);
    expect(CONTRAST_BACKGROUNDS.map((b) => b.id)).toEqual(['page', 'sidebar', 'surface', 'card', 'elevated', 'code']);
  });

  it.each(THEMES)('$id：3 级文本 × 6 种背景全部 ≥ 4.5:1', ({ id, block }) => {
    const rows: string[] = [];
    const failures: string[] = [];
    for (const text of CONTRAST_TEXTS) {
      const fg = color(block, text.token);
      const cells = CONTRAST_BACKGROUNDS.map((bg) => {
        const ratio = contrastRatio(fg, color(block, bg.token));
        if (ratio < WCAG_AA_NORMAL_TEXT) failures.push(`${text.token} / ${bg.token} = ${ratio.toFixed(3)}`);
        return `${bg.id} ${ratio.toFixed(2)}`;
      });
      rows.push(`${text.token} ${block.decls.get(text.token)}：${cells.join(' · ')}`);
    }
    console.info(`[FA-03] ${id}\n  ${rows.join('\n  ')}`);
    expect(failures).toEqual([]);
  });

  it.each(THEMES)('$id：--text-muted 保持 prototype 色相（D-02），且原值确实未达标', ({ block, prototypeMuted }) => {
    const muted = color(block, '--text-muted');
    const worst = (fg: Rgb): number =>
      Math.min(...CONTRAST_BACKGROUNDS.map((bg) => contrastRatio(fg, color(block, bg.token))));
    // 等比缩放后取整到 8 位通道会带来 < 2° 的 HSL 色相量化误差
    expect(Math.abs(hue(muted) - hue(prototypeMuted))).toBeLessThanOrEqual(2);
    expect(worst(prototypeMuted)).toBeLessThan(WCAG_AA_NORMAL_TEXT);
    expect(worst(muted)).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
  });
});

/* ───────────── ③ 主题偏好 ───────────── */

function memoryStorage(initial: Record<string, string> = {}): ThemeStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

const stored = (value: string) => memoryStorage({ [THEME_STORAGE_KEY]: value });

/** 模拟受限 WebView：访问 localStorage 抛 SecurityError / 配额错误。 */
const brokenStorage: ThemeStorage = {
  getItem: () => {
    throw new Error('SecurityError');
  },
  setItem: () => {
    throw new Error('QuotaExceededError');
  },
};

/** 可控的 (prefers-color-scheme: light) 媒体查询。 */
function fakeSystem(prefersLight: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: prefersLight,
    addEventListener: (_type: 'change', listener: () => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: 'change', listener: () => void) => {
      listeners.delete(listener);
    },
  };
  const matchMedia: ThemeMatchMedia = () => query;
  return {
    matchMedia,
    listeners,
    set(next: boolean) {
      query.matches = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

let root: HTMLElement = document.createElement('div');

beforeEach(() => {
  disposeTheme();
  root = document.createElement('div');
});

afterEach(() => {
  disposeTheme();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  const html = document.documentElement;
  for (const attr of [THEME_ATTR, THEME_PREF_ATTR, THEME_SWITCHING_ATTR]) html.removeAttribute(attr);
  html.removeAttribute('style');
});
describe('③ 主题偏好：system / dark / light', () => {
  it('parseThemePreference：三值白名单，忽略大小写与首尾空白', () => {
    expect(parseThemePreference(' Light ')).toBe('light');
    expect(parseThemePreference('SYSTEM')).toBe('system');
    expect(parseThemePreference('dark')).toBe('dark');
    for (const bad of ['', 'auto', 'neon', null, undefined, 1, {}]) expect(parseThemePreference(bad)).toBeNull();
  });

  it('resolveTheme：system 跟随系统配色，dark / light 固定', () => {
    expect(resolveTheme('system', true)).toBe('light');
    expect(resolveTheme('system', false)).toBe('dark');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('light', false)).toBe('light');
  });

  it('初始偏好优先级：URL ?theme= → localStorage 镜像 → 默认 dark', () => {
    expect(DEFAULT_THEME_PREFERENCE).toBe('dark');
    expect(resolveInitialPreference({ search: '?theme=light', storage: stored('dark') })).toEqual({ preference: 'light', source: 'url' });
    expect(resolveInitialPreference({ search: '?stage=chat&theme=SYSTEM', storage: null })).toEqual({ preference: 'system', source: 'url' });
    expect(resolveInitialPreference({ search: '?theme=neon', storage: stored('system') })).toEqual({ preference: 'system', source: 'storage' });
    expect(resolveInitialPreference({ search: '', storage: stored('bogus') })).toEqual({ preference: 'dark', source: 'default' });
    expect(resolveInitialPreference({ search: '', storage: null })).toEqual({ preference: 'dark', source: 'default' });
  });

  it('localStorage 不可用（SecurityError / 配额错误）时不抛错，回落默认 dark', () => {
    expect(readStoredPreference(brokenStorage)).toBeNull();
    expect(readStoredPreference(null)).toBeNull();
    expect(writeStoredPreference('light', brokenStorage)).toBe(false);
    expect(initTheme({ root, storage: brokenStorage, matchMedia: null, search: '' })).toEqual({
      preference: 'dark',
      resolved: 'dark',
      source: 'default',
      systemPrefersLight: false,
    });
    expect(() => setThemePreference('light')).not.toThrow();
    expect(root.getAttribute(THEME_ATTR)).toBe('light');
  });

  it('system：按媒体查询解析；系统配色变化时实时切换并通知订阅者', () => {
    const system = fakeSystem(true);
    const state = initTheme({ root, storage: stored('system'), matchMedia: system.matchMedia, search: '' });
    expect(state).toEqual({ preference: 'system', resolved: 'light', source: 'storage', systemPrefersLight: true });
    expect(root.getAttribute(THEME_ATTR)).toBe('light');
    expect(root.getAttribute(THEME_PREF_ATTR)).toBe('system');
    expect(root.style.colorScheme).toBe('light');

    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);
    system.set(false);
    expect(getThemeState()).toMatchObject({ preference: 'system', resolved: 'dark', systemPrefersLight: false });
    expect(root.getAttribute(THEME_ATTR)).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    system.set(true);
    expect(root.getAttribute(THEME_ATTR)).toBe('light');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('dark / light 不随系统变化；用户切换写镜像；?theme= 临时覆盖不被设置对齐改写', () => {
    const system = fakeSystem(true);
    const storage = memoryStorage();
    root.setAttribute(THEME_ATTR, 'dark'); // 模拟内联脚本已写好的首帧主题
    const state = initTheme({ root, storage, matchMedia: system.matchMedia, search: '?theme=dark' });
    expect(state).toMatchObject({ preference: 'dark', resolved: 'dark', source: 'url' });
    expect(getThemeBootInfo()).toEqual({ firstFrameTheme: 'dark', initialResolved: 'dark', consistent: true });
    expect(storage.data.size).toBe(0);

    syncThemeFromSettings('light');
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('light');
    expect(getThemeState()).toMatchObject({ preference: 'dark', source: 'url' });
    expect(root.getAttribute(THEME_ATTR)).toBe('dark');

    setThemePreference('light');
    expect(getThemeState()).toMatchObject({ preference: 'light', resolved: 'light', source: 'user' });
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('light');
    system.set(false);
    expect(root.getAttribute(THEME_ATTR)).toBe('light');

    syncThemeFromSettings('dark');
    expect(getThemeState()).toMatchObject({ preference: 'dark', resolved: 'dark', source: 'settings' });
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('换色瞬间挂 data-theme-switching 关闭过渡，下一任务移除；同值切换为空操作', async () => {
    initTheme({ root, storage: memoryStorage(), matchMedia: null, search: '' });
    expect(root.getAttribute(THEME_ATTR)).toBe('dark');
    expect(root.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false);
    setThemePreference('light');
    expect(root.getAttribute(THEME_ATTR)).toBe('light');
    expect(root.hasAttribute(THEME_SWITCHING_ATTR)).toBe(true);
    await new Promise<void>((done) => setTimeout(() => done(), 0));
    expect(root.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false);
    setThemePreference('light');
    expect(root.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false);
  });

  it('initTheme 幂等：重复调用不重新引导、只注册一个系统监听；disposeTheme 解除监听', () => {
    const system = fakeSystem(false);
    initTheme({ root, storage: memoryStorage(), matchMedia: system.matchMedia, search: '' });
    const again = initTheme({ root: document.createElement('div'), storage: stored('light'), matchMedia: system.matchMedia, search: '' });
    expect(again.preference).toBe('dark');
    expect(system.listeners.size).toBe(1);
    disposeTheme();
    expect(system.listeners.size).toBe(0);
  });
});
describe('FA-04 · index.html 首帧内联脚本与 theme.ts 判定一致', () => {
  const html = read('index.html');
  const bootScript = /<script id="arr-theme-boot">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';

  it('内联脚本位于 <head>、早于模块入口；存储键与静态默认主题一致', () => {
    const at = html.indexOf('id="arr-theme-boot"');
    expect(bootScript.trim()).not.toBe('');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(html.indexOf('</head>'));
    expect(at).toBeLessThan(html.indexOf('/src/main.tsx'));
    expect(bootScript).toContain(`'${THEME_STORAGE_KEY}'`);
    expect(html).toMatch(new RegExp(`<html[^>]*\\s${THEME_ATTR}="${DEFAULT_THEME_PREFERENCE}"`));
  });

  it('URL × 镜像 × 系统配色共 60 种组合：首帧 data-theme / data-theme-pref 与 theme.ts 一致', () => {
    const runBoot = new Function(bootScript) as () => void;
    const el = document.documentElement;
    const mismatches: string[] = [];
    let cases = 0;
    for (const search of ['', '?theme=light', '?theme=DARK', '?theme=%20system%20', '?theme=neon', '?stage=chat&theme=light']) {
      for (const value of [null, 'dark', 'light', 'system', 'bogus']) {
        for (const prefersLight of [false, true]) {
          window.history.replaceState(null, '', `/${search}`);
          window.localStorage.clear();
          if (value !== null) window.localStorage.setItem(THEME_STORAGE_KEY, value);
          vi.stubGlobal('matchMedia', fakeSystem(prefersLight).matchMedia);
          el.removeAttribute(THEME_ATTR);
          el.removeAttribute(THEME_PREF_ATTR);
          runBoot();
          const { preference } = resolveInitialPreference({ search: window.location.search, storage: window.localStorage });
          const want = `${resolveTheme(preference, prefersLight)}/${preference}`;
          const got = `${el.getAttribute(THEME_ATTR)}/${el.getAttribute(THEME_PREF_ATTR)}`;
          if (got !== want) {
            mismatches.push(`${search || '(无)'} · 镜像=${value} · 系统亮=${prefersLight}：脚本 ${got} ≠ theme.ts ${want}`);
          }
          cases += 1;
        }
      }
    }
    expect(mismatches).toEqual([]);
    expect(cases).toBe(60);
  });
});
