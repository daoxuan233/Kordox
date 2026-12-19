/**
 * V1.1 发送前静默预检与单点修复浮层测试：
 * - 纯函数：请求构造（快速直答带目标、只读；编排由后端按路由推导）、预检结果归一化（调用失败 = 继续发送）、
 *   每类问题的自然中文说明与行动按钮（不出现裸错误码）、去重；
 * - Composer：预检通过 → 零打扰直接 run_start；未通过 → 中止发送、保留草稿，在输入框上方显示修复浮层
 *   （按需加载），行动按钮直达「设备与模型 → 安全策略」等；「重新检查并发送」通过后发出并收起浮层；
 *   预检调用本身失败 → 照常发送（后端运行期仍会校验）。
 * - 放置确认冻结重发（M1-F04-A · placement_confirm）：预检提示放置规则要求确认时「确认并继续」以冻结副本首发取得服务端
 *   挑战，统一确认面板（PlacementConfirmPanel，按需加载）展示；确认后只用冻结副本附服务端 confirm 重发（逐字段一致、仅多
 *   confirm），确认期间编辑草稿不混入，重复点击只发一次；携票重发返回 CONFIRMATION_REQUIRED → 以新挑战重开；返回
 *   CONFIRM_DIGEST_MISMATCH（detail = null / expired / scope_or_targets_changed）→「确认内容已变化 / 确认已过期」+ 已失效
 *   摘要 + 显式「重新提交以获取最新确认」，绝不自动重发；重新提交后新挑战 / 策略收敛两条分支；放弃后零请求。
 * - 作用域切换失效：确认面板打开期间切换项目 / 会话（Composer）、运行（补救动作）→ 立即失效、按钮禁用、零请求。
 * - 补救动作（SpanRemedies · 一键复检远端传输）：收到放置挑战时懒加载同一确认面板，确认后冻结副本 + confirm 重发。
 *
 * 错误夹具逐字段取自真实后端形态（CONFIRMATION_REQUIRED.detail = { reason, tier, summary, digest }；
 * CONFIRM_DIGEST_MISMATCH.detail = null 或 { reason: 'placement_confirm', diagnostic }，均不附新挑战）。
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CliProbeReq,
  CliProbeResult,
  ConfirmGate,
  NodeStatus,
  OrchestrationRunView,
  PreflightIssue,
  PreflightReport,
  PreflightReq,
  Project,
  RunStartReq,
  SessionSummary,
  WorkflowNode,
  WorkflowTemplateSpec,
  WriteScope,
} from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetChatStore, useChatStore } from '../../../state/chat';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { resetComposerStore, useComposerStore } from '../../../state/composer';
import { resetNodesNavStore, useNodesNavStore } from '../../../state/nodesNav';
import {
  directWriteWorkflows,
  resetOrchestrationStore,
  useOrchestrationStore,
  writeIsolationFor,
} from '../../../state/orchestration';
import { resetPolicyStore } from '../../../state/policy';
import {
  directPreflightRequest,
  normalizeIssues,
  orchestrationPreflightRequest,
  runPreflight,
} from '../../../state/preflight';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { resetWorkflowsStore, useWorkflowsStore } from '../../../state/workflows';
import { resetWriteIsolationStore, useWriteIsolationStore } from '../../../state/writeIsolation';
import { RemoteRecheck } from '../../chat/SpanRemedies';
import { Composer } from '../Composer';
import {
  PLACEMENT_CONVERGED_TEXT,
  PLACEMENT_INVALIDATED_TITLE,
  PLACEMENT_REISSUE_LABEL,
  PLACEMENT_REISSUE_NOTE,
  PLACEMENT_STALE_NOTE,
  PLACEMENT_TARGETS_COPY,
} from '../PlacementConfirmPanel';
import {
  PREFLIGHT_ACTION_LABEL,
  describePreflightIssue,
  isPlacementConfirmIssue,
  preflightIssueCopies,
} from '../PreflightBanner';

const fake = vi.hoisted(() => ({
  ipc: {
    runStart: vi.fn(),
    runCancel: vi.fn(),
    projectFiles: vi.fn(),
    projectUpdate: vi.fn(),
    aliasesSnapshot: vi.fn(),
    sessionDetail: vi.fn(),
    sessionCreate: vi.fn(),
    sessionUpdate: vi.fn(),
    preflightCheck: vi.fn(),
    cliProbe: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  captureIpcBackendGuard: () => () => true,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.setConfig({ testTimeout: 15_000 });
const CHUNK_WAIT = { timeout: 5000 } as const;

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
  title: '预检',
  status: 'done',
  updatedAt: 0,
  lastReplyPreview: null,
  activeSpanCount: 0,
  lastErrorCode: null,
};

const LOCAL_NODE: NodeStatus = {
  id: 'local',
  display: 'Local',
  runner: 'local',
  enabled: true,
  online: true,
  agents: ['agy', 'codex'],
  providers: ['google', 'openai'],
  runningSpans: 0,
  lastProbeAt: null,
  detail: null,
};

function issue(check: PreflightIssue['check'], code: string, driverId: string | null = null, message = 'x'): PreflightIssue {
  return { check, driverId, error: { code, message, retryable: false } as PreflightIssue['error'] };
}

function report(issues: PreflightIssue[]): PreflightReport {
  return {
    ready: issues.length === 0,
    projectId: 'p-1',
    workflowId: null,
    policy: 'strict',
    projectPathValid: true,
    activeWriteRunId: null,
    gitIndexLocked: false,
    targets: [{ driverId: 'agy', modelId: null, deviceId: null }],
    issues,
  };
}

const SHELL: ShellContextValue = {
  boot: {
    phase: 'ready',
    info: { version: '1.1.0+test', ipcVersion: 1, dataDir: '', dbPath: '', aliasesPath: '', platform: 'windows-x86_64 (test)' },
    hints: null,
    // V1.0 形状的设置：只有「快速直答」（run_start），便于聚焦预检本身
    settings: { theme: 'dark', sidebarCollapsed: false, drawerWidth: 396, debugDirectTarget: false },
    settingsError: null,
  },
  mode: 'mock',
  firstPaint: null,
  readyError: null,
  fonts: 'loaded',
  retryBoot: () => undefined,
};

function renderComposer() {
  useWorkspaceStore.setState({
    status: 'ready',
    sessionsStatus: 'ready',
    projects: [PROJECT],
    sessions: [SESSION],
    activeSessionId: SESSION.id,
    activeProjectId: PROJECT.id,
  });
  useChatStore.setState({ sessionId: SESSION.id, status: 'ready', turns: [], latestSpans: {} });
  useCliStatusStore.setState({ status: 'ready', cli: [], nodes: [LOCAL_NODE], cliError: null, nodesError: null });
  return render(
    <ShellContext.Provider value={SHELL}>
      <Composer />
    </ShellContext.Provider>,
  );
}

function typeAndSend(value: string): HTMLTextAreaElement {
  const box = screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value } });
  fireEvent.keyDown(box, { key: 'Enter' });
  return box;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetComposerStore();
  resetChatStore();
  resetWorkspaceStore();
  resetUiStore();
  resetCliStatusStore();
  resetAliasesStore();
  resetPolicyStore();
  resetNodesNavStore();
  resetOrchestrationStore();
  useToastStore.getState().clear();
  // 连同排队的 *Once 实现一起清掉（放置确认用例按次编排 run_start / cli_probe 的返回）
  fake.ipc.runStart.mockReset();
  fake.ipc.cliProbe.mockReset();
  fake.ipc.runStart.mockImplementation(async () => ({ turnId: 't-new', spanId: 'sp-new' }));
  fake.ipc.sessionDetail.mockImplementation(async () => ({ session: SESSION, turns: [] }));
  fake.ipc.sessionUpdate.mockImplementation(async () => SESSION);
  fake.ipc.projectFiles.mockImplementation(async () => ({ items: [], nextCursor: null, truncated: false }));
  fake.ipc.aliasesSnapshot.mockImplementation(async () => {
    throw { code: 'NOT_IMPLEMENTED', message: 'aliases_snapshot 尚未实现', retryable: false };
  });
  fake.ipc.preflightCheck.mockImplementation(async () => report([]));
});

afterEach(() => {
  cleanup();
  resetComposerStore();
  resetChatStore();
  resetWorkspaceStore();
  resetOrchestrationStore();
});

describe('预检 · 纯函数', () => {
  it('请求构造：快速直答带实际目标且按只读处理；编排不带目标，携带执行方式与写隔离', () => {
    expect(directPreflightRequest('p-1', { driverId: 'agy', deviceId: null })).toEqual({
      projectId: 'p-1',
      targets: [{ driverId: 'agy', modelId: null, deviceId: null }],
      executionMode: 'plan_only',
    });
    expect(directPreflightRequest('p-1', { driverId: 'claude', deviceId: 'remote-mac-a' }).targets).toEqual([
      { driverId: 'claude', modelId: null, deviceId: 'remote-mac-a' },
    ]);
    expect(orchestrationPreflightRequest('p-1', 'sandbox', 'git_worktree')).toEqual({
      projectId: 'p-1',
      executionMode: 'sandbox',
      writeIsolation: 'git_worktree',
    });
    expect(orchestrationPreflightRequest('p-1', 'plan_only', undefined).writeIsolation).toBeNull();
  });

  it('runPreflight：通过 / 未通过 / 调用失败（按可继续处理）/ 形状不符', async () => {
    fake.ipc.preflightCheck.mockResolvedValueOnce(report([]));
    await expect(runPreflight({ projectId: 'p-1' })).resolves.toMatchObject({ status: 'ready' });
    fake.ipc.preflightCheck.mockResolvedValueOnce(report([issue('policy', 'PLACEMENT_RULE_DENIED', 'claude')]));
    const blocked = await runPreflight({ projectId: 'p-1' });
    expect(blocked.status).toBe('blocked');
    fake.ipc.preflightCheck.mockRejectedValueOnce({ code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false });
    await expect(runPreflight({ projectId: 'p-1' })).resolves.toEqual({ status: 'ready', report: null });
    fake.ipc.preflightCheck.mockResolvedValueOnce({ nope: true });
    await expect(runPreflight({ projectId: 'p-1' })).resolves.toEqual({ status: 'ready', report: null });
  });

  it('normalizeIssues：丢弃形状不符的问题，未知类别归入工具类', () => {
    expect(
      normalizeIssues([
        issue('git', 'PROJECT_WRITE_LOCKED'),
        { check: 'mystery', driverId: 'agy', error: { code: 'X', message: 'y', retryable: false } },
        { check: 'project' },
        null,
      ]).map((item) => [item.check, item.driverId]),
    ).toEqual([
      ['git', null],
      ['driver', 'agy'],
    ]);
  });

  it('每类问题都有自然中文说明与对应的行动按钮，且不出现裸错误码', () => {
    const cases: Array<[PreflightIssue, string | null]> = [
      [issue('project', 'NOT_FOUND'), null],
      [issue('project', 'PROJECT_PATH_INVALID'), PREFLIGHT_ACTION_LABEL.workspace],
      [issue('workflow', 'NOT_FOUND'), PREFLIGHT_ACTION_LABEL.canvas],
      [issue('driver', 'EXECUTABLE_NOT_FOUND', 'agy'), PREFLIGHT_ACTION_LABEL.devices],
      [issue('driver', 'NODE_UNAVAILABLE', 'claude', 'Target CLI reported that login is required'), PREFLIGHT_ACTION_LABEL.devices],
      [issue('driver', 'NODE_UNAVAILABLE', 'claude', 'Probe the target device to verify availability'), PREFLIGHT_ACTION_LABEL.devices],
      [issue('policy', 'PLACEMENT_RULE_DENIED', 'claude'), '查看安全策略'],
      [issue('git', 'PROJECT_WRITE_LOCKED', null, 'Git index is locked'), '查看工作区状态'],
      [issue('git', 'PROJECT_PATH_INVALID', null, 'Git worktree isolation requires a Git checkout'), '查看工作区状态'],
      [issue('write_lock', 'PROJECT_WRITE_LOCKED'), '查看工作区状态'],
    ];
    for (const [item, label] of cases) {
      const copy = describePreflightIssue(item, 'Claude Code（claude）');
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.body.length).toBeGreaterThan(0);
      expect(`${copy.title}${copy.body}`).not.toMatch(/[A-Z]{2,}_[A-Z]{2,}/);
      expect(copy.action?.label ?? null).toBe(label);
    }
    expect(describePreflightIssue(issue('driver', 'NODE_UNAVAILABLE', 'claude', 'login is required'), 'x').title).toContain('登录');
    expect(describePreflightIssue(issue('git', 'PROJECT_PATH_INVALID', null, 'worktree'), 'x').title).toContain('Git 仓库');
  });

  it('去重：同一类别 + 同一工具 + 同一原因只提示一次', () => {
    const copies = preflightIssueCopies(
      [issue('driver', 'EXECUTABLE_NOT_FOUND', 'agy'), issue('driver', 'EXECUTABLE_NOT_FOUND', 'agy'), issue('policy', 'PLACEMENT_RULE_DENIED', 'claude')],
      (id) => id ?? '目标工具',
    );
    expect(copies.map((copy) => copy.check)).toEqual(['driver', 'policy']);
  });
});

describe('预检 · Composer 接入', () => {
  it('预检通过：零打扰，携带实际目标后直接 run_start', async () => {
    renderComposer();
    typeAndSend('你好');
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.preflightCheck).toHaveBeenCalledWith({
      projectId: 'p-1',
      targets: [{ driverId: 'agy', modelId: null, deviceId: null }],
      executionMode: 'plan_only',
    } satisfies PreflightReq);
    expect(fake.ipc.runStart).toHaveBeenCalledWith({ sessionId: 's-1', prompt: '你好', refs: [], target: { role: 'controller' } });
    expect(screen.queryByTestId('preflight-banner')).toBeNull();
  });

  it('预检未通过：中止发送并保留草稿，浮层只用自然中文说明；行动按钮直达安全策略；重新检查通过后发出', async () => {
    fake.ipc.preflightCheck.mockImplementationOnce(async () =>
      report([issue('policy', 'PLACEMENT_RULE_DENIED', 'claude'), issue('driver', 'EXECUTABLE_NOT_FOUND', 'agy')]),
    );
    renderComposer();
    const box = typeAndSend('需要本机 Claude');
    const banner = await screen.findByTestId('preflight-banner', undefined, CHUNK_WAIT);
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    expect(box.value).toBe('需要本机 Claude');
    expect(banner.getAttribute('data-issue-count')).toBe('2');
    expect(banner.textContent).toContain('本条消息暂未发出');
    expect(banner.textContent).not.toMatch(/PLACEMENT_RULE_DENIED|EXECUTABLE_NOT_FOUND|preflight/);
    expect(within(banner).getByRole('button', { name: '打开设备与模型' })).toBeTruthy();

    fireEvent.click(within(banner).getByRole('button', { name: '查看安全策略' }));
    expect(useUiStore.getState().modal).toBe('nodes');
    expect(useNodesNavStore.getState().request).toBe('policy');

    fireEvent.click(within(banner).getByRole('button', { name: /重新检查并发送/ }));
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByTestId('preflight-banner')).toBeNull());
  });

  it('关闭浮层不发送；预检调用本身失败时照常发送', async () => {
    fake.ipc.preflightCheck.mockImplementationOnce(async () => report([issue('write_lock', 'PROJECT_WRITE_LOCKED')]));
    renderComposer();
    typeAndSend('写入任务');
    const banner = await screen.findByTestId('preflight-banner', undefined, CHUNK_WAIT);
    fireEvent.click(within(banner).getByRole('button', { name: '关闭发送前检查提示' }));
    expect(screen.queryByTestId('preflight-banner')).toBeNull();
    expect(fake.ipc.runStart).not.toHaveBeenCalled();

    fake.ipc.preflightCheck.mockImplementationOnce(async () => {
      throw { code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false };
    });
    typeAndSend('写入任务');
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
  });
});

/* ───────────────────────── 放置确认冻结重发（错误夹具取自真实后端形态） ───────────────────────── */

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);

/** 未附票 → CONFIRMATION_REQUIRED，detail 携服务端签发的新挑战（扁平形状）。 */
function challenge(digest: string) {
  return {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Confirmation required',
    retryable: false,
    detail: { reason: 'placement_confirm', tier: 't2', summary: 'Placement rule requires confirmation', digest },
  };
}

/** 附票但摘要不符（confirm::require 形态）：detail = null，不附新挑战。 */
const MISMATCH_PLAIN = {
  code: 'CONFIRM_DIGEST_MISMATCH',
  message: 'Confirmation digest mismatch',
  retryable: false,
  detail: null,
};

/** placement::verify 形态：detail = { reason: 'placement_confirm', diagnostic }，同样不附新挑战。 */
function placementMismatch(diagnostic: 'expired' | 'scope_or_targets_changed') {
  return {
    code: 'CONFIRM_DIGEST_MISMATCH',
    message: diagnostic === 'expired' ? 'Placement confirmation expired' : 'Placement scope or targets changed',
    retryable: false,
    detail: { reason: 'placement_confirm', diagnostic },
  };
}

function ticket(digest: string): ConfirmGate {
  return { reason: 'placement_confirm', digest };
}

function withoutConfirm(body: object): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...body };
  delete rest.confirm;
  return rest;
}

function hasConfirm(body: object): boolean {
  return Object.prototype.hasOwnProperty.call(body, 'confirm');
}

function runStartBodies(): RunStartReq[] {
  return fake.ipc.runStart.mock.calls.map((call) => call[0] as RunStartReq);
}

function cliProbeBodies(): CliProbeReq[] {
  return fake.ipc.cliProbe.mock.calls.map((call) => call[0] as CliProbeReq);
}

/** 给异步链留出时间：用来证明「没有自动发出的请求」。 */
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 30));

/** 预检报告中的放置确认问题（CONFIRMATION_REQUIRED · placement_confirm）。 */
function placementIssue(): PreflightIssue {
  return {
    check: 'policy',
    driverId: 'agy',
    error: {
      code: 'CONFIRMATION_REQUIRED',
      message: 'Placement rule requires confirmation',
      retryable: false,
      detail: { reason: 'placement_confirm', tier: 't2', summary: 'Placement rule requires confirmation', digest: DIGEST_A },
    } as PreflightIssue['error'],
  };
}

const SEND_GATE = /发送消息/;
const RECHECK_GATE = /复检远端传输/;

function gateNamed(name: RegExp): HTMLElement {
  return screen.getByRole('alertdialog', { name });
}

/** 直答首发收到放置挑战，等统一确认面板（按需加载）出现。 */
async function sendAndOpenGate(text = '需要确认的消息'): Promise<{ box: HTMLTextAreaElement; gate: HTMLElement }> {
  renderComposer();
  const box = typeAndSend(text);
  const gate = await screen.findByRole('alertdialog', { name: SEND_GATE }, CHUNK_WAIT);
  return { box, gate };
}

/** 只含 activeRunForSession 读取的字段（会话 · 状态 · 创建时间）的运行快照。 */
function liveRun(id: string, sessionId: string): OrchestrationRunView {
  return { id, sessionId, turnId: `t-${id}`, state: 'execution', createdAt: 1, rev: 1 } as unknown as OrchestrationRunView;
}

describe('放置确认 · 预检提示', () => {
  it('放置规则要求确认（placement_confirm）：问题项提供「确认并继续」，兼容嵌套 / 扁平 detail，其余原因仍指向安全策略', () => {
    const flat = placementIssue();
    expect(isPlacementConfirmIssue(flat)).toBe(true);
    const nested: PreflightIssue = {
      ...flat,
      error: { ...flat.error, detail: { confirm: { reason: 'placement_confirm', digest: DIGEST_A } } },
    };
    expect(isPlacementConfirmIssue(nested)).toBe(true);
    const other: PreflightIssue = { ...flat, error: { ...flat.error, detail: { reason: 'sandbox_merge', digest: DIGEST_A } } };
    expect(isPlacementConfirmIssue(other)).toBe(false);

    const copy = describePreflightIssue(flat, 'agy');
    expect(copy.action?.label).toBe(PREFLIGHT_ACTION_LABEL.confirm);
    expect(copy.action?.label).toBe('确认并继续');
    expect(`${copy.title}${copy.body}`).not.toMatch(/[A-Z]{2,}_[A-Z]{2,}|placement_confirm/);
    expect(describePreflightIssue(other, 'agy').action?.label).toBe(PREFLIGHT_ACTION_LABEL.policy);
  });
});

describe('放置确认 · Composer 冻结重发（发送对话入口）', () => {
  it('「确认并继续」以冻结副本首发取得服务端挑战 → 统一确认面板；确认期间编辑不混入重发体，重复点击只重发一次', async () => {
    fake.ipc.preflightCheck.mockImplementationOnce(async () => report([placementIssue()]));
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockResolvedValueOnce({ turnId: 't-new', spanId: 'sp-new' });
    renderComposer();
    const box = typeAndSend('需要确认的消息');
    const banner = await screen.findByTestId('preflight-banner', undefined, CHUNK_WAIT);
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    fireEvent.click(within(banner).getByRole('button', { name: '确认并继续' }));

    const gate = await screen.findByRole('alertdialog', { name: SEND_GATE }, CHUNK_WAIT);
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
    // 「确认并继续」不再重复预检
    expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('preflight-banner')).toBeNull();
    expect(gate.getAttribute('data-reason')).toBe('placement_confirm');
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_A);
    expect(gate.textContent).not.toMatch(/CONFIRMATION_REQUIRED|placement_confirm/);
    // 等待确认期间锁定输入（确认后只重发冻结副本）
    expect(box.readOnly).toBe(true);

    // 冻结后改草稿：不得混入重发体
    act(() => useComposerStore.getState().setText('s-1', '确认期间改过的内容'));

    const confirm = within(gate).getByRole('button', { name: '确认并继续' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: SEND_GATE })).toBeNull());
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);

    const [first, resend] = runStartBodies();
    expect(first).toEqual({ sessionId: 's-1', prompt: '需要确认的消息', refs: [], target: { role: 'controller' } });
    expect(hasConfirm(first)).toBe(false);
    expect(withoutConfirm(resend)).toEqual(first);
    expect(resend.confirm).toEqual(ticket(DIGEST_A));
    // 确认期间的新编辑保留在输入框
    expect(box.value).toBe('确认期间改过的内容');
  });

  it('携票重发返回 CONFIRMATION_REQUIRED（新 digest）：旧票作废、以新挑战重开面板（不自动重发）；再次确认后以同一冻结副本 + 新票据重发', async () => {
    fake.ipc.runStart
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(challenge(DIGEST_B))
      .mockResolvedValueOnce({ turnId: 't-new', spanId: 'sp-new' });
    const { gate } = await sendAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() => expect(screen.getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_B));
    expect(gateNamed(SEND_GATE).getAttribute('data-invalidated')).toBeNull();
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);

    fireEvent.click(within(gateNamed(SEND_GATE)).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(3));
    const bodies = runStartBodies();
    expect(bodies.map((body) => body.confirm)).toEqual([undefined, ticket(DIGEST_A), ticket(DIGEST_B)]);
    for (const body of bodies) expect(withoutConfirm(body)).toEqual(bodies[0]);
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: SEND_GATE })).toBeNull());
  });

  it('携票重发返回 CONFIRM_DIGEST_MISMATCH（detail = null）：不自动重发，显示「确认内容已变化」与已失效摘要；点击「重新提交以获取最新确认」无票发送一次 → 新挑战 → 再确认以新票重发', async () => {
    fake.ipc.runStart
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(MISMATCH_PLAIN)
      .mockRejectedValueOnce(challenge(DIGEST_C))
      .mockResolvedValueOnce({ turnId: 't-new', spanId: 'sp-new' });
    const { gate } = await sendAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() => expect(screen.getByTestId('confirm-gate-invalidated')).toBeTruthy());
    const invalid = gateNamed(SEND_GATE);
    expect(invalid.getAttribute('data-invalidated')).toBe('true');
    expect(within(invalid).getByTestId('confirm-gate-invalidated').textContent).toContain(PLACEMENT_INVALIDATED_TITLE.changed);
    expect(within(invalid).getByTestId('confirm-gate-invalidated').textContent).toContain('之前的确认已作废');
    expect(within(invalid).getByTestId('confirm-gate-void').textContent).toContain('已失效');
    expect(within(invalid).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_A);
    expect(within(invalid).getByTestId('placement-reissue-note').textContent).toBe(PLACEMENT_REISSUE_NOTE);
    expect(invalid.textContent).not.toMatch(/CONFIRM_DIGEST_MISMATCH|diagnostic|scope_or_targets_changed/);

    // 绝不自动发送无票请求
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);

    fireEvent.click(within(invalid).getByRole('button', { name: PLACEMENT_REISSUE_LABEL }));
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(3));
    const reissued = runStartBodies()[2];
    expect(hasConfirm(reissued)).toBe(false);
    expect(reissued).toEqual(runStartBodies()[0]);

    // 新挑战：展示最新摘要（不再标注已失效），用户再次确认后才以新票据重发
    await waitFor(() => expect(screen.getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_C));
    const fresh = gateNamed(SEND_GATE);
    expect(fresh.getAttribute('data-invalidated')).toBeNull();
    expect(within(fresh).queryByTestId('confirm-gate-void')).toBeNull();
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(3);

    fireEvent.click(within(fresh).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(4));
    const bodies = runStartBodies();
    expect(withoutConfirm(bodies[3])).toEqual(bodies[0]);
    expect(bodies[3].confirm).toEqual(ticket(DIGEST_C));
    expect(bodies.slice(2).some((body) => body.confirm?.digest === DIGEST_A)).toBe(false);
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: SEND_GATE })).toBeNull());
  });

  it('CONFIRM_DIGEST_MISMATCH（placement_confirm · expired）：显示「确认已过期」；重新提交后策略已收敛直接成功 → 明示「当前策略已无需确认，已按最新策略执行」', async () => {
    fake.ipc.runStart
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(placementMismatch('expired'))
      .mockResolvedValueOnce({ turnId: 't-new', spanId: 'sp-new' });
    const { gate } = await sendAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() =>
      expect(screen.getByTestId('confirm-gate-invalidated').textContent).toContain(PLACEMENT_INVALIDATED_TITLE.expired),
    );
    const invalid = gateNamed(SEND_GATE);
    expect(within(invalid).getByTestId('confirm-gate-void').textContent).toContain('已失效');
    expect(invalid.textContent).not.toMatch(/CONFIRM_DIGEST_MISMATCH|diagnostic|expired/);
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);

    fireEvent.click(within(invalid).getByRole('button', { name: PLACEMENT_REISSUE_LABEL }));
    const done = await screen.findByTestId('placement-converged');
    expect(done.textContent).toContain(PLACEMENT_CONVERGED_TEXT);
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(3);
    expect(hasConfirm(runStartBodies()[2])).toBe(false);
    expect(runStartBodies()[2]).toEqual(runStartBodies()[0]);
    expect(screen.queryByRole('alertdialog', { name: SEND_GATE })).toBeNull();

    fireEvent.click(within(done).getByRole('button', { name: '知道了' }));
    await waitFor(() => expect(screen.queryByTestId('placement-converged')).toBeNull());
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(3);
  });

  it('CONFIRM_DIGEST_MISMATCH（placement_confirm · scope_or_targets_changed）：显示「确认内容已变化」；用户放弃后零请求、草稿保留且恢复可编辑', async () => {
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockRejectedValueOnce(placementMismatch('scope_or_targets_changed'));
    const { box, gate } = await sendAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() =>
      expect(screen.getByTestId('confirm-gate-invalidated').textContent).toContain(PLACEMENT_INVALIDATED_TITLE.changed),
    );
    fireEvent.click(within(gateNamed(SEND_GATE)).getByRole('button', { name: '放弃' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: SEND_GATE })).toBeNull());
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);
    expect(box.value).toBe('需要确认的消息');
    expect(box.readOnly).toBe(false);
  });
});

describe('放置确认 · 作用域切换失效（零请求）', () => {
  it('确认面板打开期间切换项目：立即失效，确认按钮禁用并说明原因，点击与迟到回调都不发出请求', async () => {
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_A));
    await sendAndOpenGate();

    act(() => useWorkspaceStore.setState({ activeProjectId: 'p-2' }));
    await waitFor(() => expect(screen.getByTestId('placement-stale').textContent).toBe(PLACEMENT_STALE_NOTE));
    const confirm = within(gateNamed(SEND_GATE)).getByRole('button', { name: '确认并继续' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    await act(async () => {
      await useComposerStore.getState().placement?.state.confirm();
    });
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
    expect(useComposerStore.getState().placement?.state.stale).toBe(true);
  });

  it('确认面板打开期间切换会话：原会话的确认立即失效（新会话不显示该面板），切回后按钮禁用，零请求', async () => {
    const other: SessionSummary = { ...SESSION, id: 's-2', title: '另一个会话' };
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_A));
    await sendAndOpenGate();

    act(() => useWorkspaceStore.setState({ sessions: [SESSION, other], activeSessionId: 's-2' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: SEND_GATE })).toBeNull());
    expect(useComposerStore.getState().placement?.state.stale).toBe(true);

    act(() => useWorkspaceStore.setState({ activeSessionId: 's-1' }));
    const gate = await screen.findByRole('alertdialog', { name: SEND_GATE }, CHUNK_WAIT);
    expect(within(gate).getByTestId('placement-stale').textContent).toBe(PLACEMENT_STALE_NOTE);
    expect((within(gate).getByRole('button', { name: '确认并继续' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      await useComposerStore.getState().placement?.state.confirm();
    });
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
  });
});

describe('放置确认 · 补救动作（SpanRemedies · 一键复检远端传输）', () => {
  function sshProbe(): CliProbeResult {
    return {
      executable: 'ssh',
      ok: true,
      live: false,
      version: 'OpenSSH 9.6',
      resolvedPath: null,
      programKind: null,
      errorCode: null,
      detail: '传输层可用',
      durationMs: 42,
      probedAt: 0,
    };
  }

  function remedyStatus(): string {
    return document.querySelector('.remedy-status')?.textContent ?? '';
  }

  function recheckButton(): HTMLButtonElement {
    return screen.getByRole('button', { name: /一键复检远端传输/ }) as HTMLButtonElement;
  }

  beforeEach(() => {
    useWorkspaceStore.setState({ activeProjectId: 'p-1', activeSessionId: 's-1' });
  });

  it('复检收到放置挑战 → 懒加载统一确认面板；确认后以冻结副本 + confirm 重发并给出复检结果', async () => {
    fake.ipc.cliProbe.mockRejectedValueOnce(challenge(DIGEST_A)).mockResolvedValueOnce([sshProbe()]);
    render(<RemoteRecheck runner="ssh" />);
    fireEvent.click(recheckButton());

    const gate = await screen.findByRole('alertdialog', { name: RECHECK_GATE }, CHUNK_WAIT);
    expect(remedyStatus()).toBe('放置规则要求先确认，确认后才会复检');
    expect(recheckButton().disabled).toBe(true);
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_A);

    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(fake.ipc.cliProbe).toHaveBeenCalledTimes(2));
    const [first, resend] = cliProbeBodies();
    expect(first).toEqual({ live: false, executables: ['ssh'] });
    expect(withoutConfirm(resend)).toEqual(first);
    expect(resend.confirm).toEqual(ticket(DIGEST_A));
    await waitFor(() => expect(remedyStatus()).toBe('复检通过 · 传输层可用'));
    expect(screen.queryByRole('alertdialog', { name: RECHECK_GATE })).toBeNull();
  });

  it('确认面板打开期间切换运行：补救确认立即失效、按钮禁用，零请求；可重新发起复检', async () => {
    fake.ipc.cliProbe.mockRejectedValueOnce(challenge(DIGEST_A));
    render(<RemoteRecheck runner="ssh" />);
    fireEvent.click(recheckButton());
    await screen.findByRole('alertdialog', { name: RECHECK_GATE }, CHUNK_WAIT);

    act(() => useOrchestrationStore.setState({ runs: { 'run-other': liveRun('run-other', 's-1') } }));
    await waitFor(() => expect(screen.getByTestId('placement-stale').textContent).toBe(PLACEMENT_STALE_NOTE));
    expect(remedyStatus()).toBe('确认已失效，可重新发起复检');
    const confirm = within(gateNamed(RECHECK_GATE)).getByRole('button', { name: '确认并继续' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    await settle();
    expect(fake.ipc.cliProbe).toHaveBeenCalledTimes(1);
    expect(recheckButton().disabled).toBe(false);
  });
});

/* ───────────────────────── R1 审查点名回归（M05 预检顶层拒绝 / M06 结构化目标） ───────────────────────── */

describe('放置确认 · M05 preflight_check 顶层拒绝（真实夹具）', () => {
  const REQ: PreflightReq = { projectId: 'p-1', targets: [{ driverId: 'agy', modelId: null, deviceId: null }] };

  it('runPreflight：ipc.preflightCheck 直接拒绝（CONFIRMATION_REQUIRED / CONFIRM_DIGEST_MISMATCH · placement_confirm）绝不放行为 ready', async () => {
    for (const raw of [challenge(DIGEST_A), placementMismatch('expired'), placementMismatch('scope_or_targets_changed')]) {
      fake.ipc.preflightCheck.mockRejectedValueOnce(raw);
      const outcome = await runPreflight(REQ);
      expect(outcome.status).toBe('blocked');
      const issues = outcome.report?.issues ?? [];
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ check: 'policy', driverId: 'agy', error: { code: raw.code } });
      expect(outcome.report?.ready).toBe(false);
      // 交给预检浮层的「确认并继续」走统一冻结确认
      expect(isPlacementConfirmIssue(issues[0])).toBe(true);
      expect(describePreflightIssue(issues[0], 'agy').action?.label).toBe(PREFLIGHT_ACTION_LABEL.confirm);
    }
    expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(3);
  });

  it('Composer：预检以 CONFIRMATION_REQUIRED 拒绝 → 不发送、浮层「确认并继续」→ 冻结首发取挑战 → 确认后携票重发', async () => {
    fake.ipc.preflightCheck.mockRejectedValueOnce(challenge(DIGEST_A));
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_B)).mockResolvedValueOnce({ turnId: 't-new', spanId: 'sp-new' });
    renderComposer();
    typeAndSend('预检整体要求确认');
    const banner = await screen.findByTestId('preflight-banner', undefined, CHUNK_WAIT);
    await settle();
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    expect(banner.textContent).not.toMatch(/CONFIRMATION_REQUIRED|placement_confirm/);

    fireEvent.click(within(banner).getByRole('button', { name: '确认并继续' }));
    const gate = await screen.findByRole('alertdialog', { name: SEND_GATE }, CHUNK_WAIT);
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_B);

    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(2));
    const [first, resend] = runStartBodies();
    expect(hasConfirm(first)).toBe(false);
    expect(withoutConfirm(resend)).toEqual(first);
    expect(resend.confirm).toEqual(ticket(DIGEST_B));
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: SEND_GATE })).toBeNull());
    expect(fake.ipc.preflightCheck).toHaveBeenCalledTimes(1);
  });

  it('Composer：预检以 CONFIRM_DIGEST_MISMATCH（placement_confirm）拒绝 → 同样不放行，经确认重发闭环完成发送', async () => {
    fake.ipc.preflightCheck.mockRejectedValueOnce(placementMismatch('expired'));
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_C)).mockResolvedValueOnce({ turnId: 't-new', spanId: 'sp-new' });
    renderComposer();
    typeAndSend('预检确认已过期');
    const banner = await screen.findByTestId('preflight-banner', undefined, CHUNK_WAIT);
    await settle();
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    expect(banner.textContent).not.toMatch(/CONFIRM_DIGEST_MISMATCH|diagnostic|expired/);

    fireEvent.click(within(banner).getByRole('button', { name: '确认并继续' }));
    const gate = await screen.findByRole('alertdialog', { name: SEND_GATE }, CHUNK_WAIT);
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(2));
    expect(runStartBodies()[1].confirm).toEqual(ticket(DIGEST_C));
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: SEND_GATE })).toBeNull());
  });
});

describe('放置确认 · M06 结构化目标前后对照（DOM 文本直接可见）', () => {
  const LOCAL_AGY = { ruleId: 'r-1', provider: 'google', executable: 'agy', model: 'gemini-3-pro', deviceId: null, local: true, digest: 'd1' };
  const REMOTE_CLAUDE = { ruleId: 'r-2', provider: 'anthropic', executable: 'claude', model: null, deviceId: 'studio-1', local: false, digest: 'd2' };
  // 标签含厂商（R2 · M06）：仅厂商不同的两项也能逐项区分
  const AGY_LABEL = '本机 · agy · 厂商 google · 模型 gemini-3-pro';
  const CLAUDE_LABEL = '设备 studio-1 · claude · 厂商 anthropic';

  function challengeWith(digest: string, targets: readonly object[]) {
    const base = challenge(digest);
    return { ...base, detail: { ...base.detail, targets } };
  }

  const listText = (root: HTMLElement): string[] => within(root).getAllByRole('listitem').map((item) => item.textContent ?? '');

  it('挑战目标逐项列出；携票重发换来新挑战时并列「本次 / 上一次」；失效且回报当前目标时并列「确认时 / 服务端当前」，差异逐项标注', async () => {
    fake.ipc.runStart
      .mockRejectedValueOnce(challengeWith(DIGEST_A, [LOCAL_AGY]))
      .mockRejectedValueOnce(challengeWith(DIGEST_B, [LOCAL_AGY, REMOTE_CLAUDE]))
      .mockRejectedValueOnce({
        code: 'CONFIRM_DIGEST_MISMATCH',
        message: 'Placement scope or targets changed',
        retryable: false,
        detail: { reason: 'placement_confirm', diagnostic: 'scope_or_targets_changed', targets: [REMOTE_CLAUDE] },
      });
    const { gate } = await sendAndOpenGate();

    const pending = within(gate).getByTestId('placement-targets');
    expect(pending.textContent).toContain(PLACEMENT_TARGETS_COPY.pending);
    expect(listText(pending)).toEqual([AGY_LABEL]);
    expect(gate.querySelector('[title*="gemini-3-pro"]')).toBeNull();

    // 携票重发 → 新挑战：本次 / 上一次并列，新增项标注
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(screen.getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_B));
    const reopened = gateNamed(SEND_GATE);
    const next = within(reopened).getByTestId('placement-targets');
    const last = within(reopened).getByTestId('placement-targets-last');
    expect(next.textContent).toContain(PLACEMENT_TARGETS_COPY.next);
    expect(listText(next)).toEqual([AGY_LABEL, `${CLAUDE_LABEL}（${PLACEMENT_TARGETS_COPY.added}）`]);
    expect(last.textContent).toContain(PLACEMENT_TARGETS_COPY.last);
    expect(listText(last)).toEqual([AGY_LABEL]);

    // 携票重发 → 失效且回报当前目标：确认时 / 服务端当前并列，已不在范围的项标注
    fireEvent.click(within(reopened).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(screen.getByTestId('confirm-gate-invalidated')).toBeTruthy());
    const invalid = gateNamed(SEND_GATE);
    const confirmed = within(invalid).getByTestId('placement-targets-confirmed');
    const current = within(invalid).getByTestId('placement-targets-current');
    expect(confirmed.textContent).toContain(PLACEMENT_TARGETS_COPY.confirmed);
    expect(listText(confirmed)).toEqual([`${AGY_LABEL}（${PLACEMENT_TARGETS_COPY.removed}）`, CLAUDE_LABEL]);
    expect(current.textContent).toContain(PLACEMENT_TARGETS_COPY.current);
    expect(listText(current)).toEqual([CLAUDE_LABEL]);
    expect(invalid.textContent).not.toMatch(/CONFIRM_DIGEST_MISMATCH|scope_or_targets_changed|ruleId/);
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(3);
  });

  it('R2 · 仅厂商不同（工具 / 模型 / 设备都相同）：标签显示厂商，且按厂商区分差异（新增 / 已不在本次范围逐项标注）', async () => {
    const VERTEX_AGY = { ...LOCAL_AGY, ruleId: 'r-3', provider: 'vertex', digest: 'd3' };
    fake.ipc.runStart
      .mockRejectedValueOnce(challengeWith(DIGEST_A, [LOCAL_AGY]))
      .mockRejectedValueOnce(challengeWith(DIGEST_B, [VERTEX_AGY]));
    const { gate } = await sendAndOpenGate();
    expect(listText(within(gate).getByTestId('placement-targets'))).toEqual([AGY_LABEL]);

    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(screen.getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_B));
    const reopened = gateNamed(SEND_GATE);
    expect(listText(within(reopened).getByTestId('placement-targets'))).toEqual([
      `本机 · agy · 厂商 vertex · 模型 gemini-3-pro（${PLACEMENT_TARGETS_COPY.added}）`,
    ]);
    expect(listText(within(reopened).getByTestId('placement-targets-last'))).toEqual([
      `${AGY_LABEL}（${PLACEMENT_TARGETS_COPY.removed}）`,
    ]);
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);
  });

  it('R2 · 失效回报显式空目标（targets: []）：明示「服务端当前目标：已全部移出本次范围」，确认时的每一项都标注已不在本次范围', async () => {
    fake.ipc.runStart
      .mockRejectedValueOnce(challengeWith(DIGEST_A, [LOCAL_AGY, REMOTE_CLAUDE]))
      .mockRejectedValueOnce({
        code: 'CONFIRM_DIGEST_MISMATCH',
        message: 'Placement scope or targets changed',
        retryable: false,
        detail: { reason: 'placement_confirm', diagnostic: 'scope_or_targets_changed', targets: [] },
      });
    const { gate } = await sendAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() => expect(screen.getByTestId('confirm-gate-invalidated')).toBeTruthy());
    const invalid = gateNamed(SEND_GATE);
    expect(within(invalid).getByTestId('placement-targets-current-none').textContent).toBe(PLACEMENT_TARGETS_COPY.currentNone);
    expect(PLACEMENT_TARGETS_COPY.currentNone).toBe('服务端当前目标：已全部移出本次范围');
    expect(within(invalid).queryByTestId('placement-targets-current')).toBeNull();
    expect(listText(within(invalid).getByTestId('placement-targets-confirmed'))).toEqual([
      `${AGY_LABEL}（${PLACEMENT_TARGETS_COPY.removed}）`,
      `${CLAUDE_LABEL}（${PLACEMENT_TARGETS_COPY.removed}）`,
    ]);
    const phase = useComposerStore.getState().placement?.state.phase;
    expect(phase?.kind === 'invalidated' ? phase.current : 'n/a').toEqual([]);
    await settle();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);
  });

  it('R2 · 失效未回报目标（无 targets 字段）：不显示「服务端当前」任何一栏，确认时的目标不做标注', async () => {
    fake.ipc.runStart
      .mockRejectedValueOnce(challengeWith(DIGEST_A, [LOCAL_AGY]))
      .mockRejectedValueOnce(placementMismatch('scope_or_targets_changed'));
    const { gate } = await sendAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() => expect(screen.getByTestId('confirm-gate-invalidated')).toBeTruthy());
    const invalid = gateNamed(SEND_GATE);
    expect(within(invalid).queryByTestId('placement-targets-current-none')).toBeNull();
    expect(within(invalid).queryByTestId('placement-targets-current')).toBeNull();
    expect(listText(within(invalid).getByTestId('placement-targets-confirmed'))).toEqual([AGY_LABEL]);
  });
});

/* ───────────────────────── R2 · M07（DEC-03）：编排预检的写隔离与启动 / 服务端实际生效值一致 ───────────────────────── */

describe('编排预检 · 写隔离参数（M07 · DEC-03）', () => {
  /** 与 Composer.passPreflight 的编排分支同一构造。 */
  const orchestrationReq = (execution: 'plan_only' | 'sandbox', workflowId?: string): PreflightReq =>
    orchestrationPreflightRequest('p-1', execution, writeIsolationFor(workflowId, execution), workflowId);

  const execNode = (writePermission: WriteScope): WorkflowNode => ({
    id: 'exec',
    label: '执行',
    kind: 'execute',
    slot: null,
    writePermission,
    promptTemplate: '',
    binding: null,
    x: 0,
    y: 0,
  });

  /** 已保存的模板快照（directWriteFor 按它判定是否确实需要写入，与 dag_runtime.rs 一致）：缺省含允许修改代码的执行节点。 */
  const workflowTemplate = (id: string, patch: Partial<WorkflowTemplateSpec> = {}): WorkflowTemplateSpec => ({
    id,
    name: id,
    description: '',
    builtin: false,
    dispatcher: { enabled: true, summaryModel: null, effort: null },
    nodes: [execNode('sandbox_write')],
    edges: [],
    gates: [],
    isolation: { execution: 'sandbox', writeIsolation: 'git_worktree' },
    updatedAt: 0,
    ...patch,
  });

  beforeEach(() => {
    resetWriteIsolationStore();
    resetWorkflowsStore();
    useWriteIsolationStore.setState({ writeIsolation: 'git_worktree' });
    useWorkflowsStore.setState({ workflows: [workflowTemplate('wf-direct'), workflowTemplate('wf-custom')] });
  });

  afterEach(() => {
    resetWriteIsolationStore();
    resetWorkflowsStore();
    directWriteWorkflows.clear();
  });

  it('R3 · M07：直写模板的已保存快照不再需要写入（执行节点全改只读 / 模板仅规划）：预检不再携带 write_lock（写隔离为 null）', () => {
    directWriteWorkflows.add('wf-direct');
    for (const template of [
      workflowTemplate('wf-direct', { nodes: [execNode('read_only')] }),
      workflowTemplate('wf-direct', { isolation: { execution: 'plan_only', writeIsolation: 'write_lock' } }),
    ]) {
      useWorkflowsStore.setState({ workflows: [template] });
      expect(orchestrationReq('sandbox', 'wf-direct')).toEqual({
        projectId: 'p-1',
        executionMode: 'sandbox',
        writeIsolation: null,
        workflowId: 'wf-direct',
      });
    }
  });

  it('直写模板 + 沙箱执行：预检携带 write_lock（服务端 direct 模式强制写锁），不受全局 git_worktree 影响', () => {
    directWriteWorkflows.add('wf-direct');
    expect(orchestrationReq('sandbox', 'wf-direct')).toEqual({
      projectId: 'p-1',
      executionMode: 'sandbox',
      writeIsolation: 'write_lock',
      workflowId: 'wf-direct',
    });
  });

  it('只出计划（plan_only）：直写模板也不按直写处理，写隔离为 null', () => {
    directWriteWorkflows.add('wf-direct');
    expect(orchestrationReq('plan_only', 'wf-direct')).toEqual({
      projectId: 'p-1',
      executionMode: 'plan_only',
      writeIsolation: null,
      workflowId: 'wf-direct',
    });
  });

  it('普通自定义模板：不以全局写隔离覆盖模板自身设置（写隔离为 null，由服务端按模板取值）', () => {
    expect(orchestrationReq('sandbox', 'wf-custom')).toEqual({
      projectId: 'p-1',
      executionMode: 'sandbox',
      writeIsolation: null,
      workflowId: 'wf-custom',
    });
  });

  it('内置模板（不带 workflowId）：沿用全局写隔离设置', () => {
    expect(orchestrationReq('sandbox')).toEqual({ projectId: 'p-1', executionMode: 'sandbox', writeIsolation: 'git_worktree' });
    useWriteIsolationStore.setState({ writeIsolation: 'write_lock' });
    expect(orchestrationReq('sandbox').writeIsolation).toBe('write_lock');
  });
});
