/**
 * memory · 节点与模型对话框「记忆」页签（'nodes-modal.tab'）。
 *
 * - part = 'label'：页签标题；part = 'panel'：记忆面板。
 * - 待确认候选：memory_candidates_list——每条候选三选一（记入此目录 / 记入整个仓库 / 不记录），调用
 *   memory_candidate_resolve({ candidateId, scope, requestId })；requestId 为 UUID，同一选择重试时复用。
 *   展示失败的捕获（failedCaptures）。后端返回 available === false 时展示「记忆模块未装配」。
 * - 已记住的条目：memory_items_list——条目同步状态与规则文件状态（已被手动修改 / 规则检查不可用 / 因容量移出）；
 *   未同步的条目提供「同步到工作树」（memory_item_sync）。
 * - 建议淘汰：memory_retire_suggestions；每条一键淘汰（memory_item_retire），并按回执的 fileKept 提示文件去留。
 */

import './memory.css';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { ipc } from '../../ipc/client';
import type {
  MemoryCandidateView,
  MemoryCandidatesPage,
  MemoryItemView,
  MemoryItemsPage,
  MemoryResolveReceipt,
  MemoryRetireReceipt,
  MemoryScope,
} from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { KIND_LABEL, SYNC_LABEL, errorText, formatTime, newRequestId } from './memoryShared';

export const MEMORY_TAB_LABEL = '记忆';

type Block = MemoryItemsPage['blocks'][number];

const BLOCK_LABEL: Readonly<Record<Block['state'], string>> = {
  ok: '正常',
  manually_edited: '已被手动修改：暂停自动写入，请先核对该文件',
  rules_unavailable: '规则检查不可用：其中的结构规则暂不生效',
};

export function resolveReceiptText(receipt: MemoryResolveReceipt, candidate: Pick<MemoryCandidateView, 'title' | 'pathPrefix'>): string {
  if (receipt.resolution === 'none') return `已忽略「${candidate.title}」，不会记入。`;
  const scope = receipt.resolution === 'dir' ? `仅 ${candidate.pathPrefix || '仓库根目录'} 目录` : '整个仓库';
  const sync = receipt.syncState === 'synced' ? '并已同步到工作树' : '，等待同步到工作树';
  return `已记入「${candidate.title}」（${scope}）${sync}。`;
}

export function retireReceiptText(receipt: MemoryRetireReceipt, title: string): string {
  return receipt.fileKept
    ? `已淘汰「${title}」；对应文件仍保留在工作树中，需要时请手动删除。`
    : `已淘汰「${title}」，相关内容已从工作树的规则文件中移除。`;
}

export default function MemoryTab({ ctx }: SlotExtensionProps<'nodes-modal.tab'>) {
  if (ctx.part === 'label') return <>{MEMORY_TAB_LABEL}</>;
  return <MemoryPanel key={ctx.projectId} projectId={ctx.projectId} />;
}

function itemTitle(item: Pick<MemoryItemView, 'title' | 'ruleId'>): string {
  return item.title ?? item.ruleId;
}

type ItemFilter = MemoryItemView['state'] | '';

function appendUnique<T>(previous: T[], next: T[], key: (item: T) => string): T[] {
  return [...new Map([...previous, ...next].map((item) => [key(item), item])).values()];
}

function appendCandidates(previous: MemoryCandidatesPage, next: MemoryCandidatesPage): MemoryCandidatesPage {
  return {
    ...next,
    items: appendUnique(previous.items, next.items, (row) => row.candidateId),
    failedCaptures: appendUnique(previous.failedCaptures, next.failedCaptures, (row) => row.captureId),
  };
}

function appendItems(previous: MemoryItemsPage, next: MemoryItemsPage): MemoryItemsPage {
  return {
    ...next,
    items: appendUnique(previous.items, next.items, (row) => row.itemId),
    blocks: appendUnique(previous.blocks, next.blocks, (row) => row.file),
  };
}

function usePagedList<Page extends { nextCursor: string | null }>(
  enabled: boolean,
  read: (cursor?: string) => Promise<Page>,
  append: (previous: Page, next: Page) => Page,
) {
  const [page, setPage] = useState<Page | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);

  const load = useCallback(async (cursor?: string) => {
    const mine = ++generation.current;
    if (cursor === undefined) setPage(null);
    setLoadError(null);
    setLoading(true);
    try {
      const next = await read(cursor);
      if (mine !== generation.current) return;
      setPage((current) => cursor !== undefined && current ? append(current, next) : next);
    } catch (reason) {
      if (mine === generation.current) setLoadError(errorText(reason));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, [read, append]);

  useLayoutEffect(() => {
    if (enabled) void load();
    else {
      setPage(null);
      setLoadError(null);
      setLoading(false);
    }
    return () => { ++generation.current; };
  }, [enabled, load]);

  return { page, setPage, loadError, loading, load };
}

function MemoryPanel({ projectId }: { projectId: string }) {
  const [filter, setFilter] = useState<ItemFilter>('');
  const readCandidates = useCallback((cursor?: string) =>
    ipc.memoryCandidatesList({ projectId, ...(cursor !== undefined ? { cursor } : {}) }), [projectId]);
  const readItems = useCallback((cursor?: string) =>
    ipc.memoryItemsList({ projectId, ...(filter ? { state: filter } : {}), ...(cursor !== undefined ? { cursor } : {}) }),
  [projectId, filter]);
  const candidates = usePagedList(Boolean(projectId), readCandidates, appendCandidates);
  const available = candidates.page?.available;
  const items = usePagedList(available === true, readItems, appendItems);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<MemoryItemView[] | null>(null);
  const requestIds = useRef(new Map<string, string>());
  const mounted = useRef(true);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  if (!projectId) {
    return (
      <div className="mem-tab" data-testid="memory-tab">
        <p className="np-empty">请先选择项目，再查看记忆。</p>
      </div>
    );
  }

  const resolve = async (candidate: MemoryCandidateView, scope: MemoryScope): Promise<void> => {
    if (busy) return;
    const key = `${candidate.candidateId}|${scope}`;
    const requestId = requestIds.current.get(key) ?? newRequestId();
    requestIds.current.set(key, requestId);
    setBusy(candidate.candidateId);
    setError(null);
    setNotice(null);
    try {
      const receipt = await ipc.memoryCandidateResolve({ candidateId: candidate.candidateId, scope, requestId });
      requestIds.current.delete(key);
      if (!mounted.current) return;
      setNotice(resolveReceiptText(receipt, candidate));
      await candidates.load();
    } catch (reason) {
      if (mounted.current) setError(errorText(reason));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const sync = async (item: MemoryItemView): Promise<void> => {
    if (busy) return;
    setBusy(item.itemId);
    setError(null);
    setNotice(null);
    try {
      const next = await ipc.memoryItemSync({ itemId: item.itemId });
      if (!mounted.current) return;
      items.setPage((current) =>
        current ? { ...current, items: current.items.map((row) => (row.itemId === next.itemId ? next : row)) } : current,
      );
      setNotice(next.syncState === 'synced' ? `已将「${itemTitle(next)}」同步到工作树。` : `「${itemTitle(next)}」${SYNC_LABEL[next.syncState]}。`);
    } catch (reason) {
      if (mounted.current) setError(errorText(reason));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const loadSuggestions = async (): Promise<void> => {
    if (busy) return;
    setBusy('suggestions');
    setError(null);
    try {
      const list = await ipc.memoryRetireSuggestions({ projectId });
      if (mounted.current) setSuggestions(list);
    } catch (reason) {
      if (mounted.current) setError(errorText(reason));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const retire = async (item: MemoryItemView): Promise<void> => {
    if (busy) return;
    setBusy(item.itemId);
    setError(null);
    setNotice(null);
    try {
      const receipt = await ipc.memoryItemRetire({ itemId: item.itemId });
      if (!mounted.current) return;
      setNotice(retireReceiptText(receipt, itemTitle(item)));
      setSuggestions((current) => (current ? current.filter((row) => row.itemId !== receipt.itemId) : current));
      await items.load();
    } catch (reason) {
      if (mounted.current) setError(errorText(reason));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  return (
    <div className="mem-tab" data-testid="memory-tab">
      {notice && (
        <p className="remedy-note tone-info" role="status" data-testid="memory-notice">
          {notice}
        </p>
      )}
      {error && (
        <p className="remedy-note tone-warn" role="alert">
          {error}
        </p>
      )}
      {available === false ? (
        <section className="np-section" data-testid="memory-unavailable">
          <p className="np-hint" role="status">
            记忆模块未装配：当前版本未包含记忆功能。
          </p>
        </section>
      ) : (
        <>
          <CandidatesSection {...candidates} busy={busy} onResolve={resolve} />
          <ItemsSection {...items} busy={busy} onSync={sync} filter={filter} onFilter={setFilter} />
          <RetireSection suggestions={suggestions} busy={busy} onLoad={loadSuggestions} onRetire={retire} />
        </>
      )}
    </div>
  );
}

function CandidatesSection({
  page,
  loadError,
  loading,
  load,
  busy,
  onResolve,
}: {
  page: MemoryCandidatesPage | null;
  loadError: string | null;
  loading: boolean;
  load: (cursor?: string) => Promise<void>;
  busy: string | null;
  onResolve: (candidate: MemoryCandidateView, scope: MemoryScope) => Promise<void>;
}) {
  const titleId = useId();
  return (
    <section className="np-section mem-candidates" aria-labelledby={titleId} data-testid="memory-candidates">
      <div className="np-section-head">
        <h3 id={titleId}>待确认的经验</h3>
        <button type="button" className="btn-subtle btn-sm" disabled={busy !== null} onClick={() => void load()}>刷新</button>
      </div>
      <p className="np-hint">运行中总结出的经验先作为候选，由你决定记入范围；记入后会写进工作树的规则文件。</p>
      {!page && !loadError && (
        <p className="np-status" role="status">
          正在读取候选…
        </p>
      )}
      {loadError && (
        <p className="remedy-note tone-warn" role="alert">
          暂时无法读取候选：{loadError}
        </p>
      )}
      {page && page.failedCaptures.length > 0 && (
        <div className="pol-warn" role="note" data-testid="memory-failed-captures">
          <p>有 {page.failedCaptures.length} 次经验捕获失败，这些运行中的经验没有生成候选：</p>
          <ul className="m4-change-list">
            {page.failedCaptures.map((failure) => (
              <li key={failure.captureId}>
                运行 <code>{failure.runId}</code> · <span title={failure.failure}>捕获失败</span> · {formatTime(failure.updatedAt)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {page && page.items.length === 0 && <p className="np-empty">暂无待确认的经验。</p>}
      {page && page.items.length > 0 && (
        <ul className="mem-list" aria-label="待确认的经验">
          {page.items.map((candidate) => (
            <li key={candidate.candidateId} className="mem-card" data-testid={`memory-candidate-${candidate.candidateId}`}>
              <p className="mem-card-head">
                <strong>{candidate.title}</strong> <span className="mem-kind">{KIND_LABEL[candidate.kind] ?? '其他'}</span>
              </p>
              <p className="mem-meta">{candidate.rationale}</p>
              <p className="mem-meta">
                适用目录 <code>{candidate.pathPrefix || '仓库根目录'}</code>
              </p>
              <div className="mem-actions" role="group" aria-label={`处理「${candidate.title}」`}>
                <button
                  type="button"
                  className="btn-solid btn-sm"
                  disabled={busy !== null}
                  onClick={() => void onResolve(candidate, 'dir')}
                >
                  记入此目录
                </button>
                <button
                  type="button"
                  className="btn-subtle btn-sm"
                  disabled={busy !== null}
                  onClick={() => void onResolve(candidate, 'repo')}
                >
                  记入整个仓库
                </button>
                <button
                  type="button"
                  className="btn-subtle btn-sm"
                  disabled={busy !== null}
                  onClick={() => void onResolve(candidate, 'none')}
                >
                  不记录
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {page && page.nextCursor !== null && (
        <button type="button" className="btn-subtle btn-sm" disabled={loading || busy !== null} onClick={() => void load(page.nextCursor ?? undefined)}>
          加载更多
        </button>
      )}
    </section>
  );
}

function ItemsSection({
  page,
  loadError,
  loading,
  load,
  filter,
  onFilter,
  busy,
  onSync,
}: {
  page: MemoryItemsPage | null;
  loadError: string | null;
  loading: boolean;
  load: (cursor?: string) => Promise<void>;
  filter: ItemFilter;
  onFilter: (filter: ItemFilter) => void;
  busy: string | null;
  onSync: (item: MemoryItemView) => Promise<void>;
}) {
  const titleId = useId();
  return (
    <section className="np-section mem-items" aria-labelledby={titleId} data-testid="memory-items">
      <div className="np-section-head">
        <h3 id={titleId}>已记住的经验</h3>
        <select aria-label="条目状态" value={filter} disabled={busy !== null} onChange={(event) => onFilter(event.target.value as ItemFilter)}>
          <option value="">全部状态</option>
          <option value="active">生效中</option>
          <option value="retired">已淘汰</option>
        </select>
        <button type="button" className="btn-subtle btn-sm" disabled={busy !== null || !page && !loadError} onClick={() => void load()}>刷新</button>
      </div>
      {!page && !loadError && (
        <p className="np-status" role="status">
          正在读取…
        </p>
      )}
      {loadError && (
        <p className="remedy-note tone-warn" role="alert">
          暂时无法读取已记住的经验：{loadError}
        </p>
      )}
      {page && page.blocks.length > 0 && (
        <ul className="m4-change-list" aria-label="规则文件状态" data-testid="memory-blocks">
          {page.blocks.map((block) => (
            <li key={block.file} data-block-state={block.state}>
              <code>{block.file}</code> · {BLOCK_LABEL[block.state] ?? '其他状态'}
              {block.evicted.length > 0 && (
                <span className="mem-evicted" data-testid="memory-block-evicted">
                  {' '}
                  · 因容量限制已移出 {block.evicted.length} 条：{block.evicted.join('、')}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {page && page.items.length === 0 && <p className="np-empty">还没有记住的经验。</p>}
      {page && page.items.length > 0 && (
        <ul className="mem-list" aria-label="已记住的经验">
          {page.items.map((item) => (
            <li
              key={item.itemId}
              className="mem-card"
              data-testid={`memory-item-${item.itemId}`}
              data-sync-state={item.syncState}
              data-item-state={item.state}
            >
              <p className="mem-card-head">
                <strong title={item.filePath}>{itemTitle(item)}</strong> <span className="mem-kind">{KIND_LABEL[item.kind] ?? '其他'}</span>
              </p>
              <p className="mem-meta">
                {item.scopePrefix ? (
                  <>
                    适用目录 <code>{item.scopePrefix}</code>
                  </>
                ) : (
                  '适用整个仓库'
                )}{' '}
                · {item.state === 'retired' ? '已淘汰' : SYNC_LABEL[item.syncState]} · 命中 {item.hitCount} 次
              </p>
              {item.state === 'active' && item.syncState !== 'synced' && (
                <div className="mem-actions">
                  <button type="button" className="btn-subtle btn-sm" disabled={busy !== null} onClick={() => void onSync(item)}>
                    同步到工作树
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {page && page.nextCursor !== null && (
        <button type="button" className="btn-subtle btn-sm" disabled={loading || busy !== null} onClick={() => void load(page.nextCursor ?? undefined)}>
          加载更多
        </button>
      )}
    </section>
  );
}

function RetireSection({
  suggestions,
  busy,
  onLoad,
  onRetire,
}: {
  suggestions: MemoryItemView[] | null;
  busy: string | null;
  onLoad: () => Promise<void>;
  onRetire: (item: MemoryItemView) => Promise<void>;
}) {
  const titleId = useId();
  return (
    <section className="np-section mem-retire" aria-labelledby={titleId} data-testid="memory-retire">
      <div className="np-section-head">
        <h3 id={titleId}>建议淘汰</h3>
      </div>
      <p className="np-hint">长期没有命中的经验可以淘汰，淘汰后不再写入规则文件。</p>
      <div className="mem-actions">
        <button type="button" className="btn-subtle btn-sm" disabled={busy !== null} onClick={() => void onLoad()}>
          查看建议淘汰
        </button>
      </div>
      {suggestions && suggestions.length === 0 && <p className="np-empty">暂无建议淘汰的经验。</p>}
      {suggestions && suggestions.length > 0 && (
        <ul className="mem-list" aria-label="建议淘汰的经验">
          {suggestions.map((item) => (
            <li key={item.itemId} className="mem-card" data-testid={`memory-retire-${item.itemId}`}>
              <p className="mem-card-head">
                <strong>{itemTitle(item)}</strong> <span className="mem-kind">{KIND_LABEL[item.kind] ?? '其他'}</span>
              </p>
              <p className="mem-meta">
                记入于 {formatTime(item.createdAt)} · {item.lastHitAt === null ? '从未命中' : `最近命中 ${formatTime(item.lastHitAt)}`}
              </p>
              <div className="mem-actions">
                <button type="button" className="btn-danger btn-sm" disabled={busy !== null} onClick={() => void onRetire(item)}>
                  一键淘汰
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
