/**
 * Agent 轮卡片（FE-04 · CP §8.3 / 定稿 §9.1 FE-04 / §9.3 · M2-FE-02 升级）。
 *
 *   头部：角色头像 · `角色 · 别名 · effort · 节点 · executable（远端 span 为中性的 via <runner>）` · step 徽标（编排步骤，
 *         如「R3 · TC-01 · 2/2」）· 状态徽章 · 耗时 / Token（usage 三态：未记录 / 未上报 / 真实值，含 0）
 *   远端（runner ≠ local，见 spanMeta.isRemoteSpan）：RemoteStatusBar（阶段文案 + taskId 复制 + remoteState）
 *   正文：MarkdownView（finalText → 单 span 轮次的 replyText → 运行期增量文本）
 *   芯片：@引用 与工具事件中的目标文件 → 右侧抽屉预览
 *   提示：远端正文上限 8,000 字符（P-02）
 *   错误：SpanRemedies（ErrorCard + §9.3 处置入口）
 *   折叠：「过程事件 + 原始 stream-json」二级面板（展开时才读取）：
 *         - 过程事件（m2-plan §0.8 第 6 条）：展开时登记 watchToolEvents——运行中以 run:agent-event 实时缓存为准，
 *           终态或本地没有运行期缓存时经 span_tool_events 回读归档（LRU 3，与原始流同策略），两者按
 *           sourceSeq + shape + title 去重（state/chat.ts selectSpanToolEvents）；超过 200 条时以
 *           @tanstack/react-virtual 定高虚拟化（FA-09），DOM 行节点远小于 200。
 *         - 原始流：TranscriptViewer（虚拟列表，FA-09）。
 *   M1 非编排 span（无 step / usage / dispatchedAt）渲染与 M1 完全一致：没有 step 徽标，usage 按 parserCaps 三态。
 */

import { memo, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import { ChevronRight, Info, ListTree, RotateCw } from 'lucide-react';
import { Icon } from '../Icon';
import { isActiveSpanState, type Project, type SpanView } from '../../ipc/types';
import {
  readSpanUsage,
  selectSpanToolEvents,
  spanDispatchedAt,
  spanStep,
  useChatStore,
  withLiveRemote,
  type SpanLive,
  type ToolEventsCache,
  type ToolEventView,
} from '../../state/chat';
import { useOrchestrationStore } from '../../state/orchestration';
import { ArtifactChips } from './ArtifactChips';
import { MarkdownView } from './MarkdownView';
import { stepBadgeText } from './orchMeta';
import { RemoteStatusBar } from './RemoteStatusBar';
import { SpanRemedies } from './SpanRemedies';
import { TranscriptViewer } from './TranscriptViewer';
import { useNowWhile } from './useNow';
import {
  formatCount,
  formatDuration,
  isRemoteSpan,
  remoteReplyLimit,
  roleLabel,
  roleTone,
  spanElapsedMs,
  spanIdentity,
  stateLabel,
  stateTone,
  toolEventArtifacts,
  toolTargetSummary,
} from './spanMeta';

/** 过程事件超过该条数时改用虚拟列表（FA-09）。 */
export const TOOL_EVENTS_VIRTUAL_THRESHOLD = 200;
/** 虚拟列表的定高行高与视口高（chat.css `.te-viewport` / `.te-virtual .te-item` 同值）。 */
export const TOOL_EVENT_ROW_HEIGHT = 28;
export const TOOL_EVENTS_VIEWPORT_HEIGHT = 300;
const TOOL_EVENTS_OVERSCAN = 8;

const TOOL_STATUS_LABEL: Readonly<Record<ToolEventView['status'], string>> = {
  running: '进行中',
  ok: '成功',
  failed: '失败',
  unknown: '未记录',
};

function ToolEventRow({ event, style }: { event: ToolEventView; style?: CSSProperties }) {
  return (
    <li className={`te-item st-${event.status}`} style={style}>
      <span className={`te-shape sh-${event.shape}`}>{event.shape}</span>
      <span className="te-name">{event.name}</span>
      <code className="te-args" title={event.target ?? undefined}>
        {toolTargetSummary(event.target)}
      </code>
      <span className="te-status">{TOOL_STATUS_LABEL[event.status]}</span>
      <span className="te-dur">{formatDuration(event.durationMs) ?? '未记录'}</span>
    </li>
  );
}

/** > 200 条：@tanstack/react-virtual 定高窗口渲染。布局尚未给出高度（如 jsdom）时按视口高计算窗口。 */
function VirtualToolEventList({ events }: { events: readonly ToolEventView[] }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLLIElement>({
    count: events.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => TOOL_EVENT_ROW_HEIGHT,
    overscan: TOOL_EVENTS_OVERSCAN,
    getItemKey: (index) => events[index]?.key ?? index,
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) =>
        cb(rect.height > 0 ? rect : { width: rect.width, height: TOOL_EVENTS_VIEWPORT_HEIGHT }),
      ),
  });
  return (
    <div
      ref={scrollRef}
      className="te-viewport"
      style={{ height: TOOL_EVENTS_VIEWPORT_HEIGHT }}
      tabIndex={0}
      role="group"
      aria-label={`过程事件虚拟列表，共 ${events.length} 条`}
      data-testid="tool-events-virtual"
    >
      <ol className="te-list te-virtual" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const event = events[item.index];
          if (!event) return null;
          return (
            <ToolEventRow
              key={String(item.key)}
              event={event}
              style={{ height: item.size, transform: `translateY(${item.start}px)` }}
            />
          );
        })}
      </ol>
    </div>
  );
}

interface ToolEventListProps {
  events: readonly ToolEventView[];
  active: boolean;
  history: ToolEventsCache | undefined;
  onRetry: () => void;
  onMore: () => void;
}

function ToolEventList({ events, active, history, onRetry, onMore }: ToolEventListProps) {
  const loading = history?.status === 'loading';
  const error = history?.status === 'error' ? history.error : null;
  const archived = history?.loaded === true && history.terminal;
  const source = archived ? '已归档 · span_tool_events' : active ? '实时 · run:agent-event' : null;
  return (
    <section className="tool-events" aria-label="过程事件" data-source={archived ? 'archive' : active ? 'live' : 'none'}>
      <div className="te-head">
        <span>过程事件</span>
        <span className="te-count" data-testid="tool-event-count">
          {events.length}
        </span>
        {source && <span className="te-source">{source}</span>}
      </div>
      {error && (
        <div className="te-error" role="alert">
          <span>
            回读历史过程事件失败：<code>{error.code}</code> {error.message}
          </span>
          <button type="button" className="mini-btn" onClick={onRetry}>
            <Icon icon={RotateCw} size="xs" />
            重新回读
          </button>
        </div>
      )}
      {events.length === 0 ? (
        <p className="te-empty">
          {loading
            ? '正在回读历史过程事件（span_tool_events）…'
            : active
              ? '等待工具调用事件…'
              : archived
                ? '该 span 没有记录过程事件；完整过程请查看下方原始流。'
                : '尚未读取到过程事件；完整过程请查看下方原始流。'}
        </p>
      ) : events.length > TOOL_EVENTS_VIRTUAL_THRESHOLD ? (
        <VirtualToolEventList events={events} />
      ) : (
        <ol className="te-list">
          {events.map((event) => (
            <ToolEventRow key={event.key} event={event} />
          ))}
        </ol>
      )}
      {history?.nextCursor != null && (
        <div className="te-foot">
          <span>已回读 {formatCount(history.items.length)} 条 · 每页 500 条</span>
          <button type="button" className="mini-btn" disabled={loading} onClick={onMore}>
            {loading ? '读取中…' : '加载更多过程事件'}
          </button>
        </div>
      )}
    </section>
  );
}

type UsageTone = ReturnType<typeof readSpanUsage>['status'];

function usageText(span: SpanView, live: SpanLive | undefined): { text: string; title: string; status: UsageTone } {
  const reading = readSpanUsage(span, live);
  if (reading.status === 'not_recorded') {
    return { text: 'Token 未记录', title: '该 CLI 的解析器不提供用量（未记录，不显示为 0）', status: reading.status };
  }
  if (reading.status === 'not_reported' || reading.usage === null) {
    return {
      text: 'Token 未上报',
      title: isActiveSpanState(span.state)
        ? '运行中尚未收到用量事件'
        : '解析器支持用量，但本次没有上报（未上报，不显示为 0）',
      status: 'not_reported',
    };
  }
  const { input, output, cached } = reading.usage;
  const fmt = (value: number | null): string => (value === null ? '未记录' : formatCount(value));
  return {
    text: `Token ${fmt(input)} / ${fmt(output)}`,
    title: `输入 ${fmt(input)} · 输出 ${fmt(output)}${cached !== null ? ` · 缓存 ${formatCount(cached)}` : ''}${
      span.usage ? ' · 已归档（span_usage）' : ' · 运行期实时'
    }`,
    status: 'recorded',
  };
}

function timingTitle(span: SpanView): string {
  const dispatchedAt = spanDispatchedAt(span);
  const base = '耗时（开始 → 结束；运行中为已运行时长）';
  if (dispatchedAt === null) return base;
  const queued = formatDuration(dispatchedAt - span.queuedAt) ?? '未记录';
  const boot = span.startedAt === null ? '未记录' : (formatDuration(span.startedAt - dispatchedAt) ?? '未记录');
  return `${base} · 排队 → 派发 ${queued} · 派发 → 启动 ${boot}`;
}

export interface AgentSpanCardProps {
  span: SpanView;
  /** 单 span 轮次时的 turn.replyText（span.finalText 缺失时兜底）。 */
  fallbackReply: string | null;
  refs: readonly string[];
  project: Project | null;
}

export const AgentSpanCard = memo(function AgentSpanCard({ span, fallbackReply, refs, project }: AgentSpanCardProps) {
  const live = useChatStore((state) => state.live[span.id]);
  const toolEvents = useChatStore((state) => selectSpanToolEvents(state, span));
  const history = useChatStore((state) => state.toolHistory[span.id]);
  const watchToolEvents = useChatStore((state) => state.watchToolEvents);
  const loadToolEvents = useChatStore((state) => state.loadToolEvents);
  const step = spanStep(span);
  const stepRunId = step?.runId ?? null;
  const run = useOrchestrationStore((state) => (stepRunId === null ? undefined : state.runs[stepRunId]));
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const active = isActiveSpanState(span.state);
  const now = useNowWhile(active);
  const remote = isRemoteSpan(span);
  // FE-09：taskId 中途到达——run:span 迟到时以 AgentEvent::RemoteJob 兜底（只补空缺），阶段文案平滑切换
  const remoteView = useMemo(() => (remote ? withLiveRemote(span, live) : span), [remote, span, live]);

  // §0.8 第 6 条：面板展开期间登记过程事件订阅（终态 / 无运行期缓存时回读 span_tool_events）
  useEffect(() => {
    if (!expanded) return undefined;
    return watchToolEvents(span.id);
  }, [expanded, span.id, watchToolEvents]);

  const identity = spanIdentity(span);
  const tone = stateTone(span.state);
  const elapsed = formatDuration(spanElapsedMs(span, now));
  const usage = usageText(span, live);
  const liveText = live?.text ? live.text : null;
  const body = span.finalText ?? fallbackReply ?? liveText;
  const toolArtifacts = toolEventArtifacts(toolEvents);
  const totalLines = Math.max(span.transcriptLines, live?.tickLines ?? 0);
  const limit = remote ? remoteReplyLimit(body) : null;
  const badge = step ? stepBadgeText(step, run ?? null) : null;

  return (
    <article
      className={`span-card role-${roleTone(span.role)} state-${span.state}${remote ? ' is-remote' : ''}${step ? ' is-step' : ''}`}
      data-span-id={span.id}
      data-runner={span.runner}
      data-state={span.state}
      data-step-kind={step?.kind}
      aria-label={`${roleLabel(span.role)} 回复，${stateLabel(span.state)}`}
    >
      <header className="sc-head">
        <span className="sc-avatar" aria-hidden="true">
          {roleLabel(span.role).slice(0, 1)}
        </span>
        <span className="sc-ident" data-testid="span-identity" title={identity.join(' · ')}>
          {identity.map((part, index) => (
            <span key={index} className={`sc-seg seg-${index}${remote && index === 4 ? ' is-via' : ''}`}>
              {part}
            </span>
          ))}
        </span>
        {badge && (
          <span className="step-badge" data-testid="step-badge" title={`编排步骤：${badge}`}>
            {badge}
          </span>
        )}
        <span className={`pill-badge ${tone === 'idle' ? '' : tone}`} data-testid="span-state">
          {stateLabel(span.state)}
        </span>
        <span className="sc-metrics">
          <span className="sc-metric" title={timingTitle(span)}>
            {elapsed ?? (span.state === 'queued' ? '未开始' : '未记录')}
          </span>
          <span className="sc-metric" title={usage.title} data-usage={usage.status} data-testid="span-usage">
            {usage.text}
          </span>
        </span>
      </header>

      {remote && <RemoteStatusBar span={remoteView} />}

      <div className="sc-body">
        {body !== null && body.trim() !== '' ? (
          <MarkdownView source={body} />
        ) : active ? (
          <p className="sc-placeholder">
            {remote ? `${span.execNode} 远端执行中：远端传输不推送增量正文，完成后一次性返回远端回复。` : '等待输出…'}
          </p>
        ) : span.errorCode === null ? (
          <p className="sc-placeholder">（没有回复正文）</p>
        ) : null}
      </div>

      {limit && (body !== null || active) && (
        <p className={`limit-hint${limit.near ? ' is-near' : ''}`} data-testid="remote-limit-hint">
          <Icon icon={Info} size="xs" />
          {body !== null
            ? `远端正文上限 ${formatCount(limit.max)} 字符 · 当前 ${formatCount(limit.chars)}${limit.near ? ' · 已接近上限，更长内容将改走产物文件' : ''}`
            : `远端正文上限 ${formatCount(limit.max)} 字符，完成后一次性返回`}
        </p>
      )}

      {(refs.length > 0 || toolArtifacts.length > 0) && (
        <div className="sc-artifacts">
          <ArtifactChips projectId={project?.id ?? null} paths={refs} source="ref" label="@引用" />
          <ArtifactChips projectId={project?.id ?? null} paths={toolArtifacts} source="tool" label="工具产物" />
        </div>
      )}

      <SpanRemedies span={remoteView} project={project} />

      <div className="sc-process">
        <button
          type="button"
          className="sc-toggle"
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => setExpanded((v) => !v)}
        >
          <Icon icon={ChevronRight} size="xs" className="sc-chevron" />
          <Icon icon={ListTree} size="xs" />
          过程事件 + 原始 stream-json
          <span className="sc-toggle-meta">
            {toolEvents.length} 事件 · {formatCount(totalLines)} 行
          </span>
        </button>
        {expanded && (
          <div className="sc-panel" id={panelId}>
            <ToolEventList
              events={toolEvents}
              active={active}
              history={history}
              onRetry={() => void loadToolEvents(span.id, { reset: true })}
              onMore={() => void loadToolEvents(span.id)}
            />
            <TranscriptViewer span={span} />
          </div>
        )}
      </div>
    </article>
  );
});
