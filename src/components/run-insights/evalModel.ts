/**
 * `eval_report_read` 返回的本地 Eval 摘要（A / B 对照）的只读类型守卫与展示模型。
 *
 * 报告视图显示通过率、评审轮次、决策数、令牌、成本与耗时；未识别的事件 / 行与更新版本事件不计入指标，
 * 这里只如实列出它们的数量。不扩展后端类型、不写入任何数据。
 */

import type { EvalMetrics, EvalReportView } from '../../ipc/types';
import { formatSeconds, formatTokens, formatUsdMicros } from '../../state/runInsightsModel';

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isCountMap(value: unknown): value is Record<string, number> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isCount);
}

/** EvalMetrics 形状守卫：计数为非负安全整数，通过率为 [0, 1] 或 null，耗时为非负整数或 null。 */
export function isEvalMetrics(value: unknown): value is EvalMetrics {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  const passRate = m.passRate;
  return (
    typeof m.engineKnown === 'boolean' &&
    (passRate === null || (typeof passRate === 'number' && Number.isFinite(passRate) && passRate >= 0 && passRate <= 1)) &&
    [m.completedRuns, m.passedRuns, m.reviewRounds, m.decisions, m.usageEvents, m.inputTokens, m.outputTokens, m.totalTokens, m.costMicros, m.newerSchemaEvents].every(isCount) &&
    (m.elapsedMs === null || isCount(m.elapsedMs)) &&
    isCountMap(m.eventKinds) &&
    isCountMap(m.unknownEventKinds) &&
    isCountMap(m.unknownRowTypes)
  );
}

export function isEvalReport(value: unknown): value is EvalReportView {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const report = value as Record<string, unknown>;
  return (
    typeof report.reportId === 'string' &&
    (report.comparisonSetVersion === null || typeof report.comparisonSetVersion === 'string') &&
    isEvalMetrics(report.a) &&
    (report.b === null || isEvalMetrics(report.b))
  );
}

export interface EvalRow {
  key: string;
  label: string;
  a: string;
  b: string | null;
  /** B − A；任一侧缺失或不可比时为 null。 */
  delta: string | null;
}

function signed(value: number, format: (n: number) => string): string {
  if (value === 0) return '持平';
  return `${value > 0 ? '+' : '−'}${format(Math.abs(value))}`;
}

function passRateText(m: EvalMetrics): string {
  if (m.passRate === null) return '无已识别的终局结果';
  return `${(m.passRate * 100).toFixed(1)}%（${m.passedRuns}/${m.completedRuns}）`;
}

interface MetricSpec {
  key: string;
  label: string;
  text: (m: EvalMetrics) => string;
  value: (m: EvalMetrics) => number | null;
  delta: (n: number) => string;
}

const METRICS: readonly MetricSpec[] = [
  {
    key: 'passRate',
    label: '通过率',
    text: passRateText,
    value: (m) => m.passRate,
    delta: (n) => `${(n * 100).toFixed(1)} 个百分点`,
  },
  { key: 'reviewRounds', label: '评审轮次', text: (m) => formatTokens(m.reviewRounds), value: (m) => m.reviewRounds, delta: formatTokens },
  { key: 'decisions', label: '决策数', text: (m) => formatTokens(m.decisions), value: (m) => m.decisions, delta: formatTokens },
  { key: 'inputTokens', label: '输入令牌', text: (m) => formatTokens(m.inputTokens), value: (m) => m.inputTokens, delta: formatTokens },
  { key: 'outputTokens', label: '输出令牌', text: (m) => formatTokens(m.outputTokens), value: (m) => m.outputTokens, delta: formatTokens },
  { key: 'totalTokens', label: '总令牌', text: (m) => formatTokens(m.totalTokens), value: (m) => m.totalTokens, delta: formatTokens },
  { key: 'cost', label: '成本', text: (m) => formatUsdMicros(m.costMicros), value: (m) => m.costMicros, delta: formatUsdMicros },
  {
    key: 'elapsed',
    label: '耗时',
    text: (m) => (m.elapsedMs === null ? '未上报' : formatSeconds(m.elapsedMs)),
    value: (m) => m.elapsedMs,
    delta: formatSeconds,
  },
];

export function evalRows(report: EvalReportView): EvalRow[] {
  return METRICS.map((spec) => {
    const a = spec.value(report.a);
    const b = report.b ? spec.value(report.b) : null;
    return {
      key: spec.key,
      label: spec.label,
      a: spec.text(report.a),
      b: report.b ? spec.text(report.b) : null,
      delta: a !== null && b !== null ? signed(b - a, spec.delta) : null,
    };
  });
}

function total(map: Record<string, number>): number {
  return Object.values(map).reduce((sum, n) => sum + n, 0);
}

/** 一侧结果的可信度说明：引擎未知、未识别事件 / 行、更新版本事件（均不计入指标）。 */
export function evalNotes(m: EvalMetrics): string[] {
  const notes: string[] = [];
  if (!m.engineKnown) notes.push('引擎未知：指标仅供参考');
  const unknownEvents = total(m.unknownEventKinds);
  if (unknownEvents > 0) notes.push(`${formatTokens(unknownEvents)} 条未识别事件未计入指标`);
  const unknownRows = total(m.unknownRowTypes);
  if (unknownRows > 0) notes.push(`${formatTokens(unknownRows)} 行未识别记录未计入指标`);
  if (m.newerSchemaEvents > 0) notes.push(`${formatTokens(m.newerSchemaEvents)} 条更新版本事件未计入指标`);
  return notes;
}
