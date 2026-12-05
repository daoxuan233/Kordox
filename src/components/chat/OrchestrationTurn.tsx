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
 */

import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import { LayoutDashboard, Pause, Square, TriangleAlert, Workflow } from 'lucide-react';
import { Icon } from '../Icon';
import {
  isActiveSpanState,
  isTerminalOrchestrationState,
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
import { BridgeConfirmation } from '../common/BridgeConfirmation';
import { confirmationCopy } from '../common/confirmationCopy';
import { ReplayExport } from '../drawer/ReplayExport';
import { DecisionCard } from './DecisionCard';
import { MarkdownView } from './MarkdownView';
import {
  ORCH_STATE_LABEL,
  cardTallyText,
  controllerAlias,
  ctrlHeadline,
  findCard,
  gateSummary,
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
import { ProposalCompareCard, hasProposalData } from './ProposalCompareCard';
import { TaskFlowCard } from './TaskFlowCard';
import { TraceAccordion } from './TraceAccordion';
import { UserTurnCard } from './UserTurnCard';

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
  const subordinateHint = '仅中止 Codex / Gemini 子进程，保留 Claude 规划与已落盘文件，暂停等待决策';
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
        <BridgeConfirmation
          action="中控全停"
          target={run.id}
          impact="将停止整个编排，已落盘的有效产出保留。"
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
              <DecisionCard
                key={decision.id}
                run={run}
                decision={decision}
                card={findCard(run, decision.taskCardId)}
                anchor={
                  decision.anchorSpanId === null
                    ? null
                    : (spans.find((span) => span.id === decision.anchorSpanId) ?? null)
                }
              />
            ))}
          </div>
        )}

        {run && hasProposalData(run) && <ProposalCompareCard run={run} spans={spans} />}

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
