/**
 * IPC 客户端：77 个命令的强类型封装（V1.2：plugin_list + 9 个中立 remote_* + 6 个 device_* / local_share_*；
 * bridge_* 迁移兼容命令保留）。
 *
 * - 业务代码只经本文件调用后端（ESLint no-restricted-imports 强制）；所有失败统一转换为 AppError。
 * - 后端选择：开发态且 `import.meta.env.VITE_IPC_MOCK === '1'` → 动态加载 ./mock；否则 → Tauri invoke。
 *   mock 分支包在 `import.meta.env.DEV` 内：生产构建中 DEV 恒为 false，整段分支与 mock chunk 被死代码消除，
 *   再由 vite.config.ts 的构建护栏与 scripts/fe-assert-no-mock.mjs 双重断言（FA-12）。
 */

import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { AppError, toAppError } from './errors';
import type {
  AuditLogQueryReq,
  AliasesPreviewReq,
  AppMarkReadyReq,
  ArtifactReadReq,
  BoardSnapshotReq,
  BridgeIsoGcReq,
  BridgeLegacySyncPauseReq,
  BridgeRoutePreviewReq,
  BridgeTaskCancelReq,
  BridgeTaskDiscardReq,
  BridgeTaskMergeReq,
  BridgeTaskReq,
  BridgeTaskReviewReq,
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
  SessionCreateReq,
  SessionDetailReq,
  SessionListReq,
  SessionUpdateReq,
  SettingsUpdateReq,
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
      try {
        // 约定：参数为单个 req 对象；无参数命令不传 args（CP §6.1）。
        // V1.2：remote_* 的 Rust 形参为 (transport_id, req)，请求本身即 `{ transportId, req }`，原样作为 args。
        const args =
          req === undefined ? undefined : cmd.startsWith('remote_') ? (req as unknown as Record<string, unknown>) : { req };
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

let backendPromise: Promise<IpcBackend> | null = null;

/** 惰性创建并缓存后端适配器（加载失败时清除缓存，允许下次重试）。 */
export function getBackend(): Promise<IpcBackend> {
  backendPromise ??= loadBackend().catch((error: unknown) => {
    backendPromise = null;
    throw toAppError(error);
  });
  return backendPromise;
}

/** 丢弃已缓存的后端（测试隔离 / HMR 使用）。 */
export function resetIpcBackend(): void {
  backendPromise = null;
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
    ...args: CommandReq<C> extends void ? [] : [req: CommandReq<C>]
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
  // 21–22 · BE-05a（mac-bridge 部分由 BE-10 实现）
  cliStatus: () => invokeCommand('cli_status', undefined),
  cliProbe: (req: CliProbeReq) => invokeCommand('cli_probe', req),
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
  preflightCheck: (req: PreflightReq) => invokeCommand('preflight_check', req),
  // V1.1 · 开放式自定义编排模板（lib.rs 中紧随 preflight_check；内置模板只读，复制后才能修改 / 删除）
  workflowList: () => invokeCommand('workflow_list', undefined),
  workflowGet: (req: WorkflowGetReq) => invokeCommand('workflow_get', req),
  workflowSave: (req: WorkflowSaveReq) => invokeCommand('workflow_save', req),
  workflowClone: (req: WorkflowCloneReq) => invokeCommand('workflow_clone', req),
  workflowDelete: (req: WorkflowDeleteReq) => invokeCommand('workflow_delete', req),
  // V1.2 · 外部传输插件状态 + 中立远端任务命令（lib.rs 中紧随 workflow_delete；请求形如 { transportId, req }）
  pluginList: () => invokeCommand('plugin_list', undefined),
  remoteTaskInspect: bind('remote_task_inspect'),
  remoteTaskDiff: bind('remote_task_diff'),
  remoteTaskReview: bind('remote_task_review'),
  remoteTaskMerge: bind('remote_task_merge'),
  remoteTaskDiscard: bind('remote_task_discard'),
  /** 仅限用户显式触发（需二次确认）；永不由自动路径调用（C-14）。 */
  remoteTaskCancel: bind('remote_task_cancel'),
  remoteRoutePreview: bind('remote_route_preview'),
  remoteLegacySyncPause: bind('remote_legacy_sync_pause'),
  remoteIsoGc: bind('remote_iso_gc'),
  // V1.2 · 跨端算力设备 + 本机算力共享（lib.rs 中紧随 remote_iso_gc；标准 { req } 形式）
  deviceList: () => invokeCommand('device_list', undefined),
  deviceAddSsh: bind('device_add_ssh'),
  devicePairLan: bind('device_pair_lan'),
  deviceRemove: bind('device_remove'),
  localShareStatus: () => invokeCommand('local_share_status', undefined),
  localShareToggle: bind('local_share_toggle'),
  // 23–24 · BE-10
  nodeStatus: () => invokeCommand('node_status', undefined),
  /** 仅限用户显式触发（需二次确认）；永不由自动路径调用（C-14）。 */
  bridgeTaskCancel: (req: BridgeTaskCancelReq) => invokeCommand('bridge_task_cancel', req),
  // 25–34 · M2
  orchTriagePreview: (req: OrchTriagePreviewReq) => invokeCommand('orch_triage_preview', req),
  orchStart: (req: OrchStartReq) => invokeCommand('orch_start', req),
  orchGet: (req: OrchGetReq) => invokeCommand('orch_get', req),
  orchDecide: (req: OrchDecideReq) => invokeCommand('orch_decide', req),
  orchCancel: (req: OrchCancelReq) => invokeCommand('orch_cancel', req),
  spanToolEvents: (req: SpanToolEventsReq) => invokeCommand('span_tool_events', req),
  boardSnapshot: (req: BoardSnapshotReq) => invokeCommand('board_snapshot', req),
  sandboxArtifactRead: (req: SandboxArtifactReadReq) => invokeCommand('sandbox_artifact_read', req),
  bridgeIsoGc: (req: BridgeIsoGcReq) => invokeCommand('bridge_iso_gc', req),
  bridgeTaskDiscard: (req: BridgeTaskDiscardReq) => invokeCommand('bridge_task_discard', req),
  bridgeTaskInspect: (req: BridgeTaskReq) => invokeCommand('bridge_task_inspect', req),
  bridgeTaskDiff: (req: BridgeTaskReq) => invokeCommand('bridge_task_diff', req),
  bridgeRoutePreview: (req: BridgeRoutePreviewReq) => invokeCommand('bridge_route_preview', req),
  bridgeTaskReview: (req: BridgeTaskReviewReq) => invokeCommand('bridge_task_review', req),
  bridgeLegacySyncPause: (req: BridgeLegacySyncPauseReq) => invokeCommand('bridge_legacy_sync_pause', req),
  orchInterrupt: (req: OrchInterruptReq) => invokeCommand('orch_interrupt', req),
  auditLogsQuery: (req: AuditLogQueryReq) => invokeCommand('audit_logs_query', req),
  orchExportBundle: (req: OrchExportReq) => invokeCommand('orch_export_bundle', req),
  projectWriteLockStatus: (req: ProjectWriteLockStatusReq) => invokeCommand('project_write_lock_status', req),
  projectWorktreeList: (req: ProjectWorktreeListReq) => invokeCommand('project_worktree_list', req),
  projectWorktreeDiscard: (req: ProjectWorktreeDiscardReq) => invokeCommand('project_worktree_discard', req),
  sandboxMergeOutputs: (req: SandboxMergeReq) => invokeCommand('sandbox_merge_outputs', req),
  bridgeTaskMerge: (req: BridgeTaskMergeReq) => invokeCommand('bridge_task_merge', req),
} as const satisfies ClientCommands;

export type IpcClient = typeof ipc;
