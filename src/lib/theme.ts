/**
 * 主题系统（FE-01 · CP §8.2）：偏好解析、system 媒体查询监听、localStorage 同步镜像、无闪烁应用，
 * 以及 WCAG 2.x 对比度计算（FA-03 单测与预览页共用同一公式）。
 *
 * 启动时序（FA-04：首帧主题 = 持久化设置）：
 *   1. index.html 的内联脚本 `#arr-theme-boot` 在首帧前按「URL `?theme=` → localStorage 镜像 → 默认 dark」
 *      解析偏好；`system` 再按 prefers-color-scheme 解析；写入 <html data-theme / data-theme-pref> 与 color-scheme。
 *   2. main.tsx 在首次渲染前调用 initTheme()：按同一规则读取偏好并接管 system 监听。两步结论一致，不会二次换色。
 *   3. FE-02 / FE-09：settings_get 返回后调用 syncThemeFromSettings(pref)——DB 设置为准，并写回镜像，
 *      保证下一次冷启动的首帧就是该主题。
 *
 * 内联脚本不能 import 本模块：两处的存储键、URL 参数名、默认值与解析规则（trim + 小写，三值白名单）必须保持一致，
 * 修改任一侧时同步另一侧。
 *
 * `?theme=` 是临时覆盖（验证 / Edge headless 截图用）：只影响本次页面，不写镜像；
 * 用户在界面上切换（setThemePreference）才写镜像。Tauri 生产窗口的 URL 不带查询串，因此不受影响。
 */

import { useSyncExternalStore } from 'react';
import type { ThemePreference } from '../ipc/types';

export type { ThemePreference };
export type ResolvedTheme = 'dark' | 'light';

/**
 * 当前偏好的来源：
 * url = `?theme=` 临时覆盖；storage = localStorage 镜像；default = 无镜像时的缺省值；
 * user = 用户在界面上切换；settings = 与 DB 设置对齐。
 */
export type ThemeSource = 'url' | 'storage' | 'default' | 'user' | 'settings';

export const THEME_PREFERENCES = [
  'system',
  'dark',
  'light',
] as const satisfies readonly ThemePreference[];
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'dark';

/** localStorage 镜像键（与 index.html 内联脚本一致）。 */
export const THEME_STORAGE_KEY = 'arrangement-studio:theme';
/** URL 临时覆盖参数（与 index.html 内联脚本、开发态 mock 的 `?theme=` 一致）。 */
export const THEME_QUERY_PARAM = 'theme';
export const SYSTEM_LIGHT_QUERY = '(prefers-color-scheme: light)';

export const THEME_ATTR = 'data-theme';
export const THEME_PREF_ATTR = 'data-theme-pref';
/** 切换瞬间临时挂在根元素上：base.css 据此关闭过渡，避免各元素按各自 transition 时长「分批变色」。 */
export const THEME_SWITCHING_ATTR = 'data-theme-switching';

/* ───────────────────────── 可注入的环境（便于单测） ───────────────────────── */

export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ThemeMediaQueryList {
  readonly matches: boolean;
  addEventListener?(type: 'change', listener: () => void): void;
  removeEventListener?(type: 'change', listener: () => void): void;
  /** 旧版 WebView 的回退 API。 */
  addListener?(listener: () => void): void;
  removeListener?(listener: () => void): void;
}

export type ThemeMatchMedia = (query: string) => ThemeMediaQueryList;

export interface ThemeEnv {
  /** 默认 document.documentElement。 */
  root?: HTMLElement | null;
  /** 默认 window.localStorage；null = 不可用。 */
  storage?: ThemeStorage | null;
  /** 默认 window.matchMedia；null = 不可用（视为系统暗色）。 */
  matchMedia?: ThemeMatchMedia | null;
  /** 默认 window.location.search。 */
  search?: string;
}

function noop(): void {}

function browserStorage(): ThemeStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null; // 受限 WebView / 隐私模式下访问 localStorage 会抛 SecurityError
  }
}

function browserMatchMedia(): ThemeMatchMedia | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  return (query) => window.matchMedia(query);
}

function browserSearch(): string {
  return typeof window === 'undefined' ? '' : window.location.search;
}

function envStorage(env: ThemeEnv): ThemeStorage | null {
  return env.storage === undefined ? browserStorage() : env.storage;
}

function envMatchMedia(env: ThemeEnv): ThemeMatchMedia | null {
  return env.matchMedia === undefined ? browserMatchMedia() : env.matchMedia;
}

function envRoot(env: ThemeEnv): HTMLElement | null {
  if (env.root !== undefined) return env.root;
  return typeof document === 'undefined' ? null : document.documentElement;
}

/* ───────────────────────── 纯函数：解析 ───────────────────────── */

/** 宽松解析：去首尾空白、忽略大小写；只接受 system / dark / light。 */
export function parseThemePreference(raw: unknown): ThemePreference | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return (THEME_PREFERENCES as readonly string[]).includes(value)
    ? (value as ThemePreference)
    : null;
}

export function resolveTheme(preference: ThemePreference, prefersLight: boolean): ResolvedTheme {
  if (preference === 'system') return prefersLight ? 'light' : 'dark';
  return preference;
}

export function readStoredPreference(
  storage: ThemeStorage | null = browserStorage(),
): ThemePreference | null {
  if (!storage) return null;
  try {
    return parseThemePreference(storage.getItem(THEME_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** 写 localStorage 镜像；不可用或写入失败时返回 false（不抛错，不影响界面）。 */
export function writeStoredPreference(
  preference: ThemePreference,
  storage: ThemeStorage | null = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(THEME_STORAGE_KEY, preference);
    return true;
  } catch {
    return false;
  }
}

export function readUrlPreference(search: string = browserSearch()): ThemePreference | null {
  try {
    return parseThemePreference(new URLSearchParams(search).get(THEME_QUERY_PARAM));
  } catch {
    return null;
  }
}

export interface InitialThemePreference {
  preference: ThemePreference;
  source: 'url' | 'storage' | 'default';
}

/** 与 index.html 内联脚本完全相同的判定顺序：URL → 镜像 → 默认 dark。 */
export function resolveInitialPreference(env: ThemeEnv = {}): InitialThemePreference {
  const fromUrl = readUrlPreference(env.search ?? browserSearch());
  if (fromUrl) return { preference: fromUrl, source: 'url' };
  const stored = readStoredPreference(envStorage(env));
  if (stored) return { preference: stored, source: 'storage' };
  return { preference: DEFAULT_THEME_PREFERENCE, source: 'default' };
}

export function systemPrefersLight(
  matchMedia: ThemeMatchMedia | null = browserMatchMedia(),
): boolean {
  if (!matchMedia) return false;
  try {
    return matchMedia(SYSTEM_LIGHT_QUERY).matches;
  } catch {
    return false;
  }
}

/* ───────────────────────── DOM 应用 ───────────────────────── */

/**
 * 把已解析的主题写到根元素（data-theme / data-theme-pref / color-scheme）。
 * 与当前一致时不做任何 DOM 写入（StrictMode / 重复调用安全）；真正换色时临时关闭过渡，整页同一帧切换。
 */
export function applyResolvedTheme(
  theme: ResolvedTheme,
  preference: ThemePreference,
  root: HTMLElement,
): void {
  const current = root.getAttribute(THEME_ATTR);
  if (
    current === theme &&
    root.getAttribute(THEME_PREF_ATTR) === preference &&
    root.style.colorScheme === theme
  ) {
    return;
  }
  const switching = current !== null && current !== theme;
  if (switching) root.setAttribute(THEME_SWITCHING_ATTR, '');
  root.setAttribute(THEME_ATTR, theme);
  root.setAttribute(THEME_PREF_ATTR, preference);
  root.style.colorScheme = theme;
  if (switching) {
    // 强制一次样式计算，让「无过渡」状态下的新颜色先提交，再恢复各元素自身的过渡
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      window.getComputedStyle(root).getPropertyValue('color');
    }
    setTimeout(() => root.removeAttribute(THEME_SWITCHING_ATTR), 0);
  }
}

/* ───────────────────────── 运行期控制器（单例） ───────────────────────── */

export interface ThemeState {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  source: ThemeSource;
  systemPrefersLight: boolean;
}

export interface ThemeBootInfo {
  /** initTheme() 接管前 <html data-theme> 的值，即内联脚本给出的首帧主题（脚本缺失时为 index.html 的静态值）。 */
  firstFrameTheme: string | null;
  /** initTheme() 按同一规则解析出的主题。 */
  initialResolved: ResolvedTheme;
  /** 两者一致 = 首帧之后没有发生换色（FA-04）。 */
  consistent: boolean;
}

interface Controller {
  env: ThemeEnv;
  state: ThemeState;
  boot: ThemeBootInfo;
  stopWatching: () => void;
}

let controller: Controller | null = null;
const listeners = new Set<() => void>();

function computeState(preference: ThemePreference, source: ThemeSource, env: ThemeEnv): ThemeState {
  const prefersLight = systemPrefersLight(envMatchMedia(env));
  return {
    preference,
    source,
    systemPrefersLight: prefersLight,
    resolved: resolveTheme(preference, prefersLight),
  };
}

function sameState(a: ThemeState, b: ThemeState): boolean {
  return (
    a.preference === b.preference &&
    a.resolved === b.resolved &&
    a.source === b.source &&
    a.systemPrefersLight === b.systemPrefersLight
  );
}

function commit(ctl: Controller, next: ThemeState): void {
  const root = envRoot(ctl.env);
  if (root) applyResolvedTheme(next.resolved, next.preference, root);
  if (sameState(ctl.state, next)) return;
  ctl.state = next; // 新对象：useSyncExternalStore 依据引用变化重渲染
  for (const listener of [...listeners]) listener();
}

/** 监听系统配色变化（始终监听：resolved 只在偏好为 system 时随之变化）。 */
function watchSystem(ctl: Controller): () => void {
  const matchMedia = envMatchMedia(ctl.env);
  if (!matchMedia) return noop;
  let query: ThemeMediaQueryList;
  try {
    query = matchMedia(SYSTEM_LIGHT_QUERY);
  } catch {
    return noop;
  }
  const onChange = (): void => {
    if (controller !== ctl) return; // 已被 disposeTheme() 替换
    commit(ctl, computeState(ctl.state.preference, ctl.state.source, ctl.env));
  };
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }
  if (typeof query.addListener === 'function') {
    query.addListener(onChange);
    return () => query.removeListener?.(onChange);
  }
  return noop;
}

function boot(env: ThemeEnv): Controller {
  const { preference, source } = resolveInitialPreference(env);
  const state = computeState(preference, source, env);
  const root = envRoot(env);
  const firstFrameTheme = root ? root.getAttribute(THEME_ATTR) : null;
  const ctl: Controller = {
    env,
    state,
    boot: {
      firstFrameTheme,
      initialResolved: state.resolved,
      consistent: firstFrameTheme === state.resolved,
    },
    stopWatching: noop,
  };
  controller = ctl;
  if (root) applyResolvedTheme(state.resolved, state.preference, root);
  ctl.stopWatching = watchSystem(ctl);
  return ctl;
}

function ensureController(): Controller {
  return controller ?? boot({});
}

/** 初始化（幂等）：读取偏好、应用到根元素并开始监听系统配色。main.tsx 在首次渲染前调用。 */
export function initTheme(env: ThemeEnv = {}): ThemeState {
  return (controller ?? boot(env)).state;
}

export function getThemeState(): ThemeState {
  return ensureController().state;
}

export function getThemeBootInfo(): ThemeBootInfo {
  return ensureController().boot;
}

/** 用户在界面上切换：立即应用并写镜像（下一次冷启动首帧即为该主题）。 */
export function setThemePreference(preference: ThemePreference): void {
  const ctl = ensureController();
  writeStoredPreference(preference, envStorage(ctl.env));
  commit(ctl, computeState(preference, 'user', ctl.env));
}

/**
 * 与 DB 设置对齐（FE-02 / FE-09 在 settings_get / settings_update 之后调用）：DB 为准，写回镜像。
 * 若本次页面由 `?theme=` 临时覆盖（验证 / 截图），只同步镜像，不改变当前显示。
 */
export function syncThemeFromSettings(preference: ThemePreference): void {
  const ctl = ensureController();
  writeStoredPreference(preference, envStorage(ctl.env));
  if (ctl.state.source === 'url') return;
  commit(ctl, computeState(preference, 'settings', ctl.env));
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React 绑定：订阅主题状态（偏好 / 生效主题 / 来源 / 系统配色）。 */
export function useThemeState(): ThemeState {
  return useSyncExternalStore(subscribeTheme, getThemeState, getThemeState);
}

/** 测试隔离 / HMR：停止系统配色监听并清空单例与订阅（不回滚 DOM）。 */
export function disposeTheme(): void {
  controller?.stopWatching();
  controller = null;
  listeners.clear();
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => disposeTheme());
}

/* ───────────────────────── WCAG 2.x 对比度（FA-03） ───────────────────────── */

export type Rgb = readonly [number, number, number];

/** 只接受 3 位或 6 位十六进制颜色（tokens.css 中文本与背景 token 的写法）。 */
const HEX_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

export function parseHexColor(value: string): Rgb | null {
  const match = HEX_COLOR_RE.exec(value.trim());
  if (!match) return null;
  let hex = match[1];
  if (hex.length === 3) {
    hex = hex
      .split('')
      .map((ch) => ch + ch)
      .join('');
  }
  const n = Number.parseInt(hex, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function channelToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x 相对亮度：0.2126 R + 0.7152 G + 0.0722 B（sRGB 线性化后）。 */
export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * channelToLinear(r) + 0.7152 * channelToLinear(g) + 0.0722 * channelToLinear(b);
}

/** 对比度 (L1 + 0.05) / (L2 + 0.05)，L1 为较亮者；取值 1 ~ 21。 */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/** WCAG 2.x AA · 正文（< 18pt 常规 / < 14pt 粗体）。 */
export const WCAG_AA_NORMAL_TEXT = 4.5;

/** D-02 / FA-03 校验的 6 种背景（统一定稿 §9.2）；code = 代码块 / 原始流面板使用的 --bg-inset。 */
export const CONTRAST_BACKGROUNDS = [
  { id: 'page', token: '--bg-base', label: '页面' },
  { id: 'sidebar', token: '--bg-sidebar', label: '侧栏' },
  { id: 'surface', token: '--bg-surface', label: '表层' },
  { id: 'card', token: '--bg-card', label: '卡片' },
  { id: 'elevated', token: '--bg-elevated', label: '浮起' },
  { id: 'code', token: '--bg-inset', label: '代码' },
] as const;

/** FA-03 校验的 3 级文本色。 */
export const CONTRAST_TEXTS = [
  { id: 'primary', token: '--text-primary', label: '主文本' },
  { id: 'secondary', token: '--text-secondary', label: '次级' },
  { id: 'muted', token: '--text-muted', label: '弱化' },
] as const;
