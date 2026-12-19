/**
 * 项目工作树列表（右侧抽屉）：列出隔离工作树，并以两段式确认丢弃已结束的工作树。
 *
 * 丢弃流程（ApprovalGuard · worktree.discard · T2）：
 *   ① 点击「丢弃工作树…」先以 `{ worktreeId }` 请求，后端返回 `CONFIRMATION_REQUIRED` 并签发确认挑战；
 *   ② ConfirmGate 展示档位、原因、服务端摘要与摘要哈希前缀，用户确认后回传 `{ worktreeId, confirm }`。
 *   确认被拒（如摘要不符）时只展示错误，不会代替用户重新提交；取消后重新点击丢弃即可取得新的挑战。
 */

import { useState } from 'react';
import { RotateCw, Trash2 } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { ProjectWorktreeView } from '../../ipc/types';
import { Icon } from '../Icon';
import { ORCH_STATE_LABEL } from '../chat/orchMeta';
import { ConfirmGate } from '../common/ConfirmGate';
import { readConfirmChallenge, type ConfirmChallenge } from '../common/confirmationCopy';
import { ErrorCard } from '../common/ErrorCard';
import { isFinishedWorktree, useProjectWorktrees } from './useProjectWorktrees';

export function ProjectWorktreeList({ projectId }: { projectId: string }) {
  const { trees, loading, error, refresh } = useProjectWorktrees(projectId);
  const [armed, setArmed] = useState<ProjectWorktreeView | null>(null);
  const [challenge, setChallenge] = useState<ConfirmChallenge | null>(null);
  const [discarded, setDiscarded] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [discardError, setDiscardError] = useState<AppError | null>(null);

  async function discard(tree: ProjectWorktreeView, confirmation?: ConfirmChallenge): Promise<void> {
    if (busy) return;
    setBusy(true);
    setArmed(tree);
    setChallenge(null);
    setDiscardError(null);
    try {
      await ipc.projectWorktreeDiscard({
        worktreeId: tree.id,
        ...(confirmation && { confirm: confirmation.gate }),
      });
      setDiscarded(tree.branch);
      setArmed(null);
      refresh();
    } catch (failure) {
      const appError = toAppError(failure);
      const next = readConfirmChallenge(appError, 'discard_worktree');
      if (next) setChallenge(next);
      else setDiscardError(appError);
    } finally {
      setBusy(false);
    }
  }

  function cancel(): void {
    setArmed(null);
    setChallenge(null);
    setDiscardError(null);
  }

  return (
    <section className="audit-section" aria-label="项目工作树">
      <header className="audit-section-head">
        <h4>项目工作树</h4>
        <button
          type="button"
          className="icon-btn sm"
          title="刷新工作树"
          aria-label="刷新工作树"
          disabled={loading || armed !== null}
          onClick={refresh}
        >
          <Icon icon={RotateCw} size="xs" />
        </button>
      </header>
      {loading && (
        <p className="audit-muted" role="status">
          正在读取工作树…
        </p>
      )}
      {error && (
        <ErrorCard compact error={error} where="项目工作树" onRetry={refresh} retryMode="always" />
      )}
      {!loading && !error && trees.length === 0 && (
        <p className="audit-muted">当前项目没有隔离工作树。</p>
      )}
      {trees.length > 0 && (
        <ul className="audit-rows" aria-label="工作树列表" aria-busy={loading}>
          {trees.map((tree) => (
            <li key={tree.id}>
              <div className="audit-row-head">
                <strong>{tree.branch}</strong>
                <span className="pill-badge">
                  {tree.discardedAt !== null
                    ? '已丢弃'
                    : isFinishedWorktree(tree)
                      ? '已保留'
                      : '使用中'}
                </span>
              </div>
              <p className="audit-muted">
                {ORCH_STATE_LABEL[tree.runState]} · 基准{' '}
                <code title={tree.baseSha}>{tree.baseSha.slice(0, 8)}</code>
              </p>
              <code className="m4-path">{tree.path}</code>
              {isFinishedWorktree(tree) && (
                <div className="remedy-row">
                  <button
                    type="button"
                    className="btn-subtle btn-sm"
                    disabled={
                      loading || busy || !!error || (armed !== null && armed.id !== tree.id)
                    }
                    aria-label={`丢弃工作树 ${tree.branch}`}
                    aria-expanded={armed?.id === tree.id}
                    onClick={() => void discard(tree)}
                  >
                    <Icon icon={Trash2} size="xs" />
                    丢弃工作树…
                  </button>
                </div>
              )}
              {armed?.id === tree.id && (
                <ConfirmGate
                  action="丢弃工作树"
                  target={tree.branch}
                  impact="将移除该隔离工作树及其中未提交的文件，不影响项目主目录。"
                  risk="未提交的修改会一并删除且无法从此处恢复；如需保留，请先在该工作树中提交或复制。"
                  challenge={challenge}
                  danger
                  busy={busy}
                  confirmDisabled={challenge === null || loading || error !== null || !isFinishedWorktree(tree)}
                  onCancel={cancel}
                  onConfirm={async () => {
                    if (challenge) await discard(tree, challenge);
                  }}
                >
                  {busy && challenge === null && (
                    <p className="remedy-note" role="status">
                      正在向后端申请确认摘要…
                    </p>
                  )}
                  {discardError && <ErrorCard compact error={discardError} where="丢弃工作树" />}
                </ConfirmGate>
              )}
            </li>
          ))}
        </ul>
      )}
      {discarded && (
        <p className="remedy-note" role="status">
          已丢弃工作树：{discarded}
        </p>
      )}
    </section>
  );
}
