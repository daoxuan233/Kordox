/**
 * M3 远端面板（m3-remote）：远端任务面板（RemoteJobPanel）与中立路由预览（RemoteRoutePanel）只调用中立 remote_*
 * 命令（{ transportId, req }），评审与合入都经 ConfirmGate 二次确认；界面不出现命令行确认参数，也不出现以旧传输
 * 前缀命名的类名。
 * RemoteRoutePanel 只列出远端节点（本机节点忽略），无远端节点 / 项目未关联远端项目 ID 时给出空态提示；
 * ComputePoolTab 对远端鉴权失败给出可操作的恢复提示。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录，G0）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_AUTH_RECOVERY } from '../../../ipc/errors';
import type { NodeStatus, Project, RemoteJobSummary } from '../../../ipc/types';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { resetProbeStore } from '../../../state/nodes';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { RemoteJobPanel } from '../../chat/RemoteJobPanel';
import { ComputePoolTab } from '../ComputePoolTab';
import { RemoteRoutePanel } from '../RemoteRoutePanel';

const { ipc } = vi.hoisted(() => ({
  ipc: {
    remoteJobInspect: vi.fn(),
    remoteJobDiff: vi.fn(),
    remoteJobReview: vi.fn(),
    remoteJobMerge: vi.fn(),
    remoteRoutePreview: vi.fn(),
    pluginList: vi.fn(),
    cliProbe: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
  },
}));
vi.mock('../../../ipc/client', () => ({ ipc }));

/** 夹具中的外部传输 ID（任意稳定字符串，等同 span.runner）。 */
const T = 'ssh-remote';
/**
 * 面板只使用中立的 remote-* 类名：DOM 中不得出现任何以旧传输前缀命名的类。按类名前缀整体匹配，
 * 不逐个列举历史组件的类名（新增的旧前缀类名同样会被拦下）。
 */
const LEGACY_CLASSES = '[class^="bridge-"], [class*=" bridge-"]';

const project = (id: string, remoteProjectId: string): Project => ({
  id,
  remoteProjectId: remoteProjectId,
  name: id,
  rootPath: 'D:\\fixture',
  sortOrder: 0,
  createdAt: 1,
  uiCollapsed: false,
});
const node = (id: string, fields: Partial<NodeStatus> = {}): NodeStatus => ({
  id,
  display: id,
  runner: T,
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
const summary: RemoteJobSummary = {
  taskId: 't-owned',
  state: 'review',
  threadId: 'th-owned',
  nodeId: 'node-b',
  outcome: 'succeeded',
  diagnosticCode: null,
  reportStatus: 'succeeded',
  reportMessage: null,
};

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.resetAllMocks();
  useWorkspaceStore.setState({
    projects: [project('first', 'p-first'), project('second', 'p-second')],
    activeProjectId: 'first',
  });
  ipc.pluginList.mockResolvedValue([]);
  ipc.remoteJobInspect.mockResolvedValue({
    task: summary,
    verification: { valid: true },
    recentEvents: [{ type: 'tool_use', ts: '2026-11-30T02:00:00Z', data: { name: 'Read' } }],
    eventsHasMore: true,
  });
  ipc.remoteJobDiff.mockResolvedValue({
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

describe('RemoteJobPanel · 中立远端任务 IPC', () => {
  it.each(['检查远端任务', '查看远端差异'])('%s 后经二次确认才合入，且不暴露命令行参数', async (readAction) => {
    ipc.remoteJobMerge
      .mockRejectedValueOnce({
        code: 'CONFIRMATION_REQUIRED', message: '需要确认 --confirm', retryable: false,
        detail: { reason: 'remote_redispatch', tier: 't2' },
      })
      .mockResolvedValueOnce({ ...summary, state: 'done' });
    const { container } = render(<RemoteJobPanel taskId="t-owned" transportId={T} allowReview={false} />);
    expect(container.querySelector('.remote-job-panel')?.getAttribute('data-transport')).toBe(T);
    expect(screen.queryByRole('button', { name: '确认合入远端成果…' })).toBeNull();
    click(readAction);
    const merge = await screen.findByRole('button', { name: '确认合入远端成果…' });
    fireEvent.click(merge);
    let dialog = screen.getByRole('alertdialog', { name: /合入远端成果.*t-owned/ });
    expect(dialog.textContent).toContain('合入其目标分支');
    expect(within(dialog).getByTestId('confirm-gate-risk').textContent).toContain('合入会直接改动目标分支');
    expect(ipc.remoteJobMerge).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(ipc.remoteJobMerge).not.toHaveBeenCalled();
    click('确认合入远端成果…');
    click('确认合入远端成果');
    await screen.findByText('CONFIRMATION_REQUIRED');
    expect(screen.getByRole('alert', { name: '远端任务需要人工确认' })).toBeTruthy();
    expect(ipc.remoteJobMerge).toHaveBeenCalledExactlyOnceWith({
      transportId: T,
      req: { taskId: 't-owned', confirmed: true },
    });
    expect(container.innerHTML).not.toMatch(/--confirm/i);
    click('确认合入远端成果…');
    dialog = screen.getByRole('alertdialog', { name: /合入远端成果.*t-owned/ });
    fireEvent.click(within(dialog).getByRole('button', { name: '确认合入远端成果' }));
    expect((await screen.findByText(/远端合入回执/)).textContent).toContain('t-owned · done');
    expect(screen.queryByRole('button', { name: '确认合入远端成果…' })).toBeNull();
    expect(container.querySelector(LEGACY_CLASSES)).toBeNull();
  });

  it('检查线程验证并以有界、只读方式展示差异', async () => {
    const { container } = render(<RemoteJobPanel taskId="t-owned" transportId={T} />);
    expect(ipc.remoteJobInspect).not.toHaveBeenCalled();
    click('检查远端任务');
    await screen.findByText(/"valid": true/);
    expect(ipc.remoteJobInspect).toHaveBeenCalledWith({ transportId: T, req: { taskId: 't-owned' } });
    expect(screen.getByTestId('remote-job-inspection').textContent).toContain('任务核验 · 只读');
    expect(screen.getByRole('list', { name: '远端线程最近事件' }).textContent).toContain('tool_use · Read');
    expect(screen.getByText('还有未展示的远端事件。')).toBeTruthy();
    click('查看远端差异');
    await screen.findByText('1 file changed');
    expect(ipc.remoteJobDiff).toHaveBeenCalledWith({ transportId: T, req: { taskId: 't-owned' } });
    expect(screen.getByText(/预览已截断/).textContent).not.toContain('outside-limit');
    expect(screen.getByText('远端补丁未完整返回，仅显示预览。')).toBeTruthy();
    expect(ipc.remoteJobReview).not.toHaveBeenCalled();
    expect(container.querySelector(LEGACY_CLASSES)).toBeNull();
  });

  it('读取失败时显示错误卡，按钮恢复可用', async () => {
    ipc.remoteJobInspect.mockRejectedValueOnce({ code: 'NOT_FOUND', message: '远端任务不存在', retryable: false });
    render(<RemoteJobPanel taskId="t-missing" transportId={T} />);
    click('检查远端任务');
    expect(await screen.findByText('NOT_FOUND')).toBeTruthy();
    expect((screen.getByRole('button', { name: '检查远端任务' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('remote-job-inspection')).toBeNull();
  });

  it.each([
    ['批准评审', 'approve'],
    ['退回修改', 'return'],
    ['拒绝', 'reject'],
  ])('「%s」必须经过显式的第二步确认', async (label, decision) => {
    ipc.remoteJobReview.mockResolvedValue({ ...summary, state: 'updated' });
    render(<RemoteJobPanel taskId="t-owned" transportId={T} />);
    click('检查远端任务');
    await screen.findByRole('button', { name: label });
    click(label);
    expect(screen.getByRole('alertdialog', { name: new RegExp(label) }).textContent).toContain('t-owned');
    expect(ipc.remoteJobReview).not.toHaveBeenCalled();
    click('取消');
    expect(ipc.remoteJobReview).not.toHaveBeenCalled();
    click(label);
    fireEvent.change(screen.getByRole('textbox', { name: '理由（可选）' }), {
      target: { value: ' 请核对说明 ' },
    });
    for (const button of screen.getAllByRole('button')) {
      expect(`${button.textContent} ${button.getAttribute('aria-label')} ${button.className}`).not.toMatch(
        /--confirm|tasks merge/i,
      );
    }
    click(`确认${label}`);
    await screen.findByText(/远端评审已提交/);
    expect(ipc.remoteJobReview).toHaveBeenCalledExactlyOnceWith({
      transportId: T,
      req: { taskId: 't-owned', decision, reason: '请核对说明', confirmed: true },
    });
  });

  it('评审理由按 UTF-8 字节计数；超过 2000 字节时禁用确认', async () => {
    render(<RemoteJobPanel taskId="t-owned" transportId={T} />);
    click('检查远端任务');
    await screen.findByRole('button', { name: '批准评审' });
    click('批准评审');
    const input = screen.getByRole('textbox', { name: '理由（可选）' });
    fireEvent.change(input, { target: { value: '中'.repeat(667) } });
    expect(screen.getByText(/2,001 \/ 2,000 字节/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '确认批准评审' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: '中'.repeat(666) } });
    expect((screen.getByRole('button', { name: '确认批准评审' }) as HTMLButtonElement).disabled).toBe(false);
    expect(ipc.remoteJobReview).not.toHaveBeenCalled();
  });

  it('远端状态不是「评审中」或关闭评审时不提供评审按钮', async () => {
    ipc.remoteJobInspect.mockResolvedValueOnce({
      task: { ...summary, state: 'running' },
      verification: null,
      recentEvents: [],
      eventsHasMore: false,
    });
    const { unmount } = render(<RemoteJobPanel taskId="t-owned" transportId={T} />);
    click('检查远端任务');
    await screen.findByText('没有已记录的事件。');
    expect(screen.queryByRole('group', { name: '远端评审' })).toBeNull();
    unmount();

    render(<RemoteJobPanel taskId="t-owned" transportId={T} allowReview={false} />);
    click('检查远端任务');
    await screen.findByText(/"valid": true/);
    expect(screen.queryByRole('group', { name: '远端评审' })).toBeNull();
  });
});

describe('RemoteRoutePanel · 中立路由预览', () => {
  it('只列出远端节点（本机节点忽略）；无远端节点时给出空态提示且不提供预览按钮', () => {
    const { unmount } = render(<RemoteRoutePanel nodes={[node('workstation', { runner: 'local' })]} />);
    const region = screen.getByRole('region', { name: '远端路由预览' });
    expect(region.getAttribute('data-remote-nodes')).toBe('0');
    expect(within(region).getByText('未配置任何远端节点：添加 SSH 或局域网设备后即可预览路由。')).toBeTruthy();
    expect(within(region).queryByRole('button', { name: '预览路由' })).toBeNull();
    unmount();

    render(<RemoteRoutePanel nodes={[node('workstation', { runner: 'local' }), node('node-a', { runner: 'ssh' }), node('node-b', { runner: 'lan' })]} />);
    expect(screen.getByRole('region', { name: '远端路由预览' }).getAttribute('data-remote-nodes')).toBe('2');
    const options = within(screen.getByRole('combobox', { name: /远端节点/ })).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['自动', 'node-a（SSH）', 'node-b（局域网）']);
    expect(ipc.remoteRoutePreview).not.toHaveBeenCalled();
  });

  it('项目未关联远端项目 ID / 没有项目时给出提示', () => {
    useWorkspaceStore.setState({ projects: [{ ...project('plain', 'x'), remoteProjectId: null }], activeProjectId: 'plain' });
    const { unmount } = render(<RemoteRoutePanel nodes={[node('node-a')]} />);
    expect(screen.getByText('此项目尚未关联远端项目 ID。')).toBeTruthy();
    unmount();
    useWorkspaceStore.setState({ projects: [], activeProjectId: null });
    render(<RemoteRoutePanel nodes={[node('node-a')]} />);
    expect(screen.getByText('没有已登记的项目。')).toBeTruthy();
    expect(ipc.remoteRoutePreview).not.toHaveBeenCalled();
  });

  it('预览所选的已关联项目', async () => {
    ipc.remoteRoutePreview.mockResolvedValue({
      selectedNodeId: 'node-b',
      selectedAgent: 'claude',
      reason: 'ready',
      candidates: [
        {
          nodeId: 'node-a',
          agent: 'claude',
          eligible: false,
          reasons: ['ORCA_NOT_READY'],
          activeSessions: 0,
          effectiveMaxSessions: null,
        },
        {
          nodeId: 'node-b',
          agent: 'claude',
          eligible: true,
          reasons: [],
          activeSessions: 1,
          effectiveMaxSessions: 2,
        },
      ],
    });
    render(<RemoteRoutePanel nodes={[node('node-a'), node('node-b')]} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Agent' }), {
      target: { value: 'claude' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: '远端节点' }), {
      target: { value: 'node-b' },
    });
    click('预览路由');
    const result = await screen.findByRole('table', { name: '路由候选节点' });
    expect(ipc.remoteRoutePreview).toHaveBeenCalledExactlyOnceWith({
      transportId: T,
      req: { projectId: 'p-first', agent: 'claude', node: 'node-b' },
    });
    expect(within(result).getByText('ORCA_NOT_READY')).toBeTruthy();
    expect(within(result).getByText('1 / 2')).toBeTruthy();
    expect(within(result).getByText('未记录')).toBeTruthy();
  });
});

describe('ComputePoolTab · 远端鉴权失败恢复', () => {
  it('显示节点并发上限，并对节点或体检鉴权失败给出可操作的恢复提示', async () => {
    const nodes = [node('node-a', { online: false, maxConcurrent: 3, detail: 'REMOTE_AUTH_FAILED' }), node('node-b')];
    useCliStatusStore.setState({ nodes });
    render(<ComputePoolTab />);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(REMOTE_AUTH_RECOVERY);
    expect(alert.textContent).toContain('请重新完成远端传输的登录并刷新会话凭据');
    const table = screen.getByRole('table', { name: '算力节点列表' });
    expect(table.querySelector('[data-node="node-a"]')?.textContent).toContain('3');
    expect(table.querySelector('[data-node="node-b"]')?.textContent).toContain('2');
    ipc.cliProbe.mockResolvedValueOnce([{ executable: T, ok: false, errorCode: 'REMOTE_AUTH_FAILED' }]);
    ipc.nodeStatus.mockResolvedValueOnce([node('node-a'), node('node-b')]);
    ipc.cliStatus.mockResolvedValueOnce([]);
    click('免费体检');
    await waitFor(() => expect(useCliStatusStore.getState().nodes?.[0].detail).toBeNull());
    // 节点状态已恢复，但体检结果仍报鉴权失败：恢复提示保持可见
    expect(screen.getByRole('alert').textContent).toContain(REMOTE_AUTH_RECOVERY);
  });
});
