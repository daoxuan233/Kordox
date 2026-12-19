/**
 * 运行洞察 store（桌面运行页 · run-insights）：run_events 时间线、切流提示与「等待并续跑」。
 *
 * 数据只来自后端既有命令 / 事件（不新增 IPC、不读 mock）：
 *   - `run_events_page(runId, afterSeq, limit)`：首屏与翻页（after_seq 游标，单页上限 200，与后端一致）；
 *   - `orch:run`：增量刷新的唯一触发源（由 eventBridge 转入 syncRunEvents）。零定时器、零轮询、零自动重试：
 *     同一 run 的请求串行执行，期间到达的触发只合并为「结束后再拉一次」；
 *   - `session_detail(sessionId)`：运行不属于聊天区当前会话（看板 / 历史打开）时按需读取其 span（隔离等级与节点
 *     来源），按会话缓存在本 store，不触碰聊天区 store；
 *   - `orch_wait_and_resume(requestId, runId)`：只由用户点击触发；最近一次结果按 run 保留到用户关闭或出现新的停泊目标。
 *
 * 分页与 LRU：每个时间线带代际号（generation）。翻页结果只在代际未变、游标与请求时一致（前缀连续）时合并；
 * 在途期间被 LRU 淘汰或重置的时间线直接丢弃该页（不复活、不标记 loaded），之后重新打开从头读取。
 *
 * 切流提示：增量页里出现新的 `seat.switched`（且发生在本次应用启动之后）时，在合并进 store 的同一同步块内发出
 * Toast（遵守 TOAST_MAX；不加防抖），运行页时间线顶部另保留事件条（由视图从时间线派生）。去重只按 run 保留已处理的
 * 最大切流 seq（有上限的 LRU），时间线被淘汰后重新从头读取也不会重复提示。
 *
 * 本模块随独立懒块加载：入口只在 eventBridge 中保留一处动态导入；运行洞察面板本身同样懒加载。
 */

import { create } from 'zustand';
import { lazyChunk } from '../components/common/lazyChunk';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import {
  isTerminalOrchestrationState,
  type DecisionView,
  type OrchestrationRunView,
  type RunEventView,
  type SpanView,
} from '../ipc/types';
import { isSpanView, useChatStore } from './chat';
import { useCliStatusStore } from './cliStatus';
import { useOrchestrationStore } from './orchestration';
import {
  classifyResume,
  describeSeatSwitch,
  mergeRunEvents,
  seatSwitchesOf,
  seatSwitchMessage,
  type ResumeOutcome,
} from './runInsightsModel';
import { toast } from './toast';
import { useUiStore } from './ui';

/** 运行洞察抽屉面板 id（registerDrawerPanel，FA-13 同款懒注册）。 */
export const RUN_INSIGHTS_PANEL = 'run-insights';
/** 单页条数 = 后端 RUN_EVENTS_PAGE_MAX。 */
export const RUN_EVENTS_PAGE_LIMIT = 200;
/** 单次 orch:run 触发最多连续拉取的页数（超出部分等下一次触发或用户「加载更多」）。 */
export const MAX_SYNC_PAGES = 5;
/** 同时保留时间线的 run 数（LRU；当前聚焦的 run 不会被淘汰）。 */
export const MAX_TRACKED_RUNS = 12;
/** 同时缓存 span 的会话数（LRU；当前聚焦运行所属的会话不会被淘汰）。 */
export const MAX_CACHED_SESSIONS = 12;
/** 切流去重表保留的 run 数（LRU；每个 run 只占一个高水位 seq）。 */
export const MAX_NOTIFIED_RUNS = 64;

export const SEAT_SWITCH_TOAST_TITLE = '已切换执行席位';

/** 应用启动时刻：早于它的切流只进时间线事件条，不再弹 Toast。 */
const APP_EPOCH_MS =
  typeof performance !== 'undefined' && Number.isFinite(performance.timeOrigin) ? Math.floor(performance.timeOrigin) : Date.now();

export interface RunEventsFeed {
  /** 已提交事件（seq 升序、去重）。 */
  events: RunEventView[];
  /** 下一页游标：已读取的最大 seq。 */
  cursor: number;
  hasMore: boolean;
  /** 已从首页起连续读取过至少一页。 */
  loaded: boolean;
  loading: boolean;
  error: AppError | null;
}

/** 非聊天区当前会话的 span 缓存（只用于隔离等级与节点来源标签）。 */
export interface SessionSpans {
  status: 'loading' | 'ready' | 'error';
  spans: Readonly<Record<string, SpanView>>;
}

/** 最近一次「等待并续跑」的结果（按 run 保留，直到用户关闭或出现新的停泊目标）。 */
export interface ResumeRecord {
  decisionId: string;
  outcome: ResumeOutcome;
}

interface RunInsightsState {
  feeds: Record<string, RunEventsFeed>;
  /** LRU 顺序（最近使用在前）。 */
  order: string[];
  /** 运行洞察面板当前展示的 run。 */
  focusRunId: string | null;
  /** sessionId → 该会话的 span（按需读取）。 */
  sessionSpans: Record<string, SessionSpans>;
  /** runId → 最近一次等待并续跑的结果。 */
  resumes: Record<string, ResumeRecord>;
}

export const useRunInsightsStore = create<RunInsightsState>()(() => ({
  feeds: {},
  order: [],
  focusRunId: null,
  sessionSpans: {},
  resumes: {},
}));

function emptyFeed(): RunEventsFeed {
  return { events: [], cursor: 0, hasMore: false, loaded: false, loading: false, error: null };
}

/* ───────────────────────── 代际号（在途结果的归属校验） ───────────────────────── */

let generationSeq = 0;
/** runId → 时间线代际：新建时分配，被淘汰 / 重置时删除；在途结果代际不符即丢弃。 */
const feedGeneration = new Map<string, number>();
/** runId → 进行中的读取（同一 run 串行）。 */
const inflight = new Map<string, Promise<void>>();
/**
 * 请求进行中又收到触发的 run：结束后再拉一次（只合并，不排队、不计时）。时间线被 LRU 淘汰时一并清除——在途请求的
 * 收尾不得在没有新的显式触发时复活已淘汰的时间线。
 */
const rerun = new Set<string>();

function nextGeneration(): number {
  generationSeq += 1;
  return generationSeq;
}

function feedGenerationOf(runId: string): number {
  let generation = feedGeneration.get(runId);
  if (generation === undefined) {
    generation = nextGeneration();
    feedGeneration.set(runId, generation);
  }
  return generation;
}

function isCurrentFeed(runId: string, generation: number): boolean {
  return Object.hasOwn(useRunInsightsStore.getState().feeds, runId) && feedGeneration.get(runId) === generation;
}

/**
 * 写入（必要时新建）时间线并维护 LRU；被淘汰的时间线连同代际与排队中的「结束后再拉一次」一起清除（在途结果随之
 * 作废，在途请求收尾时也不会自行重读）。
 */
function patchFeed(runId: string, patch: Partial<RunEventsFeed>): void {
  const state = useRunInsightsStore.getState();
  if (!Object.hasOwn(state.feeds, runId)) feedGeneration.set(runId, nextGeneration());
  const order = [runId, ...state.order.filter((id) => id !== runId)];
  const feeds = { ...state.feeds, [runId]: { ...(state.feeds[runId] ?? emptyFeed()), ...patch } };
  for (const evicted of order.splice(MAX_TRACKED_RUNS)) {
    if (evicted === state.focusRunId) order.push(evicted);
    else {
      delete feeds[evicted];
      feedGeneration.delete(evicted);
      rerun.delete(evicted);
    }
  }
  useRunInsightsStore.setState({ feeds, order });
}

/** 只在代际未变时写入：被淘汰 / 重置后的在途结果不会复活时间线。 */
function patchCurrentFeed(runId: string, generation: number, patch: Partial<RunEventsFeed>): boolean {
  if (!isCurrentFeed(runId, generation)) return false;
  patchFeed(runId, patch);
  return true;
}

/* ───────────────────────── 切流 Toast ───────────────────────── */

/** runId → 已处理（已提示或判定为历史）的最大切流 seq。只增不减；按 LRU 限制条目数。 */
const notifiedUpTo = new Map<string, number>();

function markNotified(runId: string, seq: number): void {
  const previous = notifiedUpTo.get(runId) ?? 0;
  notifiedUpTo.delete(runId);
  notifiedUpTo.set(runId, Math.max(previous, seq));
  while (notifiedUpTo.size > MAX_NOTIFIED_RUNS) {
    const oldest = notifiedUpTo.keys().next().value;
    if (oldest === undefined) break;
    notifiedUpTo.delete(oldest);
  }
}

/**
 * 去重命中（再次处理已登记的 run）时刷新 LRU 次序并返回其高水位：活跃的 run 不会因去重表已满而先于闲置的 run
 * 被淘汰（被淘汰后从头重读会重复提示）。未登记为 0。
 */
function touchNotified(runId: string): number {
  const handled = notifiedUpTo.get(runId);
  if (handled === undefined) return 0;
  notifiedUpTo.delete(runId);
  notifiedUpTo.set(runId, handled);
  return handled;
}

/** 测试与诊断：切流去重表当前条目数（有上限）。 */
export function notifiedRunCount(): number {
  return notifiedUpTo.size;
}

/** 测试与诊断：某个 run 在切流去重表中的高水位；未登记（或已被 LRU 淘汰）为 null。 */
export function notifiedWatermark(runId: string): number | null {
  return notifiedUpTo.get(runId) ?? null;
}

function spanLookup(run: OrchestrationRunView | undefined): (spanId: string) => SpanView | undefined {
  const latestSpans = useChatStore.getState().latestSpans;
  const cached = run ? useRunInsightsStore.getState().sessionSpans[run.sessionId]?.spans : undefined;
  return (spanId) => latestSpans[spanId] ?? cached?.[spanId];
}

function notifySeatSwitches(runId: string, events: readonly RunEventView[], fresh: ReadonlySet<number>): void {
  const handled = touchNotified(runId);
  const switches = seatSwitchesOf(events).filter((sw) => fresh.has(sw.seq) && sw.seq > handled);
  if (switches.length === 0) return;
  const run = useOrchestrationStore.getState().runs[runId];
  const spanOf = spanLookup(run);
  const nodes = useCliStatusStore.getState().nodes;
  for (const sw of switches) {
    markNotified(runId, sw.seq);
    // 应用启动之前发生的切流只进时间线事件条（同样记入去重表，之后不会再提示）
    if (sw.createdAt < APP_EPOCH_MS) continue;
    const view = describeSeatSwitch(sw, { run, spanOf, nodes });
    toast.info(SEAT_SWITCH_TOAST_TITLE, {
      message: seatSwitchMessage(view),
      durationMs: 8000,
      action: { label: '查看时间线', onClick: () => void openRunInsights(runId) },
    });
  }
}

/* ───────────────────────── 分页读取（串行 · 事件 / 用户驱动） ───────────────────────── */

async function readPages(runId: string, maxPages: number): Promise<void> {
  patchFeed(runId, { loading: true, error: null });
  const generation = feedGenerationOf(runId);
  for (let page = 0; page < maxPages; page += 1) {
    const before = useRunInsightsStore.getState().feeds[runId];
    if (!before || !isCurrentFeed(runId, generation)) return;
    // 前缀连续：尚未从首页读起的时间线一律从 after_seq = 0 开始
    const afterSeq = before.loaded ? before.cursor : 0;
    let res: Awaited<ReturnType<typeof ipc.runEventsPage>>;
    try {
      res = await ipc.runEventsPage({ runId, afterSeq, limit: RUN_EVENTS_PAGE_LIMIT });
    } catch (error) {
      patchCurrentFeed(runId, generation, { loading: false, error: toAppError(error) });
      return;
    }
    const current = useRunInsightsStore.getState().feeds[runId];
    // 在途期间被淘汰 / 重置：丢弃该页，不复活时间线（重新打开时从头读取）
    if (!current || !isCurrentFeed(runId, generation)) return;
    // 游标已变（期间被重新锚定）：该页与已有前缀不连续，丢弃后按最新游标继续
    if ((current.loaded ? current.cursor : 0) !== afterSeq) continue;
    const base = afterSeq === 0 && !current.loaded ? [] : current.events;
    const items: unknown[] = Array.isArray(res?.items) ? res.items : [];
    const events = mergeRunEvents(base, items);
    const known = new Set(base.map((event) => event.seq));
    const fresh = new Set(events.filter((event) => !known.has(event.seq)).map((event) => event.seq));
    const last = events.at(-1)?.seq ?? afterSeq;
    const nextSeq = typeof res?.nextSeq === 'number' && Number.isSafeInteger(res.nextSeq) ? res.nextSeq : last;
    const cursor = Math.max(afterSeq, nextSeq, last);
    const hasMore = res?.hasMore === true && cursor > afterSeq;
    // 合并与 Toast 在同一同步块内完成（同一渲染周期），不加任何延迟
    patchFeed(runId, { events, cursor, hasMore, loaded: true, loading: hasMore && page + 1 < maxPages, error: null });
    notifySeatSwitches(runId, events, fresh);
    if (!hasMore) break;
  }
  patchCurrentFeed(runId, generation, { loading: false });
}

function readSerial(runId: string, maxPages: number): Promise<void> {
  const running = inflight.get(runId);
  if (running) {
    rerun.add(runId);
    return running;
  }
  const task = readPages(runId, maxPages)
    .catch(() => undefined)
    .finally(() => {
      inflight.delete(runId);
      if (rerun.delete(runId)) void readSerial(runId, MAX_SYNC_PAGES);
    });
  inflight.set(runId, task);
  return task;
}

/** 首屏 / 「加载更多」：用户驱动，按 after_seq 游标读取下一页。 */
export function loadRunEvents(runId: string): Promise<void> {
  return readSerial(runId, 1);
}

/**
 * orch:run 的增量刷新入口（eventBridge 对每个 orch:run 事件都调用，与编排 store 是否已是同一版本无关）：
 * 只为仍在进行、已被跟踪或正在查看的 run 读取游标之后的已提交事件；按游标与 seq 去重，重复触发是幂等的。
 * 已结束且从未跟踪的历史 run 不触发读取。
 */
export function syncRunEvents(run: OrchestrationRunView): void {
  const state = useRunInsightsStore.getState();
  const tracked = Object.hasOwn(state.feeds, run.id);
  if (!tracked && state.focusRunId !== run.id && isTerminalOrchestrationState(run.state)) return;
  void readSerial(run.id, MAX_SYNC_PAGES);
}

/* ───────────────────────── 其他会话的 span（看板 / 历史打开的运行） ───────────────────────── */

const sessionGeneration = new Map<string, number>();
/**
 * sessionId → 当前有效的在途读取。会话缓存被 LRU 淘汰时连同代际一起删除：被淘汰的旧请求不再挡住重新打开时的
 * 立即重读（旧请求迟到的结果因代际不符而丢弃，其收尾也只清理仍属于自己的条目）。
 */
const sessionInflight = new Map<string, Promise<void>>();
/** sessionId → 上次因缺少步骤 span 而重读时的缺失集合（同一缺失集合不重复读取）。 */
const sessionRetryKey = new Map<string, string>();
/** 会话缓存的 LRU 顺序（最近使用在前）。 */
let sessionOrder: string[] = [];

function focusSessionId(): string | null {
  const focus = useRunInsightsStore.getState().focusRunId;
  return focus === null ? null : (useOrchestrationStore.getState().runs[focus]?.sessionId ?? null);
}

function patchSession(sessionId: string, entry: SessionSpans): void {
  const state = useRunInsightsStore.getState();
  const pinned = focusSessionId();
  sessionOrder = [sessionId, ...sessionOrder.filter((id) => id !== sessionId)];
  const sessionSpans = { ...state.sessionSpans, [sessionId]: entry };
  for (const evicted of sessionOrder.splice(MAX_CACHED_SESSIONS)) {
    if (evicted === pinned) sessionOrder.push(evicted);
    else {
      delete sessionSpans[evicted];
      sessionGeneration.delete(evicted);
      sessionInflight.delete(evicted);
      sessionRetryKey.delete(evicted);
    }
  }
  useRunInsightsStore.setState({ sessionSpans });
}

function spansOfDetail(detail: unknown, sessionId: string): Record<string, SpanView> {
  const spans: Record<string, SpanView> = {};
  const turns: unknown = (detail as { turns?: unknown } | null | undefined)?.turns;
  if (!Array.isArray(turns)) return spans;
  for (const turn of turns) {
    const list: unknown = (turn as { spans?: unknown } | null | undefined)?.spans;
    if (!Array.isArray(list)) continue;
    for (const span of list) {
      if (isSpanView(span) && span.sessionId === sessionId) spans[span.id] = span;
    }
  }
  return spans;
}

/**
 * 读取一个会话的 span（经既有 `session_detail`，不改动聊天区 store）。同一会话串行；完成时代际不符（期间被淘汰 /
 * 重置）即丢弃结果。失败保留已缓存的 span 并标记 error。
 */
export function loadSessionSpans(sessionId: string): Promise<void> {
  const running = sessionInflight.get(sessionId);
  if (running) return running;
  const generation = nextGeneration();
  sessionGeneration.set(sessionId, generation);
  const previous = useRunInsightsStore.getState().sessionSpans[sessionId]?.spans ?? {};
  patchSession(sessionId, { status: 'loading', spans: previous });
  const current = () => sessionGeneration.get(sessionId) === generation;
  const task = Promise.resolve()
    .then(() => ipc.sessionDetail({ sessionId }))
    .then(
      (detail) => {
        if (current()) patchSession(sessionId, { status: 'ready', spans: { ...previous, ...spansOfDetail(detail, sessionId) } });
      },
      () => {
        if (current()) patchSession(sessionId, { status: 'error', spans: previous });
      },
    )
    .finally(() => {
      if (sessionInflight.get(sessionId) === task) sessionInflight.delete(sessionId);
    });
  sessionInflight.set(sessionId, task);
  return task;
}

/**
 * 运行洞察面板为运行准备 span：运行属于聊天区当前会话时直接用聊天区的 latestSpans；否则按需读取该会话的 span。
 * 已缓存但仍缺少步骤 span（运行在此后派发了新步骤）时，对同一缺失集合只重读一次（由面板渲染触发，无定时器）。
 */
export function ensureRunSpans(run: OrchestrationRunView): void {
  const sessionId = run.sessionId;
  if (!sessionId || useChatStore.getState().sessionId === sessionId || sessionInflight.has(sessionId)) return;
  const entry = useRunInsightsStore.getState().sessionSpans[sessionId];
  if (!entry) {
    void loadSessionSpans(sessionId);
    return;
  }
  const missing = run.steps
    .map((step) => step.spanId)
    .filter((spanId): spanId is string => spanId !== null && !Object.hasOwn(entry.spans, spanId))
    .sort()
    .join('\n');
  if (missing === '' || sessionRetryKey.get(sessionId) === missing) return;
  sessionRetryKey.set(sessionId, missing);
  void loadSessionSpans(sessionId);
}

/* ───────────────────────── 运行洞察面板 ───────────────────────── */

const drawerChunk = lazyChunk(() => import('../components/run-insights/RunInsightsDrawer'));

/** 打开运行洞察侧栏（抽屉面板，不新建路由）；面板代码在独立懒块中，加载时自行注册。 */
export async function openRunInsights(runId: string): Promise<void> {
  useRunInsightsStore.setState({ focusRunId: runId });
  try {
    await drawerChunk.load();
  } catch (error) {
    const appError = toAppError(error);
    toast.error('运行洞察面板加载失败', { code: appError.code, message: '请稍后重试。' });
    return;
  }
  useUiStore.getState().openDrawer(RUN_INSIGHTS_PANEL);
  const feed = useRunInsightsStore.getState().feeds[runId];
  if (!feed?.loaded) void loadRunEvents(runId);
}

export function preloadRunInsights(): void {
  drawerChunk.preload();
}

/* ───────────────────────── 等待并续跑 ───────────────────────── */

export interface ResumeResult {
  outcome: ResumeOutcome;
  run: OrchestrationRunView;
}

function setResume(runId: string, record: ResumeRecord | null): void {
  const resumes = { ...useRunInsightsStore.getState().resumes };
  delete resumes[runId];
  if (record) resumes[runId] = record;
  const keys = Object.keys(resumes);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_TRACKED_RUNS))) delete resumes[stale];
  useRunInsightsStore.setState({ resumes });
}

/** 关闭保留的续跑结果（用户「知道了」或开始新一次触发时）。 */
export function dismissResumeOutcome(runId: string): void {
  if (Object.hasOwn(useRunInsightsStore.getState().resumes, runId)) setResume(runId, null);
}

/**
 * 显式触发一次「等待并续跑」：requestId 由调用方生成（每次点击新生成；网络重试复用同一 id）。
 * 返回的运行快照写回编排 store；结果按本次续跑目标判定并按 run 保留（即使目标随快照不再停泊，结果仍可显示）。
 * 失败原样抛出 AppError（不自动重试）。
 */
export async function waitAndResume(runId: string, requestId: string, target: DecisionView): Promise<ResumeResult> {
  const beforeRev = useOrchestrationStore.getState().runs[runId]?.rev ?? -1;
  const run = await ipc.orchWaitAndResume({ runId, requestId });
  const outcome = classifyResume(beforeRev, run, target);
  // 先保留结果再写回快照：同一同步块内完成，面板据此保持挂载以显示结果
  setResume(runId, { decisionId: target.id, outcome });
  useOrchestrationStore.getState().applyRunEvent(run);
  return { outcome, run };
}

/** 测试隔离：清空时间线、聚焦、会话 span 缓存、续跑结果与切流去重表。 */
export function resetRunInsightsStore(): void {
  inflight.clear();
  rerun.clear();
  notifiedUpTo.clear();
  feedGeneration.clear();
  sessionGeneration.clear();
  sessionInflight.clear();
  sessionRetryKey.clear();
  sessionOrder = [];
  useRunInsightsStore.setState({ feeds: {}, order: [], focusRunId: null, sessionSpans: {}, resumes: {} });
}
