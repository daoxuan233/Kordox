/**
 * M2-F02 · MergeShadowPanel（'merge-review.panel'；RQ-7 = A+；W3 RQ-2）。
 *
 * - 文件列表：> 200 文件时窗口化（DOM 行数有界、滚动换窗口），越界文件红标；≤ 200 全量渲染。
 * - 单文件快照（Codex L2 MAJOR-4）：点击文件经只读 sandbox_artifact_read 按 runId / taskCardId / attempt / relPath 读取，
 *   按 relPath 缓存不重复请求；展示大小 / 哈希前缀 / 截断提示；失败以 compact ErrorCard 降级可重新读取，二进制只列
 *   大小与哈希；attempt 为 null 时不发请求只提示；窗口化列表的定高行与 DOM 行数上限不变。
 * - 快照字节上限与缓存裁剪（Codex L2 R2 MINOR）：请求带 maxPreviewBytes = 65 536；非文本（含 base64 载荷）不渲染载荷；
 *   文本超过 20 000 字符只保留前 20 000 字符；缓存至多 32 条，超出淘汰最早写入的条目、被淘汰的条目重新展开才再请求。
 * - 入口可达：已合入卡回执（SandboxMergeRes）与重开面板 alreadyApplied（MergeReceiptView）两路均渲染回滚按钮；缺
 *   postMergeState 不渲染；服务端回执已带 rolledBackAt 时只显示已回滚。
 * - 入口可达判定（Codex L2 MAJOR-1）：只读预览返回前（checking）只显示校验提示、不渲染回滚按钮；预览失败（error）不开放
 *   回滚，「重试校验」重跑预览成功后才出现按钮；重试发现写入中断切为 interrupted。
 * - 门控闭环与跨实例同步（Codex L2 R2 MAJOR-1）：同一 mergeId 已展开 T2 确认框后执行次数 null → 1，新预览 checking /
 *   error / interrupted 时确认框立即收起、不发回滚；校验重新通过后原确认流程恢复（同键 + 原样门票），中断则永久锁定。
 *   同 (runId, taskCardId, worktreeRef) 的另一实例经回滚请求或只读预览发现写入中断 → 本实例已展开的确认框立即收起并
 *   呈现中断提示，同一时刻点击旧确认按钮也不提交；其它目标不受影响，同目标新挂载的实例直接为中断。
 * - 目标切换（Codex L2 R3 MAJOR-1）：同一 mergeId 目标 A 已 ready 并展开确认框 → 切到 B（预览在途）→ B 返回前切回 A：
 *   立即回到 checking、确认框收起、旧确认处理不提交，B 的迟到结果不影响 A，新的 A 预览返回后原确认流程才恢复；目标 A
 *   写入中断（预览或回滚请求发现）后切到 B（不同 worktreeRef）：B 预览通过即正常开放回滚，切回 A 仍锁定。
 * - 在途快照不淘汰（Codex L2 R3 MINOR）：连续展开 33 个读取在途的文件（超过缓存上限 32）后切回第 1 个，仍为读取中、
 *   不重复请求，其返回后直接显示。
 * - 回滚：首段不带确认 → 服务端 CONFIRMATION_REQUIRED → 确认框只展示服务端摘要 → 同一幂等键 + 原样门票重发；同一确认的
 *   重试幂等键不变；ROLLBACK_TARGET_DRIFTED 逐条列出漂移路径并提供 T3 强制回滚（原样透传门票）；SHADOW_MISSING 呈现
 *   ErrorCard；interrupted_applying（预览或回滚请求发现）不渲染回滚入口、只引导桌面恢复。
 * - 归属锁定与刷新（Codex R2 #1）：成功响应一到原 mergeId 按钮即禁用、不能再发回滚，两入口共用、不等刷新、切换入口不恢复；
 *   只读刷新只接收同 ID 且 rolledBackAt 非空的回执；预览失败 / 无回执 / 同 ID 旧状态 / 另一较新 ID 均不覆写、不解禁，重试
 *   只读。同一 mergeId 另一入口回滚成功时，本入口已展开的确认框同步收起（Codex L2 MINOR-1）。
 * - 宿主链回归（Codex R1 #1）：真实 TaskFlowCard 走一次 onMerged → 审阅面板卸载后回执处仍挂载本插槽并渲染回滚按钮；
 *   真实 SandboxMergeReview 重开面板 alreadyApplied 同样可达。
 * IPC 经 vi.mock 替换 src/ipc/client；未设定的调用一律挂起。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxMergeReview } from '../../components/chat/SandboxMergeReview';
import { TaskFlowCard } from '../../components/chat/TaskFlowCard';
import { CONFIRM_REASON_COPY, digestPreview } from '../../components/common/confirmationCopy';
import type { MergeReceiptView } from '../../ipc/client';
import type {
  ArtifactContent,
  OrchestrationRunView,
  SandboxMergePreviewRes,
  SandboxMergeRes,
  SandboxOutputView,
  TaskCardView,
} from '../../ipc/types';
import { clearUiExtensionsForTest } from '../../kernel/extensions';
import type { MergeReviewPanelContext } from '../../kernel/slotContexts';
import { resetKernelModulesStore, useKernelModulesStore } from '../../state/kernelModules';
import { resetWorkspaceStore, useWorkspaceStore } from '../../state/projects';
import MergeShadowPanel, { WINDOW_THRESHOLD, resetRollbackSessionForTest } from './MergeShadowPanel';
import { register } from './register';

const fake = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {};
  const ipc = new Proxy(fns, {
    get(target, key: string) {
      if (!(key in target)) target[key] = vi.fn(() => new Promise(() => undefined));
      return target[key];
    },
  });
  return { fns, ipc };
});

vi.mock('../../ipc/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ipc/client')>()),
  ipc: fake.ipc,
  invokeGuardedCommand: (_cmd: string, req: unknown, current: () => boolean) =>
    current() ? fake.ipc.sandboxMergeOutputs(req) : Promise.reject(new Error('stale view')),
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

/* ───────────────────────── 夹具 ───────────────────────── */

const PROJECT_ID = 'p-shadow';
const SESSION_ID = 's-shadow';
const RUN_ID = 'run-shadow';
const LAZY = { timeout: 5000 } as const;
const MERGE_ID = '0193a5b2-7c41-7d10-9e2f-4a6b8c0d1e2f';
const OTHER_ID = '0193a5b2-7c41-7d10-9e2f-4a6b8c0d9999';
const POST = 'a'.repeat(64);
const SHADOW_REF = `refs/kordox/shadow/merge/${MERGE_ID}`;
const T2_DIGEST = '5'.repeat(64);
const T3_DIGEST = '7'.repeat(64);
const ROLLED_AT = Date.UTC(2026, 11, 14, 3, 30, 0);
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const OUTPUTS: SandboxOutputView[] = [
  { relPath: 'docs/guide.md', changeKind: 'modified', inScope: true, sha256: 'b'.repeat(64), bytes: 12, attempt: 1 },
  { relPath: 'docs/notes.md', changeKind: 'added', inScope: true, sha256: 'c'.repeat(64), bytes: 8, attempt: 1 },
];

const RESULT: SandboxMergeRes = {
  mergedFiles: ['docs/guide.md', 'docs/notes.md'],
  targetPath: 'D:\\work\\merge-shadow',
  commitSha: null,
  mergeId: MERGE_ID,
  replayed: false,
  forcedOutOfScope: [],
  postMergeState: POST,
  shadowRef: SHADOW_REF,
};

const APPLIED: MergeReceiptView = {
  mergeId: MERGE_ID,
  mergedFiles: ['docs/guide.md', 'docs/notes.md'],
  targetPath: 'D:\\work\\merge-shadow',
  commitSha: null,
  forcedOutOfScope: [],
  postMergeState: POST,
  shadowRef: SHADOW_REF,
};

const SNAPSHOT: ArtifactContent = {
  projectId: PROJECT_ID,
  relPath: 'docs/guide.md',
  bytes: 12,
  sha256: 'b'.repeat(64),
  mime: 'text/markdown',
  kind: 'text',
  encoding: 'utf8',
  content: '# Guide\nhello',
  truncated: true,
  utf8Lossy: false,
};

function ctx(receipt: MergeReviewPanelContext['receipt'], patch: Partial<MergeReviewPanelContext> = {}): MergeReviewPanelContext {
  return {
    projectId: PROJECT_ID,
    enabledModules: ['companion'],
    runId: RUN_ID,
    cardKey: 'TC-01',
    taskCardId: 'card-1',
    attempt: 1,
    worktreeRef: null,
    receipt,
    ...patch,
  };
}

function preview(overrides: Partial<SandboxMergePreviewRes> = {}): SandboxMergePreviewRes {
  return {
    outputsDigest: '1'.repeat(64),
    targetHead: 'NON_GIT',
    targetState: '2'.repeat(64),
    files: OUTPUTS,
    outOfScopePaths: [],
    nonOverridablePaths: [],
    alreadyApplied: null,
    confirm: { reason: 'sandbox_merge', digest: '3'.repeat(64) },
    ...overrides,
  };
}

function failure(code: string, detail?: unknown, retryable = false) {
  return { code, message: `${code} from backend`, retryable, detail };
}

const T2_CHALLENGE = failure('CONFIRMATION_REQUIRED', {
  confirm: { reason: 'merge_rollback', digest: T2_DIGEST },
  tier: 't2',
  summary: 'Confirm merge rollback',
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function card(): TaskCardView {
  return {
    id: 'card-1',
    cardKey: 'TC-01',
    seq: 1,
    revision: 1,
    title: '合入影子面板',
    goal: '验证已合入卡的回滚入口',
    writeScope: ['docs/'],
    acceptance: ['回执处可回滚'],
    dependsOn: [],
    effortHint: 'high',
    stage: 'dispatched',
    r2Result: 'passed',
    r2Note: null,
    execState: 'passed',
    attempts: 1,
    r3Limit: 2,
    r3ExtraRounds: 0,
    outputs: OUTPUTS,
    updatedAt: ROLLED_AT,
    rev: 1,
  };
}

function run(): OrchestrationRunView {
  return {
    id: RUN_ID,
    sessionId: SESSION_ID,
    turnId: 't-shadow',
    projectId: PROJECT_ID,
    state: 'completed',
    resumeState: null,
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: { level: 'L3', scoreX10: 80, reasons: ['跨模块改动'], band: 'clear', llmReviewed: false, llmSpanId: null },
    route: [],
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
    createdAt: ROLLED_AT,
    updatedAt: ROLLED_AT,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 1,
  };
}

function rollbackButton(scope: HTMLElement | Document = document): HTMLButtonElement {
  const button = (scope instanceof Document ? scope.body : scope).querySelector<HTMLButtonElement>('[data-testid="merge-shadow-rollback"]');
  if (!button) throw new Error('回滚按钮未渲染');
  return button;
}

/** 入口可达判定（只读预览）通过后才渲染回滚按钮：等待其出现。 */
function readyRollbackButton(scope: HTMLElement | Document = document): Promise<HTMLButtonElement> {
  return waitFor(() => rollbackButton(scope));
}

function rollbackCalls(): Array<Record<string, unknown>> {
  return fake.ipc.mergeRollback.mock.calls.map(([req]) => req as Record<string, unknown>);
}

/** 已合入文件行内的文件名按钮（行位于折叠的 details 内，按 DOM 查询）。 */
function fileButton(path: string): HTMLButtonElement {
  const button = screen.getByTestId('merge-shadow-files').querySelector<HTMLButtonElement>(`li[data-path="${path}"] button`);
  if (!button) throw new Error(`文件行未渲染：${path}`);
  return button;
}

/** 单文件快照的只读请求：显式带后端预览字节上限 maxPreviewBytes = 65 536（Codex L2 R2 MINOR）。 */
function artifactReq(relPath: string) {
  return { runId: RUN_ID, taskCardId: 'card-1', attempt: 1, relPath, maxPreviewBytes: 65_536 };
}

/**
 * 取出该节点当前渲染保存的点击处理（React DOM 内部 props；须在节点卸载前取出）。门控收起后再调用它，模拟旧闭包 /
 * 异步回调仍被触发的竞态：验证 begin / send 自身复核门控，而不只依赖重新渲染把界面收起。
 */
function staleHandler(node: Element): () => void {
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps$'));
  const handler = key ? (node as unknown as Record<string, { onClick?: unknown } | undefined>)[key]?.onClick : undefined;
  if (typeof handler !== 'function') throw new Error('未找到当前渲染的点击处理');
  return handler as () => void;
}

/** 点「回滚」→ 服务端签发 T2 挑战 → 在确认框中确认（确认框在 scope 内查找）。 */
async function confirmRollback(scope: HTMLElement = document.body): Promise<HTMLElement> {
  fireEvent.click(await readyRollbackButton(scope));
  const dialog = await within(scope).findByRole('alertdialog', { name: /回滚本次合入/ });
  fireEvent.click(within(dialog).getByRole('button', { name: /^(确认回滚本次合入|重试回滚)$/ }));
  return dialog;
}

beforeEach(() => {
  for (const key of Object.keys(fake.fns)) delete fake.fns[key];
  resetRollbackSessionForTest();
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  resetWorkspaceStore();
  useWorkspaceStore.setState({ activeProjectId: PROJECT_ID, activeSessionId: SESSION_ID });
  useKernelModulesStore.setState({ status: 'ready', enabledModules: ['companion'] });
  fake.ipc.sandboxMergePreview.mockResolvedValue(preview());
  fake.ipc.projectWorktreeList.mockResolvedValue([]);
  fake.ipc.projectWriteLockStatus.mockResolvedValue({ projectId: PROJECT_ID, activeRunId: null });
});

afterEach(() => {
  cleanup();
  resetRollbackSessionForTest();
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  resetWorkspaceStore();
});

/* ───────────────────────── 文件列表 ───────────────────────── */

describe('逐文件折叠列表', () => {
  it(`> ${WINDOW_THRESHOLD} 个文件：窗口化列表 DOM 行数有界，滚动后换到对应窗口；越界文件红标`, () => {
    const files = Array.from({ length: 1000 }, (_, index) => `src/gen/file-${String(index).padStart(4, '0')}.ts`);
    render(<MergeShadowPanel ctx={ctx({ ...RESULT, mergedFiles: files, forcedOutOfScope: [files[3], files[600]] })} />);
    const list = screen.getByTestId('merge-shadow-files');
    const rows = () => list.querySelectorAll('li[data-path]');
    expect(list.dataset.windowed).toBe('true');
    expect(list.querySelector('summary')?.textContent).toBe('已合入 1000 个文件 · 越界 2 个');
    expect(rows().length).toBeGreaterThan(0);
    expect(rows().length).toBeLessThanOrEqual(60);
    const flagged = list.querySelector<HTMLElement>(`li[data-path="${files[3]}"]`);
    expect(flagged?.dataset.outOfScope).toBe('true');
    expect(within(flagged as HTMLElement).getByText('越界').className).toBe('tf-out-flag');
    expect(list.querySelector(`li[data-path="${files[600]}"]`)).toBeNull();

    const scroller = screen.getByTestId('merge-shadow-scroller');
    Object.defineProperty(scroller, 'scrollTop', { value: 24 * 590, configurable: true });
    fireEvent.scroll(scroller);
    expect(rows().length).toBeLessThanOrEqual(60);
    expect(list.querySelector(`li[data-path="${files[600]}"]`)).not.toBeNull();
    expect(list.querySelector<HTMLElement>(`li[data-path="${files[600]}"]`)?.dataset.outOfScope).toBe('true');
    expect(list.querySelector(`li[data-path="${files[3]}"]`)).toBeNull();
  });

  it(`≤ ${WINDOW_THRESHOLD} 个文件：全量渲染、不窗口化`, () => {
    const files = Array.from({ length: WINDOW_THRESHOLD }, (_, index) => `docs/page-${index}.md`);
    render(<MergeShadowPanel ctx={ctx({ ...RESULT, mergedFiles: files })} />);
    const list = screen.getByTestId('merge-shadow-files');
    expect(list.dataset.windowed).toBeUndefined();
    expect(list.querySelectorAll('li[data-path]')).toHaveLength(WINDOW_THRESHOLD);
    expect(list.querySelectorAll('.tf-out-flag')).toHaveLength(0);
  });
});

/* ───────────────────────── 单文件快照 ───────────────────────── */

describe('逐文件快照按需展开（Codex L2 MAJOR-4）', () => {
  it('点击文件 → 只读 sandbox_artifact_read 读取该次执行的快照（大小 / 哈希前缀 / 截断提示）；同一 relPath 缓存不重复请求', async () => {
    fake.ipc.sandboxArtifactRead.mockResolvedValue(SNAPSHOT);
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    expect(fileButton('docs/guide.md').getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(fileButton('docs/guide.md'));
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(1);
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledWith(artifactReq('docs/guide.md'));
    expect(fileButton('docs/guide.md').getAttribute('aria-expanded')).toBe('true');

    const view = screen.getByTestId('merge-shadow-file-preview');
    expect(view.dataset.path).toBe('docs/guide.md');
    expect(fileButton('docs/guide.md').getAttribute('aria-controls')).toBe(view.id);
    await waitFor(() => expect(view.querySelector('pre')?.textContent).toBe('# Guide\nhello'));
    const meta = within(view).getByTestId('merge-shadow-file-meta').textContent ?? '';
    expect(meta).toContain('12 字节');
    expect(meta).toContain(digestPreview(SNAPSHOT.sha256));
    expect(meta).toContain('后端预览已截断');

    // 收起后再展开：命中组件内缓存，不再请求
    fireEvent.click(fileButton('docs/guide.md'));
    expect(screen.queryByTestId('merge-shadow-file-preview')).toBeNull();
    fireEvent.click(fileButton('docs/guide.md'));
    expect(screen.getByTestId('merge-shadow-file-preview').querySelector('pre')?.textContent).toBe('# Guide\nhello');
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(1);
    // 只读：不触发回滚
    expect(fake.ipc.mergeRollback).not.toHaveBeenCalled();
  });

  it('读取失败 → compact ErrorCard 降级、可重新读取；二进制 / 无内容只列大小与哈希', async () => {
    fake.ipc.sandboxArtifactRead
      .mockRejectedValueOnce(failure('PROCESS_TIMEOUT', undefined, true))
      .mockResolvedValueOnce({ ...SNAPSHOT, relPath: 'docs/notes.md', bytes: 2048, kind: 'binary', encoding: null, content: null, truncated: false });
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(fileButton('docs/notes.md'));
    const view = screen.getByTestId('merge-shadow-file-preview');
    await waitFor(() => expect(view.querySelector('[data-error-code="PROCESS_TIMEOUT"]')).not.toBeNull());
    expect(view.querySelector('.error-card')?.classList.contains('is-compact')).toBe(true);
    expect(view.querySelector('pre')).toBeNull();

    const retry = [...view.querySelectorAll('button')].find((button) => button.textContent?.includes('重新读取'));
    if (!retry) throw new Error('重新读取按钮未渲染');
    fireEvent.click(retry);
    await waitFor(() => expect(within(view).getByTestId('merge-shadow-file-meta').textContent).toContain('2,048 字节'));
    expect(view.textContent).toContain('非文本文件或未传输内容');
    expect(view.querySelector('pre')).toBeNull();
    expect(view.querySelector('[data-error-code]')).toBeNull();
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(2);
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenLastCalledWith(artifactReq('docs/notes.md'));
  });

  it('执行次数未知（attempt === null）→ 不发起读取，只提示重开审阅面板', async () => {
    render(<MergeShadowPanel ctx={ctx(RESULT, { attempt: null })} />);
    fireEvent.click(fileButton('docs/guide.md'));
    expect(screen.getByTestId('merge-shadow-file-unavailable').textContent).toBe('未携带执行次数，重开审阅面板可展开单文件快照。');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fake.ipc.sandboxArtifactRead).not.toHaveBeenCalled();
  });

  it(`> ${WINDOW_THRESHOLD} 个文件：快照展示在列表外的详情区，不改变定高行与 DOM 行数上限`, async () => {
    const files = Array.from({ length: 500 }, (_, index) => `src/gen/file-${index}.ts`);
    fake.ipc.sandboxArtifactRead.mockResolvedValue({ ...SNAPSHOT, relPath: files[5], content: 'export {};', truncated: false });
    render(<MergeShadowPanel ctx={ctx({ ...RESULT, mergedFiles: files })} />);
    fireEvent.click(fileButton(files[5]));
    const view = screen.getByTestId('merge-shadow-file-preview');
    await waitFor(() => expect(view.querySelector('pre')?.textContent).toBe('export {};'));
    expect(screen.getByTestId('merge-shadow-scroller').contains(view)).toBe(false);
    const list = screen.getByTestId('merge-shadow-files');
    expect(list.querySelectorAll('li[data-path]').length).toBeLessThanOrEqual(60);
    expect(list.querySelector<HTMLElement>(`li[data-path="${files[5]}"]`)?.style.height).toBe('24px');
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledWith(artifactReq(files[5]));
  });
});

describe('快照字节上限与缓存裁剪（Codex L2 R2 MINOR）', () => {
  const PAYLOAD = 'QkFTRTY0LVBBWUxPQUQtUkVBRC1CQUNL'.repeat(256);

  it.each<[string, Partial<ArtifactContent>]>([
    ['二进制 · base64', { kind: 'binary', encoding: 'base64', mime: 'application/octet-stream' }],
    ['图片 · base64', { kind: 'image', encoding: 'base64', mime: 'image/png' }],
    ['文本类型但 base64 编码', { kind: 'text', encoding: 'base64' }],
  ])('非文本响应（%s）→ 请求带 maxPreviewBytes: 65_536，不渲染二进制载荷，只列大小与哈希', async (_label, patch) => {
    fake.ipc.sandboxArtifactRead.mockResolvedValue({ ...SNAPSHOT, relPath: 'docs/notes.md', bytes: 4096, truncated: false, content: PAYLOAD, ...patch });
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(fileButton('docs/notes.md'));
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledWith(artifactReq('docs/notes.md'));
    const view = screen.getByTestId('merge-shadow-file-preview');
    await waitFor(() => expect(within(view).getByTestId('merge-shadow-file-meta').textContent).toContain('4,096 字节'));
    expect(view.textContent).toContain('非文本文件或未传输内容');
    expect(view.querySelector('pre')).toBeNull();
    expect(document.body.textContent).not.toContain('QkFTRTY0');

    // 收起再展开命中缓存：缓存中不留载荷，仍只列大小与哈希
    fireEvent.click(fileButton('docs/notes.md'));
    fireEvent.click(fileButton('docs/notes.md'));
    expect(screen.getByTestId('merge-shadow-file-preview').querySelector('pre')).toBeNull();
    expect(document.body.textContent).not.toContain('QkFTRTY0');
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(1);
  });

  it('文本超过 20 000 字符 → 写入缓存前截断：只显示前 20 000 字符并提示，命中缓存仍为截断后的文本', async () => {
    const long = `${'a'.repeat(20_000)}TAIL-BEYOND-LIMIT`;
    fake.ipc.sandboxArtifactRead.mockResolvedValue({ ...SNAPSHOT, bytes: long.length, content: long, truncated: false });
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(fileButton('docs/guide.md'));
    const view = screen.getByTestId('merge-shadow-file-preview');
    await waitFor(() => expect(view.querySelector('pre')).not.toBeNull());
    expect(view.querySelector('pre')?.textContent).toHaveLength(20_000);
    expect(view.textContent).not.toContain('TAIL-BEYOND-LIMIT');
    expect(within(view).getByTestId('merge-shadow-file-meta').textContent).toContain('此处只显示前 20,000 字符');

    fireEvent.click(fileButton('docs/guide.md'));
    fireEvent.click(fileButton('docs/guide.md'));
    expect(screen.getByTestId('merge-shadow-file-preview').querySelector('pre')?.textContent).toHaveLength(20_000);
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(1);
  });

  it('缓存至多 32 条：超出时淘汰最早写入的条目；保留的 32 条命中缓存不再请求，被淘汰的条目重新展开才再读取', async () => {
    const files = Array.from({ length: 40 }, (_, index) => `docs/page-${String(index).padStart(2, '0')}.md`);
    fake.ipc.sandboxArtifactRead.mockImplementation((req: { relPath: string }) =>
      Promise.resolve({ ...SNAPSHOT, relPath: req.relPath, content: `content of ${req.relPath}`, truncated: false }),
    );
    render(<MergeShadowPanel ctx={ctx({ ...RESULT, mergedFiles: files })} />);
    const shown = () => screen.getByTestId('merge-shadow-file-preview').querySelector('pre')?.textContent;
    for (const path of files) {
      fireEvent.click(fileButton(path));
      await waitFor(() => expect(shown()).toBe(`content of ${path}`));
    }
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(40);

    // 最近写入的 32 条仍在缓存：逐个展开立即显示、不再请求
    for (const path of files.slice(8)) {
      fireEvent.click(fileButton(path));
      expect(shown()).toBe(`content of ${path}`);
    }
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(40);

    // 最早写入的 8 条已被淘汰：重新展开才再读取
    fireEvent.click(fileButton(files[7]));
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(41);
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenLastCalledWith(artifactReq(files[7]));
    await waitFor(() => expect(shown()).toBe(`content of ${files[7]}`));
    fireEvent.click(fileButton(files[0]));
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(42);
    await waitFor(() => expect(shown()).toBe(`content of ${files[0]}`));
  });

  it('正在读取的条目不被淘汰（Codex L2 R3 MINOR）：连续展开 33 个读取在途的文件后切回第 1 个，仍为读取中、不重复请求；其返回后直接显示', async () => {
    const files = Array.from({ length: 33 }, (_, index) => `docs/slow-${String(index).padStart(2, '0')}.md`);
    const pending = new Map<string, (content: ArtifactContent) => void>();
    fake.ipc.sandboxArtifactRead.mockImplementation((req: { relPath: string }) => {
      const read = deferred<ArtifactContent>();
      pending.set(req.relPath, read.resolve);
      return read.promise;
    });
    render(<MergeShadowPanel ctx={ctx({ ...RESULT, mergedFiles: files })} />);
    const view = () => screen.getByTestId('merge-shadow-file-preview');
    for (const path of files) {
      fireEvent.click(fileButton(path));
      expect(view().dataset.path).toBe(path);
      expect(view().textContent).toContain('正在读取文件快照…');
    }
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(33);
    expect(pending.size).toBe(33);

    // 33 条都在读取中（超过上限 32）：第 1 个在途条目未被淘汰，切回仍为读取中、不再请求
    fireEvent.click(fileButton(files[0]));
    expect(view().dataset.path).toBe(files[0]);
    expect(view().textContent).toContain('正在读取文件快照…');
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(33);

    // 第 1 个返回后直接显示；收起再展开命中缓存，仍不再请求
    await act(async () => {
      pending.get(files[0])?.({ ...SNAPSHOT, relPath: files[0], content: `content of ${files[0]}`, truncated: false });
    });
    await waitFor(() => expect(view().querySelector('pre')?.textContent).toBe(`content of ${files[0]}`));
    fireEvent.click(fileButton(files[0]));
    fireEvent.click(fileButton(files[0]));
    expect(view().querySelector('pre')?.textContent).toBe(`content of ${files[0]}`);
    expect(fake.ipc.sandboxArtifactRead).toHaveBeenCalledTimes(33);
  });
});

/* ───────────────────────── 入口与快照 ───────────────────────── */

describe('回滚入口（RQ-7 = A+）', () => {
  it('已合入卡回执（SandboxMergeRes）与重开面板 alreadyApplied（MergeReceiptView）两路都渲染回滚按钮与「已建合入前快照」', async () => {
    render(
      <>
        <div data-testid="entry-receipt">
          <MergeShadowPanel ctx={ctx(RESULT)} />
        </div>
        <div data-testid="entry-review">
          <MergeShadowPanel ctx={ctx(APPLIED)} />
        </div>
      </>,
    );
    for (const entry of ['entry-receipt', 'entry-review']) {
      const scope = screen.getByTestId(entry);
      const button = await readyRollbackButton(scope);
      expect(button.disabled).toBe(false);
      expect(button.textContent).toBe('回滚本次合入…');
      expect(within(scope).getByTestId('merge-shadow-snapshot').title).toBe(SHADOW_REF);
    }
    // 入口可达判定只读：按该回执的卡片 / 执行次数 / 目标读取合入预览
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2));
    expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1 });
  });

  it('目标为工作树时预览带 targetWorktreeId；执行次数未知时不带 attempt', async () => {
    render(<MergeShadowPanel ctx={ctx(RESULT, { attempt: null, worktreeRef: 'wt-2' })} />);
    await waitFor(() =>
      expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledWith({ runId: RUN_ID, taskCardId: 'card-1', targetWorktreeId: 'wt-2' }),
    );
  });

  it('缺 postMergeState → 不渲染回滚按钮（不推算状态），也不发起任何请求；没有 shadowRef 时不显示快照徽标', async () => {
    const { postMergeState: _post, shadowRef: _ref, ...bare } = RESULT;
    render(<MergeShadowPanel ctx={ctx(bare)} />);
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-snapshot')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();
    expect(screen.getByTestId('merge-shadow-no-state')).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fake.ipc.sandboxMergePreview).not.toHaveBeenCalled();
    expect(fake.ipc.mergeRollback).not.toHaveBeenCalled();
  });

  it('服务端回执已带 rolledBackAt → 只显示已回滚，不渲染回滚按钮', () => {
    render(<MergeShadowPanel ctx={ctx({ ...APPLIED, rolledBackAt: ROLLED_AT })} />);
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();
    expect(screen.getByTestId('merge-shadow-rolled-back').textContent).toMatch(/^已回滚（服务端记录于 .+）$/);
  });

  it('ctx.receipt 为 null（审阅面板刷新在途 / 没有既有合入）→ 不渲染', () => {
    const { container } = render(<MergeShadowPanel ctx={ctx(null)} />);
    expect(container.innerHTML).toBe('');
  });
});

/* ───────────────────────── 入口可达判定 ───────────────────────── */

describe('入口可达判定（Codex L2 MAJOR-1）：只读预览返回前 / 失败不开放回滚', () => {
  it('只读预览返回前：只显示校验提示、不渲染回滚按钮；返回且无写入中断后才开放', async () => {
    const pending = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview.mockReturnValue(pending.promise);
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    expect(screen.getByTestId('merge-shadow-checking').textContent).toBe('正在校验是否存在写入中断的合入记录…');
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(fake.ipc.mergeRollback).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve(preview({ alreadyApplied: APPLIED }));
      await pending.promise;
    });
    expect((await readyRollbackButton()).disabled).toBe(false);
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();
  });

  it('只读预览失败：不开放回滚，显示紧凑错误与「重试校验」；重试期间回到校验中，成功后才出现回滚按钮', async () => {
    const retry = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview.mockRejectedValueOnce(failure('PROCESS_TIMEOUT', undefined, true)).mockReturnValueOnce(retry.promise);
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    expect((await screen.findByTestId('merge-shadow-check-failed')).textContent).toContain('校验通过前此处不提供回滚');
    expect(document.querySelector('[data-error-code="PROCESS_TIMEOUT"]')?.classList.contains('is-compact')).toBe(true);
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '重试校验' }));
    expect(screen.getByTestId('merge-shadow-checking')).toBeTruthy();
    expect(screen.queryByTestId('merge-shadow-check-failed')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(2));
    expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1 });

    await act(async () => {
      retry.resolve(preview());
      await retry.promise;
    });
    expect((await readyRollbackButton()).disabled).toBe(false);
    expect(document.querySelector('[data-error-code="PROCESS_TIMEOUT"]')).toBeNull();
    expect(fake.ipc.mergeRollback).not.toHaveBeenCalled();
  });

  it('重试校验发现写入中断 → 切为 interrupted：只引导桌面恢复，不渲染回滚入口', async () => {
    fake.ipc.sandboxMergePreview
      .mockRejectedValueOnce(failure('PROCESS_TIMEOUT', undefined, true))
      .mockResolvedValueOnce(preview({ alreadyApplied: APPLIED, interruptedMergeId: OTHER_ID }));
    render(<MergeShadowPanel ctx={ctx(APPLIED)} />);
    fireEvent.click(await screen.findByRole('button', { name: '重试校验' }));
    await screen.findByTestId('merge-shadow-interrupted');
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-check-failed')).toBeNull();
    expect(fake.ipc.mergeRollback).not.toHaveBeenCalled();
  });
});

/* ───────────────────────── 门控闭环与跨实例同步 ───────────────────────── */

describe('门控闭环：执行次数变化重新校验时已展开的确认流程立即收起（Codex L2 R2 MAJOR-1）', () => {
  const T2_TICKET = { reason: 'merge_rollback', digest: T2_DIGEST };

  /** 以 attempt = null 挂载并展开 T2 确认框（首段索取挑战已发出 1 次）；同时取出该确认框确认按钮的点击处理。 */
  async function openT2WithoutAttempt() {
    fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE).mockResolvedValueOnce(undefined);
    const view = render(<MergeShadowPanel ctx={ctx(RESULT, { attempt: null })} />);
    fireEvent.click(await readyRollbackButton());
    const dialog = await screen.findByRole('alertdialog', { name: /回滚本次合入/ });
    expect(rollbackCalls()).toHaveLength(1);
    return { view, stale: staleHandler(within(dialog).getByRole('button', { name: '确认回滚本次合入' })) };
  }

  /** 门控收起后再调用旧确认框的确认处理（旧闭包）：不提交。 */
  async function staleConfirmIgnored(stale: () => void): Promise<void> {
    await act(async () => {
      stale();
    });
    expect(rollbackCalls()).toHaveLength(1);
  }

  /** 校验重新通过后原确认流程恢复：同一幂等键 + 原样门票提交。 */
  async function confirmRestored(): Promise<void> {
    const dialog = await screen.findByRole('alertdialog', { name: /回滚本次合入/ });
    expect(within(dialog).getByTestId('confirm-gate-digest').title).toBe(T2_DIGEST);
    expect(rollbackButton().disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认回滚本次合入' }));
    await waitFor(() => expect(rollbackCalls()).toHaveLength(2));
    expect(rollbackCalls()[1]).toEqual({
      mergeId: MERGE_ID,
      expectedPostMergeState: POST,
      idempotencyKey: rollbackCalls()[0].idempotencyKey,
      confirm: T2_TICKET,
    });
    await waitFor(() => expect(rollbackButton().textContent).toBe('已回滚'));
  }

  it('新预览校验中（checking）→ 确认框立即收起、不发回滚（旧确认处理也不提交）；校验通过后原确认流程恢复', async () => {
    const { view, stale } = await openT2WithoutAttempt();
    const recheck = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview.mockReturnValueOnce(recheck.promise);
    view.rerender(<MergeShadowPanel ctx={ctx(RESULT, { attempt: 1 })} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('merge-shadow-checking')).toBeTruthy();
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1 });
    expect(rollbackCalls()).toHaveLength(1);
    await staleConfirmIgnored(stale);

    await act(async () => {
      recheck.resolve(preview({ alreadyApplied: APPLIED }));
      await recheck.promise;
    });
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();
    await confirmRestored();
  });

  it('新预览读取失败（error）→ 确认框立即收起、不发回滚（旧确认处理也不提交）；「重试校验」通过后原确认流程恢复', async () => {
    const { view, stale } = await openT2WithoutAttempt();
    fake.ipc.sandboxMergePreview.mockRejectedValueOnce(failure('PROCESS_TIMEOUT', undefined, true));
    view.rerender(<MergeShadowPanel ctx={ctx(RESULT, { attempt: 1 })} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await screen.findByTestId('merge-shadow-check-failed');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(rollbackCalls()).toHaveLength(1);
    await staleConfirmIgnored(stale);

    fireEvent.click(screen.getByRole('button', { name: '重试校验' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await confirmRestored();
  });

  it('新预览发现写入中断（interrupted）→ 确认框立即收起并永久锁定：执行次数再变化、校验再通过也不恢复，不发回滚', async () => {
    const { view, stale } = await openT2WithoutAttempt();
    fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview({ alreadyApplied: APPLIED, interruptedMergeId: OTHER_ID }));
    view.rerender(<MergeShadowPanel ctx={ctx(RESULT, { attempt: 1 })} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await screen.findByTestId('merge-shadow-interrupted');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await staleConfirmIgnored(stale);

    view.rerender(<MergeShadowPanel ctx={ctx(RESULT, { attempt: 2 })} />);
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 2 }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByTestId('merge-shadow-interrupted')).toBeTruthy();
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(rollbackCalls()).toHaveLength(1);
  });

  it('同一 mergeId 目标 A 已 ready 并展开确认框 → 切到目标 B（预览在途）→ B 返回前切回 A：立即回到校验中、确认框收起且旧确认处理不提交；新的 A 预览返回后原确认流程才恢复（Codex L2 R3 MAJOR-1）', async () => {
    fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE).mockResolvedValueOnce(undefined);
    const view = render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(await readyRollbackButton());
    const dialog = await screen.findByRole('alertdialog', { name: /回滚本次合入/ });
    expect(rollbackCalls()).toHaveLength(1);
    const stale = staleHandler(within(dialog).getByRole('button', { name: '确认回滚本次合入' }));

    const toB = deferred<SandboxMergePreviewRes>();
    const backToA = deferred<SandboxMergePreviewRes>();
    fake.ipc.sandboxMergePreview.mockReturnValueOnce(toB.promise).mockReturnValueOnce(backToA.promise);
    view.rerender(<MergeShadowPanel ctx={ctx(RESULT, { worktreeRef: 'wt-2' })} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('merge-shadow-checking')).toBeTruthy();
    await waitFor(() =>
      expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1, targetWorktreeId: 'wt-2' }),
    );

    // B 返回前切回 A：不复用 A 先前的 ready，立即回到校验中；确认框收起、无回滚按钮，旧确认处理也不提交
    view.rerender(<MergeShadowPanel ctx={ctx(RESULT)} />);
    expect(screen.getByTestId('merge-shadow-checking')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalledTimes(3));
    expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1 });
    await staleConfirmIgnored(stale);

    // B 的迟到结果不影响 A：仍在校验中
    await act(async () => {
      toB.resolve(preview({ alreadyApplied: APPLIED }));
      await toB.promise;
    });
    expect(screen.getByTestId('merge-shadow-checking')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    await staleConfirmIgnored(stale);

    // 新的 A 预览返回后才再次开放：原确认流程恢复（同键 + 原样门票）
    await act(async () => {
      backToA.resolve(preview({ alreadyApplied: APPLIED }));
      await backToA.promise;
    });
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();
    await confirmRestored();
  });

  it.each<[string, boolean]>([
    ['只读预览发现', false],
    ['回滚请求发现', true],
  ])(
    '同一 mergeId 目标 A 写入中断（%s）→ 切到目标 B（不同 worktreeRef）：B 预览通过后正常开放回滚、不被 A 误锁；切回 A 仍锁定（Codex L2 R3 MAJOR-1）',
    async (_label, viaRollback) => {
      const STALE = failure('SANDBOX_MERGE_STALE', { reason: 'interrupted_applying', interruptedMergeId: OTHER_ID });
      if (viaRollback) fake.ipc.mergeRollback.mockRejectedValueOnce(STALE);
      else fake.ipc.sandboxMergePreview.mockResolvedValueOnce(preview({ alreadyApplied: APPLIED, interruptedMergeId: OTHER_ID }));
      fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE);
      const view = render(<MergeShadowPanel ctx={ctx(RESULT)} />);
      if (viaRollback) fireEvent.click(await readyRollbackButton());
      await screen.findByTestId('merge-shadow-interrupted');
      expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
      expect(rollbackCalls()).toHaveLength(viaRollback ? 1 : 0);

      view.rerender(<MergeShadowPanel ctx={ctx(RESULT, { worktreeRef: 'wt-2' })} />);
      expect(screen.queryByTestId('merge-shadow-interrupted')).toBeNull();
      expect(screen.getByTestId('merge-shadow-checking')).toBeTruthy();
      const button = await readyRollbackButton();
      expect(button.disabled).toBe(false);
      expect(screen.queryByTestId('merge-shadow-interrupted')).toBeNull();
      expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1, targetWorktreeId: 'wt-2' });

      // B 正常发起回滚：首段索取挑战 → 确认框展开
      fireEvent.click(button);
      await screen.findByRole('alertdialog', { name: /回滚本次合入/ });
      expect(rollbackCalls()).toHaveLength(viaRollback ? 2 : 1);
      expect(rollbackCalls().at(-1)).toEqual({ mergeId: MERGE_ID, expectedPostMergeState: POST, idempotencyKey: expect.stringMatching(UUID_V7) });

      // 切回 A：A 的中断按目标保持，立即锁定，B 已展开的确认框随之收起
      view.rerender(<MergeShadowPanel ctx={ctx(RESULT)} />);
      expect(screen.getByTestId('merge-shadow-interrupted')).toBeTruthy();
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
      expect(rollbackCalls()).toHaveLength(viaRollback ? 2 : 1);
    },
  );
});

describe('跨实例中断同步：同 (runId, taskCardId, worktreeRef) 的面板实例共用中断判定（Codex L2 R2 MAJOR-1）', () => {
  const STALE = failure('SANDBOX_MERGE_STALE', { reason: 'interrupted_applying', interruptedMergeId: OTHER_ID });

  it('实例 B 已展开确认框，实例 A 回滚遇到 interrupted_applying → B 确认框立即收起并呈现中断提示；其它目标不受影响，同目标新挂载实例直接为中断', async () => {
    const pending = deferred<void>();
    fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE).mockReturnValueOnce(pending.promise);
    render(
      <>
        <div data-testid="entry-a">
          <MergeShadowPanel ctx={ctx(RESULT, { worktreeRef: 'wt-1' })} />
        </div>
        <div data-testid="entry-b">
          <MergeShadowPanel ctx={ctx(APPLIED, { worktreeRef: 'wt-1' })} />
        </div>
        <div data-testid="entry-other">
          <MergeShadowPanel ctx={ctx({ ...APPLIED, mergeId: OTHER_ID }, { worktreeRef: 'wt-2' })} />
        </div>
      </>,
    );
    const a = screen.getByTestId('entry-a');
    const b = screen.getByTestId('entry-b');
    const other = screen.getByTestId('entry-other');
    fireEvent.click(await readyRollbackButton(b));
    await within(b).findByRole('alertdialog', { name: /回滚本次合入/ });
    fireEvent.click(await readyRollbackButton(a));
    await waitFor(() => expect(rollbackCalls()).toHaveLength(2));
    expect(within(b).getByRole('alertdialog', { name: /回滚本次合入/ })).toBeTruthy();

    await act(async () => {
      pending.reject(STALE);
      await pending.promise.catch(() => undefined);
    });
    expect(within(b).queryByRole('alertdialog')).toBeNull();
    expect(within(b).getByTestId('merge-shadow-interrupted').getAttribute('role')).toBe('alert');
    expect(within(b).queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(within(a).getByTestId('merge-shadow-interrupted')).toBeTruthy();
    expect(within(a).queryByTestId('merge-shadow-rollback')).toBeNull();
    // 其它目标（wt-2）不受影响
    expect(within(other).queryByTestId('merge-shadow-interrupted')).toBeNull();
    expect(rollbackButton(other).disabled).toBe(false);

    // 同目标新挂载的实例：不等自身预览即为中断
    render(
      <div data-testid="entry-late">
        <MergeShadowPanel ctx={ctx(APPLIED, { worktreeRef: 'wt-1' })} />
      </div>,
    );
    const late = screen.getByTestId('entry-late');
    expect(within(late).getByTestId('merge-shadow-interrupted')).toBeTruthy();
    expect(within(late).queryByTestId('merge-shadow-checking')).toBeNull();
    expect(within(late).queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(rollbackCalls()).toHaveLength(2);
  });

  it('同目标另一条合入记录的实例发现中断 → B 确认框收起；同一时刻点击或此后调用 B 旧确认框的确认处理（旧闭包）都不提交', async () => {
    const pending = deferred<void>();
    fake.ipc.mergeRollback.mockImplementation((req: { mergeId: string }) =>
      req.mergeId === MERGE_ID ? Promise.reject(T2_CHALLENGE) : pending.promise,
    );
    render(
      <>
        <div data-testid="entry-a">
          <MergeShadowPanel ctx={ctx({ ...RESULT, mergeId: OTHER_ID, postMergeState: 'f'.repeat(64) })} />
        </div>
        <div data-testid="entry-b">
          <MergeShadowPanel ctx={ctx(APPLIED)} />
        </div>
      </>,
    );
    const a = screen.getByTestId('entry-a');
    const b = screen.getByTestId('entry-b');
    fireEvent.click(await readyRollbackButton(b));
    const dialog = await within(b).findByRole('alertdialog', { name: /回滚本次合入/ });
    const confirmButton = within(dialog).getByRole('button', { name: '确认回滚本次合入' });
    const staleConfirm = staleHandler(confirmButton);
    fireEvent.click(await readyRollbackButton(a));
    await waitFor(() => expect(rollbackCalls()).toHaveLength(2));

    await act(async () => {
      pending.reject(STALE);
      await pending.promise.catch(() => undefined);
      // A 的失败处理已记下中断：同一时刻点击 B 的旧确认按钮
      fireEvent.click(confirmButton);
    });
    expect(within(b).queryByRole('alertdialog')).toBeNull();
    expect(within(b).getByTestId('merge-shadow-interrupted')).toBeTruthy();
    expect(within(a).getByTestId('merge-shadow-interrupted')).toBeTruthy();
    // B 的确认框已收起后，旧确认处理（旧闭包）仍被调用：send 复核共享中断集合与最新门控，不提交
    await act(async () => {
      staleConfirm();
    });
    expect(rollbackCalls()).toHaveLength(2);
    expect(rollbackCalls().map((req) => req.mergeId)).toEqual([MERGE_ID, OTHER_ID]);
  });

  it('同目标另一实例的只读预览发现写入中断 → 已展开的确认框同步收起并呈现中断提示；旧的回滚入口处理（begin 旧闭包）也不发回滚', async () => {
    fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE);
    render(
      <>
        <div data-testid="entry-b">
          <MergeShadowPanel ctx={ctx(APPLIED)} />
        </div>
        <div data-testid="entry-c">
          <MergeShadowPanel ctx={ctx({ ...APPLIED, mergeId: OTHER_ID, postMergeState: 'f'.repeat(64) })} />
        </div>
      </>,
    );
    const b = screen.getByTestId('entry-b');
    const c = screen.getByTestId('entry-c');
    fireEvent.click(await readyRollbackButton(b));
    await within(b).findByRole('alertdialog', { name: /回滚本次合入/ });
    const staleBegin = staleHandler(await readyRollbackButton(c));

    fake.ipc.sandboxMergePreview.mockResolvedValue(preview({ alreadyApplied: APPLIED, interruptedMergeId: OTHER_ID }));
    render(
      <div data-testid="entry-a">
        <MergeShadowPanel ctx={ctx(RESULT)} />
      </div>,
    );
    await waitFor(() => expect(within(b).queryByRole('alertdialog')).toBeNull());
    expect(within(b).getByTestId('merge-shadow-interrupted')).toBeTruthy();
    expect(within(b).queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(within(c).getByTestId('merge-shadow-interrupted')).toBeTruthy();
    expect(within(c).queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(within(screen.getByTestId('entry-a')).getByTestId('merge-shadow-interrupted')).toBeTruthy();

    await act(async () => {
      staleBegin();
    });
    expect(within(c).queryByRole('alertdialog')).toBeNull();
    expect(rollbackCalls()).toHaveLength(1);
  });
});

/* ───────────────────────── T2 回滚 ───────────────────────── */

describe('回滚（桌面 T2）：服务端确认摘要、幂等键与重试', () => {
  it('首段索取挑战 → 确认框只展示服务端摘要 → 同键 + 原样门票重发；网络失败重试幂等键与门票不变；成功后按钮禁用', async () => {
    fake.ipc.mergeRollback
      .mockRejectedValueOnce(T2_CHALLENGE)
      .mockRejectedValueOnce(failure('PROCESS_TIMEOUT', undefined, true))
      .mockResolvedValueOnce(undefined);
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);

    fireEvent.click(await readyRollbackButton());
    const dialog = await screen.findByRole('alertdialog', { name: /回滚本次合入/ });
    expect(rollbackCalls()).toHaveLength(1);
    expect(rollbackCalls()[0]).toEqual({ mergeId: MERGE_ID, expectedPostMergeState: POST, idempotencyKey: expect.stringMatching(UUID_V7) });
    expect('confirm' in rollbackCalls()[0]).toBe(false);
    // 确认框：服务端原因（merge_rollback）、档位与摘要
    expect(within(dialog).getByTestId('confirm-gate-digest').textContent).toBe(digestPreview(T2_DIGEST));
    expect(within(dialog).getByTestId('confirm-gate-digest').title).toBe(T2_DIGEST);
    expect(within(dialog).getByTestId('confirm-gate-reason').textContent).toContain(CONFIRM_REASON_COPY.merge_rollback.title);
    expect(within(dialog).getByTestId('confirm-gate-tier').textContent).toBe('T2');

    fireEvent.click(within(dialog).getByRole('button', { name: '确认回滚本次合入' }));
    await waitFor(() => expect(rollbackCalls()).toHaveLength(2));
    const retry = await within(dialog).findByRole('button', { name: '重试回滚' });
    expect(document.querySelector('[data-error-code="PROCESS_TIMEOUT"]')).not.toBeNull();
    fireEvent.click(retry);
    await waitFor(() => expect(rollbackCalls()).toHaveLength(3));

    const key = rollbackCalls()[0].idempotencyKey;
    for (const req of rollbackCalls().slice(1)) {
      expect(req).toEqual({
        mergeId: MERGE_ID,
        expectedPostMergeState: POST,
        idempotencyKey: key,
        confirm: { reason: 'merge_rollback', digest: T2_DIGEST },
      });
    }
    await waitFor(() => expect(rollbackButton().disabled).toBe(true));
    expect(rollbackButton().textContent).toBe('已回滚');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('取消后重新发起 = 新的一次确认：换新幂等键', async () => {
    fake.ipc.mergeRollback.mockRejectedValue(T2_CHALLENGE);
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(await readyRollbackButton());
    const first = await screen.findByRole('alertdialog', { name: /回滚本次合入/ });
    fireEvent.click(within(first).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    fireEvent.click(rollbackButton());
    await screen.findByRole('alertdialog', { name: /回滚本次合入/ });
    expect(rollbackCalls()).toHaveLength(2);
    expect(rollbackCalls()[1].idempotencyKey).not.toBe(rollbackCalls()[0].idempotencyKey);
  });
});

/* ───────────────────────── 漂移 / 错误 ───────────────────────── */

describe('ROLLBACK_TARGET_DRIFTED / SHADOW_MISSING / interrupted_applying', () => {
  it('漂移：逐条列出路径；T3 强制回滚须勾选核对项，原样透传服务端门票、沿用同一幂等键', async () => {
    fake.ipc.mergeRollback
      .mockRejectedValueOnce(
        failure('ROLLBACK_TARGET_DRIFTED', {
          driftedPaths: ['docs/guide.md', 'docs/notes.md'],
          tier: 't3',
          confirm: { reason: 'merge_rollback', digest: T3_DIGEST },
        }),
      )
      .mockResolvedValueOnce(undefined);
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(await readyRollbackButton());
    const drift = await screen.findByTestId('merge-shadow-drift');
    expect(
      within(within(drift).getByRole('list', { name: '已漂移的路径' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['docs/guide.md', 'docs/notes.md']);

    fireEvent.click(within(drift).getByRole('button', { name: '强制回滚（T3）…' }));
    const dialog = await screen.findByRole('alertdialog', { name: /强制回滚/ });
    expect(within(dialog).getByTestId('confirm-gate-tier').textContent).toBe('T3');
    const confirm = within(dialog).getByRole('button', { name: '确认强制回滚' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox'));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() => expect(rollbackCalls()).toHaveLength(2));
    expect(rollbackCalls()[1]).toEqual({
      mergeId: MERGE_ID,
      expectedPostMergeState: POST,
      idempotencyKey: rollbackCalls()[0].idempotencyKey,
      confirm: { reason: 'merge_rollback', digest: T3_DIGEST },
    });
    await waitFor(() => expect(rollbackButton().disabled).toBe(true));
    expect(screen.queryByTestId('merge-shadow-drift')).toBeNull();
  });

  it('漂移但服务端未签发门票 → 只列路径，不提供强制回滚', async () => {
    fake.ipc.mergeRollback.mockRejectedValueOnce(failure('ROLLBACK_TARGET_DRIFTED', { driftedPaths: ['docs/guide.md'] }));
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(await readyRollbackButton());
    const drift = await screen.findByTestId('merge-shadow-drift');
    expect(within(drift).queryByRole('button', { name: /强制回滚/ })).toBeNull();
    expect(drift.textContent).toContain('服务端没有签发强制回滚凭据');
  });

  it('SHADOW_MISSING → 以 ErrorCard 呈现，回滚按钮撤下', async () => {
    fake.ipc.mergeRollback.mockRejectedValueOnce(failure('SHADOW_MISSING', { shadowRef: SHADOW_REF }));
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(await readyRollbackButton());
    await waitFor(() => expect(document.querySelector('[data-error-code="SHADOW_MISSING"]')).not.toBeNull());
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
  });

  it('interrupted_applying（回滚请求发现）→ 撤下回滚入口，只引导桌面恢复', async () => {
    fake.ipc.mergeRollback.mockRejectedValueOnce(
      failure('SANDBOX_MERGE_STALE', { reason: 'interrupted_applying', interruptedMergeId: OTHER_ID }),
    );
    render(<MergeShadowPanel ctx={ctx(RESULT)} />);
    fireEvent.click(await readyRollbackButton());
    const hint = await screen.findByTestId('merge-shadow-interrupted');
    expect(hint.getAttribute('role')).toBe('alert');
    expect(hint.textContent).toContain('确认恢复中断状态');
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
  });

  it('interrupted_applying（只读预览发现）→ 不渲染回滚入口，只引导桌面恢复；不发起回滚', async () => {
    fake.ipc.sandboxMergePreview.mockResolvedValue(preview({ alreadyApplied: APPLIED, interruptedMergeId: OTHER_ID }));
    render(<MergeShadowPanel ctx={ctx(APPLIED)} />);
    await screen.findByTestId('merge-shadow-interrupted');
    expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull();
    expect(screen.queryByTestId('merge-shadow-checking')).toBeNull();
    expect(fake.ipc.mergeRollback).not.toHaveBeenCalled();
  });
});

/* ───────────────────────── 归属锁定与刷新 ───────────────────────── */

describe('回滚归属锁定与只读刷新（RQ-7 = A+；Codex R2 #1）', () => {
  function twoEntries() {
    return render(
      <>
        <div data-testid="entry-receipt">
          <MergeShadowPanel ctx={ctx(RESULT)} />
        </div>
        <div data-testid="entry-review">
          <MergeShadowPanel ctx={ctx(APPLIED)} />
        </div>
      </>,
    );
  }

  it('成功响应一到原 mergeId 按钮即禁用（两入口共用、不等刷新、切换入口不恢复）；同 ID 且 rolledBackAt 非空才刷新并移除按钮', async () => {
    const refresh = deferred<SandboxMergePreviewRes>();
    let calls = 0;
    fake.ipc.sandboxMergePreview.mockImplementation(() => (++calls <= 2 ? Promise.resolve(preview({ alreadyApplied: APPLIED })) : refresh.promise));
    fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE).mockResolvedValueOnce(undefined);
    const view = twoEntries();
    await waitFor(() => expect(calls).toBe(2));

    await confirmRollback(screen.getByTestId('entry-receipt'));
    await waitFor(() => expect(calls).toBe(3));
    // 刷新仍在途：两入口的原按钮都已禁用，不能再发回滚
    for (const entry of ['entry-receipt', 'entry-review']) {
      const button = rollbackButton(screen.getByTestId(entry));
      expect(button.disabled).toBe(true);
      expect(button.textContent).toBe('已回滚');
      fireEvent.click(button);
    }
    expect(rollbackCalls()).toHaveLength(2);
    expect(fake.ipc.sandboxMergePreview).toHaveBeenLastCalledWith({ runId: RUN_ID, taskCardId: 'card-1', attempt: 1 });

    // 切换入口（卸载后重新挂载另一入口）：仍是已回滚、按钮禁用
    view.rerender(
      <div data-testid="entry-review">
        <MergeShadowPanel ctx={ctx({ ...APPLIED })} />
      </div>,
    );
    expect(rollbackButton(screen.getByTestId('entry-review')).disabled).toBe(true);
    expect(screen.getByTestId('merge-shadow-rolled-back').textContent).toContain('正在读取最新合入记录');

    // 同 ID、rolledBackAt 非空：刷新字段并移除按钮
    await act(async () => {
      refresh.resolve(preview({ alreadyApplied: { ...APPLIED, mergedFiles: ['docs/guide.md'], rolledBackAt: ROLLED_AT } }));
      await refresh.promise;
    });
    await waitFor(() => expect(screen.queryByTestId('merge-shadow-rollback')).toBeNull());
    expect(screen.getByTestId('merge-shadow-rolled-back').textContent).toMatch(/^已回滚（服务端记录于 .+）$/);
    expect(screen.getByTestId('merge-shadow-files').querySelector('summary')?.textContent).toBe('已合入 1 个文件');
    expect(rollbackCalls()).toHaveLength(2);
  });

  it('同一 mergeId 另一入口回滚成功 → 本入口已展开的确认框同步收起、按钮转为已回滚（Codex L2 MINOR-1）', async () => {
    fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE).mockRejectedValueOnce(T2_CHALLENGE).mockResolvedValueOnce(undefined);
    twoEntries();
    const receipt = screen.getByTestId('entry-receipt');
    const review = screen.getByTestId('entry-review');
    fireEvent.click(await readyRollbackButton(receipt));
    await within(receipt).findByRole('alertdialog', { name: /回滚本次合入/ });

    await confirmRollback(review);
    await waitFor(() => expect(rollbackCalls()).toHaveLength(3));
    await waitFor(() => expect(within(receipt).queryByRole('alertdialog')).toBeNull());
    expect(within(review).queryByRole('alertdialog')).toBeNull();
    for (const scope of [receipt, review]) {
      expect(rollbackButton(scope).disabled).toBe(true);
      expect(rollbackButton(scope).textContent).toBe('已回滚');
    }
    expect(rollbackCalls()).toHaveLength(3);
  });

  it.each<[string, () => Promise<SandboxMergePreviewRes>, boolean]>([
    ['预览失败', () => Promise.reject(failure('PROCESS_TIMEOUT', undefined, true)), false],
    ['无回执', () => Promise.resolve(preview({ alreadyApplied: null })), false],
    ['同 ID 旧状态（无 rolledBackAt）', () => Promise.resolve(preview({ alreadyApplied: { ...APPLIED, mergedFiles: ['stale.md'] } })), false],
    [
      '另一条较新的 applied 回执',
      () => Promise.resolve(preview({ alreadyApplied: { ...APPLIED, mergeId: OTHER_ID, mergedFiles: ['other.md'], postMergeState: 'f'.repeat(64) } })),
      true,
    ],
  ])('刷新%s → 不覆写原回执、不解禁、不误报未回滚；只可重试只读刷新', async (_label, result, other) => {
    let calls = 0;
    fake.ipc.sandboxMergePreview.mockImplementation(() => (++calls === 1 ? Promise.resolve(preview({ alreadyApplied: APPLIED })) : result()));
    fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE).mockResolvedValueOnce(undefined);
    render(<MergeShadowPanel ctx={ctx(APPLIED)} />);
    await waitFor(() => expect(calls).toBe(1));
    await confirmRollback();

    const status = await screen.findByText(/状态未刷新/);
    expect(status.getAttribute('data-testid')).toBe('merge-shadow-rolled-back');
    expect(status.textContent).toMatch(/^已回滚/);
    expect(rollbackButton().disabled).toBe(true);
    expect(rollbackButton().textContent).toBe('已回滚');
    // 原回执的文件列表不被覆写
    const summary = screen.getByTestId('merge-shadow-files').querySelector('summary')?.textContent;
    expect(summary).toBe('已合入 2 个文件');
    expect(screen.queryByText('stale.md')).toBeNull();
    expect(screen.queryByText('other.md')).toBeNull();
    if (other) {
      expect(screen.getByTestId('merge-shadow-other').textContent).toContain(digestPreview(OTHER_ID));
    } else {
      expect(screen.queryByTestId('merge-shadow-other')).toBeNull();
    }

    // 重试只读刷新：只再读一次预览，不再发回滚
    fireEvent.click(screen.getByRole('button', { name: '重新读取状态' }));
    await waitFor(() => expect(calls).toBe(3));
    expect(rollbackCalls()).toHaveLength(2);
    expect(rollbackButton().disabled).toBe(true);
  });
});

/* ───────────────────────── 宿主链回归 ───────────────────────── */

describe('宿主链回归：真实 TaskFlowCard / SandboxMergeReview 挂载本插槽', () => {
  const confirmMerge = (dialog: HTMLElement) =>
    within(dialog).getByRole('button', { name: /^(确认|重试)合入沙箱产出$/ }) as HTMLButtonElement;

  it('TaskFlowCard 走一次 onMerged → 审阅面板卸载后，回执处仍挂载合入影子面板并可回滚；重开面板（alreadyApplied）同一 mergeId 仍为已回滚', async () => {
    register();
    let current = preview();
    fake.ipc.sandboxMergePreview.mockImplementation(() => Promise.resolve(current));
    fake.ipc.sandboxMergeOutputs.mockResolvedValue(RESULT);
    fake.ipc.mergeRollback.mockRejectedValueOnce(T2_CHALLENGE).mockResolvedValueOnce(undefined);
    const target = run();
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);

    fireEvent.click(screen.getByRole('button', { name: '审阅并合入到项目…' }));
    const dialog = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ }, LAZY);
    // 审阅面板内尚无既有合入记录：本插槽不渲染
    expect(within(dialog).queryByTestId('merge-shadow')).toBeNull();
    await waitFor(() => expect(confirmMerge(dialog).disabled).toBe(false));
    fireEvent.click(confirmMerge(dialog));

    await screen.findByTestId('merge-receipt', {}, LAZY);
    expect(screen.queryByRole('alertdialog', { name: /合入沙箱产出/ })).toBeNull();
    const panel = await screen.findByTestId('merge-shadow', {}, LAZY);
    expect(panel.closest('.tf-merge')).not.toBeNull();
    expect(panel.closest('[data-slot="merge-review.panel"]')).not.toBeNull();
    expect(panel.dataset.mergeId).toBe(MERGE_ID);
    expect((await readyRollbackButton(panel)).disabled).toBe(false);

    current = preview({ alreadyApplied: APPLIED });
    await confirmRollback(panel);
    await waitFor(() => expect(rollbackButton(panel).disabled).toBe(true));
    expect(rollbackCalls()[1]).toMatchObject({ mergeId: MERGE_ID, expectedPostMergeState: POST, confirm: { reason: 'merge_rollback', digest: T2_DIGEST } });

    // 重开审阅面板：预览返回同一 mergeId 的旧回执，面板内的本插槽仍为已回滚（会话内共用）
    fireEvent.click(screen.getByRole('button', { name: '审阅并合入到项目…' }));
    const reopened = await screen.findByRole('alertdialog', { name: /合入沙箱产出/ }, LAZY);
    const inPanel = await within(reopened).findByTestId('merge-shadow', {}, LAZY);
    expect(rollbackButton(inPanel).disabled).toBe(true);
    expect(rollbackButton(inPanel).textContent).toBe('已回滚');
    expect(rollbackCalls()).toHaveLength(2);
  });

  it('SandboxMergeReview 重开面板，预览返回 alreadyApplied（含 postMergeState）→ 面板内渲染回滚按钮', async () => {
    register();
    fake.ipc.sandboxMergePreview.mockResolvedValue(preview({ alreadyApplied: APPLIED }));
    const target = run();
    render(
      <SandboxMergeReview run={target} card={target.taskCards[0]} outputs={OUTPUTS} onCancel={vi.fn()} onMerged={vi.fn()} />,
    );
    const dialog = screen.getByRole('alertdialog', { name: /合入沙箱产出/ });
    const panel = await within(dialog).findByTestId('merge-shadow', {}, LAZY);
    expect(panel.dataset.mergeId).toBe(MERGE_ID);
    expect((await readyRollbackButton(panel)).disabled).toBe(false);
    expect(within(panel).getByTestId('merge-shadow-snapshot')).toBeTruthy();
  });
});
