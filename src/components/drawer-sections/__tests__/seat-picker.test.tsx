/**
 * FE-N1 · SeatPicker（可执行程序 → 模型别名 → 思考强度 → 设备）与 SlotSeatSection 的设备库存接入：
 * 4 台设备中 3 台装有同名工具时的筛选与展示、不可用设备的中文原因、默认设备回退与已有席位的设备状态徽标。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AliasView, CliStatus, DeviceView, NodeBinding, NodeStatus, WorkflowNode } from '../../../ipc/types';
import { buildSeatInventory, SEAT_LOCAL_DEVICE } from '../../../state/seatInventory';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { SeatPicker, seatDeviceSummary } from '../SeatPicker';
import SlotSeatSection from '../SlotSeatSection';

const ipcMock = vi.hoisted(() => ({
  exeCapsList: vi.fn(),
  deviceList: vi.fn(),
  cliStatus: vi.fn(),
  nodeStatus: vi.fn(),
}));
vi.mock('../../../ipc/client', () => ({ ipc: ipcMock }));

function cliRow(executable: string, patch: Partial<CliStatus> = {}): CliStatus {
  return {
    executable, display: executable, resolvedPath: null, programKind: null, version: null, state: 'ready', proxyEnv: 'n/a',
    apiKeyEnvMasked: [], runningSpans: 0, lastProbeAt: null, detail: null, localEnabled: true, disabledReason: null, ...patch,
  };
}

function deviceView(id: string, displayName: string, drivers: readonly string[], patch: Partial<DeviceView> = {}): DeviceView {
  return {
    id, displayName, os: 'macos', arch: 'aarch64', transportKind: 'lan', endpoint: { kind: 'lan', address: `${id}.local:49210` },
    pubkey: null, enabled: true, lastSeenAt: 1,
    executors: drivers.map((driverId) => ({
      driverId, resolvedPath: `/usr/local/bin/${driverId}`, version: '1.0.0', models: [], providers: [], lastProbedAt: 1,
    })),
    ...patch,
  };
}

function nodeRow(id: string, patch: Partial<NodeStatus> = {}): NodeStatus {
  return {
    id, display: id, runner: 'lan', enabled: true, online: true, agents: [], providers: [], runningSpans: 0, lastProbeAt: null,
    detail: null, ...patch,
  };
}

function aliasView(patch: Partial<AliasView> & Pick<AliasView, 'id' | 'executable'>): AliasView {
  return { display: patch.id, provider: 'acme', enabled: true, cliModel: null, efforts: [], notes: null, ...patch };
}

const LOCAL_VIEW: DeviceView = {
  ...deviceView(SEAT_LOCAL_DEVICE, 'Local', []), transportKind: 'local', endpoint: { kind: 'local' }, lastSeenAt: null,
};

/** 4 台设备：本机未装 claude（装有 codex），node-a / node-b / node-c 均装有 claude，node-a 另装 codex。 */
const CLI = [cliRow('claude', { state: 'missing' }), cliRow('codex', { version: '0.171.0' })];
const DEVICES = [
  LOCAL_VIEW,
  deviceView('dev-lan-1', 'node-a', ['claude', 'codex']),
  deviceView('dev-lan-2', 'node-b', ['claude']),
  deviceView('dev-ssh-3', 'node-c', ['claude'], { transportKind: 'ssh' }),
];
const NODES = [nodeRow('dev-lan-1'), nodeRow('dev-lan-2'), nodeRow('dev-ssh-3', { runner: 'ssh' })];

const EXECUTABLES = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
];
const ALIASES = [aliasView({ id: 'sonnet', executable: 'claude' }), aliasView({ id: 'gpt', executable: 'codex' })];

function deviceSelect(): HTMLSelectElement {
  return screen.getByLabelText('席位设备') as HTMLSelectElement;
}

function optionRows(select: HTMLSelectElement): Array<[string, boolean]> {
  return [...select.options].map((option) => [option.textContent ?? '', option.disabled]);
}

beforeEach(() => {
  resetCliStatusStore();
  ipcMock.exeCapsList.mockResolvedValue({ entries: [], enabledModules: [] });
  ipcMock.deviceList.mockResolvedValue(DEVICES);
  ipcMock.cliStatus.mockResolvedValue(CLI);
  ipcMock.nodeStatus.mockResolvedValue(NODES);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('SeatPicker · 多设备同名工具', () => {
  const inventory = buildSeatInventory({ cli: CLI, devices: DEVICES, nodes: NODES });

  it('同名工具在 3 台设备上各占一项，未装此工具的设备归入「暂不可用」并注明原因', () => {
    const onAdd = vi.fn();
    render(<SeatPicker executables={EXECUTABLES} aliases={ALIASES} inventory={inventory} onAdd={onAdd} />);
    const select = deviceSelect();
    expect(optionRows(select)).toEqual([
      ['Claude · node-a', false],
      ['Claude · node-b', false],
      ['Claude · node-c', false],
      ['Claude · 本机（未检测到此程序）', true],
    ]);
    expect([...select.querySelectorAll('optgroup')].map((group) => group.label)).toEqual(['可选设备', '暂不可用']);
    // 本机不可用：默认选中第一台已探活的设备
    expect(select.value).toBe('dev-lan-1');
    expect(screen.getByTestId('seat-device-summary').textContent).toBe('Claude 已在 3 台设备上探活：node-a、node-b、node-c；1 台暂不可用');
    expect(screen.getByTestId('seat-device-status').textContent).toBe('Claude · node-a：已探活 · 版本 1.0.0 · 能力尚未实测');
    expect(screen.getByTestId('seat-device-status').getAttribute('data-state')).toBe('ready');

    fireEvent.change(select, { target: { value: 'dev-ssh-3' } });
    expect(screen.getByTestId('seat-device-status').textContent).toContain('Claude · node-c：已探活');
    fireEvent.click(screen.getByRole('button', { name: '添加席位' }));
    expect(onAdd).toHaveBeenCalledWith({ executableId: 'claude', aliasId: 'sonnet', effort: 'high', deviceId: 'dev-ssh-3' });
  });

  it('切换程序后按新程序重新筛选：已选设备不再可用时回退到第一台已探活的设备', () => {
    const onAdd = vi.fn();
    render(<SeatPicker executables={EXECUTABLES} aliases={ALIASES} inventory={inventory} onAdd={onAdd} />);
    fireEvent.change(deviceSelect(), { target: { value: 'dev-lan-2' } });
    fireEvent.change(screen.getByLabelText('席位可执行程序'), { target: { value: 'codex' } });
    const select = deviceSelect();
    expect(optionRows(select)).toEqual([
      ['Codex · 本机', false],
      ['Codex · node-a', false],
      ['Codex · node-b（未检测到此程序）', true],
      ['Codex · node-c（未检测到此程序）', true],
    ]);
    expect(select.value).toBe(SEAT_LOCAL_DEVICE);
    expect(screen.getByTestId('seat-device-summary').textContent).toBe('Codex 已在 2 台设备上探活：本机、node-a；2 台暂不可用');
    fireEvent.click(screen.getByRole('button', { name: '添加席位' }));
    expect(onAdd).toHaveBeenCalledWith({ executableId: 'codex', aliasId: 'gpt', effort: 'high', deviceId: SEAT_LOCAL_DEVICE });
  });

  it('离线与未启用的设备给出中文原因且不可选', () => {
    const mixed = buildSeatInventory({
      cli: CLI,
      devices: [...DEVICES.slice(0, 3), deviceView('dev-ssh-3', 'node-c', ['claude'], { enabled: false })],
      nodes: [nodeRow('dev-lan-1'), nodeRow('dev-lan-2', { online: false })],
    });
    render(<SeatPicker executables={EXECUTABLES} aliases={ALIASES} inventory={mixed} onAdd={vi.fn()} />);
    expect(optionRows(deviceSelect())).toEqual([
      ['Claude · node-a', false],
      ['Claude · 本机（未检测到此程序）', true],
      ['Claude · node-b（设备离线）', true],
      ['Claude · node-c（设备未启用）', true],
    ]);
    expect(screen.getByTestId('seat-device-summary').textContent).toBe('Claude 已在 1 台设备上探活：node-a；3 台暂不可用');
  });

  it('没有任何设备能运行所选程序时禁用添加，并说明原因', () => {
    const onAdd = vi.fn();
    const none = buildSeatInventory({ cli: [cliRow('claude', { state: 'missing' })], devices: [LOCAL_VIEW, deviceView('dev-lan-2', 'node-b', ['codex'])] });
    render(<SeatPicker executables={EXECUTABLES} aliases={ALIASES} inventory={none} onAdd={onAdd} />);
    const select = deviceSelect();
    expect(select.value).toBe('');
    expect(optionRows(select)[0]).toEqual(['没有可运行 Claude 的设备', false]);
    expect((screen.getByRole('button', { name: '添加席位' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('seat-device-summary').textContent).toBe('暂无设备探活到 Claude；2 台暂不可用');
    expect(screen.queryByTestId('seat-device-status')).toBeNull();
  });

  it('没有探测数据时不阻止选择：设备保持可选，状态行说明将在运行时确认', () => {
    const empty = buildSeatInventory({ extra: [{ id: 'mac-mini', label: 'Mac mini' }] });
    render(<SeatPicker executables={EXECUTABLES} aliases={ALIASES} inventory={empty} onAdd={vi.fn()} />);
    expect(optionRows(deviceSelect())).toEqual([
      ['Claude · 本机（暂无探测记录）', false],
      ['Claude · Mac mini（尚未探测可用工具）', false],
    ]);
    expect(deviceSelect().value).toBe(SEAT_LOCAL_DEVICE);
    expect(screen.queryByTestId('seat-device-summary')).toBeNull();
    expect(screen.getByTestId('seat-device-status').textContent).toContain('是否可用将在运行时确认');
    expect(seatDeviceSummary('Claude', [])).toBeNull();
  });
});

describe('SlotSeatSection · 设备库存接入', () => {
  function node(binding: NodeBinding | null = null): WorkflowNode {
    return {
      id: 'n1', label: '执行', kind: 'execute', slot: null, writePermission: 'sandbox_write', promptTemplate: '', binding, x: 0, y: 0,
    };
  }

  it('合并 cli_status / device_list / node_status：设备选项按库存筛选，已有席位的设备不可用时显示原因徽标', async () => {
    ipcMock.nodeStatus.mockResolvedValue([...NODES.slice(0, 2), nodeRow('dev-ssh-3', { runner: 'ssh', online: false })]);
    const setBinding = vi.fn();
    const binding: NodeBinding = {
      deviceId: null, driverId: null, modelId: null, effort: null, allowCrossVendorFallback: false, allowUnverifiedModels: false,
      seats: [{ executableId: 'claude', aliasId: 'sonnet', effort: 'high', deviceId: 'dev-ssh-3' }],
    };
    render(
      <SlotSeatSection
        node={node(binding)}
        onChange={vi.fn()}
        setBinding={setBinding}
        executables={EXECUTABLES}
        devices={[{ id: 'dev-lan-1', label: 'node-a' }]}
        aliases={ALIASES}
      />,
    );
    await waitFor(() =>
      expect(optionRows(deviceSelect())).toEqual([
        ['Claude · node-a', false],
        ['Claude · node-b', false],
        ['Claude · 本机（未检测到此程序）', true],
        ['Claude · node-c（设备离线）', true],
      ]),
    );
    expect(ipcMock.deviceList).toHaveBeenCalledTimes(1);
    expect(ipcMock.exeCapsList).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('seat-device-badge').textContent).toBe('node-c：设备离线');
    expect(screen.getByText('设备 node-c')).toBeTruthy();

    fireEvent.change(deviceSelect(), { target: { value: 'dev-lan-2' } });
    fireEvent.click(screen.getByRole('button', { name: '添加席位' }));
    expect(setBinding).toHaveBeenCalledWith({
      seats: [...binding.seats, { executableId: 'claude', aliasId: 'sonnet', effort: 'high', deviceId: 'dev-lan-2' }],
    });
    expect(screen.getByTestId('seat-add-note').textContent).toBe('已添加第 2 个席位：Claude · sonnet · 高 @ node-b');
  });

  it('设备列表读取失败时静默降级：宿主提供的设备仍可选', async () => {
    ipcMock.deviceList.mockRejectedValue({ code: 'NOT_IMPLEMENTED', message: 'missing', retryable: false });
    ipcMock.cliStatus.mockRejectedValue({ code: 'NOT_IMPLEMENTED', message: 'missing', retryable: false });
    ipcMock.nodeStatus.mockRejectedValue({ code: 'NOT_IMPLEMENTED', message: 'missing', retryable: false });
    render(
      <SlotSeatSection
        node={node()}
        onChange={vi.fn()}
        setBinding={vi.fn()}
        executables={EXECUTABLES}
        devices={[{ id: 'mac-mini', label: 'Mac mini' }]}
        aliases={ALIASES}
      />,
    );
    await waitFor(() => expect(ipcMock.deviceList).toHaveBeenCalled());
    expect(optionRows(deviceSelect())).toEqual([
      ['Claude · 本机（暂无探测记录）', false],
      ['Claude · Mac mini（尚未探测可用工具）', false],
    ]);
    expect(screen.queryByTestId('seat-device-badge')).toBeNull();
  });
});
