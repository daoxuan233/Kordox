/**
 * memory · 「记忆」页签：以后端卡交付的 m4MemoryRules（含 m4Memory）mock 驱动。
 *
 * - 候选三选一（记入此目录 / 记入整个仓库 / 不记录）：memory_candidate_resolve 的 scope 与 requestId（UUID v4，
 *   同一选择重试时复用）；展示失败的捕获；
 * - 已记住的条目：「同步到工作树」调用 memory_item_sync；规则文件状态（已被手动修改 / 规则检查不可用 / 因容量移出）；
 * - 建议淘汰与一键淘汰：memory_retire_suggestions / memory_item_retire，并按回执 fileKept 提示文件去留；
 * - 后端返回 available === false 时展示「记忆模块未装配」。
 */

import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipc } from '../../../ipc/client';
import type { MemoryCandidatesPage, MemoryItemsPage } from '../../../ipc/types';
import type { NodesModalTabContext } from '../../../kernel/slotContexts';
import MemoryTab, { MEMORY_TAB_LABEL, retireReceiptText } from '../MemoryTab';
import { newRequestId } from '../memoryShared';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type MemoryMock = ReturnType<typeof import('../../../ipc/mock/m4MemoryRules').createMemoryRulesMock>;

const fail = (code: string, message: string): never => {
  throw { code, message, retryable: false };
};

async function installBackend(): Promise<MemoryMock> {
  const { createMemoryRulesMock } = await vi.importActual<typeof import('../../../ipc/mock/m4MemoryRules')>(
    '../../../ipc/mock/m4MemoryRules',
  );
  const { approvalHistory } = await vi.importActual<typeof import('../../../ipc/mock/approval')>('../../../ipc/mock/approval');
  const memory = createMemoryRulesMock('p-1', fail, approvalHistory());
  vi.spyOn(ipc, 'memoryCandidatesList').mockImplementation(async (req) => memory.candidates.memory_candidates_list(req));
  vi.spyOn(ipc, 'memoryCandidateResolve').mockImplementation(async (req) => memory.candidates.memory_candidate_resolve(req));
  vi.spyOn(ipc, 'memoryItemsList').mockImplementation(async (req) => memory.rules.memory_items_list(req));
  vi.spyOn(ipc, 'memoryItemSync').mockImplementation(async (req) => memory.rules.memory_item_sync(req));
  vi.spyOn(ipc, 'memoryRetireSuggestions').mockImplementation(async (req) => memory.rules.memory_retire_suggestions(req));
  vi.spyOn(ipc, 'memoryItemRetire').mockImplementation(async (req) => memory.rules.memory_item_retire(req));
  return memory;
}

function ctx(part: NodesModalTabContext['part'] = 'panel'): NodesModalTabContext {
  return {
    projectId: 'p-1',
    enabledModules: ['memory'],
    part,
    activeTabId: 'memory.tab',
    selectTab: () => undefined,
    selectedDeviceId: null,
    selectDevice: () => undefined,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('记忆 · 分页', () => {
  it('候选与条目各自携带游标追加，末页撤下按钮', async () => {
    const memory = await installBackend();
    const candidates = memory.candidates.memory_candidates_list({ projectId: 'p-1' });
    const items = memory.rules.memory_items_list({ projectId: 'p-1' });
    vi.mocked(ipc.memoryCandidatesList)
      .mockResolvedValueOnce({ ...candidates, items: candidates.items.slice(0, 1), nextCursor: 'c2' })
      .mockResolvedValueOnce({ ...candidates, items: candidates.items.slice(1), nextCursor: null });
    vi.mocked(ipc.memoryItemsList)
      .mockResolvedValueOnce({ ...items, items: items.items.slice(0, 1), nextCursor: 'i2' })
      .mockResolvedValueOnce({ ...items, items: items.items.slice(1), nextCursor: null });
    const user = userEvent.setup();
    render(<MemoryTab ctx={ctx()} />);
    const pending = within(screen.getByTestId('memory-candidates'));
    const rules = within(screen.getByTestId('memory-items'));
    await user.click(await pending.findByRole('button', { name: '加载更多' }));
    expect(ipc.memoryCandidatesList).toHaveBeenLastCalledWith({ projectId: 'p-1', cursor: 'c2' });
    expect(pending.getAllByTestId(/^memory-candidate-/)).toHaveLength(candidates.items.length);
    await user.click(await rules.findByRole('button', { name: '加载更多' }));
    expect(ipc.memoryItemsList).toHaveBeenLastCalledWith({ projectId: 'p-1', cursor: 'i2' });
    expect(rules.getAllByTestId(/^memory-item-/)).toHaveLength(items.items.length);
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
  });

  it('刷新候选和切换条目状态作废未完成的翻页', async () => {
    const memory = await installBackend();
    const candidates = memory.candidates.memory_candidates_list({ projectId: 'p-1' });
    const items = memory.rules.memory_items_list({ projectId: 'p-1' });
    let finishCandidates!: (page: MemoryCandidatesPage) => void;
    let finishItems!: (page: MemoryItemsPage) => void;
    vi.mocked(ipc.memoryCandidatesList)
      .mockResolvedValueOnce({ ...candidates, items: [], nextCursor: 'c2' })
      .mockImplementationOnce(() => new Promise((resolve) => { finishCandidates = resolve; }))
      .mockResolvedValueOnce({ ...candidates, items: [], nextCursor: null });
    vi.mocked(ipc.memoryItemsList)
      .mockResolvedValueOnce({ ...items, items: [], nextCursor: 'i2' })
      .mockImplementationOnce(() => new Promise((resolve) => { finishItems = resolve; }))
      .mockResolvedValue({ ...items, items: [], nextCursor: null });
    const user = userEvent.setup();
    render(<MemoryTab ctx={ctx()} />);
    const pending = within(screen.getByTestId('memory-candidates'));
    const rules = within(screen.getByTestId('memory-items'));
    await user.click(await pending.findByRole('button', { name: '加载更多' }));
    await user.click(await rules.findByRole('button', { name: '加载更多' }));
    await user.selectOptions(rules.getByLabelText('条目状态'), 'retired');
    expect(ipc.memoryItemsList).toHaveBeenLastCalledWith({ projectId: 'p-1', state: 'retired' });
    await act(async () => finishItems(items));
    expect(rules.queryAllByTestId(/^memory-item-/)).toHaveLength(0);
    await user.click(pending.getByRole('button', { name: '刷新' }));
    await act(async () => finishCandidates(candidates));
    expect(pending.queryAllByTestId(/^memory-candidate-/)).toHaveLength(0);
  });
});

describe('记忆 · 候选三选一', () => {
  it('缺少 randomUUID 时也生成 UUID v4', () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const first = newRequestId();
    expect(first).toMatch(UUID_V4);
    expect(newRequestId()).not.toBe(first);
  });

  it('页签标题', () => {
    render(<MemoryTab ctx={ctx('label')} />);
    expect(screen.getByText(MEMORY_TAB_LABEL)).toBeTruthy();
  });

  it('每条候选提供三种选择；记入此目录 / 不记录分别以对应 scope 与 UUID 请求编号提交，并给出回执提示', async () => {
    await installBackend();
    const resolve = vi.mocked(ipc.memoryCandidateResolve);
    const user = userEvent.setup();
    render(<MemoryTab ctx={ctx()} />);

    const first = await screen.findByTestId('memory-candidate-memory-candidate-2');
    const choices = within(first).getByRole('group', { name: '处理「Check replay behavior」' });
    expect(within(choices).getAllByRole('button').map((button) => button.textContent)).toEqual(['记入此目录', '记入整个仓库', '不记录']);

    await user.click(within(choices).getByRole('button', { name: '记入此目录' }));
    const [dirReq] = resolve.mock.calls[0];
    expect(dirReq).toMatchObject({ candidateId: 'memory-candidate-2', scope: 'dir' });
    expect(dirReq.requestId).toMatch(UUID_V4);
    expect((await screen.findByTestId('memory-notice')).textContent).toBe(
      '已记入「Check replay behavior」（仅 src/ipc/ 目录），等待同步到工作树。',
    );
    await vi.waitFor(() => expect(screen.queryByTestId('memory-candidate-memory-candidate-2')).toBeNull());

    const second = screen.getByTestId('memory-candidate-memory-candidate-1');
    await user.click(within(second).getByRole('button', { name: '不记录' }));
    const [noneReq] = resolve.mock.calls[1];
    expect(noneReq).toMatchObject({ candidateId: 'memory-candidate-1', scope: 'none' });
    expect(noneReq.requestId).not.toBe(dirReq.requestId);
    expect(noneReq.requestId).toMatch(UUID_V4);
    expect((await screen.findByTestId('memory-notice')).textContent).toBe('已忽略「Preserve caller input」，不会记入。');
  });

  it('同一选择失败后重试：复用同一个请求编号', async () => {
    await installBackend();
    const resolve = vi.mocked(ipc.memoryCandidateResolve);
    resolve.mockImplementationOnce(async () => fail('INTERNAL', 'temporarily unavailable'));
    const user = userEvent.setup();
    render(<MemoryTab ctx={ctx()} />);

    const card = await screen.findByTestId('memory-candidate-memory-candidate-2');
    await user.click(within(card).getByRole('button', { name: '记入整个仓库' }));
    await screen.findByRole('alert');
    await user.click(within(card).getByRole('button', { name: '记入整个仓库' }));
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls[1][0].requestId).toBe(resolve.mock.calls[0][0].requestId);
    expect(resolve.mock.calls[1][0].scope).toBe('repo');
    expect((await screen.findByTestId('memory-notice')).textContent).toContain('（整个仓库）');
  });

  it('展示失败的捕获', async () => {
    const memory = await installBackend();
    vi.mocked(ipc.memoryCandidatesList).mockImplementation(async (req) => ({
      ...memory.candidates.memory_candidates_list(req),
      failedCaptures: [{ captureId: 'capture-9', runId: 'run-9', failure: 'extract_failed', updatedAt: 1 }],
    }));
    render(<MemoryTab ctx={ctx()} />);
    const warning = await screen.findByTestId('memory-failed-captures');
    expect(warning.textContent).toContain('有 1 次经验捕获失败');
    expect(warning.textContent).toContain('run-9');
  });

  it('后端未装配记忆能力（available === false）：展示「记忆模块未装配」，不提供任何记忆操作', async () => {
    await installBackend();
    vi.mocked(ipc.memoryCandidatesList).mockImplementation(async () => ({
      available: false,
      items: [],
      failedCaptures: [],
      nextCursor: null,
    }));
    render(<MemoryTab ctx={ctx()} />);
    expect((await screen.findByTestId('memory-unavailable')).textContent).toContain('记忆模块未装配');
    expect(screen.queryByRole('button')).toBeNull();
    expect(ipc.memoryItemsList).not.toHaveBeenCalled();
  });
});

describe('记忆 · 条目同步与淘汰', () => {
  it('「同步到工作树」调用 memory_item_sync，并回显同步状态', async () => {
    await installBackend();
    const sync = vi.mocked(ipc.memoryItemSync);
    const user = userEvent.setup();
    render(<MemoryTab ctx={ctx()} />);

    const item = await screen.findByTestId('memory-item-item-test');
    expect(item.getAttribute('data-sync-state')).toBe('pending_sync');
    expect(within(screen.getByTestId('memory-item-item-history')).queryByRole('button', { name: '同步到工作树' })).toBeNull();
    await user.click(within(item).getByRole('button', { name: '同步到工作树' }));
    expect(sync).toHaveBeenCalledWith({ itemId: 'item-test' });
    expect((await screen.findByTestId('memory-notice')).textContent).toBe('已将「Retry regression」同步到工作树。');
    await vi.waitFor(() => expect(screen.getByTestId('memory-item-item-test').getAttribute('data-sync-state')).toBe('synced'));
  });

  it('规则文件状态：已被手动修改 / 规则检查不可用 / 因容量移出', async () => {
    const memory = await installBackend();
    vi.mocked(ipc.memoryItemsList).mockImplementation(async (req) => ({
      ...memory.rules.memory_items_list(req),
      blocks: [
        { file: 'AGENTS.md', state: 'manually_edited', evicted: [] },
        { file: 'CLAUDE.md', state: 'rules_unavailable', evicted: [] },
        { file: 'GEMINI.md', state: 'ok', evicted: ['R-OLD1', 'R-OLD2'] },
      ],
    }));
    render(<MemoryTab ctx={ctx()} />);
    const blocks = await screen.findByTestId('memory-blocks');
    expect(blocks.textContent).toContain('已被手动修改');
    expect(blocks.textContent).toContain('规则检查不可用');
    expect(within(blocks).getByTestId('memory-block-evicted').textContent).toContain('因容量限制已移出 2 条');
  });

  it('建议淘汰与一键淘汰：调用 memory_item_retire，并按回执 fileKept 提示文件去留', async () => {
    await installBackend();
    const suggestions = vi.mocked(ipc.memoryRetireSuggestions);
    const retire = vi.mocked(ipc.memoryItemRetire);
    const user = userEvent.setup();
    render(<MemoryTab ctx={ctx()} />);

    await screen.findByTestId('memory-item-item-history');
    await user.click(screen.getByRole('button', { name: '查看建议淘汰' }));
    expect(suggestions).toHaveBeenCalledWith({ projectId: 'p-1' });
    const row = await screen.findByTestId('memory-retire-item-history');
    await user.click(within(row).getByRole('button', { name: '一键淘汰' }));
    expect(retire).toHaveBeenCalledWith({ itemId: 'item-history' });
    expect((await screen.findByTestId('memory-notice')).textContent).toBe(
      '已淘汰「Check review order」，相关内容已从工作树的规则文件中移除。',
    );
    await vi.waitFor(() => expect(screen.queryByTestId('memory-retire-item-history')).toBeNull());
    await vi.waitFor(() =>
      expect(screen.getByTestId('memory-item-item-history').getAttribute('data-item-state')).toBe('retired'),
    );

    expect(retireReceiptText({ itemId: 'item-x', fileKept: true }, '示例')).toBe(
      '已淘汰「示例」；对应文件仍保留在工作树中，需要时请手动删除。',
    );
  });
});
