/**
 * OrchestrationTurn（M2-FE-02 · m2-plan §1.8 / §3.2 · D-07）：一个编排 turn = 用户轮 + **唯一** `.turn-ctrl` 中控汇报块。
 *
 *   .turn-ctrl
 *   ├ 头部：「中控单出口汇报 · <alias> · <level>（<score>/10）· <阶段>」+「看并行时间轴」「看编排画布」
 *   ├ 运行期：实时阶段 / 进度行（orch:run 驱动，role="status"）；终态：汇报正文（MarkdownView；turn.replyText →
 *   │         summary span 原话 → 失败 / 取消说明），**不新增第二个汇报块**
 *   ├ 事实条（只读 run 快照，不依赖 LLM 文本）：分级与回落 / 门禁快照 / 卡片结论 / 产出数
 *   ├ DecisionCard 列表（pending 优先；已处理的显示审计回执）
 *   ├ ProposalCompareCard（有提案 / R1 数据时）· TaskFlowCard（每张任务卡一张）
 *   └ TraceAccordion：该 turn 的**全部** Agent span 原话（100% 收拢在折叠面板内）
 *
 * 数据：run 从 useOrchestrationStore 订阅（orch:run 按 rev 合并）；store 未命中时按需 loadRun(runId)
 * （chat.ts 的快照落定时也会对状态不一致的 run 触发 loadRun，二者由 store 的 pending 表去重）。
 *
 * M1-F01（入口 JS 预算）：DecisionCard 与 ProposalCompareCard 经 React.lazy 拆成独立 chunk（挂载判定
 * hasProposalData 在 orchMeta.ts，不把卡片本体拉回入口）。运行中的编排、首个决策卡或提案数据到达时即预取；
 * chunk 未就绪时显示同壳骨架屏（role="status" + aria-busy="true"，复用入口内的卡片外壳样式，避免对话流跳动）。
 */

import {
  Suspense,
  lazy,
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type LazyExoticComponent,
} from 'react';
import { LayoutDashboard, Pause, Square, TriangleAlert, Workflow } from 'lucide-react';
import { Icon } from '../Icon';
import {
  isActiveSpanState,
  isTerminalOrchestrationState,
  type DecisionView,
  type OrchInterruptReq,
  type OrchTurnRef,
  type OrchestrationRunView,
  type Project,
  type SpanView,
  type TurnView,
} from '../../ipc/types';
import { useOrchestrationStore } from '../../state/orchestration';
import { useUiStore } from '../../state/ui';
import { toAppError } from '../../ipc/errors';
import { toast } from '../../state/toast';
import { ConfirmGate } from '../common/ConfirmGate';
import { confirmationCopy } from '../common/confirmationCopy';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { lazyChunk } from '../common/lazyChunk';
import type { DecisionCard as DecisionCardPanel } from './DecisionCard';
import { ReplayExport } from '../drawer/ReplayExport';
import { MarkdownView } from './MarkdownView';
import {
  ORCH_STATE_LABEL,
  cardTallyText,
  controllerAlias,
  ctrlHeadline,
  findCard,
  gateSummary,
  hasProposalData,
  orchStateTone,
  outputTally,
  phaseLine,
  routeAdjustments,
  routeSummary,
  sortDecisions,
  stepProgress,
  triageFact,
  triageHeadline,
} from './orchMeta';
import { TaskFlowCard } from './TaskFlowCard';
import { TraceAccordion } from './TraceAccordion';
import { UserTurnCard } from './UserTurnCard';

/* ───────────────────────── 懒加载卡片（M1-F01） ───────────────────────── */

const decisionCardChunk = lazyChunk(() => import('./DecisionCard'));
const proposalCardChunk = lazyChunk(() => import('./ProposalCompareCard'));

/**
 * 决策卡分包加载或渲染失败只降级该卡（卡片级错误边界，不冒泡到主工作区）。React.lazy 会永久缓存失败结果，
 * 因此加载失败时换上一个新的懒加载实例（lazyChunk 已清空失败缓存，新实例会重新发起导入）；
 * 加载成功后实例保持不变，已渲染的决策卡不会被重新挂载。
 */
function lazyDecisionCard(): LazyExoticComponent<typeof DecisionCardPanel> {
  const attempt: LazyExoticComponent<typeof DecisionCardPanel> = lazy(() =>
    decisionCardChunk.load().then(
      (mod) => ({ default: mod.DecisionCard }),
      (error: unknown) => {
        if (DecisionCard === attempt) DecisionCard = lazyDecisionCard();
        throw error;
      },
    ),
  );
  return attempt;
}
let DecisionCard = lazyDecisionCard();

/** 在渲染时读取当前的懒加载实例：错误边界「重试渲染」重新挂载本组件，即换用加载失败后新建的实例。 */
function DecisionCardSlot(props: ComponentProps<typeof DecisionCardPanel>) {
  return <DecisionCard {...props} />;
}
const ProposalCompareCard = lazy(() =>
  proposalCardChunk.load().then((mod) => ({ default: mod.ProposalCompareCard })),
);

/** 预取决策卡 chunk（幂等，失败静默）。 */
export function preloadDecisionCard(): void {
  decisionCardChunk.preload();
}

/** 预取双提案对比卡 chunk（幂等，失败静默）。 */
export function preloadProposalCompareCard(): void {
  proposalCardChunk.preload();
}

/**
 * 决策卡骨架：沿用 .decision-card 外壳（chat.css，入口内）与入口骨架块；`.decision-card.is-loading` 设有 min-height，
 * 高度贴近回执态卡片，chunk 到达替换为真卡片时不跳动（M1-F01 R1 m5）。
 */
function DecisionCardSkeleton({ decision }: { decision: DecisionView }) {
  return (
    <article
      className={`decision-card kind-${decision.kind} state-${decision.state} is-loading`}
      role="status"
      aria-busy="true"
      data-decision-skeleton={decision.id}
    >
      <span className="sr-only">正在加载决策卡…</span>
      <div className="dc-head" aria-hidden="true">
        <span className="skeleton-block sq" />
        <span className="skeleton-block line" />
      </div>
      <span className="skeleton-block ts-card" aria-hidden="true" />
    </article>
  );
}

/**
 * 双提案对比卡骨架：沿用 .proposal-compare 外壳与折叠头（卡片缺省折叠）；`.proposal-compare.is-loading` 设有
 * min-height，占住折叠态卡片的高度（M1-F01 R1 m5）。
 */
function ProposalCompareSkeleton() {
  return (
    <section className="proposal-compare is-loading" role="status" aria-busy="true" data-proposal-skeleton="true">
      <span className="sr-only">正在加载双提案对比…</span>
      <div className="pc-toggle" aria-hidden="true">
        <span className="skeleton-block sq" />
        <span className="skeleton-block line" />
      </div>
    </section>
  );
}

function FactStrip({ run }: { run: OrchestrationRunView }) {
  const adjustments = routeAdjustments(run);
  const outputs = outputTally(run.taskCards);
  return (
    <dl className="fact-strip" aria-label="事实条（来自编排快照）" data-testid="fact-strip">
      <div className="fs-item" data-fact="triage">
        <dt>分级与回落</dt>
        <dd title={run.triage?.reasons.join('；') || undefined}>
          <span>{triageFact(run)}</span>
          {adjustments.length === 0 ? (
            <span className="fs-sub">无回落 · {routeSummary(run)}</span>
          ) : (
            adjustments.map((text) => (
              <span key={text} className="fs-warn">
                <Icon icon={TriangleAlert} size="xs" />
                {text}
              </span>
            ))
          )}
        </dd>
      </div>
      <div className="fs-item" data-fact="gates">
        <dt>门禁快照</dt>
        <dd>{gateSummary(run.review)}</dd>
      </div>
      <div className="fs-item" data-fact="cards">
        <dt>卡片结论</dt>
        <dd>{cardTallyText(run.taskCards)}</dd>
      </div>
      <div className="fs-item" data-fact="outputs">
        <dt>产出数</dt>
        <dd>
          <span>沙箱产出 {outputs.total}</span>
          {outputs.outOfScope > 0 && <span className="fs-warn">越界 {outputs.outOfScope}</span>}
          {run.execution === 'plan_only' && <span className="fs-sub">仅规划（未执行）</span>}
        </dd>
      </div>
    </dl>
  );
}

function reportText(turn: TurnView, run: OrchestrationRunView | null, spans: readonly SpanView[]): string | null {
  if (turn.replyText !== null && turn.replyText.trim() !== '') return turn.replyText;
  const replyId = turn.replySpanId ?? run?.summarySpanId ?? null;
  const reply = replyId === null ? undefined : spans.find((span) => span.id === replyId);
  if (reply?.finalText && reply.finalText.trim() !== '') return reply.finalText;
  return null;
}

function RunInterruptControls({ run, spans }: { run: OrchestrationRunView; spans: readonly SpanView[] }) {
  const hintId = useId();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const subordinateHint = '仅中止执行 / 审查席位的子进程，保留规划席位与已落盘文件，暂停等待决策';
  // Backend matches live subordinate spans, even during planning or an earlier decision.
  const hasSubordinates = run.steps.some((step) => {
    if (!step.spanId || (step.role !== 'codex' && step.role !== 'gemini') || step.state !== 'running') return false;
    const span = spans.find(({ id }) => id === step.spanId);
    return !span || isActiveSpanState(span.state);
  });

  async function interrupt(scope: OrchInterruptReq['scope']) {
    if (pending.current || (scope === 'whole_run' && !armed) ||
        (scope === 'subordinates_only' && (!hasSubordinates || armed))) return;
    pending.current = true;
    setBusy(true);
    try {
      await useOrchestrationStore.getState().interrupt({ runId: run.id, scope });
      toast.success(scope === 'whole_run' ? '编排已停止' : '下属进程已停止');
    } catch (failure) {
      const error = toAppError(failure);
      toast.error('未能停止编排', { code: error.code, message: error.message });
    } finally {
      pending.current = false;
      setBusy(false);
      setArmed(false);
    }
  }

  return (
    <>
      <div className="remedy-row" role="group" aria-label="中断控制">
        <span className="sr-only" id={hintId}>
          {subordinateHint}{!hasSubordinates && '。当前无活动的下属步骤。'}
        </span>
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={!hasSubordinates || busy || armed}
          title={hasSubordinates ? subordinateHint : `当前无活动的下属步骤。${subordinateHint}`}
          aria-describedby={hintId}
          onClick={() => void interrupt('subordinates_only')}
        >
          <Icon icon={Pause} size="xs" />
          仅停下属
        </button>
        <button type="button" className="btn-danger btn-sm" disabled={busy} aria-expanded={armed} onClick={() => setArmed(true)}>
          <Icon icon={Square} size="xs" />
          中控全停
        </button>
      </div>
      {armed && (
        <ConfirmGate
          action="中控全停"
          target={run.id}
          impact="将停止整个编排，已落盘的有效产出保留。"
          risk="正在运行的全部步骤会立即中止，未完成的步骤不会自动恢复。"
          danger
          busy={busy}
          onCancel={() => setArmed(false)}
          onConfirm={() => interrupt('whole_run')}
        />
      )}
    </>
  );
}

export interface OrchestrationTurnProps {
  turn: TurnView;
  orchestration: OrchTurnRef;
  project: Project | null;
}

export const OrchestrationTurn = memo(function OrchestrationTurn({ turn, orchestration, project }: OrchestrationTurnProps) {
  const runId = orchestration.runId;
  const run = useOrchestrationStore((state) => state.runs[runId]) ?? null;
  const loadRun = useOrchestrationStore((state) => state.loadRun);
  const setView = useUiStore((state) => state.setView);

  // 未命中时按需读取快照（失败静默：orch:run 推送或下一次 session_detail 会补齐）
  useEffect(() => {
    if (run === null) void loadRun(runId).catch(() => undefined);
  }, [run, runId, loadRun]);

  const spans = turn.spans;
  const state = run?.state ?? orchestration.state;
  const terminal = isTerminalOrchestrationState(state);
  const replyId = turn.replySpanId ?? run?.summarySpanId ?? null;
  const replySpan = replyId === null ? null : (spans.find((span) => span.id === replyId) ?? null);
  const alias = controllerAlias(run, replySpan?.modelAlias ?? null);
  const headline = ctrlHeadline(alias, triageHeadline(run, orchestration.level), ORCH_STATE_LABEL[state]);
  const tone = orchStateTone(state);
  const report = terminal ? reportText(turn, run, spans) : null;
  const progress = run ? stepProgress(run) : null;
  const decisions = useMemo(() => (run ? sortDecisions(run.decisions) : []), [run]);
  const showProposal = run !== null && hasProposalData(run);

  // M1-F01：运行中的编排随时可能产出决策 / 提案——提前预取两张卡的 chunk；历史 turn 在首个决策卡或提案数据
  // 出现时预取（与 React.lazy 共用同一次加载，幂等）。
  const live = run !== null && !terminal;
  const hasDecisions = decisions.length > 0;
  useEffect(() => {
    if (live || hasDecisions) preloadDecisionCard();
    if (live || showProposal) preloadProposalCompareCard();
  }, [live, hasDecisions, showProposal]);

  return (
    <li
      className="turn turn-orch"
      aria-label={`第 ${turn.seq} 轮 · 编排`}
      data-run-id={runId}
      data-orch-state={state}
    >
      <UserTurnCard turn={turn} project={project} />
      <section className={`turn-ctrl tone-${tone}`} aria-label="中控单出口汇报" data-testid="turn-ctrl">
        <header className="tc-head">
          <span className="tc-avatar" aria-hidden="true">
            中
          </span>
          <h3 className="tc-title" data-testid="turn-ctrl-title" title={headline}>
            {headline}
          </h3>
          <div className="tc-jumps">
            <button type="button" className="btn-subtle btn-sm tc-jump" onClick={() => setView('board')}>
              <Icon icon={LayoutDashboard} size="xs" />
              看并行时间轴
            </button>
            <button type="button" className="btn-subtle btn-sm tc-jump" onClick={() => setView('canvas')}>
              <Icon icon={Workflow} size="xs" />
              看编排画布
            </button>
          </div>
        </header>

        {terminal ? (
          <div className="tc-body">
            {report !== null ? (
              <MarkdownView source={report} />
            ) : (
              <p className="tc-placeholder">
                {state === 'completed'
                  ? '中控未生成汇报正文（确定性模板缺失），以下事实条来自编排快照。'
                  : state === 'cancelled'
                    ? `编排已取消${run?.errorMessage ? `：${confirmationCopy(run.errorMessage)}` : ''}；已收割的沙箱产出保留。`
                    : `编排失败${run?.errorCode ? `（${run.errorCode}）` : ''}${run?.errorMessage ? `：${confirmationCopy(run.errorMessage)}` : ''}`}
              </p>
            )}
          </div>
        ) : (
          <div className="tc-live" role="status" aria-live="polite" data-testid="turn-ctrl-live">
            <span className={`tc-live-dot${state === 'awaiting_decision' ? ' is-wait' : ''}`} aria-hidden="true" />
            <span className="tc-live-text">{run ? confirmationCopy(phaseLine(run)) : '正在读取编排快照…'}</span>
            {progress && progress.total > 0 && (
              <span className="tc-progress">
                步骤 {progress.done}/{progress.total}
              </span>
            )}
          </div>
        )}

        {run && (
          <div className="tc-actions">
            {!terminal && <RunInterruptControls run={run} spans={spans} />}
            <ReplayExport key={run.id} runId={run.id} label="导出复盘 (.zip)" />
          </div>
        )}
        {run && <FactStrip run={run} />}

        {run && decisions.length > 0 && (
          <div className="decision-list" aria-label="决策卡">
            {decisions.map((decision) => (
              <ErrorBoundary key={decision.id} name="决策卡">
                <Suspense fallback={<DecisionCardSkeleton decision={decision} />}>
                  <DecisionCardSlot
                    run={run}
                    decision={decision}
                    card={findCard(run, decision.taskCardId)}
                    anchor={
                      decision.anchorSpanId === null
                        ? null
                        : (spans.find((span) => span.id === decision.anchorSpanId) ?? null)
                    }
                  />
                </Suspense>
              </ErrorBoundary>
            ))}
          </div>
        )}

        {run && showProposal && (
          <Suspense fallback={<ProposalCompareSkeleton />}>
            <ProposalCompareCard run={run} spans={spans} />
          </Suspense>
        )}

        {run && run.taskCards.length > 0 && (
          <div className="task-flow-list" aria-label="任务卡流转">
            {[...run.taskCards]
              .sort((a, b) => a.seq - b.seq)
              .map((card) => (
                <TaskFlowCard key={card.id} run={run} card={card} />
              ))}
          </div>
        )}

        <TraceAccordion spans={spans} run={run} project={project} />
      </section>
    </li>
  );
});
