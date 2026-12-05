import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeStatus, Project, RemoteTaskSummary } from '../../../ipc/types';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { resetProbeStore } from '../../../state/nodes';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { BridgeTaskPanel } from '../../chat/BridgeTaskPanel';
import { BridgeRoutePanel } from '../BridgeRoutePanel';
import { ComputePoolTab } from '../ComputePoolTab';

// V1.2：远端任务面板与路由面板只调用中立 remote_* 命令（{ transportId, req }），不再直接调用 bridge_* 迁移命令
const { ipc } = vi.hoisted(() => ({
  ipc: {
    remoteTaskInspect: vi.fn(),
    remoteTaskDiff: vi.fn(),
    remoteTaskReview: vi.fn(),
    remoteTaskMerge: vi.fn(),
    remoteRoutePreview: vi.fn(),
    remoteLegacySyncPause: vi.fn(),
    bridgeTaskInspect: vi.fn(),
    bridgeTaskDiff: vi.fn(),
    bridgeTaskReview: vi.fn(),
    bridgeTaskMerge: vi.fn(),
    bridgeRoutePreview: vi.fn(),
    bridgeLegacySyncPause: vi.fn(),
    pluginList: vi.fn(),
    cliProbe: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
  },
}));
vi.mock('../../../ipc/client', () => ({ ipc }));

const T = 'mac-bridge';
const project = (id: string, bridgeProjectId: string): Project => ({
  id,
  bridgeProjectId,
  name: id,
  rootPath: 'D:\\fixture',
  sortOrder: 0,
  createdAt: 1,
  uiCollapsed: false,
});
const node = (id: string, fields: Partial<NodeStatus> = {}): NodeStatus => ({
  id,
  display: id,
  runner: 'mac-bridge',
  enabled: true,
  online: true,
  agents: ['claude'],
  providers: ['anthropic'],
  runningSpans: 0,
  maxConcurrent: 2,
  lastProbeAt: 1,
  detail: null,
  ...fields,
});
const summary: RemoteTaskSummary = {
  taskId: 't-owned',
  state: 'review',
  threadId: 'th-owned',
  nodeId: 'mac-2',
  outcome: 'succeeded',
  diagnosticCode: null,
  reportStatus: 'succeeded',
  reportMessage: null,
};

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

function expectNoLegacyCalls(): void {
  for (const legacy of [
    ipc.bridgeTaskInspect,
    ipc.bridgeTaskDiff,
    ipc.bridgeTaskReview,
    ipc.bridgeTaskMerge,
    ipc.bridgeRoutePreview,
    ipc.bridgeLegacySyncPause,
  ]) {
    expect(legacy).not.toHaveBeenCalled();
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  useWorkspaceStore.setState({
    projects: [project('first', 'p-first'), project('second', 'p-second')],
    activeProjectId: 'first',
  });
  ipc.pluginList.mockResolvedValue([]);
  ipc.remoteTaskInspect.mockResolvedValue({
    task: summary,
    verification: { valid: true },
    recentEvents: [{ type: 'tool_use', ts: '2026-11-30T02:00:00Z', data: { name: 'Read' } }],
    eventsHasMore: true,
  });
  ipc.remoteTaskDiff.mockResolvedValue({
    stat: '1 file changed',
    patch: '+sample\n' + 'x'.repeat(30000) + 'outside-limit',
    truncated: true,
    nextOffset: 30_000,
    previewLimit: 30_000,
  });
});

afterEach(() => {
  cleanup();
  resetCliStatusStore();
  resetProbeStore();
  resetWorkspaceStore();
});

describe('M3 Bridge controls (neutral remote IPC)', () => {
  it.each(['检查远端任务', '查看远端差异'])('confirms merge after %s without exposing CLI flags', async (readAction) => {
    ipc.remoteTaskMerge
      .mockRejectedValueOnce({ code: 'BRIDGE_CONFIRM_REQUIRED', message: '旧桥接错误 --confirm', retryable: false })
      .mockResolvedValueOnce({ ...summary, state: 'done' });
    const { container } = render(<BridgeTaskPanel taskId="t-owned" allowReview={false} />);
    expect(screen.queryByRole('button', { name: '确认合入远端成果…' })).toBeNull();
    click(readAction);
    const merge = await screen.findByRole('button', { name: '确认合入远端成果…' });
    fireEvent.click(merge);
    let dialog = screen.getByRole('alertdialog', { name: /合入远端成果.*t-owned/ });
    expect(dialog.textContent).toContain('合入其目标分支');
    expect(ipc.remoteTaskMerge).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(ipc.remoteTaskMerge).not.toHaveBeenCalled();
    click('确认合入远端成果…');
    click('确认合入远端成果');
    await screen.findByText('BRIDGE_CONFIRM_REQUIRED');
    expect(ipc.remoteTaskMerge).toHaveBeenCalledExactlyOnceWith({
      transportId: T,
      req: { taskId: 't-owned', confirmed: true },
    });
    expect(container.innerHTML).not.toMatch(/--confirm/i);
    click('确认合入远端成果…');
    dialog = screen.getByRole('alertdialog', { name: /合入远端成果.*t-owned/ });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认合入远端成果' }));
    expect((await screen.findByText(/远端合入回执/)).textContent).toContain('t-owned · done');
    expect(screen.queryByRole('button', { name: '确认合入远端成果…' })).toBeNull();
    expectNoLegacyCalls();
  });

  it('inspects thread verification and displays a bounded read-only diff', async () => {
    render(<BridgeTaskPanel taskId="t-owned" />);
    expect(ipc.remoteTaskInspect).not.toHaveBeenCalled();
    click('检查远端任务');
    await screen.findByText(/"valid": true/);
    expect(ipc.remoteTaskInspect).toHaveBeenCalledWith({ transportId: T, req: { taskId: 't-owned' } });
    expect(screen.getByRole('list', { name: '远端线程最近事件' }).textContent).toContain(
      'tool_use · Read',
    );
    expect(screen.getByText('还有未展示的远端事件。')).toBeTruthy();
    click('查看远端差异');
    await screen.findByText('1 file changed');
    expect(ipc.remoteTaskDiff).toHaveBeenCalledWith({ transportId: T, req: { taskId: 't-owned' } });
    expect(screen.getByText(/预览已截断/).textContent).not.toContain('outside-limit');
    expect(ipc.remoteTaskReview).not.toHaveBeenCalled();
    expectNoLegacyCalls();
  });

  it.each([
    ['批准评审', 'approve'],
    ['退回修改', 'return'],
    ['拒绝', 'reject'],
  ])('requires an explicit second step for %s', async (label, decision) => {
    ipc.remoteTaskReview.mockResolvedValue({ ...summary, state: 'updated' });
    render(<BridgeTaskPanel taskId="t-owned" />);
    click('检查远端任务');
    await screen.findByRole('button', { name: label });
    click(label);
    expect(screen.getByRole('alertdialog', { name: new RegExp(label) }).textContent).toContain('t-owned');
    expect(ipc.remoteTaskReview).not.toHaveBeenCalled();
    click('取消');
    expect(ipc.remoteTaskReview).not.toHaveBeenCalled();
    click(label);
    fireEvent.change(screen.getByRole('textbox', { name: '理由（可选）' }), {
      target: { value: ' 请核对说明 ' },
    });
    for (const button of screen.getAllByRole('button')) {
      expect(
        `${button.textContent} ${button.getAttribute('aria-label')} ${button.className}`,
      ).not.toMatch(/--confirm|tasks merge/i);
    }
    click(`确认${label}`);
    await screen.findByText(/远端评审已提交/);
    expect(ipc.remoteTaskReview).toHaveBeenCalledExactlyOnceWith({
      transportId: T,
      req: {
        taskId: 't-owned',
        decision,
        reason: '请核对说明',
        confirmed: true,
      },
    });
    expectNoLegacyCalls();
  });

  it('previews the selected mapped project and disarms pause when the project changes', async () => {
    ipc.remoteRoutePreview.mockResolvedValue({
      selectedNodeId: 'mac-2',
      selectedAgent: 'claude',
      reason: 'ready',
      candidates: [
        {
          nodeId: 'mac-1',
          agent: 'claude',
          eligible: false,
          reasons: ['ORCA_NOT_READY'],
          activeSessions: 0,
          effectiveMaxSessions: null,
        },
        {
          nodeId: 'mac-2',
          agent: 'claude',
          eligible: true,
          reasons: [],
          activeSessions: 1,
          effectiveMaxSessions: 2,
        },
      ],
    });
    ipc.remoteLegacySyncPause.mockResolvedValue(undefined);
    render(<BridgeRoutePanel nodes={[node('mac-1'), node('mac-2')]} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Agent' }), {
      target: { value: 'claude' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: '远端节点' }), {
      target: { value: 'mac-2' },
    });
    click('预览路由');
    const result = await screen.findByRole('table', { name: '路由候选节点' });
    expect(ipc.remoteRoutePreview).toHaveBeenCalledExactlyOnceWith({
      transportId: T,
      req: { projectId: 'p-first', agent: 'claude', node: 'mac-2' },
    });
    expect(within(result).getByText('ORCA_NOT_READY')).toBeTruthy();
    expect(within(result).getByText('1 / 2')).toBeTruthy();
    expect(within(result).getByText('未记录')).toBeTruthy();

    click('暂停旧同步');
    expect(screen.getByRole('alertdialog', { name: /p-first/ })).toBeTruthy();
    expect(ipc.remoteLegacySyncPause).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('combobox', { name: '项目' }), {
      target: { value: 'second' },
    });
    expect(screen.queryByRole('button', { name: '确认暂停旧同步' })).toBeNull();
    click('暂停旧同步');
    expect(screen.getByRole('alertdialog', { name: /p-second/ })).toBeTruthy();
    click('确认暂停旧同步');
    await screen.findByText(/已暂停项目/);
    expect(ipc.remoteLegacySyncPause).toHaveBeenCalledExactlyOnceWith({
      transportId: T,
      req: { projectId: 'p-second', confirmed: true },
    });
    expectNoLegacyCalls();
  });

  it('shows both node limits and actionable recovery from node or probe authentication failures', async () => {
    const nodes = [
      node('mac-1', { online: false, maxConcurrent: 3, detail: 'BRIDGE_AUTH_FAILED' }),
      node('mac-2'),
    ];
    useCliStatusStore.setState({ nodes });
    render(<ComputePoolTab />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('重新登录远端桥接服务');
    expect(alert.textContent).not.toMatch(/sync-console|mac-bridge/);
    const table = screen.getByRole('table', { name: '算力节点列表' });
    expect(table.querySelector('[data-node="mac-1"]')?.textContent).toContain('3');
    expect(table.querySelector('[data-node="mac-2"]')?.textContent).toContain('2');
    ipc.cliProbe.mockResolvedValueOnce([
      { executable: 'mac-bridge', ok: false, errorCode: 'BRIDGE_AUTH_FAILED' },
    ]);
    ipc.nodeStatus.mockResolvedValueOnce([node('mac-1'), node('mac-2')]);
    ipc.cliStatus.mockResolvedValueOnce([]);
    click('免费体检');
    await waitFor(() => expect(useCliStatusStore.getState().nodes?.[0].detail).toBeNull());
    expect(screen.getByRole('alert').textContent).toContain('CSRF');
  });
});
