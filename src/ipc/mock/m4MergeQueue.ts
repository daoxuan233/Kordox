import type {
  ErrorCode, MergeBatchReceipt, MergeQueueApplyReq, MergeQueueGetReq, MergeQueueView,
} from '../types';

export function createMergeQueueMock(fail: (code: ErrorCode, message: string, detail?: unknown) => never) {
  const queues = new Map<string, MergeQueueView>();
  const receipts = new Map<string, { payload: string; receipt: MergeBatchReceipt }>();

  function get(req: MergeQueueGetReq): MergeQueueView {
    if (req.cursor != null) fail('SANDBOX_MERGE_STALE', '批次分页已失效');
    const queueId = JSON.stringify([req.projectId, req.targetWorktreeId ?? null]);
    let view = queues.get(queueId);
    if (!view) {
      const id = queues.size + 1;
      view = {
        queueId,
        entries: [{
          entryId: `entry-${id}`, runId: `run-${id}`, taskCardId: 'TC-01', attempt: 1,
          seq: 1, integrationPos: 1, state: 'batched',
        }],
        readyBatch: {
          batchId: `batch-${id}`, batchDigest: 'a'.repeat(64), targetHead: 'b'.repeat(40),
          targetState: 'c'.repeat(64), files: [{ path: 'src/main.ts', change: 'modified', sha256: 'd'.repeat(64) }],
          nextCursor: null, outOfScopePaths: [],
          confirm: { reason: 'sandbox_merge', digest: id.toString(16).padStart(64, '0') },
        },
        lastBisection: null, interruptedMergeId: null,
      };
      queues.set(queueId, view);
    }
    return structuredClone(view);
  }

  function apply(req: MergeQueueApplyReq): MergeBatchReceipt {
    const size = new TextEncoder().encode(req.idempotencyKey).length;
    if (size < 16 || size > 128 || /\s/u.test(req.idempotencyKey)) fail('INVALID_ARGUMENT', '幂等键无效');
    const paths = [...(req.approvedOutOfScopePaths ?? [])].sort();
    const payload = JSON.stringify([req.queueId, req.batchId, req.expectedBatchDigest, req.expectedTargetHead,
      req.expectedTargetState, paths, req.confirm?.reason, req.confirm?.digest]);
    const prior = receipts.get(req.idempotencyKey);
    if (prior) {
      if (prior.payload !== payload) fail('IDEMPOTENCY_CONFLICT', '幂等键已用于其他请求');
      return structuredClone(prior.receipt);
    }
    const view = queues.get(req.queueId);
    const batch = view?.readyBatch;
    if (!view || !batch || batch.batchId !== req.batchId || batch.batchDigest !== req.expectedBatchDigest
      || batch.targetHead !== req.expectedTargetHead || batch.targetState !== req.expectedTargetState) {
      return fail('SANDBOX_MERGE_STALE', '批次已变更');
    }
    if (!req.confirm) return fail('CONFIRMATION_REQUIRED', '请确认合入批次', { ...batch.confirm, tier: 't2' });
    if (paths.length || req.confirm.reason !== batch.confirm.reason || req.confirm.digest !== batch.confirm.digest) {
      return fail('CONFIRM_DIGEST_MISMATCH', '批次确认已变更');
    }
    const receipt: MergeBatchReceipt = {
      batchId: batch.batchId, shadowRef: `refs/kordox/shadows/pre-merge/${batch.batchId}`,
      applied: view.entries.map(({ entryId }) => ({ entryId, mergeId: `merge-${entryId}` })),
      targetHeadAfter: batch.targetHead, postMergeState: 'e'.repeat(64), message: '已写入工作树，请自行提交',
    };
    view.readyBatch = null;
    view.entries.forEach((entry) => { entry.state = 'applied'; entry.integrationPos = null; });
    receipts.set(req.idempotencyKey, { payload, receipt });
    return structuredClone(receipt);
  }

  return { get, apply };
}
