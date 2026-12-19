/**
 * merge-queue · 合入队列小节：以后端卡交付的 merge_queue mock（src/ipc/mock/m4MergeQueue.ts）驱动。
 *
 * - 读取并展示条目 / 集成顺序 / 就绪批次；「应用批次」带 expected* 三项、幂等键与服务端确认摘要，成功后只读展示回执并刷新；
 * - 服务端重新签发确认挑战时按新摘要重新确认（换新幂等键）；批次已变化时重新读取并提示；
 * - 范围外路径逐条勾选确认后才能应用，并原样回传；
 * - 中断 / 回滚态只读（无应用入口、无新命令）；二分定位回退为逐条验证时给出说明；
 * - 文件分页游标失效时整体重读。
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipc } from '../../../ipc/client';
import type { MergeBatchReceipt, MergeQueueView } from '../../../ipc/types';
import type { MergeReviewPanelContext } from '../../../kernel/slotContexts';
import MergeQueuePanel from '../MergeQueuePanel';

type MergeQueueMock = ReturnType<typeof import('../../../ipc/mock/m4MergeQueue').createMergeQueueMock>;

const fail = (code: string, message: string, detail?: unknown): never => {
  throw { code, message, detail, retryable: false };
};

async function createMock(): Promise<MergeQueueMock> {
  const { createMergeQueueMock } = await vi.importActual<typeof import('../../../ipc/mock/m4MergeQueue')>(
    '../../../ipc/mock/m4MergeQueue',
  );
  return createMergeQueueMock(fail);
}

function ctx(patch: Partial<MergeReviewPanelContext> = {}): MergeReviewPanelContext {
  return {
    projectId: 'p-1',
    enabledModules: ['merge-queue'],
    runId: 'run-1',
    cardKey: 'TC-01',
    taskCardId: 'TC-01',
    attempt: 1,
    worktreeRef: null,
    receipt: null,
    ...patch,
  };
}

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

afterEach(() => {
  cleanup();
});

describe('合入队列 · 读取与应用批次', () => {
  it('确认中切换工作树立即销毁旧批次，迟到的中间目标响应也不能覆盖新目标', async () => {
    const mq = await createMock();
    const user = userEvent.setup();
    const get = vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => mq.get(req));
    const apply = vi.spyOn(ipc, 'mergeQueueApply').mockImplementation(async (req) => mq.apply(req));
    const { rerender } = render(<MergeQueuePanel ctx={ctx()} />);
    await user.click(await screen.findByRole('button', { name: '应用批次' }));
    const confirm = screen.getByRole('button', { name: '确认应用批次' });
    let finish!: (view: MergeQueueView) => void;
    get.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    rerender(<MergeQueuePanel ctx={ctx({ worktreeRef: 'wt-2' })} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('merge-queue-batch')).toBeNull();
    fireEvent.click(confirm);
    rerender(<MergeQueuePanel ctx={ctx({ worktreeRef: 'wt-3' })} />);
    await screen.findByTestId('merge-queue-batch');
    await act(async () => finish(mq.get({ projectId: 'p-1', targetWorktreeId: 'wt-2' })));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '应用批次' }));
    await user.click(screen.getByRole('button', { name: '确认应用批次' }));
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0].queueId).toBe(JSON.stringify(['p-1', 'wt-3']));
  });

  it('摘要不匹配后重读失败，不保留旧确认或应用入口，直到重试成功', async () => {
    const mq = await createMock();
    const get = vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => mq.get(req));
    const apply = vi.spyOn(ipc, 'mergeQueueApply').mockImplementation(async () =>
      fail('CONFIRM_DIGEST_MISMATCH', '摘要不匹配', { reason: 'sandbox_merge', digest: 'f'.repeat(64) }));
    const user = userEvent.setup();
    render(<MergeQueuePanel ctx={ctx()} />);
    await user.click(await screen.findByRole('button', { name: '应用批次' }));
    get.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: '确认应用批次' }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('merge-queue-batch')).toBeNull();
    expect(screen.queryByRole('button', { name: /应用批次/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: '重新读取' }));
    await screen.findByRole('button', { name: '应用批次' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('展示条目 / 集成顺序 / 就绪批次；应用批次带 expected* 三项与服务端确认摘要，成功后只读展示回执并刷新', async () => {
    const mq = await createMock();
    const get = vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => mq.get(req));
    const apply = vi.spyOn(ipc, 'mergeQueueApply').mockImplementation(async (req) => mq.apply(req));
    const user = userEvent.setup();
    render(<MergeQueuePanel ctx={ctx()} />);

    const batch = await screen.findByTestId('merge-queue-batch');
    expect(get).toHaveBeenCalledWith({ projectId: 'p-1' });
    expect(screen.getByText('本卡')).toBeTruthy();
    expect(screen.getByTestId('merge-queue-order').textContent).toContain('#1');
    expect(screen.getByTestId('merge-queue-batch-digest').getAttribute('title')).toBe('a'.repeat(64));

    await user.click(within(batch).getByRole('button', { name: '应用批次' }));
    const gate = screen.getByRole('alertdialog');
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe('1'.padStart(64, '0'));
    await user.click(within(gate).getByRole('button', { name: '确认应用批次' }));

    const receipt = await screen.findByTestId('merge-queue-receipt');
    expect(receipt.textContent).toContain('已写入工作树，请自行提交');
    expect(apply).toHaveBeenCalledTimes(1);
    const req = apply.mock.calls[0][0];
    expect(req).toMatchObject({
      queueId: JSON.stringify(['p-1', null]),
      batchId: 'batch-1',
      expectedBatchDigest: 'a'.repeat(64),
      expectedTargetHead: 'b'.repeat(40),
      expectedTargetState: 'c'.repeat(64),
      confirm: { reason: 'sandbox_merge', digest: '1'.padStart(64, '0') },
    });
    expect(req.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(req).not.toHaveProperty('approvedOutOfScopePaths');
    // 应用后刷新：批次已清空、条目转为已应用；回执只读，不提供回滚等新命令
    expect(get).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('当前没有待应用的批次。')).toBeTruthy();
    expect(screen.getByText('已应用')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /回滚|撤销|应用批次/ })).toBeNull();
  });

  it('合入目标为工作树时按 targetWorktreeId 读取', async () => {
    const mq = await createMock();
    const get = vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => mq.get(req));
    render(<MergeQueuePanel ctx={ctx({ worktreeRef: 'wt-7' })} />);
    await screen.findByTestId('merge-queue-batch');
    expect(get).toHaveBeenCalledWith({ projectId: 'p-1', targetWorktreeId: 'wt-7' });
  });

  it('服务端重新签发确认挑战：按新摘要重新确认，换新幂等键', async () => {
    const mq = await createMock();
    vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => mq.get(req));
    const digest = 'f'.repeat(64);
    const apply = vi
      .spyOn(ipc, 'mergeQueueApply')
      .mockImplementationOnce(async () => fail('CONFIRMATION_REQUIRED', '请确认合入批次', { reason: 'sandbox_merge', digest, tier: 't2' }))
      .mockImplementationOnce(async (req) => ({
        batchId: req.batchId,
        applied: [],
        shadowRef: 'refs/shadow/batch-1',
        targetHeadAfter: 'b'.repeat(40),
        postMergeState: 'e'.repeat(64),
        message: '已写入工作树',
      }) satisfies MergeBatchReceipt);
    const user = userEvent.setup();
    render(<MergeQueuePanel ctx={ctx()} />);

    await user.click(await screen.findByRole('button', { name: '应用批次' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认应用批次' }));
    const gate = await screen.findByRole('alertdialog');
    expect((await within(gate).findByTestId('confirm-gate-digest')).getAttribute('title')).toBe(digest);
    await user.click(within(gate).getByRole('button', { name: '确认应用批次' }));

    await screen.findByTestId('merge-queue-receipt');
    expect(apply).toHaveBeenCalledTimes(2);
    expect(apply.mock.calls[1][0].confirm).toEqual({ reason: 'sandbox_merge', digest });
    expect(apply.mock.calls[1][0].idempotencyKey).not.toBe(apply.mock.calls[0][0].idempotencyKey);
  });

  it('批次或目标已变化（过期）：关闭确认、重新读取并提示重新核对', async () => {
    const mq = await createMock();
    const get = vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => mq.get(req));
    vi.spyOn(ipc, 'mergeQueueApply').mockImplementation(async () => fail('SANDBOX_MERGE_STALE', '批次已变更'));
    const user = userEvent.setup();
    render(<MergeQueuePanel ctx={ctx()} />);

    await user.click(await screen.findByRole('button', { name: '应用批次' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认应用批次' }));
    expect((await screen.findByTestId('merge-queue-notice')).textContent).toContain('批次或合入目标已变化');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('范围外路径逐条确认：全部勾选前不能应用，确认后原样回传', async () => {
    const mq = await createMock();
    const outOfScope = ['docs/notes.md', 'scripts/build.ps1'];
    vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => {
      const view = mq.get(req);
      return view.readyBatch ? { ...view, readyBatch: { ...view.readyBatch, outOfScopePaths: outOfScope } } : view;
    });
    const apply = vi.spyOn(ipc, 'mergeQueueApply').mockImplementation(async (req) => ({
      batchId: req.batchId,
      applied: [{ entryId: 'entry-1', mergeId: 'merge-entry-1' }],
      shadowRef: 'refs/shadow/batch-1',
      targetHeadAfter: 'b'.repeat(40),
      postMergeState: 'e'.repeat(64),
      message: '已写入工作树',
    }));
    const user = userEvent.setup();
    render(<MergeQueuePanel ctx={ctx()} />);

    const scope = await screen.findByTestId('merge-queue-out-of-scope');
    const applyButton = screen.getByRole('button', { name: '应用批次' }) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(true);
    await user.click(within(scope).getByRole('checkbox', { name: /docs\/notes\.md/ }));
    expect(applyButton.disabled).toBe(true);
    await user.click(within(scope).getByRole('checkbox', { name: /scripts\/build\.ps1/ }));
    expect(applyButton.disabled).toBe(false);

    await user.click(applyButton);
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认应用批次' }));
    await screen.findByTestId('merge-queue-receipt');
    expect(apply.mock.calls[0][0].approvedOutOfScopePaths).toEqual(outOfScope);
  });

  it('中断态只读：没有应用入口；二分定位回退为逐条验证时给出说明', async () => {
    const mq = await createMock();
    vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => {
      const view: MergeQueueView = mq.get(req);
      return {
        ...view,
        interruptedMergeId: 'merge-9',
        lastBisection: { result: 'inconclusive', culpritEntryId: null, partnerEntryId: null, fallback: 'serial' },
      };
    });
    const apply = vi.spyOn(ipc, 'mergeQueueApply');
    render(<MergeQueuePanel ctx={ctx()} />);

    expect(await screen.findByTestId('merge-queue-interrupted')).toBeTruthy();
    expect(screen.getByTestId('merge-queue-serial-fallback')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '应用批次' })).toBeNull();
    expect(apply).not.toHaveBeenCalled();
  });

  it('文件分页游标失效：整体重读并提示', async () => {
    const mq = await createMock();
    const get = vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => {
      const view = mq.get(req);
      return view.readyBatch ? { ...view, readyBatch: { ...view.readyBatch, nextCursor: 'page-2' } } : view;
    });
    const user = userEvent.setup();
    render(<MergeQueuePanel ctx={ctx()} />);

    await user.click(await screen.findByRole('button', { name: '加载更多文件' }));
    expect((await screen.findByTestId('merge-queue-notice')).textContent).toContain('分页已失效');
    expect(get).toHaveBeenCalledWith({ projectId: 'p-1', cursor: 'page-2' });
    expect(get).toHaveBeenCalledTimes(3);
  });
});

describe('合入队列 · 样式', () => {
  it('样式表颜色只用设计令牌', async () => {
    const css = await readSource('../mergeQueue.css');
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });
});
