/**
 * 预算 v2 仪表（run 级 budgetV2 摘要 + 冻结的 exceededDims）。
 *
 * - 每维（令牌 / 成本）显示百分比进度、已耗 / 上限，并在预警比例（缺省 80%）处画刻度；
 * - 成本以 micros 换算为美元显示，并注明价格表版本；
 * - 成本未知时无论上限状态如何（含「未设上限」「本次不限」）都如实显示「成本未知」，已耗只写「已知部分至少 …」，
 *   绝不把已知小计当作全部花费；
 * - 已解除的维显示「本次不限」；令牌维解除不会连带显示成本维不限（各维独立判定）。
 */

import { useMemo } from 'react';
import type { DecisionView } from '../../ipc/types';
import {
  budgetAmountText,
  budgetStatusText,
  budgetView,
  unlimitedDimsOf,
  type BudgetDimView,
  type BudgetSummary,
} from '../../state/runInsightsModel';
import './runInsights.css';

function DimRow({ dim }: { dim: BudgetDimView }) {
  const classes = ['ri-dim', `is-${dim.status}`, dim.exceeded ? 'is-exceeded' : '', dim.warned ? 'is-warned' : '']
    .filter(Boolean)
    .join(' ');
  return (
    <div
      className={classes}
      data-dim={dim.dim}
      data-status={dim.status}
      data-cost-unknown={dim.costUnknown ? 'true' : undefined}
      data-testid={`ri-budget-${dim.dim}`}
    >
      <div className="ri-dim-head">
        <strong>{dim.label}</strong>
        <span className="ri-dim-value">{budgetAmountText(dim)}</span>
        <span className={dim.exceeded ? 'ri-err' : dim.costUnknown || dim.warned ? 'ri-warn' : 'ri-note'} data-testid={`ri-budget-${dim.dim}-status`}>
          {budgetStatusText(dim)}
        </span>
      </div>
      {dim.percent !== null && (
        <div
          className="ri-bar"
          role="meter"
          aria-label={`${dim.label}预算用量`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={dim.percent}
          aria-valuetext={`${dim.percent}%，预警线 ${dim.warnPercent}%`}
        >
          <div className="ri-bar-fill" style={{ width: `${dim.percent}%` }} />
          <span className="ri-bar-tick" style={{ left: `${dim.warnPercent}%` }} title={`预警线 ${dim.warnPercent}%`} />
        </div>
      )}
    </div>
  );
}

export interface BudgetMeterProps {
  summary: BudgetSummary | null | undefined;
  decisions: readonly DecisionView[];
}

export function BudgetMeter({ summary, decisions }: BudgetMeterProps) {
  const view = useMemo(() => (summary ? budgetView(summary, unlimitedDimsOf(decisions)) : null), [summary, decisions]);
  if (!view) return <p className="ri-muted">本次运行未设置预算上限。</p>;
  return (
    <div className="ri-meter" data-testid="ri-budget">
      {view.dims.map((dim) => (
        <DimRow key={dim.dim} dim={dim} />
      ))}
      <p className="ri-muted" data-testid="ri-pricing-version">
        {view.pricingVersion ? `成本按价格表版本 ${view.pricingVersion} 计算` : '价格表版本未记录'}
      </p>
    </div>
  );
}
