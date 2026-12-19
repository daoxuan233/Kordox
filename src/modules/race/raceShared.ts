/**
 * race · 模块内共用的纯函数：错误文案、星期掩码、时间窗、预算与竞速配置草稿的校验与换算。
 *
 * 星期掩码：bit0 = 周一 … bit6 = 周日（与后端日程计算一致）。费用以 micros 存储、以美元录入与展示。
 */

import { toAppError } from '../../ipc/errors';
import type { RaceScheduleView, RaceSpecDto } from '../../ipc/types';
import { describeError } from '../../components/common/errorCatalog';

export type BudgetLimits = RaceSpecDto['budget'];
export type RaceRefreshRow = RaceScheduleView['refresh'][number];

export function errorText(error: unknown): string {
  const { title, body } = describeError(toAppError(error));
  return body ? `${title}：${body}` : title;
}

export const DAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'] as const;

export function daysText(mask: number): string {
  const days = DAY_LABELS.filter((_, index) => (mask & (1 << index)) !== 0);
  if (days.length === 7) return '每天';
  if (days.length === 0) return '未选择日期';
  return `每周${days.join('、')}`;
}

export function minutesToTime(minutes: number): string {
  const safe = Math.min(Math.max(Math.trunc(minutes), 0), 1439);
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}

export function timeToMinutes(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function formatTime(ms: number | null): string {
  if (ms === null) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

export function percentText(permille: number): string {
  return `${(permille / 10).toFixed(1)}%`;
}

export interface BudgetDraft {
  maxTokens: string;
  maxCostUsd: string;
  warnPercent: string;
}

export const DEFAULT_BUDGET: BudgetDraft = { maxTokens: '200000', maxCostUsd: '5', warnPercent: '80' };

export function budgetToDraft(budget: BudgetLimits): BudgetDraft {
  return {
    maxTokens: String(budget.maxTokens),
    maxCostUsd: String(budget.maxCostMicros / 1_000_000),
    warnPercent: String(Math.round(budget.warnRatio * 10_000) / 100),
  };
}

export function budgetText(budget: BudgetLimits): string {
  return `令牌上限 ${budget.maxTokens.toLocaleString('zh-CN')} · 费用上限 $${(budget.maxCostMicros / 1_000_000).toFixed(2)} · 用到 ${Math.round(budget.warnRatio * 100)}% 时提醒`;
}

export function buildBudget(draft: BudgetDraft, what: string): { budget: BudgetLimits } | { error: string } {
  const maxTokens = Number(draft.maxTokens);
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) return { error: `${what}：令牌上限须为正整数。` };
  const cost = Number(draft.maxCostUsd);
  const maxCostMicros = Math.round(cost * 1_000_000);
  if (draft.maxCostUsd.trim() === '' || !Number.isFinite(cost) || cost < 0 || !Number.isSafeInteger(maxCostMicros)) {
    return { error: `${what}：费用上限须为不小于 0 的金额。` };
  }
  const warn = Number(draft.warnPercent);
  if (draft.warnPercent.trim() === '' || !Number.isFinite(warn) || warn < 0 || warn > 100) {
    return { error: `${what}：提醒比例须在 0 到 100 之间。` };
  }
  return { budget: { v: 2, maxTokens, maxCostMicros, warnRatio: Math.round((warn / 100) * 1_000_000) / 1_000_000 } };
}

export interface SpecDraft {
  prompt: string;
  refs: string;
  seats: string[];
  budget: BudgetDraft;
}

export const MIN_SEATS = 2;
export const MAX_SEATS = 4;

export function emptySpecDraft(): SpecDraft {
  return { prompt: '', refs: '', seats: ['', ''], budget: { ...DEFAULT_BUDGET } };
}

export function specToDraft(spec: RaceSpecDto): SpecDraft {
  return {
    prompt: spec.prompt,
    refs: spec.refs.join('\n'),
    seats: spec.seats.map((seat) => seat.model),
    budget: budgetToDraft(spec.budget),
  };
}

/** 校验并构造竞速配置；对抗测试当前不可用，固定关闭。 */
export function buildSpec(projectId: string, draft: SpecDraft): { spec: RaceSpecDto } | { error: string } {
  const prompt = draft.prompt.trim();
  if (!prompt) return { error: '请填写竞速任务描述。' };
  const models = draft.seats.map((model) => model.trim());
  if (models.length < MIN_SEATS || models.length > MAX_SEATS || models.some((model) => !model)) {
    return { error: `请为 ${MIN_SEATS}–${MAX_SEATS} 个席位各填写一个模型。` };
  }
  const budget = buildBudget(draft.budget, '单次竞速预算');
  if ('error' in budget) return budget;
  const refs = draft.refs
    .split(/[\n,，]/)
    .map((ref) => ref.trim())
    .filter(Boolean);
  return {
    spec: {
      projectId,
      prompt,
      refs,
      seats: models.map((model, index) => ({ seatId: `seat-${index + 1}`, model })),
      budget: budget.budget,
      adversarial: { enabled: false, testsDir: '' },
    },
  };
}

export const SCHEDULE_STATE_LABEL: Readonly<Record<RaceScheduleView['state'], string>> = {
  draft: '草稿',
  active: '生效中',
  paused: '已暂停',
  retired: '已停用',
};

export function consentText(schedule: Pick<RaceScheduleView, 'consentedDigest' | 'scheduleDigest'>): string {
  if (schedule.consentedDigest === null) return '尚未同意';
  return schedule.consentedDigest === schedule.scheduleDigest ? '已同意当前配置' : '配置已修改，需要重新同意';
}
