/**
 * V1.1 发送前静默预检与单点修复浮层测试：
 * - 纯函数：请求构造（快速直答带目标、只读；编排由后端按路由推导）、预检结果归一化（调用失败 = 继续发送）、
 *   每类问题的自然中文说明与行动按钮（不出现裸错误码）、去重；
 * - Composer：预检通过 → 零打扰直接 run_start；未通过 → 中止发送、保留草稿，在输入框上方显示修复浮层
 *   （按需加载），行动按钮直达「设备与模型 → 安全策略」等；「重新检查并发送」通过后发出并收起浮层；
 *   预检调用本身失败 → 照常发送（后端运行期仍会校验）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeStatus, PreflightIssue, PreflightReport, PreflightReq, Project, SessionSummary } from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetChatStore, useChatStore } from '../../../state/chat';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { resetComposerStore } from '../../../state/composer';
import { resetNodesNavStore, useNodesNavStore } from '../../../state/nodesNav';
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
import { Composer } from '../Composer';
import { PREFLIGHT_ACTION_LABEL, describePreflightIssue, preflightIssueCopies } from '../PreflightBanner';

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
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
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
  bridgeProjectId: 'arr-m1',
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
  id: 'local-win',
  display: 'Local Win',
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
  useToastStore.getState().clear();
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
});

describe('预检 · 纯函数', () => {
  it('请求构造：快速直答带实际目标且按只读处理；编排不带目标，携带执行方式与写隔离', () => {
    expect(directPreflightRequest('p-1', { driverId: 'agy', deviceId: null })).toEqual({
      projectId: 'p-1',
      targets: [{ driverId: 'agy', modelId: null, deviceId: null }],
      executionMode: 'plan_only',
    });
    expect(directPreflightRequest('p-1', { driverId: 'claude', deviceId: 'mac-1' }).targets).toEqual([
      { driverId: 'claude', modelId: null, deviceId: 'mac-1' },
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
    fake.ipc.preflightCheck.mockResolvedValueOnce(report([issue('policy', 'LOCAL_ANTHROPIC_FORBIDDEN', 'claude')]));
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
      [issue('policy', 'LOCAL_ANTHROPIC_FORBIDDEN', 'claude'), '去开启本机工具支持'],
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
      [issue('driver', 'EXECUTABLE_NOT_FOUND', 'agy'), issue('driver', 'EXECUTABLE_NOT_FOUND', 'agy'), issue('policy', 'LOCAL_ANTHROPIC_FORBIDDEN', 'claude')],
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
      report([issue('policy', 'LOCAL_ANTHROPIC_FORBIDDEN', 'claude'), issue('driver', 'EXECUTABLE_NOT_FOUND', 'agy')]),
    );
    renderComposer();
    const box = typeAndSend('需要本机 Claude');
    const banner = await screen.findByTestId('preflight-banner', undefined, CHUNK_WAIT);
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    expect(box.value).toBe('需要本机 Claude');
    expect(banner.getAttribute('data-issue-count')).toBe('2');
    expect(banner.textContent).toContain('本条消息暂未发出');
    expect(banner.textContent).not.toMatch(/LOCAL_ANTHROPIC_FORBIDDEN|EXECUTABLE_NOT_FOUND|preflight/);
    expect(within(banner).getByRole('button', { name: '打开设备与模型' })).toBeTruthy();

    fireEvent.click(within(banner).getByRole('button', { name: '去开启本机工具支持' }));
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
