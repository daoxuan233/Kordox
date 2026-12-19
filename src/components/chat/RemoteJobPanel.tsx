/**
 * RemoteJobPanel：远端任务的只读核验（检查 / 差异）与评审、合入的二次确认。
 *
 * - 只调用中立 remote_* 命令，请求形如 `{ transportId, req }`；`transportId` 为承载该任务的传输（= span.runner）。
 * - 「检查远端任务」「查看远端差异」是只读回读：线程验证 ≤ 2 KiB、统计 ≤ 8 KiB、补丁 ≤ 24 KiB、事件 ≤ 200 条，
 *   超出部分明确标注「预览已截断」。
 * - 评审（批准 / 退回 / 拒绝）只在远端状态为「评审中」且允许评审时出现；合入只在核对过任务或差异后出现。
 *   两者都经 ConfirmGate 二次确认后才提交，界面不出现任何命令行确认参数（C-14）。
 */

import { useId, useState } from 'react';
import { FileDiff, GitMerge, ListChecks } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type {
  RemoteReviewDecision,
  RemoteJobDiff,
  RemoteJobInspect,
  RemoteJobSummary,
} from '../../ipc/types';
import { Icon } from '../Icon';
import { ConfirmGate } from '../common/ConfirmGate';
import { ErrorCard } from '../common/ErrorCard';
import { Unrecorded } from '../common/Unrecorded';

export const REMOTE_REVIEW_ACTIONS = {
  approve: { label: '批准评审', impact: '记录批准并推进远端任务的评审状态，不会更改本地工作区。' },
  return: { label: '退回修改', impact: '将远端任务退回修改，远端会按理由继续处理。' },
  reject: { label: '拒绝', impact: '将远端任务标记为拒绝，之后不能再合入其成果。' },
} satisfies Record<RemoteReviewDecision, { label: string; impact: string }>;

const PATCH_LIMIT = 24 * 1024;
const STAT_LIMIT = 8 * 1024;
const VERIFY_LIMIT = 2 * 1024;
const EVENTS_LIMIT = 200;
/** 评审理由上限（UTF-8 字节，与后端一致）。 */
export const REMOTE_REASON_LIMIT = 2000;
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

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function Inspection({ inspection }: { inspection: RemoteJobInspect }) {
  const { task, verification, recentEvents, eventsHasMore } = inspection;
  return (
    <div className="remote-job-readout" data-testid="remote-job-inspection">
      <span className="remote-job-readout-title">任务核验 · 只读</span>
      <dl className="remote-job-meta">
        <div>
          <dt>远端状态</dt>
          <dd>{task.state}</dd>
        </div>
        <div>
          <dt>线程</dt>
          <dd>
            <Unrecorded value={task.threadId} />
          </dd>
        </div>
        <div>
          <dt>节点</dt>
          <dd>
            <Unrecorded value={task.nodeId} />
          </dd>
        </div>
      </dl>
      <span className="remote-job-readout-title">线程验证</span>
      <pre>
        <Unrecorded value={verification == null ? null : clip(JSON.stringify(verification, null, 2), VERIFY_LIMIT)} />
      </pre>
      <span className="remote-job-readout-title">最近事件</span>
      {recentEvents.length === 0 ? (
        <p className="remote-job-note">没有已记录的事件。</p>
      ) : (
        <ol className="remote-job-events" aria-label="远端线程最近事件">
          {recentEvents.slice(0, EVENTS_LIMIT).map((raw, index) => {
            const event = record(raw);
            const payload = record(event.payload ?? event.data ?? raw);
            return (
              <li key={index}>
                <Unrecorded value={text(event.ts) ?? (typeof event.ts === 'number' ? event.ts : null)} />
                {' · '}
                <Unrecorded value={text(event.type)} />
                {' · '}
                <Unrecorded
                  value={text(payload.name ?? payload.toolName ?? payload.tool ?? payload.callId ?? payload.toolUseId)}
                />
              </li>
            );
          })}
        </ol>
      )}
      {(eventsHasMore || recentEvents.length > EVENTS_LIMIT) && <p className="remote-job-note">还有未展示的远端事件。</p>}
    </div>
  );
}

function DiffReadout({ diff }: { diff: RemoteJobDiff }) {
  return (
    <div className="remote-job-readout" data-testid="remote-job-diff">
      <span className="remote-job-readout-title">差异统计</span>
      <pre>
        <Unrecorded value={clip(diff.stat, STAT_LIMIT)} />
      </pre>
      <span className="remote-job-readout-title">补丁预览 · 只读</span>
      <pre>
        <Unrecorded value={clip(diff.patch, PATCH_LIMIT)} />
      </pre>
      {(diff.truncated || diff.nextOffset !== null) && (
        <p className="remote-job-note">远端补丁未完整返回，仅显示预览。</p>
      )}
    </div>
  );
}

export interface RemoteJobPanelProps {
  /** 远端任务 ID。 */
  taskId: string;
  /** 承载该任务的传输 ID（= span.runner）。 */
  transportId: string;
  /** 是否提供评审操作（缺省提供，仍以远端状态为「评审中」为前提）。 */
  allowReview?: boolean;
}

export function RemoteJobPanel({ taskId, transportId, allowReview = true }: RemoteJobPanelProps) {
  const reasonId = useId();
  const [inspection, setInspection] = useState<RemoteJobInspect | null>(null);
  const [diff, setDiff] = useState<RemoteJobDiff | null>(null);
  const [shown, setShown] = useState<'inspect' | 'diff' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [armed, setArmed] = useState<RemoteReviewDecision | 'merge' | null>(null);
  const [reason, setReason] = useState('');
  const [receipt, setReceipt] = useState<RemoteJobSummary | null>(null);
  const [mergeReceipt, setMergeReceipt] = useState<RemoteJobSummary | null>(null);
  const review = armed === null || armed === 'merge' ? null : REMOTE_REVIEW_ACTIONS[armed];
  const remoteState = receipt?.state ?? inspection?.task.state;
  const canMerge =
    mergeReceipt === null && ((shown === 'diff' && diff !== null) || (remoteState !== undefined && MERGEABLE.has(remoteState)));
  const reasonBytes = utf8Length(reason.trim());

  async function read(view: 'inspect' | 'diff'): Promise<void> {
    setShown(view);
    setError(null);
    setBusy(true);
    try {
      if (view === 'inspect') {
        setInspection(null);
        setInspection(await ipc.remoteJobInspect({ transportId, req: { taskId } }));
        setReceipt(null);
      } else {
        setDiff(null);
        setDiff(await ipc.remoteJobDiff({ transportId, req: { taskId } }));
      }
    } catch (failure) {
      setError(toAppError(failure));
    } finally {
      setBusy(false);
    }
  }

  async function submitReview(): Promise<void> {
    if (armed === null || armed === 'merge' || !allowReview || busy || inspection?.task.state !== 'review') return;
    const trimmed = reason.trim();
    if (utf8Length(trimmed) > REMOTE_REASON_LIMIT || /\p{Cc}/u.test(trimmed)) {
      setError(toAppError({ code: 'INVALID_ARGUMENT', message: '理由不得包含控制字符，且不得超过 2000 字节。' }));
      return;
    }
    setError(null);
    setBusy(true);
    try {
      setReceipt(
        await ipc.remoteJobReview({
          transportId,
          req: { taskId, decision: armed, ...(trimmed ? { reason: trimmed } : {}), confirmed: true },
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

  async function merge(): Promise<void> {
    if (armed !== 'merge' || !canMerge || busy) return;
    setError(null);
    setBusy(true);
    try {
      setMergeReceipt(await ipc.remoteJobMerge({ transportId, req: { taskId, confirmed: true } }));
      setReceipt(null);
      setInspection(null);
    } catch (failure) {
      setError(toAppError(failure));
    } finally {
      setArmed(null);
      setBusy(false);
    }
  }

  const reviewable = shown === 'inspect' && allowReview && armed !== 'merge' && inspection?.task.state === 'review';

  return (
    <section className="remote-job-panel" aria-label={`远端任务 ${taskId}`} data-transport={transportId}>
      <div className="remote-job-actions">
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={busy || armed !== null}
          aria-pressed={shown === 'inspect'}
          onClick={() => void read('inspect')}
        >
          <Icon icon={ListChecks} size="xs" />
          检查远端任务
        </button>
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={busy || armed !== null}
          aria-pressed={shown === 'diff'}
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
      {shown === 'diff' && diff && <DiffReadout diff={diff} />}
      {reviewable &&
        (review ? (
          <ConfirmGate
            action={review.label}
            target={taskId}
            impact={review.impact}
            danger={armed === 'reject'}
            busy={busy}
            confirmDisabled={reasonBytes > REMOTE_REASON_LIMIT}
            onCancel={() => {
              setArmed(null);
              setError(null);
            }}
            onConfirm={submitReview}
          >
            <div className="remote-job-reason">
              <label htmlFor={reasonId}>理由（可选）</label>
              <input
                id={reasonId}
                className="remedy-input"
                value={reason}
                disabled={busy}
                maxLength={REMOTE_REASON_LIMIT}
                onChange={(event) => setReason(event.target.value)}
              />
              <span className="remote-job-reason-count" aria-live="polite">
                {reasonBytes.toLocaleString('en-US')} / {REMOTE_REASON_LIMIT.toLocaleString('en-US')} 字节
              </span>
            </div>
          </ConfirmGate>
        ) : (
          <div className="remote-job-actions" role="group" aria-label="远端评审">
            <span className="remote-job-actions-label">等待远端评审</span>
            {(Object.keys(REMOTE_REVIEW_ACTIONS) as RemoteReviewDecision[]).map((decision) => (
              <button
                type="button"
                className={decision === 'reject' ? 'btn-danger btn-sm' : 'btn-subtle btn-sm'}
                key={decision}
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setArmed(decision);
                }}
              >
                {REMOTE_REVIEW_ACTIONS[decision].label}
              </button>
            ))}
          </div>
        ))}
      {canMerge &&
        (armed === 'merge' ? (
          <ConfirmGate
            action="合入远端成果"
            target={taskId}
            impact="将远端隔离任务的成果合入其目标分支。"
            risk="合入会直接改动目标分支，请先核对上方的任务状态与差异；合入后不可在此撤回。"
            busy={busy}
            onCancel={() => setArmed(null)}
            onConfirm={merge}
          />
        ) : (
          <div className="remote-job-actions">
            <button
              type="button"
              className="btn-subtle btn-sm"
              disabled={busy || armed !== null}
              onClick={() => {
                setError(null);
                setArmed('merge');
              }}
            >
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
