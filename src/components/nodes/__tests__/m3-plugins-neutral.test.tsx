/**
 * V1.2 · 可选扩展插件（plugin_list）展示与中立 remote_* IPC 调用。
 *
 * - PluginsStatusPanel：已加载 / 未安装（缺失降级）/ 加载失败（降级，不报错卡）/ 读取失败（静默不渲染）；
 *   ComputePoolTab 以 React.lazy 按需加载该面板。
 * - IsoRefsTab / BridgeTaskPanel / BridgeRoutePanel：只调用中立 remote_*，请求形如 { transportId, req }，
 *   transportId 取活跃远端通道 / span.runner / 节点 runner，缺省为迁移期的缺省远端通道；不再直接调用 bridge_*。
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
import { activeRemoteTransport, transportOf } from '../../../state/remoteTransport';
import { BridgeTaskPanel } from '../../chat/BridgeTaskPanel';
import { BridgeRoutePanel } from '../BridgeRoutePanel';
import { ComputePoolTab } from '../ComputePoolTab';
import { IsoRefsTab } from '../IsoRefsTab';
import { PluginsStatusPanel } from '../PluginsStatusPanel';

const { ipc } = vi.hoisted(() => ({
  ipc: {
    pluginList: vi.fn(),
    remoteIsoGc: vi.fn(),
    remoteTaskDiscard: vi.fn(),
    remoteTaskCancel: vi.fn(),
    remoteTaskInspect: vi.fn(),
    remoteTaskDiff: vi.fn(),
    remoteTaskReview: vi.fn(),
    remoteTaskMerge: vi.fn(),
    remoteRoutePreview: vi.fn(),
    remoteLegacySyncPause: vi.fn(),
    bridgeIsoGc: vi.fn(),
    bridgeTaskDiscard: vi.fn(),
    bridgeTaskCancel: vi.fn(),
    bridgeTaskInspect: vi.fn(),
    bridgeTaskDiff: vi.fn(),
    bridgeRoutePreview: vi.fn(),
    bridgeLegacySyncPause: vi.fn(),
    cliProbe: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    driverList: vi.fn(),
  },
}));
vi.mock('../../../ipc/client', () => ({ ipc }));

vi.setConfig({ testTimeout: 15_000 });

/** 界面文案中不得出现的工程内部标识。 */
const INTERNAL = /plugin_list|remote_task|remote_iso|remote_route|sync-console|mac-bridge|\bM[0-9]\b/;

function plugin(patch: Partial<PluginStatusView> & Pick<PluginStatusView, 'id'>): PluginStatusView {
  return {
    name: patch.id,
    state: 'loaded',
    transports: [patch.id],
    capabilities: { invoke: true, abort: true, remoteTasks: ['inspect', 'diff'] },
    detail: null,
    ...patch,
  };
}

const project = (id: string, bridgeProjectId: string): Project => ({
  id,
  bridgeProjectId,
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

function legacyCalls(): number {
  return [
    ipc.bridgeIsoGc,
    ipc.bridgeTaskDiscard,
    ipc.bridgeTaskCancel,
    ipc.bridgeTaskInspect,
    ipc.bridgeTaskDiff,
    ipc.bridgeRoutePreview,
    ipc.bridgeLegacySyncPause,
  ].reduce((sum, fn) => sum + fn.mock.calls.length, 0);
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
    expect(summarizePlugins([plugin({ id: 'mac-bridge' })])).toMatchObject({ loaded: 1, degraded: false });
    expect(summarizePlugins([plugin({ id: 'mac-bridge', state: 'not-installed' }), plugin({ id: 'linux-ssh' })]))
      .toMatchObject({ loaded: 1, degraded: true });
    expect(summarizePlugins([])).toMatchObject({ loaded: 0, degraded: true });
    expect(summarizePlugins(null)).toMatchObject({ plugins: [], degraded: true });
    expect(normalizePlugins([{ id: 'x', state: 'weird' }, { name: 'no-id' }, 'junk'])).toEqual([
      {
        id: 'x', name: 'x', state: 'failed', transports: [],
        capabilities: { invoke: false, abort: false, remoteTasks: [] }, detail: null,
      },
    ]);
    expect(pluginLabel(plugin({ id: 'mac-bridge', name: 'MacBridgeCliRunner' }))).toBe('远端桥接');
    expect(pluginLabel(plugin({ id: 'linux-ssh', name: 'Linux SSH' }))).toBe('Linux SSH');
  });

  it('传输 ID：span / 节点 runner 优先；本机或缺失时回落缺省远端通道；活跃通道取第一个已启用的非本机 runner', () => {
    expect(transportOf('linux-ssh')).toBe('linux-ssh');
    expect(transportOf('local')).toBe('mac-bridge');
    expect(transportOf(null)).toBe('mac-bridge');
    expect(activeRemoteTransport(null)).toBe('mac-bridge');
    expect(activeRemoteTransport([
      { id: 'local', enabled: true },
      { id: 'mac-bridge', enabled: false },
      { id: 'linux-ssh', enabled: true },
    ])).toBe('linux-ssh');
  });
});

/* ───────────────────────── 可选扩展插件面板 ───────────────────────── */

describe('PluginsStatusPanel（plugin_list 展示与优雅降级）', () => {
  it('已加载：显示「已加载」，不显示降级提示，文案不含内部标识', async () => {
    ipc.pluginList.mockResolvedValue([plugin({ id: 'mac-bridge', name: 'MacBridgeCliRunner（sync-console）' })]);
    render(<PluginsStatusPanel />);
    const section = await panel();
    expect(section.getAttribute('data-plugins')).toBe('ready');
    const row = section.querySelector('tr[data-plugin="mac-bridge"]') as HTMLElement;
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
      plugin({ id: 'mac-bridge', state: 'not-installed', capabilities: { invoke: false, abort: false, remoteTasks: [] } }),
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
    ipc.pluginList.mockResolvedValue([plugin({ id: 'mac-bridge', state: 'not-installed' })]);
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
    expect(ipc.remoteIsoGc).toHaveBeenLastCalledWith({ transportId: 'mac-bridge', req: { dryRun: true } });
    expect(legacyCalls()).toBe(0);
  });

  it('BridgeTaskPanel：transportId = span.runner；检查 / 差异都以 { transportId, req } 调用', async () => {
    ipc.remoteTaskInspect.mockResolvedValue({
      task: {
        taskId: 't-1', state: 'running', threadId: null, nodeId: 'box-1', outcome: null,
        diagnosticCode: null, reportStatus: null, reportMessage: null,
      },
      verification: null,
      recentEvents: [],
      eventsHasMore: false,
    });
    ipc.remoteTaskDiff.mockResolvedValue({ stat: '0 files', patch: '', truncated: false, nextOffset: null, previewLimit: 1 });
    render(<BridgeTaskPanel taskId="t-1" transportId="linux-ssh" />);
    fireEvent.click(screen.getByRole('button', { name: '检查远端任务' }));
    await screen.findByText(/远端状态/);
    expect(ipc.remoteTaskInspect).toHaveBeenCalledExactlyOnceWith({ transportId: 'linux-ssh', req: { taskId: 't-1' } });
    fireEvent.click(screen.getByRole('button', { name: '查看远端差异' }));
    await screen.findByText('0 files');
    expect(ipc.remoteTaskDiff).toHaveBeenCalledExactlyOnceWith({ transportId: 'linux-ssh', req: { taskId: 't-1' } });
    expect(legacyCalls()).toBe(0);
  });

  it('BridgeRoutePanel：transportId 取节点 runner；界面不出现内部标识', async () => {
    useWorkspaceStore.setState({ projects: [project('first', 'p-first')], activeProjectId: 'first' });
    ipc.remoteRoutePreview.mockResolvedValue({ selectedNodeId: null, selectedAgent: null, reason: null, candidates: [] });
    ipc.remoteLegacySyncPause.mockResolvedValue(undefined);
    const { container } = render(<BridgeRoutePanel nodes={[node('box-1', 'linux-ssh')]} />);
    fireEvent.click(screen.getByRole('button', { name: '预览路由' }));
    await screen.findByText('没有候选节点。');
    expect(ipc.remoteRoutePreview).toHaveBeenCalledExactlyOnceWith({ transportId: 'linux-ssh', req: { projectId: 'p-first' } });

    fireEvent.click(screen.getByRole('button', { name: '暂停旧同步' }));
    fireEvent.click(screen.getByRole('button', { name: '确认暂停旧同步' }));
    await screen.findByText(/已暂停项目/);
    expect(ipc.remoteLegacySyncPause).toHaveBeenCalledExactlyOnceWith({
      transportId: 'linux-ssh',
      req: { projectId: 'p-first', confirmed: true },
    });
    expect(screen.getByRole('region', { name: '远端路由预览' })).toBeTruthy();
    expect(container.textContent).not.toMatch(INTERNAL);
    expect(legacyCalls()).toBe(0);
  });
});
