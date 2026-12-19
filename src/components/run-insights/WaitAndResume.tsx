/**
 * 运行页「等待并续跑」（显式 IPC `orch_wait_and_resume`）。
 *
 * - 显示条件：运行停泊于额度 / 沙箱等待（目标步骤仍停在锚定 span 上），且相应决策已决议为 wait_and_resume
 *   （由调用方用 waitResumeDecision 判定）；结果返回后即使目标不再停泊（已续跑 / 重开待决卡），调用方仍按保留的结果
 *   挂载本组件（eligible = false：只显示结果与「知道了」，不再提供触发按钮），直到用户关闭或出现新的停泊目标；
 * - 每次点击新生成 requestId；仅当请求因可重试的通信错误失败时，「重试」复用同一 requestId（幂等）；
 * - 结果三态如实显示：已续跑 / 探测未通过仍停泊 / 被拒绝（续跑策略无法识别，待决卡已重开）；
 * - 不自动重试、不设任何定时器或轮询。
 */

import { useRef, useState } from 'react';
import { RotateCw } from 'lucide-react';
import { Icon } from '../Icon';
import { toAppError, type AppError } from '../../ipc/errors';
import type { DecisionView, OrchestrationRunView } from '../../ipc/types';
import { useOrchestrationStore } from '../../state/orchestration';
import { dismissResumeOutcome, useRunInsightsStore, waitAndResume } from '../../state/runInsights';
import { RESUME_OUTCOME_LABEL } from '../../state/runInsightsModel';
import './runInsights.css';

export const WAIT_RESUME_LABEL = '等待并续跑';
export const WAIT_RESUME_RETRY_LABEL = '重试（复用同一请求）';
export const WAIT_RESUME_DISMISS_LABEL = '知道了';

const PARKED_NOTE: Readonly<Record<'capacity_exhausted' | 'sandbox_unavailable', string>> = {
  capacity_exhausted: '运行停泊中：执行额度恢复前不会自动重试。',
  sandbox_unavailable: '运行停泊中：所需沙箱就绪前不会自动重试。',
};

type ResumeState = { phase: 'idle' } | { phase: 'busy' } | { phase: 'error'; error: AppError; retryable: boolean };

export interface WaitAndResumeProps {
  run: OrchestrationRunView;
  decision: DecisionView;
  /** 目标此刻仍停泊、可以触发；false 时只显示保留的结果（缺省 true）。 */
  eligible?: boolean;
}

export function WaitAndResume({ run, decision, eligible = true }: WaitAndResumeProps) {
  const [state, setState] = useState<ResumeState>({ phase: 'idle' });
  const outcome = useRunInsightsStore((store) => {
    const record = store.resumes[run.id];
    return record && record.decisionId === decision.id ? record.outcome : null;
  });
  /** 可重试失败时保留的 requestId；任何确定结果之后清空，下一次点击重新生成。 */
  const retryId = useRef<string | null>(null);
  const busyRef = useRef(false);

  const trigger = async (reuse: boolean): Promise<void> => {
    if (busyRef.current) return;
    const requestId = reuse && retryId.current ? retryId.current : crypto.randomUUID();
    retryId.current = requestId;
    busyRef.current = true;
    dismissResumeOutcome(run.id);
    setState({ phase: 'busy' });
    try {
      // 结果由 store 按本次目标判定并保留（即使本组件随快照变化被调用方重新挂载，结果也不会丢失）
      await waitAndResume(run.id, requestId, decision);
      retryId.current = null;
      setState({ phase: 'idle' });
    } catch (error) {
      const appError = toAppError(error);
      const retryable = appError.retryable;
      if (!retryable) retryId.current = null;
      if (appError.is('DECISION_STALE')) void useOrchestrationStore.getState().loadRun(run.id).catch(() => undefined);
      setState({ phase: 'error', error: appError, retryable });
    } finally {
      busyRef.current = false;
    }
  };

  const busy = state.phase === 'busy';
  const note = decision.kind === 'capacity_exhausted' || decision.kind === 'sandbox_unavailable' ? PARKED_NOTE[decision.kind] : null;
  const shownOutcome = state.phase === 'idle' ? outcome : null;
  return (
    <section
      className="ri-resume"
      aria-label={WAIT_RESUME_LABEL}
      data-testid="ri-wait-resume"
      data-eligible={eligible ? 'true' : 'false'}
    >
      {eligible && (
        <p className="ri-note">
          {note} 点击后执行一次显式探测：通过即续跑，未通过则保持停泊。
        </p>
      )}
      <div className="ri-actions">
        {eligible && (
          <button
            type="button"
            className="btn-solid btn-sm"
            disabled={busy}
            data-testid="ri-wait-resume-trigger"
            onClick={() => void trigger(false)}
          >
            <Icon icon={RotateCw} size="xs" />
            {busy ? '正在探测…' : WAIT_RESUME_LABEL}
          </button>
        )}
        {eligible && state.phase === 'error' && state.retryable && (
          <button type="button" className="btn-subtle btn-sm" data-testid="ri-wait-resume-retry" onClick={() => void trigger(true)}>
            {WAIT_RESUME_RETRY_LABEL}
          </button>
        )}
        {shownOutcome && (
          <button
            type="button"
            className="btn-subtle btn-sm"
            data-testid="ri-wait-resume-dismiss"
            onClick={() => dismissResumeOutcome(run.id)}
          >
            {WAIT_RESUME_DISMISS_LABEL}
          </button>
        )}
      </div>
      {shownOutcome && (
        <p className={`ri-resume-result is-${shownOutcome}`} role="status" data-outcome={shownOutcome} data-testid="ri-wait-resume-result">
          {RESUME_OUTCOME_LABEL[shownOutcome]}
        </p>
      )}
      {state.phase === 'error' && (
        <p className="ri-resume-result is-error" role="alert" data-testid="ri-wait-resume-error" data-code={state.error.code}>
          {state.retryable
            ? `请求未完成（${state.error.code}）：可重试，重试会复用同一请求，不会重复触发探测。`
            : state.error.is('DECISION_STALE')
              ? '已拒绝：运行当前不在等待续跑的状态（已刷新运行快照）。'
              : `已拒绝（${state.error.code}）：运行当前不满足续跑条件。`}
        </p>
      )}
    </section>
  );
}
