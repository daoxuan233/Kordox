/**
 * 任务卡风险标记（「带风险通过」 · M0-F03）的纯函数与文案——轻量独立模块（M1-F05 · M0·F07 R1 m5）。
 *
 * - `TaskCardView.riskFlags`（= `risk_flags_json`）非空即「带风险通过」；已知标记映射为自然中文标题与说明，
 *   未收录的标记合并为「其他风险标记」，界面不暴露内部编码。
 * - 本模块只依赖类型（零运行时依赖），可被入口（orchMeta 兼容再导出）、任务卡 / 决策卡与画布分支（canvasModel、
 *   DagBoard 经 RiskPassBadge）共同引用，而不会把 TaskFlowCard 及其沙箱预览 / 合入依赖带入画布 chunk。
 */

import type { TaskCardView } from '../../ipc/types';

export const RISK_PASS_LABEL = '带风险通过';

export interface RiskFlagItem {
  /** 已知标记为规整后的标记值；未收录标记合并为 'other'。 */
  key: string;
  label: string;
  detail: string;
  known: boolean;
}

const REVIEW_RISK_COPY = {
  label: '评审轮次用尽后带风险放行',
  detail: '审阅退回轮次已用尽仍未通过，按评审门禁的「带风险放行」策略（或你在决策卡中的采纳）放行，放行记录已写入审计。',
} as const;

/** 已知风险标记（unified-plan §2.2.2 `risk_flags_json`；别名与常见写法一并收录）。 */
const RISK_FLAG_COPY: Readonly<Record<string, { label: string; detail: string }>> = {
  review_risk_accepted: REVIEW_RISK_COPY,
  exhausted_accept_with_risk: REVIEW_RISK_COPY,
  accept_with_risk: REVIEW_RISK_COPY,
  blocking_ignored: {
    label: '已连带忽略阻塞级问题',
    detail: '放行时审阅仍有阻塞级问题，按风险确认中的「连带忽略阻塞级问题」一并放行。',
  },
  out_of_scope_forced: {
    label: '越界产出经确认合入',
    detail: '合入时包含写范围之外的文件，经你二次确认后写入目标工作树。',
  },
  unverified: {
    label: '产出未经验证',
    detail: '该任务卡的产出没有经过验证步骤即被采纳，请人工复核。',
  },
  direct_write: {
    label: '直接写入工作区',
    detail: '该任务卡未经隔离沙箱，直接写入了项目工作区。',
  },
};

/** 规整 riskFlags：只取非空字符串，去首尾空白、去重，保持后端顺序；字段缺失（旧版本快照）视为空。 */
export function riskFlagsOf(card: Pick<TaskCardView, 'riskFlags'> | null | undefined): string[] {
  const out: string[] = [];
  for (const raw of card?.riskFlags ?? []) {
    if (typeof raw !== 'string') continue;
    const flag = raw.trim();
    if (flag !== '' && !out.includes(flag)) out.push(flag);
  }
  return out;
}

/** riskFlags 非空即「带风险通过」。 */
export function hasRiskPass(card: Pick<TaskCardView, 'riskFlags'> | null | undefined): boolean {
  return riskFlagsOf(card).length > 0;
}

/** 风险标记 → 自然中文条目；同义标记只出一条；未收录的标记合并为一条「其他风险标记」（不暴露内部编码）。 */
export function riskFlagItems(flags: readonly string[]): RiskFlagItem[] {
  const items: RiskFlagItem[] = [];
  const labels = new Set<string>();
  let unknown = 0;
  for (const flag of flags) {
    const key = flag.trim().toLowerCase();
    const copy = Object.hasOwn(RISK_FLAG_COPY, key) ? RISK_FLAG_COPY[key] : null;
    if (!copy) {
      if (key !== '') unknown += 1;
      continue;
    }
    if (labels.has(copy.label)) continue;
    labels.add(copy.label);
    items.push({ key, label: copy.label, detail: copy.detail, known: true });
  }
  if (unknown > 0) {
    items.push({
      key: 'other',
      label: unknown > 1 ? `其他风险标记 ${unknown} 项` : '其他风险标记',
      detail: '编排器记录了尚未收录说明的风险标记，请在审计记录中查看详情并人工复核。',
      known: false,
    });
  }
  return items;
}
