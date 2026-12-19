/**
 * V1.2 · 跨端算力设备 / 共享本机算力 / 「添加算力设备」三合一向导。
 *
 * - ComputePoolTab 以 React.lazy 按需加载 ComputeDevicesPanel（同步内容不等待）；读取失败时静默不渲染。
 * - 设备列表：名称、系统、接入方式（SSH / 局域网配对 / 扩展通道）、已探活 CLI 执行器与版本；移除需二次确认，本机不可移除。
 * - 共享本机算力：开关 local_share_toggle；开启后显示服务地址、6 位配对码（可复制）、节点指纹（前 16 位 + 完整悬停提示、可复制）
 *   与已配对主控数；关闭后清空。
 * - 向导：SSH 主机（校验 / 连接模式 / 暂不立即探测 / 失败排查建议）、局域网 6 位配对码（前端校验 / 鉴权失败提示 / 指纹归一化）、
 *   更多外部通道（随 plugin_list 动态适配未安装与已加载）。
 *
 * - F08 R1 m3：自定义非本机 runner（扩展通道）与本机执行器隔离——state/nodes 纯函数口径 + 设备列表呈现。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录，G0）；内存中的假后端只模拟本文件用到的 6 + 2 个命令。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CliStatus,
  DeviceAddSshReq,
  DevicePairLanReq,
  DeviceView,
  LocalShareStatus,
  LocalShareToggleReq,
  NodeStatus,
  PluginStatusView,
  RunnerView,
} from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore } from '../../../state/cliStatus';
import {
  describeDeviceError,
  lanRequest,
  osLabel,
  resetDevicesStore,
  shortFingerprint,
  transportLabel,
  validateLanDraft,
  validateSshDraft,
} from '../../../state/devices';
import {
  buildLocalExecutorRows,
  describeRemoteTransports,
  liveProbeTargets,
  lockedExecutables,
  remoteTransportIds,
  resetProbeStore,
} from '../../../state/nodes';
import { DEFAULT_REMOTE_TRANSPORT } from '../../../state/remoteTransport';
import { useToastStore } from '../../../state/toast';
import { EXTERNAL_NONE_NOTE } from '../AddDeviceWizard';
import { ComputeDevicesPanel } from '../ComputeDevicesPanel';
import { ComputePoolTab } from '../ComputePoolTab';

const { ipc } = vi.hoisted(() => ({
  ipc: {
    deviceList: vi.fn(),
    deviceAddSsh: vi.fn(),
    devicePairLan: vi.fn(),
    deviceRemove: vi.fn(),
    localShareStatus: vi.fn(),
    localShareToggle: vi.fn(),
    pluginList: vi.fn(),
    driverList: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    cliProbe: vi.fn(),
    remoteRoutePreview: vi.fn(),
  },
}));
vi.mock('../../../ipc/client', () => ({ ipc }));

vi.setConfig({ testTimeout: 15_000 });

/** 迁移期的缺省远端通道（只经常量引用，界面不得展示其原始 ID）。 */
const CHANNEL = DEFAULT_REMOTE_TRANSPORT;
/** 夹具中的外部扩展通道 ID（任意稳定字符串，界面统一显示为「扩展通道」）。 */
const EXT_TRANSPORT = 'relay-ext';
/** 缺省通道插件的内部类名（只用于验证界面不展示它）。 */
const INTERNAL_PLUGIN_NAME = 'RemoteChannelCliRunner';

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 非开发者界面中不得出现的工程内部标识。 */
const INTERNAL = new RegExp(
  [
    'asnode',
    '\\bCNP\\b',
    escapeRe(EXT_TRANSPORT),
    escapeRe(CHANNEL),
    'CliRunner',
    'daemon',
    'ts-rs',
    '\\bM[0-9]\\b',
    'device_',
    'local_share',
  ].join('|'),
);
const FP = 'c0ffee'.repeat(10) + '1234';
const T = Date.UTC(2026, 11, 1, 8, 0, 0);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const LOCAL: DeviceView = {
  id: 'local', displayName: 'Local', os: 'windows', arch: 'x86_64', transportKind: 'local',
  endpoint: { kind: 'local' }, pubkey: null, enabled: true, lastSeenAt: null,
  executors: [{ driverId: 'codex', resolvedPath: 'D:\\npm\\codex.cmd', version: 'codex-cli 0.171.0', models: [], providers: ['openai'], lastProbedAt: T }],
};
const STUDIO: DeviceView = {
  id: 'dev-ssh-studio', displayName: 'Mac Studio', os: 'macos', arch: 'aarch64', transportKind: 'ssh',
  endpoint: { kind: 'ssh', target: 'dev@mac-studio.local', port: null, mode: 'asnode' }, pubkey: null, enabled: true,
  lastSeenAt: T,
  executors: [
    { driverId: 'claude', resolvedPath: '/opt/homebrew/bin/claude', version: '3.1.0', models: ['claude-opus-5-5'], providers: ['anthropic'], lastProbedAt: T },
    { driverId: 'codex', resolvedPath: '/opt/homebrew/bin/codex', version: null, models: [], providers: ['openai'], lastProbedAt: T },
  ],
};
const BOX: DeviceView = {
  id: 'dev-lan-box', displayName: 'Linux 工作站', os: 'linux', arch: 'x86_64', transportKind: 'lan',
  endpoint: { kind: 'lan', address: '192.168.1.77:49210' }, pubkey: FP, enabled: true, lastSeenAt: T, executors: [],
};
const RELAY: DeviceView = {
  id: 'relay-1', displayName: '机房节点', os: 'linux', arch: 'x86_64', transportKind: EXT_TRANSPORT,
  endpoint: { kind: 'lan', address: '127.0.0.1:9000' }, pubkey: null, enabled: false, lastSeenAt: null, executors: [],
};

const backend = {
  devices: [] as DeviceView[],
  share: null as unknown as LocalShareStatus,
  serial: 0,
};

function plugin(patch: Partial<PluginStatusView> & Pick<PluginStatusView, 'id'>): PluginStatusView {
  return {
    name: patch.id, state: 'loaded', transports: [patch.id],
    capabilities: { invoke: true, abort: true, remoteJobs: [] }, detail: null, ...patch,
  };
}

function installFake(): void {
  backend.devices = [clone(LOCAL), clone(STUDIO), clone(BOX), clone(RELAY)];
  backend.share = { enabled: false, address: null, fingerprint: null, pairCode: null, pairedControllers: 1 };
  backend.serial = 0;
  ipc.deviceList.mockImplementation(async () => clone(backend.devices));
  ipc.localShareStatus.mockImplementation(async () => clone(backend.share));
  ipc.localShareToggle.mockImplementation(async ({ enabled }: LocalShareToggleReq) => {
    backend.share = enabled
      ? { enabled: true, address: '192.168.1.42:49210', fingerprint: FP, pairCode: '482915', pairedControllers: 1 }
      : { enabled: false, address: null, fingerprint: null, pairCode: null, pairedControllers: 1 };
    return clone(backend.share);
  });
  ipc.deviceAddSsh.mockImplementation(async (req: DeviceAddSshReq) => {
    if (req.target.includes('offline')) {
      throw { code: 'NODE_UNAVAILABLE', message: 'Could not reach host', retryable: true };
    }
    backend.serial += 1;
    const device: DeviceView = {
      id: `dev-ssh-${backend.serial}`, displayName: req.displayName ?? req.target.split('@').pop()!, os: 'macos', arch: 'aarch64',
      transportKind: 'ssh', endpoint: { kind: 'ssh', target: req.target, port: req.port ?? null, mode: req.mode ?? 'asnode' },
      pubkey: null, enabled: true, lastSeenAt: req.skipProbe ? null : T,
      executors: req.skipProbe ? [] : [
        { driverId: 'claude', resolvedPath: '/usr/local/bin/claude', version: '3.1.0', models: ['claude-opus-5-5', 'claude-sonnet-5'], providers: ['anthropic'], lastProbedAt: T },
      ],
    };
    backend.devices.push(device);
    return clone(device);
  });
  ipc.devicePairLan.mockImplementation(async (req: DevicePairLanReq) => {
    if (req.pairCode === '000000') throw { code: 'REMOTE_AUTH_FAILED', message: 'Pair code rejected', retryable: false };
    backend.serial += 1;
    const device: DeviceView = {
      id: `dev-lan-${backend.serial}`, displayName: '局域网设备', os: 'linux', arch: 'x86_64', transportKind: 'lan',
      endpoint: { kind: 'lan', address: req.address }, pubkey: req.fingerprint ?? null, enabled: true, lastSeenAt: T,
      executors: [{ driverId: 'agy', resolvedPath: '/usr/local/bin/agy', version: 'agy 1.2.3', models: ['gemini-4-pro'], providers: ['google'], lastProbedAt: T }],
    };
    backend.devices.push(device);
    return clone(device);
  });
  ipc.deviceRemove.mockImplementation(async ({ id }: { id: string }) => {
    if (id === 'local') throw { code: 'INVALID_ARGUMENT', message: 'local device', retryable: false };
    backend.devices = backend.devices.filter((device) => device.id !== id);
  });
  ipc.pluginList.mockResolvedValue([]);
  ipc.driverList.mockResolvedValue([]);
}

async function devicesSection(): Promise<HTMLElement> {
  return screen.findByTestId('compute-devices');
}

function row(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`li[data-device="${id}"]`);
  if (!found) throw new Error(`device row missing: ${id}`);
  return found;
}

async function openWizard(): Promise<HTMLElement> {
  fireEvent.click(within(await devicesSection()).getByRole('button', { name: '添加算力设备' }));
  return screen.findByRole('dialog', { name: '添加算力设备' });
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAliasesStore();
  resetCliStatusStore();
  resetProbeStore();
  resetDevicesStore();
  useToastStore.getState().clear();
  installFake();
});

afterEach(() => {
  cleanup();
  resetDevicesStore();
  Reflect.deleteProperty(navigator, 'clipboard');
});

/* ───────────────────────── 纯函数 ───────────────────────── */

describe('state/devices 文案与校验', () => {
  it('系统 / 接入方式标签：外部传输一律称扩展通道；指纹短显示前 16 位', () => {
    expect([osLabel('windows'), osLabel('macos'), osLabel('linux'), osLabel('')]).toEqual(['Windows', 'macOS', 'Linux', '未知系统']);
    expect(['local', 'ssh', 'lan', EXT_TRANSPORT, 'wan-x'].map(transportLabel)).toEqual(['本机', 'SSH', '局域网配对', '扩展通道', '扩展通道']);
    expect(shortFingerprint(FP)).toBe(`${FP.slice(0, 16)}…`);
    expect(shortFingerprint(null)).toBe('—');
  });

  it('表单校验与请求归一化：6 位配对码、主机:端口、指纹允许分组粘贴', () => {
    expect(validateSshDraft({ target: '', port: '', displayName: '', mode: 'asnode', skipProbe: false }).target).toBeTruthy();
    expect(validateSshDraft({ target: 'dev@box', port: '0', displayName: '', mode: 'asnode', skipProbe: false }).port).toBeTruthy();
    expect(validateSshDraft({ target: 'dev@box', port: '22', displayName: '', mode: 'direct', skipProbe: false })).toEqual({});
    expect(validateLanDraft({ address: '192.168.1.88', pairCode: '12345', fingerprint: 'zz' })).toMatchObject({
      address: expect.any(String), pairCode: expect.any(String), fingerprint: expect.any(String),
    });
    const grouped = FP.toUpperCase().match(/.{1,4}/g)!.join(':');
    expect(validateLanDraft({ address: '192.168.1.88:49210', pairCode: '482915', fingerprint: grouped })).toEqual({});
    expect(lanRequest({ address: ' 192.168.1.88:49210 ', pairCode: '482915', fingerprint: grouped })).toEqual({
      address: '192.168.1.88:49210', pairCode: '482915', fingerprint: FP,
    });
    for (const action of ['ssh', 'lan', 'remove', 'share'] as const) {
      for (const code of ['REMOTE_AUTH_FAILED', 'NODE_UNAVAILABLE', 'INVALID_ARGUMENT', 'DB_ERROR']) {
        expect(describeDeviceError({ code, message: 'x' }, action)).not.toMatch(INTERNAL);
      }
    }
  });
});

/* ───────────────────────── 算力池按需加载 ───────────────────────── */

describe('ComputePoolTab · 跨端算力设备面板（React.lazy）', () => {
  it('按需加载设备列表与本机共享卡片；系统 / 接入方式 / 执行器标签齐全；界面不含内部标识', async () => {
    render(<ComputePoolTab />);
    // 同步渲染的本机内容不等待设备面板
    expect(screen.getByRole('button', { name: '免费体检' })).toBeTruthy();
    expect(screen.queryByTestId('compute-devices')).toBeNull();
    const section = await devicesSection();
    expect(await screen.findByTestId('local-share')).toBeTruthy();
    expect(ipc.deviceList).toHaveBeenCalledTimes(1);
    expect(ipc.localShareStatus).toHaveBeenCalledTimes(1);

    const local = row('local');
    expect(within(local).getByText('本机', { selector: '.cdv-name' })).toBeTruthy();
    expect(within(local).getByText('Windows')).toBeTruthy();
    expect(within(local).queryByRole('button', { name: /移除/ })).toBeNull();

    const studio = row('dev-ssh-studio');
    expect(within(studio).getByText('Mac Studio')).toBeTruthy();
    expect(within(studio).getByText('macOS')).toBeTruthy();
    expect(within(studio).getByText('SSH')).toBeTruthy();
    expect(within(studio).getByText('已探活 2 个 CLI 执行器')).toBeTruthy();
    expect(within(studio).getByText('claude · 3.1.0')).toBeTruthy();
    expect(within(studio).getByText('codex')).toBeTruthy();
    expect(within(studio).getByText(/dev@mac-studio\.local · 轻节点服务/)).toBeTruthy();

    expect(within(row('dev-lan-box')).getByText('局域网配对')).toBeTruthy();
    expect(within(row('dev-lan-box')).getByText('尚未探测到可用的 CLI 执行器')).toBeTruthy();
    const relay = row('relay-1');
    expect(within(relay).getByText('扩展通道')).toBeTruthy();
    expect(within(relay).getByText('未启用')).toBeTruthy();
    expect(within(section).getByText('3', { selector: '.np-count' })).toBeTruthy();

    expect(section.textContent).not.toMatch(INTERNAL);
    expect(screen.getByTestId('local-share').textContent).not.toMatch(INTERNAL);
    expect(section.contains(screen.getByRole('button', { name: '免费体检' }))).toBe(false);
  });

  it('旧后端（设备与共享命令均不可用）：静默不渲染，其余页面照常', async () => {
    ipc.deviceList.mockRejectedValue({ code: 'NOT_IMPLEMENTED', message: 'old backend', retryable: false });
    ipc.localShareStatus.mockRejectedValue({ code: 'NOT_IMPLEMENTED', message: 'old backend', retryable: false });
    render(<ComputePoolTab />);
    await waitFor(() => expect(ipc.localShareStatus).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByTestId('compute-devices')).toBeNull();
    expect(screen.queryByTestId('local-share')).toBeNull();
    expect(screen.getByRole('button', { name: '免费体检' })).toBeTruthy();
  });
});

/* ───────────────────────── 共享本机算力 ───────────────────────── */

describe('共享本机算力', () => {
  it('开启生成 6 位配对码与节点指纹（可复制）；关闭后清空', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<ComputeDevicesPanel />);
    const card = await screen.findByTestId('local-share');
    const toggle = within(card).getByRole('switch', { name: '共享本机算力' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(card.getAttribute('data-share')).toBe('off');
    expect(within(card).getByText(/未开启：其他设备无法发现或连接本机/)).toBeTruthy();

    fireEvent.click(toggle);
    await waitFor(() => expect(card.getAttribute('data-share')).toBe('on'));
    expect(ipc.localShareToggle).toHaveBeenLastCalledWith({ enabled: true });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    const code = within(card).getByTestId('pair-code');
    expect(code.textContent).toMatch(/^\d{6}$/);
    expect(code.textContent).toBe('482915');
    const fingerprint = within(card).getByTestId('fingerprint');
    expect(fingerprint.textContent).toBe(`${FP.slice(0, 16)}…`);
    expect(fingerprint.getAttribute('title')).toBe(FP);
    expect(within(card).getByTestId('share-address').textContent).toBe('192.168.1.42:49210');
    expect(within(card).getByTestId('paired-controllers').textContent).toBe('1 台');

    fireEvent.click(within(card).getByRole('button', { name: '复制配对码' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('482915'));
    fireEvent.click(within(card).getByRole('button', { name: '复制节点指纹' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(FP));
    await waitFor(() => expect(useToastStore.getState().toasts.map(({ title }) => title)).toContain('已复制节点指纹'));
    expect(card.textContent).not.toMatch(INTERNAL);

    fireEvent.click(toggle);
    await waitFor(() => expect(card.getAttribute('data-share')).toBe('off'));
    expect(ipc.localShareToggle).toHaveBeenLastCalledWith({ enabled: false });
    expect(within(card).queryByTestId('pair-code')).toBeNull();
    expect(within(card).queryByTestId('fingerprint')).toBeNull();
    expect(within(card).getByText(/已配对过 1 台主控/)).toBeTruthy();
  });

  it('开启失败：自然中文提示，开关保持关闭', async () => {
    ipc.localShareToggle.mockRejectedValue({ code: 'PROCESS_SPAWN_FAILED', message: 'bind failed', retryable: false });
    render(<ComputeDevicesPanel />);
    const card = await screen.findByTestId('local-share');
    fireEvent.click(within(card).getByRole('switch', { name: '共享本机算力' }));
    expect((await within(card).findByRole('alert')).textContent).toContain('本机算力共享暂时无法启动');
    expect(within(card).getByRole('switch', { name: '共享本机算力' }).getAttribute('aria-checked')).toBe('false');
  });
});

/* ───────────────────────── 设备移除 ───────────────────────── */

describe('设备移除', () => {
  it('远端设备需二次确认后才调用 device_remove；取消不调用；本机没有移除入口', async () => {
    render(<ComputeDevicesPanel />);
    await devicesSection();
    expect(screen.queryByRole('button', { name: '移除 本机' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '移除 Mac Studio' }));
    const confirm = screen.getByRole('group', { name: '确认移除 Mac Studio' });
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
    expect(ipc.deviceRemove).not.toHaveBeenCalled();
    expect(screen.queryByRole('group', { name: '确认移除 Mac Studio' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '移除 Mac Studio' }));
    fireEvent.click(within(screen.getByRole('group', { name: '确认移除 Mac Studio' })).getByRole('button', { name: '确认移除' }));
    await waitFor(() => expect(document.querySelector('li[data-device="dev-ssh-studio"]')).toBeNull());
    expect(ipc.deviceRemove).toHaveBeenCalledExactlyOnceWith({ id: 'dev-ssh-studio' });
  });

  it('移除失败：行内显示自然中文原因', async () => {
    ipc.deviceRemove.mockRejectedValue({ code: 'NOT_FOUND', message: 'gone', retryable: false });
    render(<ComputeDevicesPanel />);
    await devicesSection();
    fireEvent.click(screen.getByRole('button', { name: '移除 Linux 工作站' }));
    fireEvent.click(screen.getByRole('button', { name: '确认移除' }));
    expect((await within(row('dev-lan-box')).findByRole('alert')).textContent).toContain('已经不在列表中');
  });
});

/* ───────────────────────── 添加算力设备向导 ───────────────────────── */

describe('添加算力设备向导', () => {
  it('三种接入方式页签；Esc 关闭', async () => {
    render(<ComputeDevicesPanel />);
    const dialog = await openWizard();
    const tabs = within(dialog).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['SSH 主机', '局域网配对码', '更多外部通道']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(within(dialog).getByRole('tablist'), { key: 'ArrowRight' });
    expect(within(dialog).getByRole('tab', { name: '局域网配对码' }).getAttribute('aria-selected')).toBe('true');
    expect(dialog.textContent).not.toMatch(INTERNAL);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '添加算力设备' })).toBeNull();
  });

  it('SSH 主机：前端校验 → 添加并回显探测到的 CLI 与模型；失败给出排查建议；暂不立即探测', async () => {
    render(<ComputeDevicesPanel />);
    const dialog = await openWizard();
    fireEvent.click(within(dialog).getByRole('button', { name: /添加并探测/ }));
    expect((await within(dialog).findByText(/请填写目标主机/)).getAttribute('role')).toBe('alert');
    expect(ipc.deviceAddSsh).not.toHaveBeenCalled();

    fireEvent.change(within(dialog).getByLabelText('目标主机'), { target: { value: 'dev@mac-mini.local' } });
    fireEvent.change(within(dialog).getByLabelText(/^端口/), { target: { value: '2222' } });
    fireEvent.change(within(dialog).getByLabelText(/^显示名称/), { target: { value: '迷你主机' } });
    const direct = within(dialog).getByRole('radio', { name: /直连命令模式/ });
    expect(within(dialog).getByRole('radio', { name: /轻节点服务模式（推荐）/ })).toHaveProperty('checked', true);
    fireEvent.click(direct);
    fireEvent.click(within(dialog).getByRole('button', { name: /添加并探测/ }));

    const added = await within(dialog).findByTestId('device-added');
    expect(ipc.deviceAddSsh).toHaveBeenCalledExactlyOnceWith({
      target: 'dev@mac-mini.local', port: 2222, displayName: '迷你主机', mode: 'direct',
    });
    expect(within(added).getByText('已添加「迷你主机」')).toBeTruthy();
    expect(within(added).getByText('claude · 3.1.0')).toBeTruthy();
    expect(within(added).getByText(/claude-opus-5-5 \/ claude-sonnet-5/)).toBeTruthy();
    // 面板中的列表即时更新
    expect(await screen.findByText('迷你主机', { selector: '.cdv-name' })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '继续添加' }));
    fireEvent.change(within(dialog).getByLabelText('目标主机'), { target: { value: 'dev@offline-host' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /添加并探测/ }));
    const error = await within(dialog).findByTestId('device-add-error');
    expect(error.textContent).toContain('无法连接到这台主机');
    expect(error.textContent).toContain('暂不立即探测');
    expect(error.textContent).not.toMatch(/NODE_UNAVAILABLE/);

    fireEvent.click(within(dialog).getByRole('checkbox', { name: /暂不立即探测/ }));
    fireEvent.change(within(dialog).getByLabelText('目标主机'), { target: { value: 'dev@later-box' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /保存设备/ }));
    expect((await within(dialog).findByTestId('device-added')).textContent).toContain('尚未探测远端 CLI');
    expect(ipc.deviceAddSsh).toHaveBeenLastCalledWith({ target: 'dev@later-box', mode: 'asnode', skipProbe: true });
    expect(dialog.textContent).not.toMatch(INTERNAL);
  });

  it('局域网配对码：非法配对码前端拦截；000000 鉴权失败提示；成功绑定并归一化指纹', async () => {
    render(<ComputeDevicesPanel />);
    const dialog = await openWizard();
    fireEvent.click(within(dialog).getByRole('tab', { name: '局域网配对码' }));
    const address = within(dialog).getByLabelText('远端服务地址');
    const code = within(dialog).getByLabelText('一次性配对码') as HTMLInputElement;
    fireEvent.change(address, { target: { value: '192.168.1.88:49210' } });
    fireEvent.change(code, { target: { value: '12a4' } });
    expect(code.value).toBe('124');
    fireEvent.click(within(dialog).getByRole('button', { name: /配对并添加/ }));
    expect((await within(dialog).findByText('请输入远端设备上显示的 6 位数字配对码')).getAttribute('role')).toBe('alert');
    expect(ipc.devicePairLan).not.toHaveBeenCalled();

    fireEvent.change(code, { target: { value: '000000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /配对并添加/ }));
    const error = await within(dialog).findByTestId('device-add-error');
    expect(error.textContent).toContain('配对码不正确或已过期');
    expect(error.getAttribute('data-error-code')).toBe('REMOTE_AUTH_FAILED');

    fireEvent.change(code, { target: { value: '482915' } });
    fireEvent.change(within(dialog).getByLabelText(/^节点指纹/), {
      target: { value: FP.toUpperCase().match(/.{1,4}/g)!.join(' ') },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /配对并添加/ }));
    const added = await within(dialog).findByTestId('device-added');
    expect(ipc.devicePairLan).toHaveBeenLastCalledWith({ address: '192.168.1.88:49210', pairCode: '482915', fingerprint: FP });
    expect(within(added).getByText('agy · agy 1.2.3')).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText('局域网配对')).toHaveLength(2));
  });

  it('更多外部通道：未安装外部插件 → 温和说明并可改用内置方式；已加载 → 列出可用通道', async () => {
    ipc.pluginList.mockResolvedValue([plugin({ id: CHANNEL, state: 'not-installed' })]);
    render(<ComputeDevicesPanel />);
    let dialog = await openWizard();
    fireEvent.click(within(dialog).getByRole('tab', { name: '更多外部通道' }));
    const none = await within(dialog).findByText(EXTERNAL_NONE_NOTE);
    expect(none.closest('[data-external]')?.getAttribute('data-external')).toBe('none');
    expect(EXTERNAL_NONE_NOTE).toBe('内置已完整支持 SSH 与局域网跨设备互联；如需广域网穿透等扩展能力，可按需接入对应外部插件。');
    expect(within(dialog).queryByRole('alert')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '改用局域网配对码' }));
    expect(within(dialog).getByRole('tab', { name: '局域网配对码' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(dialog, { key: 'Escape' });

    ipc.pluginList.mockResolvedValue([
      plugin({ id: CHANNEL, name: INTERNAL_PLUGIN_NAME }),
      plugin({ id: 'wan-tunnel', name: '广域网穿透', state: 'not-installed' }),
    ]);
    dialog = await openWizard();
    fireEvent.click(within(dialog).getByRole('tab', { name: '更多外部通道' }));
    const list = await within(dialog).findByRole('list', { name: '外部扩展通道' });
    expect(list.closest('[data-external]')?.getAttribute('data-external')).toBe('loaded');
    expect(within(list).getByText('远端桥接')).toBeTruthy();
    expect(within(list).getByText('已加载')).toBeTruthy();
    expect(within(list).getByText('广域网穿透')).toBeTruthy();
    expect(within(list).getByText('未安装')).toBeTruthy();
    expect(within(dialog).queryByText(EXTERNAL_NONE_NOTE)).toBeNull();
    expect(dialog.textContent).not.toMatch(INTERNAL);
    expect(ipc.pluginList).toHaveBeenCalledTimes(2);
  });
});

/* ───────────────────────── F08 R1 m3 · 自定义非本机 runner 隔离 ───────────────────────── */

describe('F08 R1 m3 · 自定义非本机 runner 与本机执行器隔离', () => {
  function cliRow(executable: string): CliStatus {
    return {
      executable, display: executable, resolvedPath: null, programKind: null, version: '1.0.0', state: 'ready',
      proxyEnv: 'n/a', apiKeyEnvMasked: [], runningSpans: 0, lastProbeAt: T, detail: null, localEnabled: true, disabledReason: null,
    };
  }
  /** 自定义通道在 cli_status 中以「已就绪、允许本机运行」的通道行出现——最容易被误当成本机 CLI 的形态。 */
  const CLI_ROWS: CliStatus[] = [cliRow('codex'), cliRow(EXT_TRANSPORT)];
  const RUNNERS: RunnerView[] = [
    { id: 'local', display: '本机', enabled: true },
    { id: EXT_TRANSPORT, display: '机房中继', enabled: true },
  ];
  const RELAY_NODE: NodeStatus = {
    id: 'relay-1', display: '机房节点', runner: EXT_TRANSPORT, enabled: true, online: true, agents: ['codex'],
    providers: ['openai'], runningSpans: 0, maxConcurrent: 4, lastProbeAt: T, detail: null,
  };

  it('别名快照或节点上报的自定义 runner 一律视为远端通道：即使通道行 ready 且允许本机运行，也不进入本机执行器', () => {
    expect([...remoteTransportIds(RUNNERS)]).toEqual([EXT_TRANSPORT]);
    expect([...remoteTransportIds(null, [RELAY_NODE])]).toEqual([EXT_TRANSPORT]);
    expect(buildLocalExecutorRows(CLI_ROWS, null, null, RUNNERS).map(({ id }) => id)).toEqual(['codex']);
    expect(buildLocalExecutorRows(CLI_ROWS, null, null, null, [RELAY_NODE]).map(({ id }) => id)).toEqual(['codex']);
    // 只声明本机 runner 时不凭空隔离任何 ID（不写死特定通道）
    expect(buildLocalExecutorRows(CLI_ROWS, null, null, [RUNNERS[0]]).map(({ id }) => id)).toEqual(['codex', EXT_TRANSPORT]);

    // M1-F01 R1 m3：本机实测目标与「不在范围」清单同样按节点上报的 runner 隔离（ComputePoolTab 传入 nodes）
    expect(liveProbeTargets('local', CLI_ROWS, null, [RUNNERS[0]], null)).toEqual(['codex', EXT_TRANSPORT]);
    expect(liveProbeTargets('local', CLI_ROWS, null, [RUNNERS[0]], null, [RELAY_NODE])).toEqual(['codex']);
    const disabledRelay: CliStatus[] = [cliRow('codex'), { ...cliRow(EXT_TRANSPORT), localEnabled: false, disabledReason: 'Disabled' }];
    expect(lockedExecutables(disabledRelay, null, null, [RUNNERS[0]])).toEqual([EXT_TRANSPORT]);
    expect(lockedExecutables(disabledRelay, null, null, [RUNNERS[0]], [RELAY_NODE])).toEqual([]);

    // 它只出现在远端通道行：中立标签「扩展通道」，并挂上自己的节点
    const transports = describeRemoteTransports(CLI_ROWS, RUNNERS, [RELAY_NODE]);
    expect(transports.map(({ id }) => id)).toEqual([EXT_TRANSPORT]);
    expect(transports[0]?.kind).toBe('扩展通道');
    expect(transports[0]?.status?.executable).toBe(EXT_TRANSPORT);
    expect(transports[0]?.nodes.map(({ id }) => id)).toEqual(['relay-1']);
  });

  it('设备列表：本机设备只列本机执行器，扩展通道设备独立成行，界面不出现通道原始 ID', async () => {
    render(<ComputeDevicesPanel />);
    const section = await devicesSection();
    const local = row('local');
    expect(within(local).getByText('codex · codex-cli 0.171.0')).toBeTruthy();
    expect(within(local).queryByText('扩展通道')).toBeNull();
    expect(local.textContent).not.toContain(EXT_TRANSPORT);
    expect(within(row('relay-1')).getByText('扩展通道')).toBeTruthy();
    expect(section.textContent).not.toMatch(INTERNAL);
  });
});
