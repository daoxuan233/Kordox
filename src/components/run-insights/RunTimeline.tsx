/**
 * run_events 时间线（运行页）：按 step 分组、组内按 seq 升序展示已提交事件；顶部保留切流提示条。
 *
 * - 首屏与翻页只用 `run_events_page`（after_seq 游标；「加载更多」由用户触发）；增量刷新只由 orch:run 驱动
 *   （见 state/runInsights），本组件不设定时器、不轮询、不自动重试；
 * - 未知 kind 显示通用行「未知事件：<kind>」，不崩溃、不丢行；
 * - 每个步骤组头显示隔离等级徽标与节点来源标签（未知一律「未知」，绝不默认 Strong）。
 */

import { memo, useMemo } from 'react';
import type { NodeStatus, OrchestrationRunView, RunEventView, SpanView, StepView } from '../../ipc/types';
import { formatTurnTime } from '../chat/spanMeta';
import { loadRunEvents, type RunEventsFeed } from '../../state/runInsights';
import { SLOT_LABEL, describeSeatSwitch, groupRunEvents, seatSwitchesOf, type TimelineGroup } from '../../state/runInsightsModel';
import { IsolationBadge } from './IsolationBadge';
import { SeatSwitchBanner } from './SeatSwitchBanner';
import { STEP_KIND_LABEL, eventDetail, eventKindLabel, isKnownEventKind, isoTime } from './timelineFormat';
import './runInsights.css';

const NO_EVENTS: readonly RunEventView[] = [];

function eventTone(event: RunEventView): string {
  if (!isKnownEventKind(event.kind)) return ' is-unknown';
  if (event.kind === 'step.failed') return ' is-failed';
  if (event.kind === 'seat.switched') return ' is-switch';
  return '';
}

const EventRow = memo(function EventRow({ event }: { event: RunEventView }) {
  const detail = eventDetail(event);
  const iso = isoTime(event.createdAt);
  return (
    <li className={`ri-event${eventTone(event)}`} data-seq={event.seq} data-kind={event.kind}>
      <span className="ri-event-seq">#{event.seq}</span>
      {iso ? (
        <time dateTime={iso} title={iso}>
          {formatTurnTime(event.createdAt)}
        </time>
      ) : (
        <span className="ri-muted">时间未记录</span>
      )}
      <span className="ri-event-body">
        <span className="ri-event-kind">{eventKindLabel(event.kind)}</span>
        {detail && <span className="ri-event-detail">{detail}</span>}
      </span>
    </li>
  );
});

interface StepGroupProps {
  group: TimelineGroup;
  step: StepView | undefined;
  span: SpanView | undefined;
  nodes: readonly NodeStatus[] | null;
}

function StepGroup({ group, step, span, nodes }: StepGroupProps) {
  const title = group.stepSeq === null ? '运行级事件' : `步骤 #${group.stepSeq}`;
  const sub = step
    ? [STEP_KIND_LABEL[step.kind] ?? step.kind, step.slot ? SLOT_LABEL[step.slot] : null, step.attempt > 1 ? `第 ${step.attempt} 次尝试` : null]
        .filter((part): part is string => part !== null)
        .join(' · ')
    : group.stepSeq !== null
      ? '步骤详情未加载'
      : null;
  return (
    <section className="ri-step" data-group={group.key} aria-label={title}>
      <header className="ri-step-head">
        <span className="ri-step-title">{title}</span>
        {sub && <span className="ri-muted">{sub}</span>}
        {group.stepSeq !== null && <IsolationBadge span={span} nodes={nodes} />}
      </header>
      <ol className="ri-events">
        {group.events.map((event) => (
          <EventRow key={event.seq} event={event} />
        ))}
      </ol>
    </section>
  );
}

export interface RunTimelineProps {
  runId: string;
  run: OrchestrationRunView | undefined;
  feed: RunEventsFeed | undefined;
  spans: Readonly<Record<string, SpanView>>;
  nodes: readonly NodeStatus[] | null;
}

export function RunTimeline({ runId, run, feed, spans, nodes }: RunTimelineProps) {
  const events = feed?.events ?? NO_EVENTS;
  const groups = useMemo(() => groupRunEvents(events), [events]);
  const switches = useMemo(
    () => seatSwitchesOf(events).map((sw) => ({ sw, view: describeSeatSwitch(sw, { run, spanOf: (spanId) => spans[spanId], nodes }) })),
    [events, run, spans, nodes],
  );
  const stepBySeq = useMemo(() => new Map((run?.steps ?? []).map((step) => [step.seq, step])), [run]);
  const loading = feed?.loading === true;

  return (
    <div className="ri-timeline" data-testid="ri-timeline">
      <SeatSwitchBanner items={switches} />
      {groups.length === 0 ? (
        <p className="ri-muted" role="status">
          {loading || !feed?.loaded ? '正在读取已提交事件…' : '暂无已提交事件。'}
        </p>
      ) : (
        <div className="ri-groups">
          {groups.map((group) => {
            const step = group.stepSeq === null ? undefined : stepBySeq.get(group.stepSeq);
            const span = step?.spanId ? spans[step.spanId] : undefined;
            return <StepGroup key={group.key} group={group} step={step} span={span} nodes={nodes} />;
          })}
        </div>
      )}
      {feed?.error && (
        <div className="ri-actions" role="alert" data-testid="ri-timeline-error">
          <span className="ri-err">读取事件失败（{feed.error.code}）。</span>
          <button type="button" className="btn-subtle btn-sm" disabled={loading} onClick={() => void loadRunEvents(runId)}>
            重新读取
          </button>
        </div>
      )}
      <div className="ri-actions">
        <span className="ri-muted">已读取 {events.length} 条已提交事件</span>
        {feed?.hasMore && (
          <button
            type="button"
            className="btn-subtle btn-sm"
            disabled={loading}
            data-testid="ri-timeline-more"
            onClick={() => void loadRunEvents(runId)}
          >
            {loading ? '正在读取…' : '加载更多'}
          </button>
        )}
      </div>
    </div>
  );
}
