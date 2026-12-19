/**
 * V1.2 · 可选扩展插件（plugin_list）展示与中立 remote_* IPC 调用。
 *
 * - PluginsStatusPanel：已加载 / 未安装（缺失降级）/ 加载失败（降级，不报错卡）/ 读取失败（静默不渲染）；
 *   ComputePoolTab 以 React.lazy 按需加载该面板。
 * - IsoRefsTab / RemoteJobPanel / RemoteRoutePanel：只调用中立 remote_*，请求形如 { transportId, req }，
 *   transportId 取活跃远端通道 / span.runner / 节点 runner，缺省为迁移期的缺省远端通道（旧迁移命令已从客户端移除）。
 * - 界面不出现工程内部标识：命令名、插件内部类名、缺省通道 ID（只经 DEFAULT_REMOTE_TRANSPORT 常量引用）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录，G0）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasSnapshot, NodeStatus, PluginStatusView, Project } from '../../../ipc/types';
import { resetAliasesStore, useAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { resetProbeStore } from '../../../state/nodes';
import {
  NO_REMOTE_PLUGIN_NOTE,
  normalizePlugins,
  pluginLabel,
  summarizePlugins,
} from '../../../state/plugins';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { DEFAULT_REMOTE_TRANSPORT, activeRemoteTransport, transportOf } from '../../../state/remoteTransport';
import { RemoteJobPanel } from '../../chat/RemoteJobPanel';
import { ComputePoolTab } from '../ComputePoolTab';
import { IsoRefsTab } from '../IsoRefsTab';
import { PluginsStatusPanel } from '../PluginsStatusPanel';
import { RemoteRoutePanel } from '../RemoteRoutePanel';

const { ipc } = vi.hoisted(() => ({
  ipc: {
    pluginList: vi.fn(),
    remoteIsoGc: vi.fn(),
    remoteJobDiscard: vi.fn(),
    remoteJobCancel: vi.fn(),
    remoteJobInspect: vi.fn(),
    remoteJobDiff: vi.fn(),
    remoteJobReview: vi.fn(),
    remoteJobMerge: vi.fn(),
    remoteRoutePreview: vi.fn(),
    cliProbe: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    driverList: vi.fn(),
  },
}));
vi.mock('../../../ipc/client', () => ({ ipc }));

vi.setConfig({ testTimeout: 15_000 });

/** 迁移期的缺省远端通道（只经常量引用）。 */
const CHANNEL = DEFAULT_REMOTE_TRANSPORT;
/** 缺省通道插件的内部类名（只用于验证界面不展示它）。 */
const INTERNAL_PLUGIN_NAME = 'RemoteChannelCliRunner';

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 界面文案中不得出现的工程内部标识。 */
const INTERNAL = new RegExp(
  ['plugin_list', 'remote_job', 'remote_iso', 'remote_route', 'CliRunner', escapeRe(CHANNEL), '\\bM[0-9]\\b'].join('|'),
);

function plugin(patch: Partial<PluginStatusView> & Pick<PluginStatusView, 'id'>): PluginStatusView {
  return {
    name: patch.id,
    state: 'loaded',
    transports: [patch.id],
    capabilities: { invoke: true, abort: true, remoteJobs: ['inspect', 'diff'] },
    detail: null,
    ...patch,
  };
}

const project = (id: string, remoteProjectId: string | null): Project => ({
  id,
  remoteProjectId,
  name: id,
  rootPath: 'D:\\fixture',
  sortOrder: 0,
  createdAt: 1,
  uiCollapsed: false,
});

const node = (id: string, runner: string): NodeStatus => ({
  id,
  display: id,
  runner,
  enabled: true,
  online: true,
  agents: ['claude'],
  providers: ['anthropic'],
  runningSpans: 0,
  maxConcurrent: 2,
  lastProbeAt: 1,
  detail: null,
});

/** 中立 remote_*、插件状态与体检之外的任何 IPC 调用次数（应恒为 0）。 */
function legacyCalls(): number {
  return Object.entries(ipc)
    .filter(([name]) => !/^(remote|pluginList$|cliProbe$|cliStatus$|nodeStatus$|driverList$)/.test(name))
    .reduce((sum, [, fn]) => sum + fn.mock.calls.length, 0);
}

async function panel(): Promise<HTMLElement> {
  const table = await screen.findByRole('table', { name: '可选扩展插件状态' });
  return table.closest('section') as HTMLElement;
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAliasesStore();
  resetCliStatusStore();
  resetProbeStore();
  resetWorkspaceStore();
});

afterEach(() => {
  cleanup();
  resetAliasesStore();
  resetWorkspaceStore();
});

/* ───────────────────────── 纯函数 ───────────────────────── */

describe('state/plugins · state/remoteTransport', () => {
  it('归一化与降级判定：无已加载插件或缺省远端通道未安装 → degraded；未知状态按加载失败处理', () => {
    expect(summarizePlugins([plugin({ id: CHANNEL })])).toMatchObject({ loaded: 1, degraded: false });
    expect(summarizePlugins([plugin({ id: CHANNEL, state: 'not-installed' }), plugin({ id: 'linux-ssh' })]))
      .toMatchObject({ loaded: 1, degraded: true });
    expect(summarizePlugins([])).toMatchObject({ loaded: 0, degraded: true });
    expect(summarizePlugins(null)).toMatchObject({ plugins: [], degraded: true });
    expect(normalizePlugins([{ id: 'x', state: 'weird' }, { name: 'no-id' }, 'junk'])).toEqual([
      {
        id: 'x', name: 'x', state: 'failed', transports: [],
        capabilities: { invoke: false, abort: false, remoteJobs: [] }, detail: null,
      },
    ]);
  });

  it('插件标签：缺省远端通道（按 ID 或声明的传输）统一显示「远端桥接」，其余显示插件名', () => {
    expect(pluginLabel(plugin({ id: CHANNEL, name: INTERNAL_PLUGIN_NAME }))).toBe('远端桥接');
    expect(pluginLabel(plugin({ id: 'remote-pack', name: INTERNAL_PLUGIN_NAME, transports: [CHANNEL] }))).toBe('远端桥接');
    expect(pluginLabel(plugin({ id: 'linux-ssh', name: 'Linux SSH' }))).toBe('Linux SSH');
  });

  it('传输 ID：span / 节点 runner 优先；本机或缺失时回落缺省远端通道；活跃通道取第一个已启用的非本机 runner', () => {
    expect(transportOf('linux-ssh')).toBe('linux-ssh');
    expect(transportOf('local')).toBe(CHANNEL);
    expect(transportOf(null)).toBe(CHANNEL);
    expect(activeRemoteTransport(null)).toBe(CHANNEL);
    expect(activeRemoteTransport([
      { id: 'local', enabled: true },
      { id: CHANNEL, enabled: false },
      { id: 'linux-ssh', enabled: true },
    ])).toBe('linux-ssh');
  });
});

/* ───────────────────────── 可选扩展插件面板 ───────────────────────── */

describe('PluginsStatusPanel（plugin_list 展示与优雅降级）', () => {
  it('已加载：显示「已加载」，不显示降级提示，文案不含内部标识', async () => {
    ipc.pluginList.mockResolvedValue([plugin({ id: CHANNEL, name: INTERNAL_PLUGIN_NAME })]);
    render(<PluginsStatusPanel />);
    const section = await panel();
    expect(section.getAttribute('data-plugins')).toBe('ready');
    const row = section.querySelector(`tr[data-plugin="${CHANNEL}"]`) as HTMLElement;
    expect(row.getAttribute('data-plugin-state')).toBe('loaded');
    expect(within(row).getByText('已加载')).toBeTruthy();
    expect(within(row).getByText('远端桥接')).toBeTruthy();
    expect(within(section).queryByText(NO_REMOTE_PLUGIN_NOTE)).toBeNull();
    expect(section.textContent).toContain('已加载 1 / 1');
    expect(section.textContent).not.toMatch(INTERNAL);
    expect(ipc.pluginList).toHaveBeenCalledTimes(1);
  });

  it('缺失降级：远端插件未安装 → 「未安装」+ 自然中文提示；不使用 alert / 错误卡', async () => {
    ipc.pluginList.mockResolvedValue([
      plugin({ id: CHANNEL, state: 'not-installed', capabilities: { invoke: false, abort: false, remoteJobs: [] } }),
    ]);
    render(<PluginsStatusPanel />);
    const section = await panel();
    expect(section.getAttribute('data-plugins')).toBe('degraded');
    expect(within(section).getByText(NO_REMOTE_PLUGIN_NOTE)).toBeTruthy();
    expect(NO_REMOTE_PLUGIN_NOTE).toBe('未安装可选远端插件，您仍可正常使用本机 CLI 与后续跨端设备连接');
    expect(within(section).getByText('未安装')).toBeTruthy();
    expect(within(section).getByText('未安装，不影响本机 CLI')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(section.querySelector('[data-error-code], .pill-badge.err')).toBeNull();
    expect(section.textContent).not.toMatch(INTERNAL);
  });

  it('加载失败降级：显示「加载失败」（提示色而非错误色）与后端说明，并给出降级提示', async () => {
    ipc.pluginList.mockResolvedValue([
      plugin({ id: 'linux-ssh', name: 'Linux SSH', state: 'failed', detail: '签名校验未通过' }),
    ]);
    render(<PluginsStatusPanel />);
    const section = await panel();
    const row = section.querySelector('tr[data-plugin="linux-ssh"]') as HTMLElement;
    const badge = within(row).getByText('加载失败');
    expect(badge.className).toContain('warn');
    expect(badge.className).not.toContain('err');
    expect(within(row).getByText('签名校验未通过')).toBeTruthy();
    expect(within(section).getByText(NO_REMOTE_PLUGIN_NOTE)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('空列表（没有任何外部插件）：只显示降级提示；读取失败：静默不渲染', async () => {
    ipc.pluginList.mockResolvedValue([]);
    const { unmount } = render(<PluginsStatusPanel />);
    expect(await screen.findByText(NO_REMOTE_PLUGIN_NOTE)).toBeTruthy();
    expect(screen.queryByRole('table', { name: '可选扩展插件状态' })).toBeNull();
    unmount();

    ipc.pluginList.mockRejectedValue({ code: 'NOT_IMPLEMENTED', message: 'old backend', retryable: false });
    const { container } = render(<PluginsStatusPanel />);
    await waitFor(() => expect(ipc.pluginList).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.innerHTML).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('ComputePoolTab 按需（React.lazy）加载插件面板；无插件时本机内容照常显示', async () => {
    ipc.pluginList.mockResolvedValue([plugin({ id: CHANNEL, state: 'not-installed' })]);
    ipc.driverList.mockResolvedValue([]);
    render(<ComputePoolTab />);
    // 同步渲染的本机内容不等待插件面板
    expect(screen.getByRole('button', { name: '免费体检' })).toBeTruthy();
    expect(screen.queryByRole('table', { name: '可选扩展插件状态' })).toBeNull();
    const section = await panel();
    expect(section.getAttribute('data-plugins')).toBe('degraded');
    expect(within(section).getByText(NO_REMOTE_PLUGIN_NOTE)).toBeTruthy();
    expect(section.querySelector('[role="alert"]')).toBeNull();
    expect(section.contains(screen.getByRole('button', { name: '免费体检' }))).toBe(false);
  });
});

/* ───────────────────────── 中立 remote_* 调用 ───────────────────────── */

describe('业务组件只调用中立 remote_* IPC', () => {
  it('IsoRefsTab：盘点 remote_iso_gc({ transportId: 活跃远端通道, req })；缺省回落缺省远端通道', async () => {
    ipc.remoteIsoGc.mockResolvedValue({ scannedProjects: 1, deleted: [], kept: [], legacy: [], errors: [] });
    useAliasesStore.setState({
      snapshot: {
        runners: [
          { id: 'local', display: 'local', enabled: true },
          { id: 'linux-ssh', display: 'Linux SSH', enabled: true },
        ],
      } as unknown as AliasSnapshot,
    });
    const { unmount } = render(<IsoRefsTab />);
    await screen.findByText(/扫描 1 个项目/);
    expect(ipc.remoteIsoGc).toHaveBeenCalledExactlyOnceWith({ transportId: 'linux-ssh', req: { dryRun: true } });
    unmount();

    resetAliasesStore();
    render(<IsoRefsTab />);
    await waitFor(() => expect(ipc.remoteIsoGc).toHaveBeenCalledTimes(2));
    expect(ipc.remoteIsoGc).toHaveBeenLastCalledWith({ transportId: CHANNEL, req: { dryRun: true } });
    expect(legacyCalls()).toBe(0);
  });

  it('RemoteJobPanel：transportId = span.runner；检查 / 差异都以 { transportId, req } 调用', async () => {
    ipc.remoteJobInspect.mockResolvedValue({
      task: {
        taskId: 't-1', state: 'running', threadId: null, nodeId: 'box-1', outcome: null,
        diagnosticCode: null, reportStatus: null, reportMessage: null,
      },
      verification: null,
      recentEvents: [],
      eventsHasMore: false,
    });
    ipc.remoteJobDiff.mockResolvedValue({ stat: '0 files', patch: '', truncated: false, nextOffset: null, previewLimit: 1 });
    render(<RemoteJobPanel taskId="t-1" transportId="linux-ssh" />);
    fireEvent.click(screen.getByRole('button', { name: '检查远端任务' }));
    await screen.findByText(/远端状态/);
    expect(ipc.remoteJobInspect).toHaveBeenCalledExactlyOnceWith({ transportId: 'linux-ssh', req: { taskId: 't-1' } });
    fireEvent.click(screen.getByRole('button', { name: '查看远端差异' }));
    await screen.findByText('0 files');
    expect(ipc.remoteJobDiff).toHaveBeenCalledExactlyOnceWith({ transportId: 'linux-ssh', req: { taskId: 't-1' } });
    expect(legacyCalls()).toBe(0);
  });

  it('RemoteRoutePanel：transportId 取节点 runner；节点标中立的传输方式；界面不出现内部标识', async () => {
    useWorkspaceStore.setState({ projects: [project('first', 'p-first')], activeProjectId: 'first' });
    ipc.remoteRoutePreview.mockResolvedValue({ selectedNodeId: null, selectedAgent: null, reason: null, candidates: [] });
    const { container } = render(
      <RemoteRoutePanel nodes={[node('workstation', 'local'), node('box-1', 'linux-ssh'), node('relay-1', CHANNEL)]} />,
    );
    const region = screen.getByRole('region', { name: '远端路由预览' });
    expect(region.getAttribute('data-remote-nodes')).toBe('2');
    const nodeSelect = within(region).getByRole('combobox', { name: /远端节点/ });
    expect(within(nodeSelect).getAllByRole('option').map((option) => option.textContent)).toEqual([
      '自动',
      'box-1（扩展通道）',
      'relay-1（SSH）',
    ]);

    fireEvent.click(screen.getByRole('button', { name: '预览路由' }));
    await screen.findByText('没有候选节点。');
    expect(ipc.remoteRoutePreview).toHaveBeenCalledExactlyOnceWith({ transportId: 'linux-ssh', req: { projectId: 'p-first' } });

    fireEvent.change(nodeSelect, { target: { value: 'relay-1' } });
    fireEvent.click(screen.getByRole('button', { name: '预览路由' }));
    await waitFor(() => expect(ipc.remoteRoutePreview).toHaveBeenCalledTimes(2));
    expect(ipc.remoteRoutePreview).toHaveBeenLastCalledWith({ transportId: CHANNEL, req: { projectId: 'p-first', node: 'relay-1' } });

    expect(container.textContent).not.toMatch(INTERNAL);
    expect(legacyCalls()).toBe(0);
  });

  it('RemoteRoutePanel 空态：没有远端节点 / 项目未关联远端项目 ID 时给出提示，不发起任何调用', () => {
    useWorkspaceStore.setState({ projects: [project('first', 'p-first')], activeProjectId: 'first' });
    const { unmount } = render(<RemoteRoutePanel nodes={[node('workstation', 'local')]} />);
    const region = screen.getByRole('region', { name: '远端路由预览' });
    expect(region.getAttribute('data-remote-nodes')).toBe('0');
    expect(within(region).getByText('未配置任何远端节点：添加 SSH 或局域网设备后即可预览路由。')).toBeTruthy();
    expect(within(region).queryByRole('button', { name: '预览路由' })).toBeNull();
    unmount();

    useWorkspaceStore.setState({ projects: [project('plain', null)], activeProjectId: 'plain' });
    render(<RemoteRoutePanel nodes={[node('box-1', 'ssh')]} />);
    expect(screen.getByText('此项目尚未关联远端项目 ID。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '预览路由' })).toBeNull();
    expect(ipc.remoteRoutePreview).not.toHaveBeenCalled();
  });
});
