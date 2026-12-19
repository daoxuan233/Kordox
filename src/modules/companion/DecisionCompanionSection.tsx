/**
 * M2-F02 · 'decision-card.section'：决策卡的手机远程补充信息（V-06 桌面；RQ-8 = A；UI-5；F-10）。
 *
 * - 跨端成功回执：只读宿主 ctx.stale（M1-F05·FIX 已按九字段形状校验、原样透传的 DecisionStaleDetail；
 *   ORCH_INVALID_TRANSITION 与形状不符时为 null）。仅当 `state === 'resolved'` 且 actorChannel / resolvedAt / choice
 *   均非空（真实胜者）才渲染 role="status" 的成功回执「已在 {设备名}（LAN / Tailnet / 中继）于 HH:mm 处理」，吊销设备附
 *   「已吊销」；superseded / pending / missing 或 null 一律不渲染，不编造设备名或路径，不再二次解析 AppError。
 * - 选项档位徽标：只取服务端选项描述符上的档位（t0–t3，文字 + 颜色双编码）；描述符没有档位就不渲染，前端不推断。
 * - 预算条：只取服务端 budget_json 投影 `{consumed, maxTokens}`（与 budget.warn / budget.exceeded 摘要同名字段）；
 *   `< 80%` 中性、`≥ 80%` 琥珀、`≥ 100%` 红，颜色只用设计令牌；缺失或非法即不渲染。`budget_exceeded` 决策另以卡形说明
 *   「提高预算」须经服务端二次确认（文案取 decisionMeta / CONFIRM_REASON_COPY）。
 * - K1 证据徽章：字段非空才渲染，绝不展示示意数据（F-10）。
 * - 桌面 DecisionView / DecisionOption 当前未投影档位描述符、budget_json 与 K1 字段：这三块在服务端下发前恒不渲染。
 */

import { CircleCheck } from 'lucide-react';
import { Icon } from '../../components/Icon';
import { CHANNEL_LABEL } from '../../components/chat/orchMeta';
import { CHOICE_LABEL, DECISION_KIND_LABEL, decisionOptionLabel } from '../../components/chat/decisionMeta';
import {
  CONFIRM_REASON_COPY,
  CONFIRM_TIER_HINT,
  CONFIRM_TIER_LABEL,
  isConfirmTier,
  type ConfirmTier,
} from '../../components/common/confirmationCopy';
import type { DecisionStaleDetail } from '../../ipc/bindings/DecisionStaleDetail';
import type { DecisionChoiceKind, DecisionOption, DecisionView } from '../../ipc/types';
import type { UiExtensionProps } from '../../kernel/extensions';
import type { DecisionCardSectionContext } from '../../kernel/slotContexts';

/* ───────────────────────── 跨端成功回执（RQ-8 = A） ───────────────────────── */

const PATH_LABEL: Readonly<Partial<Record<NonNullable<DecisionStaleDetail['actorPath']>, string>>> = {
  lan: 'LAN',
  tailnet: 'Tailnet',
  relay: '中继',
};

export interface StaleReceipt {
  /** 回执正文：「已在 {设备名}（路径）于 HH:mm 处理」。 */
  readonly text: string;
  readonly iso: string;
  readonly revoked: boolean;
  /** 胜出的选择（选项显示文案；找不到选项时用固定兜底文案或服务端原值）。 */
  readonly choice: string;
}

const pad = (value: number): string => String(value).padStart(2, '0');

/** 本地时间 HH:mm；非法时间返回 null。 */
export function receiptClock(ms: number): string | null {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? `${pad(date.getHours())}:${pad(date.getMinutes())}` : null;
}

const text = (value: string | null): string | null => (value !== null && value.trim() !== '' ? value.trim() : null);

/**
 * 成功回执：仅 `state === 'resolved'` 且 actorChannel / resolvedAt / choice 均非空时返回回执，其余（含 null）返回 null。
 * 设备名只取服务端字段：actorDeviceName → actorDeviceId → 渠道名；路径只在 LAN / Tailnet / 中继时出现。
 */
export function staleReceipt(stale: DecisionStaleDetail | null, decision: Pick<DecisionView, 'kind' | 'options'>): StaleReceipt | null {
  if (stale === null || stale.state !== 'resolved') return null;
  const { actorChannel, resolvedAt } = stale;
  const choice = text(stale.choice);
  if (actorChannel === null || resolvedAt === null || choice === null) return null;
  const clock = receiptClock(resolvedAt);
  if (clock === null) return null;
  const deviceId = text(stale.actorDeviceId);
  const device = text(stale.actorDeviceName) ?? (deviceId ? `设备 ${deviceId}` : CHANNEL_LABEL[actorChannel] ?? actorChannel);
  const path = stale.actorPath === null ? undefined : PATH_LABEL[stale.actorPath];
  const option = decision.options.find((item) => item.choice === choice);
  return {
    text: `已在 ${device}${path ? `（${path}）` : ' '}于 ${clock} 处理`,
    iso: new Date(resolvedAt).toISOString(),
    revoked: stale.actorDeviceRevoked,
    choice: option ? decisionOptionLabel(decision.kind, option) : (CHOICE_LABEL[choice as DecisionChoiceKind] ?? choice),
  };
}

/* ───────────────────────── 选项档位（服务端描述符） ───────────────────────── */

const TIER_TONE: Readonly<Record<ConfirmTier, string>> = { t0: '', t1: 'ok', t2: 'warn', t3: 'err' };
const TIER_WORD: Readonly<Record<ConfirmTier, string>> = { t0: '只读', t1: '常规', t2: '敏感', t3: '高风险' };

/** 服务端选项描述符上的档位（严格匹配 t0–t3）；没有或不合法时为 null（不推断）。 */
export function optionTier(option: DecisionOption): ConfirmTier | null {
  const tier = (option as DecisionOption & { readonly tier?: unknown }).tier;
  return isConfirmTier(tier) ? tier : null;
}

/* ───────────────────────── 预算（budget_json 投影） ───────────────────────── */

export interface BudgetUsage {
  readonly consumed: number;
  readonly maxTokens: number;
}

export type BudgetLevel = 'normal' | 'warn' | 'over';

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 预算投影 `{consumed, maxTokens}`：两者为非负安全整数且 maxTokens > 0 才有效，否则 null（不渲染预算条）。 */
export function readBudget(value: unknown): BudgetUsage | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { consumed, maxTokens } = value as Readonly<Record<string, unknown>>;
  return isCount(consumed) && isCount(maxTokens) && maxTokens > 0 ? { consumed, maxTokens } : null;
}

/** `< 80%` normal、`≥ 80%` warn、`≥ 100%` over（整数比较，无浮点误差）。 */
export function budgetLevel({ consumed, maxTokens }: BudgetUsage): BudgetLevel {
  if (consumed >= maxTokens) return 'over';
  return consumed * 5 >= maxTokens * 4 ? 'warn' : 'normal';
}

const BUDGET_TONE: Readonly<Record<BudgetLevel, { word: string; badge: string; fill: string }>> = {
  normal: { word: '预算正常', badge: '', fill: 'var(--text-muted)' },
  warn: { word: '已达 80% 提醒线', badge: 'warn', fill: 'var(--st-warn)' },
  over: { word: '已超出预算', badge: 'err', fill: 'var(--st-err)' },
};

function BudgetBar({ budget }: { budget: BudgetUsage }) {
  const level = budgetLevel(budget);
  const tone = BUDGET_TONE[level];
  const percent = Math.floor((budget.consumed * 100) / budget.maxTokens);
  const usage = `已用 ${budget.consumed.toLocaleString('en-US')} / ${budget.maxTokens.toLocaleString('en-US')}（${percent}%）`;
  return (
    <div className="dc-companion-budget" data-testid="dc-companion-budget" data-level={level}>
      <p className="remedy-note">
        <span className={`pill-badge ${tone.badge}`.trim()}>{tone.word}</span> 运行预算 {usage}
      </p>
      <div
        role="progressbar"
        aria-label="运行预算用量"
        aria-valuemin={0}
        aria-valuemax={budget.maxTokens}
        aria-valuenow={Math.min(budget.consumed, budget.maxTokens)}
        aria-valuetext={`${tone.word}，${usage}`}
        style={{ height: 6, borderRadius: 999, background: 'var(--bg-subtle)', overflow: 'hidden' }}
      >
        <div style={{ width: `${Math.min(percent, 100)}%`, height: '100%', background: tone.fill }} />
      </div>
    </div>
  );
}

/* ───────────────────────── K1 证据（F-10） ───────────────────────── */

/** K1 字段：非空对象或非空数组才算「有值」。 */
function hasEvidence(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === 'object' && value !== null && Object.keys(value).length > 0;
}

/* ───────────────────────── 组件 ───────────────────────── */

type DecisionExtras = DecisionView & { readonly budget?: unknown; readonly evidenceReport?: unknown };

export default function DecisionCompanionSection({ ctx }: UiExtensionProps<DecisionCardSectionContext>) {
  const decision = ctx.decision as DecisionExtras;
  const receipt = staleReceipt(ctx.stale, decision);
  const budget = readBudget(decision.budget);
  const tiers = decision.options.flatMap((option) => {
    const tier = optionTier(option);
    return tier ? [{ option, tier }] : [];
  });
  const exceeded = decision.kind === 'budget_exceeded';
  const raise = exceeded ? decision.options.find((option) => option.choice === 'raise_budget') : undefined;
  const evidence = hasEvidence(decision.evidenceReport);
  if (!receipt && !budget && !exceeded && tiers.length === 0 && !evidence) return null;

  return (
    <section className="dc-companion" aria-label="手机远程补充信息" data-testid="dc-companion">
      {receipt && (
        <div className="verify-badge tone-ok" role="status" data-testid="dc-companion-receipt">
          <Icon icon={CircleCheck} size="sm" />
          <span className="vb-text">
            <strong data-testid="dc-companion-receipt-text">
              <time dateTime={receipt.iso}>{receipt.text}</time>
            </strong>
            <span className="vb-detail">处理结果：{receipt.choice}</span>
          </span>
          {receipt.revoked && (
            <span className="pill-badge warn" data-testid="dc-companion-revoked">
              已吊销
            </span>
          )}
        </div>
      )}
      {exceeded ? (
        <div className="tf-risk" role="note" data-testid="dc-companion-budget-exceeded">
          <p className="tf-risk-head">
            <strong>{DECISION_KIND_LABEL.budget_exceeded}</strong>
          </p>
          {budget && <BudgetBar budget={budget} />}
          {raise && (
            <p className="remedy-note">
              「{decisionOptionLabel(decision.kind, raise)}」需服务端再次确认：{CONFIRM_REASON_COPY.budget_override.detail}
            </p>
          )}
        </div>
      ) : (
        budget && <BudgetBar budget={budget} />
      )}
      {tiers.length > 0 && (
        <ul className="dc-companion-tiers" aria-label="选项档位" data-testid="dc-companion-tiers">
          {tiers.map(({ option, tier }) => (
            <li key={option.choice} data-choice={option.choice} data-tier={tier}>
              <span>{decisionOptionLabel(decision.kind, option)}</span>{' '}
              <span className={`pill-badge ${TIER_TONE[tier]}`.trim()} title={CONFIRM_TIER_HINT[tier]}>
                {CONFIRM_TIER_LABEL[tier]} · {TIER_WORD[tier]}
              </span>
            </li>
          ))}
        </ul>
      )}
      {evidence && (
        <span className="pill-badge sig" data-testid="dc-companion-evidence">
          已附验证证据
        </span>
      )}
    </section>
  );
}
