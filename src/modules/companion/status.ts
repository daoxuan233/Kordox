/**
 * M2-F01 · Companion 状态读取与订阅（`companion_status` + `companion:status`）。
 *
 * 顶栏胶囊只引用本文件（胶囊懒块不携带写路径与表单文案）；页签与设置区段经 ./api 使用同一实现（./api 原样转出）。
 *
 * - 线型（bindings/CompanionStatus.ts）→ 视图：路径可用性取 lanAvailable / tailnetAvailable / relayConnected，防休眠取
 *   keepAwakeReason，sessions / pending 取 sessionCount / pendingCount，配对阶段由 sas 与 expiresAt 推导；当前路径由
 *   `companion_sessions_list`（在线会话）推导：同一设备取最近一次请求的会话。
 * - `devices` 直接取线值 pairedDeviceCount（已配对且未吊销的设备数，含离线设备；线型已为必填），不再以在线会话数
 *   推导。线型缺口（以服务端为准，不臆造）：网关版本 / 提交短哈希未下发 → null。
 * - 推送经 src/ipc/events 订阅（信封由 events.ts 解包），多处订阅共用一条后端监听；读取结果按发起顺序广播。
 */

import { ipc } from '../../ipc/client';
import { toAppError } from '../../ipc/errors';
import { subscribe } from '../../ipc/events';
import type { CompanionSessionInfo, CompanionStatus as WireStatus } from '../../ipc/types';
import type { CompanionPath, CompanionStatus } from './api';

/** 防休眠原因（线值 CompanionAwakeReason）的展示文案。 */
export const KEEP_AWAKE_REASON: Readonly<Record<NonNullable<WireStatus['keepAwakeReason']>, string>> = {
  active_session: '手机在线',
  running_task: '有任务在运行',
  pinned: '已设为常驻',
};

const PATHS: readonly string[] = ['lan', 'tailnet', 'relay'];
export const asPath = (path: string): CompanionPath | null => (PATHS.includes(path) ? (path as CompanionPath) : null);

/** 在线会话按设备聚合（同一设备取最近一次请求的会话），按最近请求时间倒序。 */
export function latestSessions(sessions: readonly CompanionSessionInfo[]): CompanionSessionInfo[] {
  const byDevice = new Map<string, CompanionSessionInfo>();
  for (const session of sessions) {
    const seen = byDevice.get(session.deviceId);
    if (!seen || session.lastRequestAt >= seen.lastRequestAt) byDevice.set(session.deviceId, session);
  }
  return [...byDevice.values()].sort((a, b) => b.lastRequestAt - a.lastRequestAt);
}

function toStatus(wire: WireStatus, sessions: readonly CompanionSessionInfo[]): CompanionStatus {
  const live = latestSessions(sessions);
  const { pairing, keepAwakeReason, relayKind, pairedDeviceCount } = wire;
  return {
    gatewayEnabled: wire.gatewayEnabled,
    paths: {
      lan: { available: wire.lanAvailable, address: null },
      tailnet: { available: wire.tailnetAvailable, address: null },
      relay: { available: wire.relayConnected, address: wire.relayEnabled ? wire.relayUrl : null },
    },
    activePath: wire.gatewayEnabled && live[0] ? asPath(live[0].path) : null,
    keepAwake: { held: keepAwakeReason !== null, reason: keepAwakeReason && KEEP_AWAKE_REASON[keepAwakeReason] },
    sessions: wire.sessionCount,
    devices: pairedDeviceCount,
    pending: wire.pendingCount,
    gatewayVersion: null,
    gatewayCommit: null,
    pairing: pairing && {
      pairingId: pairing.pairingId,
      state: pairing.expiresAt <= Date.now() ? 'expired' : pairing.sas ? 'handshaken' : 'pending',
      sas: pairing.sas,
      expiresAt: pairing.expiresAt,
    },
    settings: {
      gatewayEnabled: wire.gatewayEnabled,
      relayEnabled: wire.relayEnabled,
      relayKind: relayKind === 'official' || relayKind === 'self_hosted' ? relayKind : null,
      relayUrl: wire.relayUrl,
      relayConsentedAt: wire.relayConsentedAt,
      tailnetWssEnabled: wire.tailnetWssEnabled,
      keepAwakePinned: wire.keepAwakePinned,
      vapidPublicKey: wire.vapidPublicKey,
    },
  };
}

type Listener = (status: CompanionStatus) => void;

const listeners = new Set<Listener>();
let detach: (() => void) | null = null;
let issued = 0;
let shown = 0;
let latest: CompanionStatus | null = null;

/** 读取（或采用推送的）线型状态并推导视图；结果按发起顺序广播，较早发起而较晚完成的旧结果不覆盖新状态。 */
async function load(pushed?: WireStatus): Promise<CompanionStatus> {
  const turn = ++issued;
  const wire = pushed ?? (await ipc.companionStatus());
  const view = toStatus(wire, wire.sessionCount > 0 ? await ipc.companionSessionsList() : []);
  if (turn < shown && latest) return latest;
  shown = turn;
  latest = view;
  for (const listener of [...listeners]) listener(view);
  return view;
}

/** 订阅网关状态（`companion:status` 推送与写后刷新，多处订阅共用一条后端监听）；返回幂等的取消订阅函数。 */
export function subscribeCompanionStatus(listener: Listener): () => void {
  listeners.add(listener);
  detach ??= subscribe('companion:status', (wire) => {
    if (typeof wire?.gatewayEnabled !== 'boolean') return;
    load(wire).catch((error: unknown) => console.warn(`[companion] 状态刷新失败：${toAppError(error).code}`));
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && detach) {
      detach();
      detach = null;
    }
  };
}

/** `companion_status`（有在线会话时补读 `companion_sessions_list`）；结果同时广播给订阅者。 */
export function companionStatus(): Promise<CompanionStatus> {
  return load();
}
