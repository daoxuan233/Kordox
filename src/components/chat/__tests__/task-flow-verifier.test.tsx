/**
 * M1-F04 R2 · M08（DEC-01）：运行态任务卡（TaskFlowCard）挂接验证要求入口。
 * - 卡片验证待处理（verifyState = 'pending'）时提供「调整验证」入口，展开后按需加载 VerifierSection（React.lazy，不进入口 chunk）；
 *   其余验证状态不显示入口。
 * - 集成闭环：真实 TaskFlowCard → VerifierSection → ipc.verifyProfileGet({ projectId, runId }) 只读预览；选择「跳过验证」
 *   冻结 { requestId, runId, taskCardId, rev, mode: 'skip' } 不附票首发 → CONFIRMATION_REQUIRED · accept_unverified →
 *   ConfirmGate 展示 → 「确认跳过验证」以同一冻结请求附票重发 → 跳过验证选中、确认区收起。
 * - R3 · M08：覆写成功后编排 store 中该卡的 verifyMode / rev 同步为本次生效值（服务端 card.rev + 1），收起后重开展示最新模式、
 *   再次覆写携带递增后的 rev；同一打开周期内连续覆写同样递增。分段选择的选中态样式随验证区自身的样式表加载。
 * - R4 · M08：覆写只递增 card.rev——迟到的更高 run.rev 快照中 card.rev 更旧的卡片保留本地已同步的 verifyMode / rev（其余字段
 *   取新快照），重开仍展示最新模式、再次覆写携带本地 rev；card.rev 不低于本地的新快照照常整卡采用。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrchestrationRunView, TaskCardView } from '../../../ipc/types';
import { resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { resetWorkspaceStore } from '../../../state/projects';
import { TaskFlowCard } from '../TaskFlowCard';

const fake = vi.hoisted(() => ({
  ipc: {
    verifyProfileGet: vi.fn(),
    cardVerifyOverride: vi.fn(),
    orchGet: vi.fn(),
    projectWorktreeList: vi.fn(),
    projectWriteLockStatus: vi.fn(),
    sandboxArtifactRead: vi.fn(),
    sandboxMergePreview: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../ipc/client')>()),
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.setConfig({ testTimeout: 15_000 });
const CHUNK_WAIT = { timeout: 5000 } as const;

const T0 = Date.UTC(2026, 11, 13, 2, 0, 0);
const RUN_ID = 'orch-verify';
const PROJECT_ID = 'p-verify';
const DIGEST_A = 'a'.repeat(64);

function card(overrides: Partial<TaskCardView> = {}): TaskCardView {
  return {
    id: 'card-verify',
    cardKey: 'TC-02',
    seq: 2,
    revision: 1,
    title: '补齐验证入口',
    goal: '运行中的任务卡可调整验证要求',
    writeScope: ['src/'],
    acceptance: ['验证要求可在卡片上调整'],
    dependsOn: [],
    effortHint: 'high',
    stage: 'dispatched',
    r2Result: 'passed',
    r2Note: null,
    verifyState: 'pending',
    verifyRound: 1,
    verifyMode: 'required',
    execState: 'passed',
    attempts: 1,
    r3Limit: 2,
    r3ExtraRounds: 0,
    outputs: [],
    updatedAt: T0,
    rev: 7,
    ...overrides,
  };
}

function run(cardOverrides: Partial<TaskCardView> = {}): OrchestrationRunView {
  return {
    id: RUN_ID,
    sessionId: 's-verify',
    turnId: 't-verify',
    projectId: PROJECT_ID,
    state: 'execution',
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
    taskCards: [card(cardOverrides)],
    reviews: [],
    decisions: [],
    summarySpanId: null,
    replanCount: 0,
    queuedDecisionCount: 0,
    createdAt: T0,
    updatedAt: T0,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 3,
  } as OrchestrationRunView;
}

/** 后端 approval/service.rs 的确认挑战（CONFIRMATION_REQUIRED · detail = { reason, digest, summary }）。 */
function confirmRequired(digest: string) {
  return {
    code: 'CONFIRMATION_REQUIRED',
    message: 'confirmation required',
    retryable: false,
    detail: { reason: 'accept_unverified', digest, summary: 'Accept unverified output' },
  };
}

function verifyToggle(): HTMLButtonElement {
  return screen.getByRole('button', { name: '调整验证' }) as HTMLButtonElement;
}

/** 与 OrchestrationTurn 一致：任务卡从编排 store 的运行快照渲染（store 更新即重新渲染）。 */
function LiveCard() {
  const current = useOrchestrationStore((state) => state.runs[RUN_ID]);
  return current ? <TaskFlowCard run={current} card={current.taskCards[0]} /> : null;
}

function storedCard(): TaskCardView {
  return useOrchestrationStore.getState().runs[RUN_ID].taskCards[0];
}

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** 与 custom-workflow-editor.test.tsx 相同：node 内置模块以非字面量说明符动态导入（tsconfig 不引入 @types/node）。 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

beforeEach(() => {
  for (const fn of Object.values(fake.ipc)) fn.mockReset();
  resetOrchestrationStore();
  resetWorkspaceStore();
  fake.ipc.verifyProfileGet.mockResolvedValue(null);
  fake.ipc.cardVerifyOverride.mockResolvedValue(undefined);
  fake.ipc.orchGet.mockRejectedValue({ code: 'NOT_FOUND', message: 'run not found', retryable: false });
});

afterEach(() => {
  cleanup();
  resetOrchestrationStore();
  resetWorkspaceStore();
});

describe('运行态任务卡 · 验证要求入口（M08 · DEC-01）', () => {
  it('完整闭环：调整验证 → 懒加载 VerifierSection → 跳过验证遇 accept_unverified → 确认后以同一冻结请求附票重发', async () => {
    fake.ipc.cardVerifyOverride.mockRejectedValueOnce(confirmRequired(DIGEST_A)).mockResolvedValueOnce(undefined);
    const target = run();
    const taskCard = target.taskCards[0];
    render(<TaskFlowCard run={target} card={taskCard} />);

    // 默认收起：不加载验证区，不发任何请求
    const toggle = verifyToggle();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('radio', { name: '跳过验证' })).toBeNull();
    expect(fake.ipc.verifyProfileGet).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(verifyToggle().getAttribute('aria-expanded')).toBe('true');
    const skip = await screen.findByRole('radio', { name: '跳过验证' }, CHUNK_WAIT);
    // 卡片当前验证要求作为初值；只读预览按本次运行读取
    expect(screen.getByRole('radio', { name: '必须通过' }).getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(fake.ipc.verifyProfileGet).toHaveBeenCalledWith({ projectId: PROJECT_ID, runId: RUN_ID }));

    fireEvent.click(skip);
    await waitFor(() => expect(fake.ipc.cardVerifyOverride).toHaveBeenCalledTimes(1));
    const first = fake.ipc.cardVerifyOverride.mock.calls[0][0];
    expect(first).toEqual({ requestId: expect.any(String), runId: RUN_ID, taskCardId: taskCard.id, rev: taskCard.rev, mode: 'skip' });
    expect(first).not.toHaveProperty('confirm');

    // 服务端挑战经 ConfirmGate 展示，确认前不重发
    expect(await screen.findByTestId('verify-summary')).toBeTruthy();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(fake.ipc.cardVerifyOverride).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '确认跳过验证' }));
    await waitFor(() => expect(fake.ipc.cardVerifyOverride).toHaveBeenCalledTimes(2));
    expect(fake.ipc.cardVerifyOverride.mock.calls[1][0]).toEqual({
      ...first,
      confirm: { reason: 'accept_unverified', digest: DIGEST_A },
    });
    await waitFor(() => expect(screen.getByRole('radio', { name: '跳过验证' }).getAttribute('aria-checked')).toBe('true'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(fake.ipc.cardVerifyOverride).toHaveBeenCalledTimes(2);

    // 再次点击收起
    fireEvent.click(verifyToggle());
    expect(verifyToggle().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('radio', { name: '跳过验证' })).toBeNull();
  });

  it('卡片验证要求为「仅提示」：展开后以卡片当前值为初值', async () => {
    const target = run({ verifyMode: 'advisory' });
    render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
    fireEvent.click(verifyToggle());
    const advisory = await screen.findByRole('radio', { name: '仅提示' }, CHUNK_WAIT);
    expect(advisory.getAttribute('aria-checked')).toBe('true');
    expect(fake.ipc.cardVerifyOverride).not.toHaveBeenCalled();
  });

  it('R3 · M08：覆写成功后同步卡片 verifyMode / rev——跳过(rev=7) → 收起 → 重开显示已跳过 → 切回必须通过携带 rev=8；同一打开周期内连续覆写继续递增', async () => {
    fake.ipc.cardVerifyOverride.mockRejectedValueOnce(confirmRequired(DIGEST_A));
    useOrchestrationStore.setState({ runs: { [RUN_ID]: run() } });
    render(<LiveCard />);

    // 跳过验证（rev = 7）：服务端挑战 → 确认后以同一冻结请求附票重发 → 成功
    fireEvent.click(verifyToggle());
    fireEvent.click(await screen.findByRole('radio', { name: '跳过验证' }, CHUNK_WAIT));
    await screen.findByTestId('verify-summary');
    fireEvent.click(screen.getByRole('button', { name: '确认跳过验证' }));
    await waitFor(() => expect(fake.ipc.cardVerifyOverride).toHaveBeenCalledTimes(2));
    expect(fake.ipc.cardVerifyOverride.mock.calls.map(([req]) => req.rev)).toEqual([7, 7]);
    await waitFor(() => expect(screen.getByRole('radio', { name: '跳过验证' }).getAttribute('aria-checked')).toBe('true'));
    // 服务端成功即令该卡 rev + 1：编排 store 中的任务卡同步为本次生效的模式与修订号（运行快照 rev 不变）
    expect(storedCard()).toMatchObject({ verifyMode: 'skip', rev: 8 });
    expect(useOrchestrationStore.getState().runs[RUN_ID].rev).toBe(3);

    // 收起（卸载验证区）→ 重开：展示已跳过
    fireEvent.click(verifyToggle());
    expect(screen.queryByRole('radio', { name: '跳过验证' })).toBeNull();
    fireEvent.click(verifyToggle());
    const skip = await screen.findByRole('radio', { name: '跳过验证' }, CHUNK_WAIT);
    expect(skip.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: '必须通过' }).getAttribute('aria-checked')).toBe('false');

    // 切回必须通过：携带递增后的 rev = 8（非跳过模式不附票）并成功
    fireEvent.click(screen.getByRole('radio', { name: '必须通过' }));
    await waitFor(() => expect(fake.ipc.cardVerifyOverride).toHaveBeenCalledTimes(3));
    expect(fake.ipc.cardVerifyOverride.mock.calls[2][0]).toEqual({
      requestId: expect.any(String),
      runId: RUN_ID,
      taskCardId: 'card-verify',
      rev: 8,
      mode: 'required',
    });
    await waitFor(() => expect(screen.getByRole('radio', { name: '必须通过' }).getAttribute('aria-checked')).toBe('true'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(storedCard()).toMatchObject({ verifyMode: 'required', rev: 9 });

    // 同一打开周期内连续覆写：再切到仅提示，携带 rev = 9
    fireEvent.click(screen.getByRole('radio', { name: '仅提示' }));
    await waitFor(() => expect(fake.ipc.cardVerifyOverride).toHaveBeenCalledTimes(4));
    expect(fake.ipc.cardVerifyOverride.mock.calls[3][0]).toMatchObject({ rev: 9, mode: 'advisory' });
    await waitFor(() => expect(storedCard()).toMatchObject({ verifyMode: 'advisory', rev: 10 }));
    expect(screen.getByRole('radio', { name: '仅提示' }).getAttribute('aria-checked')).toBe('true');
  });

  it('R4 · M08：迟到的更高 run.rev 快照（该卡 card.rev 更旧）不回滚已本地同步的 skip / rev=8——重开仍显示已跳过，切回必须通过携带 rev=8', async () => {
    fake.ipc.cardVerifyOverride.mockRejectedValueOnce(confirmRequired(DIGEST_A));
    useOrchestrationStore.setState({ runs: { [RUN_ID]: run() } });
    render(<LiveCard />);

    // run.rev = 3、card.rev = 7（必须通过）→ 跳过验证经确认后成功：本地同步为 skip / rev = 8（run.rev 不变）
    fireEvent.click(verifyToggle());
    fireEvent.click(await screen.findByRole('radio', { name: '跳过验证' }, CHUNK_WAIT));
    await screen.findByTestId('verify-summary');
    fireEvent.click(screen.getByRole('button', { name: '确认跳过验证' }));
    await waitFor(() => expect(storedCard()).toMatchObject({ verifyMode: 'skip', rev: 8 }));
    expect(useOrchestrationStore.getState().runs[RUN_ID].rev).toBe(3);

    // 覆写前发出的 orchGet 迟到返回：run.rev = 4（更高），但该卡仍是覆写前的 required / rev = 7；卡片其余字段已更新
    const late = run({ verifyMode: 'required', rev: 7, r2Note: '迟到快照的审查备注' });
    act(() => {
      expect(useOrchestrationStore.getState().applyRunEvent({ ...late, rev: 4, updatedAt: T0 + 1000 })).toBe(true);
    });
    expect(useOrchestrationStore.getState().runs[RUN_ID]).toMatchObject({ rev: 4, updatedAt: T0 + 1000 });
    // 该卡保留本地已同步的 verifyMode / rev，其余字段取新快照
    expect(storedCard()).toMatchObject({ verifyMode: 'skip', rev: 8, r2Note: '迟到快照的审查备注' });
    expect(screen.getByRole('radio', { name: '跳过验证' }).getAttribute('aria-checked')).toBe('true');

    // 收起 → 重开：仍显示已跳过
    fireEvent.click(verifyToggle());
    expect(screen.queryByRole('radio', { name: '跳过验证' })).toBeNull();
    fireEvent.click(verifyToggle());
    const skip = await screen.findByRole('radio', { name: '跳过验证' }, CHUNK_WAIT);
    expect(skip.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radio', { name: '必须通过' }).getAttribute('aria-checked')).toBe('false');

    // 切回必须通过：携带 rev = 8（而不是被迟到快照回滚后的 7）
    fireEvent.click(screen.getByRole('radio', { name: '必须通过' }));
    await waitFor(() => expect(fake.ipc.cardVerifyOverride).toHaveBeenCalledTimes(3));
    expect(fake.ipc.cardVerifyOverride.mock.calls[2][0]).toEqual({
      requestId: expect.any(String),
      runId: RUN_ID,
      taskCardId: 'card-verify',
      rev: 8,
      mode: 'required',
    });
    await waitFor(() => expect(storedCard()).toMatchObject({ verifyMode: 'required', rev: 9 }));

    // 对照：服务端更新的快照（card.rev 不低于本地）照常整卡采用
    act(() => {
      expect(useOrchestrationStore.getState().applyRunEvent({ ...run({ verifyMode: 'advisory', rev: 10 }), rev: 5 })).toBe(true);
    });
    expect(storedCard()).toMatchObject({ verifyMode: 'advisory', rev: 10, r2Note: null });
    await waitFor(() => expect(screen.getByRole('radio', { name: '仅提示' }).getAttribute('aria-checked')).toBe('true'));
  });

  it('R3 · M08：分段选择及其选中态样式随验证区自身的样式表加载（不依赖编辑器样式），颜色只引用 tokens 变量', async () => {
    const css = await readSource('../../drawer-sections/drawerSections.css');
    const rule = (selector: string): string =>
      new RegExp(`${selector.replaceAll('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
    expect(rule('.wfe-seg')).toContain('display: flex');
    expect(rule('.wfe-seg-opt')).toContain('border: 1px solid var(--border-default)');
    const selected = rule('.wfe-seg-opt.is-on');
    expect(selected).toContain('background: var(--solid-bg)');
    expect(selected).toContain('color: var(--solid-ink)');
    expect(selected).toContain('font-weight: 600');
  });

  it('验证不在待处理状态（已通过 / 未上报）：不显示「调整验证」入口', () => {
    for (const verifyState of ['passed', undefined] as const) {
      const target = run({ verifyState });
      const view = render(<TaskFlowCard run={target} card={target.taskCards[0]} />);
      expect(screen.queryByRole('button', { name: '调整验证' })).toBeNull();
      view.unmount();
    }
    expect(fake.ipc.verifyProfileGet).not.toHaveBeenCalled();
  });
});
