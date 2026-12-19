/**
 * 席位级联网策略（FE-N3 · 后端 V1.2 BE-N5）：读取、档位切换、主机白名单校验与 ConfirmGate 两段确认重试。
 *
 * - 席位 = 可执行程序 × 模型别名 × 设备（SeatRef）；每个席位独立读取 seat_network_get，按 seatNetworkKey 缓存。
 * - 四档：off（禁止联网）/ api（仅模型接口，默认）/ allowlist（白名单主机，T2）/ open（完全开放，T3）。
 * - 主机白名单：1–128 个精确 DNS 主机名，规则与后端 normalize_proxy_host 一致（去首尾空白与末尾点、转小写；拒绝 IP
 *   字面量、通配符、端口、路径、协议前缀与非 ASCII）。提交前在前端校验并给出中文提示，后端仍是最终裁决（INVALID_ARGUMENT）。
 * - 两段确认：allowlist / open 首次提交（不带 confirm）返回 CONFIRMATION_REQUIRED（reason = network_access）→ 记为待确认；
 *   用户在 ConfirmGate 中确认后，以**同一 requestId 与相同 level / hosts** 携带服务端门票原样重试（前端从不构造摘要）。
 *   取消即丢弃门票；挑战形状不符、原因不是 network_access、或低档位意外要求确认，一律按失败处理（失败即关闭）；
 *   重试仍被要求确认时不再循环，按失败展示。
 * - enforcement 只取自后端视图：none 必须如实展示为「未强制执行 / 不受控」；前端从不推断或升级执行方式，
 *   未知取值一律按 none 处理。
 * - 只经 src/ipc/client.ts 访问后端（G0）；失败统一为 AppError，按席位保存，供 ErrorCard 展示。
 */

import { useEffect } from 'react';
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { AppError, toAppError } from '../ipc/errors';
import type { NetworkEnforcement, NetworkLevel, SeatNetworkView, SeatRef } from '../ipc/types';
import { readConfirmChallenge, type ConfirmChallenge, type ConfirmTier } from '../components/common/confirmationCopy';

/* ───────────────────────── 档位与执行方式 ───────────────────────── */

export const NETWORK_LEVELS = ['off', 'api', 'allowlist', 'open'] as const satisfies readonly NetworkLevel[];

/** 后端缺省档位（未授权过的席位）。 */
export const DEFAULT_NETWORK_LEVEL: NetworkLevel = 'api';

export const NETWORK_LEVEL_LABEL: Readonly<Record<NetworkLevel, string>> = {
  off: '禁止联网',
  api: '仅模型接口',
  allowlist: '白名单主机',
  open: '完全开放',
};

export const NETWORK_LEVEL_HINT: Readonly<Record<NetworkLevel, string>> = {
  off: '拒绝全部网络访问，包括模型接口；依赖在线模型的工具将无法工作。',
  api: '只放行该工具声明的模型接口主机（默认档位）。',
  allowlist: '在模型接口之外，再放行列出的精确主机名。属于 T2 敏感操作，提交后需核对服务端摘要并确认。',
  open: '允许访问任意公网主机。属于 T3 高风险操作，提交后需逐项核对并再次勾选确认。',
};

/** 档位对应的服务端审批档位（null = 无需确认）。 */
export const NETWORK_LEVEL_TIER: Readonly<Record<NetworkLevel, ConfirmTier | null>> = {
  off: null,
  api: null,
  allowlist: 't2',
  open: 't3',
};

export const NETWORK_ENFORCEMENTS = ['proxy', 'native-flag', 'none'] as const satisfies readonly NetworkEnforcement[];

export const NETWORK_ENFORCEMENT_LABEL: Readonly<Record<NetworkEnforcement, string>> = {
  proxy: '代理受控',
  'native-flag': '原生开关限制',
  none: '未强制执行（不受控）',
};

export const NETWORK_ENFORCEMENT_HINT: Readonly<Record<NetworkEnforcement, string>> = {
  proxy: '网络流量经 Kordox 代理按档位放行或拒绝，放行与拒绝都会记录审计。',
  'native-flag': '由工具自身的联网开关限制；Kordox 不经代理核验实际流量。',
  none: '该席位的载体无法强制执行网络限制：所选档位只作为授权记录，实际网络访问不受控。',
};

export function isNetworkLevel(value: unknown): value is NetworkLevel {
  return typeof value === 'string' && (NETWORK_LEVELS as readonly string[]).includes(value);
}

/** 未知的执行方式一律视为 none（宁可如实示弱，也不虚报受控）。 */
export function normalizeEnforcement(value: unknown): NetworkEnforcement {
  return typeof value === 'string' && (NETWORK_ENFORCEMENTS as readonly string[]).includes(value)
    ? (value as NetworkEnforcement)
    : 'none';
}

/** 该档位是否需要服务端两段确认（allowlist = T2 / open = T3）。 */
export function networkLevelNeedsConfirm(level: NetworkLevel): boolean {
  return NETWORK_LEVEL_TIER[level] !== null;
}

/* ───────────────────────── 主机白名单 ───────────────────────── */

export const NETWORK_HOSTS_MAX = 128;
const HOST_MAX_LENGTH = 253;
const LABEL_MAX_LENGTH = 63;

/**
 * 一个精确 DNS 主机名的归一化（= arr_kernel_api::sandbox::normalize_proxy_host，输入先去首尾空白）：
 * 去掉末尾点、转小写；每段 1–63 个字母 / 数字 / 连字符且不以连字符开头或结尾；末段不能是纯数字或 0x 十六进制（排除 IP 字面量）。
 */
export function normalizeNetworkHost(raw: string): string | null {
  const trimmed = raw.trim();
  const host = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
  if (host === '' || host.length > HOST_MAX_LENGTH) return null;
  for (const label of host.split('.')) {
    if (
      label === '' ||
      label.length > LABEL_MAX_LENGTH ||
      label.startsWith('-') ||
      label.endsWith('-') ||
      !/^[A-Za-z0-9-]+$/.test(label)
    ) {
      return null;
    }
  }
  const lower = host.toLowerCase();
  const last = lower.slice(lower.lastIndexOf('.') + 1);
  if (/^\d+$/.test(last) || /^0x[0-9a-f]*$/.test(last)) return null;
  return lower;
}

export interface HostListCheck {
  /** 归一化、去重后的主机名（保持输入顺序）。 */
  hosts: string[];
  /** 不是精确 DNS 主机名的原始输入。 */
  invalid: string[];
  /** 中文校验提示；null 表示可以提交。 */
  error: string | null;
}

/** 拆分用户输入（换行 / 空白 / 逗号 / 分号 / 顿号分隔）。 */
export function splitHostInput(text: string): string[] {
  return text.split(/[\s,;，；、]+/u).filter((token) => token !== '');
}

/** 校验白名单输入：1–128 个精确 DNS 主机名（重复项自动合并）。 */
export function checkHostList(input: string | readonly string[]): HostListCheck {
  const tokens = typeof input === 'string' ? splitHostInput(input) : input.flatMap((item) => splitHostInput(item));
  const hosts: string[] = [];
  const invalid: string[] = [];
  for (const token of tokens) {
    const host = normalizeNetworkHost(token);
    if (host === null) invalid.push(token);
    else if (!hosts.includes(host)) hosts.push(host);
  }
  let error: string | null = null;
  if (invalid.length > 0) {
    const shown = invalid.slice(0, 3).map((item) => `「${item}」`).join('、');
    error = `${shown}${invalid.length > 3 ? ` 等 ${invalid.length} 项` : ''}不是精确的主机名：只填写域名本身，不支持网址、端口、IP 地址或通配符。`;
  } else if (hosts.length === 0) {
    error = '白名单主机至少需要 1 个主机名。';
  } else if (hosts.length > NETWORK_HOSTS_MAX) {
    error = `白名单主机最多 ${NETWORK_HOSTS_MAX} 个（当前 ${hosts.length} 个）。`;
  }
  return { hosts, invalid, error };
}

/** 提交前的整体校验：allowlist 需 1–128 个主机名，其余档位一律传空列表。 */
export function prepareNetworkChange(
  level: NetworkLevel,
  hostsInput: string | readonly string[],
): { hosts: string[]; error: string | null } {
  if (level !== 'allowlist') return { hosts: [], error: null };
  const { hosts, error } = checkHostList(hostsInput);
  return { hosts, error };
}

/* ───────────────────────── 视图形状 ───────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 规整后端视图；形状不符返回 null（按协议错误处理）。 */
export function normalizeSeatNetworkView(value: unknown): SeatNetworkView | null {
  if (!isRecord(value) || !isNetworkLevel(value.level)) return null;
  if (!Array.isArray(value.hosts) || !value.hosts.every((host) => typeof host === 'string')) return null;
  const view: SeatNetworkView = {
    level: value.level,
    hosts: [...(value.hosts as string[])],
    enforcement: normalizeEnforcement(value.enforcement),
  };
  if (typeof value.grantAuditSeq === 'number' && Number.isInteger(value.grantAuditSeq)) view.grantAuditSeq = value.grantAuditSeq;
  return view;
}

function protocolError(command: string): AppError {
  return new AppError('CLIENT_PROTOCOL', `${command} 返回了约定之外的联网策略形状`);
}

/* ───────────────────────── store ───────────────────────── */

export function seatNetworkKey(seat: SeatRef): string {
  return JSON.stringify([seat.executableId, seat.aliasId, seat.deviceId]);
}

export type SeatNetworkStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 等待用户二次确认的变更：确认后以同一 requestId 与相同参数原样重试。 */
export interface PendingNetworkChange {
  seat: SeatRef;
  level: NetworkLevel;
  hosts: string[];
  requestId: string;
  challenge: ConfirmChallenge;
}

export interface SeatNetworkEntry {
  status: SeatNetworkStatus;
  view: SeatNetworkView | null;
  /** 读取失败（seat_network_get）。 */
  loadError: AppError | null;
  /** 提交中（首次提交或确认重试）。 */
  saving: boolean;
  /** 待确认的变更（服务端已签发确认挑战）。 */
  pending: PendingNetworkChange | null;
  /** 提交失败（seat_network_set）。 */
  failure: AppError | null;
  /** 前端校验提示（未提交到后端）。 */
  validation: string | null;
  /** 成功提示。 */
  notice: string | null;
}

/**
 * 提交结果：applied = 已生效；confirm = 等待二次确认；invalid = 前端校验未通过；failed = 后端拒绝 / 出错；
 * busy = 已有提交在进行；stale = 没有可确认的变更（已取消或已处理）。
 */
export type SeatNetworkOutcome = 'applied' | 'confirm' | 'invalid' | 'failed' | 'busy' | 'stale';

export const EMPTY_SEAT_NETWORK: Readonly<SeatNetworkEntry> = Object.freeze({
  status: 'idle',
  view: null,
  loadError: null,
  saving: false,
  pending: null,
  failure: null,
  validation: null,
  notice: null,
});

export interface SeatNetworkStore {
  entries: Readonly<Record<string, SeatNetworkEntry>>;
  /** 读取席位的联网策略；force = false 时已在读取 / 已就绪则跳过。 */
  load(seat: SeatRef, options?: { force?: boolean }): Promise<void>;
  /** 切换档位（首次提交，不带 confirm）。 */
  submit(seat: SeatRef, level: NetworkLevel, hosts?: string | readonly string[]): Promise<SeatNetworkOutcome>;
  /** 用户在 ConfirmGate 中确认后：同一 requestId + 相同参数 + 服务端门票原样重试。 */
  confirm(seat: SeatRef): Promise<SeatNetworkOutcome>;
  /** 取消待确认的变更（丢弃门票，档位保持不变）。 */
  cancel(seat: SeatRef): void;
  /** 清除失败 / 校验 / 成功提示。 */
  dismiss(seat: SeatRef): void;
}

function newRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `net-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** 每个席位的视图世代：成功写入后递增，使较早发出的读取结果不能覆盖新视图。 */
const viewEpochs = new Map<string, number>();

function bumpEpoch(key: string): number {
  const next = (viewEpochs.get(key) ?? 0) + 1;
  viewEpochs.set(key, next);
  return next;
}

export const useSeatNetworkStore = create<SeatNetworkStore>()((set, get) => {
  const entryOf = (key: string): SeatNetworkEntry => get().entries[key] ?? EMPTY_SEAT_NETWORK;
  const patch = (key: string, next: Partial<SeatNetworkEntry>): void =>
    set((state) => ({ entries: { ...state.entries, [key]: { ...(state.entries[key] ?? EMPTY_SEAT_NETWORK), ...next } } }));

  const applied = (key: string, raw: unknown, level: NetworkLevel): SeatNetworkOutcome => {
    const view = normalizeSeatNetworkView(raw);
    bumpEpoch(key);
    if (!view) {
      patch(key, { saving: false, pending: null, failure: protocolError('seat_network_set') });
      return 'failed';
    }
    patch(key, {
      status: 'ready',
      view,
      loadError: null,
      saving: false,
      pending: null,
      failure: null,
      validation: null,
      notice: `联网档位已设为「${NETWORK_LEVEL_LABEL[level]}」。`,
    });
    return 'applied';
  };

  return {
    entries: {},

    load: async (seat, { force = false } = {}) => {
      const key = seatNetworkKey(seat);
      const current = entryOf(key);
      if (!force && (current.status === 'loading' || current.status === 'ready')) return;
      const epoch = bumpEpoch(key);
      patch(key, { status: 'loading', loadError: null });
      try {
        const raw = await Promise.resolve().then(() => ipc.seatNetworkGet(seat));
        if (viewEpochs.get(key) !== epoch) return;
        const view = normalizeSeatNetworkView(raw);
        if (!view) throw protocolError('seat_network_get');
        patch(key, { status: 'ready', view, loadError: null });
      } catch (error) {
        if (viewEpochs.get(key) !== epoch) return;
        patch(key, { status: 'error', loadError: toAppError(error) });
      }
    },

    submit: async (seat, level, hostsInput = []) => {
      const key = seatNetworkKey(seat);
      if (entryOf(key).saving) return 'busy';
      if (!isNetworkLevel(level)) {
        patch(key, { validation: '未知的联网档位。', notice: null });
        return 'invalid';
      }
      const { hosts, error } = prepareNetworkChange(level, hostsInput);
      if (error) {
        patch(key, { validation: error, failure: null, notice: null });
        return 'invalid';
      }
      const requestId = newRequestId();
      patch(key, { saving: true, pending: null, failure: null, validation: null, notice: null });
      try {
        const raw = await Promise.resolve().then(() => ipc.seatNetworkSet({ requestId, seat, level, hosts }));
        return applied(key, raw, level);
      } catch (raw) {
        const failure = toAppError(raw);
        const challenge = networkLevelNeedsConfirm(level) ? readConfirmChallenge(failure, 'network_access') : null;
        if (challenge) {
          patch(key, { saving: false, pending: { seat: { ...seat }, level, hosts, requestId, challenge } });
          return 'confirm';
        }
        patch(key, { saving: false, failure });
        return 'failed';
      }
    },

    confirm: async (seat) => {
      const key = seatNetworkKey(seat);
      const entry = entryOf(key);
      const pending = entry.pending;
      if (!pending) return 'stale';
      if (entry.saving) return 'busy';
      patch(key, { saving: true, failure: null, notice: null });
      try {
        const raw = await Promise.resolve().then(() =>
          ipc.seatNetworkSet({
            requestId: pending.requestId,
            seat: pending.seat,
            level: pending.level,
            hosts: pending.hosts,
            confirm: pending.challenge.gate,
          }),
        );
        return applied(key, raw, pending.level);
      } catch (raw) {
        // 门票已被消费或判定失效：不再自动循环确认，交由用户决定是否重新提交
        patch(key, { saving: false, pending: null, failure: toAppError(raw) });
        return 'failed';
      }
    },

    cancel: (seat) => {
      const key = seatNetworkKey(seat);
      if (entryOf(key).pending === null) return;
      patch(key, { pending: null, notice: '已取消，联网档位保持不变。' });
    },

    dismiss: (seat) => {
      patch(seatNetworkKey(seat), { failure: null, validation: null, notice: null });
    },
  };
});

/** 测试隔离。 */
export function resetSeatNetworkStore(): void {
  viewEpochs.clear();
  useSeatNetworkStore.setState({ entries: {} });
}

/** 订阅某个席位的联网策略，并在席位变化时读取一次（seat = null 时不读取）。 */
export function useSeatNetwork(seat: SeatRef | null): SeatNetworkEntry {
  const executableId = seat?.executableId ?? null;
  const aliasId = seat?.aliasId ?? null;
  const deviceId = seat?.deviceId ?? null;
  const key = executableId !== null && aliasId !== null && deviceId !== null
    ? seatNetworkKey({ executableId, aliasId, deviceId })
    : null;
  const entry = useSeatNetworkStore((state) => (key === null ? undefined : state.entries[key]));

  useEffect(() => {
    if (executableId === null || aliasId === null || deviceId === null) return;
    void useSeatNetworkStore.getState().load({ executableId, aliasId, deviceId });
  }, [executableId, aliasId, deviceId]);

  return entry ?? EMPTY_SEAT_NETWORK;
}
