/**
 * 看板事件的悬停 / 选中状态（M2-FE-04 · FA-15 · FA-06b）。
 *
 * - 全局唯一悬停详卡：锚点（`.ev-marker` 按钮）在鼠标悬停**或键盘聚焦**时写入 `hover`，只有 BoardHoverCard
 *   订阅它——悬停 / 聚焦不会让时间轴、泳道或 2,000 个锚点重新渲染（交互 < 16 ms 的前提）。
 * - 事件检查抽屉：点击（或回车激活）锚点 → `selected` + ui.openDrawer('event')；抽屉面板 BoardEventDrawer
 *   经 drawerRegistry 注册（WorkBoard chunk 加载时），壳层不静态引用看板代码（FA-13）。
 * - 上下文是快照里的值拷贝：抽屉内容不随后续快照刷新而跳变，直到用户选中下一个事件。
 */

import { create } from 'zustand';
import type { BoardEvent, BoardLaneRole } from '../../ipc/types';
import { useUiStore } from '../../state/ui';
import type { AnchorRect } from './timelineModel';

/** 事件检查抽屉面板 id（registerDrawerPanel）。 */
export const EVENT_DRAWER_PANEL = 'event';
/** 悬停详卡的 DOM id（聚焦的锚点以 aria-describedby 指向它）。 */
export const HOVER_CARD_ID = 'wb-hover-card';

export interface BoardEventContext {
  event: BoardEvent;
  laneKey: string;
  laneRole: BoardLaneRole;
  laneLabel: string;
  laneSub: string;
  groupKey: string;
  groupTitle: string;
  projectId: string;
  sessionId: string;
  runId: string | null;
  /** 该泳道被截断未返回的事件数（eventsTruncated）。 */
  truncated: number;
}

export type HoverVia = 'pointer' | 'focus';

export interface BoardHover {
  ctx: BoardEventContext;
  anchor: AnchorRect;
  via: HoverVia;
}

interface BoardEventState {
  hover: BoardHover | null;
  selected: BoardEventContext | null;
}

export const useBoardEventStore = create<BoardEventState>()(() => ({ hover: null, selected: null }));

export function showEventCard(ctx: BoardEventContext, anchor: AnchorRect, via: HoverVia): void {
  useBoardEventStore.setState({ hover: { ctx, anchor, via } });
}

/**
 * 隐藏悬停详卡。传 eventId 时只隐藏属于该事件的卡；再传 via 时只隐藏由该路径触发的卡
 * （鼠标移出不收起键盘聚焦打开的卡，反之亦然）。返回是否真的隐藏了。
 */
export function hideEventCard(eventId?: string, via?: HoverVia): boolean {
  const hover = useBoardEventStore.getState().hover;
  if (hover === null) return false;
  if (eventId !== undefined && hover.ctx.event.id !== eventId) return false;
  if (via !== undefined && hover.via !== via) return false;
  useBoardEventStore.setState({ hover: null });
  return true;
}

/** 选中事件并在右侧抽屉打开「事件检查」。 */
export function openEventDrawer(ctx: BoardEventContext): void {
  useBoardEventStore.setState({ selected: ctx, hover: null });
  useUiStore.getState().openDrawer(EVENT_DRAWER_PANEL);
}

/** 测试隔离。 */
export function resetBoardEventStore(): void {
  useBoardEventStore.setState({ hover: null, selected: null });
}
