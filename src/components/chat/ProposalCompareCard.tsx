/**
 * ProposalCompareCard（M2-FE-02 · m2-plan §1.4 / §1.9 / §3.2）：双提案对比卡，默认折叠。
 *
 * - 左 Claude、右 Gemini：按 summary / approach / risks / 任务卡草案逐行对齐。结构取自各自提案 span 原话中
 *   最后一个 `json arrangement-plan/v1` 围栏块；解析不到时回落为 `StepView.outputSummary`（只陈述，不改写）。
 * - R1 逐轮意见：`run.reviews(gate = r1)` 按轮次分组，要点以 blocking / major / minor 标签呈现；R1 被短路时说明原因。
 * - 综合结论：综合步骤的摘要 + 要点来源标注（采纳 Claude / 采纳 Gemini / 双方共识 / 融合新增）+ D4 方案分歧决策的回执。
 * - 总闸关闭（`run.review.master === false`）时显式显示「D4：保留 Gemini 独立提案」徽标（D4 铁律，§1.4 第 9 行）。
 * - 只读：没有任何操作按钮（人工干预只经 DecisionCard）。
 */

import { memo, useId, useMemo, useState } from 'react';
import { ChevronRight, GitCompare } from 'lucide-react';
import { Icon } from '../Icon';
import type { DecisionChoiceKind, OrchestrationRunView, ReviewRoundView, SpanView, StepView } from '../../ipc/types';
import { MarkdownView } from './MarkdownView';
import {
  APPROACH_SOURCE_LABEL,
  CHOICE_LABEL,
  REVIEW_MAX_ROUNDS,
  SEVERITY_ORDER,
  VERDICT_LABEL,
  effectiveGates,
  groupReviews,
  parsePlanBlock,
  severityCounts,
  tagApproach,
  verdictTone,
  type PlanDoc,
} from './orchMeta';
import { aliasLabel, roleLabel, stateLabel } from './spanMeta';

/** 双提案对比卡的 D4 徽标文案（单测与截图核对以此为准）。 */
export const D4_KEEP_LABEL = '审查已关：保留 Gemini 独立提案';

const ADOPT_CHOICES: ReadonlySet<DecisionChoiceKind> = new Set<DecisionChoiceKind>([
  'synthesize_with_dispute',
  'adopt_claude',
  'adopt_gemini',
]);

interface ProposalSide {
  role: 'claude' | 'gemini';
  step: StepView | null;
  span: SpanView | null;
  plan: PlanDoc | null;
  summary: string | null;
}

function latestStep(steps: readonly StepView[], kind: StepView['kind'], role?: StepView['role']): StepView | null {
  let found: StepView | null = null;
  for (const step of steps) {
    if (step.kind !== kind || (role !== undefined && step.role !== role)) continue;
    if (found === null || step.seq > found.seq) found = step;
  }
  return found;
}

function sideOf(run: OrchestrationRunView, spans: readonly SpanView[], role: 'claude' | 'gemini'): ProposalSide {
  const step = latestStep(run.steps, 'proposal', role);
  const span = step?.spanId ? (spans.find((item) => item.id === step.spanId) ?? null) : null;
  const plan = parsePlanBlock(span?.finalText);
  return { role, step, span, plan, summary: plan?.summary ?? step?.outputSummary ?? null };
}

function stepStateText(step: StepView | null): string {
  if (!step) return '未派发';
  switch (step.state) {
    case 'pending':
      return '排队';
    case 'running':
      return '提案中…';
    case 'done':
      return '已完成';
    case 'failed':
      return '失败';
    case 'skipped':
      return '已短路';
    case 'cancelled':
      return '已取消';
    default:
      return stateLabel(step.state);
  }
}

function PointList({ items, empty }: { items: readonly string[]; empty: string }) {
  if (items.length === 0) return <span className="pc-none">{empty}</span>;
  return (
    <ul className="pc-list">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}

function SideCell({ side, field }: { side: ProposalSide; field: 'summary' | 'approach' | 'risks' | 'cards' }) {
  if (side.step?.state === 'running' || side.step?.state === 'pending') {
    return <span className="pc-none">{stepStateText(side.step)}</span>;
  }
  switch (field) {
    case 'summary':
      return side.summary ? <MarkdownView source={side.summary} className="pc-md" /> : <span className="pc-none">未记录</span>;
    case 'approach':
      return <PointList items={side.plan?.approach ?? []} empty={side.plan ? '（无）' : '原话未含结构化要点'} />;
    case 'risks':
      return <PointList items={side.plan?.risks ?? []} empty={side.plan ? '（无）' : '原话未含结构化风险'} />;
    default: {
      const cards = side.plan?.taskCards ?? [];
      if (cards.length === 0) return <span className="pc-none">{side.plan ? '（未附草案）' : '原话未含任务卡草案'}</span>;
      return (
        <ul className="pc-list pc-cards">
          {cards.map((card, index) => (
            <li key={`${card.key}-${index}`}>
              {card.key && <code className="pc-card-key">{card.key}</code>} {card.title}
              {card.goal && <span className="pc-card-goal"> · {card.goal}</span>}
            </li>
          ))}
        </ul>
      );
    }
  }
}

function ReviewItem({ review, steps }: { review: ReviewRoundView; steps: readonly StepView[] }) {
  const subject = review.subjectStepId ? steps.find((step) => step.id === review.subjectStepId) : undefined;
  const tone = verdictTone(review.verdict);
  return (
    <li className="pc-review" data-review-id={review.id}>
      <div className="pc-review-head">
        <span className="pc-review-who">
          {roleLabel(review.reviewerRole)} 审 {subject ? roleLabel(subject.role) : '对方提案'}
        </span>
        <span className={`pill-badge ${tone === 'idle' ? '' : tone}`}>
          {review.verdict ? VERDICT_LABEL[review.verdict] : '审阅中'}
        </span>
      </div>
      {review.points.length === 0 ? (
        <p className="pc-none">没有要点</p>
      ) : (
        <ul className="pc-points">
          {[...review.points]
            .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity))
            .map((point, index) => (
              <li key={index} className="pc-point">
                <span className={`sev-tag sev-${point.severity}`}>{point.severity}</span>
                <span className="pc-point-text">{point.text}</span>
                {point.ref && <code className="pc-point-ref">{point.ref}</code>}
              </li>
            ))}
        </ul>
      )}
    </li>
  );
}

export interface ProposalCompareCardProps {
  run: OrchestrationRunView;
  spans: readonly SpanView[];
  /** 测试 / 截图用：初始展开。缺省折叠（§3.2）。 */
  defaultOpen?: boolean;
}

/** 是否有可对比的数据（提案步骤或 R1 审阅）。 */
export function hasProposalData(run: OrchestrationRunView): boolean {
  return run.steps.some((step) => step.kind === 'proposal') || run.reviews.some((review) => review.gate === 'r1');
}

export const ProposalCompareCard = memo(function ProposalCompareCard({
  run,
  spans,
  defaultOpen = false,
}: ProposalCompareCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const claude = useMemo(() => sideOf(run, spans, 'claude'), [run, spans]);
  const gemini = useMemo(() => sideOf(run, spans, 'gemini'), [run, spans]);
  const r1Groups = useMemo(() => groupReviews(run.reviews, 'r1'), [run.reviews]);
  const r1Reviews = r1Groups.flatMap((group) => group.reviews);
  const counts = severityCounts(r1Reviews);
  const gates = effectiveGates(run.review);
  const keepIndependent = run.review.master === false;
  const r1Skipped = !gates.r1 || run.steps.some((step) => step.kind === 'r1_review' && step.state === 'skipped');

  const synthesisStep = latestStep(run.steps, 'synthesis');
  const synthesisSpan = synthesisStep?.spanId ? (spans.find((span) => span.id === synthesisStep.spanId) ?? null) : null;
  const synthesisPlan = parsePlanBlock(synthesisSpan?.finalText);
  const synthesisSummary = synthesisPlan?.summary ?? synthesisStep?.outputSummary ?? null;
  const tagged = synthesisPlan
    ? tagApproach(synthesisPlan.approach, claude.plan?.approach ?? [], gemini.plan?.approach ?? [])
    : [];
  const adoption = run.decisions.find(
    (decision) =>
      decision.kind === 'd4_plan_dispute' && decision.state === 'resolved' && decision.choice !== null &&
      ADOPT_CHOICES.has(decision.choice),
  );

  const r1Badge = r1Skipped
    ? 'R1 已短路'
    : r1Groups.length === 0
      ? 'R1 待开始'
      : `R1 ${r1Groups.length}/${Math.max(REVIEW_MAX_ROUNDS, r1Groups.length)} 轮 · blocking ${counts.blocking} · major ${counts.major} · minor ${counts.minor}`;

  const sideHead = (side: ProposalSide) => {
    const entry = run.route.find((item) => item.role === side.role);
    return (
      <div className={`pc-col-head role-${side.role}`}>
        <span className="pc-col-dot" aria-hidden="true" />
        <span className="pc-col-name">{roleLabel(side.role)}</span>
        <span className="pc-col-meta">
          {entry ? `${aliasLabel(entry.alias)} · ${entry.effort} · ${entry.node}` : '路由未记录'}
        </span>
        {side.role === 'gemini' && <span className="pc-col-tag">独立提案</span>}
        <span className="pc-col-state">{stepStateText(side.step)}</span>
      </div>
    );
  };

  const rows: ReadonlyArray<{ field: 'summary' | 'approach' | 'risks' | 'cards'; label: string }> = [
    { field: 'summary', label: 'summary 摘要' },
    { field: 'approach', label: 'approach 要点' },
    { field: 'risks', label: 'risks 风险' },
    { field: 'cards', label: '任务卡草案' },
  ];

  return (
    <section className={`proposal-compare${keepIndependent ? ' is-d4-keep' : ''}`} aria-label="双提案对比">
      <button
        type="button"
        className="pc-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={ChevronRight} size="xs" className="pc-chevron" />
        <Icon icon={GitCompare} size="xs" />
        <span className="pc-title">双提案对比 · Claude ⇄ Gemini</span>
        <span className="pc-badges">
          {keepIndependent && (
            <span className="d4-keep-badge" data-testid="d4-keep-badge">
              {D4_KEEP_LABEL}
            </span>
          )}
          <span className="pill-badge">{r1Badge}</span>
        </span>
      </button>
      {open && (
        <div className="pc-body" id={bodyId}>
          <div className="pc-grid" role="table" aria-label="Claude 与 Gemini 提案逐项对齐">
            <div className="pc-grid-row pc-grid-head" role="row">
              <span className="pc-row-label" role="columnheader">
                对齐项
              </span>
              <div className="pc-cell" role="columnheader">
                {sideHead(claude)}
              </div>
              <div className="pc-cell" role="columnheader">
                {sideHead(gemini)}
              </div>
            </div>
            {rows.map((row) => (
              <div key={row.field} className="pc-grid-row" role="row">
                <span className="pc-row-label" role="rowheader">
                  {row.label}
                </span>
                <div className="pc-cell" role="cell" data-side="claude">
                  <SideCell side={claude} field={row.field} />
                </div>
                <div className="pc-cell" role="cell" data-side="gemini">
                  <SideCell side={gemini} field={row.field} />
                </div>
              </div>
            ))}
          </div>

          <div className="pc-section pc-r1">
            <h4 className="pc-section-title">R1 互审逐轮意见</h4>
            {r1Skipped ? (
              <p className="pc-none">
                {keepIndependent
                  ? 'R1 已短路：总闸关闭，Gemini 独立提案原样提交 Claude 综合（独立视角）。'
                  : 'R1 已短路：本次编排关闭了 R1 互审，两份提案直接进入综合。'}
              </p>
            ) : r1Groups.length === 0 ? (
              <p className="pc-none">R1 尚未开始（提案完成后双方互审，最多 {REVIEW_MAX_ROUNDS} 轮）。</p>
            ) : (
              <ol className="pc-rounds">
                {r1Groups.map((group) => (
                  <li key={group.round} className="pc-round">
                    <span className="pc-round-label">
                      第 {group.round}/{Math.max(REVIEW_MAX_ROUNDS, group.round)} 轮
                    </span>
                    <ul className="pc-reviews">
                      {group.reviews.map((review) => (
                        <ReviewItem key={review.id} review={review} steps={run.steps} />
                      ))}
                    </ul>
                  </li>
                ))}
              </ol>
            )}
          </div>

          <div className="pc-section pc-synth">
            <h4 className="pc-section-title">综合结论（Claude）</h4>
            {adoption && adoption.choice && (
              <p className="pc-adopt" data-choice={adoption.choice}>
                方案分歧已由你拍板：
                {adoption.options.find((option) => option.choice === adoption.choice)?.label ?? CHOICE_LABEL[adoption.choice]}
              </p>
            )}
            {synthesisStep === null ? (
              <p className="pc-none">综合尚未开始。</p>
            ) : synthesisStep.state === 'running' || synthesisStep.state === 'pending' ? (
              <p className="pc-none">Claude 正在综合双提案…</p>
            ) : synthesisSummary ? (
              <MarkdownView source={synthesisSummary} className="pc-md" />
            ) : (
              <p className="pc-none">综合摘要未记录。</p>
            )}
            {tagged.length > 0 && (
              <ul className="pc-list pc-tagged" aria-label="综合要点的采纳与融合">
                {tagged.map((item, index) => (
                  <li key={index}>
                    <span className={`src-tag src-${item.source}`}>{APPROACH_SOURCE_LABEL[item.source]}</span>
                    <span>{item.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
});
