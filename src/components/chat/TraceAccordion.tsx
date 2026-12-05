/**
 * TraceAccordion（M2-FE-02 · m2-plan §1.8 / §3.2 · FA-09 / FA-15）：「幕后协作已完整归档 N 个 Agent 原话」。
 *
 * - 默认折叠；编排 turn 的**全部** span（triage 复核 / 提案 / R1 / 综合 / R2 / 修订 / Execution / R3 / Summary）
 *   都只收拢在这里，绝不作为主对话中的独立消息平铺（D-07 单出口）。N = turn.spans.length，与 DB 中该 turn 的 span 数一致。
 * - 展开后逐 span 一行：角色点 · 角色 · 别名 · effort · 节点 · runner · step 徽标 · 耗时 · 状态；
 *   行是可键盘聚焦的 <button aria-expanded>，展开单个 span 时才挂载 AgentSpanCard（复用 M1 TranscriptViewer
 *   虚拟列表与 §0.8 历史过程事件回读），收起即卸载，不常驻大列表。
 */

import { memo, useId, useMemo, useState } from 'react';
import { Archive, ChevronRight } from 'lucide-react';
import { Icon } from '../Icon';
import { isActiveSpanState, type OrchestrationRunView, type Project, type SpanView } from '../../ipc/types';
import { spanStep } from '../../state/chat';
import { AgentSpanCard } from './AgentSpanCard';
import { sortSpans, stepBadgeText } from './orchMeta';
import {
  aliasLabel,
  formatDuration,
  roleLabel,
  roleTone,
  spanElapsedMs,
  stateLabel,
  stateTone,
} from './spanMeta';
import { useNowWhile } from './useNow';

const NO_REFS: readonly string[] = [];

export interface TraceAccordionProps {
  spans: readonly SpanView[];
  run: OrchestrationRunView | null;
  project: Project | null;
  /** 测试 / 截图用：初始展开。缺省折叠（§3.2）。 */
  defaultOpen?: boolean;
}

export function traceTitle(count: number): string {
  return `幕后协作已完整归档 ${count} 个 Agent 原话`;
}

export const TraceAccordion = memo(function TraceAccordion({
  spans,
  run,
  project,
  defaultOpen = false,
}: TraceAccordionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set<string>());
  const panelId = useId();
  const ordered = useMemo(() => sortSpans(spans), [spans]);
  const activeCount = ordered.filter((span) => isActiveSpanState(span.state)).length;
  const now = useNowWhile(open && activeCount > 0);
  const count = ordered.length;

  const toggleSpan = (spanId: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(spanId)) next.delete(spanId);
      else next.add(spanId);
      return next;
    });
  };

  return (
    <section className="trace-accordion" data-open={open ? 'true' : 'false'} data-span-count={count} aria-label="幕后协作原话">
      <button
        type="button"
        className="ta-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={ChevronRight} size="xs" className="ta-chevron" />
        <Icon icon={Archive} size="xs" />
        <span className="ta-title">{traceTitle(count)}</span>
        <span className="ta-meta">
          {activeCount > 0 ? `${activeCount} 个进行中 · ` : ''}100% 原样归档
        </span>
      </button>
      {open && (
        <div className="ta-panel" id={panelId}>
          {count === 0 ? (
            <p className="ta-empty">编排器尚未派发任何 Agent；派发后原话会逐条归档在这里。</p>
          ) : (
            <ol className="ta-list" aria-label="Agent 原话列表">
              {ordered.map((span) => {
                const isOpen = expanded.has(span.id);
                const step = spanStep(span);
                const tone = stateTone(span.state);
                const bodyId = `${panelId}-${span.id}`;
                const elapsed = formatDuration(spanElapsedMs(span, now));
                return (
                  <li
                    key={span.id}
                    className={`ta-item role-${roleTone(span.role)}${isOpen ? ' is-open' : ''}`}
                    data-trace-span-id={span.id}
                  >
                    <button
                      type="button"
                      className="ta-row"
                      aria-expanded={isOpen}
                      aria-controls={bodyId}
                      onClick={() => toggleSpan(span.id)}
                    >
                      <Icon icon={ChevronRight} size="xs" className="ta-chevron" />
                      <span className="ta-dot" aria-hidden="true" />
                      <span className="ta-role">{roleLabel(span.role)}</span>
                      <span className="ta-seg ta-alias">{aliasLabel(span.modelAlias)}</span>
                      <span className="ta-seg">{span.effort}</span>
                      <span className="ta-seg">{span.execNode}</span>
                      <span className="ta-seg ta-runner">{span.runner}</span>
                      {step && <span className="step-badge">{stepBadgeText(step, run)}</span>}
                      <span className="ta-time">{elapsed ?? (span.state === 'queued' ? '未开始' : '未记录')}</span>
                      <span className={`pill-badge ${tone === 'idle' ? '' : tone}`}>{stateLabel(span.state)}</span>
                    </button>
                    {isOpen && (
                      <div className="ta-span" id={bodyId}>
                        <AgentSpanCard span={span} fallbackReply={null} refs={NO_REFS} project={project} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      )}
    </section>
  );
});
