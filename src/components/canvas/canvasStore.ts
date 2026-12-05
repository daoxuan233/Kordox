/**
 * 画布本地状态（M2-FE-05）：节点抽屉当前角色、跟随 / 回放、视口平移与缩放。
 *
 * - 节点配置抽屉经 state/drawerRegistry 注册为 `'node'` 面板；面板渲染在壳层 DrawerSlot 中（画布组件树之外），
 *   因此「当前配置哪个角色」放在本模块级 zustand store，画布点击写入、抽屉读取。
 * - 回放：只记录 run id 与帧序号，帧本身由 canvasModel.buildReplayFrames 从 DB 步骤派生（不在这里保存任何步骤）。
 * - 「定位待决策」：切回对话视图后在 DOM 中查找决策卡（`[data-decision-id]`，缺失时退回锚点 span 卡
 *   `[data-span-id]`），滚动到视口中央并短暂描边高亮（data-canvas-locate，样式在 canvas.css，无动画）。
 */

import { create } from 'zustand';
import type { DecisionView, Role } from '../../ipc/types';
import { useUiStore } from '../../state/ui';
import { clampZoom, ZOOM_STEP, type ViewportState } from './canvasModel';

/** 抽屉注册表中的面板 id（registerDrawerPanel）。 */
export const NODE_DRAWER_PANEL = 'node';
/** 回放自动推进的帧间隔（JS 定时器，不是 CSS 动画）。 */
export const REPLAY_FRAME_MS = 900;

export interface ReplayState {
  runId: string;
  frame: number;
  playing: boolean;
}

export interface CanvasSnapshot {
  selectedRole: Role | null;
  replay: ReplayState | null;
  viewport: ViewportState;
}

export interface CanvasActions {
  selectRole(role: Role | null): void;
  startReplay(runId: string): void;
  setReplayFrame(frame: number, playing: boolean): void;
  setReplayPlaying(playing: boolean): void;
  stopReplay(): void;
  panBy(dx: number, dy: number): void;
  zoomBy(factor: number): void;
  resetViewport(): void;
}

export type CanvasStore = CanvasSnapshot & CanvasActions;

const DEFAULT_VIEWPORT: ViewportState = { x: 0, y: 0, zoom: 1 };

export function initialCanvasSnapshot(): CanvasSnapshot {
  return { selectedRole: null, replay: null, viewport: { ...DEFAULT_VIEWPORT } };
}

export const useCanvasStore = create<CanvasStore>()((set, get) => ({
  ...initialCanvasSnapshot(),

  selectRole: (role) => {
    if (get().selectedRole !== role) set({ selectedRole: role });
  },

  startReplay: (runId) => set({ replay: { runId, frame: 0, playing: true } }),

  setReplayFrame: (frame, playing) => {
    const replay = get().replay;
    if (!replay) return;
    const next = Math.max(0, Math.floor(frame));
    if (replay.frame === next && replay.playing === playing) return;
    set({ replay: { ...replay, frame: next, playing } });
  },

  setReplayPlaying: (playing) => {
    const replay = get().replay;
    if (replay && replay.playing !== playing) set({ replay: { ...replay, playing } });
  },

  stopReplay: () => {
    if (get().replay !== null) set({ replay: null });
  },

  panBy: (dx, dy) => {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return;
    const { viewport } = get();
    set({ viewport: { ...viewport, x: viewport.x + dx, y: viewport.y + dy } });
  },

  zoomBy: (factor) => {
    const { viewport } = get();
    const zoom = clampZoom(viewport.zoom * factor);
    if (zoom !== viewport.zoom) set({ viewport: { ...viewport, zoom } });
  },

  resetViewport: () => set({ viewport: { ...DEFAULT_VIEWPORT } }),
}));

export const ZOOM_IN_FACTOR = ZOOM_STEP;
export const ZOOM_OUT_FACTOR = 1 / ZOOM_STEP;

/** 测试隔离。 */
export function resetCanvasStore(): void {
  useCanvasStore.setState(initialCanvasSnapshot());
}

/** 点击角色模块卡：记录角色并打开右侧抽屉的 `'node'` 面板。 */
export function openNodeDrawer(role: Role): void {
  useCanvasStore.getState().selectRole(role);
  useUiStore.getState().openDrawer(NODE_DRAWER_PANEL);
}

/* ───────────────────────── 定位待决策 ───────────────────────── */

const LOCATE_ATTR = 'data-canvas-locate';
const LOCATE_TRIES = 40;
const LOCATE_INTERVAL_MS = 60;
const LOCATE_HIGHLIGHT_MS = 2400;

function findByAttr(attr: string, value: string | null): HTMLElement | null {
  if (value === null || typeof document === 'undefined') return null;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(`[${attr}]`))) {
    if (el.getAttribute(attr) === value) return el;
  }
  return null;
}

/**
 * 切回对话视图并定位决策卡。对话视图挂载与会话详情读取是异步的，这里以有限次数轮询 DOM；
 * 找到后滚动到中央、把焦点交给卡片内第一个可用按钮（不改动对方组件的 tabindex），并短暂描边。
 * 返回取消函数（测试与卸载用）。
 */
export function locateDecisionInChat(decision: Pick<DecisionView, 'id' | 'anchorSpanId'>): () => void {
  useUiStore.getState().setView('chat');
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let clearTimer: ReturnType<typeof setTimeout> | null = null;
  const tick = (): void => {
    timer = null;
    const target = findByAttr('data-decision-id', decision.id) ?? findByAttr('data-span-id', decision.anchorSpanId);
    if (target) {
      if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
      const button = target.querySelector<HTMLButtonElement>('button:not([disabled])');
      button?.focus({ preventScroll: true });
      target.setAttribute(LOCATE_ATTR, 'decision');
      clearTimer = setTimeout(() => target.removeAttribute(LOCATE_ATTR), LOCATE_HIGHLIGHT_MS);
      return;
    }
    tries += 1;
    if (tries < LOCATE_TRIES) timer = setTimeout(tick, LOCATE_INTERVAL_MS);
  };
  timer = setTimeout(tick, 0);
  return () => {
    if (timer !== null) clearTimeout(timer);
    if (clearTimer !== null) clearTimeout(clearTimer);
  };
}
