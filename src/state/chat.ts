/**
 * 对话工作台 store（FE-04 · CP §8.1 的 `sessions` + `runs` 两个 store 在 M1 合并为本文件；FE-09 真实 IPC 收敛）。
 *
 * 数据流：
 *   - open(sessionId)：session_detail 读取当前会话的 turns / spans（快照）。StrictMode 的重复调用与同一会话的
 *     重复打开会被跳过；切换会话时以 loadToken 丢弃过期响应。快照中的会话摘要同步回侧栏（updatedAt 乱序保护）。
 *   - 增量（FE-09 · FA-08，以 src-tauri/src/runs/{service,pump}.rs 的真实推送语义为准）：
 *     · `run:span`：按 rev 单调合并。后端每次归档一批原始行也会 rev + 1 但不推送事件，rev 跳号是正常现象；
 *       latestSpans 保存「快照 ∪ 事件」中 rev 最大的版本，快照返回较旧版本时不回退。未知 turn / 快照之后仍找不到
 *       turn 的孤儿 span → 静默刷新 session_detail（每个 span 有次数上限）。根 span 进入终态时
 *       仅在命中 replySpanId（或 M1 非编排根 span）时同步 turn.replyText。
 *     · `run:agent-event`：同一原始行可派生多条事件（如 usage + result 共用 sourceSeq），textDelta 合并后以最后一行的
 *       seq 推送，Unknown / Malformed 不推送 → sourceSeq 跳号是正常的，**不**据此判定缺口。去重：sourceSeq 小于已应用
 *       的最大值 → 过期丢弃；等于 → 同 seq 内按事件指纹去重；同一负载对象被多个订阅者投递 → 按对象身份去重。
 *       `remoteTask` 记录远端任务 ID（run:span 迟到时兜底展示，见 withLiveRemote）。
 *     · `run:transcript-tick`：记录 lastSeq / lines（单调，回退的 tick 被忽略）。
 *   - 原始流分页缓存：LRU 保留 TRANSCRIPT_CACHE_SPANS 个 span；transcript_page **必传 limit**（1..=2000，G0 R3）。
 *     缺口补洞：原始流面板打开（watchTranscript）的 span 读到末尾（eof）后，只要 tick / agent-event 的 sourceSeq /
 *     run:span.transcriptLines 报告的游标超过本地缓存，就以 afterSeq 自动续读，直到与后端一致；面板关闭的 span 不发请求。
 *   - 未知 span 的 agent-event / tick（例如重载期间错过了 run:span）→ 每个 span 至多触发一次静默刷新。
 *
 * 过程事件独立分页（LRU 3）：运行期优先实时缓存，终态由 span_tool_events 的归档页接管。
 * 本文件只经 src/ipc/client.ts 与 src/ipc/events.ts 通信，不引用开发态 mock（G0）。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { decodeToolDetail } from '../ipc/toolDetails';
import { toAppError, type AppError } from '../ipc/errors';
import { useIpcEvent } from '../ipc/events';
import {
  LIMITS,
  isActiveSpanState,
  type AgentEventPayload,
  type OrchestrationRunView,
  type ShapeType,
  type SpanToolEvent,
  type SpanView,
  type TranscriptLine,
  type TranscriptTickPayload,
  type TurnView,
} from '../ipc/types';
import { useOrchestrationStore } from './orchestration';
import { useWorkspaceStore, type LoadStatus } from './projects';

/** transcript_page 每页行数（必须显式传入；取值 1..=LIMITS.transcriptPageMax）。 */
export const TRANSCRIPT_PAGE_LIMIT = 500;
/** 原始流分页缓存保留的 span 数（CP §8.1：LRU 3）。 */
export const TRANSCRIPT_CACHE_SPANS = 3;
/** 运行期增量（文本 / 工具事件 / 用量）缓存的 span 上限。 */
export const LIVE_CACHE_SPANS = 24;
export const TOOL_EVENTS_CACHE_SPANS = 3;
export const TOOL_EVENTS_PAGE_LIMIT = LIMITS.spanToolEventsPageMax;
/** 收到未知 turn 的 span 时，静默刷新快照的合并窗口。 */
export const REFRESH_DEBOUNCE_MS = 120;
/** 自动补洞时单次连续续读的页数上限（其余等下一次 tick / 滚动 / 「加载更多」）。 */
export const TRANSCRIPT_FOLLOW_MAX_PAGES = 8;
/** 同一 span 因「快照中找不到」触发静默刷新的次数上限（防止异常数据导致刷新风暴）。 */
export const ORPHAN_REFRESH_LIMIT = 2;

export type ToolEventStatus = 'running' | 'ok' | 'failed' | 'unknown';

export interface ToolEventView {
  /** 同一 span 的实时与归档条目使用同一身份。 */
  key: string;
  sourceSeq: number | null;
  callId: string | null;
  shape: ShapeType;
  name: string;
  target: string | null;
  status: ToolEventStatus;
  durationMs: number | null;
  detail?: Record<string, unknown>;
}

export interface UsageView {
  input: number | null;
  output: number | null;
  cached: number | null;
}

export interface SpanLive {
  /** 增量文本（textDelta 累加；message 为整段）。终态以 span.finalText 为准。 */
  text: string;
  toolEvents: ToolEventView[];
  usage: UsageView | null;
  resultDurationMs: number | null;
  lastSourceSeq: number;
  tickLastSeq: number;
  tickLines: number;
  /** FE-09：lastSourceSeq 这一行已应用事件的指纹（同 seq 多事件去重）。 */
  seqKeys?: readonly string[];
  /** FE-09：`AgentEvent::RemoteTask` 带来的远端任务 ID（run:span 迟到时兜底展示）。 */
  remoteTaskId?: string | null;
  remoteState?: string | null;
}

export interface TranscriptCache {
  status: LoadStatus;
  error: AppError | null;
  lines: TranscriptLine[];
  /** 已加载的最大 seq；-1 = 尚未加载。 */
  lastSeq: number;
  /** 最近一页已到达后端当前末尾（transcripts.rs：本页之后没有更多行）。 */
  eof: boolean;
}

export interface ToolEventsCache {
  status: LoadStatus;
  error: AppError | null;
  items: SpanToolEvent[];
  events: ToolEventView[];
  nextCursor: string | null;
  loaded: boolean;
  /** true means the first page was requested after observing terminal state. */
  terminal: boolean;
}

export interface ChatSnapshot {
  sessionId: string | null;
  status: LoadStatus;
  error: AppError | null;
  turns: TurnView[];
  /** 当前会话 span 的最新版本（快照 ∪ 事件中 rev 最大者）：快照返回较旧版本时以此为准，避免竞态回退。 */
  latestSpans: Record<string, SpanView>;
  live: Record<string, SpanLive>;
  liveOrder: string[];
  transcripts: Record<string, TranscriptCache>;
  transcriptOrder: string[];
  toolHistory: Record<string, ToolEventsCache>;
  toolHistoryOrder: string[];
}

export interface ChatActions {
  /** 打开会话（null = 清空）；同一会话已在加载 / 已就绪时跳过，force 重新读取。 */
  open(sessionId: string | null, options?: { force?: boolean }): Promise<void>;
  /** 静默刷新当前会话快照（不清空列表、不显示骨架）。 */
  refresh(): Promise<void>;
  reconcileRun(run: OrchestrationRunView): void;
  applySpan(span: SpanView): void;
  applyAgentEvent(payload: AgentEventPayload): void;
  applyTick(payload: TranscriptTickPayload): void;
  /** 读取下一页原始流（reset = 从头读取）；limit 恒为 TRANSCRIPT_PAGE_LIMIT。 */
  loadTranscript(spanId: string, options?: { reset?: boolean }): Promise<void>;
  /**
   * FE-09：原始流面板挂载时调用（返回幂等的退订函数）。尚无缓存时读取第一页；面板打开期间该 span 自动补洞。
   * 被 LRU 淘汰的缓存不会自动重读（由面板提供「重新读取」）。
   */
  watchTranscript(spanId: string): () => void;
  /** FE-09：已读到末尾的缓存落后于 hintLastSeq / 已知游标时续读（只作用于已有缓存且面板打开的 span）。 */
  syncTranscript(spanId: string, hintLastSeq?: number): void;
  /** Open the process panel; retain live data until terminal archival data arrives. */
  watchToolEvents(spanId: string): () => void;
  loadToolEvents(spanId: string, options?: { reset?: boolean }): Promise<void>;
}

export type ChatStore = ChatSnapshot & ChatActions;

export function initialChatSnapshot(): ChatSnapshot {
  return {
    sessionId: null,
    status: 'idle',
    error: null,
    turns: [],
    latestSpans: {},
    live: {},
    liveOrder: [],
    transcripts: {},
    transcriptOrder: [],
    toolHistory: {},
    toolHistoryOrder: [],
  };
}

/* ───────────────────────── 纯函数工具 ───────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isSpanView(value: unknown): value is SpanView {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.sessionId === 'string' &&
    typeof value.turnId === 'string' &&
    typeof value.rev === 'number'
  );
}

function isReplySpan(span: SpanView, turn: TurnView): boolean {
  if (turn.replySpanId != null) return span.id === turn.replySpanId;
  return turn.orchestration == null && span.parentSpanId === null;
}

export function isTerminalRoot(span: SpanView, turn: TurnView): boolean {
  return !isActiveSpanState(span.state) && isReplySpan(span, turn);
}

function sortTurns(turns: readonly TurnView[]): TurnView[] {
  return [...turns].sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
}

/** 用 rev 缓存修正快照中的 span（快照可能早于已收到的事件）；终态根 span 同步 turn.replyText。 */
function mergeLatest(turns: readonly TurnView[], latest: Readonly<Record<string, SpanView>>): TurnView[] {
  return turns.map((turn) => {
    let changed = false;
    let replyText = turn.replyText;
    const spans = turn.spans.map((span) => {
      const newer = latest[span.id];
      if (newer && newer.rev > span.rev) {
        changed = true;
        if (isTerminalRoot(newer, turn)) replyText = newer.finalText;
        return newer;
      }
      return span;
    });
    return changed ? { ...turn, spans, replyText } : turn;
  });
}

/** 快照里比缓存更新的 span 写回缓存（latestSpans = 快照 ∪ 事件中 rev 最大者）。 */
function absorbSnapshot(
  latest: Readonly<Record<string, SpanView>>,
  turns: readonly TurnView[],
): Record<string, SpanView> {
  let next: Record<string, SpanView> | null = null;
  for (const turn of turns) {
    for (const span of turn.spans) {
      const known = latest[span.id];
      if (known && known.rev >= span.rev) continue;
      next ??= { ...latest };
      next[span.id] = span;
    }
  }
  return next ?? (latest as Record<string, SpanView>);
}

/** LRU：把 key 移到队尾，超出上限时从队首淘汰；返回新队列与被淘汰的 key。 */
export function touchLru(order: readonly string[], key: string, max: number): { order: string[]; evicted: string[] } {
  const next = order.filter((k) => k !== key);
  next.push(key);
  const evicted: string[] = [];
  while (next.length > max) {
    const first = next.shift();
    if (first !== undefined) evicted.push(first);
  }
  return { order: next, evicted };
}

function omitKeys<T>(record: Readonly<Record<string, T>>, keys: readonly string[]): Record<string, T> {
  if (keys.length === 0) return record as Record<string, T>;
  const next = { ...record };
  for (const key of keys) delete next[key];
  return next;
}

const encoder = new TextEncoder();

export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

export interface HistoryCarry {
  turns: number;
  bytes: number;
  maxTurns: number;
  maxBytes: number;
}

/** 根 span 全部以失败 / 中断结束的轮次：后端拼接上文时不携带（prompt.rs 只取 reply span = done 的轮次）。 */
function failedTurn(turn: TurnView): boolean {
  const roots = turn.spans.filter((span) => isReplySpan(span, turn));
  return roots.length > 0 && roots.every((span) => span.state === 'failed' || span.state === 'interrupted');
}

/**
 * 下一轮会携带的上文（定稿 §6.7，与后端拼接规则一致）：从最近一轮向前取已完成（有 replyText）的轮次，
 * 最多 maxTurns 轮；累计字节超过 maxBytes 时停止（整轮丢弃，不截断半轮）。
 */
export function computeHistoryCarry(
  turns: readonly TurnView[],
  maxTurns: number = LIMITS.historyMaxTurns,
  maxBytes: number = LIMITS.historyMaxBytes,
): HistoryCarry {
  let count = 0;
  let bytes = 0;
  for (let i = turns.length - 1; i >= 0 && count < maxTurns; i -= 1) {
    const turn = turns[i];
    if (turn.replyText === null || failedTurn(turn)) continue;
    const size = utf8Length(turn.userPrompt) + utf8Length(turn.replyText);
    if (bytes + size > maxBytes) break;
    count += 1;
    bytes += size;
  }
  return { turns: count, bytes, maxTurns, maxBytes };
}

function emptyLive(): SpanLive {
  return {
    text: '',
    toolEvents: [],
    usage: null,
    resultDurationMs: null,
    lastSourceSeq: -1,
    tickLastSeq: -1,
    tickLines: 0,
  };
}

/** 事件指纹：同一 sourceSeq 内区分不同事件（kind + 负载）。 */
export function agentEventKey(event: unknown): string {
  try {
    const text = JSON.stringify(event);
    return typeof text === 'string' ? text : String(event);
  } catch {
    return String(event);
  }
}

function sequencedToolKey(spanId: string, seq: number, shape: ShapeType, title: string): string {
  return JSON.stringify([spanId, seq, shape, title]);
}

function archivedToolKey(item: SpanToolEvent): string {
  return item.sourceSeq === null
    ? JSON.stringify([item.spanId, item.occurredAt, item.id])
    : sequencedToolKey(item.spanId, item.sourceSeq, item.shape, item.title);
}

export function mergeToolEventPages(existing: readonly SpanToolEvent[], incoming: readonly SpanToolEvent[]): SpanToolEvent[] {
  const merged = new Map(existing.map((item) => [archivedToolKey(item), item]));
  for (const item of incoming) merged.set(archivedToolKey(item), item);
  return [...merged.values()]
    .sort((a, b) => a.occurredAt - b.occurredAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function toolStatus(ok: boolean | null): ToolEventStatus {
  return ok === true ? 'ok' : ok === false ? 'failed' : 'unknown';
}

function archivedToolView(item: SpanToolEvent): ToolEventView {
  const detail = decodeToolDetail(item.detail);
  return {
    key: archivedToolKey(item),
    sourceSeq: item.sourceSeq,
    callId: item.callId,
    shape: item.shape,
    name: item.title,
    target: item.target,
    status: toolStatus(item.ok),
    durationMs: item.durationMs,
    ...(detail && Object.keys(detail).length > 0 ? { detail } : {}),
  };
}

/**
 * 归并一条 agent 事件（纯函数）。sourceSeq 小于已应用的最大值 → 过期丢弃；等于 → 同一原始行派生的另一条事件，
 * 指纹相同才视为重复；大于 → 新行。重复或过期时原样返回同一对象。
 */
export function reduceAgentEvent(live: SpanLive, spanId: string, payload: AgentEventPayload): SpanLive {
  const seq =
    typeof payload.sourceSeq === 'number' && Number.isFinite(payload.sourceSeq)
      ? payload.sourceSeq
      : live.lastSourceSeq + 1;
  if (seq < live.lastSourceSeq) return live;
  const event = payload.event;
  const key = agentEventKey(event);
  const seen = seq === live.lastSourceSeq ? (live.seqKeys ?? []) : [];
  if (seen.includes(key)) return live;
  const next: SpanLive = { ...live, lastSourceSeq: seq, seqKeys: [...seen, key] };
  if (!isRecord(event)) return next;
  switch (event.kind) {
    case 'textDelta':
      next.text = live.text + (typeof event.text === 'string' ? event.text : '');
      break;
    case 'message':
      if (typeof event.text === 'string' && event.text !== '') {
        next.text = live.text === '' ? event.text : `${live.text}\n\n${event.text}`;
      }
      break;
    case 'toolCall': {
      const toolKey = sequencedToolKey(spanId, seq, event.shape, event.name);
      if (live.toolEvents.some((item) => item.key === toolKey)) break;
      next.toolEvents = [
        ...live.toolEvents,
        {
          key: toolKey,
          sourceSeq: seq,
          callId: event.callId ?? null,
          shape: event.shape,
          name: event.name,
          target: event.target ?? null,
          status: event.callId === null ? 'unknown' : 'running',
          durationMs: null,
          ...(event.detail === undefined ? {} : { detail: event.detail }),
        },
      ];
      break;
    }
    case 'toolResult': {
      const list = [...live.toolEvents];
      let index = -1;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const item = list[i];
        if (item.status !== 'running') continue;
        if (event.callId != null && item.callId === event.callId) {
          index = i;
          break;
        }
      }
      if (index !== -1) {
        const previous = list[index];
        list[index] = {
          ...previous,
          status: toolStatus(event.ok),
          durationMs: event.durationMs ?? null,
          ...(event.detail === undefined ? {} : {
            detail: { ...previous.detail, ...event.detail },
          }),
        };
      } else {
        const shape = event.shape ?? 'tool';
        const name = event.name ?? 'ToolResult';
        const toolKey = sequencedToolKey(spanId, seq, shape, name);
        if (list.some((item) => item.key === toolKey)) break;
        list.push({
          key: toolKey, sourceSeq: seq, callId: event.callId, shape, name,
          target: null, status: toolStatus(event.ok), durationMs: event.durationMs ?? null,
          ...(event.detail === undefined ? {} : { detail: event.detail }),
        });
      }
      next.toolEvents = list;
      break;
    }
    case 'usage':
      next.usage = { input: event.input ?? null, output: event.output ?? null, cached: event.cached ?? null };
      break;
    case 'result':
      next.resultDurationMs = event.durationMs ?? null;
      if (typeof event.finalText === 'string' && event.finalText !== '' && live.text === '') {
        next.text = event.finalText;
      }
      break;
    case 'remoteTask':
      if (typeof event.taskId === 'string' && event.taskId !== '') {
        next.remoteTaskId = event.taskId;
        next.remoteState = typeof event.state === 'string' ? event.state : null;
      }
      break;
    default:
      break;
  }
  return next;
}

/**
 * FE-09：MacBridgeCliRunner 先推送 remoteTaskId = null 的运行中 span，拿到 taskId 后再推 `run:span` 与
 * `AgentEvent::RemoteTask`。run:span 迟到（或重载期间错过）时用 agent 事件兜底，只补空缺、不覆盖后端快照。
 */
export function withLiveRemote(span: SpanView, live: SpanLive | undefined): SpanView {
  if (!live?.remoteTaskId || span.remoteTaskId !== null || !isActiveSpanState(span.state)) return span;
  return { ...span, remoteTaskId: live.remoteTaskId, remoteState: span.remoteState ?? live.remoteState ?? null };
}

/* ───────────────────────── store ───────────────────────── */

let loadToken = 0;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
/** 原始流面板打开中的 span → 订阅计数（只有这些 span 会自动补洞）。 */
const transcriptWatchers = new Map<string, number>();
const toolEventWatchers = new Map<string, number>();
/** 因「快照中找不到」触发过静默刷新的 span → 次数。 */
const orphanRefreshes = new Map<string, number>();
/** 已应用的 agent 事件负载对象（events.ts 把同一对象投递给全部订阅者：按身份去重）。 */
let seenPayloads = new WeakSet<object>();

function cancelRefresh(): void {
  if (refreshTimer !== null) clearTimeout(refreshTimer);
  refreshTimer = null;
}

function bumpOrphan(spanId: string, limit: number = ORPHAN_REFRESH_LIMIT): boolean {
  const count = orphanRefreshes.get(spanId) ?? 0;
  if (count >= limit) return false;
  orphanRefreshes.set(spanId, count + 1);
  return true;
}

export const useChatStore = create<ChatStore>()((set, get) => {
  const scheduleRefresh = (): void => {
    if (refreshTimer !== null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void get().refresh();
    }, REFRESH_DEBOUNCE_MS);
  };

  const withLive = (spanId: string, update: (live: SpanLive) => SpanLive): void => {
    set((state) => {
      const current = state.live[spanId] ?? emptyLive();
      const updated = update(current);
      if (updated === current && state.live[spanId]) return state;
      const { order, evicted } = touchLru(state.liveOrder, spanId, LIVE_CACHE_SPANS);
      return { live: { ...omitKeys(state.live, evicted), [spanId]: updated }, liveOrder: order };
    });
  };

  const knownSpan = (spanId: string): SpanView | null => {
    const state = get();
    return state.latestSpans[spanId] ?? findSpan(state.turns, spanId);
  };

  const pullToolEvents = async (spanId: string, reset: boolean): Promise<void> => {
    const state = get();
    const span = knownSpan(spanId);
    const terminal = span !== null && !isActiveSpanState(span.state);
    const before = state.toolHistory[spanId];
    if (!terminal && (state.live[spanId]?.lastSourceSeq ?? -1) >= 0) return;
    const replace = reset || !before || before.terminal !== terminal;
    if (before?.status === 'loading' && before.terminal === terminal) return;
    const { order, evicted } = touchLru(state.toolHistoryOrder, spanId, TOOL_EVENTS_CACHE_SPANS);
    const base: ToolEventsCache = replace
      ? { status: 'idle', error: null, items: [], events: before?.events ?? [], nextCursor: null, loaded: false, terminal }
      : before;
    if (base.loaded && base.nextCursor === null) {
      set({ toolHistoryOrder: order });
      return;
    }
    const loading: ToolEventsCache = { ...base, status: 'loading', error: null };
    set({ toolHistory: { ...omitKeys(state.toolHistory, evicted), [spanId]: loading }, toolHistoryOrder: order });
    const commit = (cache: ToolEventsCache): void => {
      set((current) => current.toolHistory[spanId] === loading
        ? { toolHistory: { ...current.toolHistory, [spanId]: cache } }
        : current);
    };
    try {
      const page = await ipc.spanToolEvents({
        spanId,
        limit: TOOL_EVENTS_PAGE_LIMIT,
        ...(base.nextCursor === null ? {} : { cursor: base.nextCursor }),
      });
      const items = mergeToolEventPages(base.items, page.items.filter((item) => item.spanId === spanId));
      commit({
        ...base, status: 'ready', loaded: true, items, events: items.map(archivedToolView),
        nextCursor: page.nextCursor === base.nextCursor ? null : page.nextCursor,
      });
    } catch (error) {
      commit({ ...base, status: 'error', error: toAppError(error) });
    }
  };

  const ensureToolEvents = (spanId: string, touch = false): void => {
    if (!toolEventWatchers.has(spanId)) return;
    const state = get();
    const cache = state.toolHistory[spanId];
    const span = knownSpan(spanId);
    const terminal = span !== null && !isActiveSpanState(span.state);
    if (!cache || cache.terminal !== terminal || (touch && cache.status === 'error')) {
      void pullToolEvents(spanId, cache?.terminal !== terminal);
    } else if (touch && state.toolHistoryOrder.at(-1) !== spanId) {
      set({ toolHistoryOrder: touchLru(state.toolHistoryOrder, spanId, TOOL_EVENTS_CACHE_SPANS).order });
    }
  };

  /** 后端已归档的最大 seq（tick / agent-event 的 sourceSeq / span.transcriptLines 中的最大者）；-1 = 未知。 */
  const knownTranscriptSeq = (spanId: string): number => {
    const live = get().live[spanId];
    let known = live ? Math.max(live.tickLastSeq, live.lastSourceSeq) : -1;
    const span = knownSpan(spanId);
    if (span && span.transcriptLines > 0) known = Math.max(known, span.transcriptLines - 1);
    return known;
  };

  /** 面板打开、已读到末尾、且后端游标更新时续读（自动补洞）。 */
  const followTranscript = (spanId: string, hint = -1): void => {
    if (!transcriptWatchers.has(spanId)) return;
    const cache = get().transcripts[spanId];
    if (!cache || cache.status !== 'ready' || !cache.eof) return;
    if (Math.max(hint, knownTranscriptSeq(spanId)) <= cache.lastSeq) return;
    void pullTranscript(spanId, false, 0);
  };

  /** 未知 span 的事件（可能错过了 run:span）：当前会话已就绪时静默刷新一次快照。 */
  const probeUnknownSpan = (spanId: string): void => {
    const state = get();
    if (state.sessionId === null || state.status !== 'ready') return;
    if (knownSpan(spanId) !== null) return;
    if (bumpOrphan(spanId, 1)) scheduleRefresh();
  };

  /**
   * 读取一页原始流。follow = null：用户触发（首屏 / 加载更多）；数字：自动补洞的连续页序号。
   * 面板打开期间，读到的仍落后于后端已知游标时继续续读（每次最多 TRANSCRIPT_FOLLOW_MAX_PAGES 页）。
   */
  const pullTranscript = async (spanId: string, reset: boolean, follow: number | null): Promise<void> => {
    const before = get().transcripts[spanId];
    if (before?.status === 'loading') return;
    const base: TranscriptCache =
      reset || !before ? { status: 'idle', error: null, lines: [], lastSeq: -1, eof: false } : before;
    const touched = touchLru(get().transcriptOrder, spanId, TRANSCRIPT_CACHE_SPANS);
    set((state) => ({
      transcripts: { ...omitKeys(state.transcripts, touched.evicted), [spanId]: { ...base, status: 'loading', error: null } },
      transcriptOrder: touched.order,
    }));
    let incomingCount = 0;
    try {
      // limit 必填（G0 R3）：恒显式传入，取值 1..=LIMITS.transcriptPageMax
      const page = await ipc.transcriptPage(
        base.lastSeq >= 0
          ? { spanId, afterSeq: base.lastSeq, limit: TRANSCRIPT_PAGE_LIMIT }
          : { spanId, limit: TRANSCRIPT_PAGE_LIMIT },
      );
      const incoming = Array.isArray(page?.lines) ? page.lines.filter((line) => line.seq > base.lastSeq) : [];
      incomingCount = incoming.length;
      const lines = incoming.length > 0 ? [...base.lines, ...incoming] : base.lines;
      const lastSeq = lines.length > 0 ? lines[lines.length - 1].seq : base.lastSeq;
      set((state) => {
        if (!state.transcripts[spanId]) return state; // 已被 LRU 淘汰
        return {
          transcripts: {
            ...state.transcripts,
            [spanId]: { status: 'ready', error: null, lines, lastSeq, eof: page?.eof === true },
          },
        };
      });
    } catch (error) {
      set((state) => {
        if (!state.transcripts[spanId]) return state;
        return {
          transcripts: {
            ...state.transcripts,
            [spanId]: { ...base, status: 'error', error: toAppError(error) },
          },
        };
      });
      return;
    }
    // 自动补洞：只对面板打开的 span，且必须有进展（防止空页循环）
    const depth = follow ?? 0;
    if (incomingCount === 0 || depth + 1 >= TRANSCRIPT_FOLLOW_MAX_PAGES || !transcriptWatchers.has(spanId)) return;
    const cache = get().transcripts[spanId];
    if (!cache || cache.status !== 'ready') return;
    const behind = cache.eof ? knownTranscriptSeq(spanId) > cache.lastSeq : follow !== null;
    if (behind) void pullTranscript(spanId, false, depth + 1);
  };

  const fetchDetail = async (sessionId: string, silent: boolean): Promise<void> => {
    loadToken += 1;
    const token = loadToken;
    if (!silent) set({ status: 'loading', error: null });
    try {
      const detail = await ipc.sessionDetail({ sessionId });
      if (token !== loadToken || get().sessionId !== sessionId) return;
      const raw = Array.isArray(detail?.turns) ? detail.turns : [];
      const state = get();
      const turns = mergeLatest(sortTurns(raw), state.latestSpans);
      const latestSpans = absorbSnapshot(state.latestSpans, turns);
      set({ status: 'ready', error: null, turns, latestSpans });
      const orch = useOrchestrationStore.getState();
      for (const turn of turns) {
        const ref = turn.orchestration;
        const run = ref && orch.runs[ref.runId];
        if (ref && (!run || run.state !== ref.state ||
          (run.decisions.find((item) => item.state === 'pending')?.id ?? null) !== ref.pendingDecisionId ||
          run.summarySpanId !== (turn.replySpanId ?? null))) {
          void orch.loadRun(ref.runId).catch(() => undefined);
        }
      }
      // 快照中的会话摘要回写侧栏（updatedAt 较旧时被 projects store 忽略）
      if (detail?.session) useWorkspaceStore.getState().applySessionChanged(detail.session);
      // 孤儿 span：事件先到、快照仍没有其 turn → 再静默刷新（有上限）
      const turnIds = new Set(turns.map((t) => t.id));
      const orphans = Object.values(latestSpans).filter((span) => !turnIds.has(span.turnId));
      if (orphans.length > 0 && orphans.some((span) => bumpOrphan(span.id))) scheduleRefresh();
      for (const span of Object.values(latestSpans)) followTranscript(span.id, span.transcriptLines - 1);
      for (const spanId of toolEventWatchers.keys()) {
        if (latestSpans[spanId]) ensureToolEvents(spanId);
      }
    } catch (error) {
      if (token !== loadToken || get().sessionId !== sessionId) return;
      if (silent && get().status === 'ready') {
        console.warn('[chat] 静默刷新会话失败，保留现有内容', error);
        return;
      }
      set({ status: 'error', error: toAppError(error) });
    }
  };

  return {
    ...initialChatSnapshot(),

    open: async (sessionId, { force = false } = {}) => {
      const state = get();
      if (sessionId === null) {
        if (state.sessionId === null && state.status === 'idle') return;
        loadToken += 1;
        cancelRefresh();
        orphanRefreshes.clear();
        set({ sessionId: null, status: 'idle', error: null, turns: [], latestSpans: {} });
        return;
      }
      if (!force && state.sessionId === sessionId && (state.status === 'loading' || state.status === 'ready')) {
        return;
      }
      if (state.sessionId !== sessionId) {
        cancelRefresh();
        orphanRefreshes.clear();
        set({ sessionId, turns: [], latestSpans: {} });
      }
      await fetchDetail(sessionId, false);
    },

    refresh: async () => {
      const { sessionId, status } = get();
      if (sessionId === null) return;
      await fetchDetail(sessionId, status === 'ready');
    },

    reconcileRun: (run) => {
      const state = get();
      if (state.sessionId !== run.sessionId) return;
      const turn = state.turns.find((item) => item.id === run.turnId);
      const pendingDecisionId = run.decisions.find((item) => item.state === 'pending')?.id ?? null;
      if (!turn || turn.orchestration?.state !== run.state || turn.orchestration.pendingDecisionId !== pendingDecisionId ||
        turn.orchestration.level !== (run.triage?.level ?? null) || (run.summarySpanId && turn.replySpanId !== run.summarySpanId)) {
        scheduleRefresh();
      }
    },

    applySpan: (span) => {
      if (!isSpanView(span)) return;
      const state = get();
      if (state.sessionId === null || span.sessionId !== state.sessionId) return;
      const known = state.latestSpans[span.id];
      if (known && known.rev >= span.rev) return; // 过期或重复事件（含早于快照的事件）
      const latestSpans = { ...state.latestSpans, [span.id]: span };
      const turnIndex = state.turns.findIndex((t) => t.id === span.turnId);
      if (turnIndex === -1) {
        set({ latestSpans });
        // 新轮次：快照里才有 userPrompt / refs；读取中的快照落定后由孤儿检测补刷
        if (state.status === 'ready' && bumpOrphan(span.id)) scheduleRefresh();
        followTranscript(span.id, span.transcriptLines - 1);
        ensureToolEvents(span.id);
        return;
      }
      const turn = state.turns[turnIndex];
      const spanIndex = turn.spans.findIndex((s) => s.id === span.id);
      if (spanIndex !== -1 && turn.spans[spanIndex].rev >= span.rev) {
        set({ latestSpans: { ...state.latestSpans, [span.id]: turn.spans[spanIndex] } });
        return;
      }
      const spans = [...turn.spans];
      if (spanIndex === -1) spans.push(span);
      else spans[spanIndex] = span;
      const replyText = isTerminalRoot(span, turn) ? span.finalText : turn.replyText;
      const turns = [...state.turns];
      turns[turnIndex] = { ...turn, spans, replyText };
      set({ latestSpans, turns });
      followTranscript(span.id, span.transcriptLines - 1);
      ensureToolEvents(span.id);
    },

    applyAgentEvent: (payload) => {
      if (!isRecord(payload) || typeof payload.spanId !== 'string') return;
      if (seenPayloads.has(payload)) return; // 同一负载被多个订阅者投递
      seenPayloads.add(payload);
      const spanId = payload.spanId;
      withLive(spanId, (live) => reduceAgentEvent(live, spanId, payload));
      followTranscript(spanId);
      probeUnknownSpan(spanId);
    },

    applyTick: (payload) => {
      if (!isRecord(payload) || typeof payload.spanId !== 'string') return;
      const spanId = payload.spanId;
      withLive(spanId, (live) => {
        const lastSeq = typeof payload.lastSeq === 'number' ? payload.lastSeq : live.tickLastSeq;
        const lines = typeof payload.lines === 'number' ? payload.lines : live.tickLines;
        if (lastSeq <= live.tickLastSeq && lines <= live.tickLines) return live;
        return { ...live, tickLastSeq: Math.max(lastSeq, live.tickLastSeq), tickLines: Math.max(lines, live.tickLines) };
      });
      followTranscript(spanId);
      probeUnknownSpan(spanId);
    },

    loadTranscript: (spanId, { reset = false } = {}) => pullTranscript(spanId, reset, null),

    watchTranscript: (spanId) => {
      transcriptWatchers.set(spanId, (transcriptWatchers.get(spanId) ?? 0) + 1);
      const cache = get().transcripts[spanId];
      if (!cache || cache.status === 'idle') void pullTranscript(spanId, false, null);
      else followTranscript(spanId);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const left = (transcriptWatchers.get(spanId) ?? 1) - 1;
        if (left > 0) transcriptWatchers.set(spanId, left);
        else transcriptWatchers.delete(spanId);
      };
    },

    syncTranscript: (spanId, hintLastSeq = -1) => {
      followTranscript(spanId, hintLastSeq);
    },

    watchToolEvents: (spanId) => {
      toolEventWatchers.set(spanId, (toolEventWatchers.get(spanId) ?? 0) + 1);
      ensureToolEvents(spanId, true);
      let watching = true;
      return () => {
        if (!watching) return;
        watching = false;
        const left = (toolEventWatchers.get(spanId) ?? 1) - 1;
        if (left > 0) toolEventWatchers.set(spanId, left);
        else toolEventWatchers.delete(spanId);
      };
    },

    loadToolEvents: (spanId, { reset = false } = {}) => pullToolEvents(spanId, reset),
  };
});

/* ───────────────────────── 选择器 / hooks ───────────────────────── */

/** 当前会话的数据是否已落定（截图就绪标记的一部分；未选会话视为已落定）。 */
export function isChatSettled(state: Pick<ChatSnapshot, 'sessionId' | 'status'>, activeSessionId: string | null): boolean {
  if (activeSessionId === null) return true;
  return state.sessionId === activeSessionId && (state.status === 'ready' || state.status === 'error');
}

export function findSpan(turns: readonly TurnView[], spanId: string): SpanView | null {
  for (const turn of turns) {
    const span = turn.spans.find((s) => s.id === spanId);
    if (span) return span;
  }
  return null;
}

const NO_TOOL_EVENTS: readonly ToolEventView[] = [];

export function selectSpanToolEvents(state: ChatSnapshot, span: SpanView): readonly ToolEventView[] {
  const live = state.live[span.id];
  const history = state.toolHistory[span.id];
  const terminal = !isActiveSpanState(span.state);
  if (!terminal && live && live.lastSourceSeq >= 0) return live.toolEvents;
  if (history?.loaded && history.terminal === terminal) return history.events;
  return live?.toolEvents.length ? live.toolEvents : history?.events ?? NO_TOOL_EVENTS;
}

export function spanUsage(span: SpanView) {
  return span.usage ?? null;
}

export function readSpanUsage(span: SpanView, live?: SpanLive): {
  status: 'not_recorded' | 'not_reported' | 'recorded';
  usage: UsageView | null;
} {
  if (!span.parserCaps.usage) return { status: 'not_recorded', usage: null };
  const recorded = spanUsage(span);
  const usage = recorded
    ? { input: recorded.tokensIn, output: recorded.tokensOut, cached: recorded.tokensCached }
    : isActiveSpanState(span.state) ? live?.usage ?? null : null;
  return { status: usage === null ? 'not_reported' : 'recorded', usage };
}

export function spanDispatchedAt(span: SpanView): number | null {
  return span.dispatchedAt ?? null;
}

export function spanStep(span: SpanView) {
  return span.step ?? null;
}

/** 原始流面板是否正在补洞订阅（测试 / 诊断用）。 */
export function isTranscriptWatched(spanId: string): boolean {
  return transcriptWatchers.has(spanId);
}

/**
 * 只订阅运行期三个事件（FE-04 兼容导出）。FE-09 起 AppShell 改用 state/eventBridge.ts 的 useGlobalEventBridge
 * 一次性挂载全部 9 个事件；store 的合并是幂等的，两者同时存在也不会重复应用。
 */
export function useChatEventBridge(enabled: boolean): void {
  useIpcEvent('run:span', (span) => useChatStore.getState().applySpan(span), enabled);
  useIpcEvent('run:agent-event', (payload) => useChatStore.getState().applyAgentEvent(payload), enabled);
  useIpcEvent('run:transcript-tick', (payload) => useChatStore.getState().applyTick(payload), enabled);
}

/** 测试隔离：清空全部状态、定时器与补洞订阅。 */
export function resetChatStore(): void {
  loadToken += 1;
  cancelRefresh();
  transcriptWatchers.clear();
  toolEventWatchers.clear();
  orphanRefreshes.clear();
  seenPayloads = new WeakSet<object>();
  useChatStore.setState(initialChatSnapshot());
}
