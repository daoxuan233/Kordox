// M3 收件箱主题（纯函数）：arr-kernel companion_outbox.kind 的十类事件 → 界面主题（标签 + 形状 + 色调）、缺省标题 /
// 去向 / 档位、状态说明与「手机上可以做什么」。
// - 主题只认 event.kind 白名单（十类）；其余类型一律按「未识别事项」只读兜底：不给处理入口，也不渲染任何提交动作；
// - 摘要（InboxEvent.summary）先做外形校验：非对象 / 数组、序列化超过 MAX_SUMMARY_BYTES（与网关 bounded() 同口径）、
//   type 或 runId 与事件本身不一致 → 按「摘要异常」只读兜底；
// - 决策类型（summary.decisionKind / summary.kind）须属已知集合，未知类型一律只读；弱隔离运行（run_weak_isolation）
//   属电脑端专属确认：整项指向弱隔离时只读，单个选项指向弱隔离时该选项只展示、不可选；
// - 状态说明只经白名单枚举映射为自然中文（模型厂商、运行状态、验证状态与级别、预算用量、设备授权），
//   绝不直出原始字符串、账号、设备主机名或项目文本。
// - M3-P01 R2（失败即关闭）：
//   · 选项标识只认电脑冻结的 DecisionChoiceKind 白名单（CHOICE_LABEL），未知标识一律丢弃（不展示、不可选）；
//   · 允许拍板的主题须带齐决策字段：非空 decisionId、整数 rev、数组 options 且过滤后至少一项可选——缺一即只读
//     （decision.pending 恒须带齐；run.state / budget.exceeded 只在附带决策字段时才校验，不附带即只是状态说明）；
//     merge.applied 须带合入记录，否则同样只读；
//   · merge.ready（M3-P01 R3）：带合法任务卡 / 工作树标识 → 「处理」（合入 / 丢弃）；两者都未携带（网关现口径
//     {type, runId}）→ 去掉合入动作、只读「查看」（差异屏说明缺少任务卡，零提交控件）；携带却不是合法标识 → 只读兜底；
//   · 预算按维度投影：成本未知或成本维度缺少有效金额时只说「成本未知」，绝不拿 Token 百分比充当成本；只有 Token
//     字段（现网关口径）时明确标注「Token 用量」；
//   · device.updated 由电脑按项目广播、并不指向具体设备：只给中性的策略变化说明，本机权限以 hello.device 为准。

import type { InboxEvent } from '../ccp/bindings/InboxEvent';
import { DESKTOP_ONLY_MESSAGE } from '../ccp/errors';
import type { InboxSummary, TierLevel } from './view';

/** companion_outbox.kind 的全部取值（arr-kernel outbox.rs 白名单，与数据库 CHECK 约束一致）。 */
export const THEME_KINDS = [
  'run.state',
  'decision.pending',
  'decision.resolved',
  'merge.ready',
  'merge.applied',
  'merge.rolled_back',
  'verify.result',
  'budget.warn',
  'budget.exceeded',
  'device.updated',
] as const;

export type ThemeKind = (typeof THEME_KINDS)[number];

/** 手机上的处理动作面：decision = decision.resolve；merge = merge.apply / worktree.discard；rollback = merge.rollback；run = run.stop。 */
export type ThemeAction = 'decision' | 'merge' | 'rollback' | 'run';

/** 色调只作辅助：徽标一律同时给出形状符号与文字。 */
export type ThemeTone = 'info' | 'ok' | 'warn' | 'risk' | 'neutral';

export type ThemeOpens = InboxSummary['opens'];

export interface InboxTheme {
  /** 已识别的主题；null = 未识别类型（或尚未收到事件）。 */
  readonly kind: ThemeKind | null;
  /** 徽标文字。 */
  readonly label: string;
  /** 徽标形状符号（与文字成对出现，不只靠颜色区分）。 */
  readonly glyph: string;
  readonly tone: ThemeTone;
  /** 摘要未给出标题时的缺省标题。 */
  readonly title: string;
  /** 状态说明（模型切换、验证结果、预算用量、设备授权……）；没有可说明的内容时为 null。 */
  readonly notice: string | null;
  /** 摘要未给出去向 / 档位时的缺省值。 */
  readonly opens: ThemeOpens;
  readonly tier: TierLevel;
  /** 手机上允许的处理动作（只读兜底时为空集）。 */
  readonly actions: ReadonlySet<ThemeAction>;
  /** 只读兜底的原因（未识别类型 / 摘要异常 / 未知决策类型 / 弱隔离运行 / 处理字段不完整）；null = 按主题正常处理。 */
  readonly readOnlyReason: string | null;
  /** 已识别的决策类型（未携带或未识别时为 null）。 */
  readonly decisionKind: string | null;
}

/** 网关 bounded() 的摘要上限（UTF-8 字节）：超过即视为越界摘要。 */
export const MAX_SUMMARY_BYTES = 2048;

/** 只能在电脑上确认的弱隔离运行（服务端只接受桌面端渠道的该选项）。 */
export const WEAK_ISOLATION = 'run_weak_isolation';
/** 本次运行不限预算：只在电脑冻结的选项列表中出现、且本设备具备 T2 能力时才可提交，且只提交选项本身。 */
export const UNLIMITED_THIS_RUN = 'unlimited_this_run';

export const UNKNOWN_KIND_REASON = `手机暂不支持这类事项，仅供查看。${DESKTOP_ONLY_MESSAGE}`;
export const MALFORMED_REASON = `事项摘要不完整或超出范围，手机不提供处理入口。${DESKTOP_ONLY_MESSAGE}`;
export const UNKNOWN_DECISION_REASON = `这类决策手机暂不支持处理。${DESKTOP_ONLY_MESSAGE}`;
export const WEAK_ISOLATION_REASON = `以弱隔离方式运行须在电脑上确认。${DESKTOP_ONLY_MESSAGE}`;
/** 允许处理的主题缺少处理所需的字段（决策标识 / 整数版本 / 可识别的选项 / 任务卡或工作树 / 合入记录）。 */
export const INCOMPLETE_REASON = `事项缺少可在手机上处理的完整信息，手机不提供处理入口。${DESKTOP_ONLY_MESSAGE}`;
/** device.updated 是按项目广播的策略变化（不指向具体设备）：本机权限以电脑在连接时下发的设备档案为准。 */
export const DEVICE_UPDATED_NOTICE = '设备授权与下发策略已更新，请以本机当前权限状态为准';

/** 已知决策类型（arr-kernel DecisionKind）→ 自然中文。 */
export const DECISION_KIND_LABEL: ReadonlyMap<string, string> = new Map([
  ['d4_plan_dispute', '方案分歧'],
  ['d4_taskcard_dispute', '任务卡分歧'],
  ['r3_fuse', '交付审查熔断'],
  ['step_failure', '步骤失败'],
  ['plan_invalid', '输出契约无效'],
  ['app_restarted', '应用重启'],
  ['verify_failed', '验证失败'],
  ['verify_untrusted', '验证命令未受信'],
  ['harvest_findings', '收割发现项'],
  ['seat_confirm', '席位确认'],
  ['budget_exceeded', '超出预算'],
  ['capacity_exhausted', '执行额度已用尽'],
  ['recovery_diverged', '恢复状态不一致'],
  ['sandbox_unavailable', '沙箱不可用'],
]);

/** 决策选项（arr-kernel DecisionChoiceKind，冻结白名单）→ 自然中文；不在表中的选项标识一律丢弃。 */
export const CHOICE_LABEL: ReadonlyMap<string, string> = new Map([
  ['synthesize_with_dispute', '综合并逐条标注分歧'],
  ['adopt_claude', '采纳 Claude 提案'],
  ['adopt_gemini', '采纳 Gemini 提案'],
  ['force_dispatch', '按当前任务卡强制派发'],
  ['revise_once', '追加一轮修订'],
  ['authorize_extra_round', '授权追加一轮评审'],
  ['accept_current', '采纳当前产出'],
  ['replan', '重新规划'],
  ['retry_step', '重试该步骤'],
  ['resume', '恢复中断的步骤'],
  ['stop', '停止编排'],
  ['authorize_extra_heal', '授权追加一轮修复'],
  ['accept_unverified', '接受未验证的产出'],
  ['skip_verify', '跳过本次验证'],
  ['trust_and_run', '信任验证命令并执行'],
  ['accept_findings', '接受发现项并继续'],
  ['switch_seat', '改用其他席位'],
  ['confirm_seat', '确认使用该席位'],
  ['raise_budget', '提高预算'],
  ['wait_and_resume', '等待额度恢复后续跑'],
  [WEAK_ISOLATION, '本次以弱隔离运行'],
  [UNLIMITED_THIS_RUN, '本次运行不限预算'],
]);

/** 模型厂商（网关 public_provider 白名单）→ 展示名；白名单之外一律「其他模型」。 */
const PROVIDER_LABEL: ReadonlyMap<string, string> = new Map([
  ['openai', 'OpenAI'],
  ['anthropic', 'Anthropic'],
  ['google', 'Google'],
  ['deepseek', 'DeepSeek'],
  ['mistral', 'Mistral'],
  ['xai', 'xAI'],
  ['openrouter', 'OpenRouter'],
  ['custom', '自定义模型'],
  ['other', '其他模型'],
]);

/** 编排运行状态（OrchestrationState）→ 自然中文。 */
const RUN_STATE_LABEL: ReadonlyMap<string, string> = new Map([
  ['planning', '正在规划'],
  ['assign_tasks', '正在分派任务'],
  ['execution', '正在执行'],
  ['awaiting_decision', '等待拍板'],
  ['reporting', '正在汇总结果'],
  ['completed', '已完成'],
  ['failed', '未能完成'],
  ['cancelled', '已取消'],
]);

/** 决策状态（DecisionState）：摘要携带决策字段时 state 取这些值。 */
export const DECISION_STATES: ReadonlySet<string> = new Set(['pending', 'resolved', 'superseded', 'missing']);

const DECISION_STATE_NOTICE: ReadonlyMap<string, string> = new Map([
  ['pending', '有一项决策等你拍板'],
  ['resolved', '该决策已处理'],
  ['superseded', '该决策已被新的决策取代'],
  ['missing', '该决策已不存在'],
]);

export const VERIFY_STATUS_LABEL: ReadonlyMap<string, string> = new Map([
  ['running', '验证进行中'],
  ['passed', '验证通过'],
  ['failed', '验证未通过'],
  ['timed_out', '验证超时'],
  ['skipped', '验证已跳过'],
  ['errored', '验证出错'],
]);

export const VERIFY_LEVEL_LABEL: ReadonlyMap<string, string> = new Map([
  ['fmt', '格式检查'],
  ['lint', '静态检查'],
  ['unit', '单元测试'],
  ['integration', '集成测试'],
  ['custom', '自定义检查'],
]);

const VERIFY_TONE: ReadonlyMap<string, readonly [ThemeTone, string]> = new Map([
  ['running', ['info', '…']],
  ['passed', ['ok', '✓']],
  ['failed', ['risk', '✕']],
  ['timed_out', ['risk', '✕']],
  ['skipped', ['neutral', '–']],
  ['errored', ['risk', '✕']],
]);

interface ThemeSpec {
  readonly label: string;
  readonly glyph: string;
  readonly tone: ThemeTone;
  readonly title: string;
  readonly opens: ThemeOpens;
  readonly tier: TierLevel;
  readonly actions: readonly ThemeAction[];
}

const SPECS: Readonly<Record<ThemeKind, ThemeSpec>> = {
  'run.state': {
    label: '运行状态',
    glyph: '●',
    tone: 'info',
    title: '运行状态有更新',
    opens: 'decision',
    tier: 't1',
    // 网关在运行仍有待拍板决策时把该决策的类型化字段附在 run.state 上（每个运行只保留最新一条事件）。
    actions: ['decision', 'merge', 'rollback', 'run'],
  },
  'decision.pending': {
    label: '待拍板',
    glyph: '◆',
    tone: 'warn',
    title: '有一项决策等你拍板',
    opens: 'decision',
    tier: 't1',
    actions: ['decision', 'merge', 'rollback', 'run'],
  },
  'decision.resolved': {
    label: '已拍板',
    glyph: '✓',
    tone: 'ok',
    title: '决策已处理',
    opens: 'decision',
    tier: 't0',
    actions: ['run'],
  },
  'merge.ready': { label: '待合入', glyph: '⇥', tone: 'warn', title: '产出待合入', opens: 'diff', tier: 't2', actions: ['merge', 'run'] },
  'merge.applied': { label: '已合入', glyph: '✓', tone: 'ok', title: '产出已合入', opens: 'diff', tier: 't2', actions: ['rollback', 'run'] },
  'merge.rolled_back': { label: '已回滚', glyph: '↺', tone: 'neutral', title: '合入已回滚', opens: 'diff', tier: 't0', actions: ['run'] },
  'verify.result': { label: '验证结果', glyph: '▲', tone: 'info', title: '验证结果已更新', opens: 'decision', tier: 't0', actions: ['run'] },
  'budget.warn': { label: '预算预警', glyph: '▲', tone: 'warn', title: '预算即将用尽', opens: 'budget', tier: 't0', actions: ['run'] },
  'budget.exceeded': {
    label: '超出预算',
    glyph: '■',
    tone: 'risk',
    title: '已超出预算，等你决定',
    opens: 'budget',
    tier: 't2',
    actions: ['decision', 'run'],
  },
  'device.updated': { label: '设备授权', glyph: '◎', tone: 'info', title: '设备授权策略已更新', opens: 'decision', tier: 't0', actions: [] },
};

const KNOWN: ReadonlySet<string> = new Set(THEME_KINDS);
const NO_ACTIONS: ReadonlySet<ThemeAction> = new Set();
const ALL_ACTIONS: ReadonlySet<ThemeAction> = new Set(['decision', 'merge', 'rollback', 'run']);
/** 运行中换席（seat_switched）：只是状态说明，手机上至多停止运行（摘要不带运行状态时同样不提供）。 */
const SEAT_SWITCH_ACTIONS: ReadonlySet<ThemeAction> = new Set(['run']);
/** 网关 decision_fields() 附带的决策字段：携带任一即视为附带决策，须完整有效才可拍板。 */
const DECISION_FIELDS = ['decisionId', 'rev', 'options'] as const;

/** 尚未收到该运行的事件（只有 inbox.list 卡片）：沿用卡片口径，处理屏按缺失字段自行不渲染动作。 */
export const NO_EVENT_THEME: InboxTheme = {
  kind: null,
  label: '等待同步',
  glyph: '○',
  tone: 'neutral',
  title: '有新的事项待你处理',
  notice: null,
  opens: 'decision',
  tier: 't1',
  actions: ALL_ACTIONS,
  readOnlyReason: null,
  decisionKind: null,
};

export function isThemeKind(kind: unknown): kind is ThemeKind {
  return typeof kind === 'string' && KNOWN.has(kind);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function uint(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 线上标识（ID / 摘要 / 状态串）：原样保留，只校验为非空且不过长的字符串。 */
export function ident(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
}

/** 界面文本：去首尾空白后非空，超长截断（max 含省略号）。 */
export function clip(value: unknown, max = 200): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function count(value: number): string {
  return value.toLocaleString('en-US');
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 摘要外形：对象且不越界、type / runId 与事件一致；否则 malformed。 */
export function summaryRecord(event: InboxEvent): { readonly raw: Record<string, unknown>; readonly malformed: boolean } {
  const raw = record(event.summary);
  if (!raw) return { raw: {}, malformed: true };
  let encoded: string;
  try {
    encoded = JSON.stringify(raw);
  } catch {
    return { raw: {}, malformed: true };
  }
  if (utf8Length(encoded) > MAX_SUMMARY_BYTES) return { raw: {}, malformed: true };
  if (raw.type !== undefined && raw.type !== event.kind) return { raw: {}, malformed: true };
  if (raw.runId !== undefined && raw.runId !== event.runId) return { raw: {}, malformed: true };
  return { raw, malformed: false };
}

/** 选项标识或元数据是否指向弱隔离运行。 */
export function isWeakIsolationChoice(value: unknown): boolean {
  return value === WEAK_ISOLATION;
}

/** 选项（或其元数据：reason / confirmReason / confirm.reason / kind / choice）是否指向弱隔离运行。 */
export function isWeakIsolationOption(option: Record<string, unknown>): boolean {
  const confirm = record(option.confirm);
  return [option.id, option.choice, option.kind, option.reason, option.confirmReason, confirm?.reason].some(isWeakIsolationChoice);
}

/** 选项的显示文案：中文标题原样使用；电脑只给出选项标识时换成自然中文。 */
export function choiceLabel(id: string, title: string | null): string {
  if (title !== null && /[一-鿿]/.test(title)) return title;
  return CHOICE_LABEL.get(id) ?? title ?? id;
}

export interface ThemeOption {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly recommended: boolean;
}

export interface ParsedOptions {
  /** 手机上可选：标识属冻结白名单且不指向弱隔离运行。 */
  readonly selectable: readonly ThemeOption[];
  /** 只能在电脑上确认的选项（弱隔离运行）：只展示，不可选、不可提交。 */
  readonly blocked: readonly ThemeOption[];
}

/**
 * 电脑冻结的选项（至多 8 项、按标识去重）：标识不在 DecisionChoiceKind 白名单（CHOICE_LABEL）中的一律丢弃——
 * 既不展示也不可选；指向弱隔离运行的选项单列为 blocked，绝不进入可选列表。
 */
export function parseOptions(value: unknown): ParsedOptions {
  const selectable: ThemeOption[] = [];
  const blocked: ThemeOption[] = [];
  if (!Array.isArray(value)) return { selectable, blocked };
  const seen = new Set<string>();
  for (const item of value.slice(0, 8)) {
    const option = record(item);
    const id = option?.id;
    if (!option || typeof id !== 'string' || !CHOICE_LABEL.has(id) || seen.has(id)) continue;
    seen.add(id);
    const entry: ThemeOption = {
      id,
      title: choiceLabel(id, clip(option.title)),
      detail: clip(option.detail) ?? '',
      recommended: option.recommended === true,
    };
    (isWeakIsolationOption(option) ? blocked : selectable).push(entry);
  }
  return { selectable, blocked };
}

/** 模型厂商展示名（白名单之外一律「其他模型」，绝不直出原始值）。 */
export function providerLabel(value: unknown): string {
  return (typeof value === 'string' && PROVIDER_LABEL.get(value)) || '其他模型';
}

export interface DecisionKindInfo {
  /** 已识别的决策类型。 */
  readonly known: string | null;
  /** 携带了决策类型但无法识别（含非字符串）。 */
  readonly unknown: boolean;
  /** 整项指向弱隔离运行。 */
  readonly weak: boolean;
}

/** 决策类型：优先 decisionKind，其次网关决策字段中的 kind；同时检查整项是否指向弱隔离运行。 */
export function decisionKindOf(raw: Record<string, unknown>): DecisionKindInfo {
  const value = raw.decisionKind !== undefined ? raw.decisionKind : raw.kind;
  const weak = [value, raw.choice, raw.reason, raw.confirmReason].some(isWeakIsolationChoice);
  if (value === undefined || value === null) return { known: null, unknown: false, weak };
  if (typeof value === 'string' && DECISION_KIND_LABEL.has(value)) return { known: value, unknown: false, weak };
  return { known: null, unknown: !weak, weak };
}

export interface SeatSwitch {
  readonly from: string;
  readonly to: string;
}

/** M3 运行中换席（run.state · reason = seat_switched）：只取白名单厂商名。 */
export function seatSwitchOf(kind: string, raw: Record<string, unknown>): SeatSwitch | null {
  if (kind !== 'run.state' || raw.reason !== 'seat_switched') return null;
  return { from: providerLabel(raw.fromProvider), to: providerLabel(raw.toProvider) };
}

export interface VerifyView {
  readonly status: string | null;
  readonly level: string | null;
  readonly attempt: number | null;
  readonly round: number | null;
}

/** verify.result 的安全投影：状态与级别只认枚举白名单，次数 / 轮次只认非负整数。 */
export function verifyOf(kind: string, raw: Record<string, unknown>): VerifyView | null {
  if (kind !== 'verify.result') return null;
  const status = typeof raw.status === 'string' && VERIFY_STATUS_LABEL.has(raw.status) ? raw.status : null;
  const level = typeof raw.level === 'string' && VERIFY_LEVEL_LABEL.has(raw.level) ? raw.level : null;
  return { status, level, attempt: uint(raw.attempt), round: uint(raw.round) };
}

// ── 预算（按维度投影） ───────────────────────────────────────────────────────────────

export type BudgetDim = 'tokens' | 'cost';

export interface BudgetUsage {
  readonly consumedTokens: number | null;
  /** null 表示本次不限（或未携带）。 */
  readonly maxTokens: number | null;
  /** 预警 / 超限维度（dims 或 exceededDims，只认 tokens / cost）；未携带时为空。 */
  readonly dims: readonly BudgetDim[];
  /** 成本无法计价（costUnknown 或 used.costUnknown）。 */
  readonly costUnknown: boolean;
  readonly consumedCostMicroUsd: number | null;
  readonly maxCostMicroUsd: number | null;
}

/** 预算用量：consumedTokens 优先，缺省取 consumed；成本取 consumedCostMicroUsd / maxCostMicroUsd（或 used / limits）。 */
export function budgetOf(raw: Record<string, unknown>): BudgetUsage {
  const used = record(raw.used);
  const limits = record(raw.limits);
  const listed: readonly unknown[] = Array.isArray(raw.dims) ? raw.dims : Array.isArray(raw.exceededDims) ? raw.exceededDims : [];
  return {
    consumedTokens: uint(raw.consumedTokens) ?? uint(raw.consumed),
    maxTokens: uint(raw.maxTokens),
    dims: (['tokens', 'cost'] as const).filter((dim) => listed.includes(dim)),
    costUnknown: raw.costUnknown === true || used?.costUnknown === true,
    consumedCostMicroUsd: uint(raw.consumedCostMicroUsd) ?? uint(used?.costMicroUsd),
    maxCostMicroUsd: uint(raw.maxCostMicroUsd) ?? uint(limits?.maxCostMicroUsd),
  };
}

/**
 * 该事件涉及的预算维度：携带 dims / exceededDims 时以其为准；否则成本未知或带成本金额即为成本维度，其余（现网关只给
 * Token 字段）为 Token 维度。
 */
export function budgetSides(usage: BudgetUsage): { readonly tokens: boolean; readonly cost: boolean } {
  if (usage.dims.length > 0) return { tokens: usage.dims.includes('tokens'), cost: usage.dims.includes('cost') };
  const cost = usage.costUnknown || usage.consumedCostMicroUsd !== null;
  return { tokens: !cost, cost };
}

function usd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(2)}`;
}

function percent(used: number, max: number): number {
  return Math.floor((used * 100) / max);
}

/** 成本说明：成本未知或缺少有效金额时只说「成本未知」（绝不改用 Token 百分比）。 */
function costText({ costUnknown, consumedCostMicroUsd: used, maxCostMicroUsd: max }: BudgetUsage): string {
  if (costUnknown || used === null) return '成本未知';
  if (max === null || max === 0) return `成本：已用 ${usd(used)}`;
  return `成本：已用 ${usd(used)} / ${usd(max)}（${percent(used, max)}%）`;
}

function tokenText({ consumedTokens: used, maxTokens: max }: BudgetUsage): string | null {
  if (used === null) return null;
  if (max === null || max === 0) return `Token 用量：已用 ${count(used)}`;
  return `Token 用量：已用 ${count(used)} / ${count(max)}（${percent(used, max)}%）`;
}

/** 预算说明：维度（携带维度或涉及成本时）+ 成本说明 + Token 用量（只在 Token 维度时给出）。 */
export function budgetNotice(usage: BudgetUsage): string | null {
  const sides = budgetSides(usage);
  const parts: string[] = [];
  if (usage.dims.length > 0 || sides.cost) {
    parts.push(`维度：${[sides.tokens ? 'Token' : '', sides.cost ? '成本' : ''].filter(Boolean).join('、')}`);
  }
  if (sides.cost || usage.costUnknown) parts.push(costText(usage));
  const tokens = sides.tokens ? tokenText(usage) : null;
  if (tokens !== null) parts.push(tokens);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export interface BudgetGauge {
  readonly value: number;
  readonly max: number;
  /** 环形仪的无障碍名称（带维度）。 */
  readonly label: string;
  /** 环形仪旁的用量（带维度，不含百分比）。 */
  readonly text: string;
}

/** 熔断屏环形仪：只画该事件所涉维度的有效用量；成本未知 / 缺少上限时不画（绝不拿 Token 用量顶替成本）。 */
export function budgetGauge(usage: BudgetUsage): BudgetGauge | null {
  const sides = budgetSides(usage);
  if (sides.cost) {
    const { consumedCostMicroUsd: used, maxCostMicroUsd: max } = usage;
    if (usage.costUnknown || used === null || max === null || max === 0) return null;
    return { value: used, max, label: '成本预算已用', text: `成本：已用 ${usd(used)} / ${usd(max)}` };
  }
  const { consumedTokens: used, maxTokens: max } = usage;
  if (!sides.tokens || used === null || max === null) return null;
  return { value: used, max, label: 'Token 预算已用', text: `Token 用量：已用 ${count(used)} / ${count(max)}` };
}

// ── 主题 ─────────────────────────────────────────────────────────────────────────

function runNotice(raw: Record<string, unknown>, decisionKind: string | null): string | null {
  const state = typeof raw.state === 'string' ? raw.state : null;
  if (state !== null && DECISION_STATES.has(state)) {
    const base = DECISION_STATE_NOTICE.get(state) ?? null;
    return base && decisionKind ? `${base}（${DECISION_KIND_LABEL.get(decisionKind)}）` : base;
  }
  const parts: string[] = [];
  if (state !== null) parts.push(RUN_STATE_LABEL.get(state) ?? '运行状态已更新');
  const interrupted = uint(raw.interrupted);
  if (interrupted !== null && interrupted > 0) parts.push(`${interrupted} 个步骤中断`);
  return parts.length > 0 ? parts.join('，') : null;
}

function verifyNotice(view: VerifyView): string | null {
  const parts: string[] = [];
  if (view.level !== null) parts.push(VERIFY_LEVEL_LABEL.get(view.level) ?? '');
  if (view.attempt !== null) parts.push(`第 ${view.attempt} 次尝试`);
  if (view.round !== null) parts.push(`第 ${view.round} 轮`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function noticeOf(kind: ThemeKind, raw: Record<string, unknown>, known: string | null, state: string | null): string | null {
  switch (kind) {
    case 'run.state':
      return runNotice(raw, known);
    case 'decision.pending':
      return known === null ? null : `决策类型：${DECISION_KIND_LABEL.get(known)}`;
    case 'decision.resolved':
      return (state !== null && DECISION_STATE_NOTICE.get(state)) || '该决策已处理';
    case 'merge.rolled_back':
      return '此次合入已回滚';
    case 'verify.result':
      return verifyNotice(verifyOf(kind, raw) ?? { status: null, level: null, attempt: null, round: null });
    case 'budget.warn':
    case 'budget.exceeded':
      return budgetNotice(budgetOf(raw));
    case 'device.updated':
      return DEVICE_UPDATED_NOTICE;
    default:
      return null;
  }
}

/**
 * 处理字段门槛（失败即关闭）：返回只读原因，或 null = 可按主题动作处理。拍板须带齐决策标识、整数版本、数组选项且过滤后
 * 至少一项可选（只剩弱隔离选项时按弱隔离只读）；merge.ready 只有带合法任务卡或工作树标识时才保留合入动作（都未携带即只读
 * 「查看」，携带却不合法即只读兜底）；merge.applied 须带合入记录。
 */
function gateReason(kind: ThemeKind, raw: Record<string, unknown>, actions: Set<ThemeAction>): string | null {
  if (actions.has('decision')) {
    if (kind !== 'decision.pending' && DECISION_FIELDS.every((field) => raw[field] === undefined)) {
      // 不附带决策（普通运行状态、尚无待拍板决策的超出预算）：只是状态说明，不给拍板。
      actions.delete('decision');
    } else {
      const complete = ident(raw.decisionId) !== null && uint(raw.rev) !== null && Array.isArray(raw.options);
      const { selectable, blocked } = parseOptions(raw.options);
      if (!complete || selectable.length === 0) return complete && blocked.length > 0 ? WEAK_ISOLATION_REASON : INCOMPLETE_REASON;
    }
  }
  if (kind === 'merge.ready') {
    // 携带了任务卡 / 工作树标识（null 视同未携带）却不是合法标识：失败即关闭（只读兜底，零入口）。
    const ids = [raw.taskCardId, raw.worktreeId].filter((value) => value !== undefined && value !== null);
    if (ids.some((value) => ident(value) === null)) return INCOMPLETE_REASON;
    // 两者都未携带（网关现口径只带 runId）：不交出合入动作——收件箱给只读「查看」，差异屏只说明缺少任务卡、零提交控件。
    if (ids.length === 0) actions.delete('merge');
  }
  if (kind === 'merge.applied' && ident(raw.mergeId) === null) return INCOMPLETE_REASON;
  return null;
}

function readOnly(base: InboxTheme, reason: string): InboxTheme {
  return { ...base, tier: 't0', actions: NO_ACTIONS, readOnlyReason: reason };
}

const UNKNOWN_THEME: InboxTheme = {
  kind: null,
  label: '未识别事项',
  glyph: '?',
  tone: 'neutral',
  title: '有新的事项待你处理',
  notice: null,
  opens: 'decision',
  tier: 't1',
  actions: NO_ACTIONS,
  readOnlyReason: UNKNOWN_KIND_REASON,
  decisionKind: null,
};

/** 事件 → 主题（白名单识别 + 摘要外形校验 + 决策类型校验 + 处理字段门槛）。 */
export function inboxEventTheme(event: InboxEvent): InboxTheme {
  if (!isThemeKind(event.kind)) return UNKNOWN_THEME;
  const kind = event.kind;
  const spec = SPECS[kind];
  const base: InboxTheme = {
    kind,
    label: spec.label,
    glyph: spec.glyph,
    tone: spec.tone,
    title: spec.title,
    notice: null,
    opens: spec.opens,
    tier: spec.tier,
    actions: new Set(spec.actions),
    readOnlyReason: null,
    decisionKind: null,
  };
  const { raw, malformed } = summaryRecord(event);
  if (malformed) return readOnly({ ...base, label: '摘要异常', glyph: '!', tone: 'neutral' }, MALFORMED_REASON);

  const decision = decisionKindOf(raw);
  if (decision.weak) return readOnly({ ...base, notice: CHOICE_LABEL.get(WEAK_ISOLATION) ?? null }, WEAK_ISOLATION_REASON);
  if (decision.unknown) return readOnly(base, UNKNOWN_DECISION_REASON);

  const seat = seatSwitchOf(kind, raw);
  if (seat) {
    // 换席投影只携带 reason / fromProvider / toProvider（网关白名单），不带任何决策或合入字段：只作状态说明，
    // 收件箱给只读「查看」，绝不给出指向空决策的「处理」。
    return { ...base, glyph: '⇄', title: '已自动切换模型', notice: `模型已切换：${seat.from} → ${seat.to}`, actions: SEAT_SWITCH_ACTIONS };
  }

  const actions = new Set(spec.actions);
  const state = typeof raw.state === 'string' ? raw.state : null;
  // 携带决策字段但决策已不是待拍板（已处理 / 已失效 / 不存在）：不再提供拍板动作。
  if (state !== null && DECISION_STATES.has(state) && state !== 'pending') actions.delete('decision');
  const known = decision.known;
  const themed: InboxTheme = {
    ...base,
    decisionKind: known,
    opens: known === 'budget_exceeded' ? 'budget' : base.opens,
    notice: noticeOf(kind, raw, known, state),
  };
  const reason = gateReason(kind, raw, actions);
  if (reason !== null) return readOnly(themed, reason);
  if (kind === 'verify.result') {
    // 徽标给出状态（形状 + 文字），说明给出级别 / 第几次尝试 / 第几轮；状态不在白名单时保持中性。
    const status = verifyOf(kind, raw)?.status ?? null;
    const [tone, glyph] = (status !== null && VERIFY_TONE.get(status)) || [themed.tone, themed.glyph];
    const label = (status !== null && VERIFY_STATUS_LABEL.get(status)) || themed.label;
    return { ...themed, tone, glyph, label, actions };
  }
  return { ...themed, actions };
}

/** 处理屏所需的动作：拍板类屏（决策 / 熔断 / 红线）要 decision；差异屏要合入或回滚之一。 */
export function canHandle(theme: InboxTheme, opens: ThemeOpens): boolean {
  if (theme.readOnlyReason !== null) return false;
  if (opens === 'diff') return theme.actions.has('merge') || theme.actions.has('rollback');
  return theme.actions.has('decision');
}
