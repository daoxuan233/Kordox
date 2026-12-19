/**
 * FE-N1 · 席位库存（state/seatInventory）：cli_status + device_list + node_status + exe_caps_list 的合并、
 * 设备可用性判定与中文原因、默认设备选择；全部由数据驱动，不依赖任何内置厂商清单。
 */

import { describe, expect, it, vi } from 'vitest';
import type { CliStatus, DeviceView, ExeCaps, ExeCapsEntry, NodeStatus } from '../../ipc/types';
import {
  LOCAL_DEVICE_LABEL,
  SEAT_LOCAL_DEVICE,
  buildSeatInventory,
  defaultSeatDevice,
  seatCaps,
  seatDeviceLabel,
  seatDeviceOptions,
  seatVerified,
} from '../seatInventory';

vi.mock('../../ipc/client', () => ({ ipc: {} }));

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

const LOCAL_VIEW: DeviceView = {
  ...deviceView(SEAT_LOCAL_DEVICE, 'Local', []), transportKind: 'local', endpoint: { kind: 'local' }, lastSeenAt: null,
};

/** 4 台设备：本机（未装 claude，装有 codex）+ node-a / node-b / node-c（均装有 claude，node-a 另装 codex）。 */
function fourDevices() {
  return buildSeatInventory({
    cli: [cliRow('claude', { state: 'missing' }), cliRow('codex', { version: '0.171.0' })],
    devices: [
      LOCAL_VIEW,
      deviceView('dev-lan-1', 'node-a', ['claude', 'codex']),
      deviceView('dev-lan-2', 'node-b', ['claude']),
      deviceView('dev-ssh-3', 'node-c', ['claude'], { transportKind: 'ssh' }),
    ],
    nodes: [nodeRow('local', { runner: 'local' }), nodeRow('dev-lan-1'), nodeRow('dev-lan-2'), nodeRow('dev-ssh-3', { runner: 'ssh' })],
  });
}

const VERIFIED = { declared: true, declaredBy: 'probe', verified: { via: 'probe', at: 1, probeVersion: 1 } };
const UNVERIFIED = { declared: true, declaredBy: 'manifest', verified: null };

function caps(flag: typeof VERIFIED | typeof UNVERIFIED): ExeCaps {
  return {
    headlessEdit: flag, sandbox: { ...flag, declared: { kind: 'wrappable' } }, supportsFreshSession: flag,
    supportsJsonSchema: flag, supportsMcp: flag, readsAgentsMd: flag, deliveries: [], launch: null,
  } as ExeCaps;
}

describe('席位库存 · 合并', () => {
  it('本机总在首位，其余按 device_list → node_status → 宿主补充去重；本机传输节点不重复列出', () => {
    const inventory = buildSeatInventory({
      devices: [LOCAL_VIEW, deviceView('dev-lan-1', 'node-a', ['claude'])],
      nodes: [nodeRow('local', { runner: 'local' }), nodeRow('dev-lan-1', { display: '旧名称' }), nodeRow('studio', { runner: 'ssh', display: 'Studio' })],
      extra: [{ id: 'dev-lan-1', label: '重复' }, { id: 'mac-mini', label: 'Mac mini' }],
    });
    expect(inventory.devices.map((device) => [device.id, device.label])).toEqual([
      [SEAT_LOCAL_DEVICE, LOCAL_DEVICE_LABEL],
      ['dev-lan-1', 'node-a'],
      ['studio', 'Studio'],
      ['mac-mini', 'Mac mini'],
    ]);
    expect(seatDeviceLabel(inventory, 'studio')).toBe('Studio');
    expect(seatDeviceLabel(inventory, 'gone')).toBe('gone');
  });

  it('没有任何数据时只有本机，状态为暂无定论且可选', () => {
    const inventory = buildSeatInventory();
    expect(inventory.devices.map((device) => device.id)).toEqual([SEAT_LOCAL_DEVICE]);
    const [local] = seatDeviceOptions(inventory, 'codex', 'Codex');
    expect(local.support).toEqual({ state: 'unknown', selectable: true, reason: '暂无探测记录', version: null });
    expect(defaultSeatDevice([local], '')).toBe(SEAT_LOCAL_DEVICE);
  });
});

describe('席位库存 · 4 台设备中 3 台装有同名工具', () => {
  it('同名工具在多台设备上各占一项：已探活的设备可选，本机未检测到此程序时注明原因且不可选', () => {
    const options = seatDeviceOptions(fourDevices(), 'claude', 'Claude');
    expect(options.map((option) => option.label)).toEqual(['Claude · 本机', 'Claude · node-a', 'Claude · node-b', 'Claude · node-c']);
    expect(options.map((option) => option.support.state)).toEqual(['missing', 'ready', 'ready', 'ready']);
    expect(options.filter((option) => option.support.selectable).map((option) => option.id)).toEqual(['dev-lan-1', 'dev-lan-2', 'dev-ssh-3']);
    expect(options[0].support.reason).toBe('未检测到此程序');
    expect(options[1].support).toMatchObject({ reason: '已探活', version: '1.0.0' });
    // 默认设备：本机不可选时取第一台已探活的设备；仍可选的已选设备保持不变
    expect(defaultSeatDevice(options, '')).toBe('dev-lan-1');
    expect(defaultSeatDevice(options, 'dev-ssh-3')).toBe('dev-ssh-3');
    expect(defaultSeatDevice(options, SEAT_LOCAL_DEVICE)).toBe('dev-lan-1');
  });

  it('换一个程序重新判定：本机以 cli_status 为准，远端以各设备探测到的执行器为准', () => {
    const options = seatDeviceOptions(fourDevices(), 'codex', 'Codex');
    expect(options.map((option) => [option.label, option.support.state])).toEqual([
      ['Codex · 本机', 'ready'],
      ['Codex · node-a', 'ready'],
      ['Codex · node-b', 'missing'],
      ['Codex · node-c', 'missing'],
    ]);
    expect(options[0].support.version).toBe('0.171.0');
    expect(defaultSeatDevice(options, '')).toBe(SEAT_LOCAL_DEVICE);
  });

  it('未启用 / 离线 / 本机按策略停用：分别给出中文原因且不可选', () => {
    const inventory = buildSeatInventory({
      cli: [cliRow('claude', { localEnabled: false, disabledReason: 'POLICY_LOCKED' })],
      devices: [
        LOCAL_VIEW,
        deviceView('dev-lan-1', 'node-a', ['claude']),
        deviceView('dev-lan-2', 'node-b', ['claude']),
        deviceView('dev-ssh-3', 'node-c', ['claude'], { enabled: false }),
      ],
      nodes: [nodeRow('dev-lan-1'), nodeRow('dev-lan-2', { online: false }), nodeRow('dev-ssh-3', { enabled: false })],
    });
    const options = seatDeviceOptions(inventory, 'claude', 'Claude');
    expect(options.map((option) => [option.deviceLabel, option.support.state, option.support.reason, option.support.selectable])).toEqual([
      ['本机', 'disabled', '已按安全策略停用', false],
      ['node-a', 'ready', '已探活', true],
      ['node-b', 'offline', '设备离线', false],
      ['node-c', 'disabled', '设备未启用', false],
    ]);
    // 内部策略代号不出现在界面原因中
    expect(options.every((option) => !option.support.reason.includes('POLICY_LOCKED'))).toBe(true);
    expect(defaultSeatDevice(options, 'dev-lan-2')).toBe('dev-lan-1');
  });

  it('所有设备都不可用时没有默认设备', () => {
    const options = seatDeviceOptions(fourDevices(), 'acme-cli', 'Acme');
    expect(options.map((option) => option.support.state)).toEqual(['unknown', 'missing', 'missing', 'missing']);
    // 本机没有 acme-cli 的 cli_status 行 → 暂无定论（可选）
    expect(defaultSeatDevice(options, '')).toBe(SEAT_LOCAL_DEVICE);
    const remoteOnly = options.slice(1);
    expect(defaultSeatDevice(remoteOnly, '')).toBe('');
  });
});

describe('席位库存 · 数据驱动', () => {
  it('任意可执行程序 ID 只按数据判定：节点上报的工具、配置节点、尚未探测的设备', () => {
    const inventory = buildSeatInventory({
      cli: [cliRow('acme-cli', { state: 'error', version: '2.0.0' })],
      devices: [
        LOCAL_VIEW,
        // 设备尚未探测到执行器：退回节点上报的工具
        deviceView('dev-lan-1', 'node-a', [], { lastSeenAt: null }),
        // 既没有执行器也没有节点上报：尚未探测
        deviceView('dev-lan-2', 'node-b', [], { lastSeenAt: null }),
      ],
      nodes: [nodeRow('dev-lan-1', { agents: ['acme-cli'], online: null }), nodeRow('cfg-remote', { runner: 'ssh', agents: ['acme-cli'] })],
    });
    const options = seatDeviceOptions(inventory, 'acme-cli', 'Acme');
    expect(options.map((option) => [option.id, option.support.state, option.support.reason])).toEqual([
      [SEAT_LOCAL_DEVICE, 'error', '探测出错'],
      ['dev-lan-1', 'ready', '已探活'],
      ['dev-lan-2', 'unknown', '尚未探测可用工具'],
      ['cfg-remote', 'ready', '已探活'],
    ]);
    expect(options[0].support).toMatchObject({ selectable: true, version: '2.0.0' });
    // 同一库存中没有任何数据提到的程序在已探测设备上视为未检测到，不因名称特殊而放行
    expect(seatDeviceOptions(inventory, 'claude', 'Claude').map((option) => option.support.state)).toEqual([
      'unknown', 'missing', 'unknown', 'missing',
    ]);
  });

  it('本机没有 cli_status 行时退回本机设备的执行器记录；cli_status 状态未知时为尚未探测', () => {
    const local = { ...LOCAL_VIEW, executors: deviceView('x', 'x', ['acme-cli']).executors };
    const inventory = buildSeatInventory({ cli: [cliRow('other', { state: 'unknown' })], devices: [local] });
    expect(seatDeviceOptions(inventory, 'acme-cli', 'Acme')[0].support.state).toBe('ready');
    expect(seatDeviceOptions(inventory, 'other', 'Other')[0].support).toMatchObject({ state: 'unknown', reason: '尚未探测' });
  });
});

describe('席位库存 · 能力实测', () => {
  it('按（程序, 设备）读取能力记录：缺记录或任一关键能力未实测都视为未实测', () => {
    const entries: ExeCapsEntry[] = [
      { executableId: 'claude', deviceId: 'dev-lan-1', caps: caps(VERIFIED) },
      { executableId: 'claude', deviceId: 'dev-lan-2', caps: caps(UNVERIFIED) },
    ];
    const inventory = { ...fourDevices(), caps: entries };
    expect(seatDeviceOptions(inventory, 'claude', 'Claude').map((option) => option.verified)).toEqual([false, true, false, false]);
    expect(seatVerified(seatCaps({ executableId: 'claude', deviceId: 'dev-lan-1' }, entries))).toBe(true);
    expect(seatCaps({ executableId: 'claude', deviceId: 'dev-ssh-3' }, entries)).toBeNull();
    expect(seatVerified(null)).toBe(false);
  });
});
