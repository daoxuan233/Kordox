import { useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type {
  OrchestrationRunView,
  SandboxMergeRes,
  SandboxOutputView,
  TaskCardView,
} from '../../ipc/types';
import { refreshAfterWriteLockConflict } from '../../state/projectWriteLock';
import { BridgeConfirmation } from '../common/BridgeConfirmation';
import { ErrorCard } from '../common/ErrorCard';
import { isFinishedWorktree, useProjectWorktrees } from '../drawer/useProjectWorktrees';
import { CHANGE_KIND_LABEL } from './orchMeta';

export function SandboxMergeReview({
  run,
  card,
  outputs,
  onCancel,
  onMerged,
}: {
  run: OrchestrationRunView;
  card: TaskCardView;
  outputs: SandboxOutputView[];
  onCancel: () => void;
  onMerged: (receipt: SandboxMergeRes) => void;
}) {
  const attempts = [...new Set(outputs.map(({ attempt }) => attempt))].sort((a, b) => b - a);
  const [attempt, setAttempt] = useState(attempts[0]);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const worktrees = useProjectWorktrees(run.projectId);
  const targets = worktrees.trees.filter(isFinishedWorktree);
  const selectedTree = targets.find(({ id }) => id === target);
  const changes = outputs.filter((output) => output.attempt === attempt);
  const outOfScope = changes.some(({ inScope }) => !inScope);
  const invalidTarget =
    target !== '' && (worktrees.loading || worktrees.error !== null || !selectedTree);
  const confirmDisabled = changes.length === 0 || outOfScope || invalidTarget;

  async function merge() {
    if (busy || confirmDisabled) return;
    setBusy(true);
    setError(null);
    try {
      const receipt = await ipc.sandboxMergeOutputs({
        runId: run.id,
        taskCardId: card.id,
        attempt,
        ...(target !== '' ? { targetWorktreeId: target } : {}),
        confirmed: true,
      });
      onMerged(receipt);
    } catch (failure) {
      const appError = toAppError(failure);
      refreshAfterWriteLockConflict(appError, run.projectId);
      setError(appError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <BridgeConfirmation
      action="合入沙箱产出"
      target={card.cardKey}
      impact="确认后将把沙箱产出写入目标工作树，不会自动提交 Git commit。"
      busy={busy}
      confirmDisabled={confirmDisabled}
      onCancel={onCancel}
      onConfirm={merge}
    >
      <div className="remedy-row">
        <label className="m4-field">
          执行次数
          <select
            className="remedy-input"
            value={attempt}
            disabled={busy}
            onChange={(event) => setAttempt(Number(event.target.value))}
          >
            {attempts.map((number, index) => (
              <option key={number} value={number}>
                第 {number} 次{index === 0 ? '（最近有产出）' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="m4-field">
          合入目标
          <select
            className="remedy-input"
            value={target}
            disabled={busy}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">项目主目录</option>
            {target && !selectedTree && (
              <option value={target} disabled>
                所选工作树不可用
              </option>
            )}
            {targets.map((tree) => (
              <option key={tree.id} value={tree.id}>
                {tree.branch}
              </option>
            ))}
          </select>
        </label>
      </div>
      {selectedTree && <code className="m4-path">{selectedTree.path}</code>}
      {worktrees.loading && (
        <p className="remedy-note" role="status">
          正在读取目标工作树…
        </p>
      )}
      {worktrees.error && (
        <ErrorCard
          compact
          error={worktrees.error}
          where="目标工作树"
          onRetry={worktrees.refresh}
          retryMode="always"
        />
      )}
      <strong>待合入 {changes.length} 个文件</strong>
      <ul className="m4-change-list" aria-label="待合入文件">
        {changes.map((output) => (
          <li key={output.relPath}>
            <span className={`tf-out-kind kind-${output.changeKind}`}>
              {CHANGE_KIND_LABEL[output.changeKind]}
            </span>
            <code>{output.relPath}</code>
            {!output.inScope && <span className="tf-out-flag">越界</span>}
          </li>
        ))}
      </ul>
      {outOfScope && <p role="alert">本次产出含越界文件，不能合入。请选择其他执行记录。</p>}
      {error && <ErrorCard compact error={error} where="合入沙箱产出" />}
    </BridgeConfirmation>
  );
}
