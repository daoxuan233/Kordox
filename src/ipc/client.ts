/**
 * IPC client: 123 native commands and temporary mock-only adapters for older UI callers.
 *
 * - 业务代码只经本文件调用后端（ESLint no-restricted-imports 强制）；所有失败统一转换为 AppError。
 * - 后端选择：开发态且 `import.meta.env.VITE_IPC_MOCK === '1'` → 动态加载 ./mock；否则 → Tauri invoke。
 *   mock 分支包在 `import.meta.env.DEV` 内：生产构建中 DEV 恒为 false，整段分支与 mock chunk 被死代码消除，
 *   再由 vite.config.ts 的构建护栏与 scripts/fe-assert-no-mock.mjs 双重断言（FA-12）。
 */

import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { AppError, toAppError } from './errors';
import { isNativeCommand } from './types';
import type {
  AuditLogQueryReq,
  ApprovalAuditListReq,
  AliasesPreviewReq,
  AppMarkReadyReq,
  ArtifactReadReq,
  BoardSnapshotReq,
  CliProbeReq,
  CommandName,
  CommandReq,
  CommandRes,
  ConsentGetReq,
  ConsentGrantReq,
  DevUiHints,
  DriverDeleteReq,
  DriverProbeReq,
  DriverUpsertReq,
  EventName,
  IpcBackend,
  OrchCancelReq,
  OrchDecideReq,
  OrchExportReq,
  OrchGetReq,
  OrchInterruptReq,
  OrchStartReq,
  OrchTriagePreviewReq,
  PolicyUpdateReq,
  PreflightReq,
  ProjectFilesReq,
  ProjectRegisterReq,
  ProjectUnregisterReq,
  ProjectUpdateReq,
  ProjectWorktreeDiscardReq,
  ProjectWorktreeListReq,
  ProjectWriteLockStatusReq,
  RunCancelReq,
  RunStartReq,
  SandboxArtifactReadReq,
  SandboxMergeReq,
  SandboxMergeRes,
  SandboxMergePreviewReq,
  SandboxMergePreviewRes,
  SandboxMergeRecoverReq,
  SeatRef,
  SessionCreateReq,
  SessionDetailReq,
  SessionListReq,
  SessionUpdateReq,
  SettingsUpdateReq,
  SlotSeatsSetReq,
  SpanToolEventsReq,
  TranscriptPageReq,
  Unlisten,
  WireCommandRes,
  WorkflowCloneReq,
  WorkflowDeleteReq,
  WorkflowGetReq,
  WorkflowSaveReq,
} from './types';

declare global {
  interface ImportMetaEnv {
    /** '1' = 开发态使用 src/ipc/mock（仅 `npm run dev` / `npm run dev:mock` / Vitest 生效）。 */
    readonly VITE_IPC_MOCK?: string;
  }
}

export type IpcMode = 'tauri' | 'mock';

/** 当前 IPC 模式。生产构建恒为 'tauri'。 */
export function getIpcMode(): IpcMode {
  if (import.meta.env.DEV) {
    if (import.meta.env.VITE_IPC_MOCK === '1') return 'mock';
  }
  return 'tauri';
}

/* ───────────────────────── 后端适配 ───────────────────────── */

function hasTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function ipcUnavailable(): AppError {
  return new AppError(
    'CLIENT_IPC_UNAVAILABLE',
    '未检测到 Tauri 运行时（window.__TAURI_INTERNALS__ 缺失）：请通过 `npm run tauri dev` 启动桌面壳。',
  );
}

function createTauriBackend(): IpcBackend {
  return {
    kind: 'tauri',
    devHints: null,
    async invoke<C extends CommandName>(cmd: C, req: CommandReq<C>): Promise<WireCommandRes<C>> {
      if (!hasTauriRuntime()) throw ipcUnavailable();
      if (!isNativeCommand(cmd)) throw new AppError('NOT_IMPLEMENTED', 'This desktop command was retired.');
      try {
        // 约定：参数为单个 req 对象；无参数命令不传 args（CP §6.1）。
        // V1.2：remote_* 的 Rust 形参为 (transport_id, req)，请求本身即 `{ transportId, req }`，原样作为 args。
        // BE-N5：seat_network_get 的 Rust 形参为顶层 `seat`（无 req 包裹），请求本身即 `{ seat }`，同样原样作为 args。
        const args =
          req === undefined ? undefined : cmd.startsWith('remote_') || cmd.startsWith('trace_') || cmd === 'cli_state_import' || cmd === 'feature_setting_set' || cmd === 'evidence_report_get' || cmd === 'seat_network_get'
            ? (req as unknown as Record<string, unknown>) : { req };
        return await tauriInvoke<WireCommandRes<C>>(cmd, args);
      } catch (error) {
        throw toAppError(error);
      }
    },
    async listen(event: EventName, handler: (raw: unknown) => void): Promise<Unlisten> {
      if (!hasTauriRuntime()) throw ipcUnavailable();
      return tauriListen<unknown>(event, (e) => handler(e.payload));
    },
  };
}

function loadBackend(): Promise<IpcBackend> {
  if (import.meta.env.DEV) {
    if (import.meta.env.VITE_IPC_MOCK === '1') {
      return import('./mock').then((mod) =>
        mod.createMockBackend({ search: globalThis.location?.search ?? '' }),
      );
    }
  }
  return Promise.resolve(createTauriBackend());
}

let backendEpoch = 0;
let backendPromise: Promise<IpcBackend> | null = null;
let cachedBackend: IpcBackend | null = null;
const backendEpochListeners = new Set<() => void>();

export function getIpcBackendEpoch(): number {
  return backendEpoch;
}

export function subscribeIpcBackendEpoch(listener: () => void): () => void {
  backendEpochListeners.add(listener);
  return () => backendEpochListeners.delete(listener);
}

/** 惰性创建并缓存后端适配器（受 epoch 隔离保护，旧加载不能覆盖/清除 reset 后的新状态）。 */
export function getBackend(): Promise<IpcBackend> {
  if (backendPromise) return backendPromise;
  const epoch = backendEpoch;
  let loading: Promise<IpcBackend>;
  try {
    loading = loadBackend();
  } catch (error: unknown) {
    return Promise.reject(toAppError(error));
  }
  const wrapped = loading
    .then((backend) => {
      if (epoch === backendEpoch) {
        cachedBackend = backend;
      }
      return backend;
    })
    .catch((error: unknown) => {
      if (epoch === backendEpoch && backendPromise === wrapped) {
        backendPromise = null;
        cachedBackend = null;
      }
      throw toAppError(error);
    });
  backendPromise = wrapped;
  return wrapped;
}

/** 丢弃已缓存的后端并递增 epoch（测试隔离 / HMR 使用）。 */
export function resetIpcBackend(): void {
  backendEpoch += 1;
  backendPromise = null;
  cachedBackend = null;
  for (const listener of backendEpochListeners) listener();
}

/** 捕获当前适配器世代，供跨多个 IPC 往返的确认流程使用。 */
export function captureIpcBackendGuard(): () => boolean {
  const epoch = backendEpoch;
  return () => epoch === backendEpoch;
}

function createIpcGuardAbortedError(): Error {
  return Object.assign(new Error('ipc guard aborted'), { name: 'IpcGuardAborted' });
}

/** 带派发前断言的命令调用：若适配器尚在异步装载，装载完成（或期间被重置）后、真正派发前仍会复核 `canProceed()`。 */
export async function invokeGuardedCommand<C extends CommandName>(
  cmd: C,
  req: CommandReq<C>,
  canProceed: () => boolean,
): Promise<CommandRes<C>> {
  if (!canProceed()) throw createIpcGuardAbortedError();
  let epoch = backendEpoch;
  let backend = cachedBackend ?? (await getBackend());
  while (epoch !== backendEpoch) {
    if (!canProceed()) throw createIpcGuardAbortedError();
    epoch = backendEpoch;
    backend = cachedBackend ?? (await getBackend());
  }
  if (!canProceed()) throw createIpcGuardAbortedError();
  try {
    return await backend.invoke(cmd, req);
  } catch (error) {
    throw toAppError(error);
  }
}

/** 可主动失效的 IPC 作用域：同一份合入预览与其恢复确认共用；失效后不再派发，在途请求立即以中止结束。 */
export interface IpcScope {
  current(): boolean;
  invalidate(): void;
  /** 订阅失效（已失效时不再回调）；返回取消订阅函数。 */
  onInvalidate(listener: () => void): () => void;
}

/** 创建绑定当前适配器世代的作用域；`stillValid` 为额外的现场断言（如界面所选项目 / 会话仍一致）。 */
export function createIpcScope(stillValid: () => boolean = () => true): IpcScope {
  const sameBackend = captureIpcBackendGuard();
  const listeners = new Set<() => void>();
  let live = true;
  return {
    current: () => live && sameBackend() && stillValid(),
    invalidate() {
      if (!live) return;
      live = false;
      for (const listener of [...listeners]) listener();
      listeners.clear();
    },
    onInvalidate(listener) {
      if (!live) return () => undefined;
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** A preview and its recovery challenge cannot be dispatched or delivered in another scope. */
function invokeScopedMergeCommand<C extends 'sandbox_merge_preview' | 'sandbox_merge_recover'>(
  cmd: C,
  req: CommandReq<C>,
  scope: IpcScope | (() => boolean) = () => true,
): Promise<CommandRes<C>> {
  const target = typeof scope === 'function' ? createIpcScope(scope) : scope;
  return new Promise<CommandRes<C>>((resolve, reject) => {
    const offScope = target.onInvalidate(() => abort());
    const offEpoch = subscribeIpcBackendEpoch(() => abort());
    function abort(): void {
      offScope();
      offEpoch();
      reject(createIpcGuardAbortedError());
    }
    invokeGuardedCommand(cmd, req, target.current).then(
      (result) => {
        if (!target.current()) return abort();
        offScope();
        offEpoch();
        resolve(result);
      },
      (error: unknown) => {
        if (!target.current()) return abort();
        offScope();
        offEpoch();
        reject(error);
      },
    );
  });
}

/** mock 模式下 URL 参数固定的界面状态；真实 IPC 下为 null。 */
export async function getDevUiHints(): Promise<DevUiHints | null> {
  const backend = await getBackend();
  return backend.devHints;
}

/* ───────────────────────── 命令封装 ───────────────────────── */

/** 底层调用：命令名与 req / res 类型由 CommandMap 绑定；任何失败都以 AppError reject。 */
export async function invokeCommand<C extends CommandName>(
  cmd: C,
  req: CommandReq<C>,
): Promise<CommandRes<C>> {
  const backend = await getBackend();
  try {
    return await backend.invoke(cmd, req);
  } catch (error) {
    throw toAppError(error);
  }
}

type CamelCommand<C extends string> = C extends `${infer Head}_${infer Tail}`
  ? `${Head}${Capitalize<CamelCommand<Tail>>}`
  : C;
type ClientCommands = {
  [C in CommandName as CamelCommand<C>]: (
    ...args: C extends 'trace_record_enabled_get' ? [projectId: string]
      : C extends 'trace_record_enabled_set' ? [projectId: string, enabled: boolean]
      : C extends 'trace_inspect' ? [projectId: string, runId: string]
      : C extends 'seat_network_get' ? [seat: SeatRef]
      : CommandReq<C> extends void ? [] : [req: CommandReq<C>]
  ) => Promise<CommandRes<C>>;
};

/** 单参数命令的紧凑封装（V1.2 新增命令使用，控制入口 JS 体积）。 */
function bind<C extends CommandName>(cmd: C): (req: CommandReq<C>) => Promise<CommandRes<C>> {
  return (req) => invokeCommand(cmd, req);
}

/** 命令强类型封装（键名 = 命令名的 camelCase）。 */
export const ipc = {
  // 1–2 · BE-01
  appInfo: () => invokeCommand('app_info', undefined),
  appMarkReady: (req: AppMarkReadyReq) => invokeCommand('app_mark_ready', req),
  // 3–4 · BE-02
  settingsGet: () => invokeCommand('settings_get', undefined),
  settingsUpdate: (req: SettingsUpdateReq) => invokeCommand('settings_update', req),
  // 5–13 · BE-08
  projectList: () => invokeCommand('project_list', undefined),
  projectRegister: (req: ProjectRegisterReq) => invokeCommand('project_register', req),
  projectUpdate: (req: ProjectUpdateReq) => invokeCommand('project_update', req),
  projectUnregister: (req: ProjectUnregisterReq) => invokeCommand('project_unregister', req),
  projectFiles: (req: ProjectFilesReq) => invokeCommand('project_files', req),
  sessionList: (req: SessionListReq = {}) => invokeCommand('session_list', req),
  sessionCreate: (req: SessionCreateReq) => invokeCommand('session_create', req),
  sessionUpdate: (req: SessionUpdateReq) => invokeCommand('session_update', req),
  sessionDetail: (req: SessionDetailReq) => invokeCommand('session_detail', req),
  // 14–16 · BE-07a / BE-07b（远端取消分支由 BE-10 实现）
  runStart: (req: RunStartReq) => invokeCommand('run_start', req),
  runCancel: (req: RunCancelReq) => invokeCommand('run_cancel', req),
  transcriptPage: (req: TranscriptPageReq) => invokeCommand('transcript_page', req),
  // 17 · BE-08（verified 语义：sha256 恒为后端全文件流式哈希）
  artifactRead: (req: ArtifactReadReq) => invokeCommand('artifact_read', req),
  // 18–20 · BE-03
  aliasesSnapshot: () => invokeCommand('aliases_snapshot', undefined),
  aliasesReload: () => invokeCommand('aliases_reload', undefined),
  aliasesPreview: (req: AliasesPreviewReq) => invokeCommand('aliases_preview', req),
  // 21–22 · BE-05a（远端传输部分由 BE-10 实现）
  cliStatus: () => invokeCommand('cli_status', undefined),
  cliProbe: (req: CliProbeReq) => invokeCommand('cli_probe', req),
  cliStateImport: (req: { driverId: string; confirmed: boolean }) => invokeCommand('cli_state_import', req),
  // V1.1 · 授权账本 / 策略引擎 / 声明式自定义 CLI / 发送前预检（lib.rs 中紧随 cli_probe）
  consentGet: (req: ConsentGetReq) => invokeCommand('consent_get', req),
  consentGrant: (req: ConsentGrantReq) => invokeCommand('consent_grant', req),
  policyGet: () => invokeCommand('policy_get', undefined),
  policyUpdate: (req: PolicyUpdateReq) => invokeCommand('policy_update', req),
  driverList: () => invokeCommand('driver_list', undefined),
  driverUpsert: (req: DriverUpsertReq) => invokeCommand('driver_upsert', req),
  driverDelete: (req: DriverDeleteReq) => invokeCommand('driver_delete', req),
  /** live = true 会真实调用一次模型（消耗额度）：只能在用户显式确认后调用。 */
  driverProbe: (req: DriverProbeReq) => invokeCommand('driver_probe', req),
  // M1-B10 · 可执行文件能力（lib.rs 中紧随 driver_probe）
  /** 只读：各设备上已发现可执行文件的声明 / 实测能力与已启用模块。 */
  exeCapsList: () => invokeCommand('exe_caps_list', undefined),
  /** 写入：实测一次能力；后端要求确认时返回 CONFIRMATION_REQUIRED，门票原样作为 `confirm` 回传。 */
  exeCapsProbe: bind('exe_caps_probe'),
  // BE-N2 · 槽位席位（lib.rs 中紧随 exe_caps_probe；标准 { req } 形式）
  /** 只读：六个逻辑槽位的执行席位与后端诊断（始终返回 6 个槽位；初始 revision = 0）。 */
  slotSeatsGet: () => invokeCommand('slot_seats_get', undefined),
  /**
   * 写入：全量替换槽位席位（省略的槽位恢复自动路由）。首次调用不带 `confirm`，后端返回 CONFIRMATION_REQUIRED
   * （policy_change）挑战；用户确认后保持同一 `requestId` 与参数、把门票原样作为 `confirm` 回传。
   * `expectedRevision` 与当前版本不符时返回 DECISION_STALE（slot_seats_revision_conflict），需重新读取后再保存。
   */
  slotSeatsSet: (req: SlotSeatsSetReq) => invokeCommand('slot_seats_set', req),
  // V1.2 BE-N5 · 席位级联网策略（lib.rs 中位于 slot_seats_set 之后、preflight_check 之前）
  /**
   * 只读：席位（可执行程序 × 模型别名 × 设备）的联网档位、主机白名单与实际执行方式。`enforcement` 由后端按载体
   * 实时判定，`none` 表示该载体无法强制执行网络限制（不受控），界面必须如实展示。Rust 形参为 `seat`（顶层参数）。
   */
  seatNetworkGet: (seat: SeatRef) => invokeCommand('seat_network_get', { seat }),
  /**
   * 写入：切换联网档位。`allowlist`（T2）/ `open`（T3）首次提交返回 CONFIRMATION_REQUIRED（`detail.reason` =
   * network_access、`detail.digest`），只有用户在二次确认中明确同意后，才以同一 `requestId` 与相同参数携带服务端门票
   * `confirm` 重试（前端不得自行构造摘要）；`allowlist` 需 1–128 个精确 DNS 主机名，其余档位传 `hosts: []`。
   */
  seatNetworkSet: bind('seat_network_set'),
  preflightCheck: (req: PreflightReq) => invokeCommand('preflight_check', req),
  // V1.1 · 开放式自定义编排模板（lib.rs 中紧随 preflight_check；内置模板只读，复制后才能修改 / 删除）
  workflowList: () => invokeCommand('workflow_list', undefined),
  workflowGet: (req: WorkflowGetReq) => invokeCommand('workflow_get', req),
  workflowSave: (req: WorkflowSaveReq) => invokeCommand('workflow_save', req),
  workflowClone: (req: WorkflowCloneReq) => invokeCommand('workflow_clone', req),
  workflowDelete: (req: WorkflowDeleteReq) => invokeCommand('workflow_delete', req),
  // M1-B11 · 卡级验证 / 收割发现 / 卡级工作树（lib.rs 中紧随 workflow_delete；标准 { req } 形式）
  /** 只读：项目当前生效的验证配置（未建立时为 null）。 */
  verifyProfileGet: bind('verify_profile_get'),
  /** 决策：信任验证配置并继续运行（需要确认时按挑战门票原样回传 `confirm`）。 */
  verifyProfileTrust: bind('verify_profile_trust'),
  cardVerificationsList: bind('card_verifications_list'),
  /** 写入：覆写任务卡验证强度；跳过验证需确认（挑战门票原样作为 `confirm` 回传）。 */
  cardVerifyOverride: bind('card_verify_override'),
  harvestFindingsList: bind('harvest_findings_list'),
  harvestFindingsAccept: bind('harvest_findings_accept'),
  cardWorktreesList: bind('card_worktrees_list'),
  // V1.2 · 外部传输插件状态 + 中立远端任务命令（lib.rs 中紧随 workflow_delete；请求形如 { transportId, req }）
  pluginList: () => invokeCommand('plugin_list', undefined),
  remoteJobInspect: bind('remote_job_inspect'),
  remoteJobDiff: bind('remote_job_diff'),
  remoteJobReview: bind('remote_job_review'),
  remoteJobMerge: bind('remote_job_merge'),
  remoteJobDiscard: bind('remote_job_discard'),
  /** 仅限用户显式触发（需二次确认）；永不由自动路径调用（C-14）。 */
  remoteJobCancel: bind('remote_job_cancel'),
  remoteRoutePreview: bind('remote_route_preview'),
  remoteIsoGc: bind('remote_iso_gc'),
  // M1-B05 · UD-10 遗留隔离引用两步清理（lib.rs 中紧随 remote_iso_gc；标准 { req } 形式）
  /** 只读：盘点本项目的遗留隔离引用（逐条给出 SHA、是否已合入 HEAD、是否可清理及阻断原因）。 */
  legacyRefsPreview: bind('legacy_refs_preview'),
  /**
   * 写入：按预览 SHA 比较删除所选引用。首次调用不带 `confirm`，后端返回 CONFIRMATION_REQUIRED 挑战；
   * 只有用户在二次确认中明确同意后，才能把挑战门票原样作为 `confirm` 回传（前端不得自行构造摘要）。
   */
  legacyRefsCleanup: bind('legacy_refs_cleanup'),
  // V1.2 · 跨端算力设备 + 本机算力共享（lib.rs 中紧随 legacy_refs_cleanup；标准 { req } 形式）
  deviceList: () => invokeCommand('device_list', undefined),
  deviceAddSsh: bind('device_add_ssh'),
  devicePairLan: bind('device_pair_lan'),
  deviceRemove: bind('device_remove'),
  localShareStatus: () => invokeCommand('local_share_status', undefined),
  localShareToggle: bind('local_share_toggle'),
  // 23–24 · BE-10
  nodeStatus: () => invokeCommand('node_status', undefined),
  // 25–34 · M2
  orchTriagePreview: (req: OrchTriagePreviewReq) => invokeCommand('orch_triage_preview', req),
  orchStart: (req: OrchStartReq) => invokeCommand('orch_start', req),
  orchGet: (req: OrchGetReq) => invokeCommand('orch_get', req),
  orchDecide: (req: OrchDecideReq) => invokeCommand('orch_decide', req),
  orchCancel: (req: OrchCancelReq) => invokeCommand('orch_cancel', req),
  spanToolEvents: (req: SpanToolEventsReq) => invokeCommand('span_tool_events', req),
  boardSnapshot: (req: BoardSnapshotReq) => invokeCommand('board_snapshot', req),
  sandboxArtifactRead: (req: SandboxArtifactReadReq) => invokeCommand('sandbox_artifact_read', req),
  orchInterrupt: (req: OrchInterruptReq) => invokeCommand('orch_interrupt', req),
  auditLogsQuery: (req: AuditLogQueryReq) => invokeCommand('audit_logs_query', req),
  approvalAuditList: (req: ApprovalAuditListReq) => invokeCommand('approval_audit_list', req),
  approvalAuditVerify: () => invokeCommand('approval_audit_verify', undefined),
  orchExportBundle: (req: OrchExportReq) => invokeCommand('orch_export_bundle', req),
  projectWriteLockStatus: (req: ProjectWriteLockStatusReq) => invokeCommand('project_write_lock_status', req),
  projectWorktreeList: (req: ProjectWorktreeListReq) => invokeCommand('project_worktree_list', req),
  projectWorktreeDiscard: (req: ProjectWorktreeDiscardReq) => invokeCommand('project_worktree_discard', req),
  /**
   * 写入：幂等合入沙箱产出。`expected*` 三摘要与 `confirm` 必须原样取自同一份 `sandboxMergePreview` 结果
   * （前端不得自行构造摘要）；同 `idempotencyKey` + 同载荷重试按成功重放（`replayed: true`，不重复写盘），
   * 同键不同载荷报 `IDEMPOTENCY_CONFLICT`。`approvedOutOfScopePaths` 必须与预览的可覆写越界路径完全一致。
   */
  sandboxMergeOutputs: (req: SandboxMergeReq): Promise<SandboxMergeRes> => invokeCommand('sandbox_merge_outputs', req),
  /**
   * 只读：服务端权威合入预览（产出摘要 / 目标版本 / 目标状态、文件、越界与不可覆写路径、既有合入回执、
   * 确认凭据 `confirm`）。不写磁盘、不占用幂等键，可随时刷新。
   */
  sandboxMergePreview: (req: SandboxMergePreviewReq, scope?: IpcScope | (() => boolean)): Promise<SandboxMergePreviewRes> =>
    invokeScopedMergeCommand('sandbox_merge_preview', req, scope),
  /** 恢复只标记中断记录，不写文件；与所属预览共用作用域，作用域失效或后端重置后不派发、不交付结果。 */
  sandboxMergeRecover: (req: SandboxMergeRecoverReq, scope?: IpcScope | (() => boolean)): Promise<void> =>
    invokeScopedMergeCommand('sandbox_merge_recover', req, scope),
  companionStatus: () => invokeCommand('companion_status', undefined),
  companionGatewaySet: bind('companion_gateway_set'),
  companionSettingsSet: bind('companion_settings_set'),
  companionPairBegin: () => invokeCommand('companion_pair_begin', undefined),
  companionPairConfirm: bind('companion_pair_confirm'),
  companionDeviceUpdate: bind('companion_device_update'),
  companionRevoke: bind('companion_revoke'),
  companionSessionsList: () => invokeCommand('companion_sessions_list', undefined),
  mergeRollback: bind('merge_rollback'),
  inboxList: bind('inbox_list'),
  traceRecordEnabledGet: (projectId: string) => invokeCommand('trace_record_enabled_get', { projectId }),
  traceRecordEnabledSet: (projectId: string, enabled: boolean) =>
    invokeCommand('trace_record_enabled_set', { projectId, enabled }),
  traceInspect: (projectId: string, runId: string) => invokeCommand('trace_inspect', { projectId, runId }),
  orchWaitAndResume: bind('orch_wait_and_resume'),
  runEventsPage: bind('run_events_page'),
  evalReportRead: bind('eval_report_read'),
  featureSettingSet: bind('feature_setting_set'),
  mergeQueueGet: bind('merge_queue_get'),
  mergeQueueApply: bind('merge_queue_apply'),
  evidenceReportGet: bind('evidence_report_get'),
  raceStart: bind('race_start'),
  raceScheduleList: bind('race_schedule_list'),
  raceScheduleUpsert: bind('race_schedule_upsert'),
  raceScheduleConsent: bind('race_schedule_consent'),
  raceScheduleSetState: bind('race_schedule_set_state'),
  raceScheduleFires: bind('race_schedule_fires'),
  routingSuggestionAccept: bind('routing_suggestion_accept'),
  raceReportGet: bind('race_report_get'),
  raceWeeklyGet: bind('race_weekly_get'),
  memoryCandidatesList: bind('memory_candidates_list'),
  memoryCandidateResolve: bind('memory_candidate_resolve'),
  astGrepProbe: bind('ast_grep_probe'),
  memoryItemsList: bind('memory_items_list'),
  memoryItemSync: bind('memory_item_sync'),
  memoryRetireSuggestions: bind('memory_retire_suggestions'),
  memoryItemRetire: bind('memory_item_retire'),
} as const satisfies ClientCommands;

export type IpcClient = typeof ipc;

/* ── 沙箱合入：预览 / 提交的请求与返回类型（组件经本文件引用，与 ipc.sandboxMerge* 一一对应） ── */
export type { SandboxMergePreviewReq, SandboxMergePreviewRes, SandboxMergeRecoverReq, SandboxMergeReq, SandboxMergeRes };
/** 预览中的既有合入回执（`alreadyApplied` 非空时的形状）。 */
export type MergeReceiptView = NonNullable<SandboxMergePreviewRes['alreadyApplied']>;
