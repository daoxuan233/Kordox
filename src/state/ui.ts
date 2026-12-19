/**
 * 壳层 UI 状态（FE-02 · CP §8.1 的 `ui` store）：当前视图、侧栏开合、右侧抽屉、模态。
 *
 * 初始值（模块加载时同步计算，首帧即正确，不等 IPC）：
 *   - 视图：URL `?stage=` → 缺省 chat。
 *   - 侧栏：URL `?sidebar=` → localStorage 镜像 → 缺省展开。DB 设置在 boot 后经 hydrateFromSettings 对齐
 *     （DB 为准并回写镜像；URL 覆盖与用户在本次会话中的显式操作优先，不被覆盖）。
 *   - 抽屉：URL `?drawer=` → 缺省关闭。
 *   - 抽屉宽度（FE-06）：localStorage 镜像 → 缺省 400px；boot 后与 DB 设置 drawerWidth 对齐（夹在 300–680）。
 *     与侧栏同一套约定：首帧取镜像（无闪烁），DB 为准并回写镜像；用户在本次会话中拖拽 / 键盘调过宽度后不再被 DB 覆盖。
 *
 * 本 store 只保存状态，不做任何副作用；URL / localStorage / settings_update 的同步由 persistence.ts 订阅完成，
 * 依据 *Source 字段判断变化是否来自用户（只有用户的显式操作才写回 DB）。
 */

import { create } from 'zustand';
import type { DevUiHints, Settings, UiView } from '../ipc/types';
import {
  DRAWER_PARAM,
  SIDEBAR_PARAM,
  STAGE_PARAM,
  parseDrawerParam,
  parseSidebarParam,
  readSearchParam,
  viewForStage,
} from './url';

export const UI_VIEWS = ['chat', 'board', 'canvas'] as const satisfies readonly UiView[];

export const BUILTIN_DRAWER_PANELS = ['artifact', 'files', 'audit', 'showcase'] as const;
export type BuiltinDrawerPanel = (typeof BUILTIN_DRAWER_PANELS)[number];
export type DrawerPanel = string;

export function isBuiltinDrawerPanel(panel: string): panel is BuiltinDrawerPanel {
  return BUILTIN_DRAWER_PANELS.some((item) => item === panel);
}

/**
 * V1.1 M0：开发者模式抽屉（运行诊断 · Toast 示例 · 壳层组件样例 · 隔离引用运维 · 底层 JSON / SHA-256 / 命令预览）。
 * 由壳层经 drawerRegistry 注册为懒加载面板（DeveloperPanel 独立 chunk，不进入入口 JS）。
 */
export const DEVELOPER_DRAWER_PANEL = 'developer';
export type ModalId = 'nodes';

/**
 * M1-F05 · 一次性「定位到席位小节」请求（顶栏模型独立性胶囊的「更换审查席位」建议入口发起）。
 * 由画布侧消费一次即清空：可编辑的自定义模板 → 流程编辑器选中节点并聚焦席位小节；内置模板或无可编辑目标 →
 * 按节点对应的角色打开节点配置抽屉并定位到席位选择组。字段均可缺省（缺省时由画布按当前运行推断）。
 */
export interface SeatSectionRequest {
  templateId?: string;
  nodeId?: string;
  cardKey?: string;
}

/**
 * 状态来源：url = 查询参数覆盖；storage = localStorage 镜像；default = 缺省值；
 * user = 用户在界面上的显式操作；settings = 与 DB 设置对齐；hints = 开发态舞台提示。
 */
export type UiSource = 'url' | 'storage' | 'default' | 'user' | 'settings' | 'hints';

/** localStorage 镜像键（与主题镜像 `arrangement-studio:theme` 同前缀）。 */
export const SIDEBAR_STORAGE_KEY = 'arrangement-studio:sidebar';
/** FE-06：抽屉宽度镜像键（值为整数像素）。 */
export const DRAWER_WIDTH_STORAGE_KEY = 'arrangement-studio:drawer-width';
/** V1.1 M0：开发者模式镜像键（值 'on' / 'off'；缺省关闭）。 */
export const DEVELOPER_MODE_STORAGE_KEY = 'arrangement-studio:developer-mode';

/** 抽屉宽度安全范围与缺省值（FE-06：拖拽 / 键盘调宽夹在此范围内，Enter / 双击恢复 fallback）。 */
export const DRAWER_WIDTH = { min: 300, max: 680, fallback: 400 } as const;
/**
 * 调宽时主工作区至少保留的宽度：1100px 视口 + 272px 侧栏时抽屉上限约 408px，仍可达缺省 400px，
 * 主区约 428px（FE-05 已验证该宽度下 Composer 目标胶囊与输入框不重叠）。layout.css 的 --wb-drawer-cap 同值兜底。
 */
export const DRAWER_MAIN_MIN = 420;
/** 键盘调宽步进（Shift 加大步进）。 */
export const DRAWER_WIDTH_STEP = 16;
export const DRAWER_WIDTH_STEP_LARGE = 64;

export interface UiSnapshot {
  view: UiView;
  viewSource: UiSource;
  sidebarCollapsed: boolean;
  sidebarSource: UiSource;
  drawer: DrawerPanel | null;
  drawerSource: UiSource;
  drawerWidth: number;
  /** FE-06：宽度来源（user 表示本次会话中用户调过宽度，DB 对齐不再覆盖）。 */
  drawerWidthSource: UiSource;
  /** FE-06：正在拖拽抽屉左边框（期间关闭网格轨道过渡，松手后才写镜像 / DB）。 */
  drawerResizing: boolean;
  /** FE-03：files 抽屉当前展示的项目（侧栏项目 `⋯` →「打开项目文件」写入；FE-06 消费）。 */
  drawerProjectId: string | null;
  modal: ModalId | null;
  /** V1.1 M0：开发者模式（缺省关闭，localStorage 镜像持久化；关闭时隐藏一切开发态诊断与底层字段）。 */
  developerMode: boolean;
  /** M1-F05：待画布消费的「定位到席位小节」请求（消费一次即清空）。 */
  seatSectionRequest: SeatSectionRequest | null;
}

export interface UiActions {
  setView(view: UiView): void;
  toggleSidebar(): void;
  setSidebarCollapsed(collapsed: boolean): void;
  openDrawer(panel: DrawerPanel): void;
  /** 打开 files 抽屉并切换到指定项目（抽屉已是 files 时只切换项目）。 */
  openProjectFiles(projectId: string): void;
  closeDrawer(): void;
  toggleDrawer(panel: DrawerPanel): void;
  /** FE-06：用户调宽（拖拽 / 键盘）；夹在 DRAWER_WIDTH 范围内。 */
  setDrawerWidth(width: number): void;
  /** FE-06：恢复缺省宽度（Enter / 双击分隔条）。 */
  resetDrawerWidth(): void;
  /** FE-06：拖拽开始 / 结束。 */
  setDrawerResizing(resizing: boolean): void;
  openModal(id: ModalId): void;
  closeModal(): void;
  /** V1.1 M0：开 / 关开发者模式（关闭时一并收起开发者抽屉）。 */
  setDeveloperMode(on: boolean): void;
  toggleDeveloperMode(): void;
  /** boot 后与 DB 设置对齐（DB 为准；URL 覆盖与用户已操作的项保持不变）。 */
  hydrateFromSettings(settings: Pick<Settings, 'sidebarCollapsed' | 'drawerWidth'>): void;
  /** 开发态舞台提示（mock 的 `?stage=u01-locked` 会请求打开 NodesModal）。 */
  applyDevHints(hints: Pick<DevUiHints, 'openModal'>): void;
  /** M1-F05：写入一次性席位定位请求，并经 setView 切到画布视图（已在画布时不变）。 */
  openSeatSection(req: SeatSectionRequest): void;
  /** M1-F05：取走待处理的席位定位请求（取走后清空；没有请求时返回 null）。 */
  consumeSeatSectionRequest(): SeatSectionRequest | null;
}

export type UiStore = UiSnapshot & UiActions;

/* ───────────────────────── 镜像与初始值 ───────────────────────── */

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null; // 受限 WebView / 隐私模式下访问 localStorage 会抛 SecurityError
  }
}

export function readStoredSidebar(storage: StorageLike | null = browserStorage()): boolean | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SIDEBAR_STORAGE_KEY);
    if (raw === 'collapsed') return true;
    if (raw === 'open') return false;
    return null;
  } catch {
    return null;
  }
}

/** 写镜像；不可用或写入失败时返回 false（不抛错，不影响界面）。 */
export function writeStoredSidebar(
  collapsed: boolean,
  storage: StorageLike | null = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? 'collapsed' : 'open');
    return true;
  } catch {
    return false;
  }
}

/** 开发者模式镜像：'on' = 开启；其余（缺失 / 非法 / 不可用）一律视为关闭。 */
export function readStoredDeveloperMode(storage: StorageLike | null = browserStorage()): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(DEVELOPER_MODE_STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

/** 写开发者模式镜像；不可用或写入失败时返回 false。 */
export function writeStoredDeveloperMode(
  on: boolean,
  storage: StorageLike | null = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(DEVELOPER_MODE_STORAGE_KEY, on ? 'on' : 'off');
    return true;
  } catch {
    return false;
  }
}

export function clampDrawerWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DRAWER_WIDTH.fallback;
  return Math.min(DRAWER_WIDTH.max, Math.max(DRAWER_WIDTH.min, Math.round(value)));
}

/** 镜像中的抽屉宽度（已夹到安全范围）；缺失或非法返回 null。 */
export function readStoredDrawerWidth(storage: StorageLike | null = browserStorage()): number | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(DRAWER_WIDTH_STORAGE_KEY);
    if (raw === null || !/^\s*\d{1,5}\s*$/.test(raw)) return null;
    return clampDrawerWidth(Number(raw));
  } catch {
    return null;
  }
}

/** 写抽屉宽度镜像；不可用或写入失败时返回 false。 */
export function writeStoredDrawerWidth(
  width: number,
  storage: StorageLike | null = browserStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(DRAWER_WIDTH_STORAGE_KEY, String(clampDrawerWidth(width)));
    return true;
  } catch {
    return false;
  }
}

/**
 * 拖拽调宽的实际上限：保证主工作区至少 DRAWER_MAIN_MIN；工作台宽度未知（如 jsdom）时取 DRAWER_WIDTH.max。
 * 结果始终落在 [DRAWER_WIDTH.min, DRAWER_WIDTH.max]。
 */
export function drawerWidthCap(workbenchWidth: number, sidebarWidth: number): number {
  if (!Number.isFinite(workbenchWidth) || workbenchWidth <= 0) return DRAWER_WIDTH.max;
  const sidebar = Number.isFinite(sidebarWidth) ? Math.max(0, sidebarWidth) : 0;
  const room = Math.floor(workbenchWidth - sidebar - DRAWER_MAIN_MIN);
  return Math.max(DRAWER_WIDTH.min, Math.min(DRAWER_WIDTH.max, room));
}

/** 拖拽中的目标宽度：左边框向左拖（clientX 变小）加宽；结果夹在 [min, cap]。 */
export function draggedDrawerWidth(startWidth: number, startX: number, clientX: number, cap: number): number {
  const upper = Math.max(DRAWER_WIDTH.min, Math.min(DRAWER_WIDTH.max, cap));
  return Math.min(upper, clampDrawerWidth(startWidth + (startX - clientX)));
}

export interface UiEnv {
  search?: string;
  storage?: StorageLike | null;
}

/** 计算初始 UI 状态（纯函数，便于单测）。 */
export function readInitialUi(env: UiEnv = {}): UiSnapshot {
  const search = env.search ?? (typeof window === 'undefined' ? '' : window.location.search);
  const storage = env.storage === undefined ? browserStorage() : env.storage;

  const urlView = viewForStage(readSearchParam(STAGE_PARAM, search));
  const urlSidebar = parseSidebarParam(readSearchParam(SIDEBAR_PARAM, search));
  const storedSidebar = urlSidebar === null ? readStoredSidebar(storage) : null;
  const urlDrawer = parseDrawerParam(readSearchParam(DRAWER_PARAM, search));
  const storedWidth = readStoredDrawerWidth(storage);

  let sidebarCollapsed = false;
  let sidebarSource: UiSource = 'default';
  if (urlSidebar !== null) {
    sidebarCollapsed = urlSidebar;
    sidebarSource = 'url';
  } else if (storedSidebar !== null) {
    sidebarCollapsed = storedSidebar;
    sidebarSource = 'storage';
  }

  return {
    view: urlView ?? 'chat',
    viewSource: urlView === null ? 'default' : 'url',
    sidebarCollapsed,
    sidebarSource,
    drawer: urlDrawer === null || urlDrawer === 'closed' ? null : urlDrawer,
    drawerSource: urlDrawer === null ? 'default' : 'url',
    drawerWidth: storedWidth ?? DRAWER_WIDTH.fallback,
    drawerWidthSource: storedWidth === null ? 'default' : 'storage',
    drawerResizing: false,
    drawerProjectId: null,
    modal: null,
    developerMode: readStoredDeveloperMode(storage),
    seatSectionRequest: null,
  };
}

/* ───────────────────────── store ───────────────────────── */

export const useUiStore = create<UiStore>()((set, get) => ({
  ...readInitialUi(),

  setView: (view) => {
    if (get().view === view) return;
    set({ view, viewSource: 'user' });
  },

  toggleSidebar: () => {
    set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed, sidebarSource: 'user' }));
  },

  setSidebarCollapsed: (collapsed) => {
    if (get().sidebarCollapsed === collapsed) return;
    set({ sidebarCollapsed: collapsed, sidebarSource: 'user' });
  },

  openDrawer: (panel) => {
    if (get().drawer === panel) return;
    set({ drawer: panel, drawerSource: 'user' });
  },

  openProjectFiles: (projectId) => {
    const state = get();
    if (state.drawer === 'files' && state.drawerProjectId === projectId) return;
    set({ drawer: 'files', drawerSource: 'user', drawerProjectId: projectId });
  },

  closeDrawer: () => {
    if (get().drawer === null) return;
    set({ drawer: null, drawerSource: 'user', drawerResizing: false });
  },

  toggleDrawer: (panel) => {
    set((state) => ({ drawer: state.drawer === panel ? null : panel, drawerSource: 'user' }));
  },

  setDrawerWidth: (width) => {
    const next = clampDrawerWidth(width);
    const state = get();
    if (state.drawerWidth === next && state.drawerWidthSource === 'user') return;
    set({ drawerWidth: next, drawerWidthSource: 'user' });
  },

  resetDrawerWidth: () => {
    get().setDrawerWidth(DRAWER_WIDTH.fallback);
  },

  setDrawerResizing: (resizing) => {
    if (get().drawerResizing === resizing) return;
    set({ drawerResizing: resizing });
  },

  openModal: (id) => {
    if (get().modal === id) return;
    set({ modal: id });
  },

  closeModal: () => {
    if (get().modal === null) return;
    set({ modal: null });
  },

  setDeveloperMode: (on) => {
    const state = get();
    if (state.developerMode === on) return;
    if (!on && state.drawer === DEVELOPER_DRAWER_PANEL) {
      set({ developerMode: false, drawer: null, drawerSource: 'user', drawerResizing: false });
      return;
    }
    set({ developerMode: on });
  },

  toggleDeveloperMode: () => {
    get().setDeveloperMode(!get().developerMode);
  },

  hydrateFromSettings: (settings) => {
    const state = get();
    const patch: Partial<UiSnapshot> = {};
    if (
      state.drawerWidthSource !== 'user' &&
      typeof settings.drawerWidth === 'number' &&
      Number.isFinite(settings.drawerWidth)
    ) {
      patch.drawerWidth = clampDrawerWidth(settings.drawerWidth);
      patch.drawerWidthSource = 'settings';
    }
    const locked = state.sidebarSource === 'url' || state.sidebarSource === 'user';
    if (!locked && typeof settings.sidebarCollapsed === 'boolean') {
      patch.sidebarCollapsed = settings.sidebarCollapsed;
      patch.sidebarSource = 'settings';
    }
    if (Object.keys(patch).length > 0) set(patch);
  },

  applyDevHints: (hints) => {
    if (hints.openModal && get().modal === null) set({ modal: hints.openModal });
  },

  openSeatSection: (req) => {
    // 每次请求都是新对象：同一目标的再次请求也视为新的一次定位；只保留非空字段
    const next: SeatSectionRequest = {
      ...(req.templateId ? { templateId: req.templateId } : {}),
      ...(req.nodeId ? { nodeId: req.nodeId } : {}),
      ...(req.cardKey ? { cardKey: req.cardKey } : {}),
    };
    set({ seatSectionRequest: next });
    get().setView('canvas');
  },

  consumeSeatSectionRequest: () => {
    const request = get().seatSectionRequest;
    if (request !== null) set({ seatSectionRequest: null });
    return request;
  },
}));

/** 测试隔离：按给定环境（缺省为当前 URL 与 localStorage）重置全部 UI 状态。 */
export function resetUiStore(env: UiEnv = {}): void {
  useUiStore.setState(readInitialUi(env));
}
