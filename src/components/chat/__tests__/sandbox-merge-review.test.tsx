/**
 * 沙箱产出合入审阅：幂等合入、只读预览与越界覆写单测。
 *
 * 覆盖（验收逐条对应）：
 * 1. 请求携带服务端预览的三摘要、UUIDv7 幂等键与原样回传的 `confirm`（前端不构造摘要）；打开 / 切换执行次数 / 切换目标
 *    都重新获取只读预览，并展示服务端权威摘要。
 * 2. 网络超时等临时失败后重试**复用同一个 key**；「刷新预览」、漂移后自动刷新、切换「再次合入」都**换新 key**。
 * 3. `replayed` 按成功处理并展示原回执（任务卡回执标注「已命中幂等重放」）；`SANDBOX_MERGE_STALE` 按 `detail.reason`
 *    分流（普通漂移自动刷新；写入中断阻断且不自动刷新；上次失败提示后刷新）；`SANDBOX_MERGE_DUPLICATE` / 既有回执
 *    须勾选「再次合入」；`MERGE_CONFLICT` 说明原因并同键重试。
 * 4. 越界合入默认不可点。
 * 5. 逐路径全部勾选 + 输入确认短语（+ T3 核对）后才提交完整的 `approvedOutOfScopePaths`。
 * 6. Git 内部文件 / 符号链接等不可覆写路径不出现在可勾选项里，且直接禁用提交。
 * 7. 回执中逐项标出被强制合入的路径。
 * 另：开发态 mock 状态机（经 src/ipc/client 的 mock 分支加载，不直接引用 mock 目录）与 Rust 后端对齐——重放、
 * 幂等冲突、重复合入与再次合入、三摘要陈旧、写入中断 / 上次失败、越界精确审批、不可覆写路径与暂存冲突。
 *
 * 组件单测的 IPC 经 vi.mock 替换 src/ipc/client。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetIpcBackend } from '../../../ipc/client';
import type {
  OrchestrationRunView,
  SandboxMergePreviewReq,
  SandboxMergePreviewRes,
  SandboxMergeReq,
  SandboxMergeRes,
  SandboxOutputView,
  TaskCardView,
} from '../../../ipc/types';
import { resetOrchestrationStore } from '../../../state/orchestration';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { useToastStore } from '../../../state/toast';
import { T3_ACKNOWLEDGE } from '../../common/ConfirmGate';
import { CONFIRM_REASON_COPY } from '../../common/confirmationCopy';
import { FORCE_MERGE_PHRASE, MERGE_REVIEW_TEXT, SandboxMergeReview, newIdempotencyKey } from '../SandboxMergeReview';
import { MERGE_RECEIPT_TEXT, TaskFlowCard } from '../TaskFlowCard';

const fake = vi.hoisted(() => ({
  ipc: {
    sandboxMergePreview: vi.fn(),
    sandboxMergeOutputs: vi.fn(),
    sandboxMergeRecover: vi.fn(),
    projectWorktreeList: vi.fn(),
    projectWriteLockStatus: vi.fn(),
    sandboxArtifactRead: vi.fn(),
    orchGet: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../ipc/client')>(),
  ipc: fake.ipc,
  invokeGuardedCommand: (_cmd: string, req: SandboxMergeReq, current: () => boolean) => {
    if (current()) return fake.ipc.sandboxMergeOutputs(req);
    throw new Error('stale view');
  },
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

/* ───────────────────────── 夹具 ───────────────────────── */

const T0 = Date.UTC(2026, 11, 7, 2, 0, 0);
const RUN_ID = 'orch-merge';
const PROJECT_ID = 'p-merge';
const FINISHED_TREE = {
  id: 'wt-done', runId: 'wt-done', projectId: PROJECT_ID, path: 'D:\\worktrees\\done', branch: 'arrangement/done',
  baseSha: 'a'.repeat(40), runState: 'completed', createdAt: T0, discardedAt: null,
};
const UUIDV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** 预览与其恢复确认共用的可失效作用域（client.ts `IpcScope` 对象契约：current / invalidate / onInvalidate）。 */
const IPC_SCOPE = expect.objectContaining({
  current: expect.any(Function),
  invalidate: expect.any(Function),
  onInvalidate: expect.any(Function),
});
const PHRASE_INPUT = `输入「${FORCE_MERGE_PHRASE}」以解锁提交`;

function hex(seed: string): string {
  return seed.repeat(64).slice(0, 64);
}

function output(relPath: string, overrides: Partial<SandboxOutputView> = {}): SandboxOutputView {
  return { relPath, changeKind: 'added', inScope: true, sha256: hex('a'), bytes: 12, attempt: 2, ...overrides };
}

const FILES: SandboxOutputView[] = [
  output('docs/guide.md', { changeKind: 'modified' }),
  output('docs/notes.md'),
];

function card(overrides: Partial<TaskCardView> = {}): TaskCardView {
  return {
    id: 'card-1',
    cardKey: 'TC-01',
    seq: 1,
    revision: 1,
    title: '补齐合入审阅',
    goal: '把沙箱产出安全地合入项目',
    writeScope: ['docs/'],
    acceptance: ['合入前逐项核对'],
    dependsOn: [],
    effortHint: 'high',
    stage: 'dispatched',
    r2Result: 'passed',
    r2Note: null,
    execState: 'passed',
    attempts: 2,
    r3Limit: 2,
    r3ExtraRounds: 0,
    outputs: [...FILES, output('docs/old.md', { attempt: 1 })],
    updatedAt: T0,
    rev: 1,
    ...overrides,
  };
}

function run(overrides: Partial<OrchestrationRunView> = {}): OrchestrationRunView {
  return {
    id: RUN_ID,
    sessionId: 's-merge',
    turnId: 't-merge',
    projectId: PROJECT_ID,
    state: 'completed',
    resumeState: null,
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: { level: 'L3', scoreX10: 80, reasons: ['跨模块改动'], band: 'clear', llmReviewed: false, llmSpanId: null },
    route: [
      { slot: null, seat: null, adjustments: [], role: 'controller', alias: 'hydrogen', effort: 'low', node: 'local', runner: 'local', source: 'default', adjustment: null },
    ],
    routeAdjustments: [],
    smdp: null,
    review: { master: true, r1: true, r2: true, r3: true, r3Limit: 2 },
    aliasesRevision: 'rev-1',
    steps: [],
    taskCards: [card()],
    reviews: [],
    decisions: [],
    summarySpanId: null,
    replanCount: 0,
    queuedDecisionCount: 0,
    createdAt: T0,
    updatedAt: T0,
    endedAt: T0 + 1000,
    errorCode: null,
    errorMessage: null,
    rev: 3,
    ...overrides,
  };
}

function preview(overrides: Partial<SandboxMergePreviewRes> = {}): SandboxMergePreviewRes {
  return {
    outputsDigest: hex('1'),
    targetHead: 'NON_GIT',
    targetState: hex('2'),
    files: FILES,
    outOfScopePaths: [],
    nonOverridablePaths: [],
    alreadyApplied: null,
    confirm: { reason: 'sandbox_merge', digest: hex('3') },
    ...overrides,
  };
}

function receipt(overrides: Partial<SandboxMergeRes> = {}): SandboxMergeRes {
  return {
    mergedFiles: FILES.map(({ relPath }) => relPath),
    targetPath: 'D:\\work\\merge-demo',
    commitSha: null,
    mergeId: '0193a5b2-7c41-7d10-9e2f-4a6b8c0d1e2f',
    replayed: false,
    forcedOutOfScope: [],
    ...overrides,
  };
}

function stale(reason: string | null, interruptedMergeId?: string) {
  return { code: 'SANDBOX_MERGE_STALE', message: 'Sandbox merge needs a fresh review', retryable: false, ...(reason ? { detail: { reason, interruptedMergeId } } : {}) };
}

const RECOVERY_ID = 'interrupted-merge';
const RECOVERY_GATE = { reason: 'sandbox_merge', digest: hex('9') } as const;

function recoveryChallenge() {
  return { code: 'CONFIRMATION_REQUIRED', message: 'Confirm recovery', retryable: false, detail: { confirm: RECOVERY_GATE, tier: 't2' } };
}

async function openRecovery(dialog: HTMLElement): Promise<HTMLElement> {
  fireEvent.click(await within(dialog).findByRole('button', { name: '确认恢复中断状态' }));
  return screen.findByRole('alertdialog', { name: /恢复中断的合入/ });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function renderReview(target = run()) {
  const onMerged = vi.fn();
  const onCancel = vi.fn();
  const view = render(
    <SandboxMergeReview run={target} card={target.taskCards[0]} outputs={target.taskCards[0].outputs} onCancel={onCancel} onMerged={onMerged} />,
  );
  const dialog = screen.getByRole('alertdialog', { name: /合入沙箱产出/ });
  return { ...view, dialog, onMerged, onCancel };
}

function confirmButton(dialog: HTMLElement): HTMLButtonElement {
  return within(dialog).getByRole('button', { name: /^(确认|重试)合入沙箱产出$/ }) as HTMLButtonElement;
}

function enabled(button: HTMLButtonElement): boolean {
  return !button.disabled && button.getAttribute('aria-disabled') !== 'true';
}

async function ready(dialog: HTMLElement): Promise<void> {
  await waitFor(() => expect(enabled(confirmButton(dialog))).toBe(true));
}

function shownKey(dialog: HTMLElement): string {
  return within(dialog).getByTestId('merge-idempotency-key').getAttribute('title') ?? '';
}

function sentRequests(): SandboxMergeReq[] {
  return fake.ipc.sandboxMergeOutputs.mock.calls.map(([req]) => req as SandboxMergeReq);
}

const SCOPE_CHANGES = ['epoch', 'project', 'session', 'run', 'taskCard', 'worktree', 'attempt'] as const;

async function changeScope(view: ReturnType<typeof renderReview>, dimension: typeof SCOPE_CHANGES[number]) {
  const { dialog, onCancel, onMerged, rerender } = view;
  const current = run();
  let next = current;
  switch (dimension) {
    case 'epoch':
      act(() => resetIpcBackend());
      return;
    case 'project':
      next = { ...current, projectId: 'another-project', sessionId: 'another-session' };
      break;
    case 'session':
      next = { ...current, sessionId: 'another-session' };
      break;
    case 'run':
      next = { ...current, id: 'another-run' };
      break;
    case 'taskCard':
      next = { ...current, taskCards: [card({ id: 'another-card' })] };
      break;
    case 'worktree':
      await within(dialog).findByRole('option', { name: FINISHED_TREE.branch });
      fireEvent.change(within(dialog).getByRole('combobox', { name: '合入目标' }), { target: { value: FINISHED_TREE.id } });
      return;
    case 'attempt':
      fireEvent.change(within(dialog).getByRole('combobox', { name: '执行次数' }), { target: { value: '1' } });
      return;
  }
  act(() => {
    useWorkspaceStore.setState({ activeProjectId: next.projectId, activeSessionId: next.sessionId });
    rerender(<SandboxMergeReview run={next} card={next.taskCards[0]} outputs={next.taskCards[0].outputs} onCancel={onCancel} onMerged={onMerged} />);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetOrchestrationStore();
  resetWorkspaceStore();
  useWorkspaceStore.setState({ activeProjectId: PROJECT_ID, activeSessionId: run().sessionId });
  useToastStore.getState().clear();
  fake.ipc.projectWorktreeList.mockResolvedValue([]);
  fake.ipc.projectWriteLockStatus.mockResolvedValue({ projectId: PROJECT_ID, activeRunId: null });
  fake.ipc.sandboxMergePreview.mockResolvedValue(preview());
  fake.ipc.sandboxMergeOutputs.mockResolvedValue(receipt());
  fake.ipc.sandboxMergeRecover.mockRejectedValue(recoveryChallenge());
});

afterEach(() => {
  cleanup();
  resetOrchestrationStore();
  resetWorkspaceStore();
  useToastStore.getState().clear();
});

/* ───────────────────────── UUIDv7 ───────────────────────── */

describe('幂等键 · UUIDv7', () => {
  it('标准 UUIDv7 格式（版本 7、RFC 变体），长度落在服务端 16–128 字符范围内且不含空白', () => {
    const key = newIdempotencyKey();
    expect(key).toMatch(UUIDV7);
    expect(key.length).toBeGreaterThanOrEqual(16);
    expect(key.length).toBeLessThanOrEqual(128);
    expect(key).not.toMatch(/\s/);
  });

  it('单调时间有序：同一毫秒内连续生成（含计数溢出）与时钟回拨时，字典序仍与生成顺序一致', () => {
    const base = Date.now() + 86_400_000;
    const keys = Array.from({ length: 5000 }, () => newIdempotencyKey(base));
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual(keys);
    expect(parseInt(keys[0].replace(/-/g, '').slice(0, 12), 16)).toBe(base);
    // 5000 > 3072：同一毫秒的计数必然溢出并借用下一毫秒
    expect(parseInt(keys.at(-1)!.replace(/-/g, '').slice(0, 12), 16)).toBeGreaterThan(base);
    const later = newIdempotencyKey(base + 10_000);
    const regressed = newIdempotencyKey(base);
    expect(regressed > later).toBe(true);
    for (const key of [...keys.slice(0, 3), later, regressed]) expect(key).toMatch(UUIDV7);
  });
});

/* ───────────────────────── 预览与提交 ───────────────────────── */

describe('SandboxMergeReview · 只读预览与幂等提交', () => {
  it('打开即获取只读预览并展示服务端权威摘要；切换执行次数 / 目标都重新预览并换新 key', async () => {
    fake.ipc.projectWorktreeList.mockResolvedValue([
      { id: 'wt-done', runId: 'wt-done', projectId: PROJECT_ID, path: 'D:\\worktrees\\done', branch: 'arrangement/done', baseSha: hex('a').slice(0, 40), runState: 'completed', createdAt: T0, discardedAt: null },
    ]);
    fake.ipc.sandboxMergePreview.mockImplementation(async (req: SandboxMergePreviewReq) =>
      preview({
        outputsDigest: hex(String(req.attempt)),
        targetHead: req.targetWorktreeId ? hex('9').slice(0, 40) : 'NON_GIT',
        targetState: hex(req.targetWorktreeId ? 'e' : 'd'),
        files: [output(`docs/attempt-${req.attempt}.md`, { attempt: req.attempt })],
      }),
    );
    const { dialog } = renderReview();
    expect(enabled(confirmButton(dialog))).toBe(false);
    expect(within(dialog).getByTestId('merge-preview-loading')).toBeTruthy();
    await ready(dialog);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledExactlyOnceWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 2 }, IPC_SCOPE);
    expect(fake.ipc.sandboxMergeOutputs).not.toHaveBeenCalled();
    const summary = within(dialog).getByTestId('merge-preview-summary');
    expect(within(summary).getByTestId('merge-outputs-digest').getAttribute('title')).toBe(hex('2'));
    expect(within(summary).getByTestId('merge-target-head').textContent).toBe('非 Git 目录');
    expect(within(summary).getByTestId('merge-target-state').getAttribute('title')).toBe(hex('d'));
    expect(within(dialog).getByRole('list', { name: '待合入文件' }).textContent).toContain('docs/attempt-2.md');
    // 服务端确认来源：档位、原因与摘要（ConfirmGate 设计语言）
    expect(within(dialog).getByTestId('confirm-gate-tier').textContent).toBe('T2');
    expect(within(dialog).getByTestId('confirm-gate-reason').textContent).toContain(CONFIRM_REASON_COPY.sandbox_merge.title);
    expect(within(dialog).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(hex('3'));
    const first = shownKey(dialog);
    expect(first).toMatch(UUIDV7);

    fireEvent.change(within(dialog).getByRole('combobox', { name: '执行次数' }), { target: { value: '1' } });
    await waitFor(() => expect(within(dialog).getByTestId('merge-outputs-digest').getAttribute('title')).toBe(hex('1')));
    await ready(dialog);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1 }, IPC_SCOPE);
    const second = shownKey(dialog);

    await within(dialog).findByRole('option', { name: 'arrangement/done' });
    fireEvent.change(within(dialog).getByRole('combobox', { name: '合入目标' }), { target: { value: 'wt-done' } });
    await waitFor(() => expect(within(dialog).getByTestId('merge-target-state').getAttribute('title')).toBe(hex('e')));
    await ready(dialog);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1, targetWorktreeId: 'wt-done' }, IPC_SCOPE);
    expect(within(dialog).getByTestId('merge-target-head').getAttribute('title')).toBe(hex('9').slice(0, 40));
    const third = shownKey(dialog);
    expect(new Set([first, second, third]).size).toBe(3);
    expect([first, second, third]).toEqual([first, second, third].sort());

    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledTimes(1));
    expect(sentRequests()[0]).toMatchObject({ attempt: 1, targetWorktreeId: 'wt-done', expectedOutputsDigest: hex('1'), idempotencyKey: third });
  });

  it('提交携带预览三摘要与原样回传的 confirm；网络超时后重试复用同一个 key，replayed 回执按成功处理', async () => {
    const reviewed = preview();
    const replayed = receipt({ replayed: true });
    fake.ipc.sandboxMergePreview.mockResolvedValue(reviewed);
    fake.ipc.sandboxMergeOutputs
      .mockRejectedValueOnce({ code: 'PROCESS_TIMEOUT', message: '等待合入响应超时', retryable: true })
      .mockResolvedValueOnce(replayed);
    const { dialog, onMerged } = renderReview();
    await ready(dialog);
    const key = shownKey(dialog);
    expect(dialog.textContent).toContain('不会自动提交 Git commit');
    fireEvent.click(confirmButton(dialog));
    await within(dialog).findByText('PROCESS_TIMEOUT');
    expect(within(dialog).getByText(MERGE_REVIEW_TEXT.retryHint)).toBeTruthy();
    expect(confirmButton(dialog).textContent).toBe('重试合入沙箱产出');
    expect(onMerged).not.toHaveBeenCalled();
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(1);
    expect(shownKey(dialog)).toBe(key);

    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(onMerged).toHaveBeenCalledExactlyOnceWith(replayed));
    const [firstTry, retry] = sentRequests();
    expect(firstTry).toEqual({
      runId: RUN_ID,
      taskCardId: 'card-1',
      attempt: 2,
      expectedOutputsDigest: reviewed.outputsDigest,
      expectedTargetHead: 'NON_GIT',
      expectedTargetState: reviewed.targetState,
      idempotencyKey: key,
      confirm: reviewed.confirm,
      approvedOutOfScopePaths: [],
      allowRemerge: false,
    });
    // 确认凭据原样回传（同一对象），前端不构造摘要
    expect(firstTry.confirm).toBe(reviewed.confirm);
    expect(retry).toEqual(firstTry);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(1);
  });

  it('「刷新预览」重新获取只读预览：加载中禁止提交，到达后换新 key 并按新摘要提交', async () => {
    const before = preview();
    const after = preview({ outputsDigest: hex('7'), targetState: hex('8'), confirm: { reason: 'sandbox_merge', digest: hex('4') } });
    const pending = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview.mockResolvedValueOnce(before).mockReturnValueOnce(pending.promise);
    const { dialog } = renderReview();
    await ready(dialog);
    const oldKey = shownKey(dialog);
    const refresh = within(dialog).getByRole('button', { name: '刷新预览' }) as HTMLButtonElement;
    fireEvent.click(refresh);
    expect(within(dialog).getByTestId('merge-preview-loading')).toBeTruthy();
    expect(enabled(confirmButton(dialog))).toBe(false);
    expect(refresh.disabled).toBe(false);
    fireEvent.click(confirmButton(dialog));
    expect(fake.ipc.sandboxMergeOutputs).not.toHaveBeenCalled();
    await act(async () => {
      pending.resolve(after);
    });
    await ready(dialog);
    const newKey = shownKey(dialog);
    expect(newKey).not.toBe(oldKey);
    expect(newKey > oldKey).toBe(true);
    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledTimes(1));
    expect(sentRequests()[0]).toMatchObject({
      expectedOutputsDigest: hex('7'),
      expectedTargetState: hex('8'),
      confirm: after.confirm,
      idempotencyKey: newKey,
    });
  });

  it('预览失败：展示错误并可重新获取（只读重试），之前不允许提交', async () => {
    fake.ipc.sandboxMergePreview
      .mockRejectedValueOnce({ code: 'NOT_FOUND', message: 'Sandbox card or attempt was not found', retryable: false })
      .mockResolvedValueOnce(preview());
    const { dialog } = renderReview();
    const retry = await within(dialog).findByRole('button', { name: /重新获取预览/ });
    expect(enabled(confirmButton(dialog))).toBe(false);
    fireEvent.click(retry);
    await ready(dialog);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2);
  });

  it('Esc / 取消：不提交；保留「不会自动提交 Git commit」安全提示', async () => {
    const { dialog, onCancel } = renderReview();
    await ready(dialog);
    expect(dialog.textContent).toContain('不会自动提交 Git commit');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(fake.ipc.sandboxMergeOutputs).not.toHaveBeenCalled();
  });
});

describe.each(SCOPE_CHANGES)('合入作用域切换 · %s', (dimension) => {
  beforeEach(() => { fake.ipc.projectWorktreeList.mockResolvedValue([FINISHED_TREE]); });

  it('初次预览未返回就作废旧作用域；新预览退出加载且不会被旧结果覆盖', async () => {
    const pending = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview.mockReturnValueOnce(pending.promise).mockResolvedValue(preview({ outputsDigest: hex('e') }));
    const view = renderReview();
    const [, oldScope] = fake.ipc.sandboxMergePreview.mock.calls[0];
    expect(oldScope).toEqual(IPC_SCOPE);
    expect(oldScope.current()).toBe(true);
    await changeScope(view, dimension);
    expect(oldScope.current()).toBe(false);
    const dialog = screen.getByRole('alertdialog', { name: /合入沙箱产出/ });
    await ready(dialog);
    await act(async () => pending.resolve(preview({ outputsDigest: hex('f'), interruptedMergeId: RECOVERY_ID })));
    expect(within(dialog).getByTestId('merge-outputs-digest').getAttribute('title')).toBe(hex('e'));
    expect(within(dialog).queryByTestId('merge-preview-loading')).toBeNull();
    expect(within(dialog).queryByTestId('merge-interrupted')).toBeNull();
    expect(enabled(within(dialog).getByRole<HTMLButtonElement>('button', { name: '刷新预览' }))).toBe(true);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2);
    expect(fake.ipc.sandboxMergeRecover).not.toHaveBeenCalled();
  });

  it('丢弃旧恢复探测的迟到挑战，且不会留在提交中', async () => {
    const pending = deferred<void>();
    fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview({ interruptedMergeId: RECOVERY_ID }));
    fake.ipc.sandboxMergeRecover.mockReturnValueOnce(pending.promise.then(() => Promise.reject(recoveryChallenge())));
    const view = renderReview();
    fireEvent.click(await within(view.dialog).findByRole('button', { name: '确认恢复中断状态' }));
    const [, oldScope] = fake.ipc.sandboxMergeRecover.mock.calls[0];
    // 恢复探测与所属预览共用同一个作用域对象
    expect(oldScope).toBe(fake.ipc.sandboxMergePreview.mock.calls[0][1]);
    expect(oldScope.current()).toBe(true);
    await changeScope(view, dimension);
    expect(oldScope.current()).toBe(false);
    await act(async () => pending.resolve());
    expect(screen.queryByRole('alertdialog', { name: /恢复中断的合入/ })).toBeNull();
    await ready(screen.getByRole('alertdialog', { name: /合入沙箱产出/ }));
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2);
    expect(fake.ipc.sandboxMergeRecover).toHaveBeenCalledTimes(1);
    expect(view.onMerged).not.toHaveBeenCalled();
  });

  it('主动关闭已打开的恢复确认，不接受旧摘要', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview({ interruptedMergeId: RECOVERY_ID }));
    const view = renderReview();
    const gate = await openRecovery(view.dialog);
    const oldConfirm = within(gate).getByRole('button', { name: '标记失败以便重试' });
    await changeScope(view, dimension);
    expect(screen.queryByRole('alertdialog', { name: /恢复中断的合入/ })).toBeNull();
    fireEvent.click(oldConfirm);
    expect(fake.ipc.sandboxMergeRecover).toHaveBeenCalledTimes(1);
    await ready(screen.getByRole('alertdialog', { name: /合入沙箱产出/ }));
  });
});

/* ───────────────────────── 错误分流 ───────────────────────── */

describe('SandboxMergeReview · 错误按原因分流', () => {
  it.each([['outputs_digest'], ['target_head'], ['target_state'], ['archive_content'], ['missing_receipt'], [null]])(
    '前置状态陈旧（reason = %s）：自动刷新预览、提示核对，并以新 key 提交新摘要',
    async (reason) => {
      const drifted = preview({ outputsDigest: hex('5'), targetState: hex('6'), confirm: { reason: 'sandbox_merge', digest: hex('c') } });
      fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview()).mockResolvedValueOnce(drifted);
      fake.ipc.sandboxMergeOutputs.mockRejectedValueOnce(stale(reason)).mockResolvedValueOnce(receipt());
      const { dialog, onMerged } = renderReview();
      await ready(dialog);
      fireEvent.click(confirmButton(dialog));
      expect((await within(dialog).findByTestId('merge-notice')).textContent).toBe(MERGE_REVIEW_TEXT.drift);
      await waitFor(() => expect(within(dialog).getByTestId('merge-outputs-digest').getAttribute('title')).toBe(hex('5')));
      await ready(dialog);
      expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2);
      fireEvent.click(confirmButton(dialog));
      await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
      const [first, second] = sentRequests();
      expect(second).toMatchObject({ expectedOutputsDigest: hex('5'), expectedTargetState: hex('6'), confirm: drifted.confirm });
      expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
      expect(second.idempotencyKey > first.idempotencyKey).toBe(true);
    },
  );

  it('写入中断（interrupted_applying）：阻断级恢复提示，不自动刷新预览，禁用再次提交', async () => {
    fake.ipc.sandboxMergeOutputs.mockRejectedValueOnce(stale('interrupted_applying', RECOVERY_ID));
    const { dialog } = renderReview();
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    const block = await within(dialog).findByTestId('merge-interrupted');
    expect(within(block).getByRole('alert')).toBeTruthy();
    expect(block.textContent).toContain(MERGE_REVIEW_TEXT.interrupted);
    expect(block.textContent).toContain('不会自动刷新预览');
    await act(async () => {
      await new Promise((done) => setTimeout(done, 40));
    });
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(1);
    expect(within(dialog).queryByTestId('merge-notice')).toBeNull();
    expect(confirmButton(dialog).disabled).toBe(true);
    fireEvent.click(confirmButton(dialog));
    expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledTimes(1);
    // 只读预览仍报告中断时，手动刷新也不会解除恢复保护
    fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview({ interruptedMergeId: RECOVERY_ID }));
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新预览' }));
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(within(dialog).queryByTestId('merge-preview-loading')).toBeNull());
    expect(within(dialog).getByTestId('merge-interrupted')).toBeTruthy();
    expect(confirmButton(dialog).disabled).toBe(true);
    expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledTimes(1);
  });

  it('从只读预览获取中断记录，经专用摘要确认后刷新预览并使用新幂等键', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview({ interruptedMergeId: RECOVERY_ID }));
    const refreshed = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview.mockReturnValueOnce(refreshed.promise);
    const { dialog, onMerged } = renderReview();
    const gate = await openRecovery(dialog);
    const previousKey = shownKey(dialog);
    expect(confirmButton(dialog).disabled).toBe(true);
    expect(fake.ipc.sandboxMergeRecover.mock.calls.map(([req]) => req)).toEqual([{ mergeId: RECOVERY_ID }]);
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(RECOVERY_GATE.digest);
    expect(gate.textContent).toContain('不会回滚或修改目标文件');
    expect(gate.textContent).not.toContain('沙箱产出将写入');
    fake.ipc.sandboxMergeRecover.mockResolvedValueOnce(undefined);
    fireEvent.click(within(gate).getByRole('button', { name: '标记失败以便重试' }));
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2));
    expect(fake.ipc.sandboxMergeRecover.mock.calls.map(([req]) => req)).toEqual([
      { mergeId: RECOVERY_ID }, { mergeId: RECOVERY_ID, confirm: RECOVERY_GATE },
    ]);
    expect(confirmButton(dialog).disabled).toBe(true);
    expect(onMerged).not.toHaveBeenCalled();
    await act(async () => refreshed.resolve(preview()));
    await ready(dialog);
    expect(shownKey(dialog)).not.toBe(previousKey);
    expect(within(dialog).queryByTestId('merge-interrupted')).toBeNull();
    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
  });

  it('切换项目后旧恢复探测返回挑战，不展示确认、不刷新、不派发写入', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview({ interruptedMergeId: RECOVERY_ID }));
    const pending = deferred<void>();
    fake.ipc.sandboxMergeRecover.mockReturnValueOnce(pending.promise.then(() => Promise.reject(recoveryChallenge())));
    const { dialog, onMerged } = renderReview();
    fireEvent.click(await within(dialog).findByRole('button', { name: '确认恢复中断状态' }));
    await act(async () => {
      useWorkspaceStore.setState({ activeProjectId: 'another-project', activeSessionId: 'another-session' });
      pending.resolve();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(1);
    expect(fake.ipc.sandboxMergeRecover).toHaveBeenCalledTimes(1);
    expect(onMerged).not.toHaveBeenCalled();
  });

  it('确认后切换同项目会话并切回，旧响应不会刷新或解锁新的审阅', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValue(preview({ interruptedMergeId: RECOVERY_ID }));
    const pending = deferred<void>();
    const { dialog, onMerged } = renderReview();
    const gate = await openRecovery(dialog);
    fake.ipc.sandboxMergeRecover.mockReturnValueOnce(pending.promise);
    fireEvent.click(within(gate).getByRole('button', { name: '标记失败以便重试' }));
    await act(async () => {
      useWorkspaceStore.setState({ activeSessionId: 'another-session' });
      useWorkspaceStore.setState({ activeSessionId: run().sessionId });
    });
    const current = screen.getByRole('alertdialog', { name: /合入沙箱产出/ });
    expect(current).not.toBe(dialog);
    expect(fake.ipc.sandboxMergeRecover.mock.calls[1][1]).toBe(fake.ipc.sandboxMergePreview.mock.calls[0][1]);
    expect(fake.ipc.sandboxMergeRecover.mock.calls[1][1].current()).toBe(false);
    await act(async () => pending.resolve());
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2);
    expect(confirmButton(current).disabled).toBe(true);
    expect(within(current).queryByTestId('merge-notice')).toBeNull();
    expect(onMerged).not.toHaveBeenCalled();
  });

  it('后端重置保留工作树和执行次数；新预览失败后可直接重试', async () => {
    fake.ipc.projectWorktreeList.mockResolvedValue([FINISHED_TREE]);
    const { dialog } = renderReview();
    await ready(dialog);
    fireEvent.change(within(dialog).getByRole('combobox', { name: '执行次数' }), { target: { value: '1' } });
    await within(dialog).findByRole('option', { name: FINISHED_TREE.branch });
    const pending = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview.mockReturnValueOnce(pending.promise);
    fireEvent.change(within(dialog).getByRole('combobox', { name: '合入目标' }), { target: { value: FINISHED_TREE.id } });
    fake.ipc.sandboxMergePreview.mockRejectedValueOnce({ code: 'PROCESS_TIMEOUT', message: '重启期间超时', retryable: true });
    act(() => resetIpcBackend());
    const current = screen.getByRole('alertdialog', { name: /合入沙箱产出/ });
    await within(current).findByText('PROCESS_TIMEOUT');
    await act(async () => pending.resolve(preview({ outputsDigest: hex('f') })));
    expect(within(current).queryByTestId('merge-preview-loading')).toBeNull();
    expect(within(current).queryByTestId('merge-preview-summary')).toBeNull();
    expect(confirmButton(current).disabled).toBe(true);
    fireEvent.click(within(current).getByRole('button', { name: '刷新预览' }));
    await ready(current);
    const req = { runId: RUN_ID, taskCardId: 'card-1', attempt: 1, targetWorktreeId: FINISHED_TREE.id };
    expect(fake.ipc.sandboxMergePreview.mock.calls.slice(-3).map(([payload]) => payload)).toEqual([req, req, req]);
  });

  it('上次失败（previously_failed）：提示上次失败，刷新预览并换新 key 后可再次提交', async () => {
    fake.ipc.sandboxMergeOutputs.mockRejectedValueOnce(stale('previously_failed')).mockResolvedValueOnce(receipt());
    const { dialog, onMerged } = renderReview();
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    expect((await within(dialog).findByTestId('merge-notice')).textContent).toBe(MERGE_REVIEW_TEXT.previouslyFailed);
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2));
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
    const [first, second] = sentRequests();
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it('合入冲突（MERGE_CONFLICT）：清楚展示错因（只读预览无法提前拦截），同一 key 重试', async () => {
    fake.ipc.sandboxMergeOutputs
      .mockRejectedValueOnce({ code: 'MERGE_CONFLICT', message: '目标文件已更改或存在暂存修改，未合入：docs/guide.md --confirm=yes', retryable: false })
      .mockResolvedValueOnce(receipt());
    const { dialog, container, onMerged } = renderReview();
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    await within(dialog).findByText('MERGE_CONFLICT');
    expect(within(dialog).getByTestId('merge-conflict-hint').textContent).toBe(MERGE_REVIEW_TEXT.mergeConflict);
    expect(container.innerHTML).not.toMatch(/--confirm/i);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '重试合入沙箱产出' }));
    await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
    const [first, second] = sentRequests();
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
  });

  it.each([['IDEMPOTENCY_CONFLICT'], ['CONFIRM_DIGEST_MISMATCH']])(
    '%s：重新获取服务端预览与确认凭据，并换新 key',
    async (code) => {
      fake.ipc.sandboxMergeOutputs.mockRejectedValueOnce({ code, message: 'rejected', retryable: false }).mockResolvedValueOnce(receipt());
      const { dialog, onMerged } = renderReview();
      await ready(dialog);
      fireEvent.click(confirmButton(dialog));
      expect((await within(dialog).findByTestId('merge-notice')).textContent).toBe(MERGE_REVIEW_TEXT.reissued);
      await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2));
      await ready(dialog);
      expect(confirmButton(dialog).textContent).toBe('确认合入沙箱产出');
      fireEvent.click(confirmButton(dialog));
      await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
      const [first, second] = sentRequests();
      expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    },
  );
});

/* ───────────────────────── 重复合入 ───────────────────────── */

describe('SandboxMergeReview · 重复合入与「再次合入」', () => {
  const applied = {
    mergeId: '0193a5b2-1111-7aaa-8bbb-cccccccccccc',
    mergedFiles: ['docs/guide.md', 'docs/notes.md'],
    targetPath: 'D:\\work\\merge-demo',
    commitSha: null,
    forcedOutOfScope: ['docs/notes.md'],
  };

  it('预览返回既有回执：展示原合入信息；未勾选「再次合入」前禁止提交', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValue(preview({ alreadyApplied: applied }));
    const { dialog } = renderReview();
    const section = await within(dialog).findByTestId('merge-already-applied');
    expect(section.textContent).toContain('已合入 2 个文件');
    expect(section.textContent).toContain('其中强制越界 1 个');
    expect(section.querySelector(`code[title="${applied.mergeId}"]`)).not.toBeNull();
    await waitFor(() => expect(within(dialog).queryByTestId('merge-preview-loading')).toBeNull());
    expect(confirmButton(dialog).disabled).toBe(true);
    const remerge = within(dialog).getByRole('checkbox', { name: MERGE_REVIEW_TEXT.remerge }) as HTMLInputElement;
    expect(remerge.checked).toBe(false);
    fireEvent.click(remerge);
    await ready(dialog);
    expect(dialog.textContent).toContain('已允许再次合入');
    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledTimes(1));
    expect(sentRequests()[0].allowRemerge).toBe(true);
  });

  it('提交被拒为重复合入：刷新预览展示原回执；勾选切换即换新 key，并携带 allowRemerge 提交', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview()).mockResolvedValueOnce(preview({ alreadyApplied: applied }));
    fake.ipc.sandboxMergeOutputs
      .mockRejectedValueOnce({ code: 'SANDBOX_MERGE_DUPLICATE', message: 'This attempt has already been merged into the target', retryable: false })
      .mockResolvedValueOnce(receipt());
    const { dialog, onMerged } = renderReview();
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    expect((await within(dialog).findByTestId('merge-notice')).textContent).toBe(MERGE_REVIEW_TEXT.duplicate);
    await waitFor(() =>
      expect(within(dialog).getByTestId('merge-already-applied').querySelector(`code[title="${applied.mergeId}"]`)).not.toBeNull(),
    );
    await waitFor(() => expect(within(dialog).queryByTestId('merge-preview-loading')).toBeNull());
    expect(confirmButton(dialog).disabled).toBe(true);
    const remerge = within(dialog).getByRole('checkbox', { name: MERGE_REVIEW_TEXT.remerge });
    const keys = [shownKey(dialog)];
    fireEvent.click(remerge);
    keys.push(shownKey(dialog));
    fireEvent.click(remerge);
    keys.push(shownKey(dialog));
    expect(confirmButton(dialog).disabled).toBe(true);
    fireEvent.click(remerge);
    keys.push(shownKey(dialog));
    expect(new Set(keys).size).toBe(4);
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
    const [first, second] = sentRequests();
    expect(first.allowRemerge).toBe(false);
    expect(second.allowRemerge).toBe(true);
    expect(second.idempotencyKey).toBe(keys[3]);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });
});

/* ───────────────────────── 越界覆写 ───────────────────────── */

describe('SandboxMergeReview · 越界逐路径覆写与不可覆写路径', () => {
  const outside = [
    ...FILES,
    output('scripts/build.sh', { inScope: false }),
    output('src/main.rs', { inScope: false, changeKind: 'modified' }),
  ];

  it('越界合入默认不可点；逐路径全部勾选 + 输入确认短语 + T3 核对后，携带完整审批数组与原样 confirm 提交', async () => {
    const reviewed = preview({
      files: outside,
      outOfScopePaths: ['scripts/build.sh', 'src/main.rs'],
      confirm: { reason: 'out_of_scope_merge', digest: hex('b') },
    });
    fake.ipc.sandboxMergePreview.mockResolvedValue(reviewed);
    const { dialog } = renderReview();
    const first = (await within(dialog).findByRole('checkbox', { name: 'scripts/build.sh' })) as HTMLInputElement;
    const second = within(dialog).getByRole('checkbox', { name: 'src/main.rs' }) as HTMLInputElement;
    await waitFor(() => expect(within(dialog).queryByTestId('merge-preview-loading')).toBeNull());
    expect(within(dialog).getByTestId('confirm-gate-tier').textContent).toBe('T3');
    expect(within(dialog).getByTestId('confirm-gate-reason').textContent).toContain(CONFIRM_REASON_COPY.out_of_scope_merge.title);
    expect(within(dialog).getByTestId('confirm-gate-risk').textContent).toContain('2 个越界文件');
    const list = within(dialog).getByRole('list', { name: '待合入文件' });
    expect(list.querySelector('[data-path="src/main.rs"]')?.textContent).toContain('越界');
    const confirm = confirmButton(dialog);
    expect(confirm.disabled).toBe(true);

    fireEvent.click(first);
    expect(confirm.disabled).toBe(true);
    fireEvent.click(second);
    expect(confirm.disabled).toBe(true);
    const phrase = within(dialog).getByRole('textbox', { name: PHRASE_INPUT });
    fireEvent.change(phrase, { target: { value: '确认合入' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    expect(confirm.disabled).toBe(true);
    fireEvent.change(phrase, { target: { value: FORCE_MERGE_PHRASE } });
    expect(confirm.disabled).toBe(false);
    // 取消任意一项即重新禁用
    fireEvent.click(first);
    expect(confirm.disabled).toBe(true);
    fireEvent.click(first);
    expect(confirm.disabled).toBe(false);
    expect(within(dialog).getByTestId('merge-out-of-scope').textContent).toContain('（2/2）');

    fireEvent.click(confirm);
    await waitFor(() => expect(fake.ipc.sandboxMergeOutputs).toHaveBeenCalledTimes(1));
    const [sent] = sentRequests();
    expect(sent.approvedOutOfScopePaths).toEqual(['scripts/build.sh', 'src/main.rs']);
    expect(sent.confirm).toBe(reviewed.confirm);
    expect(sent.confirm.reason).toBe('out_of_scope_merge');
  });

  it('不可覆写路径：单独警示、不渲染勾选框，且即使勾选其余越界路径也不能提交', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValue(
      preview({
        files: [...outside, output('.git/hooks/post-merge', { inScope: false }), output('docs/linked.md')],
        outOfScopePaths: ['.git/hooks/post-merge', 'scripts/build.sh', 'src/main.rs'],
        nonOverridablePaths: ['.git/hooks/post-merge', 'docs/linked.md'],
        confirm: { reason: 'out_of_scope_merge', digest: hex('b') },
      }),
    );
    const { dialog } = renderReview();
    const block = await within(dialog).findByTestId('merge-non-overridable');
    expect(block.textContent).toContain(MERGE_REVIEW_TEXT.nonOverridable);
    expect(within(block).getByRole('list', { name: '不可覆写路径' }).textContent).toBe('.git/hooks/post-merge' + 'docs/linked.md');
    expect(within(block).queryByRole('checkbox')).toBeNull();
    expect(within(dialog).queryByRole('checkbox', { name: '.git/hooks/post-merge' })).toBeNull();
    expect(within(dialog).queryByRole('checkbox', { name: 'docs/linked.md' })).toBeNull();
    const choices = within(within(dialog).getByTestId('merge-out-of-scope')).getAllByRole('checkbox');
    expect(choices.map((box) => box.parentElement?.textContent)).toEqual(['scripts/build.sh', 'src/main.rs']);
    for (const box of choices) fireEvent.click(box);
    fireEvent.change(within(dialog).getByRole('textbox', { name: PHRASE_INPUT }), { target: { value: FORCE_MERGE_PHRASE } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    await waitFor(() => expect(within(dialog).queryByTestId('merge-preview-loading')).toBeNull());
    expect(confirmButton(dialog).disabled).toBe(true);
    fireEvent.click(confirmButton(dialog));
    expect(fake.ipc.sandboxMergeOutputs).not.toHaveBeenCalled();
  });
});

/* ───────────────────────── 任务卡回执 ───────────────────────── */

describe('TaskFlowCard · 合入回执', () => {
  it('replayed 按成功呈现并标注「已命中幂等重放」；强制越界路径在总览与文件列表逐项标注；合入编号短 / 完整只读', async () => {
    const target = run({
      taskCards: [card({ outputs: [...FILES, output('src/main.rs', { inScope: false })] })],
    });
    fake.ipc.sandboxMergePreview.mockResolvedValue(
      preview({
        files: target.taskCards[0].outputs,
        outOfScopePaths: ['src/main.rs'],
        confirm: { reason: 'out_of_scope_merge', digest: hex('b') },
      }),
    );
    const result = receipt({
      mergedFiles: ['docs/guide.md', 'docs/notes.md', 'src/main.rs'],
      forcedOutOfScope: ['src/main.rs'],
      replayed: true,
    });
    fake.ipc.sandboxMergeOutputs.mockResolvedValue(result);
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    fireEvent.click(screen.getByRole('button', { name: '审阅并合入到项目…' }));
    const dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ });
    fireEvent.click(await within(dialog).findByRole('checkbox', { name: 'src/main.rs' }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: PHRASE_INPUT }), { target: { value: FORCE_MERGE_PHRASE } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));

    const box = await screen.findByTestId('merge-receipt');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(box.getAttribute('role')).toBe('status');
    expect(box.getAttribute('data-replayed')).toBe('true');
    expect(within(box).getByText('已合入 3 个文件')).toBeTruthy();
    expect(within(box).getByTestId('merge-receipt-replayed').textContent).toBe(MERGE_RECEIPT_TEXT.replayed);
    expect(MERGE_RECEIPT_TEXT.replayed).toBe('已命中幂等重放（未重复写入磁盘）');
    expect(within(box).getByTestId('merge-receipt-forced').textContent).toBe(`${MERGE_RECEIPT_TEXT.forced} 1`);
    const items = within(box).getByRole('list', { name: '已合入文件' }).querySelectorAll('li');
    expect([...items].map((li) => li.getAttribute('data-forced'))).toEqual([null, null, 'true']);
    expect(items[2].textContent).toBe(`src/main.rs${MERGE_RECEIPT_TEXT.forced}`);
    expect(items[0].textContent).toBe('docs/guide.md');
    const short = within(box).getByTestId('merge-receipt-id').querySelector('code');
    expect(short?.getAttribute('title')).toBe(result.mergeId);
    expect(short?.textContent).not.toBe(result.mergeId);
    const full = within(box).getByRole('textbox', { name: '完整合入编号（只读，可复制）' }) as HTMLInputElement;
    expect(full.value).toBe(result.mergeId);
    expect(full.readOnly).toBe(true);
  });

  it('普通回执：不显示幂等重放与强制越界徽标', async () => {
    const target = run();
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    fireEvent.click(screen.getByRole('button', { name: '审阅并合入到项目…' }));
    const dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ });
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    const box = await screen.findByTestId('merge-receipt');
    expect(box.getAttribute('data-replayed')).toBe('false');
    expect(within(box).queryByTestId('merge-receipt-replayed')).toBeNull();
    expect(within(box).queryByTestId('merge-receipt-forced')).toBeNull();
    expect(within(box).getByText('已合入 2 个文件')).toBeTruthy();
  });
});

/* ───────────────────────── 开发态 mock 状态机 ───────────────────────── */

type RealClient = typeof import('../../../ipc/client');

/** mock 后端中本测试用到的调试句柄（结构化声明，不引用 mock 目录的类型）。 */
interface MockMergeHandle {
  state: {
    orchestrationRuns: Map<string, OrchestrationRunView>;
    projects: Array<{ id: string; rootPath: string }>;
  };
  sandboxMerges: {
    records: Array<{ mergeId: string; idempotencyKey: string; state: 'applying' | 'applied' | 'failed' }>;
    links: Map<string, Set<string>>;
    staged: Map<string, Set<string>>;
    heads: Map<string, string>;
    targets: Map<string, Map<string, string>>;
    failNextApply: boolean;
  };
  dispose(): void;
}

describe('开发态 mock · 合入状态机与后端对齐', () => {
  let real: RealClient;
  let backend: MockMergeHandle | null = null;

  async function boot() {
    vi.stubEnv('VITE_IPC_MOCK', '1');
    window.history.replaceState(null, '', '/?stage=m4-guard');
    real = await vi.importActual<RealClient>('../../../ipc/client');
    real.resetIpcBackend();
    expect(real.getIpcMode()).toBe('mock');
    backend = (await real.getBackend()) as unknown as MockMergeHandle;
    const finished = [...backend.state.orchestrationRuns.values()].find(
      (item) => item.execution === 'sandbox' && item.state === 'completed' && item.taskCards[0]?.outputs.length,
    )!;
    const root = backend.state.projects.find(({ id }) => id === finished.projectId)!.rootPath;
    const sel: SandboxMergePreviewReq = { runId: finished.id, taskCardId: finished.taskCards[0].id, attempt: finished.taskCards[0].outputs[0].attempt };
    return { mock: backend, finished, root, sel };
  }

  function request(sel: SandboxMergePreviewReq, reviewed: SandboxMergePreviewRes, extra: Partial<SandboxMergeReq> = {}): SandboxMergeReq {
    return {
      ...sel,
      expectedOutputsDigest: reviewed.outputsDigest,
      expectedTargetHead: reviewed.targetHead,
      expectedTargetState: reviewed.targetState,
      idempotencyKey: newIdempotencyKey(),
      confirm: reviewed.confirm,
      approvedOutOfScopePaths: [],
      allowRemerge: false,
      ...extra,
    };
  }

  afterEach(() => {
    backend?.dispose();
    backend = null;
    real?.resetIpcBackend();
    window.history.replaceState(null, '', '/');
  });

  it('只读预览确定；同键同载荷重放（不重复写入）；同键不同载荷冲突；重复合入需 allowRemerge；摘要陈旧按 reason 报告', async () => {
    const { mock, root, sel } = await boot();
    const first = await real.ipc.sandboxMergePreview(sel);
    expect(first).toMatchObject({ targetHead: 'NON_GIT', outOfScopePaths: [], nonOverridablePaths: [], alreadyApplied: null });
    expect(first.outputsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.confirm.reason).toBe('sandbox_merge');
    expect(await real.ipc.sandboxMergePreview(sel)).toEqual(first);

    const req = request(sel, first);
    await expect(real.ipc.sandboxMergeOutputs({ ...req, confirm: { ...first.confirm, digest: hex('f') } }))
      .rejects.toMatchObject({ code: 'CONFIRM_DIGEST_MISMATCH' });
    await expect(real.ipc.sandboxMergeOutputs({ ...req, idempotencyKey: 'short' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const applied = await real.ipc.sandboxMergeOutputs(req);
    expect(applied).toMatchObject({ replayed: false, forcedOutOfScope: [], targetPath: root, commitSha: null });
    const replay = await real.ipc.sandboxMergeOutputs(req);
    expect(replay).toEqual({ ...applied, replayed: true });
    expect(mock.sandboxMerges.records).toHaveLength(1);
    await expect(real.ipc.sandboxMergeOutputs({ ...req, allowRemerge: true })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });

    const second = await real.ipc.sandboxMergePreview(sel);
    expect(second.alreadyApplied).toMatchObject({ mergeId: applied.mergeId, mergedFiles: applied.mergedFiles, targetPath: root });
    expect(second.targetState).not.toBe(first.targetState);
    await expect(real.ipc.sandboxMergeOutputs(request(sel, second))).rejects.toMatchObject({ code: 'SANDBOX_MERGE_DUPLICATE' });
    await expect(real.ipc.sandboxMergeOutputs(request(sel, first, { allowRemerge: true })))
      .rejects.toMatchObject({ code: 'SANDBOX_MERGE_STALE', detail: { reason: 'target_state' } });
    mock.sandboxMerges.heads.set(root, 'c'.repeat(40));
    await expect(real.ipc.sandboxMergeOutputs(request(sel, second, { allowRemerge: true })))
      .rejects.toMatchObject({ code: 'SANDBOX_MERGE_STALE', detail: { reason: 'target_head' } });
    const moved = await real.ipc.sandboxMergePreview(sel);
    expect(moved.targetHead).toBe('c'.repeat(40));
    const again = await real.ipc.sandboxMergeOutputs(request(sel, moved, { allowRemerge: true }));
    expect(again.replayed).toBe(false);
    expect(again.mergeId).not.toBe(applied.mergeId);
    expect(mock.sandboxMerges.records.map(({ state }) => state)).toEqual(['applied', 'applied']);
    expect((await real.ipc.sandboxMergePreview(sel)).alreadyApplied?.mergeId).toBe(again.mergeId);
  });

  it('写入中断（applying 残留）与上次失败（failed）分别报告 interrupted_applying / previously_failed', async () => {
    const { mock, root, sel } = await boot();
    const reviewed = await real.ipc.sandboxMergePreview(sel);
    mock.sandboxMerges.failNextApply = true;
    const doomed = request(sel, reviewed);
    await expect(real.ipc.sandboxMergeOutputs(doomed)).rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    expect(mock.sandboxMerges.records.map(({ state }) => state)).toEqual(['failed']);
    await expect(real.ipc.sandboxMergeOutputs(doomed)).rejects.toMatchObject({ code: 'SANDBOX_MERGE_STALE', detail: { reason: 'previously_failed' } });
    // 换新 key 后可正常合入（失败的写入不改变目标）
    const ok = request(sel, await real.ipc.sandboxMergePreview(sel));
    expect((await real.ipc.sandboxMergeOutputs(ok)).replayed).toBe(false);
    mock.sandboxMerges.records[1].state = 'applying';
    const { mergeId } = mock.sandboxMerges.records[1];
    await expect(real.ipc.sandboxMergeOutputs(ok)).rejects.toMatchObject({
      code: 'SANDBOX_MERGE_STALE', detail: { reason: 'interrupted_applying', interruptedMergeId: mergeId },
    });
    const fresh = await real.ipc.sandboxMergePreview(sel);
    expect(fresh.interruptedMergeId).toBe(mergeId);
    await expect(real.ipc.sandboxMergeOutputs(request(sel, fresh, { allowRemerge: true })))
      .rejects.toMatchObject({ code: 'SANDBOX_MERGE_STALE', detail: { reason: 'interrupted_applying' } });
    const disk = new Map(mock.sandboxMerges.targets.get(root));
    const error = await real.ipc.sandboxMergeRecover({ mergeId }).catch((problem: { code: string; detail: { reason: 'sandbox_merge'; digest: string } }) => problem);
    expect(error).toMatchObject({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'sandbox_merge', tier: 't2' } });
    if (!error) throw new Error('Missing recovery challenge');
    await expect(real.ipc.sandboxMergeRecover({ mergeId, confirm: fresh.confirm })).rejects.toMatchObject({ code: 'CONFIRM_DIGEST_MISMATCH' });
    expect(mock.sandboxMerges.records[1].state).toBe('applying');
    await real.ipc.sandboxMergeRecover({ mergeId, confirm: { reason: error.detail.reason, digest: error.detail.digest } });
    expect(mock.sandboxMerges.records[1].state).toBe('failed');
    expect(mock.sandboxMerges.targets.get(root)).toEqual(disk);
    expect((await real.ipc.sandboxMergePreview(sel)).interruptedMergeId).toBeUndefined();
    await expect(real.ipc.sandboxMergeRecover({ mergeId })).rejects.toMatchObject({ code: 'SANDBOX_MERGE_STALE', detail: { reason: 'not_applying' } });
    expect(await real.ipc.sandboxMergeOutputs(request(sel, await real.ipc.sandboxMergePreview(sel)))).toMatchObject({ replayed: false });
  });

  it('越界：精确审批才放行并回传 forcedOutOfScope、标记任务卡；不可覆写路径与暂存冲突一律拒绝', async () => {
    const { mock, finished, root, sel } = await boot();
    const source = mock.state.orchestrationRuns.get(finished.id)!.taskCards[0];
    source.outputs.push(output('scripts/extra.sh', { inScope: false, attempt: sel.attempt }));
    const reviewed = await real.ipc.sandboxMergePreview(sel);
    expect(reviewed.outOfScopePaths).toEqual(['scripts/extra.sh']);
    expect(reviewed.confirm.reason).toBe('out_of_scope_merge');
    for (const approvedOutOfScopePaths of [[], ['scripts/extra.sh', 'scripts/extra.sh'], ['scripts/extra.sh', 'docs/none.md']]) {
      await expect(real.ipc.sandboxMergeOutputs(request(sel, reviewed, { approvedOutOfScopePaths })))
        .rejects.toMatchObject({ code: 'SANDBOX_VIOLATION' });
    }
    mock.sandboxMerges.staged.set(root, new Set(['scripts/extra.sh']));
    await expect(real.ipc.sandboxMergeOutputs(request(sel, reviewed, { approvedOutOfScopePaths: ['scripts/extra.sh'] })))
      .rejects.toMatchObject({ code: 'MERGE_CONFLICT' });
    mock.sandboxMerges.staged.clear();
    const forced = await real.ipc.sandboxMergeOutputs(request(sel, reviewed, { approvedOutOfScopePaths: ['scripts/extra.sh'] }));
    expect(forced.forcedOutOfScope).toEqual(['scripts/extra.sh']);
    expect(forced.mergedFiles).toContain('scripts/extra.sh');
    expect(source.riskFlags).toContain('out_of_scope_forced');

    source.outputs.push(output('.git/hooks/post-merge', { inScope: false, attempt: sel.attempt }));
    mock.sandboxMerges.links.set(root, new Set([source.outputs[0].relPath]));
    const blocked = await real.ipc.sandboxMergePreview(sel);
    expect(blocked.nonOverridablePaths).toEqual(expect.arrayContaining(['.git/hooks/post-merge', source.outputs[0].relPath]));
    expect(blocked.outOfScopePaths).toContain('.git/hooks/post-merge');
    await expect(
      real.ipc.sandboxMergeOutputs(request(sel, blocked, { allowRemerge: true, approvedOutOfScopePaths: blocked.outOfScopePaths })),
    ).rejects.toMatchObject({ code: 'SANDBOX_VIOLATION' });
  });

  it('界面 × mock：网络中断后同键重试命中幂等重放（只写一次）；再次打开展示既有回执，勾选「再次合入」后换新 key 合入', async () => {
    const { mock, finished } = await boot();
    const target = await real.ipc.orchGet({ runId: finished.id });
    useWorkspaceStore.setState({ activeProjectId: target.projectId, activeSessionId: target.sessionId });
    fake.ipc.projectWorktreeList.mockImplementation((req) => real.ipc.projectWorktreeList(req));
    fake.ipc.sandboxMergePreview.mockImplementation((req) => real.ipc.sandboxMergePreview(req));
    fake.ipc.sandboxMergeOutputs.mockImplementation((req) => real.ipc.sandboxMergeOutputs(req));
    fake.ipc.sandboxMergeOutputs.mockImplementationOnce(async (req: SandboxMergeReq) => {
      await real.ipc.sandboxMergeOutputs(req);
      throw { code: 'PROCESS_TIMEOUT', message: '等待合入响应超时', retryable: true };
    });
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    const trigger = screen.getByRole('button', { name: '审阅并合入到项目…' });
    fireEvent.click(trigger);
    let dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ });
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    await within(dialog).findByText('PROCESS_TIMEOUT');
    expect(mock.sandboxMerges.records).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '重试合入沙箱产出' }));
    const box = await screen.findByTestId('merge-receipt');
    expect(within(box).getByTestId('merge-receipt-replayed').textContent).toBe(MERGE_RECEIPT_TEXT.replayed);
    expect(mock.sandboxMerges.records).toHaveLength(1);
    const [firstTry, retry] = sentRequests();
    expect(retry.idempotencyKey).toBe(firstTry.idempotencyKey);

    fireEvent.click(trigger);
    dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ });
    const section = await within(dialog).findByTestId('merge-already-applied');
    expect(section.querySelector(`code[title="${mock.sandboxMerges.records[0].mergeId}"]`)).not.toBeNull();
    await waitFor(() => expect(within(dialog).queryByTestId('merge-preview-loading')).toBeNull());
    expect(confirmButton(dialog).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: MERGE_REVIEW_TEXT.remerge }));
    await ready(dialog);
    fireEvent.click(confirmButton(dialog));
    await waitFor(() => expect(mock.sandboxMerges.records).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const third = sentRequests()[2];
    expect(third.allowRemerge).toBe(true);
    expect(third.idempotencyKey).not.toBe(firstTry.idempotencyKey);
    expect(within(screen.getByTestId('merge-receipt')).queryByTestId('merge-receipt-replayed')).toBeNull();
  });
});
