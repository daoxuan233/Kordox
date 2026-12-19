/**
 * V1.2 · 跨端算力设备与本机算力共享的开发态 mock（device_* / local_share_*）。
 *
 * - 仅由 ./index.ts 引用（开发构建且 VITE_IPC_MOCK=1 时可达；生产产物不含本目录，FA-12）。
 * - 设备列表 = 内置本机设备（id = 'local'，执行器取自 cli_status 中本机可用的 CLI）+ 1 台可演示的 SSH 远端
 *   + 运行期经 device_add_ssh / device_pair_lan 加入的设备。运行期加入且启用的设备同步反映到 node_status
 *   （runner = 接入方式），移除时一并撤下；初始示例设备不写入 node_status，既有节点断言保持不变。
 * - local_share_toggle：开启时生成可读监听地址、6 位数字一次性配对码与 64 位十六进制节点指纹；关闭时清空。
 * - 失败一律以后端 AppError 的序列化形状 reject（与 index.ts 的 fail 一致）。这是开发态模拟，**不是事实来源**。
 */

import type {
  AppErrorPayload,
  CliStatus,
  CommandReq,
  DeviceView,
  ErrorCode,
  LocalShareStatus,
  NodeDriverProbeResult,
  NodeStatus,
  SshMode,
  WireCommandRes,
} from '../types';
import { T0, sha256Hex, type MockState } from './fixtures';

export type DeviceCommand =
  | 'device_list'
  | 'device_add_ssh'
  | 'device_pair_lan'
  | 'device_remove'
  | 'local_share_status'
  | 'local_share_toggle';

export interface DeviceMockState {
  /** 本机以外的设备（本机设备由 device_list 按当前 cli_status 即时生成）。 */
  devices: DeviceView[];
  localShare: LocalShareStatus;
  /** 运行期加入的设备 ID（只有这些会同步到 node_status）。 */
  mirrored: Set<string>;
  serial: number;
}

export type DeviceHandlers = {
  [C in DeviceCommand]: (req: CommandReq<C>) => WireCommandRes<C>;
};

/** 演示用 SSH 远端（初始即在列表中；不写入 node_status）。 */
export const DEMO_DEVICE_ID = 'dev-ssh-studio';
/** 本机算力共享的缺省监听地址（mock）。 */
export const MOCK_SHARE_ADDRESS = '192.168.1.42:49210';

const PAIR_CODE_RE = /^\d{6}$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/i;
const ADDRESS_RE = /^[A-Za-z0-9._-]+:\d{1,5}$/;
const SSH_TARGET_RE = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+$/;

function fail(code: ErrorCode, message: string, detail?: unknown, retryable = false): never {
  const payload: AppErrorPayload = { code, message, retryable };
  if (detail !== undefined) payload.detail = detail;
  throw payload;
}

const DRIVER_CATALOG: Readonly<Record<string, { models: string[]; providers: string[]; version: string }>> = {
  claude: { models: ['claude-opus-5-5', 'claude-sonnet-5'], providers: ['anthropic'], version: '3.1.0 (Claude Code)' },
  codex: { models: ['gpt-5.5-codex'], providers: ['openai'], version: 'codex-cli 0.171.0' },
  agy: { models: ['gemini-4-pro'], providers: ['google'], version: 'agy 1.2.3' },
};

function executor(driverId: string, os: string, at: number): NodeDriverProbeResult {
  const entry = DRIVER_CATALOG[driverId];
  const dir = os === 'windows' ? 'C:\\Users\\dev\\bin\\' : os === 'macos' ? '/opt/homebrew/bin/' : '/usr/local/bin/';
  return {
    driverId,
    resolvedPath: `${dir}${driverId}${os === 'windows' ? '.exe' : ''}`,
    version: entry?.version ?? null,
    models: [...(entry?.models ?? [])],
    providers: [...(entry?.providers ?? [])],
    lastProbedAt: at,
  };
}

/** 按 SSH 目标模拟探测：含 mac → macOS（claude / codex）；含 win → Windows（codex / agy）；其余 → Linux（三者皆有）。 */
function guessHost(target: string): { os: string; arch: string; drivers: string[] } {
  const host = target.toLowerCase();
  if (/mac|studio|mbp|darwin/.test(host)) return { os: 'macos', arch: 'aarch64', drivers: ['claude', 'codex'] };
  if (/win|pc-/.test(host)) return { os: 'windows', arch: 'x86_64', drivers: ['codex', 'agy'] };
  return { os: 'linux', arch: 'x86_64', drivers: ['codex', 'agy', 'claude'] };
}

function hostOf(target: string): string {
  const at = target.lastIndexOf('@');
  return at >= 0 ? target.slice(at + 1) : target;
}

/** 由种子派生的确定性 6 位配对码（100000–999999，永不为 000000）。 */
function pairCodeFrom(seed: string): string {
  return String((parseInt(sha256Hex(seed).slice(0, 8), 16) % 900_000) + 100_000);
}

export function createDeviceState(): DeviceMockState {
  return {
    devices: [
      {
        id: DEMO_DEVICE_ID,
        displayName: 'Mac Studio（工作室）',
        os: 'macos',
        arch: 'aarch64',
        transportKind: 'ssh',
        endpoint: { kind: 'ssh', target: 'dev@mac-studio.local', port: null, mode: 'asnode' },
        pubkey: sha256Hex('device:demo-ssh'),
        enabled: true,
        lastSeenAt: T0,
        executors: [executor('claude', 'macos', T0), executor('codex', 'macos', T0)],
      },
    ],
    localShare: { enabled: false, address: null, fingerprint: null, pairCode: null, pairedControllers: 0 },
    mirrored: new Set(),
    serial: 0,
  };
}

/**
 * 远端传输 ID：别名快照中的非本机 runner 与节点上报的非本机 runner（与 index.ts · remoteTransportsOf、
 * state/nodes · remoteTransportIds 同口径，不写死任何特定传输）。它们在 cli_status 中以通道行出现，不是本机 CLI。
 */
function remoteTransports(state: Pick<MockState, 'aliases' | 'nodes'>): Set<string> {
  const ids = new Set<string>();
  for (const runner of state.aliases.runners) if (runner.id !== 'local') ids.add(runner.id);
  for (const node of state.nodes) if (node.runner !== 'local') ids.add(node.runner);
  return ids;
}

/** 本机设备：执行器 = cli_status 中本机已就绪、允许本机运行的 CLI（不含远端传输的通道行）。 */
function localDevice(cli: readonly CliStatus[], transports: ReadonlySet<string>): DeviceView {
  const executors = cli
    .filter((row) => row.state === 'ready' && row.localEnabled && !transports.has(row.executable))
    .map((row): NodeDriverProbeResult => ({
      driverId: row.executable,
      resolvedPath: row.resolvedPath ?? '',
      version: row.version,
      models: [...(DRIVER_CATALOG[row.executable]?.models ?? [])],
      providers: [...(DRIVER_CATALOG[row.executable]?.providers ?? [])],
      lastProbedAt: row.lastProbeAt ?? T0,
    }));
  return {
    id: 'local',
    displayName: 'Local',
    os: 'windows',
    arch: 'x86_64',
    transportKind: 'local',
    endpoint: { kind: 'local' },
    pubkey: null,
    enabled: true,
    lastSeenAt: null,
    executors,
  };
}

function nodeOf(device: DeviceView): NodeStatus {
  return {
    id: device.id,
    display: device.displayName,
    runner: device.transportKind,
    enabled: device.enabled,
    online: device.lastSeenAt === null ? null : true,
    agents: device.executors.map(({ driverId }) => driverId),
    providers: [...new Set(device.executors.flatMap(({ providers }) => providers))],
    runningSpans: 0,
    maxConcurrent: 4,
    lastProbeAt: device.lastSeenAt,
    detail: null,
  };
}

export function createDeviceHandlers(
  state: Pick<MockState, 'cli' | 'nodes' | 'aliases'>,
  devices: DeviceMockState,
  publishNodes: () => void,
): DeviceHandlers {
  const nextId = (kind: 'ssh' | 'lan'): string => {
    devices.serial += 1;
    return `dev-${kind}-${devices.serial}`;
  };

  const register = (device: DeviceView): DeviceView => {
    devices.devices.push(device);
    devices.mirrored.add(device.id);
    if (device.enabled) {
      state.nodes.push(nodeOf(device));
      publishNodes();
    }
    return device;
  };

  return {
    device_list: () => [localDevice(state.cli, remoteTransports(state)), ...devices.devices],

    device_add_ssh: (req) => {
      const target = typeof req?.target === 'string' ? req.target.trim() : '';
      if (target === '') fail('INVALID_ARGUMENT', 'SSH target is required');
      if (!SSH_TARGET_RE.test(target)) fail('UNSAFE_ARGUMENT', 'SSH target contains unsupported characters', { target });
      const port = req.port ?? null;
      if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        fail('INVALID_ARGUMENT', 'SSH port must be within 1..=65535', { port });
      }
      const mode: SshMode = req.mode ?? 'asnode';
      if (mode !== 'asnode' && mode !== 'direct') fail('INVALID_ARGUMENT', 'Unknown SSH mode', { mode });
      if (devices.devices.some(({ endpoint }) => endpoint.kind === 'ssh' && endpoint.target === target && endpoint.port === port)) {
        fail('INVALID_ARGUMENT', 'This SSH host has already been added', { target });
      }
      const host = hostOf(target);
      if (/unreachable|offline|timeout/i.test(host) && req.skipProbe !== true) {
        fail('NODE_UNAVAILABLE', `Could not reach ${host} over SSH (mock)`, { target }, true);
      }
      const guess = guessHost(host);
      const at = Date.now();
      const skip = req.skipProbe === true;
      return register({
        id: nextId('ssh'),
        displayName: req.displayName?.trim() || host,
        os: req.os?.trim() || guess.os,
        arch: req.arch?.trim() || guess.arch,
        transportKind: 'ssh',
        endpoint: { kind: 'ssh', target, port, mode },
        pubkey: null,
        enabled: true,
        lastSeenAt: skip ? null : at,
        executors: skip ? [] : guess.drivers.map((driverId) => executor(driverId, guess.os, at)),
      });
    },

    device_pair_lan: (req) => {
      const address = typeof req?.address === 'string' ? req.address.trim() : '';
      if (!ADDRESS_RE.test(address)) fail('INVALID_ARGUMENT', 'LAN address must look like host:port', { address });
      const pairCode = typeof req.pairCode === 'string' ? req.pairCode.trim() : '';
      if (!PAIR_CODE_RE.test(pairCode)) fail('INVALID_ARGUMENT', 'Pair code must be 6 digits');
      if (pairCode === '000000') fail('REMOTE_AUTH_FAILED', 'Pair code was rejected or has expired (mock)');
      const fingerprint = req.fingerprint?.trim() || null;
      if (fingerprint !== null && !FINGERPRINT_RE.test(fingerprint)) {
        fail('INVALID_ARGUMENT', 'Fingerprint must be 64 hexadecimal characters');
      }
      if (devices.devices.some(({ endpoint }) => endpoint.kind === 'lan' && endpoint.address === address)) {
        fail('INVALID_ARGUMENT', 'This device has already been paired', { address });
      }
      const at = Date.now();
      const host = address.slice(0, address.lastIndexOf(':'));
      return register({
        id: nextId('lan'),
        displayName: `局域网设备 ${host}`,
        os: 'linux',
        arch: 'x86_64',
        transportKind: 'lan',
        endpoint: { kind: 'lan', address },
        pubkey: (fingerprint ?? sha256Hex(`lan:${address}`)).toLowerCase(),
        enabled: true,
        lastSeenAt: at,
        executors: [executor('codex', 'linux', at), executor('agy', 'linux', at)],
      });
    },

    device_remove: (req) => {
      const id = typeof req?.id === 'string' ? req.id : '';
      if (id === 'local') fail('INVALID_ARGUMENT', 'The built-in local device cannot be removed');
      const index = devices.devices.findIndex((device) => device.id === id);
      if (index < 0) fail('NOT_FOUND', 'Device not found', { id });
      devices.devices.splice(index, 1);
      if (devices.mirrored.delete(id)) {
        const at = state.nodes.findIndex((node) => node.id === id);
        if (at >= 0) state.nodes.splice(at, 1);
        publishNodes();
      }
    },

    local_share_status: () => devices.localShare,

    local_share_toggle: (req) => {
      if (typeof req?.enabled !== 'boolean') fail('INVALID_ARGUMENT', 'enabled is required');
      const share = devices.localShare;
      if (!req.enabled) {
        devices.localShare = { ...share, enabled: false, address: null, fingerprint: null, pairCode: null };
        return devices.localShare;
      }
      if (share.enabled) return share;
      const address = req.address?.trim() || MOCK_SHARE_ADDRESS;
      if (!ADDRESS_RE.test(address)) fail('INVALID_ARGUMENT', 'Listen address must look like host:port', { address });
      devices.serial += 1;
      const seed = `local-share:${devices.serial}:${address}`;
      devices.localShare = {
        enabled: true,
        address,
        fingerprint: sha256Hex(`fingerprint:${seed}`),
        pairCode: pairCodeFrom(seed),
        pairedControllers: share.pairedControllers,
      };
      return devices.localShare;
    },
  };
}
