/**
 * 事件检查抽屉面板（M2-FE-04 · prototype openBoardEventDrawer）：经 `registerDrawerPanel('event', BoardEventDrawer)`
 * 在 WorkBoard chunk 加载时注册，由 DrawerSlot 按注册表渲染（壳层不静态引用看板代码，FA-13）。
 *
 * - 展示选中事件的完整元数据（类型 / 来源 / 角色 / 目标 / 节点 / 耗时 / 消耗 / 时刻 / span / 序号 / 决策）与 detail；
 *   缺失字段一律「未记录」，真实 0 照常显示。
 * - 跳转：「打开该会话对话流」；◆ 决策事件另有「去拍板」（定位到对话中的决策卡）。看板里不提供任何就地拍板按钮——
 *   决策只经对话中的 DecisionCard → orch_decide（C-17）。
 */

import { useId } from 'react';
import { Gavel, MessageSquare } from 'lucide-react';
import { Icon } from '../Icon';
import type { DrawerPanelProps } from '../../state/drawerRegistry';
import { EventFacts } from './EventFacts';
import { BoardToolDetails } from './BoardToolDetails';
import { EventGlyph } from './EventGlyph';
import { useBoardEventStore } from './boardEvents';
import { gotoDecision, openSessionInChat } from './boardNav';
import { SHAPE_META } from './timelineModel';

export function BoardEventDrawer(_props: DrawerPanelProps) {
  const ctx = useBoardEventStore((state) => state.selected);
  const titleId = useId();

  if (ctx === null) {
    return (
      <div className="drawer-empty wb-ed-empty" data-scene="board-event-empty">
        <strong>未选中事件</strong>
        <p>在工作看板的泳道上点击任一事件形状（或聚焦后按回车），即可在这里查看完整元数据。</p>
      </div>
    );
  }

  const ev = ctx.event;
  const meta = SHAPE_META[ev.shape];
  const isDecision = ev.shape === 'approval';

  return (
    <section className={`wb-event-drawer ev-${ev.shape}`} aria-labelledby={titleId} data-event-id={ev.id} data-shape={ev.shape}>
      <h3 className="wb-ed-title" id={titleId}>
        <span className="wb-ed-type">
          <EventGlyph shape={ev.shape} />
        </span>
        <span>{meta?.label ?? ev.shape} · 事件检查</span>
      </h3>
      <p className="wb-ed-where">
        所属会话：<strong>{ctx.groupTitle}</strong>
        <span className="wb-ed-chip">{ctx.projectId}</span>
        {ctx.runId !== null && <span className="wb-ed-chip">run {ctx.runId}</span>}
      </p>
      <div className="wb-ed-card">
        <h4 className="wb-ed-event">{ev.title}</h4>
        {ev.origin === 'parser' ? <BoardToolDetails event={ev} />
          : ev.detail ? <p className="wb-ed-detail">{ev.detail}</p> : <p className="wb-ed-detail is-empty">detail 未记录</p>}
        <EventFacts ctx={ctx} full />
        {ctx.truncated > 0 && <p className="wb-ed-note">该泳道另有 {ctx.truncated} 个事件未在时间轴上显示，见表格或原话。</p>}
      </div>
      <div className="wb-ed-actions">
        <button type="button" className="btn-solid" onClick={() => openSessionInChat(ctx.sessionId)}>
          <Icon icon={MessageSquare} size="xs" />
          打开该会话对话流
        </button>
        {isDecision && (
          <button
            type="button"
            className="btn-subtle"
            onClick={() => gotoDecision(ctx.sessionId, ev.decisionId)}
            title="跳转到对话中的决策卡（拍板只经决策卡提交）"
          >
            <Icon icon={Gavel} size="xs" />
            去拍板
          </button>
        )}
      </div>
    </section>
  );
}
