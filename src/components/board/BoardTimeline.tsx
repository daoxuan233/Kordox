/**
 * 工作看板 · 时间轴视图（M2-FE-04 · m2-plan §3.4 · prototype `.wb-group-card` / buildConcSvg / `.swim-row`）。
 *
 *   组卡头：项目芯片 · 标题 · 调度形态胶囊 · 等你徽标 · 「运行洞察」（编排 run，侧栏懒加载）· 「进入对话」
 *   并发阶梯面积图（SVG）：阶梯折线 path + 闭合面积 path + 基线 + 派发虚线刻度 + 「现在」快照线；
 *     峰值标签 / 派发胶囊 / 「现在」字样是叠在图上的 HTML（viewBox 横向拉伸，文字不放进 SVG 以免变形）。
 *   泳道：一个角色一条（中控为虚拟泳道），每个 span 一段状态 bar + caption；6 形状事件锚点为可聚焦按钮。
 *   派发箭线 overlay（SVG）：父 segment 右端 → 子 segment 左端的折线箭头；fanout 实线、relay 虚线、at = null 虚线 +「未记录」。
 *
 * FA-01：所有 SVG 只带几何属性与 class，颜色全部在 board.css 按 token 着色。
 * FA-06b：GroupCard / LaneRow / EventMarker 均为 memo，视图模型按快照缓存；悬停 / 聚焦只更新 BoardHoverCard。
 * FA-15：阶梯图 role="img" + 文字摘要；泳道 track 为 role="group"，锚点用 roving tabindex（←/→/Home/End）。
 */

import { memo, useId, type KeyboardEvent } from 'react';
import { MessageSquare } from 'lucide-react';
import { Icon } from '../Icon';
import { RunInsightsButton } from '../run-insights/RunInsightsButton';
import { EventGlyph } from './EventGlyph';
import {
  HOVER_CARD_ID,
  hideEventCard,
  openEventDrawer,
  showEventCard,
  type BoardEventContext,
} from './boardEvents';
import { openSessionInChat } from './boardNav';
import {
  CHART,
  LANE_STATE_LABEL,
  type AnchorRect,
  type EventView,
  type GroupView,
  type LaneView,
} from './timelineModel';

/* ───────────────────────── 事件锚点 ───────────────────────── */

function eventContext(item: EventView, lane: LaneView, group: GroupView): BoardEventContext {
  return {
    event: item.event,
    laneKey: lane.key,
    laneRole: lane.lane.role,
    laneLabel: lane.label,
    laneSub: lane.sub,
    groupKey: group.key,
    groupTitle: group.group.title,
    projectId: group.group.projectId,
    sessionId: group.group.sessionId,
    runId: group.group.runId,
    truncated: lane.lane.eventsTruncated,
  };
}

function anchorOf(el: HTMLElement): AnchorRect {
  const rect = el.getBoundingClientRect();
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

interface MarkerProps {
  item: EventView;
  lane: LaneView;
  group: GroupView;
  first: boolean;
}

const EventMarker = memo(function EventMarker({ item, lane, group, first }: MarkerProps) {
  const { event } = item;
  return (
    <button
      type="button"
      className={`ev-marker ev-${event.shape}`}
      style={{ left: `${item.x}%` }}
      tabIndex={first ? 0 : -1}
      aria-label={item.label}
      data-event-id={event.id}
      data-shape={event.shape}
      onMouseEnter={(e) => showEventCard(eventContext(item, lane, group), anchorOf(e.currentTarget), 'pointer')}
      onMouseLeave={() => hideEventCard(event.id, 'pointer')}
      onFocus={(e) => {
        e.currentTarget.setAttribute('aria-describedby', HOVER_CARD_ID);
        showEventCard(eventContext(item, lane, group), anchorOf(e.currentTarget), 'focus');
      }}
      onBlur={(e) => {
        e.currentTarget.removeAttribute('aria-describedby');
        hideEventCard(event.id, 'focus');
      }}
      onKeyDown={(e) => {
        // Esc 先收起详卡（不冒泡到壳层的「Esc 关闭抽屉」）
        if (e.key === 'Escape' && hideEventCard(event.id)) e.stopPropagation();
      }}
      onClick={() => openEventDrawer(eventContext(item, lane, group))}
    >
      <EventGlyph shape={event.shape} />
    </button>
  );
});

/** 泳道内锚点的 roving tabindex：←/→ 逐个移动，Home / End 跳到首尾（每条泳道只占一个 Tab 停靠点）。 */
function onTrackKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
  const target = event.target as HTMLElement;
  if (!target.classList.contains('ev-marker')) return;
  const markers = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.ev-marker'));
  const index = markers.indexOf(target as HTMLButtonElement);
  if (index < 0) return;
  let next = index;
  if (event.key === 'ArrowRight') next = Math.min(markers.length - 1, index + 1);
  else if (event.key === 'ArrowLeft') next = Math.max(0, index - 1);
  else if (event.key === 'Home') next = 0;
  else next = markers.length - 1;
  event.preventDefault();
  if (next === index) return;
  markers[index].tabIndex = -1;
  markers[next].tabIndex = 0;
  markers[next].focus();
}

/* ───────────────────────── 泳道 ───────────────────────── */

const LaneRow = memo(function LaneRow({ lane, group }: { lane: LaneView; group: GroupView }) {
  const state = lane.lane.state;
  return (
    <div
      className={`swim-row tone-${lane.tone}${lane.virtual ? ' is-virtual' : ''}`}
      data-lane={lane.key}
      data-role={lane.lane.role}
      data-state={state}
    >
      <div className="swim-meta">
        <div className="swim-agent">
          <span className={`agent-ico tone-${lane.tone}`} aria-hidden="true">
            {lane.icon}
          </span>
          <div className="swim-agent-text">
            <div className="swim-agent-name">{lane.label}</div>
            <div className="swim-agent-cli" title={lane.title}>
              {lane.sub}
            </div>
          </div>
        </div>
        <span className={`swim-state st-${state}`}>{LANE_STATE_LABEL[state] ?? state}</span>
      </div>
      <div className="swim-track" role="group" aria-label={lane.summary} onKeyDown={onTrackKeyDown}>
        {lane.virtual && lane.segments.length === 0 && (
          <div className="swim-bar virtual" style={{ left: '0%', width: '96%' }} aria-hidden="true">
            <span className="swim-bar-caption">中控托管 · 不计入并发</span>
          </div>
        )}
        {lane.segments.map((seg) => (
          <div
            key={seg.spanId}
            className={`swim-bar ${seg.cls}${seg.unknown ? ' is-unknown' : ''}`}
            style={{ left: `${seg.left}%`, width: `${seg.width}%` }}
            title={seg.title}
            data-span={seg.spanId}
            data-state={seg.state}
          >
            <span className="swim-bar-caption">{seg.caption}</span>
          </div>
        ))}
        {lane.events.map((item, index) => (
          <EventMarker key={item.event.id} item={item} lane={lane} group={group} first={index === 0} />
        ))}
        {lane.lane.eventsTruncated > 0 && (
          <span className="swim-trunc" title={`另有 ${lane.lane.eventsTruncated} 个事件，见表格或原话`}>
            +{lane.lane.eventsTruncated}
          </span>
        )}
      </div>
    </div>
  );
});

/* ───────────────────────── 并发阶梯面积图 ───────────────────────── */

function ConcurrencyChart({ view }: { view: GroupView }) {
  const { chart, capsules } = view;
  return (
    <div className="wb-conc" data-peak={chart.peak}>
      <div className="wb-axis" aria-hidden="true">
        {view.ticks.map((tick, index) => (
          <span key={index}>{tick}</span>
        ))}
      </div>
      <div className="wb-conc-plot">
        <svg
          className="wb-conc-svg"
          viewBox={`0 0 ${CHART.width} ${CHART.height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`并发阶梯：${chart.summary}`}
          data-steps={chart.steps.map((step) => `${step.x},${step.level}`).join(' ')}
        >
          <line className="wb-conc-grid" x1={0} y1={CHART.base} x2={CHART.width} y2={CHART.base} />
          <path className="wb-conc-area" d={chart.area} />
          <path className="wb-conc-line" d={chart.line} />
          {capsules.map((capsule) => (
            <line
              key={capsule.key}
              className={`wb-cap-tick${capsule.unrecorded ? ' is-unrecorded' : ''}`}
              x1={capsule.x * 10}
              y1={CHART.base}
              x2={capsule.x * 10}
              y2={CHART.height}
            />
          ))}
          {view.nowX !== null && (
            <line className="wb-now-line" x1={view.nowX} y1={0} x2={view.nowX} y2={CHART.height} />
          )}
        </svg>
        {chart.peakLabel !== null && chart.peakX !== null && (
          <span
            className={`wb-peak-label ${chart.peak >= 2 ? 'is-parallel' : 'is-serial'}`}
            style={{ left: `${chart.peakX / 10}%` }}
            aria-hidden="true"
            data-peak-label=""
          >
            {chart.peakLabel}
          </span>
        )}
        {view.nowX !== null && (
          <span className="wb-now-label" style={{ left: `${view.nowX / 10}%` }} aria-hidden="true">
            现在
          </span>
        )}
      </div>
      {capsules.length > 0 && (
        <ul className="wb-capsules" aria-label="中控派发">
          {capsules.map((capsule) => (
            <li
              key={capsule.key}
              className={`wb-capsule is-${capsule.kind}${capsule.unrecorded ? ' is-unrecorded' : ''}`}
              style={{ left: `${capsule.x}%` }}
              data-kind={capsule.kind}
            >
              {capsule.label}
              {capsule.unrecorded && <span className="unrecorded"> · 派发时刻未记录</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ───────────────────────── 派发箭线 overlay ───────────────────────── */

function DispatchLayer({ view }: { view: GroupView }) {
  if (view.lanes.length === 0) return null;
  const height = view.lanesHeight;
  const notes = view.arrows.filter((arrow) => arrow.unrecorded);
  return (
    <>
      <svg
        className="wb-dispatch-svg"
        viewBox={`0 0 ${CHART.width} ${height}`}
        preserveAspectRatio="none"
        style={{ height }}
        role="img"
        aria-label={view.arrowSummary}
      >
        {view.nowX !== null && <line className="wb-now-line" x1={view.nowX} y1={0} x2={view.nowX} y2={height} />}
        {view.arrows.map((arrow) => (
          <g
            key={arrow.key}
            className={`wb-dispatch is-${arrow.kind}${arrow.unrecorded ? ' is-unrecorded' : ''}`}
            data-to={arrow.toSpanId}
            data-kind={arrow.kind}
          >
            <path className="wb-dispatch-path" d={arrow.d} />
            <path className="wb-dispatch-head" d={arrow.head} />
          </g>
        ))}
      </svg>
      {notes.length > 0 && (
        <div className="wb-dispatch-notes" style={{ height }} aria-hidden="true">
          {notes.map((arrow) => (
            <span
              key={arrow.key}
              className="wb-dispatch-note unrecorded"
              style={{ left: `${arrow.noteX}%`, top: arrow.noteY }}
              data-to={arrow.toSpanId}
            >
              未记录
            </span>
          ))}
        </div>
      )}
    </>
  );
}

/* ───────────────────────── 组卡 ───────────────────────── */

export interface GroupCardProps {
  view: GroupView;
  projectName: string;
}

export const GroupCard = memo(function GroupCard({ view, projectName }: GroupCardProps) {
  const titleId = useId();
  const group = view.group;
  return (
    <article
      className="wb-group-card"
      aria-labelledby={titleId}
      data-group={group.key}
      data-session={group.sessionId}
      data-run={group.runId ?? undefined}
      data-pattern={group.pattern}
      data-waiting={group.waitingCount}
    >
      <header className="wb-group-head">
        <div className="wb-gh-l">
          <span className="sb-proj wb-proj-chip" title={group.projectId}>
            {projectName}
          </span>
          <h3 className="wb-gh-title" id={titleId}>
            {group.title}
          </h3>
          <span className="wb-conc-pill" data-pattern={group.pattern}>
            {view.patternLabel}
          </span>
          {group.waitingCount > 0 ? (
            <span className="pill-badge warn" data-wait-badge="">
              等你 {group.waitingCount} 件
            </span>
          ) : (
            <span className={`pill-badge ${view.stateTone}`.trim()}>{view.stateLabel}</span>
          )}
        </div>
        <div className="wb-gh-r">
          <span className="wb-gh-meta">{group.runId !== null ? '编排 run' : '单轮对话'}</span>
          {group.runId !== null && <RunInsightsButton runId={group.runId} />}
          <button
            type="button"
            className="btn-subtle btn-sm"
            aria-label={`进入对话：${group.title}`}
            onClick={() => openSessionInChat(group.sessionId)}
          >
            <Icon icon={MessageSquare} size="xs" />
            进入对话
          </button>
        </div>
      </header>
      <div className="timeline-wrap">
        <div className="timeline-grid">
          <div className="conc-chart-row">
            <div className="conc-label">
              <span>同时在跑的 span 数</span>
              <span className="conc-label-sub">中控怎么派</span>
            </div>
            <ConcurrencyChart view={view} />
          </div>
          {view.lanes.length === 0 ? (
            <p className="wb-empty">该组暂无泳道记录。</p>
          ) : (
            <div className="wb-lanes" style={{ height: view.lanesHeight }}>
              {view.lanes.map((lane) => (
                <LaneRow key={lane.key} lane={lane} group={view} />
              ))}
              <DispatchLayer view={view} />
            </div>
          )}
        </div>
      </div>
    </article>
  );
});
