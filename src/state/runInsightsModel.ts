/**
 * 运行洞察的纯函数模型（桌面运行页 · run-insights）。
 *
 * 只消费生成绑定类型与后端既有命令 / 事件的返回值，不发明字段、不引用开发态 mock：
 *   - run_events 时间线：`run_events_page` 的 `RunEventView`（seq 升序、已投影的安全摘要字段）；
 *   - 失败归因：后端一次步骤失败写两行 `step.failed`——span 失败行（只带 failure_class，先写）与步骤状态行
 *     （只带 seq / attempt）；并发步骤会在全局 seq 上交错。只在原始事件序列中两行紧邻（之间只有同一失败事务的
 *     伴随事件）、span 行带合法类别且无歧义时配对，歧义时宁缺毋滥（类别为空）；
 *   - 切流提示：`seat.switched` 摘要（fromProvider / toProvider / latency_ms，及摘要中若存在的 switchMode /
 *     sessionMode）+ 逐步归因的失败类别；
 *   - 隔离等级徽标：`SpanView.sandbox.strength`（Strong / Standard / Weak），未知或缺失一律「未知」，绝不默认 Strong；
 *   - 节点来源标签：`SpanView.execNode` = 本机，或 `node:status` 中通过安全校验的控制端化名；绝不显示设备 ID、
 *     账号或主机路径原文（不假设 display 已脱敏）；
 *   - 预算 v2：`OrchestrationRunView.budgetV2`；「本次不限」取自已决议 unlimited_this_run 决策上冻结的 exceededDims；
 *     成本未知时无论上限状态如何都如实标注「成本未知」；
 *   - 「等待并续跑」：显示条件（决议 + 目标步骤仍停泊于锚定 span）与结果三态（已续跑 / 仍停泊 / 被拒绝并重开待决卡）。
 *
 * 失败证据只显示 FailureClass 类别与来源标签；不显示证据正文、账号标识或额度作用域原文。
 */

import type { FailureClass } from '../ipc/bindings/FailureClass';
import {
  isTerminalOrchestrationState,
  type DecisionView,
  type NodeStatus,
  type OrchestrationRunView,
  type RunEventView,
  type SpanView,
  type StepView,
  type WorkflowSlot,
} from '../ipc/types';

export type BudgetSummary = NonNullable<OrchestrationRunView['budgetV2']>;
export type BudgetDimension = BudgetSummary['dims'][number];

/* ───────────────────────── 安全读取 ───────────────────────── */

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

/** 非负安全整数；其余（小数、负数、非数字）一律视为缺失。 */
export function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/* ───────────────────────── 失败类别（只显示类别与来源标签） ───────────────────────── */

export const FAILURE_CLASS_LABEL: Readonly<Record<FailureClass, string>> = {
  rate_limited: '限流',
  quota_exhausted: '额度用尽',
  auth_expired: '登录已过期',
  provider_unavailable: '服务暂不可用',
  context_overflow: '上下文超出上限',
  sandbox_denied: '沙箱拒绝',
  timeout: '超时',
  cancelled: '已取消',
  tool_error: '工具出错',
  unknown: '未知类别',
};

/** 失败类别的来源标签：类别只来自运行事件中的步骤失败记录（类型化证据，不含正文）。 */
export const FAILURE_SOURCE_LABEL = '来源：步骤失败记录';

export function failureClassOf(value: unknown): FailureClass | null {
  return typeof value === 'string' && Object.hasOwn(FAILURE_CLASS_LABEL, value) ? (value as FailureClass) : null;
}

/* ───────────────────────── 模型族名 / 槽位 ───────────────────────── */

/** 后端投影只下发公开模型族名（未知一律为 other）；这里再做一次白名单收口。 */
const PROVIDER_LABEL: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
  xai: 'xAI',
  openrouter: 'OpenRouter',
  custom: '自定义服务',
  other: '其他服务',
};

export function providerLabel(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return PROVIDER_LABEL[value] ?? PROVIDER_LABEL.other;
}

export const SLOT_LABEL: Readonly<Record<WorkflowSlot, string>> = {
  controller: '中控',
  planner: '规划',
  reviewer: '评审',
  synthesizer: '综合',
  executor: '执行',
  verifier: '验证',
};

/* ───────────────────────── 隔离等级徽标 / 节点来源标签 ───────────────────────── */

export type IsolationLevel = 'Strong' | 'Standard' | 'Weak' | 'unknown';

export const ISOLATION_LABEL: Readonly<Record<IsolationLevel, string>> = {
  Strong: 'Strong',
  Standard: 'Standard',
  Weak: 'Weak',
  unknown: '未知',
};

export const ISOLATION_HINT: Readonly<Record<IsolationLevel, string>> = {
  Strong: '隔离等级 Strong：文件系统与网络均受操作系统级沙箱约束',
  Standard: '隔离等级 Standard：文件系统受沙箱约束，网络仅经代理',
  Weak: '隔离等级 Weak：本次以弱隔离运行（已审计）',
  unknown: '隔离等级未上报：不推定为任何等级',
};

export const WEAK_ISOLATION_NOTE = '本次以弱隔离运行（已审计）';

/** span 的隔离等级：只认后端上报的三个取值；缺失、未知字符串一律为 unknown（绝不默认 Strong）。 */
export function isolationLevelOf(span: Pick<SpanView, 'sandbox'> | null | undefined): IsolationLevel {
  const strength: unknown = span?.sandbox?.strength;
  return strength === 'Strong' || strength === 'Standard' || strength === 'Weak' ? strength : 'unknown';
}

export const LOCAL_NODE = 'local';

/** 化名长度上限（超长多半是拼接的标识或路径）。 */
const NODE_ALIAS_MAX = 64;

/**
 * 不能作为化名展示的形态（不假设 `NodeStatus.display` 已脱敏）：账号 / 邮箱、Windows 与 POSIX 路径（分隔符、任意
 * 位置的盘符 `X:`（含 `foo C:bar` 这类盘符相对路径）、家目录）、UUID、长十六进制串（设备 ID / 指纹）、MAC 与 IPv4
 * 地址（含紧贴字母数字的写法，如 `host192.168.1.1box`）、`scheme:地址` 形态。
 */
const UNSAFE_NODE_ALIAS: readonly RegExp[] = [
  /@/,
  /[\\/]/,
  /[a-z]:/i,
  /^~/,
  /[\da-f]{8}-?[\da-f]{4}-?[\da-f]{4}-?[\da-f]{4}-?[\da-f]{12}/i,
  /[\da-f]{12,}/i,
  /(?:[\da-f]{2}[:-]){5}[\da-f]{2}/i,
  /\d{1,3}(?:\.\d{1,3}){3}/,
  /^[\w.-]+:[\w./-]+$/,
];

/**
 * 原始 display（trim 之前）中不允许出现的字符：控制字符（含首尾的 \n / \r / \t）、行 / 段分隔符与双向文本控制符。
 * 必须在 trim 之前检查，否则首尾的换行、制表符会被 trim 悄悄洗掉。
 */
const UNSAFE_ALIAS_CHAR = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

/**
 * 可展示的控制端化名；不安全（含控制字符、节点 ID 原文、账号、主机路径或设备标识特征）时为 null。
 * 节点 ID 比较不区分大小写，化名中只要包含节点 ID 原文即拒绝。
 */
export function safeNodeAlias(display: unknown, nodeId: string): string | null {
  if (typeof display !== 'string' || UNSAFE_ALIAS_CHAR.test(display)) return null;
  const alias = display.trim();
  if (alias === '' || alias.length > NODE_ALIAS_MAX) return null;
  const id = nodeId.trim().toLowerCase();
  if (id !== '' && alias.toLowerCase().includes(id)) return null;
  return UNSAFE_NODE_ALIAS.some((pattern) => pattern.test(alias)) ? null : alias;
}

/**
 * 节点来源标签：「本机」或「远端节点 <控制端化名>」。化名取自 `node:status` 的 display，且须通过 safeNodeAlias；
 * 没有可用化名时显示「远端节点（未命名）」——绝不回退为设备 ID、账号或路径原文。
 */
export function nodeSourceLabel(execNode: string | null | undefined, nodes: readonly NodeStatus[] | null | undefined): string {
  const id = execNode?.trim() ?? '';
  if (id === '') return '节点未上报';
  if (id === LOCAL_NODE) return '本机';
  const alias = safeNodeAlias(nodes?.find((node) => node.id === id)?.display, id);
  return alias !== null ? `远端节点 ${alias}` : '远端节点（未命名）';
}

/* ───────────────────────── run_events 时间线 ───────────────────────── */

/** `RunEventView` 形状校验：不符合的行丢弃（不崩溃）；未知 kind 照常保留，由界面显示通用行。 */
export function isRunEventView(value: unknown): value is RunEventView {
  const item = fields(value);
  return (
    item !== null &&
    count(item.seq) !== null &&
    typeof item.kind === 'string' &&
    typeof item.schemaVersion === 'number' &&
    typeof item.createdAt === 'number' &&
    fields(item.summary) !== null
  );
}

/** 按 seq 去重合并并升序排列（已提交事件不可变：同 seq 保留先到的一条）。 */
export function mergeRunEvents(existing: readonly RunEventView[], incoming: readonly unknown[]): RunEventView[] {
  const bySeq = new Map<number, RunEventView>();
  for (const item of existing) bySeq.set(item.seq, item);
  for (const item of incoming) {
    if (isRunEventView(item) && !bySeq.has(item.seq)) bySeq.set(item.seq, item);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 步骤级事件（`step.*`）摘要中的步骤序号；其余事件为 null。 */
export function stepSeqOf(event: RunEventView): number | null {
  if (!event.kind.startsWith('step.')) return null;
  const seq = count(event.summary.seq);
  return seq !== null && seq > 0 ? seq : null;
}

function bySeqAsc(events: readonly RunEventView[]): RunEventView[] {
  return [...events].sort((a, b) => a.seq - b.seq);
}

/** 一次步骤失败（以步骤状态行为准）及其归因到的失败类别。 */
export interface StepFailure {
  /** 步骤状态行（带 seq 的 step.failed）的事件 seq。 */
  eventSeq: number;
  stepSeq: number;
  /** 无法唯一配对到 span 失败行时为 null（宁缺毋滥，不借用其他步骤的类别）。 */
  failureClass: FailureClass | null;
}

export interface FailureAttribution {
  /** step.failed 事件 seq → 所属步骤序号（含已配对的 span 失败行）。 */
  stepOfEvent: ReadonlyMap<number, number>;
  /** 按事件 seq 升序的步骤失败记录。 */
  failures: readonly StepFailure[];
}

/**
 * 与 span 失败行同一事务写入的伴随事件（后端 spans.rs：失败行之后紧接冷却记录与检查点）：不打断配对。
 * 非步骤级事件（run.* / decision.* / seat.switched / snapshot 等）同样不打断。
 */
const FAILURE_COMPANIONS: ReadonlySet<string> = new Set(['quota.cooled', 'step.checkpointed']);

/**
 * 把 `step.failed` 的两行记录逐步归因——按**原始**事件序列判断相邻（不先过滤出 step.failed 再看相邻）：
 *   - 同一行同时带 seq 与合法 failure_class 时直接采用；
 *   - span 失败行（无 seq）只有带合法 failure_class 才算类别证据；没有合法类别的 span 行不提供类别，但同样说明
 *     另有一个 span 失败（参与歧义判断）；
 *   - 步骤状态行（只有 seq、不带 failure_class）只与**紧邻的**那一条 span 失败行配对：两者之间只允许出现同一失败
 *     事务的伴随事件与非步骤级事件；任何其他步骤级事件（带 seq 的步骤事件、另一个 span 的完成 / 排队 / 会话绑定
 *     等行）都会打断配对；
 *   - 打断点之后累积了两条以上 span 失败行（并发步骤交错，无法判断归属）时一律不配对，类别留空；
 *   - 未配对的 span 失败行留在运行级，不会抹掉或抢走其他步骤的类别。
 */
export function attributeFailures(events: readonly RunEventView[]): FailureAttribution {
  const stepOfEvent = new Map<number, number>();
  const failures: StepFailure[] = [];
  /** 上一个打断点之后尚未配对的 span 失败行。 */
  let spanRows: RunEventView[] = [];
  for (const event of bySeqAsc(events)) {
    if (!event.kind.startsWith('step.') || FAILURE_COMPANIONS.has(event.kind)) continue;
    if (event.kind !== 'step.failed') {
      // 中间夹着其他步骤级事件：之前的 span 失败行不再与之后的步骤状态行紧邻
      spanRows = [];
      continue;
    }
    const stepSeq = stepSeqOf(event);
    if (stepSeq === null) {
      spanRows.push(event);
      continue;
    }
    stepOfEvent.set(event.seq, stepSeq);
    const own: unknown = event.summary.failure_class;
    let failureClass = failureClassOf(own);
    const candidate = spanRows.length === 1 ? spanRows[0] : null;
    const borrowed = candidate === null ? null : failureClassOf(candidate.summary.failure_class);
    // 步骤行自带（哪怕无法识别的）类别时不借用相邻行；相邻 span 行没有合法类别时同样不借用
    if (own == null && candidate !== null && borrowed !== null) {
      stepOfEvent.set(candidate.seq, stepSeq);
      failureClass = borrowed;
    }
    spanRows = [];
    failures.push({ eventSeq: event.seq, stepSeq, failureClass });
  }
  return { stepOfEvent, failures };
}

export const RUN_LEVEL_GROUP = 'run';

export interface TimelineGroup {
  key: string;
  /** null = 运行级事件（run.* / decision.* / budget.* 等不属于单个步骤的事件）。 */
  stepSeq: number | null;
  events: RunEventView[];
}

/**
 * 按 step 分组（组内 seq 升序；组按首个事件的 seq 排列）。已配对的 span 失败行归入其步骤；`seat.switched`
 * 归入切流归因到的失败步骤，便于在同一组内看到「失败 → 切流」的因果；无法归因时归入运行级。
 */
export function groupRunEvents(events: readonly RunEventView[]): TimelineGroup[] {
  const sorted = bySeqAsc(events);
  const { stepOfEvent } = attributeFailures(sorted);
  const switchStep = new Map(seatSwitchesOf(sorted).map((sw) => [sw.seq, sw.failedStepSeq]));
  const groups = new Map<string, TimelineGroup>();
  for (const event of sorted) {
    let stepSeq = stepSeqOf(event);
    if (event.kind === 'step.failed') stepSeq = stepOfEvent.get(event.seq) ?? stepSeq;
    if (event.kind === 'seat.switched') stepSeq = switchStep.get(event.seq) ?? null;
    const key = stepSeq === null ? RUN_LEVEL_GROUP : `step:${stepSeq}`;
    const group = groups.get(key);
    if (group) group.events.push(event);
    else groups.set(key, { key, stepSeq, events: [event] });
  }
  return [...groups.values()];
}

/* ───────────────────────── 切流提示（seat.switched） ───────────────────────── */

export type SeatSwitchMode = 'same_node' | 'cross_node';

/** 摘要中若存在的会话方式（类型化取值；其余一律视为未上报）。 */
export type SeatSwitchSession = 'resumed' | 'new' | 'handoff';

export const SESSION_MODE_LABEL: Readonly<Record<SeatSwitchSession, string>> = {
  resumed: '续用原会话',
  new: '新会话',
  handoff: '新会话 + 接续包',
};

export const CROSS_NODE_SESSION_LABEL = SESSION_MODE_LABEL.handoff;
export const SESSION_UNRECORDED_LABEL = '会话方式未记录';

function switchModeOf(value: unknown): SeatSwitchMode | null {
  return value === 'same_node' || value === 'cross_node' ? value : null;
}

function sessionModeOf(value: unknown): SeatSwitchSession | null {
  return typeof value === 'string' && Object.hasOwn(SESSION_MODE_LABEL, value) ? (value as SeatSwitchSession) : null;
}

export interface SeatSwitch {
  seq: number;
  createdAt: number;
  fromProvider: string | null;
  toProvider: string | null;
  latencyMs: number | null;
  /** 摘要中若存在的切流方式；未上报为 null（由两侧执行节点判定）。 */
  switchMode: SeatSwitchMode | null;
  /** 摘要中若存在的会话方式；未上报为 null（同节点时如实显示「未记录」）。 */
  sessionMode: SeatSwitchSession | null;
  /** 切流归因到的步骤失败类别（F-08：只取类型化类别；无法唯一归因时为 null）。 */
  failureClass: FailureClass | null;
  failedStepSeq: number | null;
}

/** 后端只在限流 / 额度用尽之后切换席位（capacity blocker 只认这两类）。 */
const SWITCH_TRIGGERS: ReadonlySet<FailureClass> = new Set<FailureClass>(['rate_limited', 'quota_exhausted']);

/**
 * 切流列表：每次切流归因到它之前、尚未被其他切流占用的最近一次步骤失败——从近到远跳过类别明确但不会触发切流的
 * 失败（如工具出错），遇到触发类别或类别未知的失败即停；每次失败至多归因一次。
 */
export function seatSwitchesOf(events: readonly RunEventView[]): SeatSwitch[] {
  const sorted = bySeqAsc(events);
  const { failures } = attributeFailures(sorted);
  const used = new Set<number>();
  const out: SeatSwitch[] = [];
  for (const event of sorted) {
    if (event.kind !== 'seat.switched') continue;
    const candidates = failures.filter((failure) => failure.eventSeq < event.seq && !used.has(failure.eventSeq));
    let pick: StepFailure | null = null;
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const candidate = candidates[index];
      if (candidate.failureClass === null || SWITCH_TRIGGERS.has(candidate.failureClass)) {
        pick = candidate;
        break;
      }
    }
    pick ??= candidates.at(-1) ?? null;
    if (pick) used.add(pick.eventSeq);
    out.push({
      seq: event.seq,
      createdAt: event.createdAt,
      fromProvider: typeof event.summary.fromProvider === 'string' ? event.summary.fromProvider : null,
      toProvider: typeof event.summary.toProvider === 'string' ? event.summary.toProvider : null,
      latencyMs: count(event.summary.latency_ms),
      switchMode: switchModeOf(event.summary.switchMode),
      sessionMode: sessionModeOf(event.summary.sessionMode),
      failureClass: pick?.failureClass ?? null,
      failedStepSeq: pick?.stepSeq ?? null,
    });
  }
  return out;
}

export interface SeatSwitchContext {
  run: OrchestrationRunView | null | undefined;
  spanOf: (spanId: string) => SpanView | null | undefined;
  nodes: readonly NodeStatus[] | null | undefined;
}

export interface SeatSwitchView {
  from: string;
  to: string;
  mode: SeatSwitchMode | null;
  modeLabel: string | null;
  /** 新席位所在节点的来源标签（本机 / 远端节点化名）。 */
  nodeLabel: string | null;
  sessionLabel: string;
  failureLabel: string | null;
  latencyLabel: string | null;
}

function sameNode(a: StepView, b: StepView): boolean {
  if (a.workflowNodeId !== undefined || b.workflowNodeId !== undefined) return a.workflowNodeId === b.workflowNodeId;
  return a.kind === b.kind && a.taskCardId === b.taskCardId;
}

function seatSide(step: StepView | undefined, span: SpanView | null | undefined, provider: string | null): string {
  const family = providerLabel(provider);
  const alias = span?.modelAlias?.trim() ?? '';
  if (alias === '') return family ?? '未记录的席位';
  const slot = step?.slot ? SLOT_LABEL[step.slot] : null;
  const seat = slot ? `${slot} × ${alias}` : alias;
  return family ? `${seat}（${family}）` : seat;
}

export function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} 秒`;
}

/**
 * 切流提示的展示模型：原 / 新 `Slot × Seat` 别名取自切流前后两个步骤的 span；方式优先取摘要中的 switchMode，
 * 未上报时按两侧执行节点判定（同节点不同作用域 / 跨节点）；跨节点一律「新会话 + 接续包」，同节点只采用摘要中
 * 上报的会话方式，未上报时如实写「会话方式未记录」（绝不推测）。
 */
export function describeSeatSwitch(sw: SeatSwitch, ctx: SeatSwitchContext): SeatSwitchView {
  const steps = ctx.run?.steps ?? [];
  const failed = sw.failedStepSeq === null ? undefined : steps.find((step) => step.seq === sw.failedStepSeq);
  const next = failed
    ? steps.filter((step) => step.seq > failed.seq && sameNode(step, failed)).sort((a, b) => a.seq - b.seq)[0]
    : undefined;
  const oldSpan = failed?.spanId ? ctx.spanOf(failed.spanId) : null;
  const newSpan = next?.spanId ? ctx.spanOf(next.spanId) : null;
  let mode: SeatSwitchMode | null = sw.switchMode;
  if (mode === null && oldSpan?.execNode && newSpan?.execNode) mode = oldSpan.execNode === newSpan.execNode ? 'same_node' : 'cross_node';
  const local = newSpan?.execNode === LOCAL_NODE;
  return {
    from: seatSide(failed, oldSpan, sw.fromProvider),
    to: seatSide(next, newSpan, sw.toProvider),
    mode,
    modeLabel: mode === 'cross_node' ? '跨节点' : mode === 'same_node' ? (local ? '本机不同作用域' : '同节点不同作用域') : null,
    nodeLabel: newSpan ? nodeSourceLabel(newSpan.execNode, ctx.nodes) : null,
    sessionLabel:
      mode === 'cross_node' ? CROSS_NODE_SESSION_LABEL : sw.sessionMode ? SESSION_MODE_LABEL[sw.sessionMode] : SESSION_UNRECORDED_LABEL,
    failureLabel: sw.failureClass ? FAILURE_CLASS_LABEL[sw.failureClass] : null,
    latencyLabel: sw.latencyMs === null ? null : formatSeconds(sw.latencyMs),
  };
}

/** Toast 正文：一行说明，不含账号、设备 ID 或证据正文。 */
export function seatSwitchMessage(view: SeatSwitchView): string {
  return [
    `${view.from} → ${view.to}`,
    view.modeLabel,
    view.nodeLabel,
    view.sessionLabel,
    view.failureLabel ? `原因：${view.failureLabel}（${FAILURE_SOURCE_LABEL}）` : null,
    view.latencyLabel ? `用时 ${view.latencyLabel}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');
}

/* ───────────────────────── 预算 v2 ───────────────────────── */

export const BUDGET_DIMENSIONS: readonly BudgetDimension[] = ['tokens', 'cost'];

export const BUDGET_DIM_LABEL: Readonly<Record<BudgetDimension, string>> = {
  tokens: '令牌',
  cost: '成本',
};

export const DEFAULT_WARN_RATIO = 0.8;

export const COST_UNKNOWN_LABEL = '成本未知';

export type BudgetDimStatus = 'metered' | 'unlimited' | 'unset' | 'cost_unknown';

export interface BudgetDimView {
  dim: BudgetDimension;
  label: string;
  status: BudgetDimStatus;
  /** 成本维且后端标注成本未知：已耗只是已知部分的下限，任何上限状态下都须如实标注「成本未知」。 */
  costUnknown: boolean;
  usedText: string;
  limitText: string | null;
  /** 0..100；无法计算（未设上限 / 本次不限 / 成本未知）时为 null。 */
  percent: number | null;
  warnPercent: number;
  exceeded: boolean;
  warned: boolean;
}

export interface BudgetView {
  dims: BudgetDimView[];
  pricingVersion: string | null;
}

export function formatTokens(value: number): string {
  return value.toLocaleString('en-US');
}

/** 美元金额（输入为百万分之一美元）：不足 1 美分时保留 4 位小数，其余 2 位。 */
export function formatUsdMicros(micros: number): string {
  const dollars = micros / 1_000_000;
  return `$${dollars.toFixed(dollars !== 0 && dollars < 0.01 ? 4 : 2)}`;
}

function isDimension(value: unknown): value is BudgetDimension {
  return value === 'tokens' || value === 'cost';
}

/** 决策 context 中冻结的 exceededDims；缺失或形状不符为 null（不推测）。 */
export function readExceededDims(context: string): BudgetDimension[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(context);
  } catch {
    return null;
  }
  const dims = fields(parsed)?.exceededDims;
  if (!Array.isArray(dims) || !dims.every(isDimension)) return null;
  return BUDGET_DIMENSIONS.filter((dim) => dims.includes(dim));
}

/** 已解除的维：已决议为 unlimited_this_run 的超预算决策上冻结的 exceededDims 之并（与后端只用冻结维度的口径一致）。 */
export function unlimitedDimsOf(decisions: readonly DecisionView[]): ReadonlySet<BudgetDimension> {
  const out = new Set<BudgetDimension>();
  for (const decision of decisions) {
    if (decision.kind !== 'budget_exceeded' || decision.state !== 'resolved' || decision.choice !== 'unlimited_this_run') continue;
    for (const dim of readExceededDims(decision.context) ?? []) out.add(dim);
  }
  return out;
}

function warnRatioOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1 ? value : DEFAULT_WARN_RATIO;
}

/**
 * 每维的仪表模型。上限状态优先级：本次不限 > 未设上限（上限为 0 即关闭该维）> 成本未知 > 正常计量。
 * 成本未知与上限状态相互独立：本次不限 / 未设上限时 costUnknown 照样为 true，界面同时标注「成本未知」。
 * token 维解除不影响成本维（各维独立判定）。
 */
export function budgetView(summary: BudgetSummary, unlimited: ReadonlySet<BudgetDimension>): BudgetView {
  const warnPercent = Math.round(warnRatioOf(summary.limits?.warnRatio) * 1000) / 10;
  const exceeded = new Set((summary.exceededDims ?? []).filter(isDimension));
  const dims = BUDGET_DIMENSIONS.map((dim): BudgetDimView => {
    const isCost = dim === 'cost';
    const costUnknown = isCost && summary.used?.costUnknown === true;
    const used = isCost ? (count(summary.used?.costNanos) ?? 0) / 1000 : (count(summary.used?.tokens) ?? 0);
    const cap = (isCost ? count(summary.limits?.maxCostMicros) : count(summary.limits?.maxTokens)) ?? 0;
    const format = isCost ? formatUsdMicros : formatTokens;
    const base = { dim, label: BUDGET_DIM_LABEL[dim], costUnknown, usedText: format(used), warnPercent, exceeded: false, warned: false };
    if (unlimited.has(dim)) return { ...base, status: 'unlimited', limitText: null, percent: null };
    if (cap === 0) return { ...base, status: 'unset', limitText: null, percent: null };
    if (costUnknown) {
      return { ...base, status: 'cost_unknown', limitText: format(cap), percent: null, exceeded: exceeded.has(dim) };
    }
    const percent = Math.min(100, Math.round((used / cap) * 1000) / 10);
    return {
      ...base,
      status: 'metered',
      limitText: format(cap),
      percent,
      exceeded: exceeded.has(dim) || used >= cap,
      warned: percent >= warnPercent,
    };
  });
  const version = typeof summary.pricingVersion === 'string' && summary.pricingVersion.trim() !== '' ? summary.pricingVersion : null;
  return { dims, pricingVersion: version };
}

/** 状态文案：成本未知时始终带「成本未知」（含「未设上限」「本次不限」）。 */
export function budgetStatusText(dim: BudgetDimView): string {
  const text = capStatusText(dim);
  return dim.costUnknown && text !== COST_UNKNOWN_LABEL ? `${COST_UNKNOWN_LABEL} · ${text}` : text;
}

function capStatusText(dim: BudgetDimView): string {
  switch (dim.status) {
    case 'unlimited':
      return '本次不限';
    case 'unset':
      return '未设上限';
    case 'cost_unknown':
      return COST_UNKNOWN_LABEL;
    case 'metered':
      if (dim.exceeded) return `${dim.percent ?? 0}% · 已超限`;
      if (dim.warned) return `${dim.percent ?? 0}% · 已过预警线`;
      return `${dim.percent ?? 0}%`;
  }
}

/** 用量文案：成本未知时只说「已知部分至少 …」，绝不把已知小计当作全部花费。 */
export function budgetAmountText(dim: BudgetDimView): string {
  if (dim.costUnknown) return `已知部分至少 ${dim.usedText}${dim.limitText ? `，上限 ${dim.limitText}` : ''}`;
  return dim.limitText ? `${dim.usedText} / ${dim.limitText}` : `已耗 ${dim.usedText}`;
}

/* ───────────────────────── 等待并续跑 ───────────────────────── */

const PARKING_KINDS: ReadonlySet<DecisionView['kind']> = new Set(['capacity_exhausted', 'sandbox_unavailable']);

export function isParkingDecision(decision: Pick<DecisionView, 'kind'>): boolean {
  return PARKING_KINDS.has(decision.kind);
}

type ParkingTarget = Pick<DecisionView, 'kind' | 'anchorSpanId' | 'stepId' | 'context'>;

/**
 * 决策 context 中记录的目标步骤（沙箱卡 `stepId`、容量卡 `step_id`）：context 缺失、不是字符串、无法解析为 JSON
 * 对象，或两种拼写都未记录（缺省 / null）时为 undefined；任一出现的拼写不是非空字符串、或两种拼写互相矛盾时为 null。
 */
function contextStepId(context: unknown): string | null | undefined {
  if (typeof context !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(context);
  } catch {
    return undefined;
  }
  const data = fields(parsed);
  if (!data) return undefined;
  const recorded = [data.stepId, data.step_id].filter((value) => value != null);
  if (recorded.length === 0) return undefined;
  const [first] = recorded;
  if (typeof first !== 'string' || first.trim() === '') return null;
  return recorded.every((value) => value === first) ? first : null;
}

/**
 * 同一步骤谱系：同一工作流节点（无节点 ID 时为同类步骤）且同一任务卡。后端重试会为同一谱系新建步骤行
 * （新 id / 新 span、更大的 seq 与 attempt），旧的失败行原样保留。
 */
function sameLineage(a: StepView, b: StepView): boolean {
  return sameNode(a, b) && a.taskCardId === b.taskCardId;
}

/**
 * 取代停泊步骤的更新尝试：同一谱系中 seq 或 attempt 更大、且已不再是排队 / 被扣留的 pending（已派发运行、已完成
 * 或已有自己的结果）。仍在排队的新尝试正是被停泊扣住的那一次，不算取代。
 */
function supersedingAttempt(steps: readonly StepView[], step: StepView): StepView | null {
  return (
    steps.find(
      (other) =>
        other.id !== step.id &&
        sameLineage(other, step) &&
        (other.seq > step.seq || other.attempt > step.attempt) &&
        other.state !== 'pending',
    ) ?? null
  );
}

/**
 * 决策锚定的停泊步骤（与后端 wait_policy 的口径一致）：决策锚定的 span 仍是该步骤当前的 span，且步骤仍处于
 * pending / failed。沙箱卡必须带合法非空的 stepId 且与该步骤相符（后端按 d.step_id = s.id 认领），并且 context
 * 必须是可解析的 JSON 对象、记录了与该步骤一致的非空 `stepId` / `step_id`——context 缺失、为 null、无法解析或未记录
 * 目标步骤时一律不认领，绝不只凭顶层 stepId 放行；容量卡的 stepId 可缺省，出现时同样须非空且相符，context 中记录的
 * 目标步骤（若有）也须相符。重新派发后步骤换了新 span 或进入 running，或同一谱系已有更新的尝试开始运行（旧失败行被
 * 取代），即不再停泊。
 */
export function parkedStepOf(run: Pick<OrchestrationRunView, 'steps'>, decision: ParkingTarget): StepView | null {
  const anchor = decision.anchorSpanId;
  if (!anchor) return null;
  const stepId: unknown = decision.stepId;
  if (stepId !== null && (typeof stepId !== 'string' || stepId.trim() === '')) return null;
  const sandbox = decision.kind === 'sandbox_unavailable';
  if (sandbox && stepId === null) return null;
  const step = run.steps.find((item) => item.spanId === anchor && (stepId === null || item.id === stepId));
  if (!step || (step.state !== 'pending' && step.state !== 'failed')) return null;
  const recorded = contextStepId(decision.context);
  // 沙箱卡：context 中的目标步骤为必填（undefined 同样不认领）；容量卡：记录了才比对
  if ((sandbox || recorded !== undefined) && recorded !== step.id) return null;
  return supersedingAttempt(run.steps, step) === null ? step : null;
}

function decidedAt(decision: DecisionView): number {
  return decision.resolvedAt ?? decision.createdAt;
}

/**
 * 「等待并续跑」的目标决策：运行未结束、没有待决卡；同一锚定 span 上以最近一次决议为准（与后端一致），其决议为
 * wait_and_resume，且目标步骤此刻仍停泊在锚定 span 上（已重新派发、正在执行，或已被同一谱系更新的尝试取代的不再
 * 显示）。多个停泊目标时取最近决议的一张。
 */
export function waitResumeDecision(run: OrchestrationRunView): DecisionView | null {
  if (isTerminalOrchestrationState(run.state) || run.decisions.some((decision) => decision.state === 'pending')) return null;
  const latestByAnchor = new Map<string, DecisionView>();
  for (const decision of run.decisions) {
    if (!isParkingDecision(decision) || decision.state !== 'resolved' || !decision.anchorSpanId) continue;
    const previous = latestByAnchor.get(decision.anchorSpanId);
    if (!previous || decidedAt(decision) >= decidedAt(previous)) latestByAnchor.set(decision.anchorSpanId, decision);
  }
  let target: DecisionView | null = null;
  for (const decision of latestByAnchor.values()) {
    if (decision.choice !== 'wait_and_resume' || parkedStepOf(run, decision) === null) continue;
    if (target === null || decidedAt(decision) >= decidedAt(target)) target = decision;
  }
  return target;
}

/** 等待并续跑的结果三态。 */
export type ResumeOutcome = 'resumed' | 'parked' | 'reopened';

export const RESUME_OUTCOME_LABEL: Readonly<Record<ResumeOutcome, string>> = {
  resumed: '已续跑：探测通过，步骤已重新派发',
  parked: '探测未通过，运行仍停泊；可稍后再次显式触发',
  reopened: '已拒绝自动续跑：续跑策略无法识别，待决卡已重新打开',
};

export type ResumeTarget = Pick<DecisionView, 'id' | 'kind' | 'anchorSpanId' | 'stepId'>;

/**
 * 返回快照中为本次续跑目标重开的待决卡：同一类别，且是同一张卡（决策 ID 相同）；或锚定同一 span 的新卡（新卡带
 * stepId 时须与目标一致）。锚点缺失或与目标不同的待决卡即使 stepId 相同也不算——无关的同类卡不能冒充「被拒绝」。
 * 位置冲突先于身份判定：双方都带锚点而锚点不同（或双方都带 stepId 而 stepId 不同）时，即使决策 ID 相同也不算重开。
 */
export function reopenedDecisionOf(after: OrchestrationRunView, target: ResumeTarget): DecisionView | null {
  return (
    after.decisions.find((decision) => {
      if (decision.state !== 'pending' || decision.kind !== target.kind) return false;
      // 只有 null / undefined 才算「缺失」而跳过比较；空串 '' 是存在的值，与非空锚点 / stepId 不同即为冲突
      if (decision.anchorSpanId != null && target.anchorSpanId != null && decision.anchorSpanId !== target.anchorSpanId) {
        return false;
      }
      if (decision.stepId != null && target.stepId != null && decision.stepId !== target.stepId) return false;
      if (decision.id === target.id) return true;
      if (!target.anchorSpanId || decision.anchorSpanId !== target.anchorSpanId) return false;
      return decision.stepId === null || target.stepId === null || decision.stepId === target.stepId;
    }) ?? null
  );
}

/**
 * 按返回的运行快照判定结果：为本次目标重开了同类待决卡 = 被拒绝并重开（锚点不同或其他位置无关的待决卡不算）；
 * 否则版本前进 = 已续跑（准入后重新派发）；否则 = 探测失败、仍停泊（后端返回的是触发前读取的快照）。
 */
export function classifyResume(beforeRev: number, after: OrchestrationRunView, target: ResumeTarget): ResumeOutcome {
  if (reopenedDecisionOf(after, target)) return 'reopened';
  return after.rev > beforeRev ? 'resumed' : 'parked';
}
