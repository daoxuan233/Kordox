import type {
  ErrorCode, MemoryCandidateResolveReq, MemoryCandidatesListReq, MemoryCandidatesPage,
  MemoryCandidateView, MemoryResolveReceipt,
} from '../types';
import type { approvalHistory } from './approval';
import { sha256Hex } from './fixtures';

export function createMemoryMock(
  projectId: string | undefined,
  fail: (code: ErrorCode, message: string) => never,
  approvals: ReturnType<typeof approvalHistory>,
) {
  const receipts = new Map<string, MemoryResolveReceipt>();
  const pending = new Map<string, MemoryCandidateView>();
  if (projectId) {
    for (const [id, title, markdown] of [
      ['2', 'Check replay behavior', 'Verify that replaying a request never creates a second record.'],
      ['1', 'Preserve caller input', 'Review changes to request normalization for lost fields.'],
    ]) {
      const candidateId = 'memory-candidate-' + id;
      const payload = { markdown };
      pending.set(candidateId, {
        projectId, candidateId, captureId: 'memory-capture-1', kind: 'soft_rule', title,
        rationale: 'Review intent cannot be inferred from syntax alone.', pathPrefix: 'src/ipc/',
        payload, payloadSha256: sha256Hex(JSON.stringify(payload)),
      });
    }
  }

  return {
    memory_candidates_list({ projectId: project, cursor }: MemoryCandidatesListReq): MemoryCandidatesPage {
      if (!project?.trim() || (cursor != null && (!cursor || cursor.length > 128 || cursor.includes('\0')))) {
        fail('INVALID_ARGUMENT', 'Invalid memory query');
      }
      const items = [...pending.values()].filter(
        (item) => item.projectId === project && (!cursor || item.candidateId < cursor),
      );
      return { available: true, items: structuredClone(items), failedCaptures: [], nextCursor: null };
    },
    memory_candidate_resolve({ candidateId, scope, requestId }: MemoryCandidateResolveReq): MemoryResolveReceipt {
      if (!requestId || !/^.{16,128}$/us.test(requestId) || !['dir', 'repo', 'none'].includes(scope)) {
        fail('INVALID_ARGUMENT', 'Invalid memory resolution');
      }
      const prior = receipts.get(requestId);
      if (prior) {
        if (prior.candidateId !== candidateId || prior.resolution !== scope) {
          fail('REQUEST_REPLAYED', 'Memory resolution does not match the original request');
        }
        return { ...prior };
      }
      if (!pending.has(candidateId)) fail('INVALID_ARGUMENT', 'Unknown or resolved candidate');
      const receipt: MemoryResolveReceipt = {
        candidateId, resolution: scope,
        itemId: scope === 'none' ? null : 'item-' + candidateId,
        syncState: scope === 'none' ? null : 'pending_sync',
      };
      approvals.record('memory.candidate.resolve', candidateId, 't1', 'succeeded', { receipt }, requestId);
      pending.delete(candidateId);
      receipts.set(requestId, receipt);
      return { ...receipt };
    },
  };
}
