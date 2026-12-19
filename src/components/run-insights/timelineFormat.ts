/**
 * run_events 时间线的显示文案（run-insights 本地映射）。
 *
 * - 事件 kind 的显示名在此给出；未知 kind 显示通用行「未知事件：<kind>」（不崩溃、不丢行）。
 * - 详情只取后端已投影的安全摘要字段（状态、尝试次数、失败类别、模型族名、决策类别 / 选项、令牌计数），
 *   不显示证据正文、账号或设备标识。
 */

import type { OrchestrationState, RunEventView, StepKind } from '../../ipc/types';
import { CHOICE_LABEL, DECISION_KIND_LABEL } from '../chat/decisionMeta';
import {
  FAILURE_CLASS_LABEL,
  FAILURE_SOURCE_LABEL,
  count,
  failureClassOf,
  formatSeconds,
  formatTokens,
  providerLabel,
} from '../../state/runInsightsModel';

export const EVENT_KIND_LABEL: Readonly<Record<string, string>> = {
  'run.imported': '运行已导入',
  'run.started': '运行开始',
  'run.changed': '运行状态变化',
  'run.finished': '运行结束',
  'run.interrupted': '运行中断',
  'run.resumed': '运行恢复',
  'resume.triggered': '已显式触发续跑',
  'step.queued': '步骤排队',
  'step.dispatched': '步骤派发',
  'step.withheld': '步骤暂缓（准入未通过）',
  'step.checkpointed': '步骤检查点',
  'quota.cooled': '额度冷却',
  'quota.cleared': '额度冷却解除',
  'step.completed': '步骤完成',
  'step.failed': '步骤失败',
  'seat.switched': '切换执行席位',
  'step.changed': '步骤状态变化',
  'transition.recorded': '状态迁移',
  'plan.event': '计划事件',
  'step.remote': '远端步骤',
  'step.session_bound': '会话已绑定',
  'decision.opened': '决策卡打开',
  'decision.queued': '决策排队',
  'decision.resolved': '决策已处理',
  'decision.superseded': '决策被替代',
  'usage.recorded': '用量记录',
  'budget.warned': '预算预警',
  'budget.exceeded': '预算超限',
  'budget.raised': '预算已提高',
  'budget.unlimited': '本次不限',
  'verify.started': '验证开始',
  'verify.finished': '验证结束',
  'harvest.recorded': '收割记录',
  'graph.progress': '图进度',
  snapshot: '快照',
};

export function isKnownEventKind(kind: string): boolean {
  return Object.hasOwn(EVENT_KIND_LABEL, kind);
}

export function eventKindLabel(kind: string): string {
  return isKnownEventKind(kind) ? EVENT_KIND_LABEL[kind] : `未知事件：${kind}`;
}

export const ORCH_STATE_LABEL: Readonly<Record<OrchestrationState, string>> = {
  planning: '规划中',
  assign_tasks: '签发任务卡',
  execution: '执行中',
  awaiting_decision: '等你拍板',
  reporting: '汇报中',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
};

export const STEP_KIND_LABEL: Readonly<Record<StepKind, string>> = {
  triage_review: '分级审阅',
  proposal: '提案',
  r1_review: '方案评审',
  synthesis: '综合',
  r2_review: '任务卡评审',
  card_revision: '任务卡修订',
  execution: '执行',
  r3_review: '交付审查',
  summary: '汇报',
};

/** ISO 时间（超出 Date 可表示范围时为 undefined，不抛错）。 */
export function isoTime(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function stateText(value: unknown): string | null {
  return typeof value === 'string' && Object.hasOwn(ORCH_STATE_LABEL, value) ? ORCH_STATE_LABEL[value as OrchestrationState] : null;
}

function labelOf<T extends string>(table: Readonly<Record<T, string>>, value: unknown): string | null {
  return typeof value === 'string' && Object.hasOwn(table, value) ? table[value as T] : null;
}

/** 单行详情（只取安全摘要字段）；没有可显示的字段时为 null。 */
export function eventDetail(event: RunEventView): string | null {
  const { kind, summary } = event;
  const parts: string[] = [];
  if (kind.startsWith('run.')) {
    const state = stateText(summary.state);
    if (state) parts.push(state);
  }
  if (kind === 'seat.switched') {
    const from = providerLabel(summary.fromProvider) ?? '未记录';
    const to = providerLabel(summary.toProvider) ?? '未记录';
    parts.push(`${from} → ${to}`);
    const latency = count(summary.latency_ms);
    if (latency !== null) parts.push(`用时 ${formatSeconds(latency)}`);
  }
  if (kind === 'step.failed') {
    const failure = failureClassOf(summary.failure_class);
    if (failure) parts.push(`原因：${FAILURE_CLASS_LABEL[failure]}（${FAILURE_SOURCE_LABEL}）`);
  }
  if (kind.startsWith('step.')) {
    const attempt = count(summary.attempt);
    if (attempt !== null && attempt > 0) parts.push(`第 ${attempt} 次尝试`);
  }
  if (kind.startsWith('decision.')) {
    const decisionKind = labelOf(DECISION_KIND_LABEL, summary.kind);
    const choice = labelOf(CHOICE_LABEL, summary.choice);
    if (decisionKind) parts.push(decisionKind);
    if (choice) parts.push(`选择：${choice}`);
  }
  if (kind.startsWith('budget.')) {
    const used = count(summary.consumedTokens) ?? count(summary.consumed);
    const max = count(summary.maxTokens);
    if (used !== null) parts.push(max !== null && max > 0 ? `令牌 ${formatTokens(used)} / ${formatTokens(max)}` : `令牌 ${formatTokens(used)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}
