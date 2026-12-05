/**
 * V1.2 · 跨端算力设备与本机算力共享（device_* / local_share_*）的状态、表单校验与自然中文文案。
 *
 * 只由按需加载的 components/nodes/ComputeDevicesPanel.tsx / AddDeviceWizard.tsx 引用（独立 chunk，
 * 不计入入口 JS，FA-13）。设备列表与共享状态分别读取：任何一侧读取失败（后端较旧、命令缺失等）只影响该侧，
 * 两侧都失败时面板不渲染任何内容（与可选扩展插件面板一致的静默降级）。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type {
  DeviceAddSshReq,
  DevicePairLanReq,
  DeviceView,
  LocalShareStatus,
  SshMode,
} from '../ipc/types';

export type DeviceResult<T> = { ok: true; value: T } | { ok: false; error: AppError };

/* ───────────────────────── 展示文案 ───────────────────────── */

/** 内置本机设备的 ID（不可移除）。 */
export const LOCAL_DEVICE_ID = 'local';

export function osLabel(os: string): string {
  const value = os.trim().toLowerCase();
  if (value.startsWith('win')) return 'Windows';
  if (value === 'macos' || value === 'darwin' || value === 'mac' || value === 'osx') return 'macOS';
  if (value === 'linux' || value.endsWith('linux')) return 'Linux';
  return value === '' ? '未知系统' : os;
}

/** 接入方式标签：本机 / SSH / 局域网配对 / 扩展通道（其余外部传输一律称扩展通道）。 */
export function transportLabel(kind: string): string {
  switch (kind) {
    case 'local':
      return '本机';
    case 'ssh':
      return 'SSH';
    case 'lan':
      return '局域网配对';
    default:
      return '扩展通道';
  }
}

export function deviceName(device: Pick<DeviceView, 'id' | 'displayName'>): string {
  return device.id === LOCAL_DEVICE_ID ? '本机' : device.displayName.trim() || device.id;
}

export const SSH_MODES: readonly SshMode[] = ['asnode', 'direct'];

export const SSH_MODE_TEXT: Readonly<Record<SshMode, { label: string; desc: string }>> = {
  asnode: {
    label: '轻节点服务模式（推荐）',
    desc: '在远端运行轻量化算力服务，支持隔离写入、断线续跑与并发调度。',
  },
  direct: {
    label: '直连命令模式',
    desc: '每次任务通过 SSH 直接执行命令，远端无需常驻服务，适合只读的分析与问答。',
  },
};

/** 节点指纹的短显示：前 16 位 + 省略号（完整值放在悬停提示与复制中）。 */
export function shortFingerprint(value: string | null | undefined): string {
  if (!value) return '—';
  return value.length > 16 ? `${value.slice(0, 16)}…` : value;
}

/** 执行器摘要：「codex 0.171.0」；版本缺失只显示名称。 */
export function executorText(executor: { driverId: string; version: string | null }): string {
  return executor.version ? `${executor.driverId} · ${executor.version}` : executor.driverId;
}

/* ───────────────────────── 表单校验 ───────────────────────── */

const SSH_TARGET_RE = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+$/;
const LAN_ADDRESS_RE = /^[A-Za-z0-9._-]+:(\d{1,5})$/;
const PAIR_CODE_RE = /^\d{6}$/;
const FINGERPRINT_RE = /^[0-9a-f]{64}$/;

export interface SshDraft {
  target: string;
  port: string;
  displayName: string;
  mode: SshMode;
  skipProbe: boolean;
}

export interface LanDraft {
  address: string;
  pairCode: string;
  fingerprint: string;
}

export type FormErrors<K extends string> = Partial<Record<K, string>>;

export function emptySshDraft(): SshDraft {
  return { target: '', port: '', displayName: '', mode: 'asnode', skipProbe: false };
}

export function emptyLanDraft(): LanDraft {
  return { address: '', pairCode: '', fingerprint: '' };
}

function validPort(raw: string): boolean {
  const port = Number(raw);
  return /^\d{1,5}$/.test(raw) && port >= 1 && port <= 65535;
}

export function validateSshDraft(draft: SshDraft): FormErrors<'target' | 'port'> {
  const errors: FormErrors<'target' | 'port'> = {};
  const target = draft.target.trim();
  if (target === '') errors.target = '请填写目标主机，例如 dev@mac-studio.local';
  else if (!SSH_TARGET_RE.test(target)) errors.target = '只填写「用户名@主机名」或主机名 / IP，不要包含空格或其他符号';
  const port = draft.port.trim();
  if (port !== '' && !validPort(port)) errors.port = '端口应为 1–65535 之间的整数';
  return errors;
}

/** 指纹只保留十六进制字符（允许用户粘贴带空格或冒号的分组格式）。 */
export function normalizeFingerprint(raw: string): string {
  return raw.replace(/[\s:-]/g, '').toLowerCase();
}

export function validateLanDraft(draft: LanDraft): FormErrors<'address' | 'pairCode' | 'fingerprint'> {
  const errors: FormErrors<'address' | 'pairCode' | 'fingerprint'> = {};
  const address = LAN_ADDRESS_RE.exec(draft.address.trim());
  if (draft.address.trim() === '') errors.address = '请填写远端设备的服务地址，例如 192.168.1.88:49210';
  else if (!address || !validPort(address[1])) errors.address = '地址格式应为「主机:端口」，例如 192.168.1.88:49210';
  if (!PAIR_CODE_RE.test(draft.pairCode.trim())) errors.pairCode = '请输入远端设备上显示的 6 位数字配对码';
  const fingerprint = normalizeFingerprint(draft.fingerprint);
  if (fingerprint !== '' && !FINGERPRINT_RE.test(fingerprint)) {
    errors.fingerprint = '节点指纹应为 64 位十六进制字符，可在远端「共享本机算力」卡片中复制';
  }
  return errors;
}

export function sshRequest(draft: SshDraft): DeviceAddSshReq {
  const req: DeviceAddSshReq = { target: draft.target.trim(), mode: draft.mode };
  const port = draft.port.trim();
  if (port !== '') req.port = Number(port);
  const name = draft.displayName.trim();
  if (name !== '') req.displayName = name;
  if (draft.skipProbe) req.skipProbe = true;
  return req;
}

export function lanRequest(draft: LanDraft): DevicePairLanReq {
  const req: DevicePairLanReq = { address: draft.address.trim(), pairCode: draft.pairCode.trim() };
  const fingerprint = normalizeFingerprint(draft.fingerprint);
  if (fingerprint !== '') req.fingerprint = fingerprint;
  return req;
}

/* ───────────────────────── 错误说明 ───────────────────────── */

export type DeviceAction = 'ssh' | 'lan' | 'remove' | 'share';

const UNREACHABLE: Readonly<Record<DeviceAction, string>> = {
  ssh: '无法连接到这台主机。请确认：主机名或 IP 可以访问；已配置免密码的 SSH 登录（公钥）；端口没有被防火墙拦截。也可以勾选「暂不立即探测」先保存设备，稍后再检测。',
  lan: '无法连接到这台设备。请确认两台电脑在同一局域网内、远端已开启「共享本机算力」，并核对地址与端口。',
  remove: '暂时无法移除这台设备，请稍后重试。',
  share: '本机算力共享暂时无法启动，请检查端口是否被占用或被防火墙拦截。',
};

/** 设备操作失败的自然中文说明（不显示裸错误码）。 */
export function describeDeviceError(error: { code: string; message: string } | null | undefined, action: DeviceAction): string | null {
  if (!error) return null;
  const message = error.message.toLowerCase();
  switch (error.code) {
    case 'BRIDGE_AUTH_FAILED':
      return action === 'lan'
        ? '配对码不正确或已过期。请在远端设备上重新开启「共享本机算力」，使用新显示的 6 位配对码再试一次。'
        : '对方拒绝了连接请求，请核对登录凭据后重试。';
    case 'NODE_UNAVAILABLE':
    case 'REMOTE_NODE_OFFLINE':
    case 'BRIDGE_UNAVAILABLE':
    case 'PROCESS_TIMEOUT':
    case 'PROCESS_SPAWN_FAILED':
    case 'EXECUTABLE_NOT_FOUND':
      return UNREACHABLE[action];
    case 'UNSAFE_ARGUMENT':
      return '主机地址中包含不支持的字符，请只填写「用户名@主机名」或主机名 / IP。';
    case 'NOT_FOUND':
      return '这台设备已经不在列表中，可能已被移除。';
    case 'NOT_IMPLEMENTED':
      return '当前版本暂不支持这项操作，请升级应用后重试。';
    case 'INVALID_ARGUMENT':
      if (action === 'remove') return '本机是内置设备，不能移除。';
      if (message.includes('already')) return action === 'lan' ? '这台设备已经配对过了。' : '这台主机已经添加过了。';
      if (message.includes('pair code')) return '配对码应为 6 位数字。';
      if (message.includes('fingerprint')) return '节点指纹格式不正确，应为 64 位十六进制字符。';
      if (message.includes('port')) return '端口应为 1–65535 之间的整数。';
      if (action === 'lan') return '地址格式应为「主机:端口」，例如 192.168.1.88:49210。';
      if (action === 'share') return '监听地址格式不正确。';
      return '填写的内容没有通过校验，请检查主机地址与端口。';
    default:
      return action === 'lan' && message.includes('fingerprint')
        ? '对方的节点指纹与填写的不一致，可能连接到了错误的设备，请核对后重试。'
        : '操作没有成功，请稍后重试；如果持续失败，可在开发者模式中查看诊断信息。';
  }
}

/* ───────────────────────── store ───────────────────────── */

function attempt<T>(run: () => Promise<T>): Promise<DeviceResult<T>> {
  // 命令缺失（旧后端 / 测试替身未提供）时的同步抛错同样归入失败
  return Promise.resolve()
    .then(run)
    .then(
      (value): DeviceResult<T> => ({ ok: true, value }),
      (error: unknown): DeviceResult<T> => ({ ok: false, error: toAppError(error) }),
    );
}

export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

interface DevicesStore {
  devices: DeviceView[];
  listStatus: LoadStatus;
  share: LocalShareStatus | null;
  shareStatus: LoadStatus;
  shareBusy: boolean;
  shareError: AppError | null;
  load(): Promise<void>;
  addSsh(req: DeviceAddSshReq): Promise<DeviceResult<DeviceView>>;
  pairLan(req: DevicePairLanReq): Promise<DeviceResult<DeviceView>>;
  remove(id: string): Promise<DeviceResult<void>>;
  toggleShare(enabled: boolean): Promise<DeviceResult<LocalShareStatus>>;
}

const INITIAL = {
  devices: [] as DeviceView[],
  listStatus: 'idle' as LoadStatus,
  share: null as LocalShareStatus | null,
  shareStatus: 'idle' as LoadStatus,
  shareBusy: false,
  shareError: null as AppError | null,
};

export const useDevicesStore = create<DevicesStore>()((set, get) => {
  const upsert = (device: DeviceView): void => {
    const rest = get().devices.filter(({ id }) => id !== device.id);
    set({ devices: [...rest, device], listStatus: 'ready' });
  };
  return {
    ...INITIAL,

    load: async () => {
      set((state) => ({
        listStatus: state.listStatus === 'ready' ? 'ready' : 'loading',
        shareStatus: state.shareStatus === 'ready' ? 'ready' : 'loading',
      }));
      const [list, share] = await Promise.all([attempt(() => ipc.deviceList()), attempt(() => ipc.localShareStatus())]);
      set((state) => ({
        devices: list.ok ? list.value : state.devices,
        listStatus: list.ok ? 'ready' : state.listStatus === 'ready' ? 'ready' : 'error',
        share: share.ok ? share.value : state.share,
        shareStatus: share.ok ? 'ready' : state.shareStatus === 'ready' ? 'ready' : 'error',
      }));
    },

    addSsh: async (req) => {
      const result = await attempt(() => ipc.deviceAddSsh(req));
      if (result.ok) upsert(result.value);
      return result;
    },

    pairLan: async (req) => {
      const result = await attempt(() => ipc.devicePairLan(req));
      if (result.ok) upsert(result.value);
      return result;
    },

    remove: async (id) => {
      const result = await attempt(() => ipc.deviceRemove({ id }));
      if (result.ok) set((state) => ({ devices: state.devices.filter((device) => device.id !== id) }));
      return result;
    },

    toggleShare: async (enabled) => {
      set({ shareBusy: true, shareError: null });
      const result = await attempt(() => ipc.localShareToggle({ enabled }));
      set(result.ok
        ? { shareBusy: false, share: result.value, shareStatus: 'ready' }
        : { shareBusy: false, shareError: result.error });
      return result;
    },
  };
});

export function resetDevicesStore(): void {
  useDevicesStore.setState({ ...INITIAL });
}

/** 复制到剪贴板；剪贴板不可用（受限 WebView / 测试环境）时返回 false。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
