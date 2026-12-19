import type {
  MemoryCandidateResolveReq, MemoryItemReq, MemoryItemView, MemoryItemsListReq,
  MemoryItemsPage, MemoryRetireReceipt, MemoryRetireSuggestionsReq,
} from '../types';
import { sha256Hex } from './fixtures';
import { createMemoryMock } from './m4Memory';

export function createMemoryRulesMock(...args: Parameters<typeof createMemoryMock>) {
  const [projectId, fail, approvals] = args;
  const pending = createMemoryMock(...args);
  const items = new Map<string, MemoryItemView>();
  const now = Date.now();
  const age = 90 * 86_400_000;

  function active(itemId: string) {
    const item = items.get(itemId);
    if (!item || item.state !== 'active') return fail('INVALID_ARGUMENT', 'Unknown or retired memory item');
    return item;
  }

  function forProject(id: string) {
    if (!id?.trim()) fail('INVALID_ARGUMENT', 'Missing project');
    return [...items.values()].filter((item) => item.projectId === id);
  }

  if (projectId) {
    const rule: MemoryItemView = {
      projectId, itemId: 'item-history', ruleId: 'R-PRIO', candidateId: null, title: 'Check review order',
      kind: 'soft_rule', scopePrefix: '', filePath: '.kordox/rules/R-PRIO.md',
      contentSha256: sha256Hex('Check review order'), syncState: 'synced', syncedAt: now - age,
      state: 'active', hitCount: 0, lastHitAt: null, retireSuggestedAt: now, retiredAt: null, createdAt: now - age,
    };
    items.set(rule.itemId, rule);
    items.set('item-test', {
      ...rule, itemId: 'item-test', ruleId: 'R-TEST', title: 'Retry regression', kind: 'regression_test',
      filePath: 'tests/retry.rs', contentSha256: sha256Hex('fn retry() {}'), syncState: 'pending_sync',
      syncedAt: null, retireSuggestedAt: null,
    });
  }

  const candidates = {
    ...pending,
    memory_candidate_resolve(req: MemoryCandidateResolveReq) {
      const candidate = projectId && pending.memory_candidates_list({ projectId }).items
        .find((row) => row.candidateId === req.candidateId);
      const receipt = pending.memory_candidate_resolve(req);
      if (candidate && receipt.itemId) {
        const ruleId = candidate.candidateId.endsWith('1') ? 'R-WGAP' : 'R-XLMG';
        items.set(receipt.itemId, {
          itemId: receipt.itemId, projectId: candidate.projectId, ruleId, candidateId: candidate.candidateId,
          title: candidate.title, kind: candidate.kind, scopePrefix: req.scope === 'dir' ? candidate.pathPrefix : '',
          filePath: '.kordox/rules/' + ruleId + '.md', contentSha256: sha256Hex(candidate.payload.markdown),
          syncState: 'pending_sync', syncedAt: null, state: 'active', hitCount: 0, lastHitAt: null,
          retireSuggestedAt: null, retiredAt: null, createdAt: Date.now(),
        });
      }
      return receipt;
    },
  };

  const rules = {
    memory_items_list({ projectId: id, cursor, state }: MemoryItemsListReq): MemoryItemsPage {
      if ((state != null && !['active', 'retired'].includes(state)) ||
          (cursor != null && (!cursor || cursor.length > 128 || cursor.includes('\0')))) {
        fail('INVALID_ARGUMENT', 'Invalid memory query');
      }
      const rows = forProject(id).filter((item) => (!state || state === item.state) && (!cursor || item.itemId < cursor))
        .sort((a, b) => b.itemId.localeCompare(a.itemId));
      return {
        items: structuredClone(rows.slice(0, 20)), nextCursor: rows.length > 20 ? rows[19].itemId : null,
        blocks: id === projectId ? ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'].map((file) => ({
          file, state: 'ok' as const, evicted: [],
        })) : [],
      };
    },
    memory_item_sync({ itemId }: MemoryItemReq): MemoryItemView {
      const item = active(itemId);
      if (item.syncState !== 'synced') {
        item.syncState = 'synced';
        item.syncedAt = Date.now();
        if (item.kind === 'regression_test') {
          approvals.record('memory.item.sync', itemId, 't1', 'succeeded', { projectId, filePath: item.filePath });
        }
      }
      return { ...item };
    },
    memory_retire_suggestions({ projectId: id }: MemoryRetireSuggestionsReq): MemoryItemView[] {
      const cutoff = Date.now() - age;
      return structuredClone(forProject(id).filter((item) => item.state === 'active' && item.kind !== 'regression_test'
        && item.createdAt <= cutoff && (item.lastHitAt == null || item.lastHitAt < cutoff)));
    },
    memory_item_retire({ itemId }: MemoryItemReq): MemoryRetireReceipt {
      const item = active(itemId);
      if (item.kind === 'regression_test') fail('INVALID_ARGUMENT', 'Regression tests cannot be retired');
      item.state = 'retired';
      item.retiredAt = Date.now();
      item.retireSuggestedAt = null;
      approvals.record('memory.item.retire', itemId, 't1', 'succeeded', { projectId, fileKept: false });
      return { itemId, fileKept: false };
    },
  };
  return { candidates, rules };
}
