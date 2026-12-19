/**
 * race · 竞速配置表单字段（手动发起与定时竞速编辑共用）：任务描述、参考文件、2–4 个席位模型、预算。
 * 只负责受控输入，不做提交；校验与构造见 raceShared.buildSpec。
 */

import { useId } from 'react';
import { MAX_SEATS, MIN_SEATS, type BudgetDraft, type SpecDraft } from './raceShared';

export function BudgetFields({
  legend,
  value,
  disabled,
  onChange,
}: {
  legend: string;
  value: BudgetDraft;
  disabled: boolean;
  onChange: (next: BudgetDraft) => void;
}) {
  return (
    <fieldset className="rc-fieldset rc-budget">
      <legend>{legend}</legend>
      <label className="rc-field">
        <span>令牌上限</span>
        <input
          inputMode="numeric"
          value={value.maxTokens}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, maxTokens: event.target.value })}
        />
      </label>
      <label className="rc-field">
        <span>费用上限（美元）</span>
        <input
          inputMode="decimal"
          value={value.maxCostUsd}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, maxCostUsd: event.target.value })}
        />
      </label>
      <label className="rc-field">
        <span>提醒比例（%）</span>
        <input
          inputMode="numeric"
          value={value.warnPercent}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, warnPercent: event.target.value })}
        />
      </label>
    </fieldset>
  );
}

export function RaceSpecFields({
  value,
  disabled,
  onChange,
}: {
  value: SpecDraft;
  disabled: boolean;
  onChange: (next: SpecDraft) => void;
}) {
  const promptId = useId();
  const refsId = useId();
  const setSeat = (index: number, model: string): void => {
    onChange({ ...value, seats: value.seats.map((seat, i) => (i === index ? model : seat)) });
  };
  return (
    <div className="rc-spec">
      <label className="rc-field" htmlFor={promptId}>
        <span>任务描述</span>
      </label>
      <textarea
        id={promptId}
        rows={3}
        value={value.prompt}
        disabled={disabled}
        onChange={(event) => onChange({ ...value, prompt: event.target.value })}
      />
      <label className="rc-field" htmlFor={refsId}>
        <span>参考文件（可选，每行或逗号分隔一个路径）</span>
      </label>
      <textarea
        id={refsId}
        rows={2}
        value={value.refs}
        disabled={disabled}
        onChange={(event) => onChange({ ...value, refs: event.target.value })}
      />
      <fieldset className="rc-fieldset">
        <legend>
          参赛席位（{MIN_SEATS}–{MAX_SEATS} 个）
        </legend>
        {value.seats.map((model, index) => (
          <div className="rc-seat" key={index}>
            <label className="rc-field">
              <span>席位 {index + 1} 模型</span>
              <input value={model} disabled={disabled} onChange={(event) => setSeat(index, event.target.value)} />
            </label>
            {value.seats.length > MIN_SEATS && (
              <button
                type="button"
                className="btn-subtle btn-sm"
                disabled={disabled}
                aria-label={`移除席位 ${index + 1}`}
                onClick={() => onChange({ ...value, seats: value.seats.filter((_, i) => i !== index) })}
              >
                移除
              </button>
            )}
          </div>
        ))}
        {value.seats.length < MAX_SEATS && (
          <button
            type="button"
            className="btn-subtle btn-sm"
            disabled={disabled}
            onClick={() => onChange({ ...value, seats: [...value.seats, ''] })}
          >
            添加席位
          </button>
        )}
      </fieldset>
      <BudgetFields
        legend="单次竞速预算"
        value={value.budget}
        disabled={disabled}
        onChange={(budget) => onChange({ ...value, budget })}
      />
      <p className="np-hint">对抗测试暂不可用，竞速只按各席位自身的验证结果比较。</p>
    </div>
  );
}
