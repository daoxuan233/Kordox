/**
 * M2-FE-03 Composer 组件测试（m2-plan §3.3 · §5.4 M2-FE-03 DoD）：
 * - D4 弹层：总闸关闭时 R1/R2/R3 置灰且保留各自取值、按钮「审查已关（留独立方案）」、铁律说明；Esc 关闭并归还焦点；
 * - 单一数据源：useReviewStore 外部变更（模拟画布门禁）与 Composer 弹层在同一次 act() 内双向同步（0 延迟）；
 * - 中控实时评估：300 ms 防抖调用 orch_triage_preview（只发最后一次草稿）、渲染分级 / 档位 / ⚠ 回落提示、
 *   最新请求序列保护（迟到的旧响应不回写）、空草稿重置；
 * - 执行方式：sandbox-write 未达 live 时「沙箱试跑」置灰，编排发送 execution = plan_only；
 * - 发送方式：默认「编排」走 orch_start（review / mode / pins / execution 快照），切到「中控直答」走 run_start；
 *   debugDirectTarget = true 时「中控直答」保留 M1 调试直连；M1 形状设置回落中控直答；
 * - 路由模式「手动」：pin 摘要芯片 + 画布配置提示 + 一键跳到编排画布，切换写入 settings_update{ routeMode }。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LIMITS,
  defaultReviewConfig,
  type AliasSnapshot,
  type CliStatus,
  type ExecutableView,
  type NodeStatus,
  type Project,
  type SessionSummary,
  type Settings,
  type TriagePreview,
  type VerifiedLevel,
} from '../../../ipc/types';
import { resetAliasesStore, useAliasesStore } from '../../../state/aliases';
import { bootOnce, resetBoot } from '../../../state/boot';
import { resetChatStore, useChatStore } from '../../../state/chat';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { REMOTE_CLAUDE_TARGET_ID, resetComposerStore } from '../../../state/composer';
import { resetOrchestrationStore } from '../../../state/orchestration';
import { useProjectWriteLockStore } from '../../../state/projectWriteLock';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { resetReviewStore, useReviewStore } from '../../../state/review';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { resetWriteIsolationStore, useWriteIsolationStore, WRITE_ISOLATION_SYNC_DELAY_MS } from '../../../state/writeIsolation';
import { Composer } from '../Composer';
import { resetOrchComposerStore } from '../orchComposerStore';
import { D4_IRON_RULE, REVIEW_OFF_LABEL, SANDBOX_BLOCK_REASON } from '../orchestrationModel';

const fake = vi.hoisted(() => ({
  ipc: {
    appInfo: vi.fn(),
    settingsGet: vi.fn(),
    runStart: vi.fn(),
    runCancel: vi.fn(),
    projectFiles: vi.fn(),
    projectUpdate: vi.fn(),
    aliasesSnapshot: vi.fn(),
    sessionDetail: vi.fn(),
    sessionCreate: vi.fn(),
    settingsUpdate: vi.fn(),
    orchTriagePreview: vi.fn(),
    orchStart: vi.fn(),
    orchGet: vi.fn(),
    orchCancel: vi.fn(),
    projectWriteLockStatus: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

const PROJECT: Project = {
  id: 'p-1',
  name: 'arrangement-studio',
  rootPath: 'D:\\work\\arrangement-studio',
  uiCollapsed: false,
  sortOrder: 0,
  createdAt: 0,
  remoteProjectId: 'arr-m1',
};

const SESSION: SessionSummary = {
  id: 's-1',
  projectId: 'p-1',
  title: '梳理 M2 编排契约',
  status: 'done',
  updatedAt: 0,
  lastReplyPreview: null,
  activeSpanCount: 0,
  lastErrorCode: null,
};

function cliEntry(executable: string): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: null,
    programKind: 'exe',
    version: null,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    localEnabled: true,
    disabledReason: null,
  };
}

/** 中立的远端节点样本（经缺省远端传输 ssh 接入，承载 claude）。 */
function nodeStatus(overrides: Partial<NodeStatus> = {}): NodeStatus {
  return {
    id: 'remote-mac-a',
    display: 'remote-mac-a',
    runner: 'ssh',
    enabled: true,
    online: true,
    agents: ['claude'],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    ...overrides,
  };
}

const LOCAL_NODE = nodeStatus({ id: 'local', display: 'Local', runner: 'local', agents: ['agy', 'codex'] });

/** M2 后端的设置（恒带 review / routeMode / routePins）。 */
function m2Settings(debugDirectTarget: boolean, overrides: Partial<Settings> = {}): Settings {
  return {
    theme: 'dark',
    sidebarCollapsed: false,
    drawerWidth: 396,
    debugDirectTarget,
    review: defaultReviewConfig(),
    routeMode: 'auto',
    routePins: {},
    ...overrides,
  };
}

/** M1 形状的设置（没有任何 M2 字段）。 */
function m1Settings(debugDirectTarget: boolean): Settings {
  return { theme: 'dark', sidebarCollapsed: false, drawerWidth: 396, debugDirectTarget };
}

function shell(settings: Settings): ShellContextValue {
  return {
    boot: {
      phase: 'ready',
      info: {
        version: '1.0.0-m2+test',
        ipcVersion: 1,
        dataDir: '',
        dbPath: '',
        aliasesPath: '',
        platform: 'windows-x86_64 (test)',
      },
      hints: null,
      settings,
      settingsError: null,
    },
    mode: 'mock',
    firstPaint: null,
    readyError: null,
    fonts: 'loaded',
    retryBoot: () => undefined,
  };
}

const CODEX_EXECUTABLE: ExecutableView = {
  id: 'codex',
  display: 'Codex CLI',
  enabled: true,
  localEnabled: true,
  localDisabledReason: null,
  supportsProviders: ['openai'],
};

/** 别名快照：executables.codex.profiles['sandbox-write'].verified（null = 快照未暴露该字段）。 */
function aliasSnapshot(sandboxWrite: VerifiedLevel | null): AliasSnapshot {
  const codex: ExecutableView =
    sandboxWrite === null
      ? CODEX_EXECUTABLE
      : Object.assign({ profiles: { 'sandbox-write': { verified: sandboxWrite, extraArgs: [] } } }, CODEX_EXECUTABLE);
  return {
    schemaVersion: '2.0',
    revision: 'rev-m2-test',
    sourcePath: 'config/model-aliases.json',
    sourceSha256: 'a'.repeat(64),
    loadedAt: 0,
    issues: [],
    policies: { envStripPatterns: [], envStripNames: [] },
    limits: {
      maxPromptBytes: LIMITS.maxPromptBytes,
      defaultTimeoutSec: 1920,
      historyMaxTurns: LIMITS.historyMaxTurns,
      historyMaxBytes: LIMITS.historyMaxBytes,
    },
    roles: [
      {
        id: 'codex',
        display: 'Codex',
        providers: ['openai'],
        aliases: ['sol'],
        efforts: ['high'],
        nodes: ['local'],
        default: { alias: 'sol', effort: 'high', node: 'local' },
        available: true,
        unavailableReason: null,
      },
    ],
    aliases: [
      {
        id: 'sol',
        display: 'Sol',
        provider: 'openai',
        executable: 'codex',
        enabled: true,
        cliModel: 'gpt-codex',
        efforts: [{ effort: 'high', cliModel: null, verified: 'live', verifiedAt: null, verifiedVia: 'local' }],
        notes: null,
      },
    ],
    executables: [codex],
    runners: [],
    nodes: [],
  };
}

const ADJUSTMENT = 'opus·xhigh 未实测（MODEL_UNVERIFIED），已回落角色默认 opus·high';

function preview(level: 'L1' | 'L2' | 'L3', scoreX10: number, claudeAdjustment: string | null = null): TriagePreview {
  return {
    triage: { level, scoreX10, reasons: ['命中 架构 +2.1'], band: 'clear', llmReviewed: false, llmSpanId: null },
    route: [
      { slot: null, seat: null, adjustments: [], role: 'controller', alias: 'hydrogen', effort: 'low', node: 'local', runner: 'local', source: 'default', adjustment: null },
      { slot: null, seat: null, adjustments: [], role: 'claude', alias: 'opus', effort: 'high', node: 'remote-mac-a', runner: 'ssh', source: 'tier', adjustment: claudeAdjustment },
      { slot: null, seat: null, adjustments: [], role: 'gemini', alias: 'carbon', effort: 'high', node: 'local', runner: 'local', source: 'tier', adjustment: null },
      { slot: null, seat: null, adjustments: [], role: 'codex', alias: 'sol', effort: 'high', node: 'local', runner: 'local', source: 'tier', adjustment: null },
    ],
    issues: [],
  };
}

interface RenderOptions {
  settings?: Settings;
  extra?: ReactNode;
}

function renderComposer({ settings = m2Settings(false), extra = null }: RenderOptions = {}) {
  useWorkspaceStore.setState({
    status: 'ready',
    sessionsStatus: 'ready',
    projects: [PROJECT],
    sessions: [SESSION],
    activeSessionId: SESSION.id,
    activeProjectId: PROJECT.id,
  });
  useChatStore.setState({ sessionId: SESSION.id, status: 'ready', turns: [], latestSpans: {} });
  useCliStatusStore.setState({
    status: 'ready',
    cli: [cliEntry('agy'), cliEntry('codex'), cliEntry('ssh')],
    nodes: [LOCAL_NODE, nodeStatus()],
    cliError: null,
    nodesError: null,
  });
  return render(
    <ShellContext.Provider value={shell(settings)}>
      <Composer />
      {extra}
    </ShellContext.Provider>,
  );
}

function textbox(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
}

function type(value: string): HTMLTextAreaElement {
  const box = textbox();
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value } });
  box.setSelectionRange(value.length, value.length);
  fireEvent.select(box);
  return box;
}

/** V1.1 M0：写隔离 / 路由 / 审查开关收纳在齿轮触发的「高级参数」弹出层里（已打开则直接返回）。 */
function openAdvanced(): HTMLElement {
  const existing = screen.queryByTestId('composer-advanced-pop');
  if (existing) return existing;
  fireEvent.click(screen.getByTestId('composer-advanced-trigger'));
  return screen.getByRole('dialog', { name: '高级参数' });
}

function reviewTrigger(): HTMLButtonElement {
  openAdvanced();
  return screen.getByTestId('composer-review-trigger') as HTMLButtonElement;
}

function openReview(): HTMLElement {
  fireEvent.click(reviewTrigger());
  return screen.getByRole('dialog', { name: '对抗审查' });
}

function gate(dialog: HTMLElement, name: string): HTMLButtonElement {
  return within(dialog).getByRole('switch', { name }) as HTMLButtonElement;
}

function radio(name: string): HTMLButtonElement {
  return screen.getByRole('radio', { name }) as HTMLButtonElement;
}

/** 推进假定时器并冲刷微任务（Promise 回调在同一个 act 内落定）。 */
async function flush(ms = 0): Promise<void> {
  await act(async () => {
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

/** 模拟编排画布的原地门禁：与 Composer 读写同一个 useReviewStore。 */
function CanvasGateProbe() {
  const review = useReviewStore((state) => state.review);
  const setReview = useReviewStore((state) => state.setReview);
  return (
    <div data-testid="canvas-probe">
      <button
        type="button"
        role="switch"
        aria-checked={review.r2}
        aria-label="画布 R2 门禁"
        onClick={() => setReview(review.master ? { r2: !review.r2 } : { master: true, r2: !review.r2 })}
      />
      <span data-testid="canvas-master">{review.master ? 'on' : 'off'}</span>
    </div>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetComposerStore();
  resetChatStore();
  resetWorkspaceStore();
  resetUiStore();
  resetCliStatusStore();
  resetReviewStore();
  resetBoot();
  resetWriteIsolationStore();
  useProjectWriteLockStore.setState({ owners: {} });
  resetOrchestrationStore();
  resetAliasesStore();
  resetOrchComposerStore();
  useToastStore.getState().clear();
  fake.ipc.runStart.mockImplementation(async () => ({ turnId: 't-new', spanId: 'sp-new' }));
  fake.ipc.runCancel.mockImplementation(async () => undefined);
  fake.ipc.sessionDetail.mockImplementation(async () => ({ session: SESSION, turns: [] }));
  fake.ipc.projectFiles.mockImplementation(async () => ({ items: [], nextCursor: null, truncated: false }));
  fake.ipc.aliasesSnapshot.mockImplementation(async () => aliasSnapshot('pending'));
  fake.ipc.settingsUpdate.mockImplementation(async (patch: Partial<Settings>) => ({ ...m2Settings(false), ...patch }));
  fake.ipc.orchTriagePreview.mockImplementation(async () => preview('L2', 68, ADJUSTMENT));
  fake.ipc.orchStart.mockImplementation(async () => ({ runId: 'run-1', turnId: 't-orch' }));
  fake.ipc.orchGet.mockImplementation(async () => {
    throw { code: 'NOT_FOUND', message: 'run 尚未落库（测试）', retryable: false };
  });
  fake.ipc.orchCancel.mockImplementation(async () => undefined);
  fake.ipc.projectWriteLockStatus.mockResolvedValue({ projectId: PROJECT.id, activeRunId: null });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetReviewStore();
  resetWriteIsolationStore();
  resetOrchestrationStore();
  resetOrchComposerStore();
  resetComposerStore();
  resetChatStore();
  resetWorkspaceStore();
});

describe('M2 Composer · D4 对抗审查弹层（共享 useReviewStore）', () => {
  it('默认全开：按钮为「对抗审查 3/3」，弹层含总闸 / R1 / R2 / R3 / R3 上限与铁律说明', () => {
    renderComposer();
    expect(reviewTrigger().textContent).toBe('对抗审查 3/3');
    expect(reviewTrigger().getAttribute('aria-haspopup')).toBe('dialog');
    const dialog = openReview();
    expect(reviewTrigger().getAttribute('aria-expanded')).toBe('true');
    expect(gate(dialog, '总闸').getAttribute('aria-checked')).toBe('true');
    for (const name of ['R1 方案互审', 'R2 任务卡审阅', 'R3 交付审查']) {
      expect(gate(dialog, name).disabled).toBe(false);
      expect(gate(dialog, name).getAttribute('aria-checked')).toBe('true');
    }
    expect(within(dialog).getByRole('radio', { name: '2 轮' }).getAttribute('aria-checked')).toBe('true');
    expect(within(dialog).getByText(D4_IRON_RULE)).toBeTruthy();
  });

  it('总闸关闭：R1/R2/R3 置灰但保留各自取值，按钮「审查已关（留独立方案）」；重开总闸原样恢复；Esc 关闭并归还焦点', () => {
    useReviewStore.setState({ review: { master: false, r1: true, r2: false, r3: true, r3Limit: 1 } });
    renderComposer();
    expect(reviewTrigger().textContent).toBe(REVIEW_OFF_LABEL);
    expect(screen.getByRole('button', { name: '审查已关（留独立方案）' })).toBe(reviewTrigger());

    const dialog = openReview();
    const master = gate(dialog, '总闸');
    expect(document.activeElement).toBe(master); // FA-15：打开后焦点进入弹层
    expect(master.getAttribute('aria-checked')).toBe('false');
    const r1 = gate(dialog, 'R1 方案互审');
    const r2 = gate(dialog, 'R2 任务卡审阅');
    const r3 = gate(dialog, 'R3 交付审查');
    expect([r1.disabled, r2.disabled, r3.disabled]).toEqual([true, true, true]);
    expect([r1, r2, r3].map((el) => el.getAttribute('aria-checked'))).toEqual(['true', 'false', 'true']);
    const oneRound = within(dialog).getByRole('radio', { name: '1 轮' }) as HTMLButtonElement;
    expect(oneRound.disabled).toBe(true);
    expect(oneRound.getAttribute('aria-checked')).toBe('true');
    expect(within(dialog).getByText(D4_IRON_RULE)).toBeTruthy();
    expect(within(dialog).getByTestId('review-iron-rule').textContent).toContain('铁律');

    // 置灰的分项点了也不改值
    fireEvent.click(r1);
    expect(useReviewStore.getState().review).toMatchObject({ master: false, r1: true, r2: false, r3: true, r3Limit: 1 });

    // 重开总闸：分项原样恢复且可操作
    fireEvent.click(master);
    expect(useReviewStore.getState().review).toMatchObject({ master: true, r1: true, r2: false, r3: true, r3Limit: 1 });
    expect(gate(dialog, 'R1 方案互审').disabled).toBe(false);
    expect(gate(dialog, 'R2 任务卡审阅').getAttribute('aria-checked')).toBe('false');
    expect(reviewTrigger().textContent).toBe('对抗审查 2/3');

    // 再关：取值仍不清零
    fireEvent.click(gate(dialog, '总闸'));
    expect(useReviewStore.getState().review).toMatchObject({ master: false, r1: true, r2: false, r3: true });
    expect(reviewTrigger().textContent).toBe(REVIEW_OFF_LABEL);

    // Esc：关闭（preventDefault，不连带关闭抽屉），焦点交还触发按钮
    expect(fireEvent.keyDown(gate(dialog, '总闸'), { key: 'Escape' })).toBe(false);
    expect(screen.queryByRole('dialog', { name: '对抗审查' })).toBeNull();
    // 审查弹层自行消费 Esc（stopPropagation），外层「高级参数」弹出层保持打开
    expect(screen.getByTestId('composer-advanced-pop')).toBeTruthy();
    expect(document.activeElement).toBe(reviewTrigger());
    expect(reviewTrigger().getAttribute('aria-expanded')).toBe('false');
  });

  it('与（模拟的）画布门禁同源：外部变更与 Composer 弹层在同一次 act() 内双向同步（0 延迟）', () => {
    renderComposer({ extra: <CanvasGateProbe /> });
    const dialog = openReview();
    const canvasR2 = screen.getByRole('switch', { name: '画布 R2 门禁' });

    // 外部（画布 / store）→ Composer：同一次 act 提交后立即可见，无需等待
    act(() => {
      useReviewStore.getState().setReview({ r1: false, r3Limit: 1 });
    });
    expect(gate(dialog, 'R1 方案互审').getAttribute('aria-checked')).toBe('false');
    expect(within(dialog).getByRole('radio', { name: '1 轮' }).getAttribute('aria-checked')).toBe('true');
    expect(reviewTrigger().textContent).toBe('对抗审查 2/3');

    // Composer → 画布：点击弹层中的 R2，同一次提交内画布门禁已更新
    fireEvent.click(gate(dialog, 'R2 任务卡审阅'));
    expect(useReviewStore.getState().review.r2).toBe(false);
    expect(canvasR2.getAttribute('aria-checked')).toBe('false');
    expect(reviewTrigger().textContent).toBe('对抗审查 1/3');

    // 画布 → Composer
    fireEvent.click(canvasR2);
    expect(gate(dialog, 'R2 任务卡审阅').getAttribute('aria-checked')).toBe('true');

    // 外部关闭总闸：Composer 分项立刻置灰（保留取值），按钮文案同步切换
    act(() => {
      useReviewStore.getState().setReview({ master: false });
    });
    expect(screen.getByTestId('canvas-master').textContent).toBe('off');
    expect(gate(dialog, '总闸').getAttribute('aria-checked')).toBe('false');
    expect(gate(dialog, 'R2 任务卡审阅').disabled).toBe(true);
    expect(gate(dialog, 'R2 任务卡审阅').getAttribute('aria-checked')).toBe('true');
    expect(gate(dialog, 'R1 方案互审').getAttribute('aria-checked')).toBe('false');
    expect(reviewTrigger().textContent).toBe(REVIEW_OFF_LABEL);
  });
});

describe('M2 Composer · 中控实时评估条（orch_triage_preview）', () => {
  it('300 ms 防抖：只为最后一次草稿发请求；渲染「L2 标准（6.8/10）」、档位文案与 ⚠ 回落提示；空草稿重置', async () => {
    vi.useFakeTimers();
    renderComposer();
    type('重构');
    await flush(200);
    type('重构编排状态机');
    await flush(299);
    expect(fake.ipc.orchTriagePreview).not.toHaveBeenCalled();

    await flush(1);
    expect(fake.ipc.orchTriagePreview).toHaveBeenCalledTimes(1);
    expect(fake.ipc.orchTriagePreview).toHaveBeenCalledWith({ sessionId: 's-1', prompt: '重构编排状态机', refs: [] });

    const bar = screen.getByTestId('composer-triage');
    expect(bar.getAttribute('data-status')).toBe('ready');
    expect(screen.getByTestId('composer-triage-level').textContent).toBe('L2 标准（6.8/10）');
    expect(screen.getByTestId('composer-triage-route').textContent).toBe(
      '规划 (opus·high) + 审查 (carbon·high) + 执行 (sol·high)',
    );
    const meter = bar.querySelector('[role="meter"]');
    expect(meter?.getAttribute('aria-valuetext')).toBe('6.8/10');
    expect(meter?.getAttribute('aria-valuenow')).toBe('6.8');
    const warns = screen.getByTestId('composer-triage-warns');
    expect(warns.textContent).toContain('⚠');
    expect(warns.textContent).toContain('规划 回落');
    expect(warns.textContent).toContain(ADJUSTMENT);

    // 清空草稿：不发请求，评估条回到 idle
    type('');
    await flush(400);
    expect(fake.ipc.orchTriagePreview).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('composer-triage').getAttribute('data-status')).toBe('idle');
    expect(screen.queryByTestId('composer-triage-warns')).toBeNull();
  });

  it('最新请求序列保护：迟到的旧响应不覆盖新结果；adjustment 为空时不显示 ⚠', async () => {
    vi.useFakeTimers();
    let resolveFirst: (value: TriagePreview) => void = () => undefined;
    fake.ipc.orchTriagePreview
      .mockImplementationOnce(
        () =>
          new Promise<TriagePreview>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(async () => preview('L3', 86));
    renderComposer();

    type('改个文案');
    await flush(300);
    expect(fake.ipc.orchTriagePreview).toHaveBeenCalledTimes(1);

    type('迁移数据库并重构租约状态机');
    await flush(300);
    expect(fake.ipc.orchTriagePreview).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('composer-triage-level').textContent).toBe('L3 复杂（8.6/10）');

    resolveFirst(preview('L1', 32, ADJUSTMENT)); // 旧请求迟到
    await flush();
    expect(screen.getByTestId('composer-triage-level').textContent).toBe('L3 复杂（8.6/10）');
    expect(screen.queryByTestId('composer-triage-warns')).toBeNull();
  });
});

describe('Composer · 执行方式（A2）', () => {
  it('sandbox-write 为 pending：「沙箱执行」置灰并显示原因，编排发送 execution = plan_only', async () => {
    renderComposer();
    await waitFor(() => expect(useAliasesStore.getState().snapshot).not.toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('composer-sandbox-note').textContent).toContain('sandbox-write 实测状态：pending'),
    );
    const sandbox = radio('沙箱执行');
    expect(sandbox.disabled).toBe(true);
    expect(radio('仅规划').getAttribute('aria-checked')).toBe('true');
    // 写隔离收纳在「高级参数」弹出层：默认不在主工具栏
    expect(screen.queryByRole('radio', { name: '单写锁' })).toBeNull();
    openAdvanced();
    expect(radio('单写锁').disabled).toBe(true);
    expect(radio('GitWorktree').disabled).toBe(true);
    expect(screen.getByText('仅规划模式不写入文件，不受写锁限制')).toBeTruthy();
    const note = screen.getByTestId('composer-sandbox-note');
    expect(note.textContent).toContain(SANDBOX_BLOCK_REASON);
    expect(sandbox.getAttribute('aria-describedby')).toBe(note.id); // 原因与置灰项关联（FA-15）

    fireEvent.click(sandbox); // 置灰项不可选
    expect(radio('仅规划').getAttribute('aria-checked')).toBe('true');

    type('拆分导出服务');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.orchStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.orchStart.mock.calls[0][0]).toMatchObject({ execution: 'plan_only' });
  });

  it('快照未暴露 sandbox-write：同样按未实测处理（置灰 + 原因）', async () => {
    fake.ipc.aliasesSnapshot.mockImplementation(async () => aliasSnapshot(null));
    renderComposer();
    await waitFor(() => expect(useAliasesStore.getState().snapshot).not.toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('composer-sandbox-note').textContent).toContain('codex · sandbox-write 实测状态：未记录'),
    );
    expect(radio('沙箱执行').disabled).toBe(true);
    expect(radio('仅规划').getAttribute('aria-checked')).toBe('true');
  });

  it('未知的 failed 证明状态不能解锁写入', async () => {
    const snapshot = aliasSnapshot('pending');
    fake.ipc.aliasesSnapshot.mockResolvedValue({
      ...snapshot,
      executables: snapshot.executables.map((exe) => exe.id === 'codex'
        ? { ...exe, profiles: { 'sandbox-write': { verified: 'failed' } } } : exe),
    });
    renderComposer();
    await waitFor(() => expect(useAliasesStore.getState().status).toBe('ready'));
    expect(radio('沙箱执行').disabled).toBe(true);
    expect(radio('仅规划').getAttribute('aria-checked')).toBe('true');
  });

  it('sandbox-write 已 live：「沙箱执行」可选且为缺省，可切回仅规划', async () => {
    fake.ipc.aliasesSnapshot.mockImplementation(async () => aliasSnapshot('live'));
    renderComposer();
    await waitFor(() => expect(radio('沙箱执行').disabled).toBe(false));
    expect(radio('沙箱执行').getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText(SANDBOX_BLOCK_REASON)).toBeNull();

    type('在沙箱里试跑导出');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.orchStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.orchStart.mock.calls[0][0]).toMatchObject({ execution: 'sandbox' });

    fireEvent.click(radio('仅规划'));
    expect(radio('仅规划').getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(textbox().readOnly).toBe(false));
    type('只出规划');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.orchStart).toHaveBeenCalledTimes(2));
    expect(fake.ipc.orchStart.mock.calls[1][0]).toMatchObject({ execution: 'plan_only' });
  });
});

describe('M4 Composer · 写隔离与项目写锁', () => {
  it('hydrates at boot, debounces radio changes and snapshots the choice in orch_start', async () => {
    fake.ipc.appInfo.mockResolvedValue({ ipcVersion: 1, version: '1.0.0' });
    fake.ipc.settingsGet.mockResolvedValue(m2Settings(false, { writeIsolation: 'git_worktree' }));
    fake.ipc.aliasesSnapshot.mockResolvedValue(aliasSnapshot('live'));
    await bootOnce();
    expect(useWriteIsolationStore.getState().writeIsolation).toBe('git_worktree');
    vi.useFakeTimers();
    renderComposer();
    await flush();
    openAdvanced();
    const group = screen.getByTestId('composer-write-isolation');
    expect(within(group).getByRole('radio', { name: 'GitWorktree' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(radio('GitWorktree'), { key: 'ArrowLeft', keyCode: 229 });
    expect(useWriteIsolationStore.getState().writeIsolation).toBe('git_worktree');
    fireEvent.keyDown(radio('GitWorktree'), { key: 'ArrowLeft' });
    expect(useWriteIsolationStore.getState().writeIsolation).toBe('write_lock');
    await flush(100);
    fireEvent.click(radio('GitWorktree'));
    act(() => useWriteIsolationStore.getState().hydrate('write_lock'));
    expect(useWriteIsolationStore.getState().writeIsolation).toBe('git_worktree');
    await flush(WRITE_ISOLATION_SYNC_DELAY_MS - 1);
    expect(fake.ipc.settingsUpdate).not.toHaveBeenCalled();
    await flush(1);
    expect(fake.ipc.settingsUpdate).toHaveBeenCalledExactlyOnceWith({ writeIsolation: 'git_worktree' });
    fireEvent.keyDown(type('沙箱隔离验收'), { key: 'Enter' });
    await flush();
    expect(fake.ipc.orchStart.mock.calls[0][0]).toMatchObject({ execution: 'sandbox', writeIsolation: 'git_worktree' });
  });

  it('refreshes project status on session changes and after a rejected write', async () => {
    fake.ipc.aliasesSnapshot.mockResolvedValue(aliasSnapshot('live'));
    fake.ipc.projectWriteLockStatus
      .mockResolvedValueOnce({ projectId: PROJECT.id, activeRunId: null })
      .mockResolvedValueOnce({ projectId: PROJECT.id, activeRunId: 'run-other' })
      .mockResolvedValueOnce({ projectId: PROJECT.id, activeRunId: 'run-new-owner' });
    fake.ipc.orchStart.mockRejectedValueOnce({
      code: 'PROJECT_WRITE_LOCKED', message: '此项目已有写入会话正在运行。', retryable: false,
      detail: { projectId: PROJECT.id, activeRunId: 'run-new-owner' },
    });
    renderComposer();
    openAdvanced();
    await waitFor(() => expect(radio('GitWorktree').disabled).toBe(false));
    const second = { ...SESSION, id: 's-2' };
    act(() => useWorkspaceStore.setState({ activeSessionId: second.id, sessions: [SESSION, second] }));
    await waitFor(() => expect(document.querySelector('.cmp-write-lock[data-run-id="run-other"]')).not.toBeNull());
    fireEvent.keyDown(type('试跑写入'), { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toContain('PROJECT_WRITE_LOCKED');
    await waitFor(() => expect(document.querySelector('.cmp-write-lock[data-run-id="run-new-owner"]')).not.toBeNull());
    const lock = document.querySelector('.cmp-write-lock') as HTMLElement;
    expect(lock.getAttribute('role')).toBe('status');
    expect(lock.textContent).toContain('同项目已有写入任务在运行 · 可在高级参数中改用 GitWorktree 并行');
    // 运行 ID 只在悬停提示中（不再以「Run <code>」常驻）
    expect(lock.textContent).not.toContain('run-new-owner');
    expect(lock.getAttribute('title')).toContain('run-new-owner');
    expect(fake.ipc.projectWriteLockStatus.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ projectId: PROJECT.id }]));
    expect(textbox().value).toBe('试跑写入');
    fireEvent.click(radio('GitWorktree'));
    expect(radio('GitWorktree').getAttribute('aria-checked')).toBe('true');
  });
});

describe('M2 Composer · 发送方式（编排 / 中控直答）与路由模式', () => {
  it('默认「编排」走 orch_start（携带 review / mode / pins / execution 快照）；切到「中控直答」走 run_start{controller}', async () => {
    renderComposer();
    expect(radio('编排协作').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('composer').getAttribute('data-send-mode')).toBe('orchestrate');
    // 主工具栏只保留模式切换 + 齿轮；悬停提示不含命令名 / 内部代号
    const toolbar = screen.getByTestId('composer-orch');
    for (const el of Array.from(toolbar.querySelectorAll('[title]'))) {
      expect(el.getAttribute('title')).not.toMatch(/orch_start|run_start|D4|plan_only|Run /);
    }
    expect(screen.queryByTestId('composer-review-trigger')).toBeNull();
    expect(screen.queryByTestId('composer-route-mode')).toBeNull();
    expect(screen.getByTestId('composer-target').getAttribute('data-target')).toBe('controller'); // D-07 单出口

    const box = type('梳理 IPC 契约');
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(fake.ipc.orchStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.orchStart).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: '梳理 IPC 契约',
      refs: [],
      execution: 'plan_only',
      writeIsolation: 'write_lock',
      mode: 'auto',
      pins: {},
      review: { master: true, r1: true, r2: true, r3: true, r3Limit: 2 },
    });
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    await waitFor(() => expect(textbox().value).toBe(''));
    await waitFor(() => expect(textbox().readOnly).toBe(false));

    fireEvent.click(radio('快速直答'));
    expect(radio('快速直答').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('composer').getAttribute('data-send-mode')).toBe('direct');
    expect(screen.queryByTestId('composer-review-trigger')).toBeNull();
    expect(screen.queryByTestId('composer-advanced-trigger')).toBeNull();
    expect(screen.queryByTestId('composer-triage')).toBeNull();

    type('直接回答');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: '直接回答',
      refs: [],
      target: { role: 'controller' },
    });
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(1);
  });

  it('编排发送失败：提示行显示错误码，草稿保留，可关闭提示', async () => {
    fake.ipc.orchStart.mockImplementation(async () => {
      throw { code: 'EXECUTION_MODE_FORBIDDEN', message: 'sandbox-write 尚未实测（pending）', retryable: false };
    });
    renderComposer();
    const box = type('试跑导出');
    fireEvent.keyDown(box, { key: 'Enter' });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('编排发送失败');
    expect(alert.textContent).toContain('EXECUTION_MODE_FORBIDDEN');
    expect(textbox().value).toBe('试跑导出');
    fireEvent.click(screen.getByRole('button', { name: '关闭编排发送失败提示' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('debugDirectTarget = true：编排模式下没有直连选择器；切到「中控直答」恢复 M1 调试直连，选 Codex 后 run_start 走 codex', async () => {
    renderComposer({ settings: m2Settings(true) });
    expect(screen.queryByRole('button', { name: /调试直连目标/ })).toBeNull();
    expect(screen.getByTestId('composer-target').getAttribute('data-target')).toBe('controller');

    fireEvent.click(radio('快速直答'));
    fireEvent.click(screen.getByRole('button', { name: /调试直连目标/ }));
    const options = within(screen.getByRole('listbox', { name: '调试直连目标' })).getAllByRole('option');
    expect(options.map((o) => o.getAttribute('data-target'))).toEqual(['controller', 'gemini', 'codex', REMOTE_CLAUDE_TARGET_ID]);
    expect(REMOTE_CLAUDE_TARGET_ID).toBe('claude@remote');
    fireEvent.click(options[2]);
    expect(screen.getByTestId('composer-target').textContent).toContain('直连执行');

    type('评估导出接口');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart.mock.calls[0][0].target).toEqual({ role: 'codex' });
    expect(fake.ipc.orchStart).not.toHaveBeenCalled();
  });

  it('M1 形状设置（无 review / routeMode / routePins）：「编排」置灰并说明，回落中控直答，不请求评估', async () => {
    renderComposer({ settings: m1Settings(false) });
    expect(radio('编排协作').disabled).toBe(true);
    expect(radio('快速直答').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('composer-orch-unsupported').textContent).toContain('review / routeMode / routePins');
    expect(screen.queryByTestId('composer-review-trigger')).toBeNull();

    type('hi');
    await new Promise((resolve) => setTimeout(resolve, 350));
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart.mock.calls[0][0].target).toEqual({ role: 'controller' });
    expect(fake.ipc.orchTriagePreview).not.toHaveBeenCalled();
    expect(fake.ipc.orchStart).not.toHaveBeenCalled();
  });

  it('路由「手动」：写入 settings_update{routeMode}，显示 pin 摘要芯片与画布配置提示，可一键跳到编排画布；orch_start 携带 mode / pins', async () => {
    const pins = { claude: { alias: 'opus', effort: 'high' as const, node: 'remote-mac-a' } };
    fake.ipc.settingsUpdate.mockImplementation(async (patch: Partial<Settings>) => ({
      ...m2Settings(false, { routePins: pins }),
      ...patch,
    }));
    renderComposer({ settings: m2Settings(false, { routePins: pins }) });
    openAdvanced();
    expect(radio('自动').getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByTestId('composer-pins')).toBeNull();

    fireEvent.click(radio('手动'));
    expect(radio('手动').getAttribute('aria-checked')).toBe('true');
    expect(fake.ipc.settingsUpdate).toHaveBeenCalledWith({ routeMode: 'manual' });
    const summary = screen.getByTestId('composer-pins');
    expect(within(summary).getByText('规划 · opus·high @ remote-mac-a')).toBeTruthy();
    expect(within(summary).getByText('具体节点 / 别名参数请在「编排画布」节点抽屉中配置')).toBeTruthy();

    await waitFor(() => expect(screen.getByTestId('composer-route-mode').className).not.toContain('is-saving'));
    type('按锁定的节点规划');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.orchStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.orchStart.mock.calls[0][0]).toMatchObject({ mode: 'manual', pins });

    fireEvent.click(within(screen.getByTestId('composer-pins')).getByRole('button', { name: '去编排画布' }));
    expect(useUiStore.getState().view).toBe('canvas');
  });
});
