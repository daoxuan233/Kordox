/**
 * 决策卡的展示规则（M2-FE-02 · m2-plan §1.6 · D4 · C-14 / C-15 · DECISION_STALE），纯函数，便于单测。
 *
 * M1-F01（入口 JS 预算）：以下规则自 orchMeta.ts 原样迁出——它们只被懒加载的 DecisionCard（以及同为懒加载的
 * ProposalCompareCard 的回执兜底文案）使用；留在入口侧的 orchMeta.ts 会把它们静态打进入口包。入口与卡片共用的
 * 规则（cardRoundLimit、CHANNEL_LABEL、riskFlag* 等）仍在 orchMeta.ts。
 *
 * - 决策选项文案：后端 label 为中文时原样使用；评审门禁耗尽（DAG 运行时）下发的英文 label 按选项类型换成
 *   自然中文（不改变选项集合、顺序与禁用状态）。
 */

import type {
  DecisionChoiceKind,
  DecisionKind,
  DecisionOption,
  DecisionView,
  ReviewRoundView,
  SpanView,
  TaskCardView,
} from '../../ipc/types';
import { CHANNEL_LABEL, cardRoundLimit } from './orchMeta';

/* ───────────────────────── 文案表 ───────────────────────── */

export const DECISION_KIND_LABEL: Readonly<Record<DecisionKind, string>> = {
  d4_plan_dispute: 'D4 方案分歧',
  d4_taskcard_dispute: 'D4 任务卡分歧',
  r3_fuse: 'R3 熔断',
  step_failure: '步骤失败',
  plan_invalid: '输出契约无效',
  app_restarted: '应用重启',
  verify_failed: '验证失败',
  verify_untrusted: '验证命令未受信',
  harvest_findings: '收割发现项',
  seat_confirm: '席位确认',
  budget_exceeded: '超出预算',
  capacity_exhausted: '执行额度已用尽',
  recovery_diverged: '恢复状态不一致',
  sandbox_unavailable: '沙箱不可用',
  merge_conflict: '合并冲突',
  contract_drift: '契约漂移',
  race_inconclusive: '赛马未决出胜者',
};

/** 回执兜底文案（options 中找不到所选项时使用；渲染选项本身一律用后端 label，不自造）。 */
export const CHOICE_LABEL: Readonly<Record<DecisionChoiceKind, string>> = {
  synthesize_with_dispute: '综合并逐条标注分歧',
  adopt_claude: '采纳规划席位提案',
  adopt_gemini: '采纳审查席位提案',
  force_dispatch: '按当前卡强制派发',
  revise_once: '追加 1 轮 R2 修订',
  authorize_extra_round: '授权追加 1 轮 R3',
  accept_current: '采纳当前产出（保留在沙箱）',
  replan: '重新规划',
  retry_step: '重试该步骤（新建 span）',
  resume: '恢复中断的步骤（新建 span）',
  stop: '停止编排',
  authorize_extra_heal: '授权追加 1 轮修复',
  accept_unverified: '接受未验证的产出',
  skip_verify: '跳过本次验证',
  trust_and_run: '信任验证命令并执行',
  accept_findings: '接受发现项并继续',
  switch_seat: '改用其他席位',
  confirm_seat: '确认使用该席位',
  raise_budget: '提高预算',
  wait_and_resume: '等待并续跑',
  run_weak_isolation: '本次以弱隔离运行',
  unlimited_this_run: '本次不限',
  mediate: '发起调解',
  eject_card: '将任务卡移出队列',
  requeue_with_notice: '附带契约通知重新排队',
  accept_drift: '接受契约漂移',
  pick_winner: '选定胜者',
};

/**
 * 评审门禁耗尽暂停（D4 · DAG 运行时 `pause`）的选项文案：dag_runtime 下发英文 label，这里按选项语义给出自然中文。
 * - accept_current：采纳当前结果（审阅含阻塞级问题时需二次确认，采纳后任务卡标记「带风险通过」）；
 * - authorize_extra_round：在已用轮次之上再追加一轮评审（不重置轮次计数，不改变 effort）；
 * - retry_step：清零该审阅的门禁轮次后重新评审；replan：回到上游提案 / 综合节点重新规划（每次编排最多 1 次）。
 */
const D4_GATE_CHOICE_LABEL: Readonly<Partial<Record<DecisionChoiceKind, string>>> = {
  accept_current: '采纳当前结果',
  authorize_extra_round: '授权追加一轮评审',
  retry_step: '清零轮次后重新评审',
  replan: '重新规划',
  stop: '停止编排',
};

/** CJK 统一表意文字（扩展 A + 基本区）与兼容表意文字：命中即视为中文文案。 */
const CJK_RE = /[㐀-鿿豈-﫿]/;

/** 决策选项的显示文案：中文 label 原样使用；英文 label 按决策类型与选项语义换成自然中文。 */
export function decisionOptionLabel(kind: DecisionKind, option: Pick<DecisionOption, 'choice' | 'label'>): string {
  const label = option.label.trim();
  if (CJK_RE.test(label)) return label;
  const gateLabel = kind === 'd4_plan_dispute' ? D4_GATE_CHOICE_LABEL[option.choice] : undefined;
  return gateLabel ?? CHOICE_LABEL[option.choice] ?? label;
}

/**
 * （B05 R2 NIT-2）后端禁用原因的补充说明表：只在后端为选项下发了 `disabledReason` 时使用——英文原因换成这里的
 * 固定规则或上限说明（`disabledReasonText`），中文原因原样展示并在其后附注本表说明（DecisionCard「不可用选项说明」）。
 * 本表不承载前端附加校验：完整性红线、风险逐项核对、席位信息缺失等前置阻断由 DecisionDetails 的 `blockedReason`
 * 独立给出，二者在界面上并列展示、互不替代。
 */
export const DISABLED_REASON_HINT: Readonly<Partial<Record<DecisionChoiceKind, string>>> = {
  replan: '每次编排最多重新规划 1 次',
  authorize_extra_round: 'R3 额外轮次最多追加 2 轮',
  revise_once: '每张任务卡最多人工修订 1 次',
  trust_and_run: '仅可在桌面端信任并执行验证命令',
  accept_findings: '仅风险项可逐项确认；完整性红线不可绕过',
};

/** 某决策类型下禁用选项的固定上限说明；R3 追加轮次上限只适用于 R3 熔断卡。 */
export function disabledReasonHint(kind: DecisionKind, choice: DecisionChoiceKind): string | null {
  if (choice === 'authorize_extra_round' && kind !== 'r3_fuse') return null;
  return DISABLED_REASON_HINT[choice] ?? null;
}

/**
 * 仅在后端返回 disabledReason 时展示后端禁用原因：中文原样使用，英文换成固定说明或通用说明。
 * 不替代前端的完整性红线、风险逐项核对、席位信息等前置安全阻断。
 */
export function disabledReasonText(kind: DecisionKind, option: Pick<DecisionOption, 'choice' | 'disabledReason'>): string | null {
  const reason = option.disabledReason?.trim() ?? '';
  if (reason === '') return null;
  if (CJK_RE.test(reason)) return reason;
  return disabledReasonHint(kind, option.choice) ?? '该选项当前不可用（编排器未给出中文说明）';
}

/** 评审门禁耗尽暂停（D4）各选项的后果说明：决策卡逐条列出，帮助区分「追加一轮」「清零重评」「重新规划」。 */
export const D4_GATE_CHOICE_NOTE: Readonly<Partial<Record<DecisionChoiceKind, string>>> = {
  accept_current: '按当前审阅结果放行；审阅含阻塞级问题时需二次确认，属于带风险放行，选择随决策写入审计。',
  authorize_extra_round: '在已用轮次之上再追加一轮评审，不清零轮次计数，也不调整执行 effort。',
  retry_step: '清零该门禁的已用轮次后从头重新评审。',
  replan: '回到上游提案 / 综合节点重新规划，每次编排最多 1 次。',
  stop: '停止本次编排，不再执行后续步骤。',
};

/* ───────────────────────── 决策卡（§1.6） ───────────────────────── */

/** R3 熔断卡的 k：待决策时取卡的当前上限；已处理时取决策创建前最后一轮 R3 的轮次（授权后上限会 +1）。 */
export function r3FuseRounds(
  decision: DecisionView,
  card: TaskCardView | null,
  reviews: readonly ReviewRoundView[],
): number | null {
  if (!card) return null;
  if (decision.state === 'pending') return cardRoundLimit(card);
  const rounds = reviews
    .filter((review) => review.gate === 'r3' && review.taskCardId === card.id && review.createdAt <= decision.createdAt)
    .map((review) => review.round);
  return rounds.length > 0 ? Math.max(...rounds) : cardRoundLimit(card);
}

export function decisionHeadline(decision: DecisionView, fuseRounds: number | null): string {
  const prefix = decision.state === 'pending' ? 'Awaiting decision' : decision.state === 'resolved' ? '已处理' : '已失效';
  if (decision.kind === 'r3_fuse' && fuseRounds !== null) {
    return `${prefix} · R3 交付审查达 ${fuseRounds}/${fuseRounds} 轮硬上限（已熔断）`;
  }
  return `${prefix} · ${decision.title}`;
}

/** 决策上下文中的确认失败标记：后端以 `{:?}` 写入错误码（`ConfirmationRequired: …`），也兼容序列化名。 */
const CONFIRM_REQUIRED_CONTEXT_RE = /\b(?:ConfirmationRequired|CONFIRMATION_REQUIRED)\b/;
/** 远端外部审批的佐证：remote_redispatch 原因、`Remote job: <id>` 行或「远端管理端 / 在远端核对」审批指引。 */
const REMOTE_APPROVAL_CONTEXT_RE = /\bremote_redispatch\b|\bRemote job:|远端管理端|在远端核对/;

/**
 * 远端步骤要求在远端人工批准而失败的决策卡（M1-UD-11：原独立错误码已并入 CONFIRMATION_REQUIRED +
 * reason = remote_redispatch，后端按外部审批专属处理）：卡片只给出说明，不出现任何代替用户补传确认参数的操作（C-14）。
 *
 * 判定：只认步骤失败 / 应用重启两类决策；锚点为本机 span 时一律不算；
 * 锚点为远端 span 且错误码为 CONFIRMATION_REQUIRED，或（锚点缺失 / 远端时）上下文同时带确认失败标记与远端审批佐证。
 */
export function isConfirmRequiredDecision(decision: DecisionView, anchor: SpanView | null): boolean {
  if (decision.kind !== 'step_failure' && decision.kind !== 'app_restarted') return false;
  if (anchor !== null && anchor.runner === 'local') return false;
  if (anchor !== null && anchor.errorCode === 'CONFIRMATION_REQUIRED') return true;
  const context = decision.context ?? '';
  return CONFIRM_REQUIRED_CONTEXT_RE.test(context) && REMOTE_APPROVAL_CONTEXT_RE.test(context);
}

/** Q-M2-07：远端步骤且已有远端任务 ID 或结果不明时，重试 / 恢复须先勾选「已核对远端旧任务」。 */
export function needsRemoteCheck(choice: DecisionChoiceKind, anchor: SpanView | null): boolean {
  if (choice !== 'retry_step' && choice !== 'resume') return false;
  if (!anchor || anchor.runner === 'local') return false;
  return anchor.remoteJobId !== null || anchor.errorCode === 'REMOTE_RESULT_UNKNOWN' || anchor.remoteState === 'unknown';
}

/** 防止后端误下发命令行确认参数或远端合并操作（C-14 / C-15）。 */
export function isBlockedRemoteActionLabel(label: string): boolean {
  return /--confirm|\btasks\s+merge\b/i.test(label);
}

/* ───────────────────────── 决策处理方回显（DECISION_STALE · ApprovalGuard 操作人） ───────────────────────── */

export interface DecisionResolver {
  channel: string | null;
  deviceId: string | null;
  resolvedAt: number | null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function finiteTime(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** 决策视图上的处理方（B07 `resolvedByChannel` / `resolvedByDeviceId` / `resolvedAt`）。 */
export function resolverOfDecision(decision: Pick<DecisionView, 'resolvedAt' | 'resolvedByChannel' | 'resolvedByDeviceId'>): DecisionResolver {
  return {
    channel: nonEmpty(decision.resolvedByChannel),
    deviceId: nonEmpty(decision.resolvedByDeviceId),
    resolvedAt: finiteTime(decision.resolvedAt),
  };
}

/** `DECISION_STALE.detail` 中的处理方（`actorChannel` / `actorDeviceId` / `resolvedAt`）；形状不符时各字段为 null。 */
export function resolverOfStaleDetail(detail: unknown): DecisionResolver {
  const record = typeof detail === 'object' && detail !== null && !Array.isArray(detail) ? (detail as Record<string, unknown>) : {};
  return {
    channel: nonEmpty(record.actorChannel),
    deviceId: nonEmpty(record.actorDeviceId),
    resolvedAt: finiteTime(record.resolvedAt),
  };
}

/** 逐字段合并：优先取 `primary`，缺失时回退到 `fallback`。 */
export function mergeResolver(primary: DecisionResolver, fallback: DecisionResolver): DecisionResolver {
  return {
    channel: primary.channel ?? fallback.channel,
    deviceId: primary.deviceId ?? fallback.deviceId,
    resolvedAt: primary.resolvedAt ?? fallback.resolvedAt,
  };
}

export function hasResolver(resolver: DecisionResolver): boolean {
  return resolver.channel !== null || resolver.deviceId !== null;
}

/** 处理方的自然中文：「桌面端」「随行设备（直连）· 设备 dev-1」；都未记录时为「其他操作方」。 */
export function resolverLabel(resolver: Pick<DecisionResolver, 'channel' | 'deviceId'>): string {
  const channel = resolver.channel === null ? null : (CHANNEL_LABEL[resolver.channel] ?? resolver.channel);
  const device = resolver.deviceId === null ? null : `设备 ${resolver.deviceId}`;
  if (channel && device) return `${channel} · ${device}`;
  return channel ?? device ?? '其他操作方';
}

/* ───────────────────────── 批注（按 Unicode 码点计数，§0.7） ───────────────────────── */

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function clipCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}
