/**
 * M2-F01 · Companion 桌面 IPC 适配（只被懒块引用：「手机远程」页签 / 设置区段；register.ts 不静态引用）。
 *
 * - 本文件是模块的对外导出面：视图类型、默认值、状态读取与订阅（./status 原样转出；顶栏胶囊直接引用 ./status，
 *   胶囊懒块因此不携带写路径与表单文案）、写操作与页签 / 设置共用文案。
 * - 命令一律经 src/ipc/client 的 `ipc.companion*`（M2-B08 注册的桌面命令，失败统一为 AppError）；写后刷新状态并
 *   广播给订阅者。「中止配对」= `companion_pair_confirm{sasMatches:false}`；「吊销单台 / 全部」=
 *   `companion_revoke{deviceId | all}`。组件只经本文件（胶囊经 ./status）消费，不直接调用 IPC 客户端。
 * - 线型缺口（以服务端为准，不臆造）：尚无设备注册表 → 设备视图只覆盖在线设备（`companion_sessions_list`），授权字段
 *   为默认最小权限占位并标 `policyKnown: false`；`companion_pair_confirm` 不回传新设备 ID → `deviceId: null`。
 * - 档位、权限、设备状态一律以服务端返回为准（UI-5）。线值：档位 `t0 | t1 | t2 | t3_guarded | t3_full`（arr-ccp
 *   `DeviceTier`）；能力名与 approval/grants.rs 一致；`requireWebauthnT2` 在 M2 恒为 true（写入时固定上送 true）。
 */

import { describeError } from '../../components/common/errorCatalog';
import { ipc } from '../../ipc/client';
import { AppError, toAppError } from '../../ipc/errors';
import type { ArtifactContent, MergeRollbackReq, SandboxArtifactReadReq } from '../../ipc/types';
import { asPath, companionStatus, latestSessions } from './status';

export { KEEP_AWAKE_REASON, companionStatus, subscribeCompanionStatus } from './status';
export type { MergeRollbackReq };
export type CompanionPath = 'lan' | 'tailnet' | 'relay';
export type DeviceTier = 't0' | 't1' | 't2' | 't3_guarded' | 't3_full';
export type CompanionGrant =
  | 'command_approval'
  | 'direct_write_dispatch'
  | 'discard_without_snapshot'
  | 'force_out_of_scope_merge'
  | 'budget_override';
export type RelayKind = 'official' | 'self_hosted';
export type PairingState = 'pending' | 'handshaken' | 'confirmed' | 'rejected' | 'expired';

/** 需逐项风险明示与知情勾选的四项危险能力（展示顺序）。 */
export const RISKY_GRANTS = [
  'direct_write_dispatch',
  'discard_without_snapshot',
  'force_out_of_scope_merge',
  'budget_override',
] as const satisfies readonly CompanionGrant[];

export interface CompanionSettingsView {
  readonly gatewayEnabled: boolean;
  readonly relayEnabled: boolean;
  readonly relayKind: RelayKind | null;
  readonly relayUrl: string | null;
  /** 中继知情确认时间（毫秒）；null = 当前中继端点尚未确认（开启须二选一并确认元数据）。 */
  readonly relayConsentedAt: number | null;
  readonly tailnetWssEnabled: boolean;
  readonly keepAwakePinned: boolean;
  /** Web Push VAPID 公钥（base64url，只读展示）；私钥从不离开网关。 */
  readonly vapidPublicKey: string | null;
}

export interface CompanionPathStatus {
  readonly available: boolean;
  /** 展示用地址（中继 URL）；网关未下发 LAN / Tailnet 地址时为 null。 */
  readonly address: string | null;
}

export interface CompanionPairingView {
  readonly pairingId: string;
  readonly state: PairingState;
  /** 握手后双端各自显示的 6 位短认证串（SAS）；握手前为 null。 */
  readonly sas: string | null;
  readonly expiresAt: number;
}

/** `companion_status` 视图：网关状态、各路径可用性、防休眠原因、会话数与待处理计数（推导见 ./status）。 */
export interface CompanionStatus {
  readonly gatewayEnabled: boolean;
  readonly paths: Readonly<Record<CompanionPath, CompanionPathStatus>>;
  /** 在线会话当前使用的路径（无在线会话时为 null）。 */
  readonly activePath: CompanionPath | null;
  readonly keepAwake: { readonly held: boolean; readonly reason: string | null };
  readonly sessions: number;
  /** 已配对且未吊销的设备数（线值 pairedDeviceCount，含离线设备）。 */
  readonly devices: number;
  readonly pending: number;
  readonly gatewayVersion: string | null;
  /** 网关提交短哈希。 */
  readonly gatewayCommit: string | null;
  readonly pairing: CompanionPairingView | null;
  readonly settings: CompanionSettingsView;
}

/** 设备授权（`companion_device_update` 的可写字段；`requireWebauthnT2` 在 M2 恒为 true，不可写）。 */
export interface CompanionDeviceGrants {
  readonly scopes: readonly string[];
  readonly tierMax: DeviceTier;
  readonly grants: readonly CompanionGrant[];
  readonly allowTaskDispatch: boolean;
  /** 单任务预算封顶（tokens）；0 = 不限。 */
  readonly maxTaskBudgetTokens: number;
}

export interface CompanionDeviceView extends CompanionDeviceGrants {
  readonly deviceId: string;
  readonly displayName: string;
  readonly online: boolean;
  readonly lastPath: CompanionPath | null;
  readonly lastSeenAt: number | null;
  /** 是否已注册通行密钥（Passkey）。 */
  readonly webauthnRegistered: boolean;
  readonly revokedAt: number | null;
  /** 吊销原因；`counter_regressed` = 签名计数回退（自动吊销，界面标红）。 */
  readonly revokeReason: string | null;
  readonly requireWebauthnT2: true;
  /** false = 授权 / 档位 / 通行密钥未由网关下发（视图由在线会话推导，授权字段为占位）；缺省视为已知。 */
  readonly policyKnown?: boolean;
}

/** 新配对设备的默认最小权限（D1 授权表单初值）。 */
export const DEFAULT_DEVICE_GRANTS: CompanionDeviceGrants = Object.freeze({
  scopes: Object.freeze([]) as readonly string[],
  tierMax: 't1',
  grants: Object.freeze(['command_approval']) as readonly CompanionGrant[],
  allowTaskDispatch: false,
  maxTaskBudgetTokens: 200_000,
});

export interface CompanionSettingsPatch {
  readonly relayEnabled?: boolean;
  readonly relayKind?: RelayKind;
  /** 中继地址（wss://，≤ 512 字节）。 */
  readonly relayUrl?: string | null;
  /** 开启当前中继端点前的元数据知情确认（M2-UD-06；确认绑定「类型 + 地址」）。 */
  readonly relayConsent?: boolean;
  readonly tailnetWssEnabled?: boolean;
  readonly keepAwakePinned?: boolean;
}

export interface CompanionPairBeginRes {
  readonly pairingId: string;
  readonly qrPayload: string;
  readonly expiresAt: number;
}

/** 配对二维码有效期（毫秒）。 */
export const PAIRING_TTL_MS = 120_000;

/** 中继可见元数据的知情说明（页签首次开启与设置区段更换端点共用）。 */
export const RELAY_METADATA_NOTE =
  '中继只转发端到端加密的数据，看不到内容；但中继运营方可以看到：手机与电脑的网络地址（IP）、连接时间与时长、传输的数据量，以及推送通知的发送时间。';

/** 错误展示：错误码映射为错误目录标题（与 ErrorCard 同源），附网关返回的原始说明。 */
export function companionErrorText(error: unknown): string {
  const appError = toAppError(error);
  const { title } = describeError(appError);
  return appError.message && appError.message !== title ? `${title}：${appError.message}` : title;
}

/** 写后刷新并广播；刷新失败不影响已成功的写入（随后的 `companion:status` 推送仍会校正）。 */
function refresh(): Promise<void> {
  return companionStatus().then(
    () => undefined,
    () => undefined,
  );
}

/** `companion_gateway_set{enabled}` */
export async function companionGatewaySet(req: { enabled: boolean }): Promise<void> {
  await ipc.companionGatewaySet({ enabled: req.enabled });
  await refresh();
}

/**
 * `companion_settings_set` 为整体替换：补丁未给出的字段（含 listenPort）以服务端当前值补齐。中继的类型与地址须
 * 同时给出；知情确认绑定端点，首次开启或更换端点后开启须带 `relayConsent: true`（只在为 true 时上送）。
 */
export async function companionSettingsSet(patch: CompanionSettingsPatch): Promise<void> {
  const current = await ipc.companionStatus();
  const relayKind = patch.relayKind ?? current.relayKind;
  const relayUrl = patch.relayUrl === undefined ? current.relayUrl : patch.relayUrl;
  if (!relayKind !== !relayUrl) {
    throw new AppError('INVALID_ARGUMENT', '网关尚未提供官方中继地址，暂时无法开启官方中继；请改用自托管中继（wss://）。');
  }
  await ipc.companionSettingsSet({
    tailnetWssEnabled: patch.tailnetWssEnabled ?? current.tailnetWssEnabled,
    keepAwakePinned: patch.keepAwakePinned ?? current.keepAwakePinned,
    listenPort: current.listenPort,
    relayEnabled: patch.relayEnabled ?? current.relayEnabled,
    relayKind,
    relayUrl,
    ...(patch.relayConsent === true ? { relayConsent: true } : {}),
  });
  await refresh();
}

/** `companion_pair_begin` → `{pairingId, qrPayload, expiresAt}`（120 s）。 */
export async function companionPairStart(): Promise<CompanionPairBeginRes> {
  const begin = await ipc.companionPairBegin();
  await refresh();
  return begin;
}

/**
 * `companion_pair_confirm{pairingId, sasMatches}` → 新设备 ID。网关未回传设备 ID 时为 null：调用方不得据其它来源
 * （如在线会话差集）猜测新设备，以免把授权写给另一台手机。
 */
export async function companionPairConfirm(req: { pairingId: string; sasMatches: boolean }): Promise<{ deviceId: string | null }> {
  const res: unknown = await ipc.companionPairConfirm({ pairingId: req.pairingId, sasMatches: req.sasMatches });
  await refresh();
  const deviceId = (res as { deviceId?: unknown } | undefined)?.deviceId;
  return { deviceId: typeof deviceId === 'string' && deviceId !== '' ? deviceId : null };
}

/**
 * 中止配对 = `companion_pair_confirm{pairingId, sasMatches: false}`。网关以 INVALID_ARGUMENT 结束已拒绝 / 已失效的配对、
 * 以 REMOTE_UNAVAILABLE 表示网关已不在线，两者配对都已作废，视为中止成功；其余错误照常抛出。
 */
export async function companionPairAbort(pairingId: string): Promise<void> {
  try {
    await ipc.companionPairConfirm({ pairingId, sasMatches: false });
  } catch (error) {
    if (!toAppError(error).is('INVALID_ARGUMENT', 'REMOTE_UNAVAILABLE')) throw error;
  }
  await refresh();
}

/** `companion_sessions_list` → 在线设备视图（同一设备取最近会话；授权字段为占位，`policyKnown: false`）。 */
export async function companionDevicesList(): Promise<CompanionDeviceView[]> {
  return latestSessions(await ipc.companionSessionsList()).map((session) => ({
    ...DEFAULT_DEVICE_GRANTS,
    deviceId: session.deviceId,
    displayName: '手机',
    online: true,
    lastPath: asPath(session.path),
    lastSeenAt: session.lastRequestAt,
    webauthnRegistered: false,
    revokedAt: null,
    revokeReason: null,
    requireWebauthnT2: true,
    policyKnown: false,
  }));
}

/** `companion_device_update{deviceId, scopes, tierMax, grants, allowTaskDispatch, maxTaskBudgetTokens, requireWebauthnT2: true}`；写后刷新并广播。 */
export async function companionDeviceUpdate(req: CompanionDeviceGrants & { deviceId: string }): Promise<void> {
  await ipc.companionDeviceUpdate({
    deviceId: req.deviceId,
    scopes: [...req.scopes],
    tierMax: req.tierMax,
    grants: [...req.grants],
    allowTaskDispatch: req.allowTaskDispatch,
    maxTaskBudgetTokens: req.maxTaskBudgetTokens,
    requireWebauthnT2: true,
  });
  await refresh();
}

/** `companion_revoke{deviceId}` */
export async function companionDeviceRevoke(deviceId: string): Promise<void> {
  await ipc.companionRevoke({ deviceId });
  await refresh();
}

/** `companion_revoke{all: true}` */
export async function companionDevicesRevokeAll(): Promise<void> {
  await ipc.companionRevoke({ all: true });
  await refresh();
}

/** `merge_rollback{mergeId, expectedPostMergeState, idempotencyKey, confirm}`（W4 合入审阅面板消费；确认门票原样回传）。 */
export function mergeRollback(req: MergeRollbackReq): Promise<void> {
  return ipc.mergeRollback(req);
}

/**
 * M2-F02（RQ-7 = A+；C-47 条件 ②）：只读 `sandbox_merge_preview`——服务端按卡片 / 执行次数 / 目标返回最新 `applied`
 * 回执（`alreadyApplied`）。合入影子面板只在回滚成功后用它按原 mergeId 比对刷新；不写盘、不占用幂等键。
 */
export function sandboxMergePreview(
  req: Parameters<typeof ipc.sandboxMergePreview>[0],
): ReturnType<typeof ipc.sandboxMergePreview> {
  return ipc.sandboxMergePreview(req);
}

/**
 * M2-F02（Codex L2 MAJOR-4）：只读 `sandbox_artifact_read`——合入影子面板按需展开单个已合入文件，按
 * runId / taskCardId / attempt / relPath 读取该次执行的沙箱快照；不写盘、不占用幂等键。
 */
export function sandboxArtifactRead(req: SandboxArtifactReadReq): Promise<ArtifactContent> {
  return ipc.sandboxArtifactRead(req);
}
