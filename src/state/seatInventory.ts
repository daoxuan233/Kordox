/**
 * 执行席位的设备库存（FE-N1）：回答「某个可执行程序能否在某台设备上运行」，供 SeatPicker 过滤与标注设备选项。
 *
 * 合并四路现有数据（均为既有 IPC，各自容错）：
 * - cli_status：本机各可执行程序的探测结果（state）与是否允许在本机运行（localEnabled，由安全策略决定）；
 * - device_list：各设备的启用状态与探测到的执行器（executors[].driverId）；
 * - node_status：设备在线状态（device_list 的设备 ID 与 node_status 的节点 ID 一致）；配置中声明、尚未登记为设备的
 *   远端节点按其 agents 补入；
 * - exe_caps_list：（可执行程序, 设备）的能力实测记录（席位是否「能力未实测」）。
 *
 * 纪律：完全由数据驱动——不内置任何厂商名或工具清单，可执行程序只按 ID 与各数据源的记录比对；
 * 数据尚未读取、读取失败或没有探测记录时状态为「未知」，不阻止选择，最终是否可用由调度在运行时判定。
 */

import { useEffect, useMemo, useState } from 'react';
import { ipc } from '../ipc/client';
import type { CliStatus, DeviceView, ExeCaps, ExeCapsEntry, ExecutionSeat, NodeStatus } from '../ipc/types';
import { useCliStatusStore } from './cliStatus';

/** 本机设备 ID（与后端席位 deviceId、device_list 内置本机设备一致）。 */
export const SEAT_LOCAL_DEVICE = 'local';

/** 本机设备的界面名称。 */
export const LOCAL_DEVICE_LABEL = '本机';

/**
 * 某可执行程序在某台设备上的状态：
 * - ready：该设备已探活此程序；
 * - unknown：暂无定论（读取中 / 尚未探测 / 没有探测记录），可选；
 * - error：探测出错（程序存在但探活异常），可选但运行时可能失败；
 * - missing：该设备未检测到此程序，不可选；
 * - disabled：设备未启用，或本机按安全策略停用此程序，不可选；
 * - offline：设备离线，不可选。
 */
export type SeatDeviceState = 'ready' | 'unknown' | 'error' | 'missing' | 'disabled' | 'offline';

export interface SeatDeviceSupport {
  state: SeatDeviceState;
  /** 是否可作为席位设备选择（ready / unknown / error）。 */
  selectable: boolean;
  /** 自然中文的状态说明，如「已探活」「未检测到此程序」「设备离线」。 */
  reason: string;
  /** 探测到的版本（若有）。 */
  version: string | null;
}

export interface SeatInventoryDevice {
  id: string;
  /** 界面名称：本机 / 设备显示名 / 设备 ID。 */
  label: string;
  local: boolean;
  enabled: boolean;
  /** 在线状态；null 表示未记录。 */
  online: boolean | null;
  /** 该设备探测到的可执行程序（ID → 版本）；null 表示尚无探测记录。 */
  executors: ReadonlyMap<string, string | null> | null;
}

export interface SeatInventory {
  /** 设备（本机总在首位，其余按 device_list → node_status → 宿主补充的顺序去重）。 */
  devices: readonly SeatInventoryDevice[];
  /** 本机 CLI 状态；null 表示尚未读取。 */
  cli: readonly CliStatus[] | null;
  /** 能力实测记录。 */
  caps: readonly ExeCapsEntry[];
}

/** 宿主已知的设备选项（如编辑器由 node_status 汇总的设备）。 */
export interface SeatDeviceHint {
  id: string;
  label: string;
}

export interface SeatInventorySources {
  cli?: readonly CliStatus[] | null;
  devices?: readonly DeviceView[] | null;
  nodes?: readonly NodeStatus[] | null;
  caps?: readonly ExeCapsEntry[] | null;
  /** 库存中没有的宿主设备按「未知」补入（不因数据缺失而丢失原有选项）。 */
  extra?: readonly SeatDeviceHint[];
}

/* ───────────────────────── 能力实测 ───────────────────────── */

/** 判定「能力已实测」所需的关键能力（与席位徽标一一对应）。 */
export const SEAT_CAP_KEYS = ['headlessEdit', 'sandbox', 'supportsJsonSchema', 'supportsMcp'] as const satisfies readonly (keyof ExeCaps)[];

export type SeatCapKey = (typeof SEAT_CAP_KEYS)[number];

export function seatCaps(seat: Pick<ExecutionSeat, 'executableId' | 'deviceId'>, entries: readonly ExeCapsEntry[]): ExeCaps | null {
  return entries.find((entry) => entry.executableId === seat.executableId && entry.deviceId === seat.deviceId)?.caps ?? null;
}

/** 席位是否已实测：找不到能力记录或任一关键能力未经实测都视为未实测。 */
export function seatVerified(caps: ExeCaps | null): boolean {
  return caps !== null && SEAT_CAP_KEYS.every((key) => caps[key].verified !== null);
}

/* ───────────────────────── 合并 ───────────────────────── */

function executorMap(ids: Iterable<readonly [string, string | null]>): ReadonlyMap<string, string | null> | null {
  const map = new Map<string, string | null>();
  for (const [id, version] of ids) if (id !== '' && !map.has(id)) map.set(id, version);
  return map.size > 0 ? map : null;
}

/** 合并 cli_status / device_list / node_status / exe_caps_list 为席位库存（纯函数）。 */
export function buildSeatInventory(sources: SeatInventorySources = {}): SeatInventory {
  const nodes = sources.nodes ?? [];
  const nodeOf = (id: string): NodeStatus | undefined => nodes.find((node) => node.id === id);
  const devices: SeatInventoryDevice[] = [];
  const has = (id: string): boolean => devices.some((device) => device.id === id);

  const localView = sources.devices?.find((device) => device.id === SEAT_LOCAL_DEVICE);
  devices.push({
    id: SEAT_LOCAL_DEVICE,
    label: LOCAL_DEVICE_LABEL,
    local: true,
    enabled: localView?.enabled ?? true,
    online: null,
    executors: executorMap((localView?.executors ?? []).map((row) => [row.driverId, row.version] as const)),
  });

  for (const view of sources.devices ?? []) {
    if (view.id === '' || has(view.id)) continue;
    const node = nodeOf(view.id);
    // 设备尚未探测到执行器时，退回节点上报的工具（node_status.agents）
    const executors =
      executorMap(view.executors.map((row) => [row.driverId, row.version] as const)) ??
      executorMap((node?.agents ?? []).map((agent) => [agent, null] as const));
    devices.push({
      id: view.id,
      label: view.displayName.trim() || view.id,
      local: false,
      enabled: view.enabled,
      online: node?.online ?? null,
      executors,
    });
  }

  for (const node of nodes) {
    if (node.id === '' || node.runner === 'local' || has(node.id)) continue;
    devices.push({
      id: node.id,
      label: node.display.trim() || node.id,
      local: false,
      enabled: node.enabled,
      online: node.online,
      executors: executorMap(node.agents.map((agent) => [agent, null] as const)),
    });
  }

  for (const hint of sources.extra ?? []) {
    if (hint.id === '' || has(hint.id)) continue;
    devices.push({ id: hint.id, label: hint.label || hint.id, local: false, enabled: true, online: null, executors: null });
  }

  return { devices, cli: sources.cli ?? null, caps: sources.caps ?? [] };
}

/* ───────────────────────── 判定 ───────────────────────── */

function support(state: SeatDeviceState, reason: string, version: string | null = null): SeatDeviceSupport {
  return { state, selectable: state === 'ready' || state === 'unknown' || state === 'error', reason, version };
}

const READY_REASON = '已探活';
const NO_RECORD_REASON = '暂无探测记录';

/** 某可执行程序在某台设备上的状态与中文原因。 */
export function seatDeviceSupport(
  inventory: Pick<SeatInventory, 'cli'>,
  device: SeatInventoryDevice,
  executableId: string,
): SeatDeviceSupport {
  if (device.local) {
    const row = inventory.cli?.find((item) => item.executable === executableId);
    if (row) {
      if (!row.localEnabled) return support('disabled', '已按安全策略停用');
      switch (row.state) {
        case 'ready':
          return support('ready', READY_REASON, row.version);
        case 'missing':
          return support('missing', '未检测到此程序');
        case 'error':
          return support('error', '探测出错', row.version);
        default:
          return support('unknown', '尚未探测');
      }
    }
    if (!device.enabled) return support('disabled', '设备未启用');
    if (device.executors?.has(executableId)) return support('ready', READY_REASON, device.executors.get(executableId) ?? null);
    return support('unknown', NO_RECORD_REASON);
  }
  if (!device.enabled) return support('disabled', '设备未启用');
  if (device.online === false) return support('offline', '设备离线');
  if (device.executors === null) return support('unknown', '尚未探测可用工具');
  if (device.executors.has(executableId)) return support('ready', READY_REASON, device.executors.get(executableId) ?? null);
  return support('missing', '未检测到此程序');
}

export interface SeatDeviceOption {
  /** 设备 ID（即席位 deviceId）。 */
  id: string;
  deviceLabel: string;
  /** 选项名称：「<程序> · <设备>」，如「Claude · node-a」。 */
  label: string;
  support: SeatDeviceSupport;
  /** 该（程序, 设备）的能力是否已实测。 */
  verified: boolean;
}

/** 某可执行程序的设备选项（保持库存设备顺序）；`executableLabel` 为界面名称。 */
export function seatDeviceOptions(inventory: SeatInventory, executableId: string, executableLabel: string): SeatDeviceOption[] {
  return inventory.devices.map((device) => ({
    id: device.id,
    deviceLabel: device.label,
    label: `${executableLabel} · ${device.label}`,
    support: seatDeviceSupport(inventory, device, executableId),
    verified: seatVerified(seatCaps({ executableId, deviceId: device.id }, inventory.caps)),
  }));
}

/** 默认设备：沿用当前选择（仍可选时）→ 第一个已探活的设备 → 第一个可选设备；都没有时为空串。 */
export function defaultSeatDevice(options: readonly SeatDeviceOption[], picked: string): string {
  const selectable = options.filter((option) => option.support.selectable);
  if (selectable.some((option) => option.id === picked)) return picked;
  return (selectable.find((option) => option.support.state === 'ready') ?? selectable[0])?.id ?? '';
}

/** 设备 ID → 界面名称（库存中没有时返回 ID 本身）。 */
export function seatDeviceLabel(inventory: Pick<SeatInventory, 'devices'>, deviceId: string): string {
  return inventory.devices.find((device) => device.id === deviceId)?.label ?? deviceId;
}

/* ───────────────────────── 读取 ───────────────────────── */

const NO_HINTS: readonly SeatDeviceHint[] = [];

/**
 * 读取并合并席位库存：cli_status / node_status 取自全局 CLI 状态 store（boot 已读取并由事件桥持续更新，
 * 这里只做幂等的补读）；device_list 与 exe_caps_list 在挂载时各读取一次，读取失败（后端较旧、命令缺失）静默降级。
 */
export function useSeatInventory(extra: readonly SeatDeviceHint[] = NO_HINTS): SeatInventory {
  const cli = useCliStatusStore((state) => state.cli);
  const nodes = useCliStatusStore((state) => state.nodes);
  const [devices, setDevices] = useState<readonly DeviceView[] | null>(null);
  const [caps, setCaps] = useState<readonly ExeCapsEntry[]>([]);

  useEffect(() => {
    let alive = true;
    void useCliStatusStore.getState().load();
    Promise.resolve()
      .then(() => ipc.exeCapsList())
      .then((list) => {
        if (alive && list && Array.isArray(list.entries)) setCaps(list.entries);
      })
      .catch(() => undefined);
    Promise.resolve()
      .then(() => ipc.deviceList())
      .then((list) => {
        if (alive && Array.isArray(list)) setDevices(list);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  return useMemo(() => buildSeatInventory({ cli, nodes, devices, caps, extra }), [cli, nodes, devices, caps, extra]);
}
