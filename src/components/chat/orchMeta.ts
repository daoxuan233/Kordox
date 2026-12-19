/**
 * 编排 Chat 卡片的展示规则（M2-FE-02 · m2-plan §1.4–§1.8 / §3.2），纯函数，便于单测。
 *
 * - 中控单出口头部：`中控单出口汇报 · <alias> · <level>（<score>/10）· <阶段>`（§3.2）。
 * - 实时阶段行：由 `OrchestrationRunView.steps` 中 running 的步骤和各自的实际节点推导。
 *   「R3 第 2/2 轮 · TC-01」），终态后由汇报正文替换（§1.8），不新增第二个汇报块。
 * - 事实条：分级与回落 / 门禁快照 / 卡片结论 / 产出数，只读 run 快照，不依赖 LLM 文本（R-M2-16）。
 * - D4：`effective(Rk) = master ∧ rk`（§1.4）；R1 / R2 各最多 2 轮；R3 上限 = r3Limit + r3ExtraRounds（§1.5）。
 * - 提案结构：从 span 原话中取**最后一个**信息串为 `json arrangement-plan/v1` 的围栏块（§1.9）；解析失败返回 null，
 *   调用方回落到 `StepView.outputSummary`，不猜测、不改写。
 * - 风险标记（M0-F03 · `TaskCardView.riskFlags` = `risk_flags_json`）：非空即「带风险通过」；已知标记映射为自然中文
 *   标题与说明，未收录的标记合并为「其他风险标记」，界面不暴露内部编码。
 * - 决策选项文案：后端 label 为中文时原样使用；评审门禁耗尽（DAG 运行时）下发的英文 label 按选项类型换成
 *   自然中文（不改变选项集合、顺序与禁用状态）。
 *
 * M1-F01（入口 JS 预算）：本模块在入口包内；只被懒加载卡片使用的规则已原样迁出，随卡片 chunk 按需加载——
 *   决策卡（选项 / 禁用原因文案、熔断轮次、远端确认、处理方回显、批注计数）→ decisionMeta.ts；
 *   双提案对比卡（arrangement-plan/v1 解析、要点来源标注、严重度计数）→ proposalMeta.ts。
 */

import { isTerminalOrchestrationState } from '../../ipc/types';
import type {
  CardExecState,
  DecisionView,
  OrchestrationRunView,
  OrchestrationState,
  R2Result,
  ReviewConfig,
  ReviewGate,
  ReviewRoundView,
  ReviewSeverity,
  ReviewVerdict,
  SandboxChangeKind,
  SpanView,
  StepKind,
  StepRef,
  StepView,
  TaskCardStage,
  TaskCardView,
} from '../../ipc/types';
import { RISK_PASS_LABEL, hasRiskPass, riskFlagItems, riskFlagsOf } from './riskFlags';
import { aliasLabel, roleLabel, type BadgeTone } from './spanMeta';

/** R1 / R2 每道门最多 2 轮（§1.4；`revise_once` 可让 R2 追加 1 轮，显示时取 max）。 */
export const REVIEW_MAX_ROUNDS = 2;

/* ───────────────────────── 文案表 ───────────────────────── */

export const ORCH_STATE_LABEL: Readonly<Record<OrchestrationState, string>> = {
  planning: '规划中',
  assign_tasks: '任务分派',
  execution: '执行中',
  awaiting_decision: '等你拍板',
  reporting: '汇报中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export function orchStateTone(state: OrchestrationState): BadgeTone {
  switch (state) {
    case 'completed':
      return 'ok';
    case 'failed':
      return 'err';
    case 'cancelled':
      return 'idle';
    case 'awaiting_decision':
      return 'warn';
    default:
      return 'run';
  }
}

export const STEP_KIND_LABEL: Readonly<Record<StepKind, string>> = {
  triage_review: '分级复核',
  proposal: '提案',
  r1_review: 'R1',
  synthesis: '综合',
  r2_review: 'R2',
  card_revision: '修订',
  execution: '执行',
  r3_review: 'R3',
  summary: '汇报',
};

export const VERDICT_LABEL: Readonly<Record<ReviewVerdict, string>> = {
  pass: '通过',
  changes_requested: '需修改',
  blocking: '阻断',
  unparsed: '无法解析',
};

export function verdictTone(verdict: ReviewVerdict | null): BadgeTone {
  switch (verdict) {
    case 'pass':
      return 'ok';
    case 'changes_requested':
      return 'warn';
    case 'blocking':
    case 'unparsed':
      return 'err';
    default:
      return 'run';
  }
}

export const SEVERITY_ORDER: readonly ReviewSeverity[] = ['blocking', 'major', 'minor'];

export const R2_RESULT_LABEL: Readonly<Record<R2Result, string>> = {
  passed: '通过',
  returned: '退回',
  skipped: '已短路（直派）',
};

export function r2Tone(result: R2Result | null): BadgeTone {
  if (result === 'passed') return 'ok';
  if (result === 'returned') return 'warn';
  return 'idle';
}

export const EXEC_STATE_LABEL: Readonly<Record<CardExecState, string>> = {
  pending: '待执行',
  running: '执行中',
  // 执行完成后运行项目验证命令（B09：running → verifying → reviewing / passed；验证失败回到 running 自动修复）
  verifying: '验证中',
  // 内置流水线为 R3 交付审查；自定义流程中被审阅门禁管控的节点完成后同样进入此态（B04 finish → reviewing）
  reviewing: '评审中',
  passed: '已通过',
  fused: '已熔断',
  accepted: '带分歧采纳',
  failed: '失败',
  cancelled: '已取消',
  not_run: '未执行（仅规划）',
};

/** 事实条「卡片结论」的统计顺序。 */
export const EXEC_STATE_ORDER: readonly CardExecState[] = [
  'passed',
  'accepted',
  'fused',
  'reviewing',
  'verifying',
  'running',
  'pending',
  'failed',
  'cancelled',
  'not_run',
];

/** 任务卡仍在流转（未到结论）：待执行 / 执行中 / 验证中 / 评审中。 */
export function isActiveExecState(state: CardExecState): boolean {
  return state === 'pending' || state === 'running' || state === 'verifying' || state === 'reviewing';
}

export function execStateTone(state: CardExecState): BadgeTone {
  switch (state) {
    case 'passed':
    case 'accepted':
      return 'ok';
    case 'running':
    case 'verifying':
    case 'reviewing':
      return 'run';
    case 'fused':
      return 'warn';
    case 'failed':
      return 'err';
    default:
      return 'idle';
  }
}

export const CHANGE_KIND_LABEL: Readonly<Record<SandboxChangeKind, string>> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
};

/* ───────────────────────── 门禁快照（§1.4） ───────────────────────── */

export interface GateSnapshot {
  master: boolean;
  r1: boolean;
  r2: boolean;
  r3: boolean;
  r3Limit: number;
}

/** effective(Rk) = master ∧ rk。 */
export function effectiveGates(review: ReviewConfig): GateSnapshot {
  return {
    master: review.master,
    r1: review.master && review.r1,
    r2: review.master && review.r2,
    r3: review.master && review.r3,
    r3Limit: review.r3Limit,
  };
}

export function gateSummary(review: ReviewConfig): string {
  if (!review.master) return '总闸关 · R1 / R2 / R3 已短路 · 保留审查独立提案';
  const gates = effectiveGates(review);
  const on = (value: boolean): string => (value ? '开' : '关');
  return `总闸开 · R1 ${on(gates.r1)} · R2 ${on(gates.r2)} · R3 ${gates.r3 ? `开（上限 ${gates.r3Limit} 轮）` : '关'}`;
}

/* ───────────────────────── 卡片轮次 ───────────────────────── */

/** R3 硬上限 = r3Limit + 已授权的追加轮次（§1.5）。 */
export function cardRoundLimit(card: Pick<TaskCardView, 'r3Limit' | 'r3ExtraRounds'>): number {
  return card.r3Limit + card.r3ExtraRounds;
}

/** 执行 attempt 上限：R3 有效时等于 R3 上限；R3 无效时执行 1 次即通过。 */
export function cardExecLimit(run: Pick<OrchestrationRunView, 'review'>, card: TaskCardView): number {
  return effectiveGates(run.review).r3 ? cardRoundLimit(card) : 1;
}

export function findCard(run: OrchestrationRunView, taskCardId: string | null): TaskCardView | null {
  if (taskCardId === null) return null;
  return run.taskCards.find((card) => card.id === taskCardId) ?? null;
}

/** TaskCardStage 在 4 阶段时间条上的下标（①签发 ②R2 审阅 ③审阅结果 ④派发）。 */
export const TASK_STAGE_ORDER: readonly TaskCardStage[] = ['issued', 'r2_review', 'r2_result', 'dispatched'];

export function taskStageIndex(stage: TaskCardStage): number {
  const index = TASK_STAGE_ORDER.indexOf(stage);
  return index === -1 ? 0 : index;
}

/* ───────────────────────── step 徽标（AgentSpanCard / TraceAccordion） ───────────────────────── */

/** 例如「R3 · TC-01 · 2/2」「执行 · TC-01 · attempt 1/2」「R1 · 1/2」「提案」。 */
export function stepBadgeText(step: StepRef, run?: OrchestrationRunView | null): string {
  const parts: string[] = [STEP_KIND_LABEL[step.kind] ?? String(step.kind)];
  const card =
    step.taskCardKey !== null && run ? (run.taskCards.find((item) => item.cardKey === step.taskCardKey) ?? null) : null;
  if (step.taskCardKey !== null) parts.push(step.taskCardKey);
  switch (step.kind) {
    case 'r1_review':
    case 'r2_review':
      parts.push(`${step.round}/${Math.max(REVIEW_MAX_ROUNDS, step.round)}`);
      break;
    case 'r3_review':
      parts.push(card ? `${step.round}/${Math.max(cardRoundLimit(card), step.round)}` : `第 ${step.round} 轮`);
      break;
    case 'execution':
      parts.push(
        card && run ? `attempt ${step.attempt}/${Math.max(cardExecLimit(run, card), step.attempt)}` : `attempt ${step.attempt}`,
      );
      break;
    default:
      break;
  }
  return parts.join(' · ');
}

/* ───────────────────────── 头部与阶段行（§1.8） ───────────────────────── */

export function formatScore(scoreX10: number): string {
  return Number.isFinite(scoreX10) ? (scoreX10 / 10).toFixed(1) : '未记录';
}

/** 中控别名：run.route 中 controller 的别名 → 回复 span 的别名 → 「中控」。 */
export function controllerAlias(run: OrchestrationRunView | null, fallbackAlias: string | null): string {
  const alias = run?.route.find((entry) => entry.role === 'controller')?.alias ?? fallbackAlias;
  return alias ? aliasLabel(alias) : '中控';
}

/** `L3（8.6/10）`；没有分级时用 OrchTurnRef.level，仍没有则「未分级」。 */
export function triageHeadline(run: OrchestrationRunView | null, refLevel: string | null): string {
  const triage = run?.triage ?? null;
  if (triage) return `${triage.level}（${formatScore(triage.scoreX10)}/10）`;
  return refLevel ?? '未分级';
}

/**
 * §3.2 头部格式：`中控单出口汇报 · <alias> · <level>（<score>/10）· <阶段>`——分级以全角右括号结尾时，
 * 与阶段之间的分隔符不再补前导空格（全角括号自带间距）；「未分级」等纯文本仍用 ` · `。
 */
export function ctrlHeadline(alias: string, triage: string, stage: string): string {
  const sep = triage.endsWith('）') ? '· ' : ' · ';
  return `中控单出口汇报 · ${alias} · ${triage}${sep}${stage}`;
}

export function pendingDecision(run: OrchestrationRunView): DecisionView | null {
  return run.decisions.find((decision) => decision.state === 'pending') ?? null;
}

/** 单个运行中步骤的阶段文案。 */
export function stepPhrase(run: OrchestrationRunView, step: StepView): string {
  const card = findCard(run, step.taskCardId);
  const key = card?.cardKey ?? null;
  const suffix = key ? ` · ${key}` : '';
  switch (step.kind) {
    case 'triage_review':
      return '中控边界复核分级…';
    case 'proposal': {
      const node = run.route.find((entry) => entry.role === 'claude')?.node ?? '未记录';
      return `并行 Planning：规划席位（${node}）+ 审查席位独立提案…`;
    }
    case 'r1_review':
      return `R1 互审 第 ${step.round}/${Math.max(REVIEW_MAX_ROUNDS, step.round)} 轮：规划 ⇄ 审查…`;
    case 'synthesis':
      return '规划席位综合双提案并签发任务卡…';
    case 'r2_review':
      return `审查席位 R2 审阅任务卡 第 ${step.round}/${Math.max(REVIEW_MAX_ROUNDS, step.round)} 轮…`;
    case 'card_revision':
      return `规划席位修订被退回的任务卡${suffix}…`;
    case 'execution': {
      const limit = card ? Math.max(cardExecLimit(run, card), step.attempt) : null;
      return `执行席位沙箱执行${suffix} · attempt ${step.attempt}${limit === null ? '' : `/${limit}`}…`;
    }
    case 'r3_review': {
      const limit = card ? Math.max(cardRoundLimit(card), step.round) : null;
      return `R3 第 ${step.round}${limit === null ? '' : `/${limit}`} 轮${suffix}…`;
    }
    case 'summary':
      return '中控汇总事实，生成单出口汇报…';
    default:
      return `${String(step.kind)}…`;
  }
}

/** 运行期实时阶段行（终态返回状态文案，调用方改为渲染汇报正文）。 */
export function phaseLine(run: OrchestrationRunView): string {
  if (run.state === 'awaiting_decision') {
    const pending = pendingDecision(run);
    return pending ? `等你拍板：${pending.title}` : '等你拍板（决策卡读取中）';
  }
  if (isTerminalOrchestrationState(run.state)) return ORCH_STATE_LABEL[run.state];
  const phrases: string[] = [];
  for (const step of run.steps) {
    if (step.state !== 'running') continue;
    const phrase = stepPhrase(run, step);
    if (!phrases.includes(phrase)) phrases.push(phrase);
  }
  if (phrases.length > 0) return phrases.join('；');
  if (run.state === 'reporting') return '中控汇总事实，生成单出口汇报…';
  return `${ORCH_STATE_LABEL[run.state]} · 等待编排器派发下一步…`;
}

/** 步骤进度：done + skipped / 全部已落库步骤。 */
export function stepProgress(run: OrchestrationRunView): { done: number; total: number } {
  let done = 0;
  for (const step of run.steps) if (step.state === 'done' || step.state === 'skipped') done += 1;
  return { done, total: run.steps.length };
}

/* ───────────────────────── 事实条 ───────────────────────── */

export function triageFact(run: OrchestrationRunView): string {
  const triage = run.triage;
  if (!triage) return '未分级';
  const band =
    triage.band === 'boundary' ? (triage.llmReviewed ? '边界带 · 中控已复核' : '边界带 · 未复核') : '规则评分明确';
  return `${triage.level} · ${formatScore(triage.scoreX10)}/10 · ${band}`;
}

/** 自动回落 / warning（RouteEntryView.adjustment 非空时 UI 必须显示，§0.7）。 */
export function routeAdjustments(run: OrchestrationRunView): string[] {
  return run.route
    .filter((entry) => entry.adjustment !== null && entry.adjustment.trim() !== '')
    .map((entry) => `${roleLabel(entry.role)}：${entry.adjustment}`);
}

export function routeSummary(run: OrchestrationRunView): string {
  const entries = run.route.filter((entry) => entry.role !== 'controller');
  if (entries.length === 0) return '路由未记录';
  return entries.map((entry) => `${roleLabel(entry.role)} ${entry.alias}·${entry.effort}@${entry.node}`).join(' · ');
}

export function cardTallyText(cards: readonly TaskCardView[]): string {
  if (cards.length === 0) return '无任务卡';
  const counts = new Map<CardExecState, number>();
  for (const card of cards) counts.set(card.execState, (counts.get(card.execState) ?? 0) + 1);
  const parts = EXEC_STATE_ORDER.filter((state) => counts.has(state)).map(
    (state) => `${EXEC_STATE_LABEL[state]} ${counts.get(state) ?? 0}`,
  );
  const risky = cards.filter(hasRiskPass).length;
  if (risky > 0) parts.push(`${RISK_PASS_LABEL} ${risky}`);
  return `${cards.length} 张 · ${parts.join(' · ')}`;
}

/* ───────────────────────── 任务卡风险标记（「带风险通过」 · M0-F03） ───────────────────────── */

// M1-F05（M0·F07 R1 m5）：规则本体迁至轻量独立模块 ./riskFlags（零运行时依赖，画布分支可直接引用）；
// 这里原样再导出，既有调用方与测试的导入路径保持兼容。
export { RISK_PASS_LABEL, hasRiskPass, riskFlagItems, riskFlagsOf };
export type { RiskFlagItem } from './riskFlags';

export function outputTally(cards: readonly TaskCardView[]): { total: number; outOfScope: number } {
  let total = 0;
  let outOfScope = 0;
  for (const card of cards) {
    for (const output of card.outputs) {
      total += 1;
      if (!output.inScope) outOfScope += 1;
    }
  }
  return { total, outOfScope };
}

/* ───────────────────────── 审阅轮次 ───────────────────────── */

export interface ReviewRoundGroup {
  round: number;
  reviews: ReviewRoundView[];
}

export function groupReviews(
  reviews: readonly ReviewRoundView[],
  gate: ReviewGate,
  taskCardId?: string,
): ReviewRoundGroup[] {
  const groups = new Map<number, ReviewRoundView[]>();
  for (const review of reviews) {
    if (review.gate !== gate) continue;
    if (taskCardId !== undefined && review.taskCardId !== taskCardId) continue;
    const list = groups.get(review.round) ?? [];
    list.push(review);
    groups.set(review.round, list);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([round, list]) => ({ round, reviews: [...list].sort((a, b) => a.createdAt - b.createdAt) }));
}

/* ───────────────────────── 决策卡（§1.6） ───────────────────────── */

export function sortDecisions(decisions: readonly DecisionView[]): DecisionView[] {
  return [...decisions].sort(
    (a, b) => Number(a.state !== 'pending') - Number(b.state !== 'pending') || b.createdAt - a.createdAt,
  );
}

/* ───────────────────────── 决策处理方回显（DECISION_STALE · ApprovalGuard 操作人） ───────────────────────── */

/** 审批渠道（arr-kernel-api `Channel`，snake_case）的自然中文。 */
export const CHANNEL_LABEL: Readonly<Record<string, string>> = {
  desktop: '桌面端',
  companion_direct: '随行设备（直连）',
  companion_relay: '随行设备（中继）',
  system: '系统',
};

/* ───────────────────────── 双提案对比卡的挂载判定 ───────────────────────── */

/**
 * 是否有可对比的数据（提案步骤或 R1 审阅）。
 *
 * M1-F01：判定留在入口侧的纯函数模块里，OrchestrationTurn 据此决定是否挂载（并预取）懒加载的
 * ProposalCompareCard；若仍从 ProposalCompareCard.tsx 导入，卡片本体会被静态拉回入口包。
 */
export function hasProposalData(run: OrchestrationRunView): boolean {
  return run.steps.some((step) => step.kind === 'proposal') || run.reviews.some((review) => review.gate === 'r1');
}

/** span 排序：queuedAt 升序，同刻按 id（与 TurnList 一致）。 */
export function sortSpans(spans: readonly SpanView[]): SpanView[] {
  return [...spans].sort((a, b) => a.queuedAt - b.queuedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
