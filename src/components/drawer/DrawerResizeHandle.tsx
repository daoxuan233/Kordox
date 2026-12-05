/**
 * 抽屉左边框的调宽分隔条（FE-06）。
 *
 * - 拖拽：pointerdown 记下起点，之后在 window 上监听 pointermove / pointerup（指针移出 6px 热区也不丢），
 *   实时写 ui.drawerWidth；期间 ui.drawerResizing = true（Workbench 关闭网格轨道过渡，persistence 不落盘），
 *   松手后才写 localStorage 镜像与防抖 settings_update{ drawerWidth }。
 * - 键盘（role="separator"，可聚焦）：← 加宽 / → 收窄（Shift 加大步进）、Home 最窄、End 最宽、Enter 恢复 400px；
 *   双击同样恢复 400px。
 * - 上限：DRAWER_WIDTH.max（680px）与「主工作区至少保留 DRAWER_MAIN_MIN」二者取小（1100px + 侧栏时约 408px），
 *   layout.css 的 --wb-drawer-cap 按同一公式兜底，窄屏打开时不会把主工作区挤坏。
 */

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import {
  DRAWER_WIDTH,
  DRAWER_WIDTH_STEP,
  DRAWER_WIDTH_STEP_LARGE,
  draggedDrawerWidth,
  drawerWidthCap,
  useUiStore,
} from '../../state/ui';

export const DRAWER_RESIZE_LABEL = '调整抽屉宽度';

/** 当前布局下抽屉宽度的实际上限；不在工作台网格中（如单测直接渲染）时取 DRAWER_WIDTH.max。 */
export function measureDrawerCap(handle: Element | null): number {
  const workbench = handle?.closest('.workbench') ?? null;
  if (workbench === null) return DRAWER_WIDTH.max;
  const sidebar = workbench.querySelector('.wb-sidebar');
  return drawerWidthCap(workbench.getBoundingClientRect().width, sidebar?.getBoundingClientRect().width ?? 0);
}

/** 键盘调宽的目标宽度；不处理的按键返回 null。 */
export function keyboardDrawerWidth(key: string, shiftKey: boolean, current: number, cap: number): number | null {
  const upper = Math.max(DRAWER_WIDTH.min, Math.min(DRAWER_WIDTH.max, cap));
  const step = shiftKey ? DRAWER_WIDTH_STEP_LARGE : DRAWER_WIDTH_STEP;
  const from = Math.min(current, upper);
  let next: number;
  switch (key) {
    case 'ArrowLeft': // 抽屉在右侧：左边框向左 = 加宽
      next = from + step;
      break;
    case 'ArrowRight':
      next = from - step;
      break;
    case 'Home':
      next = DRAWER_WIDTH.min;
      break;
    case 'End':
      next = upper;
      break;
    default:
      return null;
  }
  return Math.min(upper, Math.max(DRAWER_WIDTH.min, next));
}

export function DrawerResizeHandle() {
  const width = useUiStore((state) => state.drawerWidth);
  const resizing = useUiStore((state) => state.drawerResizing);
  const [cap, setCap] = useState<number>(DRAWER_WIDTH.max);
  const stopRef = useRef<(() => void) | null>(null);

  // 卸载（关闭抽屉）时若仍在拖拽，解除 window 监听并结束拖拽态
  useEffect(() => () => stopRef.current?.(), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || stopRef.current !== null) return;
    event.preventDefault();
    const limit = measureDrawerCap(event.currentTarget);
    setCap(limit);
    const ui = useUiStore.getState();
    const startX = event.clientX;
    const startWidth = Math.min(ui.drawerWidth, limit);
    ui.setDrawerResizing(true);

    const move = (e: PointerEvent): void => {
      useUiStore.getState().setDrawerWidth(draggedDrawerWidth(startWidth, startX, e.clientX, limit));
    };
    const stop = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
      stopRef.current = null;
      useUiStore.getState().setDrawerResizing(false);
    };
    stopRef.current = stop;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const ui = useUiStore.getState();
    if (event.key === 'Enter') {
      event.preventDefault();
      ui.resetDrawerWidth();
      return;
    }
    const limit = measureDrawerCap(event.currentTarget);
    setCap(limit);
    const next = keyboardDrawerWidth(event.key, event.shiftKey, ui.drawerWidth, limit);
    if (next === null) return;
    event.preventDefault();
    ui.setDrawerWidth(next);
  };

  const shown = Math.min(width, cap);
  return (
    <div
      className={`drawer-resize${resizing ? ' is-active' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={DRAWER_RESIZE_LABEL}
      aria-valuemin={DRAWER_WIDTH.min}
      aria-valuemax={cap}
      aria-valuenow={shown}
      aria-valuetext={`${shown} px`}
      tabIndex={0}
      title={`拖拽调整抽屉宽度（${DRAWER_WIDTH.min}–${cap}px）· ←/→ 键微调 · Enter 或双击恢复 ${DRAWER_WIDTH.fallback}px`}
      data-testid="drawer-resize"
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onFocus={(event) => setCap(measureDrawerCap(event.currentTarget))}
      onDoubleClick={() => useUiStore.getState().resetDrawerWidth()}
    />
  );
}
