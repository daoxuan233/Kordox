/**
 * 全局唯一的事件悬停详卡（M2-FE-04 · prototype `.hover-card` / positionHoverCard · FA-15）。
 *
 * - 鼠标悬停与键盘聚焦两条触发路径共用同一张卡（boardEvents.showEventCard）；portal 到 document.body，
 *   position: fixed，按视口边界夹紧（placeHoverCard：先按估算尺寸定位，挂载后按实测尺寸校正一次）。
 * - role="tooltip"，id = HOVER_CARD_ID；聚焦中的锚点以 aria-describedby 指向它。卡片本身不接收指针事件，
 *   操作（事件检查、去拍板）在点击后打开的抽屉里完成。
 * - 只有本组件订阅 hover：悬停 / 聚焦只重渲染这一张卡（FA-06b）。
 */

import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { EventFacts } from './EventFacts';
import { BoardToolDetails } from './BoardToolDetails';
import { EventGlyph } from './EventGlyph';
import { HOVER_CARD_ID, useBoardEventStore } from './boardEvents';
import { HOVER_CARD_SIZE, SHAPE_META, placeHoverCard } from './timelineModel';

function viewport(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 1440, height: 900 };
  return { width: window.innerWidth || 1440, height: window.innerHeight || 900 };
}

export function BoardHoverCard() {
  const hover = useBoardEventStore((state) => state.hover);
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || hover === null) return;
    const size = {
      width: el.offsetWidth || HOVER_CARD_SIZE.width,
      height: el.offsetHeight || HOVER_CARD_SIZE.height,
    };
    const pos = placeHoverCard(hover.anchor, size, viewport());
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
    el.dataset.placement = pos.placement;
  }, [hover]);

  if (hover === null || typeof document === 'undefined') return null;
  const { ctx } = hover;
  const ev = ctx.event;
  const meta = SHAPE_META[ev.shape];
  const initial = placeHoverCard(hover.anchor, HOVER_CARD_SIZE, viewport());

  return createPortal(
    <div
      ref={ref}
      id={HOVER_CARD_ID}
      role="tooltip"
      className={`wb-hover-card ev-${ev.shape}`}
      style={{ left: initial.left, top: initial.top }}
      data-event-id={ev.id}
      data-shape={ev.shape}
      data-via={hover.via}
      data-placement={initial.placement}
    >
      <div className="hc-head">
        <span className="hc-type">
          <EventGlyph shape={ev.shape} />
          <span>{meta?.label ?? ev.shape}</span>
        </span>
        <span className="hc-role" title={ctx.laneSub}>
          {ctx.laneLabel}
        </span>
      </div>
      <div className="hc-title">{ev.title}</div>
      <EventFacts ctx={ctx} />
      {ev.origin === 'parser' ? <BoardToolDetails event={ev} compact /> : ev.detail && <div className="hc-detail">{ev.detail}</div>}
      {ctx.truncated > 0 && <div className="hc-foot">另有 {ctx.truncated} 个事件，见表格或原话</div>}
      <div className="hc-foot hc-hint">
        {ev.shape === 'approval' ? '点击打开事件检查 · 可「去拍板」' : '点击在右侧抽屉打开事件检查'}
      </div>
    </div>,
    document.body,
  );
}
