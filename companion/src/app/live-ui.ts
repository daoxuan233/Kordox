// live 界面控制层（Stage 1B-2）：十二屏在 live 模式下的唯一数据与动作入口。
// - 模式：useLiveMode() = 已配对且未吊销（数据屏切到真实 CCP 流）；useLiveBooted() = live 运行时已启动（配对屏走
//   真实 XXpsk3 配对）；两者皆假时各屏保持演示态（Y-3：既有演示 DOM / 文案 / 行为零改动）；
// - 入口安全：只依赖 app/live.ts 的 store 与懒加载运行时，对 ./live-runtime 与 ../ccp/client 只有类型引用
//   （错误按 name 鉴别），入口与屏懒块都不含传输、Noise 与摘要实现；
// - 收件箱：liveItems() 把 inbox.list 卡片与 inbox.event 最新摘要按 runId 合并（分段口径同 app/inbox）；
//   liveDetailOf() 逐字段校验 InboxEvent.summary 中各处理屏需要的可选字段，缺失即不渲染对应动作（不推算）；
// - 查询与 T1 控制：liveCall → runtime.call（evidence.get / project.list / project.files.search / session.list …）、
//   liveSigned → runtime.callSigned（run.start / run.stop / push.register …）；
// - T2 / 部分 T3：runConfirmable → runtime.callWithConfirmation：第一段若返回 CONFIRMATION_REQUIRED，运行时完成本地
//   摘要核验（超 50 条路径经 merge.preview 分页还原 fullPaths）后交来只读视图 PreparedConfirmation，本层跳转所见即所签屏
//   等待用户：approveSigning(code) 以 Passkey 取断言放行第二段；cancelSigning() 放弃（不发第二段）；第二段再次要求确认时
//   只提示「内容已变化」并等用户重新发起，绝不自动重签；
// - IX-3：运行时已把 RPC 错误动作交给 live.ts 路由（提示 / 跳转 / 刷新）；本层 liveIssueText() 给屏内横幅精确文案，
//   DECISION_STALE 另去续传屏呈现回执；DEVICE_REVOKED 由运行时擦除并回到配对页。
// - Phase 1 R2：
//   · 会话代次：查询、T1 调用、签批、Passkey 注册在 await 前后比对 liveSessionGen()，撤权 / 自吊销 / 复位之后才结算的
//     结果与错误一律丢弃（liveCall / liveSigned 以永不结算的 Promise 交还，屏组件的后续写入随之作废）；
//   · 签批：全局同一时刻只允许一个签署流在途（runConfirmable 持锁，第二个直接拒绝并提示）；每个流绑定 flowToken，
//     只有持锁的令牌才能在 finally 中清理状态，取消旧挑战绝不会误清新流的 pending；
//   · 撤权清理：clearRevokedSessionUi() 为唯一同步入口（onLiveRevoked 与 selfRevokeLive 都经它），清空集中 store、
//     M7 确认码与翻页、配对进度，并调用各屏模块登记的 onSessionScrub 清理器（MCComposer / M6Diff / M8Evidence /
//     M10Settings / M1Pair 的模块级 store 与输入态）；
//   · 收件箱选中项：所选卡片随后从快照退场（已决 / 已合入 / 终态）时保留最后状态（retired），回执态不丢失。
// - Phase 1 R3：
//   · 统一清理入口（clearRevokedSessionUi / resetLiveUi）同步递增会话代次：复位之前发起的查询与签批随后结算一律丢弃；
//   · approveSigning() 防重入：同一挑战的 WebAuthn 断言在途时再次进入直接返回，不会并发发起第二个系统弹窗；
//   · 配对：每次 beginLivePairing 持有自己的 AbortController，重新开始 / 核对不一致 / 撤权清理时同步中止——中止经
//     运行时一路传入配对握手（含等待本机签名密钥期间），迟到的结果不再写入配对进度；
//   · 自吊销：浏览器推送退订限时 PUSH_UNSUBSCRIBE_TIMEOUT_MS，并与本机擦除（等事务提交）一起结算后才返回；任一步
//     未能确认完成即返回 false 并显式提示。
// - M3 主题（app/themes.ts）：
//   · 每个条目带主题（标签 + 形状 + 状态说明）与处理入口 entry：handle =「处理」、view = 只读「查看」、none = 不给入口
//     （需回电脑 / 未识别类型 / 摘要异常 / 未知决策类型 / 弱隔离运行）；
//   · liveDetailOf() 按主题允许的动作裁剪字段：不允许拍板的主题不交出决策标识、版本与选项，不允许合入 / 回滚 / 停止的
//     主题不交出对应字段——各处理屏「缺失即不渲染动作」的既有规则随之生效；只读兜底的事件不交出任何字段；
//   · 指向弱隔离运行（run_weak_isolation）的选项只作为「须在电脑上确认」展示，不进入可选列表；runConfirmable 另在发出
//     任何请求之前拒绝 choice = run_weak_isolation 的 decision.resolve（零请求、不占签署锁）。
// - M3-P01 R2：
//   · 没有 inbox.list 卡片的运行（普通运行中的换席、预算预警、验证结果……）：liveUpdates() 取每个 runId 的最新推送作
//     只读动态（entry = none，零入口、零提交控件；不属于任何运行的 device.updated 仍只走 useLiveDeviceNotice）；
//   · 选项只认冻结的 DecisionChoiceKind 白名单（themes.parseOptions），未知标识一律丢弃；
//   · 「本次运行不限预算」由唯一的 unlimitedEligible() 判定（非需回电脑 + 本设备 T2 能力 + 冻结列表包含），决策屏与熔断屏
//     共用；提交只带 {runId, decisionId, expectedRev, choice}；
//   · 签署目标复核：runConfirmable 的 SignRequest.target 绑定 runId 与所需动作；收件箱快照 / 增量或设备档案每次变化
//     （onLiveContextChanged，事件驱动、无定时器）都复核在途挑战，事项已转为只读 / 需回电脑 / 弱隔离 / 摘要异常 / 已退场 /
//     已处理即中止系统弹窗、作废挑战并复位签署状态；approveSigning() 在取断言之前与第二段放行之前各再复核一次。
// - M3-P01 R3：
//   · 发送前复核：runConfirmable 把同一目标复核作为 guard 交给运行时（callWithConfirmation 第 4 参），运行时的发送闸
//     在第一段与第二段请求帧写入通道前同步调用——断言放行之后、设备签名在途期间事项转为只读 / 需回电脑 / 弱隔离 /
//     已处理 / 已退场，第二段同样零字节发出，本次签署以 SigningInvalidated（「事项状态已变化」）干净结束并释放锁。
// - M3-P01 R4：
//   · 作废闩：每次 runConfirmable 尝试持有自己的 invalidated 闩，并在整个尝试期间（第一段 → 等待确认 → 断言 → 设备签名 →
//     第二段写出）经 onLiveContextChanged 持续复核——挑战已放行、pending 已清空、设备签名仍在途时同样复核；任何一次复核
//     看到目标不可处理（或本流已失去签署锁）即永久置位，之后的推送把事项恢复为可处理也绝不解除，发送闸见闩即拒发第二段；
//   · 按操作复核：SignTarget.action 区分 decision / merge（merge.apply）/ discard（worktree.discard）/ rollback
//     （merge.rollback），且须与所签方法一致；各操作逐项比对自己所需、且与本次请求一致的标识（决策标识 / 版本 / 选项、
//     任务卡 / 尝试 / 目标工作树、工作树、合入记录 / 合入后状态），不再共用主题的「合入」动作面。
// - M3-P01 R5：
//   · 签批收尾：会话代次变化（断线重连 / 以会话票据恢复）不经 resetLiveFlow()，本流仍持锁（lockToken === token）即由本流
//     收尾——挑战被复核作废、发送闸拒发或旧链路报错都落到非在途的失败 / 取消态，submitting / awaiting / approving 绝不
//     卡在 true；复位 / 撤权（resetLiveFlow → 锁清零 + IDLE_FLOW）仍一律静默；
//   · merge.apply 复核：摘要原文带了尝试 / 目标工作树却未通过校验（畸形值被收敛为 null）即视为目标已变化；
//   · 查询序号：runLiveQuery 按键只认最近一次发起的查询，快速切换卡片时先发后至的旧查询不再覆盖新卡片的结果。

import type { CompanionDevice } from '../ccp/bindings/CompanionDevice';
import type { InboxCard } from '../ccp/bindings/InboxCard';
import type { InboxEvent } from '../ccp/bindings/InboxEvent';
import type {
  ConfirmableMethod,
  ConfirmationFactors,
  ParamsOf,
  ResultOf,
  SessionMethod,
  SignedMethod,
  UnsignedParams,
} from '../ccp/client';
import { DESKTOP_ONLY_MESSAGE, inboxCardAction, type CcpErrorAction } from '../ccp/errors';
import type { PreparedConfirmation } from '../crypto/webauthn';
import { getPlatform } from '../platform';
import { loadWeb, PUSH_UNSUBSCRIBE_TIMEOUT_MS } from '../platform/common';
import type { PushAdapter, PushOutcome } from '../platform/types';
import type { PushEnvironment } from '../platform/web';
import { displaySegment, inboxEventSummary, latestEventByRun, type CardSegment } from './inbox';
import {
  advanceLiveSession,
  effectFor,
  ensureLiveRuntime,
  liveAuthStore,
  liveConnectionStore,
  liveDeviceStore,
  liveRuntime,
  liveSessionGen,
  onLiveContextChanged,
  onLiveRevoked,
  REVOKED_MESSAGE,
  sealLive,
  type LiveConnectionState,
} from './live';
import type { LivePairing, LiveRuntime } from './live-runtime';
import { go, type RouteId } from './router';
import { createStore, useStore, type Store } from './store';
import {
  budgetOf,
  canHandle,
  clip,
  DECISION_STATES,
  ident,
  inboxEventTheme,
  isWeakIsolationChoice,
  NO_EVENT_THEME,
  parseOptions,
  seatSwitchOf,
  summaryRecord,
  UNLIMITED_THIS_RUN,
  verifyOf,
  type BudgetUsage,
  type InboxTheme,
  type SeatSwitch,
  type ThemeOption,
  type VerifyView,
} from './themes';
import { inboxFeedStore, showToast, signStore } from './ui-state';
import type { InboxSummary, PathKind } from './view';

export { PUSH_UNSUBSCRIBE_TIMEOUT_MS } from '../platform/common';
export type { PushEnvironment } from '../platform/web';

// ── 模式 ─────────────────────────────────────────────────────────────────────────

/** 已配对且未吊销：数据屏切换到 live（未配对时保持演示态）。 */
export function useLiveMode(): boolean {
  return useStore(liveAuthStore, (state) => state.paired && !state.revoked);
}

/** live 运行时已启动（bootLive / startLive 之后）：配对屏走真实配对流程。 */
export function useLiveBooted(): boolean {
  return useStore(liveConnectionStore, (state) => state.phase !== 'off');
}

export function useLiveDevice(): CompanionDevice | null {
  return useStore(liveDeviceStore, (device) => device);
}

/** 连接状态 → 路径胶囊（Direct：局域网 WebRTC / Tailnet WSS；Relay：加密中继；未连上：重连中）。 */
export function livePathKind(state: LiveConnectionState): PathKind {
  if (state.phase !== 'connected') return 'offline';
  if (state.path === 'relay' || state.transport === 'relay') return 'relay';
  return state.transport === 'webrtc' ? 'lan' : 'tailnet';
}

// ── 收件箱条目与处理屏字段 ─────────────────────────────────────────────────────────

/** 收件箱条目的处理入口：handle =「处理」；view = 只读「查看」；none = 不给任何入口（需回电脑 / 只读兜底）。 */
export type LiveEntry = 'handle' | 'view' | 'none';

export interface LiveItem {
  readonly card: InboxCard;
  readonly event: InboxEvent | null;
  readonly summary: InboxSummary;
  readonly projectId: string | null;
  readonly segment: CardSegment;
  readonly desktopOnly: boolean;
  /** 该卡片已从最新 inbox.list 快照退场（已决 / 已合入 / 终态）：只保留为选中项的最后状态。 */
  readonly retired: boolean;
  /** M3 主题（尚未收到该运行的事件时为 NO_EVENT_THEME）。 */
  readonly theme: InboxTheme;
  readonly entry: LiveEntry;
}

function fallbackSummary(card: InboxCard): InboxSummary {
  return { title: '有新的事项待你处理', detail: '', tier: 't1', opens: card.segment === 'merge' ? 'diff' : 'decision' };
}

/** 处理入口：需回电脑或只读兜底 → none；主题允许去向屏的动作 → handle；其余已识别主题 → 只读查看。 */
export function entryOf(theme: InboxTheme, summary: InboxSummary, desktopOnly: boolean): LiveEntry {
  if (desktopOnly || theme.readOnlyReason !== null) return 'none';
  return canHandle(theme, summary.opens) ? 'handle' : 'view';
}

/** inbox.list 卡片 × 每个 runId 的最新 inbox.event 摘要（摘要逐字段校验，见 app/inbox.ts；主题见 app/themes.ts）。 */
export function liveItems(cards: readonly InboxCard[], events: readonly InboxEvent[]): LiveItem[] {
  const latest = latestEventByRun(events);
  return cards.map((card) => {
    const event = latest.get(card.runId) ?? null;
    const summary = event ? inboxEventSummary(event) : fallbackSummary(card);
    const theme = event ? inboxEventTheme(event) : NO_EVENT_THEME;
    const desktopOnly = inboxCardAction(card) === 'desktop-only';
    return {
      card,
      event,
      summary,
      projectId: event?.projectId ?? null,
      segment: displaySegment(card),
      desktopOnly,
      retired: false,
      theme,
      entry: entryOf(theme, summary, desktopOnly),
    };
  });
}

/** 没有收件箱卡片的运行的最新推送：只读动态（零入口、零提交控件）。 */
export interface LiveUpdate {
  readonly runId: string;
  readonly event: InboxEvent;
  readonly summary: InboxSummary;
  readonly projectId: string | null;
  readonly theme: InboxTheme;
  readonly entry: 'none';
}

/** 只读动态的展示上限（按最新推送在前）。 */
export const MAX_LIVE_UPDATES = 10;

/**
 * inbox.list 只列待拍板决策与可合入的终态运行：普通运行中的换席、预算预警、验证结果等推送没有卡片。取这些运行各自的最新
 * 事件作只读动态（entry = none）；有卡片的运行仍由 liveItems() 呈现，不属于任何运行的 device.updated 只走设备授权说明。
 */
export function liveUpdates(cards: readonly InboxCard[], events: readonly InboxEvent[]): LiveUpdate[] {
  const listed = new Set(cards.map((card) => card.runId));
  const updates: LiveUpdate[] = [];
  for (const [runId, event] of latestEventByRun(events)) {
    if (listed.has(runId) || event.kind === 'device.updated') continue;
    updates.push({
      runId,
      event,
      summary: inboxEventSummary(event),
      projectId: event.projectId ?? null,
      theme: inboxEventTheme(event),
      entry: 'none',
    });
  }
  return updates.sort((a, b) => b.event.seq - a.event.seq).slice(0, MAX_LIVE_UPDATES);
}

export function useLiveUpdates(): LiveUpdate[] {
  const cards = useStore(inboxFeedStore, (state) => state.cards);
  const events = useStore(inboxFeedStore, (state) => state.events);
  return liveUpdates(cards, events);
}

/** 可审批 T2 的设备档位上限（DeviceTier）。 */
const T2_TIERS: ReadonlySet<string> = new Set(['t2', 't3_guarded', 't3_full']);

/**
 * 「本次运行不限预算」可在手机上提交（决策屏与熔断屏共用的唯一判定）：事项不需回电脑、本设备具备 T2 能力（已注册
 * Passkey 且档位上限 ≥ T2），且电脑冻结的选项列表包含该选项。T0 / T1 或未注册 Passkey 的设备一律不可提交。
 */
export function unlimitedEligible(
  item: Pick<LiveItem, 'desktopOnly'>,
  device: CompanionDevice | null,
  options: readonly ThemeOption[],
): boolean {
  return (
    !item.desktopOnly &&
    device !== null &&
    device.webauthnRegistered &&
    T2_TIERS.has(device.tierMax) &&
    options.some((option) => option.id === UNLIMITED_THIS_RUN)
  );
}

/** 不属于任何运行的最新设备授权事件（device.updated 无 runId，不进收件箱卡片）。 */
export function useLiveDeviceNotice(): InboxTheme | null {
  const events = useStore(inboxFeedStore, (state) => state.events);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.kind !== 'device.updated') continue;
    const theme = inboxEventTheme(event);
    return theme.readOnlyReason === null && theme.notice !== null ? theme : null;
  }
  return null;
}

export function useLiveItems(): LiveItem[] {
  const cards = useStore(inboxFeedStore, (state) => state.cards);
  const events = useStore(inboxFeedStore, (state) => state.events);
  return liveItems(cards, events);
}

export interface LiveSelection {
  readonly runId: string | null;
  /** 选中时的卡片（线上 InboxCard 原样）：随后从快照退场时据此保留最后状态。 */
  readonly card: InboxCard | null;
}

const NO_SELECTION: LiveSelection = { runId: null, card: null };

export const liveSelectionStore: Store<LiveSelection> = createStore<LiveSelection>(NO_SELECTION);

export function selectRun(runId: string): void {
  liveSelectionStore.set({ runId, card: inboxFeedStore.get().cards.find((card) => card.runId === runId) ?? null });
}

/**
 * 当前选中（收件箱「处理」）的条目：优先取最新快照中的卡片；卡片已退场（已决 / 已合入 / 终态）时以选中时的卡片 +
 * 该 runId 最新事件给出最后状态（retired = true），用户正在查看的回执不因快照刷新而消失。未选时为 null。
 */
export function useSelectedItem(): LiveItem | null {
  const selection = useStore(liveSelectionStore, (state) => state);
  const cards = useStore(inboxFeedStore, (state) => state.cards);
  const events = useStore(inboxFeedStore, (state) => state.events);
  if (selection.runId === null) return null;
  const listed = cards.find((card) => card.runId === selection.runId);
  const card = listed ?? (selection.card?.runId === selection.runId ? selection.card : null);
  if (!card) return null;
  const [item] = liveItems([card], events);
  return listed ? item : { ...item, retired: true };
}

/** 电脑冻结的选项（标识已按 DecisionChoiceKind 白名单校验）。 */
export type LiveOption = ThemeOption;

export interface LivePriorJob {
  readonly title: string;
  readonly node: string;
  readonly state: string;
  readonly lastStep: string;
}

/**
 * InboxEvent.summary 中处理屏所需的可选字段（逐字段校验；缺失为 null / 空，界面据此不渲染对应动作）。
 * 字段按事件主题允许的动作裁剪：主题不允许拍板 → 决策标识 / 版本 / 选项 / 远端核对字段一律为空；不允许合入 → 无工作树；
 * 不允许停止 → 无运行状态；只读兜底（未识别类型 / 摘要异常 / 未知决策类型 / 弱隔离运行）→ 全部为空。
 */
export interface LiveDetail {
  readonly theme: InboxTheme;
  readonly decisionId: string | null;
  readonly rev: number | null;
  /** 手机上可选的选项（电脑冻结的列表中、且不指向弱隔离运行）。 */
  readonly options: readonly LiveOption[];
  /** 只能在电脑上确认的选项（弱隔离运行）：只展示，不可选、不可提交。 */
  readonly blockedOptions: readonly LiveOption[];
  /** 电脑下发了冻结的选项列表（含空列表）：此时只能提交列表中的选项，绝不补造缺省选项。 */
  readonly optionsListed: boolean;
  readonly note: string | null;
  readonly taskCardId: string | null;
  readonly attempt: number | null;
  readonly targetWorktreeId: string | null;
  readonly worktreeId: string | null;
  readonly approvedOutOfScopePaths: readonly string[];
  readonly mergeId: string | null;
  readonly postMergeState: string | null;
  readonly mergeState: string | null;
  readonly rollbackUntil: number | null;
  readonly rolledBackAt: number | null;
  readonly consumedTokens: number | null;
  readonly maxTokens: number | null;
  /** 预算的分维度投影（Token / 成本、成本未知）：说明与环形仪据此区分维度，绝不拿 Token 用量充当成本。 */
  readonly budget: BudgetUsage;
  readonly checks: readonly { readonly label: string; readonly ok: boolean }[];
  readonly remaining: string | null;
  readonly runState: string | null;
  readonly remoteJobId: string | null;
  readonly priorSummaryDigest: string | null;
  readonly priorJob: LivePriorJob | null;
  /** 主题允许在手机上签名合入 / 丢弃工作树。 */
  readonly canMerge: boolean;
  /** 主题允许在手机上回滚合入。 */
  readonly canRollback: boolean;
  /** 合入已回滚（merge.rolled_back）。 */
  readonly rolledBack: boolean;
  /** verify.result 的安全投影（状态 / 级别只认白名单，次数 / 轮次只认非负整数）。 */
  readonly verify: VerifyView | null;
  /** run.state 换席（seat_switched）：白名单厂商展示名。 */
  readonly seatSwitch: SeatSwitch | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const str = clip;

function uint(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function checks(value: unknown): { label: string; ok: boolean }[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 16).flatMap((item) => {
    const check = record(item);
    const label = str(check?.label, 80);
    return check && label && typeof check.ok === 'boolean' ? [{ label, ok: check.ok }] : [];
  });
}

function paths(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
}

function priorJob(value: unknown): LivePriorJob | null {
  const job = record(value);
  const title = str(job?.title);
  if (!job || !title) return null;
  return { title, node: str(job.node) ?? '—', state: str(job.state) ?? '—', lastStep: str(job.lastStep) ?? '—' };
}

export function liveDetailOf(event: InboxEvent | null): LiveDetail {
  const theme = event ? inboxEventTheme(event) : NO_EVENT_THEME;
  // 只读兜底：摘要不可信、处理字段不完整或手机不支持该事项——不交出任何字段，各处理屏随之不渲染任何动作。
  const shaped = event === null || theme.readOnlyReason !== null ? {} : summaryRecord(event).raw;
  const kind = theme.readOnlyReason === null ? (event?.kind ?? '') : '';
  const seat = seatSwitchOf(kind, shaped);
  // 换席只交出类型化的厂商投影：摘要里的其余原文（标题、说明、账号、主机……）一律不读。
  const raw = seat ? {} : shaped;
  const decide = theme.actions.has('decision');
  const choices = decide ? parseOptions(raw.options) : { selectable: [], blocked: [] };
  const state = ident(raw.state);
  const budget = budgetOf(raw);
  return {
    theme,
    decisionId: decide ? ident(raw.decisionId) : null,
    rev: decide ? uint(raw.rev) : null,
    options: choices.selectable,
    blockedOptions: choices.blocked,
    optionsListed: decide && Array.isArray(raw.options),
    note: str(raw.note),
    taskCardId: ident(raw.taskCardId),
    attempt: uint(raw.attempt),
    targetWorktreeId: ident(raw.targetWorktreeId),
    worktreeId: theme.actions.has('merge') ? ident(raw.worktreeId) : null,
    approvedOutOfScopePaths: paths(raw.approvedOutOfScopePaths),
    mergeId: ident(raw.mergeId),
    postMergeState: ident(raw.postMergeState),
    mergeState: ident(raw.mergeState),
    rollbackUntil: uint(raw.rollbackUntil),
    rolledBackAt: uint(raw.rolledBackAt),
    consumedTokens: budget.consumedTokens,
    maxTokens: budget.maxTokens,
    budget,
    checks: checks(raw.checks),
    remaining: str(raw.remaining),
    // 决策字段随附的 state 是决策状态（pending / resolved …），不是运行状态：不据此提供停止。
    runState: theme.actions.has('run') && state !== null && !DECISION_STATES.has(state) ? state : null,
    remoteJobId: decide ? ident(raw.remoteJobId) : null,
    priorSummaryDigest: decide ? ident(raw.priorSummaryDigest) : null,
    priorJob: decide ? priorJob(raw.priorJob) : null,
    canMerge: theme.actions.has('merge'),
    canRollback: theme.actions.has('rollback'),
    rolledBack: theme.kind === 'merge.rolled_back',
    verify: verifyOf(kind, raw),
    seatSwitch: seat,
  };
}

// ── 错误文案（IX-3，按 ccp/errors.ts 的动作精确呈现） ───────────────────────────────────

const GUARD_TEXT: Readonly<Record<string, string>> = {
  OutsideProjectScope: '该项目或路径不在本设备的授权范围内',
  TaskDispatchDisabled: '电脑端已关闭手机下发任务',
  TierExceeded: '超出本设备可审批的最高档位',
  MissingCapability: '本设备没有该操作的授权',
  WebAuthnRequired: '该操作需要 Passkey 确认',
  BudgetCapExceeded: '超出本设备的单次预算封顶',
  ConfirmCodeMismatch: '确认码不正确，请核对电脑屏幕上的确认码',
  WebAuthnChallengeMismatch: '签名与待签内容不符，已被电脑拒绝',
  WebAuthnCounterRegressed: 'Passkey 计数异常，本设备已被停用',
  ProjectRequired: '请先选择项目',
  DeviceRevoked: REVOKED_MESSAGE,
};

const CODE_TEXT: Readonly<Record<string, string>> = {
  IDEMPOTENCY_CONFLICT: '同一操作已在处理中',
  REQUEST_EXPIRED: '请求已过期，请重试',
  REQUEST_REPLAYED: '请求已过期，请重试',
  SIGNATURE_INVALID: '本机签名未通过电脑校验',
  DEVICE_NOT_PROVISIONED: '本机尚未完成配对',
  PROTOCOL_VERSION: '电脑端版本不兼容，请更新后再试',
};

const WEBAUTHN_TEXT: Readonly<Record<string, string>> = {
  DIGEST_MISMATCH: '摘要不一致：本机重算结果与电脑不符，已拒绝签名',
  PAGINATION_REQUIRED: '路径清单未能完整拉齐，已拒绝签名',
  CHALLENGE_EXPIRED: '签名挑战已过期，请重新发起',
  CHALLENGE_INVALID: '签名挑战格式不符，已拒绝签名',
  RP_ID_MISMATCH: '签名域与本机配置不符，已拒绝签名',
  USER_NOT_VERIFIED: '未通过生物识别验证，已停止提交',
  CREDENTIAL_MISSING: '本机尚未注册 Passkey，本设备最高 T1',
  CONFIRM_CODE_INVALID: '确认码须为 4 位数字',
  WEBAUTHN_ALG_UNSUPPORTED: '此设备的通行密钥算法不受支持，本设备最高只能处理 T1 事项',
  SPKI_UNSUPPORTED: '此设备的通行密钥类型不受支持，本设备最高只能处理 T1 事项',
  RESPONSE_INVALID: '通行密钥返回的数据不完整，请重试',
  PREVIEW_MISMATCH: '合入预览与待签内容不一致（摘要、目标提交、目标状态或越界文件），已拒绝签名',
  ABORTED: '签名已中止，未提交任何操作',
  // 壳平台无 Passkey 路径（含 fail-closed）：T2 / T3 一律交回桌面（w2 §0.2 PasskeyAdapter 注释）。
  PLATFORM_UNAVAILABLE: '本机无法使用通行密钥，请在桌面确认',
};

interface NamedError {
  readonly name?: unknown;
  readonly action?: unknown;
  readonly code?: unknown;
  readonly retryAfterMs?: unknown;
}

/** RPC 错误（CcpRpcError，按 name 鉴别以免把客户端实现拉进界面包体）的 IX-3 动作。 */
export function rpcActionOf(error: unknown): CcpErrorAction | null {
  const named = error as NamedError | null;
  return named && named.name === 'CcpRpcError' && record(named.action) ? (named.action as CcpErrorAction) : null;
}

/** 本地拒签（WebAuthnError）的原因码。 */
export function webauthnCodeOf(error: unknown): string | null {
  const named = error as NamedError | null;
  return named && named.name === 'WebAuthnError' && typeof named.code === 'string' ? named.code : null;
}

export function actionText(action: CcpErrorAction): string {
  switch (action.kind) {
    case 'stale-receipt':
      return '另一端已处理该事项，已刷新为最新状态';
    case 'silent-rehandshake':
      return '会话已自动续期，请再试一次';
    case 'confirmation-required':
      return '内容已变化，请重新核对';
    case 'rollback-drifted':
      return `回滚目标已变化（${action.driftedPaths.length} 个文件），手机不可强制回滚。${DESKTOP_ONLY_MESSAGE}`;
    case 'shadow-missing':
      return `合入前快照缺失，手机无法回滚。${DESKTOP_ONLY_MESSAGE}`;
    case 'failed':
      return (action.reason && GUARD_TEXT[action.reason]) || (action.code && CODE_TEXT[action.code]) || '操作未完成，请稍后重试';
    default: {
      const effect = effectFor(action);
      return effect.kind === 'none' ? '' : effect.message;
    }
  }
}

/** 任一失败 → 屏内横幅文案（从不透出服务端原始消息）。 */
export function liveIssueText(error: unknown): string {
  const action = rpcActionOf(error);
  if (action) return actionText(action);
  const code = webauthnCodeOf(error);
  if (code) return WEBAUTHN_TEXT[code] ?? '签名未完成，已停止提交';
  const named = error as NamedError | null;
  const name = named?.name;
  if (name === 'SigningCancelled') return '已取消签名，未提交任何操作';
  if (name === 'SigningInvalidated') return SIGN_TARGET_CHANGED_MESSAGE;
  if (name === 'SigningBusy') return SIGN_BUSY_MESSAGE;
  // 本地限流冷却：与 RATE_LIMITED 同一文案（剩余秒数按冷却余量计算）。
  if (name === 'LiveCooldown' && typeof named?.retryAfterMs === 'number') {
    return actionText({ kind: 'backoff', retryAfterMs: named.retryAfterMs });
  }
  if (name === 'LiveError') return '未连接电脑，请稍后重试';
  if (name === 'CcpClientError') return '与电脑的连接已中断，请稍后重试';
  return '操作未完成，请稍后重试';
}

// ── 查询与 T1 控制 ──────────────────────────────────────────────────────────────────

class LiveOfflineError extends Error {
  override readonly name = 'LiveError';
}

/** 运行时（自吊销已确认即视为不可用：常规操作与签署一律封禁）。 */
function requireRuntime(): LiveRuntime {
  const runtime = liveRuntime();
  if (!runtime || liveAuthStore.get().sealed) throw new LiveOfflineError('live runtime is not running');
  return runtime;
}

/**
 * 会话代次守卫：发起后代次变化（撤权 / 自吊销 / 复位）即丢弃结果与错误——交还永不结算的 Promise，
 * 调用方（屏组件）在 await 之后的任何写入随之作废，旧会话的数据与错误绝不回写到界面。
 */
export function sessionBound<T>(task: () => Promise<T>): Promise<T> {
  const gen = liveSessionGen();
  return new Promise<T>((resolve, reject) => {
    task().then(
      (value) => {
        if (gen === liveSessionGen()) resolve(value);
      },
      (error: unknown) => {
        if (gen === liveSessionGen()) reject(error);
      },
    );
  });
}

/** T0 会话内方法（查询）。 */
export function liveCall<M extends SessionMethod>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
  return sessionBound(async () => requireRuntime().call(method, params));
}

/** T1 签名方法（设备签名信封，无两段式）。 */
export function liveSigned<M extends SignedMethod>(method: M, params: UnsignedParams<M>): Promise<ResultOf<M>> {
  return sessionBound(async () => requireRuntime().callSigned(method, params));
}

export type LiveQuery<T> =
  | { readonly status: 'idle' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: T }
  | { readonly status: 'error'; readonly message: string };

const IDLE_QUERY: LiveQuery<never> = { status: 'idle' };

/** 屏级查询结果（键 = 屏内固定用途名；输入参数随结果一并存放）。 */
export const liveQueryStore: Store<Readonly<Record<string, LiveQuery<unknown>>>> = createStore<
  Readonly<Record<string, LiveQuery<unknown>>>
>({});

export function useLiveQuery<T>(key: string): LiveQuery<T> {
  return useStore(liveQueryStore, (state) => (state[key] ?? IDLE_QUERY) as LiveQuery<T>);
}

function setQuery(key: string, value: LiveQuery<unknown>): void {
  liveQueryStore.update((state) => ({ ...state, [key]: value }));
}

/** 查询序号的单调来源（全局递增，绝不复用）。 */
let querySerial = 0;
/**
 * 每个键当前有效的查询序号（R5）：runLiveQuery 每次发起都换新序号，clearLiveQuery 换新序号、撤权清理整体清空——
 * 只有序号仍是该键最新一次的查询才能写回，快速切换卡片时先发后至的旧查询绝不覆盖新卡片的结果。
 */
const querySeq = new Map<string, number>();

/**
 * 执行查询并写入 liveQueryStore[key]；失败写入 IX-3 文案并返回 null。
 * 会话代次在结算时已变化（撤权 / 自吊销 / 复位），或该键随后又发起了新查询 / 已被清除：结果与错误一律丢弃，绝不覆盖
 * 新查询的结果、也不重建已清空的条目。
 */
export async function runLiveQuery<T>(key: string, load: (runtime: LiveRuntime) => Promise<T>): Promise<T | null> {
  const gen = liveSessionGen();
  const seq = (querySerial += 1);
  querySeq.set(key, seq);
  setQuery(key, { status: 'loading' });
  try {
    const data = await load(requireRuntime());
    if (gen !== liveSessionGen() || querySeq.get(key) !== seq) return null;
    setQuery(key, { status: 'ready', data });
    return data;
  } catch (error) {
    if (gen !== liveSessionGen() || querySeq.get(key) !== seq) return null;
    setQuery(key, { status: 'error', message: liveIssueText(error) });
    return null;
  }
}

export function clearLiveQuery(key: string): void {
  // 作废该键的在途查询：随后结算的结果不再写回。
  querySeq.set(key, (querySerial += 1));
  liveQueryStore.update((state) => {
    if (!(key in state)) return state;
    const next = { ...state };
    delete next[key];
    return next;
  });
}

/** 全量刷新收件箱（inbox.list 分页快照）。 */
export function refreshLiveInbox(): Promise<null | true> {
  return runLiveQuery('inbox.refresh', async (runtime) => {
    await runtime.refreshInbox();
    return true as const;
  });
}

/** 新的幂等键（16 B 随机数的十六进制）。 */
export function newIdempotencyKey(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ── 两段式签批（T2 / 部分 T3 → 所见即所签） ─────────────────────────────────────────────

export type LiveFlowOutcome = 'none' | 'done' | 'cancelled' | 'changed' | 'refused' | 'failed';

export interface LiveFlowState {
  /** 待签事项的界面标题。 */
  readonly title: string | null;
  readonly method: ConfirmableMethod | null;
  /** 完成后可返回的处理屏。 */
  readonly returnTo: RouteId | null;
  /** 请求在途（第一段或第二段）。 */
  readonly submitting: boolean;
  /** 已核验视图就绪，等待本机确认。 */
  readonly awaiting: boolean;
  /** Passkey 断言进行中。 */
  readonly approving: boolean;
  readonly outcome: LiveFlowOutcome;
  readonly message: string | null;
}

const IDLE_FLOW: LiveFlowState = {
  title: null,
  method: null,
  returnTo: null,
  submitting: false,
  awaiting: false,
  approving: false,
  outcome: 'none',
  message: null,
};

export const liveFlowStore: Store<LiveFlowState> = createStore(IDLE_FLOW);

/** 已有签署流在途时再发起第二个：直接拒绝（不发任何请求）。 */
export const SIGN_BUSY_MESSAGE = '已有一项签署正在进行，请先完成或放弃后再发起';

/** 弱隔离运行只能在电脑上确认：手机端在发出任何请求之前拒绝。 */
export const WEAK_ISOLATION_BLOCKED_MESSAGE = '以弱隔离方式运行须在电脑上确认，手机不会提交该选项';

/** decision.resolve 的选项是否指向弱隔离运行（客户端硬拦截，与界面不渲染该选项互为兜底）。 */
function weakIsolationRequest(method: ConfirmableMethod, params: unknown): boolean {
  return method === 'decision.resolve' && isWeakIsolationChoice(record(params)?.choice);
}

/** 签署目标已不可在手机上处理（转为只读 / 需回电脑 / 已处理 / 已退场……）：作废本次签署。 */
export const SIGN_TARGET_CHANGED_MESSAGE = '事项状态已变化（已处理、已失效或改为仅供查看），本次签署已作废，未提交任何操作';

class SigningCancelled extends Error {
  override readonly name = 'SigningCancelled';
}

class SigningInvalidated extends Error {
  override readonly name = 'SigningInvalidated';
}

interface PendingApproval {
  /** 所属签署流的令牌（只有持锁的令牌能放行或清理）。 */
  readonly token: number;
  readonly prepared: PreparedConfirmation;
  /** 本次挑战的系统弹窗中止器（放弃 / 撤权 / 复位时同步中止）。 */
  readonly abort: AbortController;
  /** 目标复核：所绑定的事项仍可在手机上处理（runConfirmable 按 SignRequest.target 生成，共用本次尝试的作废闩）。 */
  readonly check: () => boolean;
  resolve(factors: ConfirmationFactors): void;
  reject(error: unknown): void;
}

/**
 * 签署目标的具体操作（与所签方法一一对应，复核时逐项比对该操作自己所需的标识，绝不共用主题的「合入」动作面）：
 * decision = decision.resolve；merge = merge.apply；discard = worktree.discard；rollback = merge.rollback。
 */
export type SignAction = 'decision' | 'merge' | 'discard' | 'rollback';

const SIGN_METHOD: Readonly<Record<SignAction, ConfirmableMethod>> = {
  decision: 'decision.resolve',
  merge: 'merge.apply',
  discard: 'worktree.discard',
  rollback: 'merge.rollback',
};

/** 签署目标：所属运行与该次签署的具体操作（须与所签方法一致）。 */
export interface SignTarget {
  readonly runId: string;
  readonly action: SignAction;
}

export interface SignRequest {
  readonly title: string;
  readonly returnTo: RouteId;
  /** 绑定的事项：缺省不复核（不针对具体事项的签署，如下发任务）。 */
  readonly target?: SignTarget;
}

interface LastRequest extends SignRequest {
  readonly method: ConfirmableMethod;
  readonly params: UnsignedParams<ConfirmableMethod>;
}

let pending: PendingApproval | null = null;
let lastRequest: LastRequest | null = null;
/** 单一在途签署锁：持锁流的 flowToken（0 = 空闲）。 */
let lockToken = 0;
let tokenSeq = 0;
/** 正在取 Passkey 断言的挑战（防重入：同一挑战在途时再次 approveSigning 直接返回）。 */
let signingInFlight: PendingApproval | null = null;

/** 是否有签署流在途（第一段请求、等待本机确认或第二段）。 */
export function signingLocked(): boolean {
  return lockToken !== 0;
}

/** 运行时的 authorize 回调（绑定 flowToken）：只读视图已由运行时核验并写入 liveSignStore；跳转所见即所签屏等待用户。 */
function awaitApproval(token: number, prepared: PreparedConfirmation, check: () => boolean): Promise<ConfirmationFactors> {
  if (token !== lockToken) return Promise.reject(new SigningCancelled('the signing flow no longer owns the lock'));
  if (pending?.token === token) {
    pending.abort.abort();
    pending.reject(new SigningCancelled('superseded by a newer confirmation'));
  }
  // 第一段期间事项已不可处理：不进入所见即所签屏，直接作废。
  if (!check()) return Promise.reject(new SigningInvalidated('the signing target is no longer actionable'));
  return new Promise<ConfirmationFactors>((resolve, reject) => {
    pending = { token, prepared, abort: new AbortController(), check, resolve, reject };
    // 新挑战：翻页与确认码一律复位（不沿用上一次签署的输入）。
    signStore.update((state) => ({ ...state, page: 0, code: '', signed: false }));
    liveFlowStore.update((state) => ({ ...state, awaiting: true, approving: false }));
    go('sign');
  });
}

/** 签批失败收尾：签批状态落到非在途的失败 / 取消态；follow = false（会话代次已变）时不按回执跳转。 */
function settleFailure(error: unknown, follow = true): void {
  const action = rpcActionOf(error);
  const code = webauthnCodeOf(error);
  const cancelled = (error as NamedError | null)?.name === 'SigningCancelled';
  const outcome: LiveFlowOutcome = cancelled
    ? 'cancelled'
    : action?.kind === 'confirmation-required'
      ? 'changed'
      : code
        ? 'refused'
        : 'failed';
  liveFlowStore.update((state) => ({
    ...state,
    submitting: false,
    awaiting: false,
    approving: false,
    outcome,
    message: liveIssueText(error),
  }));
  // 抢批：另一端已处理 → 续传屏按原始 DecisionStaleDetail 呈现回执（live.ts 已记录并全量刷新）。
  if (follow && action?.kind === 'stale-receipt') go('resume');
}

/**
 * 统一签批：第一段直接成功（T1 / 无需确认）即返回结果；需要确认时经所见即所签屏取得用户批准后发第二段。
 * 失败一律止于错误态（返回 null，liveFlowStore 给出精确文案），不降级、不重试、不自动重签。
 */
export async function runConfirmable<M extends ConfirmableMethod>(
  method: M,
  params: UnsignedParams<M>,
  request: SignRequest,
): Promise<ResultOf<M> | null> {
  // 弱隔离运行：在取锁与触达运行时之前拒绝——零请求、不占签署锁、不改动在途流。
  if (weakIsolationRequest(method, params)) {
    showToast(WEAK_ISOLATION_BLOCKED_MESSAGE);
    return null;
  }
  // 单一在途锁：已有签署流（含等待本机确认）时绝不开启第二个，也不触碰在途流的任何状态。
  if (lockToken !== 0) {
    showToast(SIGN_BUSY_MESSAGE);
    return null;
  }
  // 目标事项已不可在手机上处理（界面尚未刷新时的兜底）：零请求、不占签署锁。
  if (!targetActionable(method, params, request.target)) {
    showToast(SIGN_TARGET_CHANGED_MESSAGE);
    return null;
  }
  const token = (tokenSeq += 1);
  lockToken = token;
  const gen = liveSessionGen();
  /**
   * 本流仍持锁（R5）：复位 / 撤权经 resetLiveFlow() 清零锁并把签批状态复位为空闲，之后再开的新流换新令牌——持锁即保证
   * liveFlowStore 仍归本流所有。会话代次已变（断线重连 / 以会话票据恢复，未经复位）时本流同样负责收尾，绝不把
   * submitting / awaiting / approving 卡在 true。
   */
  const holds = (): boolean => lockToken === token;
  /** 本流仍持锁且会话代次未变：只有此时才交还结果、按回执跳转，复核与发送闸也以此为前提。 */
  const owns = (): boolean => holds() && gen === liveSessionGen();
  /**
   * 本次尝试的作废闩（R4）：自取锁起至本次签批结算为止，任何一次复核看到目标不可处理（或本流已失去签署锁 / 会话代次已变）
   * 即永久置位——之后的推送即使把事项恢复为可处理也绝不解除。
   */
  let invalidated = false;
  /** 带闩的目标复核：挑战进入、所见即所签屏、取断言前后、上下文变化与发送闸共用同一个闩。 */
  const check = (): boolean => {
    if (!invalidated && (!owns() || !targetActionable(method, params, request.target))) invalidated = true;
    return !invalidated;
  };
  // 整个尝试期间持续复核（R4）：收件箱快照 / 增量或设备档案每次变化都复核——挑战待确认、断言在途，以及断言已放行、pending
  // 已清空而设备签名仍在途时都不例外；不可处理即置闩，挑战仍待确认时同步中止系统弹窗并作废挑战。
  const unwatch = onLiveContextChanged(() => {
    if (check()) return;
    const current = pending;
    if (current?.token === token) abandon(current);
  });
  lastRequest = { ...request, method, params: params as UnsignedParams<ConfirmableMethod> };
  liveFlowStore.set({ ...IDLE_FLOW, title: request.title, method, returnTo: request.returnTo, submitting: true });
  /**
   * 发送前复核（运行时发送闸在每个同方法请求帧写入通道前同步调用）：闩已置位或目标此刻不可处理即复位确认码与翻页并抛
   * SigningInvalidated——请求零字节发出。覆盖 approveSigning() 放行之后（pending 已清空）、设备签名仍在途时到达的只读推送 /
   * 快照刷新；其间事项先转为只读、随后又被推送恢复为可处理，闩仍拦下第二段。
   */
  const guard = (): void => {
    if (check()) return;
    signStore.update((state) => ({ ...state, page: 0, code: '', signed: false }));
    throw new SigningInvalidated('the signing target is no longer actionable');
  };
  try {
    const result = await requireRuntime().callWithConfirmation(
      method,
      params,
      (prepared) => awaitApproval(token, prepared, check),
      guard,
    );
    // 已被复位 / 撤权作废（锁已清零、签批状态已复位）：静默。
    if (!holds()) return null;
    // 仍持锁即由本流收尾（会话代次已变也一样：发送闸在代次变化后拒发，能走到这里说明请求帧已在代次变化之前写出）。
    liveFlowStore.update((state) => ({
      ...state,
      submitting: false,
      awaiting: false,
      approving: false,
      outcome: 'done',
      message: null,
    }));
    // 会话代次已变：结果不交还屏组件（旧会话的结果绝不回写到界面）。
    return owns() ? result : null;
  } catch (error) {
    // 仍持锁即由本流收尾：会话代次已变（挑战被上下文复核 / 取断言前后复核作废、发送闸拒发、旧链路报错……）同样落到
    // 非在途的失败 / 取消态并释放界面；只有代次未变时才按回执跳转续传屏。
    if (holds()) settleFailure(error, owns());
    return null;
  } finally {
    unwatch();
    // 只有持锁的令牌才有权清理：旧流（已被复位或撤权作废）的 finally 绝不清掉新流的 pending 与锁。
    if (lockToken === token) {
      lockToken = 0;
      if (pending?.token === token) pending = null;
    }
  }
}

/**
 * 所见即所签屏：用户滑动确认后以本机 Passkey 对已核验的挑战取断言（部分 T3 另带 4 位确认码）。
 * 防重入：同一挑战的断言已在途（signingInFlight）时再次调用直接返回——不并发发起第二个系统弹窗、不打断在途断言。
 */
export async function approveSigning(confirmCode?: string): Promise<void> {
  const current = pending;
  // 取断言之前复核目标：事项已转为只读 / 已退场即作废，不弹系统 Passkey 窗口。
  if (!current || current.token !== lockToken || signingInFlight === current || abandonIfStale(current)) return;
  signingInFlight = current;
  /** 该挑战仍待放行且其签署流仍持锁（复位 / 撤权经 resetLiveFlow() 清空 pending 并清零锁）。 */
  const holds = (): boolean => pending === current && current.token === lockToken;
  liveFlowStore.update((state) => ({ ...state, approving: true }));
  try {
    const factors = await requireRuntime().passkeyFactors(current.prepared, confirmCode, current.abort.signal);
    // 放行第二段之前再复核一次（带闩）：断言期间事项已转为只读 / 已退场，或会话代次已变（断线重连，未经复位——复核
    // 同样失败）即作废挑战，由 runConfirmable 收尾并释放界面，绝不发出第二段、也不把 approving 卡在 true。
    if (holds() && !abandonIfStale(current)) {
      // 第二段已放行：pending 清空，挑战不再可作废；本次尝试的上下文复核（runConfirmable 的作废闩）仍在登记中，设备签名
      // 在途期间看到目标不可处理即永久置闩，运行时发送闸上的 guard 见闩即拒发——直到第二段请求帧写入通道之前；写出之后的
      // 收件箱更新只是本次提交的回执。
      pending = null;
      current.resolve(factors);
    }
  } catch (error) {
    if (holds()) current.reject(error);
  } finally {
    if (signingInFlight === current) signingInFlight = null;
  }
}

/**
 * 签署目标是否仍可在手机上处理：目标操作与所签方法一致、卡片仍在最新 inbox.list 快照中（未退场）、不需回电脑、主题未转为
 * 只读，且该操作自己所需的标识仍在并与本次请求一致（失败即关闭）：
 * - decision.resolve：允许拍板、决策标识 / 版本一致、所选项仍在冻结选项中（本次不限预算另须 unlimitedEligible）；
 * - merge.apply：允许合入、任务卡标识仍在且一致，尝试与目标工作树一致（未携带即都未携带；摘要原文携带却不合法即视为不一致）；
 * - worktree.discard：工作树标识仍在且一致（主题不允许合入时 liveDetailOf 不交出工作树）；
 * - merge.rollback：允许回滚、合入记录仍在且一致、合入后状态一致。
 */
function targetActionable(method: ConfirmableMethod, params: unknown, target: SignTarget | undefined): boolean {
  if (!target) return true;
  if (SIGN_METHOD[target.action] !== method) return false;
  const { cards, events } = inboxFeedStore.get();
  const card = cards.find((entry) => entry.runId === target.runId);
  if (!card) return false;
  const [item] = liveItems([card], events);
  if (item.desktopOnly || item.theme.readOnlyReason !== null) return false;
  const request = record(params) ?? {};
  const detail = liveDetailOf(item.event);
  switch (target.action) {
    case 'decision':
      return (
        item.theme.actions.has('decision') &&
        detail.decisionId !== null &&
        detail.decisionId === request.decisionId &&
        detail.rev === request.expectedRev &&
        detail.options.some((option) => option.id === request.choice) &&
        (request.choice !== UNLIMITED_THIS_RUN || unlimitedEligible(item, liveDeviceStore.get(), detail.options))
      );
    case 'merge': {
      // R5：摘要原文带了尝试 / 目标工作树、却未通过校验（非整数 / 负数 / 非字符串 / 空串……）即视为目标已变化——
      // liveDetailOf 把畸形值收敛为 null，若已批准的请求本就未带该字段，「都未携带」的相等比较会误放行。
      const raw = item.event ? summaryRecord(item.event).raw : {};
      if (raw.attempt !== undefined && raw.attempt !== null && detail.attempt === null) return false;
      if (raw.targetWorktreeId !== undefined && raw.targetWorktreeId !== null && detail.targetWorktreeId === null) return false;
      return (
        detail.canMerge &&
        detail.taskCardId !== null &&
        detail.taskCardId === request.taskCardId &&
        (detail.attempt ?? undefined) === request.attempt &&
        (detail.targetWorktreeId ?? undefined) === request.targetWorktreeId
      );
    }
    case 'discard':
      return detail.canMerge && detail.worktreeId !== null && detail.worktreeId === request.worktreeId;
    case 'rollback':
      return (
        detail.canRollback &&
        detail.mergeId !== null &&
        detail.mergeId === request.mergeId &&
        detail.postMergeState !== null &&
        detail.postMergeState === request.expectedPostMergeState
      );
    default:
      return false;
  }
}

/** 作废在途挑战：中止系统弹窗、拒绝挑战（不发第二段）并复位确认码与翻页；runConfirmable 随后以「事项状态已变化」结束并释放锁。 */
function abandon(current: PendingApproval): void {
  if (pending === current) pending = null;
  current.abort.abort();
  current.reject(new SigningInvalidated('the signing target is no longer actionable'));
  signStore.update((state) => ({ ...state, page: 0, code: '', signed: false }));
}

/** 复核在途挑战（带闩）：目标已不可处理即作废挑战；返回是否已作废。 */
function abandonIfStale(current: PendingApproval): boolean {
  if (current.check()) return false;
  abandon(current);
  return true;
}

/** 所见即所签屏：在途挑战的目标仍可处理（随收件箱与设备档案重渲染；不可处理时屏内停用确认）。 */
export function useSigningTargetValid(): boolean {
  useStore(inboxFeedStore, (state) => state);
  useStore(liveDeviceStore, (device) => device);
  return pending === null || pending.check();
}

/** 放弃本次签署：中止进行中的系统弹窗、不发第二段、丢弃本次挑战（只作用于持锁流）。 */
export function cancelSigning(): void {
  const current = pending;
  if (!current || current.token !== lockToken) return;
  current.abort.abort();
  current.reject(new SigningCancelled('cancelled by the user'));
}

/** 内容变化或挑战过期后由用户重新发起（新的第一段、新挑战；绝不复用旧 nonce）。 */
export function retrySigning(): Promise<unknown> | null {
  const last = lastRequest;
  return last ? runConfirmable(last.method, last.params, last) : null;
}

/** 作废在途签署（撤权 / 复位）：中止系统弹窗、拒绝挑战并释放锁；旧流随后的结算因不再持锁而一律静默。 */
export function resetLiveFlow(): void {
  const current = pending;
  pending = null;
  lockToken = 0;
  lastRequest = null;
  signingInFlight = null;
  current?.abort.abort();
  current?.reject(new SigningCancelled('reset'));
  liveFlowStore.set(IDLE_FLOW);
}

// ── 配对（XXpsk3 → SAS → Passkey） ────────────────────────────────────────────────────

export type LivePairStep = 'scan' | 'connecting' | 'sas' | 'waiting' | 'passkey' | 'registering' | 'done';
export type LivePairFailure = 'invalid' | 'expired' | 'mismatch' | 'rejected' | 'timeout' | 'failed';

export interface LivePairState {
  readonly step: LivePairStep;
  readonly sas: string | null;
  readonly failure: LivePairFailure | null;
  readonly passkey: boolean;
  /** Passkey 注册失败等非致命提示。 */
  readonly message: string | null;
}

const IDLE_PAIR: LivePairState = { step: 'scan', sas: null, failure: null, passkey: false, message: null };
export const DEFAULT_DEVICE_NAME = '我的手机';

export const livePairStore: Store<LivePairState> = createStore(IDLE_PAIR);

let pairing: LivePairing | null = null;
/** 进行中的 beginLivePairing（拨号 / 握手阶段，尚未给出核对码）的中止器。 */
let pairingAbort: AbortController | null = null;

/** 结束当前配对（任一阶段）：中止拨号 / 握手（含等待本机签名密钥期间）或已给出核对码的会话，覆写全部临时秘密。 */
function abortPairing(): void {
  pairingAbort?.abort();
  pairingAbort = null;
  pairing?.abort();
  pairing = null;
}

const PAIRING_FAILURES: Readonly<Record<string, LivePairFailure>> = {
  'invalid-offer': 'invalid',
  expired: 'expired',
  mismatch: 'mismatch',
  rejected: 'rejected',
  timeout: 'timeout',
};

function failPairing(error: unknown): void {
  const named = error as NamedError | null;
  const code = named?.name === 'PairingError' && typeof named.code === 'string' ? named.code : null;
  livePairStore.set({ ...IDLE_PAIR, failure: (code && PAIRING_FAILURES[code]) || 'failed' });
}

/** 扫码或粘贴配对码后开始配对：XXpsk3 三条握手消息完成即给出 6 位核对码。 */
export async function beginLivePairing(offerText: string, deviceName: string): Promise<void> {
  abortPairing();
  const controller = new AbortController();
  pairingAbort = controller;
  livePairStore.set({ ...IDLE_PAIR, step: 'connecting' });
  try {
    const runtime = await ensureLiveRuntime();
    const session = await runtime.beginPairing(offerText.trim(), deviceName.trim() || DEFAULT_DEVICE_NAME, controller.signal);
    // 期间已重新开始 / 核对不一致 / 撤权清理：迟到的会话立即结束，不写入配对进度。
    if (controller.signal.aborted) {
      session.abort();
      return;
    }
    pairing = session;
    livePairStore.set({ ...IDLE_PAIR, step: 'sas', sas: session.sas });
  } catch (error) {
    if (!controller.signal.aborted) failPairing(error);
  } finally {
    if (pairingAbort === controller) pairingAbort = null;
  }
}

/** 两边核对码一致：等待电脑确认，随后写入密钥与会话票据并进入 live。 */
export async function confirmLivePairing(): Promise<void> {
  const session = pairing;
  if (!session) return;
  livePairStore.update((state) => ({ ...state, step: 'waiting' }));
  try {
    await session.confirm();
    // 等待期间已被结束（重新开始 / 撤权清理）：结果不再写入配对进度。
    if (pairing === session) livePairStore.update((state) => ({ ...state, step: 'passkey', sas: null }));
  } catch (error) {
    if (pairing === session) failPairing(error);
  } finally {
    if (pairing === session) pairing = null;
  }
}

/** 核对码不一致：立即断链并覆写全部临时秘密。 */
export function rejectLivePairing(): void {
  abortPairing();
  livePairStore.set({ ...IDLE_PAIR, failure: 'mismatch' });
}

export function restartLivePairing(): void {
  abortPairing();
  livePairStore.set(IDLE_PAIR);
}

/** 注册 ES256 Passkey（须已连上电脑）：成功后本设备可审批 T2 / 部分 T3。 */
export async function registerLivePasskey(displayName: string): Promise<boolean> {
  const gen = liveSessionGen();
  livePairStore.update((state) => ({ ...state, step: 'registering', message: null }));
  try {
    await requireRuntime().registerPasskey(displayName.trim() || DEFAULT_DEVICE_NAME);
    if (gen !== liveSessionGen()) return false;
    liveAuthStore.update((state) => ({ ...state, webauthnRegistered: true }));
    liveDeviceStore.update((device) => (device ? { ...device, webauthnRegistered: true } : device));
    livePairStore.update((state) => ({ ...state, step: 'done', passkey: true }));
    return true;
  } catch (error) {
    if (gen === liveSessionGen()) livePairStore.update((state) => ({ ...state, step: 'passkey', message: liveIssueText(error) }));
    return false;
  }
}

export function skipLivePasskey(): void {
  livePairStore.update((state) => ({ ...state, step: 'done', passkey: false, message: null }));
}

// ── 推送（push.register；本机订阅经 platform.push，M4-M01） ─────────────────────────────────

/** w2 §0.2 PushOutcome：在原六种结果之上追加 'no-distributor' 与 'pending'。 */
export type LivePushOutcome = PushOutcome;

export const PUSH_OUTCOME_TEXT: Readonly<Record<LivePushOutcome, string>> = {
  registered: '推送提醒已开启',
  unregistered: '推送提醒已关闭',
  unsupported: '当前浏览器不支持推送提醒（iOS 需先添加到主屏幕）',
  denied: '通知权限未开启，请在系统设置中允许通知',
  'no-key': '电脑尚未提供推送公钥，暂时无法开启推送提醒',
  failed: '推送设置未完成，请稍后重试',
  'no-distributor': '推送未启用（未安装 UnifiedPush 分发器）',
  pending: '正在等待推送分发器响应',
};

/**
 * 本机推送端口：缺省取 platform.push（浏览器即原 Web Push 逻辑，已原样搬入懒块 platform/web.ts）；显式传入的
 * PushEnvironment（单测注入；null = 不支持推送）按同一 Web Push 适配。
 */
async function pushPort(env?: PushEnvironment | null): Promise<PushAdapter> {
  return env === undefined ? (await getPlatform()).push : (await loadWeb()).webPushAdapter(() => env);
}

/** 开启推送：本机取得订阅（通知权限 → 订阅，只用电脑下发的推送公钥）→ push.register（会话签名，逻辑不变）。 */
export async function enableLivePush(applicationServerKey: string | null, env?: PushEnvironment | null): Promise<LivePushOutcome> {
  try {
    const result = await (await pushPort(env)).subscribe(applicationServerKey);
    if (result.kind === 'unavailable') return result.outcome;
    // UnifiedPush 端点轮换后的重新登记由 live 运行时订阅 platform.push.onSubscriptionChange 完成。
    await liveSigned('push.register', { subscription: result.subscription });
    return 'registered';
  } catch {
    return 'failed';
  }
}

/** 关闭推送：先在电脑侧注销（subscription = null），再撤销本机订阅（限时，未能确认即 failed）。 */
export async function disableLivePush(env?: PushEnvironment | null): Promise<LivePushOutcome> {
  try {
    await liveSigned('push.register', { subscription: null });
    await (await pushPort(env)).unsubscribe();
    return 'unregistered';
  } catch {
    return 'failed';
  }
}

// ── 屏内草稿（按用途键持有，如「decision:<runId>」；吊销与复位时整体清空） ─────────────────

export const liveDraftStore: Store<Readonly<Record<string, unknown>>> = createStore<Readonly<Record<string, unknown>>>({});

/** 读取 / 修补一份屏内草稿（缺省取 initial；修补只合并给出的字段）。initial 须为模块级常量。 */
export function useLiveDraft<T extends object>(key: string, initial: T): readonly [T, (patch: Partial<T>) => void] {
  const value = useStore(liveDraftStore, (drafts) => (drafts[key] as T | undefined) ?? initial) as unknown as T;
  const patch = (next: Partial<T>): void =>
    liveDraftStore.update((drafts) => ({ ...drafts, [key]: { ...((drafts[key] as T | undefined) ?? initial), ...next } }));
  return [value, patch] as const;
}

// ── 撤权 ─────────────────────────────────────────────────────────────────────────

/** 本机擦除未能确认完成（事务中止、KeyStore 打不开等）：显式告知，绝不假装已擦除。 */
export const WIPE_FAILED_MESSAGE = '本机密钥擦除未能确认完成，请关闭本页后在浏览器设置中清除本站数据';

const scrubbers = new Set<() => void>();

/**
 * 屏模块登记自身模块级状态（输入框、草稿、结果态）的撤权清理器：在模块加载时调用一次；撤权与自吊销时随
 * clearRevokedSessionUi() 同步执行（尚未加载的屏没有残留可清）。
 */
export function onSessionScrub(scrub: () => void): void {
  scrubbers.add(scrub);
}

/**
 * 统一的同步撤权清理入口（经认证的 DEVICE_REVOKED 经 onLiveRevoked、本机自吊销经 selfRevokeLive 同步触发）：
 * 作废在途签署（中止系统弹窗、不发第二段）、清空选中事项、查询结果与屏内草稿、所见即所签的确认码与翻页、配对进度，
 * 并调用各屏登记的清理器（下发草稿与搜索词、合入草稿、停止运行结果、推送 / 吊销开关、配对码输入）。
 */
export function clearRevokedSessionUi(): void {
  // 先递增会话代次（唯一的界面层复位入口）：之后才结算的旧查询 / 签批 / 注册结果一律丢弃，不回填下面清空的 store。
  advanceLiveSession();
  resetLiveFlow();
  abortPairing();
  livePairStore.set(IDLE_PAIR);
  liveSelectionStore.set(NO_SELECTION);
  // 作废全部键的在途查询（序号来源单调递增、绝不复用：之后发起的查询拿到的都是新序号）。
  querySeq.clear();
  liveQueryStore.set({});
  liveDraftStore.set({});
  signStore.update((state) => ({ ...state, page: 0, code: '', signed: false }));
  for (const scrub of scrubbers) {
    try {
      scrub();
    } catch (error) {
      console.error('session scrubber failed', error);
    }
  }
}

onLiveRevoked(clearRevokedSessionUi);

/** 本机浏览器推送订阅未能确认退订（浏览器拒绝、SW 不可用或超时）。 */
export const PUSH_UNSUBSCRIBE_FAILED_MESSAGE = '本机浏览器的推送订阅未能确认退订，请在浏览器设置中关闭本站通知';

/**
 * 撤销本机推送订阅（platform.push.unsubscribe，限时 PUSH_UNSUBSCRIBE_TIMEOUT_MS）：true = 已退订或本就没有订阅（含不支持
 * 推送的环境）；false = 浏览器拒绝 / 返回未退订、SW 不可用、桥不可用或到点仍未完成（失败可感知，不静默吞掉）。
 */
async function unsubscribeLocalPush(env?: PushEnvironment | null): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = globalThis.setTimeout(() => resolve(false), PUSH_UNSUBSCRIBE_TIMEOUT_MS);
  });
  const attempt = pushPort(env)
    .then((push) => push.unsubscribe())
    .then(
      () => true,
      () => false,
    );
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    globalThis.clearTimeout(timer);
  }
}

/**
 * 本机退出并吊销：用户确认后立即同步递增会话代次、封禁常规操作与签署、清空会话界面；随后并行地限时退订浏览器推送
 * （PUSH_UNSUBSCRIBE_TIMEOUT_MS）、限时通知电脑（device.self_revoke）并擦除本机密钥（等 IndexedDB 事务提交），
 * 两者都结算（完成或超时）之后才返回。本机擦除或推送退订未能确认完成时返回 false 并显式提示，绝不静默假成功。
 */
export async function selfRevokeLive(env?: PushEnvironment | null): Promise<boolean> {
  const runtime = liveRuntime();
  sealLive();
  clearRevokedSessionUi();
  const unsubscribed = unsubscribeLocalPush(env);
  let wiped = true;
  if (runtime) {
    try {
      await runtime.selfRevoke();
    } catch {
      wiped = false;
    }
  }
  const pushCleared = await unsubscribed;
  if (!wiped) showToast(WIPE_FAILED_MESSAGE);
  else if (!pushCleared) showToast(PUSH_UNSUBSCRIBE_FAILED_MESSAGE);
  return wiped && pushCleared;
}

/** 单测隔离：复位本层全部状态（含各屏登记的模块级状态），并经统一清理入口同步递增会话代次。 */
export function resetLiveUi(): void {
  clearRevokedSessionUi();
}
