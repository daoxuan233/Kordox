import { useState } from 'react';
import { FileDiff, GitMerge, ListChecks } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type {
  RemoteReviewDecision as BridgeReviewDecision,
  RemoteTaskDiff as BridgeTaskDiff,
  RemoteTaskInspect as BridgeTaskInspect,
  RemoteTaskSummary as BridgeTaskSummary,
} from '../../ipc/types';
import { transportOf } from '../../state/remoteTransport';
import { Icon } from '../Icon';
import { BridgeConfirmation } from '../common/BridgeConfirmation';
import { ErrorCard } from '../common/ErrorCard';
import { Unrecorded } from '../common/Unrecorded';

const ACTIONS = {
  approve: { label: '批准评审', impact: '记录批准并推进远端任务的评审状态，不会更改本地工作区。' },
  return: { label: '退回修改', impact: '将远端任务退回修改。' },
  reject: { label: '拒绝', impact: '将远端任务标记为拒绝。' },
} satisfies Record<BridgeReviewDecision, { label: string; impact: string }>;

const PATCH_LIMIT = 24 * 1024;
const REASON_LIMIT = 2000;
const MERGEABLE = new Set(['review', 'approved', 'merge_blocked']);

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.slice(0, 256) : null;
}

function clip(value: string | null, max: number): string | null {
  return value && value.length > max ? `${value.slice(0, max)}\n[预览已截断]` : value;
}

function Inspection({ inspection }: { inspection: BridgeTaskInspect }) {
  const { task, verification, recentEvents, eventsHasMore } = inspection;
  return (
    <div className="bridge-readout">
      <p>
        远端状态：<code>{task.state}</code> · 线程：
        <Unrecorded value={task.threadId} /> · 节点：
        <Unrecorded value={task.nodeId} />
      </p>
      <strong>线程验证</strong>
      <pre>
        <Unrecorded
          value={verification == null ? null : clip(JSON.stringify(verification, null, 2), 2048)}
        />
      </pre>
      <strong>最近事件</strong>
      {recentEvents.length === 0 ? (
        <p>没有已记录的事件。</p>
      ) : (
        <ol className="bridge-event-list" aria-label="远端线程最近事件">
          {recentEvents.slice(0, 200).map((raw, index) => {
            const event = record(raw);
            const payload = record(event.payload ?? event.data ?? raw);
            return (
              <li key={index}>
                <Unrecorded
                  value={text(event.ts) ?? (typeof event.ts === 'number' ? event.ts : null)}
                />
                {' · '}
                <Unrecorded value={text(event.type)} />
                {' · '}
                <Unrecorded
                  value={text(
                    payload.name ??
                      payload.toolName ??
                      payload.tool ??
                      payload.callId ??
                      payload.toolUseId,
                  )}
                />
              </li>
            );
          })}
        </ol>
      )}
      {(eventsHasMore || recentEvents.length > 200) && <p>还有未展示的远端事件。</p>}
    </div>
  );
}

export function BridgeTaskPanel({
  taskId,
  allowReview = true,
  transportId,
}: {
  taskId: string;
  allowReview?: boolean;
  /** V1.2：承载该远端任务的传输 ID（= span.runner）；缺省为迁移期的缺省远端通道。 */
  transportId?: string | null;
}) {
  const transport = transportOf(transportId);
  const [inspection, setInspection] = useState<BridgeTaskInspect | null>(null);
  const [diff, setDiff] = useState<BridgeTaskDiff | null>(null);
  const [shown, setShown] = useState<'inspect' | 'diff' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [armed, setArmed] = useState<BridgeReviewDecision | 'merge' | null>(null);
  const [reason, setReason] = useState('');
  const [receipt, setReceipt] = useState<BridgeTaskSummary | null>(null);
  const [mergeReceipt, setMergeReceipt] = useState<BridgeTaskSummary | null>(null);
  const action = armed === null || armed === 'merge' ? null : ACTIONS[armed];
  const remoteState = receipt?.state ?? inspection?.task.state;
  const canMerge = mergeReceipt === null &&
    ((shown === 'diff' && diff !== null) || (remoteState !== undefined && MERGEABLE.has(remoteState)));

  async function read(view: 'inspect' | 'diff') {
    setShown(view);
    setError(null);
    setBusy(true);
    try {
      if (view === 'inspect') {
        setInspection(null);
        setInspection(await ipc.remoteTaskInspect({ transportId: transport, req: { taskId } }));
        setReceipt(null);
      } else {
        setDiff(null);
        setDiff(await ipc.remoteTaskDiff({ transportId: transport, req: { taskId } }));
      }
    } catch (failure) {
      setError(toAppError(failure));
    } finally {
      setBusy(false);
    }
  }

  async function review() {
    if (armed === null || armed === 'merge' || !allowReview || busy || inspection?.task.state !== 'review') return;
    const trimmed = reason.trim();
    if (new TextEncoder().encode(trimmed).length > REASON_LIMIT || /\p{Cc}/u.test(trimmed)) {
      setError(
        toAppError({
          code: 'INVALID_ARGUMENT',
          message: '理由不得包含控制字符，且不得超过 2000 字节。',
        }),
      );
      return;
    }
    setError(null);
    setBusy(true);
    try {
      setReceipt(
        await ipc.remoteTaskReview({
          transportId: transport,
          req: {
            taskId,
            decision: armed,
            ...(trimmed ? { reason: trimmed } : {}),
            confirmed: true,
          },
        }),
      );
    } catch (failure) {
      setError(toAppError(failure));
    } finally {
      setInspection(null);
      setArmed(null);
      setBusy(false);
    }
  }

  async function merge() {
    if (armed !== 'merge' || !canMerge || busy) return;
    setError(null);
    setBusy(true);
    try {
      setMergeReceipt(await ipc.remoteTaskMerge({ transportId: transport, req: { taskId, confirmed: true } }));
      setReceipt(null);
      setInspection(null);
    } catch (failure) {
      setError(toAppError(failure));
    } finally {
      setArmed(null);
      setBusy(false);
    }
  }

  return (
    <section className="bridge-task-panel" aria-label={`远端任务 ${taskId}`}>
      <div className="remedy-row">
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={busy || armed !== null}
          onClick={() => void read('inspect')}
        >
          <Icon icon={ListChecks} size="xs" />
          检查远端任务
        </button>
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={busy || armed !== null}
          onClick={() => void read('diff')}
        >
          <Icon icon={FileDiff} size="xs" />
          查看远端差异
        </button>
      </div>
      {busy && armed === null && (
        <p className="remedy-note" role="status">
          正在读取远端任务…
        </p>
      )}
      {shown === 'inspect' && inspection && <Inspection inspection={inspection} />}
      {shown === 'diff' && diff && (
        <div className="bridge-readout">
          <strong>差异统计</strong>
          <pre>
            <Unrecorded value={clip(diff.stat, 8192)} />
          </pre>
          <strong>补丁预览 · 只读</strong>
          <pre>
            <Unrecorded value={clip(diff.patch, PATCH_LIMIT)} />
          </pre>
          {(diff.truncated || diff.nextOffset !== null) && <p>远端补丁未完整返回，仅显示预览。</p>}
        </div>
      )}
      {shown === 'inspect' &&
        allowReview &&
        armed !== 'merge' &&
        inspection?.task.state === 'review' &&
        (action ? (
          <BridgeConfirmation
            action={action.label}
            target={taskId}
            impact={action.impact}
            busy={busy}
            onCancel={() => {
              setArmed(null);
              setError(null);
            }}
            onConfirm={review}
          >
            <label className="bridge-reason">
              理由（可选）
              <input
                className="remedy-input"
                value={reason}
                disabled={busy}
                maxLength={REASON_LIMIT}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
          </BridgeConfirmation>
        ) : (
          <div className="remedy-row">
            <strong>等待远端评审</strong>
            {(Object.keys(ACTIONS) as BridgeReviewDecision[]).map((decision) => (
              <button
                type="button"
                className="btn-subtle btn-sm"
                key={decision}
                disabled={busy}
                onClick={() => { setError(null); setArmed(decision); }}
              >
                {ACTIONS[decision].label}
              </button>
            ))}
          </div>
        ))}
      {canMerge && (armed === 'merge' ? (
        <BridgeConfirmation
          action="合入远端成果"
          target={taskId}
          impact="将远端隔离任务的成果合入其目标分支。请先核对任务与差异。"
          busy={busy}
          onCancel={() => setArmed(null)}
          onConfirm={merge}
        />
      ) : (
        <div className="remedy-row">
          <button type="button" className="btn-subtle btn-sm" disabled={busy || armed !== null} onClick={() => {
            setError(null);
            setArmed('merge');
          }}>
            <Icon icon={GitMerge} size="xs" />
            确认合入远端成果…
          </button>
        </div>
      ))}
      {mergeReceipt && (
        <p className="remedy-note" role="status">
          远端合入回执 · <code>{mergeReceipt.taskId}</code> · {mergeReceipt.state}
        </p>
      )}
      {receipt && (
        <p className="remedy-note" role="status">
          远端评审已提交 · <code>{receipt.taskId}</code> · {receipt.state}
        </p>
      )}
      {error && <ErrorCard compact error={error} where="远端任务" />}
    </section>
  );
}
