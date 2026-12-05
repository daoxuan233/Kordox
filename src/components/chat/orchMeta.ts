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
 */

import { isTerminalOrchestrationState } from '../../ipc/types';
import type {
  CardExecState,
  DecisionChoiceKind,
  DecisionKind,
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
  reviewing: 'R3 审查中',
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
  'running',
  'pending',
  'failed',
  'cancelled',
  'not_run',
];

export function execStateTone(state: CardExecState): BadgeTone {
  switch (state) {
    case 'passed':
    case 'accepted':
      return 'ok';
    case 'running':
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

export const DECISION_KIND_LABEL: Readonly<Record<DecisionKind, string>> = {
  d4_plan_dispute: 'D4 方案分歧',
  d4_taskcard_dispute: 'D4 任务卡分歧',
  r3_fuse: 'R3 熔断',
  step_failure: '步骤失败',
  plan_invalid: '输出契约无效',
  app_restarted: '应用重启',
};

/** 回执兜底文案（options 中找不到所选项时使用；渲染选项本身一律用后端 label，不自造）。 */
export const CHOICE_LABEL: Readonly<Record<DecisionChoiceKind, string>> = {
  synthesize_with_dispute: '综合并逐条标注分歧',
  adopt_claude: '采纳 Claude 提案',
  adopt_gemini: '采纳 Gemini 提案',
  force_dispatch: '按当前卡强制派发',
  revise_once: '追加 1 轮 R2 修订',
  authorize_extra_round: '授权追加 1 轮 R3',
  accept_current: '采纳当前产出（保留在沙箱）',
  replan: '重新规划',
  retry_step: '重试该步骤（新建 span）',
  resume: '恢复中断的步骤（新建 span）',
  stop: '停止编排',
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
  if (!review.master) return '总闸关 · R1 / R2 / R3 已短路 · 保留 Gemini 独立提案';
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
      return `并行 Planning：Claude（${node}）+ Gemini 独立提案…`;
    }
    case 'r1_review':
      return `R1 互审 第 ${step.round}/${Math.max(REVIEW_MAX_ROUNDS, step.round)} 轮：Claude ⇄ Gemini…`;
    case 'synthesis':
      return 'Claude 综合双提案并签发任务卡…';
    case 'r2_review':
      return `Gemini R2 审阅任务卡 第 ${step.round}/${Math.max(REVIEW_MAX_ROUNDS, step.round)} 轮…`;
    case 'card_revision':
      return `Claude 修订被退回的任务卡${suffix}…`;
    case 'execution': {
      const limit = card ? Math.max(cardExecLimit(run, card), step.attempt) : null;
      return `Codex 沙箱执行${suffix} · attempt ${step.attempt}${limit === null ? '' : `/${limit}`}…`;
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
  return `${cards.length} 张 · ${parts.join(' · ')}`;
}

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

export function severityCounts(reviews: readonly ReviewRoundView[]): Record<ReviewSeverity, number> {
  const counts: Record<ReviewSeverity, number> = { blocking: 0, major: 0, minor: 0 };
  for (const review of reviews) for (const point of review.points) counts[point.severity] += 1;
  return counts;
}

/* ───────────────────────── 决策卡（§1.6） ───────────────────────── */

export function sortDecisions(decisions: readonly DecisionView[]): DecisionView[] {
  return [...decisions].sort(
    (a, b) => Number(a.state !== 'pending') - Number(b.state !== 'pending') || b.createdAt - a.createdAt,
  );
}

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

/** BRIDGE_CONFIRM_REQUIRED 失败卡：只说明「请在 sync-console 处理后重试该步骤」，不出现任何 --confirm 操作（C-14）。 */
export function isConfirmRequiredDecision(decision: DecisionView, anchor: SpanView | null): boolean {
  if (decision.kind !== 'step_failure' && decision.kind !== 'app_restarted') return false;
  return anchor?.errorCode === 'BRIDGE_CONFIRM_REQUIRED' || decision.context.includes('BRIDGE_CONFIRM_REQUIRED');
}

/** Q-M2-07：远端步骤且已有 remote_task_id 或结果不明时，重试 / 恢复须先勾选「已在 sync-console 核对旧任务」。 */
export function needsRemoteCheck(choice: DecisionChoiceKind, anchor: SpanView | null): boolean {
  if (choice !== 'retry_step' && choice !== 'resume') return false;
  if (!anchor || anchor.runner !== 'mac-bridge') return false;
  return anchor.remoteTaskId !== null || anchor.errorCode === 'BRIDGE_RESULT_UNKNOWN' || anchor.remoteState === 'unknown';
}

/** 防止后端误下发远端确认参数或合并操作（C-14 / C-15）。 */
export function isBlockedBridgeActionLabel(label: string): boolean {
  return /--confirm|\btasks\s+merge\b/i.test(label);
}

/* ───────────────────────── 批注（按 Unicode 码点计数，§0.7） ───────────────────────── */

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function clipCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}

/* ───────────────────────── 提案结构（arrangement-plan/v1，§1.9） ───────────────────────── */

export interface PlanDraftCard {
  key: string;
  title: string;
  goal: string | null;
}

export interface PlanDoc {
  summary: string | null;
  approach: string[];
  risks: string[];
  openQuestions: string[];
  taskCards: PlanDraftCard[];
}

/** 围栏块大小上限（与后端 schema.rs 一致：≤ 64 KiB）。 */
export const PLAN_BLOCK_MAX_CHARS = 64 * 1024;
const PLAN_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*json[ \t]+arrangement-plan\/v1[ \t]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function textList(value: unknown, max = 40): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
    .slice(0, max);
}

function isClosingFence(line: string, fence: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) return false;
  const mark = fence[0];
  for (const ch of trimmed) if (ch !== mark) return false;
  return true;
}

/** 取最后一个完整的 `json arrangement-plan/v1` 围栏块并宽容解析；任何异常返回 null（不猜测）。 */
export function parsePlanBlock(text: string | null | undefined): PlanDoc | null {
  if (typeof text !== 'string' || text === '') return null;
  const lines = text.split(/\r?\n/);
  let last: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const open = PLAN_OPEN_RE.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    const body: string[] = [];
    let j = i + 1;
    let closed = false;
    for (; j < lines.length; j += 1) {
      if (isClosingFence(lines[j], fence)) {
        closed = true;
        break;
      }
      body.push(lines[j]);
    }
    if (!closed) break;
    last = body.join('\n');
    i = j;
  }
  if (last === null || last.length > PLAN_BLOCK_MAX_CHARS) return null;
  let data: unknown;
  try {
    data = JSON.parse(last);
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;
  const cards = Array.isArray(data.taskCards)
    ? data.taskCards
        .filter(isRecord)
        .slice(0, 12)
        .map((card) => ({ key: textField(card.key) ?? '', title: textField(card.title) ?? '', goal: textField(card.goal) }))
        .filter((card) => card.key !== '' || card.title !== '')
    : [];
  return {
    summary: textField(data.summary),
    approach: textList(data.approach),
    risks: textList(data.risks),
    openQuestions: textList(data.openQuestions),
    taskCards: cards,
  };
}

export type ApproachSource = 'claude' | 'gemini' | 'both' | 'fused';

function normalizePoint(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 综合要点的来源标注：与 Claude / Gemini 提案要点逐字一致 → 采纳；两者都有 → 共识；都没有 → 融合新增。 */
export function tagApproach(
  items: readonly string[],
  claude: readonly string[],
  gemini: readonly string[],
): { text: string; source: ApproachSource }[] {
  const fromClaude = new Set(claude.map(normalizePoint));
  const fromGemini = new Set(gemini.map(normalizePoint));
  return items.map((text) => {
    const key = normalizePoint(text);
    const c = fromClaude.has(key);
    const g = fromGemini.has(key);
    return { text, source: c && g ? 'both' : c ? 'claude' : g ? 'gemini' : 'fused' };
  });
}

export const APPROACH_SOURCE_LABEL: Readonly<Record<ApproachSource, string>> = {
  claude: '采纳 Claude',
  gemini: '采纳 Gemini',
  both: '双方共识',
  fused: '融合新增',
};

/** span 排序：queuedAt 升序，同刻按 id（与 TurnList 一致）。 */
export function sortSpans(spans: readonly SpanView[]): SpanView[] {
  return [...spans].sort((a, b) => a.queuedAt - b.queuedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
