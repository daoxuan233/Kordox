/**
 * merge-queue · 合入审阅面板「合入队列」小节（'merge-review.panel'）。
 *
 * - 数据：merge_queue_get({ projectId, targetWorktreeId? })——合入目标取自 ctx.worktreeRef（项目主目录时省略）。
 * - 只读展示：队列条目（序号 / 集成序 / 状态，本卡条目标注「本卡」）、集成顺序、最近一次二分定位结论（含逐条验证回退）。
 * - 就绪批次：批次摘要与目标基线、文件清单（服务端游标分页，游标失效时整体重读）、范围外路径逐条勾选确认。
 * - 「应用批次」：ConfirmGate 复述服务端签发的确认摘要后调用 merge_queue_apply；expected* 三项原样取自同一份读取结果，
 *   幂等键在同一次确认内复用。批次 / 目标已变化（过期或摘要不符）时重新读取并提示重新核对；服务端要求重新确认时
 *   以新的挑战重新确认。成功后刷新队列并只读展示回执。
 * - 回滚 / 中断态只读：只展示回执与条目状态，不提供任何新的命令入口。
 */

import './mergeQueue.css';
import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ipc } from '../../ipc/client';
import { hasErrorCode, toAppError } from '../../ipc/errors';
import type { MergeBatchReceipt, MergeQueueView } from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { ConfirmGate } from '../../components/common/ConfirmGate';
import { digestPreview, readConfirmChallenge, type ConfirmChallenge } from '../../components/common/confirmationCopy';
import { describeError } from '../../components/common/errorCatalog';

type Entry = MergeQueueView['entries'][number];
type ReadyBatch = NonNullable<MergeQueueView['readyBatch']>;
type BatchFile = ReadyBatch['files'][number];
type Bisection = NonNullable<MergeQueueView['lastBisection']>;

const ENTRY_STATE_LABEL: Readonly<Record<string, string>> = {
  queued: '排队中',
  blocked: '等待前序条目',
  integrating: '集成中',
  verifying: '验证中',
  passed: '验证通过',
  batched: '已成批，待应用',
  applied: '已应用',
  failed_verify: '验证未通过',
  bisecting: '二分定位中',
  conflicted: '存在冲突',
  ejected: '已移出队列',
  mediating: '冲突调解中',
  stale: '已过期',
  superseded: '已被新版本取代',
  cancelled: '已取消',
};

const CHANGE_LABEL: Readonly<Record<string, string>> = {
  added: '新增',
  modified: '修改',
  deleted: '删除',
  renamed: '重命名',
};

const BISECTION_LABEL: Readonly<Record<string, string>> = {
  pair: '两条变更组合后未通过验证',
  self: '单条变更自身未通过验证',
  multi: '多条变更共同导致未通过验证',
  inconclusive: '未能定位到具体变更',
};

function label(map: Readonly<Record<string, string>>, value: string, fallback: string): string {
  return Object.hasOwn(map, value) ? map[value] : fallback;
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

function newIdempotencyKey(): string {
  return globalThis.crypto?.randomUUID?.() ?? `mq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function errorText(error: unknown): string {
  const { title, body } = describeError(toAppError(error));
  return body ? `${title}：${body}` : title;
}

interface FilePage {
  batchId: string;
  items: BatchFile[];
  nextCursor: string | null;
}

interface GateState {
  readonly generation: number;
  readonly targetKey: string;
  readonly queueId: string;
  readonly batchId: string;
  readonly expectedBatchDigest: string;
  readonly expectedTargetHead: string;
  readonly expectedTargetState: string;
  readonly approvedOutOfScopePaths: readonly string[];
  readonly challenge: ConfirmChallenge;
  readonly idempotencyKey: string;
}

function freezeGate(snapshot: Omit<GateState, 'idempotencyKey'>): GateState {
  const challenge = Object.freeze({ ...snapshot.challenge, gate: Object.freeze({ ...snapshot.challenge.gate }) });
  return Object.freeze({ ...snapshot, challenge, idempotencyKey: newIdempotencyKey() });
}

export default function MergeQueuePanel({ ctx }: SlotExtensionProps<'merge-review.panel'>) {
  const targetKey = JSON.stringify([ctx.projectId, ctx.worktreeRef ?? '']);
  return <TargetQueue key={targetKey} ctx={ctx} targetKey={targetKey} />;
}

function TargetQueue({ ctx, targetKey }: SlotExtensionProps<'merge-review.panel'> & { targetKey: string }) {
  const { projectId, worktreeRef, runId, taskCardId } = ctx;
  const titleId = useId();
  const [view, setView] = useState<MergeQueueView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [files, setFiles] = useState<FilePage | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [approved, setApproved] = useState<ReadonlySet<string>>(() => new Set());
  const [gate, setGate] = useState<GateState | null>(null);
  const [gateError, setGateError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<MergeBatchReceipt | null>(null);
  const ticket = useRef(0);

  const baseReq = useMemo(
    () => ({ projectId, ...(worktreeRef ? { targetWorktreeId: worktreeRef } : {}) }),
    [projectId, worktreeRef],
  );

  const load = useCallback(async (): Promise<void> => {
    const mine = ++ticket.current;
    setGate(null);
    setGateError(null);
    setBusy(false);
    setMoreBusy(false);
    setView(null);
    setFiles(null);
    setLoadError(null);
    setApproved(new Set());
    try {
      const next = await ipc.mergeQueueGet(baseReq);
      if (mine !== ticket.current) return;
      setView(next);
      setFiles(
        next.readyBatch
          ? { batchId: next.readyBatch.batchId, items: next.readyBatch.files, nextCursor: next.readyBatch.nextCursor }
          : null,
      );
    } catch (error) {
      if (mine !== ticket.current) return;
      setLoadError(errorText(error));
    }
  }, [baseReq]);

  useLayoutEffect(() => {
    if (projectId) void load();
    return () => { ++ticket.current; };
  }, [load, projectId]);

  const batch = view?.readyBatch ?? null;
  const entries = view?.entries ?? [];
  const pendingScope = batch ? batch.outOfScopePaths.filter((path) => !approved.has(path)) : [];
  const readOnly = Boolean(view?.interruptedMergeId);
  const canApply = Boolean(view?.queueId && batch && !readOnly && !moreBusy && !busy && pendingScope.length === 0);

  const entryName = (entryId: string | null): string | null => {
    if (!entryId) return null;
    const hit = entries.find((entry) => entry.entryId === entryId);
    return hit ? `#${hit.seq}` : '已移出队列的条目';
  };

  const loadMore = async (): Promise<void> => {
    if (!files?.nextCursor || !batch || moreBusy || busy) return;
    const mine = ++ticket.current;
    setGate(null);
    setGateError(null);
    setMoreBusy(true);
    try {
      const next = await ipc.mergeQueueGet({ ...baseReq, cursor: files.nextCursor });
      if (mine !== ticket.current) return;
      const page = next.readyBatch;
      if (page && next.queueId === view?.queueId && !next.interruptedMergeId &&
          page.batchId === batch.batchId && page.batchDigest === batch.batchDigest &&
          page.targetHead === batch.targetHead && page.targetState === batch.targetState) {
        setView(next);
        setFiles((current) =>
          current && current.batchId === page.batchId
            ? { batchId: current.batchId, items: [...current.items, ...page.files], nextCursor: page.nextCursor }
            : current,
        );
      } else {
        setNotice('批次已变化，已重新读取；请重新核对后再应用。');
        await load();
      }
    } catch (error) {
      if (mine !== ticket.current) return;
      if (hasErrorCode(error, 'SANDBOX_MERGE_STALE', 'CONFIRM_DIGEST_MISMATCH')) {
        setNotice('文件清单分页已失效，已重新读取批次；请重新核对后再应用。');
        await load();
      } else {
        setView(null);
        setFiles(null);
        setLoadError(errorText(error));
      }
    } finally {
      if (mine === ticket.current) setMoreBusy(false);
    }
  };

  const openGate = (): void => {
    if (!view?.queueId || !batch || !canApply || gate) return;
    setNotice(null);
    setGateError(null);
    setGate(freezeGate({
      generation: ticket.current,
      targetKey,
      queueId: view.queueId,
      batchId: batch.batchId,
      expectedBatchDigest: batch.batchDigest,
      expectedTargetHead: batch.targetHead,
      expectedTargetState: batch.targetState,
      approvedOutOfScopePaths: Object.freeze([...batch.outOfScopePaths]),
      challenge: { gate: batch.confirm, tier: null, summary: null },
    }));
  };

  const apply = async (): Promise<void> => {
    if (!gate || busy || gate.targetKey !== targetKey || gate.generation !== ticket.current) return;
    setBusy(true);
    setGateError(null);
    try {
      const result = await ipc.mergeQueueApply({
        queueId: gate.queueId,
        batchId: gate.batchId,
        expectedBatchDigest: gate.expectedBatchDigest,
        expectedTargetHead: gate.expectedTargetHead,
        expectedTargetState: gate.expectedTargetState,
        idempotencyKey: gate.idempotencyKey,
        ...(gate.approvedOutOfScopePaths.length ? { approvedOutOfScopePaths: [...gate.approvedOutOfScopePaths] } : {}),
        confirm: gate.challenge.gate,
      });
      if (gate.generation !== ticket.current) return;
      setReceipt(result);
      setNotice(null);
      await load();
    } catch (raw) {
      if (gate.generation !== ticket.current) return;
      const error = toAppError(raw);
      if (hasErrorCode(error, 'SANDBOX_MERGE_STALE', 'CONFIRM_DIGEST_MISMATCH')) {
        setNotice('批次或合入目标已变化，已重新读取；请重新核对后再应用。');
        await load();
        return;
      }
      const challenge = readConfirmChallenge(error);
      if (challenge) {
        // 服务端签发了新的确认挑战：换新幂等键，由用户重新确认
        setGate(freezeGate({ ...gate, challenge }));
        return;
      }
      setGateError(errorText(error));
    } finally {
      if (gate.generation === ticket.current) setBusy(false);
    }
  };

  const integration = entries
    .filter((entry): entry is Entry & { integrationPos: number } => entry.integrationPos !== null)
    .sort((a, b) => a.integrationPos - b.integrationPos);

  return (
    <section className="np-section mq-panel" aria-labelledby={titleId} data-testid="merge-queue-panel">
      <div className="np-section-head">
        <h3 id={titleId}>合入队列</h3>
      </div>

      {!projectId && <p className="np-empty">未选择项目，暂无合入队列。</p>}
      {projectId && !view && !loadError && (
        <p className="np-status" role="status">
          正在读取合入队列…
        </p>
      )}
      {loadError && (
        <p className="remedy-note tone-warn" role="alert">
          暂时无法读取合入队列：{loadError}
          <button type="button" className="btn-subtle btn-sm" onClick={() => void load()}>重新读取</button>
        </p>
      )}
      {notice && (
        <p className="remedy-note tone-info" role="status" data-testid="merge-queue-notice">
          {notice}
        </p>
      )}

      {view && (
        <>
          {view.interruptedMergeId && (
            <p className="remedy-note tone-warn" role="note" data-testid="merge-queue-interrupted">
              上一次合入在途中断，队列已转为只读：请先在合入审阅中完成恢复，这里只展示回执与条目状态。
            </p>
          )}

          {entries.length === 0 ? (
            <p className="np-empty">队列中没有条目。</p>
          ) : (
            <ul className="m4-change-list mq-entries" aria-label="队列条目">
              {[...entries]
                .sort((a, b) => a.seq - b.seq)
                .map((entry) => (
                  <li key={entry.entryId} data-entry-state={entry.state}>
                    <span className="mq-seq">#{entry.seq}</span> 任务卡 <code>{entry.taskCardId}</code> 第 {entry.attempt} 次执行 ·{' '}
                    {entry.integrationPos === null ? '未进入集成序' : `集成序 ${entry.integrationPos}`} ·{' '}
                    <span className="mq-state">{label(ENTRY_STATE_LABEL, entry.state, '其他状态')}</span>
                    {entry.runId === runId && entry.taskCardId === taskCardId && <span className="mq-mine">本卡</span>}
                  </li>
                ))}
            </ul>
          )}

          {integration.length > 0 && (
            <p className="mq-order" data-testid="merge-queue-order">
              集成顺序：{integration.map((entry) => `#${entry.seq}`).join(' → ')}
            </p>
          )}

          {view.lastBisection && <BisectionNote bisection={view.lastBisection} entryName={entryName} />}

          {batch ? (
            <div className="mq-batch" data-testid="merge-queue-batch">
              <dl className="dd-facts">
                <div>
                  <dt>就绪批次</dt>
                  <dd>
                    <code title={batch.batchId}>{shortSha(batch.batchId)}</code>
                  </dd>
                </div>
                <div>
                  <dt>批次摘要</dt>
                  <dd>
                    <code title={batch.batchDigest} data-testid="merge-queue-batch-digest">
                      {digestPreview(batch.batchDigest)}
                    </code>
                  </dd>
                </div>
                <div>
                  <dt>目标基线</dt>
                  <dd>
                    <code title={batch.targetHead}>{shortSha(batch.targetHead)}</code>
                  </dd>
                </div>
              </dl>

              <ul className="m4-change-list mq-files" aria-label="批次文件">
                {(files?.batchId === batch.batchId ? files.items : batch.files).map((file) => (
                  <li key={file.path}>
                    <span className="mq-change">{label(CHANGE_LABEL, file.change, '变更')}</span> <code>{file.path}</code>
                  </li>
                ))}
              </ul>
              {files?.batchId === batch.batchId && files.nextCursor && (
                <button type="button" className="btn-subtle btn-sm" disabled={moreBusy || busy} onClick={() => void loadMore()}>
                  {moreBusy ? '正在读取…' : '加载更多文件'}
                </button>
              )}

              {batch.outOfScopePaths.length > 0 && (
                <fieldset className="mq-scope" data-testid="merge-queue-out-of-scope">
                  <legend>以下路径超出任务卡声明的写入范围，请逐条确认是否允许写入</legend>
                  {batch.outOfScopePaths.map((path) => (
                    <label key={path} className="mq-scope-item">
                      <input
                        type="checkbox"
                        checked={approved.has(path)}
                        disabled={readOnly || busy || gate !== null || moreBusy}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setApproved((current) => {
                            const next = new Set(current);
                            if (checked) next.add(path);
                            else next.delete(path);
                            return next;
                          });
                        }}
                      />
                      <span>
                        允许写入 <code>{path}</code>
                      </span>
                    </label>
                  ))}
                  {pendingScope.length > 0 && <p className="np-hint">还有 {pendingScope.length} 条范围外路径未确认。</p>}
                </fieldset>
              )}

              {!readOnly && !gate && (
                <div className="mq-actions">
                  <button type="button" className="btn-solid btn-sm" disabled={!canApply} onClick={openGate}>
                    应用批次
                  </button>
                </div>
              )}

              {gate && (
                <ConfirmGate
                  action="应用批次"
                  target={gate.batchId}
                  impact="批次内的全部变更将写入合入目标的工作树（不会自动提交）；应用前已保存合入前快照。"
                  challenge={gate.challenge}
                  busy={busy}
                  onCancel={() => setGate(null)}
                  onConfirm={apply}
                >
                  {gate.approvedOutOfScopePaths.length > 0 && (
                    <p className="np-hint">已逐条确认 {gate.approvedOutOfScopePaths.length} 条范围外路径。</p>
                  )}
                  {gateError && (
                    <p className="remedy-note tone-warn" role="alert">
                      {gateError}
                    </p>
                  )}
                </ConfirmGate>
              )}
            </div>
          ) : (
            <p className="np-empty">当前没有待应用的批次。</p>
          )}
        </>
      )}

      {receipt && (
        <div className="mq-receipt" role="status" data-testid="merge-queue-receipt">
          <p>
            <strong>批次已应用</strong> · {receipt.message}
          </p>
          <dl className="dd-facts">
            <div>
              <dt>已应用条目</dt>
              <dd>
                {receipt.applied.length === 0
                  ? '无'
                  : receipt.applied.map(({ entryId }) => entryName(entryId) ?? entryId).join('、')}
              </dd>
            </div>
            <div>
              <dt>合入前快照</dt>
              <dd>
                <code>{receipt.shadowRef}</code>
              </dd>
            </div>
            <div>
              <dt>应用后基线</dt>
              <dd>
                <code title={receipt.targetHeadAfter}>{shortSha(receipt.targetHeadAfter)}</code>
              </dd>
            </div>
            <div>
              <dt>工作树状态摘要</dt>
              <dd>
                <code title={receipt.postMergeState}>{digestPreview(receipt.postMergeState)}</code>
              </dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}

function BisectionNote({ bisection, entryName }: { bisection: Bisection; entryName: (id: string | null) => string | null }) {
  const culprit = entryName(bisection.culpritEntryId);
  const partner = entryName(bisection.partnerEntryId);
  return (
    <div className="mq-bisection" data-testid="merge-queue-bisection">
      <p>
        最近一次二分定位：{label(BISECTION_LABEL, bisection.result, '结论未识别')}
        {culprit && ` · 定位到 ${culprit}`}
        {partner && `（与 ${partner} 组合后出现）`}
      </p>
      {bisection.fallback === 'serial' && (
        <p className="remedy-note tone-info" data-testid="merge-queue-serial-fallback">
          二分定位的前提不成立，已改为逐条验证。
        </p>
      )}
    </div>
  );
}
