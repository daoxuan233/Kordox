/**
 * Arrangement Studio · IPC 契约前端镜像（M1–M3）
 *
 * 规模：**77 Commands / 9 Events / 45 ErrorCode**（V1.1 新增 9 个策略 / 授权 / 自定义 CLI / 预检命令与
 * 5 个 workflow_* 编排模板命令；orch_start 新增可选 workflowId；V1.2 新增 plugin_list 与 9 个中立 remote_*
 * 命令，原 9 个 bridge_* 作为迁移兼容命令保留；V1.2 再新增 4 个 device_* 与 2 个 local_share_* 命令）。
 *
 * 单一事实来源 = ts-rs 生成的 src/ipc/bindings/**（只读）：
 *   - M2 新增的全部 DTO / 枚举 **直接从 ./bindings/* 重新导出**，本文件不再手写任何字面量联合；
 *   - `ErrorCode`、`AppErrorPayload`、`SettingsUpdateReq` 直接取 bindings；
 *   - `SpanView` / `TurnView` / `Settings` 由 bindings 类型**派生**：字段名与字段类型逐一取自 bindings，
 *     只有 M2 增量字段（SpanView.dispatchedAt / usage / step、TurnView.replySpanId / orchestration、
 *     Settings.review / routeMode / routePins）在前端镜像中为「可选」——读取端容忍缺失（缺失 ≡ null / 默认值，
 *     与 §0.7「读取时缺失字段取默认值」一致），使 M1 时期的夹具与组件单测无需改动即可通过类型检查。
 *     真实后端始终下发这些字段；精确的线上形状另以 `WireSpanView` / `WireTurnView` / `WireSettings` 导出。
 *     `BINDINGS_MIRROR_CHECK` 在编译期断言：键集合与 bindings 完全相同、bindings → 镜像可赋值、
 *     `Required<镜像>` → bindings 可赋值（字段类型逐一一致）。
 *   - M1 时期已在 G0 R3 逐项对齐的其余 DTO 保持原有声明（形状与 bindings 一致）。
 *
 * 约定（CP §6.1）：命令名 snake_case，参数为单个 `req` 对象（camelCase），返回 Result<T, AppError>；
 * 事件名 `domain:name`，负载为信封 `{ v: 1, ts, data }`。
 * 注意：`RunProfile` 不导出 TS（§0.6），前端只使用 `ExecutionMode`；
 * `WorkGroupState = OrchestrationState | SpanState` 中 'failed' 两边都有，判别编排组一律用 `group.runId !== null`。
 */

import type { AppErrorPayload as BindingAppErrorPayload } from './bindings/AppErrorPayload';
import type { AgentEventDto } from './bindings/AgentEventDto';
import type { ArtifactContent as WireArtifactContent } from './bindings/ArtifactContent';
import type { AuditLogQueryReq } from './bindings/AuditLogQueryReq';
import type { AuditLogQueryRes } from './bindings/AuditLogQueryRes';
import type { BoardSnapshotReq } from './bindings/BoardSnapshotReq';
import type { BridgeIsoGcReport } from './bindings/BridgeIsoGcReport';
import type { BridgeIsoGcReq } from './bindings/BridgeIsoGcReq';
import type { BridgeLegacySyncPauseReq } from './bindings/BridgeLegacySyncPauseReq';
import type { BridgeRoutePreview } from './bindings/BridgeRoutePreview';
import type { BridgeRoutePreviewReq } from './bindings/BridgeRoutePreviewReq';
import type { BridgeTaskDiff } from './bindings/BridgeTaskDiff';
import type { BridgeTaskDiscardReport } from './bindings/BridgeTaskDiscardReport';
import type { BridgeTaskDiscardReq } from './bindings/BridgeTaskDiscardReq';
import type { BridgeTaskInspect } from './bindings/BridgeTaskInspect';
import type { BridgeTaskMergeReq } from './bindings/BridgeTaskMergeReq';
import type { BridgeTaskReq } from './bindings/BridgeTaskReq';
import type { BridgeTaskReviewReq } from './bindings/BridgeTaskReviewReq';
import type { BridgeTaskSummary } from './bindings/BridgeTaskSummary';
import type { ErrorCode as BindingErrorCode } from './bindings/ErrorCode';
import type { EventEnvelope as BindingEventEnvelope } from './bindings/EventEnvelope';
import type { OrchCancelReq } from './bindings/OrchCancelReq';
import type { OrchDecideReq } from './bindings/OrchDecideReq';
import type { OrchExportReq } from './bindings/OrchExportReq';
import type { OrchExportRes } from './bindings/OrchExportRes';
import type { OrchestrationRunView } from './bindings/OrchestrationRunView';
import type { OrchestrationState } from './bindings/OrchestrationState';
import type { OrchGetReq } from './bindings/OrchGetReq';
import type { OrchInterruptReq } from './bindings/OrchInterruptReq';
import type { OrchStartReq } from './bindings/OrchStartReq';
import type { OrchStartRes } from './bindings/OrchStartRes';
import type { OrchTriagePreviewReq } from './bindings/OrchTriagePreviewReq';
import type { Page as WirePage } from './bindings/Page';
import type { ProjectWorktreeDiscardReq } from './bindings/ProjectWorktreeDiscardReq';
import type { ProjectWorktreeListReq } from './bindings/ProjectWorktreeListReq';
import type { ProjectWorktreeView } from './bindings/ProjectWorktreeView';
import type { ProjectWriteLockStatus } from './bindings/ProjectWriteLockStatus';
import type { ProjectWriteLockStatusReq } from './bindings/ProjectWriteLockStatusReq';
import type { ReviewConfig } from './bindings/ReviewConfig';
import type { RoutePins } from './bindings/RoutePins';
import type { SandboxArtifactReadReq } from './bindings/SandboxArtifactReadReq';
import type { SandboxMergeReq } from './bindings/SandboxMergeReq';
import type { SandboxMergeRes } from './bindings/SandboxMergeRes';
import type { SessionDetail as WireSessionDetail } from './bindings/SessionDetail';
import type { SessionSummary as WireSessionSummary } from './bindings/SessionSummary';
import type { Settings as BindingSettings } from './bindings/Settings';
import type { SettingsUpdateReq as BindingSettingsUpdateReq } from './bindings/SettingsUpdateReq';
import type { SpanToolEvent } from './bindings/SpanToolEvent';
import type { SpanToolEventsReq } from './bindings/SpanToolEventsReq';
import type { SpanView as BindingSpanView } from './bindings/SpanView';
import type { TriagePreview } from './bindings/TriagePreview';
import type { TurnView as BindingTurnView } from './bindings/TurnView';
import type { WorkBoardSnapshot } from './bindings/WorkBoardSnapshot';
import type { WorkGroup } from './bindings/WorkGroup';
import type { ConsentGetReq } from './bindings/ConsentGetReq';
import type { ConsentGrantReq } from './bindings/ConsentGrantReq';
import type { ConsentRecord } from './bindings/ConsentRecord';
import type { CustomDriver } from './bindings/CustomDriver';
import type { DriverDeleteReq } from './bindings/DriverDeleteReq';
import type { DriverProbeReq } from './bindings/DriverProbeReq';
import type { DriverProbeResult } from './bindings/DriverProbeResult';
import type { DriverUpsertReq } from './bindings/DriverUpsertReq';
import type { PolicyProfile } from './bindings/PolicyProfile';
import type { PolicyUpdateReq } from './bindings/PolicyUpdateReq';
import type { PreflightReport } from './bindings/PreflightReport';
import type { PreflightReq } from './bindings/PreflightReq';
import type { WorkflowCloneReq } from './bindings/WorkflowCloneReq';
import type { WorkflowDeleteReq } from './bindings/WorkflowDeleteReq';
import type { WorkflowGetReq } from './bindings/WorkflowGetReq';
import type { WorkflowSaveReq } from './bindings/WorkflowSaveReq';
import type { WorkflowTemplateSpec } from './bindings/WorkflowTemplateSpec';
import type { PluginStatusView } from './bindings/PluginStatusView';
import type { RemoteIsoGcReport } from './bindings/RemoteIsoGcReport';
import type { RemoteIsoGcReq } from './bindings/RemoteIsoGcReq';
import type { RemoteLegacySyncPauseReq } from './bindings/RemoteLegacySyncPauseReq';
import type { RemoteRoutePreview } from './bindings/RemoteRoutePreview';
import type { RemoteRoutePreviewReq } from './bindings/RemoteRoutePreviewReq';
import type { RemoteTaskCancelReq } from './bindings/RemoteTaskCancelReq';
import type { RemoteTaskDiff } from './bindings/RemoteTaskDiff';
import type { RemoteTaskDiscardReport } from './bindings/RemoteTaskDiscardReport';
import type { RemoteTaskDiscardReq } from './bindings/RemoteTaskDiscardReq';
import type { RemoteTaskInspect } from './bindings/RemoteTaskInspect';
import type { RemoteTaskMergeReq } from './bindings/RemoteTaskMergeReq';
import type { RemoteTaskReq } from './bindings/RemoteTaskReq';
import type { RemoteTaskReviewReq } from './bindings/RemoteTaskReviewReq';
import type { RemoteTaskSummary } from './bindings/RemoteTaskSummary';
import type { RouteEntryView as BindingRouteEntryView } from './bindings/RouteEntryView';
import type { RunnerKind } from './bindings/RunnerKind';
import type { DeviceAddSshReq } from './bindings/DeviceAddSshReq';
import type { DevicePairLanReq } from './bindings/DevicePairLanReq';
import type { DeviceRemoveReq } from './bindings/DeviceRemoveReq';
import type { DeviceView } from './bindings/DeviceView';
import type { LocalShareStatus } from './bindings/LocalShareStatus';
import type { LocalShareToggleReq } from './bindings/LocalShareToggleReq';

/* ════════════════════════════ M2 DTO（直接重新导出 bindings） ════════════════════════════ */

// 编排枚举
export type { OrchestrationState } from './bindings/OrchestrationState';
export type { ExecutionMode } from './bindings/ExecutionMode';
export type { TriageLevel } from './bindings/TriageLevel';
export type { TriageBand } from './bindings/TriageBand';
export type { StepPhase } from './bindings/StepPhase';
export type { StepKind } from './bindings/StepKind';
export type { StepState } from './bindings/StepState';
export type { TaskCardStage } from './bindings/TaskCardStage';
export type { R2Result } from './bindings/R2Result';
export type { CardExecState } from './bindings/CardExecState';
export type { ReviewGate } from './bindings/ReviewGate';
export type { ReviewSeverity } from './bindings/ReviewSeverity';
export type { ReviewVerdict } from './bindings/ReviewVerdict';
export type { DecisionKind } from './bindings/DecisionKind';
export type { DecisionState } from './bindings/DecisionState';
export type { DecisionChoiceKind } from './bindings/DecisionChoiceKind';
export type { RouteMode } from './bindings/RouteMode';
export type { RouteSource } from './bindings/RouteSource';
export type { R3Limit } from './bindings/R3Limit';
export type { SandboxChangeKind } from './bindings/SandboxChangeKind';
// 设置增量
export type { RolePin } from './bindings/RolePin';
export type { RoutePins } from './bindings/RoutePins';
export type { ReviewConfig } from './bindings/ReviewConfig';
// SpanView / TurnView 增量与历史过程事件
export type { SpanUsageView } from './bindings/SpanUsageView';
export type { StepRef } from './bindings/StepRef';
export type { OrchTurnRef } from './bindings/OrchTurnRef';
export type { SpanToolEvent } from './bindings/SpanToolEvent';
export type { SpanToolEventsReq } from './bindings/SpanToolEventsReq';
// 编排命令与视图
export type { OrchTriagePreviewReq } from './bindings/OrchTriagePreviewReq';
export type { TriageView } from './bindings/TriageView';
export type { RouteEntryView } from './bindings/RouteEntryView';
export type { TriagePreview } from './bindings/TriagePreview';
export type { OrchStartReq } from './bindings/OrchStartReq';
export type { OrchStartRes } from './bindings/OrchStartRes';
export type { OrchGetReq } from './bindings/OrchGetReq';
export type { OrchDecideReq } from './bindings/OrchDecideReq';
export type { OrchDecideOptions } from './bindings/OrchDecideOptions';
export type { OrchCancelReq } from './bindings/OrchCancelReq';
export type { StepView } from './bindings/StepView';
export type { ReviewPoint } from './bindings/ReviewPoint';
export type { ReviewRoundView } from './bindings/ReviewRoundView';
export type { SandboxOutputView } from './bindings/SandboxOutputView';
export type { TaskCardView } from './bindings/TaskCardView';
export type { DecisionOption } from './bindings/DecisionOption';
export type { DecisionView } from './bindings/DecisionView';
export type { OrchestrationRunView } from './bindings/OrchestrationRunView';
// 看板（§2.5）
export type { BoardSnapshotReq } from './bindings/BoardSnapshotReq';
export type { WorkBoardSnapshot } from './bindings/WorkBoardSnapshot';
export type { WorkGroup } from './bindings/WorkGroup';
export type { WorkGroupState } from './bindings/WorkGroupState';
export type { BoardLane } from './bindings/BoardLane';
export type { BoardLaneRole } from './bindings/BoardLaneRole';
export type { BoardLaneState } from './bindings/BoardLaneState';
export type { LaneSegment } from './bindings/LaneSegment';
export type { BoardEvent } from './bindings/BoardEvent';
export type { BoardEventOrigin } from './bindings/BoardEventOrigin';
export type { DispatchEdge } from './bindings/DispatchEdge';
export type { DispatchKind } from './bindings/DispatchKind';
export type { GroupPattern } from './bindings/GroupPattern';
export type { ConcurrencySeries } from './bindings/ConcurrencySeries';
export type { StepPoint } from './bindings/StepPoint';
export type { ShapeCounts } from './bindings/ShapeCounts';
// 沙箱与 N4（含 #34 bridge_task_discard）
export type { SandboxArtifactReadReq } from './bindings/SandboxArtifactReadReq';
export type { BridgeIsoGcReq } from './bindings/BridgeIsoGcReq';
export type { BridgeIsoGcConfirmation } from './bindings/BridgeIsoGcConfirmation';
export type { BridgeIsoGcReport } from './bindings/BridgeIsoGcReport';
export type { BridgeLegacySyncPauseReq } from './bindings/BridgeLegacySyncPauseReq';
export type { BridgeReviewDecision } from './bindings/BridgeReviewDecision';
export type { BridgeRouteCandidate } from './bindings/BridgeRouteCandidate';
export type { BridgeRoutePreview } from './bindings/BridgeRoutePreview';
export type { BridgeRoutePreviewReq } from './bindings/BridgeRoutePreviewReq';
export type { BridgeTaskDiff } from './bindings/BridgeTaskDiff';
export type { BridgeTaskInspect } from './bindings/BridgeTaskInspect';
export type { BridgeTaskReq } from './bindings/BridgeTaskReq';
export type { BridgeTaskReviewReq } from './bindings/BridgeTaskReviewReq';
export type { BridgeTaskSummary } from './bindings/BridgeTaskSummary';
export type { IsoRefView } from './bindings/IsoRefView';
export type { IsoRefState } from './bindings/IsoRefState';
export type { IsoRefOrigin } from './bindings/IsoRefOrigin';
export type { BridgeDiscardTarget } from './bindings/BridgeDiscardTarget';
export type { BridgeTaskDiscardReq } from './bindings/BridgeTaskDiscardReq';
export type { BridgeTaskDiscardReport } from './bindings/BridgeTaskDiscardReport';
export type { BridgeTaskDiscardSkip } from './bindings/BridgeTaskDiscardSkip';
export type { WriteIsolationMode } from './bindings/WriteIsolationMode';
export type {
  BridgeTaskMergeReq,
  ProjectWorktreeDiscardReq, ProjectWorktreeListReq, ProjectWorktreeView,
  ProjectWriteLockStatus, ProjectWriteLockStatusReq, SandboxMergeReq, SandboxMergeRes,
};
// V1.1 · 策略引擎 / 授权账本 / 声明式 CLI 驱动 / 发送前预检（直接重新导出 bindings）
export type { ConsentScope } from './bindings/ConsentScope';
export type { ConsentRecord } from './bindings/ConsentRecord';
export type { ConsentGetReq } from './bindings/ConsentGetReq';
export type { ConsentGrantReq } from './bindings/ConsentGrantReq';
export type { PolicyPresetId } from './bindings/PolicyPresetId';
export type { PolicyRules } from './bindings/PolicyRules';
export type { PolicyProfile } from './bindings/PolicyProfile';
export type { PolicyUpdateReq } from './bindings/PolicyUpdateReq';
export type { DriverSource } from './bindings/DriverSource';
export type { DriverPromptMode } from './bindings/DriverPromptMode';
export type { DriverProbe } from './bindings/DriverProbe';
export type { DriverPrompt } from './bindings/DriverPrompt';
export type { DriverEffort } from './bindings/DriverEffort';
export type { DriverInvoke } from './bindings/DriverInvoke';
export type { DriverProfile } from './bindings/DriverProfile';
export type { DriverProfiles } from './bindings/DriverProfiles';
export type { DriverCredentials } from './bindings/DriverCredentials';
export type { DriverSpec } from './bindings/DriverSpec';
export type { CustomDriver } from './bindings/CustomDriver';
export type { DriverUpsertReq } from './bindings/DriverUpsertReq';
export type { DriverDeleteReq } from './bindings/DriverDeleteReq';
export type { DriverProbeReq } from './bindings/DriverProbeReq';
export type { DriverProbeResult } from './bindings/DriverProbeResult';
export type { PreflightCheck } from './bindings/PreflightCheck';
export type { PreflightIssue } from './bindings/PreflightIssue';
export type { PreflightTarget } from './bindings/PreflightTarget';
export type { PreflightReport } from './bindings/PreflightReport';
export type { PreflightReq } from './bindings/PreflightReq';
export type { ParserId } from './bindings/ParserId';
// V1.1 · 开放式自定义编排模板（workflow_*；直接重新导出 bindings）
export type { WorkflowTemplateSpec } from './bindings/WorkflowTemplateSpec';
export type { WorkflowNode } from './bindings/WorkflowNode';
export type { WorkflowNodeKind } from './bindings/WorkflowNodeKind';
export type { WriteScope } from './bindings/WriteScope';
export type { NodeBinding } from './bindings/NodeBinding';
export type { WorkflowEdge } from './bindings/WorkflowEdge';
export type { WorkflowEdgeCondition } from './bindings/WorkflowEdgeCondition';
export type { ReviewGateSpec } from './bindings/ReviewGateSpec';
export type { ReviewGateExhaustion } from './bindings/ReviewGateExhaustion';
export type { DispatcherPolicy } from './bindings/DispatcherPolicy';
export type { IsolationDefaults } from './bindings/IsolationDefaults';
export type { WorkflowGetReq, WorkflowSaveReq, WorkflowCloneReq, WorkflowDeleteReq };
// V1.2 · 外部传输插件与中立远端任务命令（plugin_list / remote_*；直接重新导出 bindings）
export type { PluginState } from './bindings/PluginState';
export type { TransportCapabilities } from './bindings/TransportCapabilities';
export type { NodeCapabilities } from './bindings/NodeCapabilities';
export type { RemoteTaskDiscardSkip } from './bindings/RemoteTaskDiscardSkip';
export type { RemoteDiscardTarget } from './bindings/RemoteDiscardTarget';
export type { RemoteIsoGcConfirmation } from './bindings/RemoteIsoGcConfirmation';
export type { RemoteRouteCandidate } from './bindings/RemoteRouteCandidate';
export type { RemoteReviewDecision } from './bindings/RemoteReviewDecision';
export type {
  PluginStatusView, RemoteIsoGcReport, RemoteIsoGcReq, RemoteLegacySyncPauseReq, RemoteRoutePreview,
  RemoteRoutePreviewReq, RemoteTaskCancelReq, RemoteTaskDiff, RemoteTaskDiscardReport, RemoteTaskDiscardReq,
  RemoteTaskInspect, RemoteTaskMergeReq, RemoteTaskReq, RemoteTaskReviewReq, RemoteTaskSummary, RunnerKind,
};
// V1.2 · 跨端算力设备与本机算力共享（device_* / local_share_*；直接重新导出 bindings）
export type { DeviceEndpoint } from './bindings/DeviceEndpoint';
export type { NodeDriverProbeResult } from './bindings/NodeDriverProbeResult';
export type { SshMode } from './bindings/SshMode';
export type {
  DeviceAddSshReq, DevicePairLanReq, DeviceRemoveReq, DeviceView, LocalShareStatus, LocalShareToggleReq,
};
// 精确线上形状（mock 与契约测试使用）
export type {
  BindingSpanView as WireSpanView,
  BindingTurnView as WireTurnView,
  BindingSettings as WireSettings,
  WireSessionDetail,
};

/* ════════════════════════════ 基础枚举 ════════════════════════════ */

/** `app_info.ipcVersion` 必须等于此值，前端启动时校验。 */
export const IPC_VERSION = 1;

export const ROLES = ['controller', 'claude', 'gemini', 'codex'] as const;
export type Role = (typeof ROLES)[number];

/** effort 全集（勘误 E-03：补上 medium）。 */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export type SessionStatus = 'idle' | 'running' | 'waiting_user' | 'done' | 'failed' | 'interrupted';
export type SpanState = 'queued' | 'running' | 'waiting_user' | 'done' | 'failed' | 'interrupted';
// RunnerKind = bindings/RunnerKind.ts（V1.2：稳定的传输 ID 字符串，'local' 或任意外部传输插件 ID）。
export type ThemePreference = 'dark' | 'light' | 'system';
/** 证据等级：live（真实调用成功）/ listed（仅出现在 agy models 列表）/ pending（未证实，不可选）。 */
export type VerifiedLevel = 'live' | 'listed' | 'pending';
export type ProgramKind = 'exe' | 'cmd' | 'bat' | 'other';
export type CliState = 'ready' | 'missing' | 'error' | 'unknown';
export type ProxyEnvState = 'present' | 'missing' | 'n/a';
export type TranscriptStream = 'stdout' | 'stderr' | 'meta';
export type ArtifactKind = 'text' | 'image' | 'binary';
export type ArtifactEncoding = 'utf8' | 'base64';
/** 六类几何事件形状（CP §5.4；approval 由编排器合成）。 */
export type ShapeType = 'file' | 'skill' | 'mcp' | 'tool' | 'approval' | 'subtask';
export type IssueLevel = 'error' | 'warning';

export function isActiveSpanState(state: SpanState): boolean {
  return state === 'queued' || state === 'running' || state === 'waiting_user';
}

/** `bridge_task_cancel` 只允许用于 remoteState 属于此集合的 span（定稿 §6.3 #24）。 */
export const REMOTE_CANCELLABLE_STATES: ReadonlySet<string> = new Set(['unknown', 'created', 'running']);

export const LIMITS = {
  /** 与 sync-console 128k 对齐（V-13）。 */
  maxPromptBytes: 131072,
  historyMaxTurns: 6,
  historyMaxBytes: 24576,
  transcriptPageMax: 2000,
  projectFilesPageMax: 200,
  /** artifact_read 文本预览上限 2 MiB（bindings/ArtifactReadReq.ts：缺省即按此截断；显式 n 取 min(n, 上限)）。 */
  artifactTextPreviewMaxBytes: 2 * 1024 * 1024,
  /** artifact_read 图片预览上限 8 MiB（不超过上限整图 base64 返回；超过则 content = null、truncated = true）。 */
  artifactImagePreviewMaxBytes: 8 * 1024 * 1024,
  /** 远端回复上限（以 P-02 为准）。 */
  remoteReplyMaxChars: 8000,
  /** M2 §0.8：span_tool_events 的 limit ∈ 1..=500（必填）。 */
  spanToolEventsPageMax: 500,
  /** M2 §0.7：board_snapshot 的 limit ∈ 1..=20 组（必填）。 */
  boardSnapshotGroupsMax: 20,
  /** M2 §0.7：orch_decide 的 note ≤ 2000 字符（按 Unicode 码点）。 */
  decisionNoteMaxChars: 2000,
} as const;

/** `project_update.bridgeProjectId` 格式（定稿 §4.4.6）。 */
export const BRIDGE_PROJECT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/* ════════════════════════════ 编排辅助（运行时常量；类型均来自 bindings） ════════════════════════════ */

export const ORCHESTRATION_STATES = [
  'planning',
  'assign_tasks',
  'execution',
  'awaiting_decision',
  'reporting',
  'completed',
  'failed',
  'cancelled',
] as const satisfies readonly OrchestrationState[];

export const ORCHESTRATION_STATES_EXHAUSTIVE: [
  Exclude<OrchestrationState, (typeof ORCHESTRATION_STATES)[number]>,
] extends [never]
  ? true
  : never = true;

/** 编排终态（I-1：终态 ⇔ endedAt 非空）。 */
export const ORCH_TERMINAL_STATES: ReadonlySet<OrchestrationState> = new Set<OrchestrationState>([
  'completed',
  'failed',
  'cancelled',
]);

export function isTerminalOrchestrationState(state: OrchestrationState): boolean {
  return ORCH_TERMINAL_STATES.has(state);
}

/** 看板组是否为编排组（`WorkGroupState` 的 'failed' 两边都有，只能靠 runId 判别）。 */
export function isOrchestrationGroup(group: Pick<WorkGroup, 'runId'>): boolean {
  return group.runId !== null;
}

/** ReviewConfig 默认值（§0.7：全开，r3Limit = 2）；每次返回新对象，调用方可自由修改。 */
export function defaultReviewConfig(): ReviewConfig {
  return { master: true, r1: true, r2: true, r3: true, r3Limit: 2 };
}

/** RouteMode 默认值（Auto 托管）。 */
export const DEFAULT_ROUTE_MODE = 'auto' as const satisfies Settings['routeMode'];

/** RoutePins 默认值（无锁定）；每次返回新对象。 */
export function defaultRoutePins(): RoutePins {
  return {};
}

/**
 * 内置黄金模板的 ID（= src-tauri/src/orchestrator/workflow.rs `BUILTIN_LAYOUT_DESIGN`）。只用于请求与判等，
 * 不得出现在非开发者视图的文案中；界面一律称「官方协作流程」。
 */
export const BUILTIN_WORKFLOW_ID = 'builtin-layout-design';

/* ════════════════════════════ 错误码（44） ════════════════════════════ */

/** 后端 error.rs ErrorCode 的序列化名（= bindings/ErrorCode.ts）。 */
export type ErrorCode = BindingErrorCode;

export const ERROR_CODES = [
  // CP §6.5 · 28 个
  'NOT_IMPLEMENTED',
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'DB_ERROR',
  'CONFIG_NOT_FOUND',
  'CONFIG_INVALID',
  'ROLE_UNKNOWN',
  'ALIAS_NOT_FOUND',
  'ALIAS_DISABLED',
  'ALIAS_NOT_ALLOWED_FOR_ROLE',
  'EFFORT_UNSUPPORTED',
  'MODEL_UNVERIFIED',
  'CROSS_PROVIDER_FORBIDDEN',
  'NODE_UNAVAILABLE',
  'EXECUTABLE_NOT_FOUND',
  'UNSAFE_ARGUMENT',
  'PROMPT_TOO_LARGE',
  'PROCESS_SPAWN_FAILED',
  'PROCESS_TIMEOUT',
  'PROCESS_EXIT_NONZERO',
  'AGY_PROXY_PRECONDITION',
  'RUN_NOT_ACTIVE',
  'CANCELLED_BY_USER',
  'APP_RESTARTED',
  'PROJECT_PATH_INVALID',
  'PROJECT_ALREADY_REGISTERED',
  'PATH_OUTSIDE_PROJECT',
  'FILE_TOO_LARGE',
  // 定稿 §6.6 新增 · 9 个
  'EXECUTABLE_DISABLED',
  'LOCAL_ANTHROPIC_FORBIDDEN',
  'BRIDGE_UNAVAILABLE',
  'BRIDGE_AUTH_FAILED',
  'BRIDGE_PROJECT_UNMAPPED',
  'BRIDGE_CONFIRM_REQUIRED',
  'BRIDGE_RESULT_UNKNOWN',
  'BRIDGE_TASK_FAILED',
  'REMOTE_NODE_OFFLINE',
  // M2 §0.5 新增 · 5 个（38–42）
  'ORCH_INVALID_TRANSITION',
  'DECISION_STALE',
  'PLAN_OUTPUT_INVALID',
  'SANDBOX_VIOLATION',
  'EXECUTION_MODE_FORBIDDEN',
  'INTERRUPT_GUARD_TRIGGERED',
  'PROJECT_WRITE_LOCKED',
  'MERGE_CONFLICT',
] as const satisfies readonly ErrorCode[];

/** 编译期断言：ERROR_CODES 覆盖 bindings 的全部 45 个错误码（缺一个即类型错误）。 */
export const ERROR_CODES_EXHAUSTIVE: [
  Exclude<ErrorCode, (typeof ERROR_CODES)[number]>, typeof ERROR_CODES.length,
] extends [never, 45] ? true : never = true;

/** 后端 `AppError` 的序列化形状（CP §6.4；= bindings/AppErrorPayload.ts）。 */
export type AppErrorPayload = BindingAppErrorPayload;

/* ════════════════════════════ DTO ════════════════════════════ */

/** M2 增量字段在前端镜像中可选；其余字段与类型逐一取自 bindings。 */
type WithOptional<T, K extends keyof T> = Simplify<Omit<T, K> & { [P in K]?: T[P] }>;
type Simplify<T> = { [P in keyof T]: T[P] };

export interface AppInfo {
  version: string;
  ipcVersion: number;
  dataDir: string;
  dbPath: string;
  aliasesPath: string;
  platform: string;
}

/**
 * 设置（bindings/Settings.ts 派生）。M2 增量 review / routeMode / routePins 读取时缺失取默认值
 * （defaultReviewConfig() / DEFAULT_ROUTE_MODE / defaultRoutePins()）。
 */
export type Settings = WithOptional<BindingSettings, 'review' | 'routeMode' | 'routePins' | 'writeIsolation'>;

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  uiCollapsed: boolean;
  sortOrder: number;
  createdAt: number;
  /** sync-console 项目 ID（P-17 自动映射或手动关联）；本机运行不使用。 */
  bridgeProjectId: string | null;
}

/** `project_files` 的条目形状。 */
export interface FileEntry {
  relPath: string;
  name: string;
  kind: 'file' | 'dir';
  bytes: number | null;
  modifiedAt: number | null;
}

/** 游标分页容器。`truncated` = 遍历上限（5 万项）被触发。 */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  truncated: boolean;
}

export interface SessionSummary {
  id: string;
  projectId: string;
  title: string;
  status: SessionStatus;
  updatedAt: number;
  lastReplyPreview: string | null;
  activeSpanCount: number;
  lastErrorCode: string | null;
}

/** 三态「未记录」判定依据：解析器无该能力 → 未记录；有能力 → 显示真实计数（含 0）。 */
export interface ParserCapabilities {
  file: boolean;
  mcp: boolean;
  skill: boolean;
  usage: boolean;
  duration: boolean;
}

/**
 * span 视图（bindings/SpanView.ts 派生：M1 26 个字段 + M2 的 dispatchedAt / usage / step）。
 * M2 增量缺失（M1 夹具）时一律按 null 处理：读取请用 src/state/chat.ts 的 spanUsage / spanDispatchedAt / spanStep。
 */
export type SpanView = WithOptional<BindingSpanView, 'dispatchedAt' | 'usage' | 'step'>;

/**
 * 轮次视图（bindings/TurnView.ts 派生）。replySpanId / orchestration 缺失按 null 处理（§0.8 第 5 条：
 * 回复只由 `span.id === replySpanId`，或非编排 turn 的根 span 终态决定）。
 */
export type TurnView = WithOptional<
  Omit<BindingTurnView, 'spans'> & { spans: SpanView[] },
  'replySpanId' | 'orchestration'
>;

export interface SessionDetail {
  session: SessionSummary;
  turns: TurnView[];
}

export interface TranscriptLine {
  seq: number;
  stream: TranscriptStream;
  text: string;
  lossy: boolean;
  receivedAt: number;
}

export interface ArtifactContent {
  projectId: string;
  relPath: string;
  bytes: number;
  /** 永远是后端流式计算的全文件哈希，与是否截断无关（verified 语义）。 */
  sha256: string;
  mime: string;
  kind: ArtifactKind;
  encoding: ArtifactEncoding | null;
  content: string | null;
  truncated: boolean;
  utf8Lossy: boolean;
}

/* ── 别名快照 ── */

export interface AliasIssue {
  /** 校验规则编号，如 'V-19'。 */
  rule: string;
  level: IssueLevel;
  /** JSON 路径，如 'roles.claude.nodes'。 */
  path: string;
  message: string;
}

export interface AliasEffortView {
  effort: Effort;
  cliModel: string | null;
  verified: VerifiedLevel;
  verifiedAt: string | null;
  /** 证据路径，如 'local'、'mac-bridge@mac-1'。 */
  verifiedVia: string | null;
}

export interface AliasView {
  id: string;
  display: string;
  provider: string;
  executable: string;
  enabled: boolean;
  cliModel: string | null;
  efforts: AliasEffortView[];
  notes: string | null;
}

export interface RoleDefault {
  alias: string;
  effort: Effort;
  node: string;
}

export interface RoleView {
  id: Role;
  display: string;
  providers: string[];
  aliases: string[];
  efforts: Effort[];
  nodes: string[];
  default: RoleDefault;
  /** V-08：默认 node 被禁用时为 false（方案 Y 下 claude 角色显示「M3 启用」）。 */
  available: boolean;
  unavailableReason: string | null;
}

export interface ExecutableView extends Pick<import('./bindings/ExecutableView').ExecutableView, 'profiles'> {
  id: string;
  display: string;
  enabled: boolean;
  localEnabled: boolean;
  /** 例如 'U-01'。 */
  localDisabledReason: string | null;
  bridgeAgent: string | null;
  supportsProviders: string[];
}

export interface NodeConfigView {
  id: string;
  display: string;
  runner: RunnerKind;
  enabled: boolean;
  providers: string[];
  agents: string[];
  bridgeNode: string | null;
}

export interface RunnerView {
  id: RunnerKind;
  display: string;
  enabled: boolean;
}

export interface AliasPolicies {
  /** U-01 总开关，默认 false。 */
  allowLocalAnthropic: boolean;
  envStripPatterns: string[];
  envStripNames: string[];
}

export interface AliasSnapshot extends Pick<import('./bindings/AliasSnapshot').AliasSnapshot, 'bridgeFallbackAuto'> {
  schemaVersion: string;
  revision: string;
  sourcePath: string;
  sourceSha256: string;
  loadedAt: number;
  /** 最近一次加载 / 重载的校验问题（error 时保留上一版快照）。 */
  issues: AliasIssue[];
  policies: AliasPolicies;
  limits: {
    maxPromptBytes: number;
    defaultTimeoutSec: number;
    historyMaxTurns: number;
    historyMaxBytes: number;
  };
  roles: RoleView[];
  aliases: AliasView[];
  executables: ExecutableView[];
  runners: RunnerView[];
  nodes: NodeConfigView[];
}

export interface CommandPreview {
  program: string;
  resolvedPath: string | null;
  /** 运行期占位符显示为 `<promptFile>`、`<bridgeProject>`。 */
  args: string[];
  promptDelivery: string;
  envRemoved: string[];
  envSetKeys: string[];
  warnings: string[];
}

export interface CliStatus {
  executable: string;
  display: string;
  resolvedPath: string | null;
  programKind: ProgramKind | null;
  version: string | null;
  state: CliState;
  proxyEnv: ProxyEnvState;
  apiKeyEnvMasked: string[];
  runningSpans: number;
  lastProbeAt: number | null;
  detail: string | null;
  /** 定稿 §6.5 新增：本机是否允许拉起该 CLI。 */
  localEnabled: boolean;
  /** 定稿 §6.5 新增：例如 'U-01'。 */
  disabledReason: string | null;
}

/** `cli_probe` 单项结果形状。 */
export interface CliProbeResult {
  executable: string;
  ok: boolean;
  live: boolean;
  version: string | null;
  resolvedPath: string | null;
  programKind: ProgramKind | null;
  errorCode: string | null;
  detail: string | null;
  durationMs: number | null;
  probedAt: number;
}

export interface NodeStatus extends Pick<import('./bindings/NodeStatus').NodeStatus, 'maxConcurrent'> {
  id: string;
  display: string;
  runner: RunnerKind;
  enabled: boolean;
  /** null 表示未探测，前端显示「未记录」。 */
  online: boolean | null;
  agents: string[];
  providers: string[];
  runningSpans: number;
  lastProbeAt: number | null;
  detail: string | null;
}

/** 归一化 Agent 事件（CP §5.4 + 定稿 §6.1 的 RemoteTask），以 `kind` 作为判别字段。 */
export type { AgentEventDto } from './bindings/AgentEventDto';

/* ════════════════════════════ 命令请求 / 响应 ════════════════════════════ */

export interface AppMarkReadyReq {
  firstPaintMs: number;
}

/** 设置补丁（= bindings/SettingsUpdateReq.ts；全部字段可选，含 M2 的 review / routeMode / routePins）。 */
export type SettingsUpdateReq = BindingSettingsUpdateReq;

export interface ProjectRegisterReq {
  path: string;
  name?: string;
}

export interface ProjectUpdateReq {
  id: string;
  name?: string;
  uiCollapsed?: boolean;
  sortOrder?: number;
  /** 定稿 §6.3 #7 新增；null 表示清除关联。格式见 BRIDGE_PROJECT_ID_RE。 */
  bridgeProjectId?: string | null;
}

export interface ProjectUnregisterReq {
  id: string;
}

export interface ProjectFilesReq {
  projectId: string;
  query?: string;
  cursor?: string;
  /** 必填（与 src/ipc/bindings/ProjectFilesReq.ts 对齐，G0 R3）；取值 1..=LIMITS.projectFilesPageMax（200）。 */
  limit: number;
}

export interface SessionListReq {
  projectId?: string;
  includeArchived?: boolean;
}

export interface SessionCreateReq {
  projectId: string;
  title?: string;
}

export interface SessionUpdateReq {
  id: string;
  title?: string;
  archived?: boolean;
}

export interface SessionDetailReq {
  sessionId: string;
}

export interface RunTarget {
  role: Role;
  alias?: string;
  effort?: Effort;
  /** Claude 只允许选择远端 Mac 节点（U-01）。 */
  node?: string;
}

export interface RunStartReq {
  sessionId: string;
  prompt: string;
  refs: string[];
  target: RunTarget;
}

export interface RunStartRes {
  turnId: string;
  spanId: string;
}

export interface RunCancelReq {
  spanId: string;
  reason?: string;
}

export interface TranscriptPageReq {
  spanId: string;
  afterSeq?: number;
  /** 必填（与 src/ipc/bindings/TranscriptPageReq.ts 对齐，G0 R3）；取值 1..=LIMITS.transcriptPageMax（2000）。 */
  limit: number;
}

export interface TranscriptPageRes {
  lines: TranscriptLine[];
  lastSeq: number;
  eof: boolean;
}

export interface ArtifactReadReq {
  projectId: string;
  relPath: string;
  /**
   * 与 bindings/ArtifactReadReq.ts 对齐（G0 R3）：省略时文本按 2 MiB 截断、图片 ≤ 8 MiB 整图 base64 返回；
   * 显式 n 时按文件类别取 min(n, 上限)，见 LIMITS.artifact*PreviewMaxBytes；n = 0 → INVALID_ARGUMENT。
   * 超出上限的图片返回 content = null、truncated = true。sha256 永远是全文件哈希。
   */
  maxPreviewBytes?: number;
}

export interface AliasesPreviewReq {
  role: Role;
  alias?: string;
  effort?: Effort;
  node?: string;
}

export interface CliProbeReq {
  live: boolean;
  /** 可以包含 'mac-bridge'；被动探针永不包含本机禁用的 CLI（U-01）。 */
  executables?: string[];
}

export interface BridgeTaskCancelReq {
  spanId: string;
}

/* ════════════════════════════ Commands（47） ════════════════════════════ */

export type { AuditLogQueryReq, AuditLogQueryRes, OrchExportReq, OrchExportRes, OrchInterruptReq };
export type { AuditLogView } from './bindings/AuditLogView';
export type { InterruptScope } from './bindings/InterruptScope';

/**
 * 中立远端任务命令（`remote_*`）的请求：Rust 签名为 `(transport_id: String, req: T)`，client.ts 把该对象原样作为
 * Tauri invoke 参数（`{ transportId, req }`）；其余带参命令仍包装为 `{ req }`。
 */
export interface RemoteReq<T> {
  transportId: string;
  req: T;
}

/** `req: void` 表示无参数命令（调用时不传 `{ req }`）。顺序 = src-tauri/src/lib.rs `generate_handler!`。 */
export interface CommandMap {
  // 1–24 · M1
  app_info: { req: void; res: AppInfo };
  app_mark_ready: { req: AppMarkReadyReq; res: void };
  settings_get: { req: void; res: Settings };
  settings_update: { req: SettingsUpdateReq; res: Settings };
  project_list: { req: void; res: Project[] };
  project_register: { req: ProjectRegisterReq; res: Project };
  project_update: { req: ProjectUpdateReq; res: Project };
  project_unregister: { req: ProjectUnregisterReq; res: void };
  project_files: { req: ProjectFilesReq; res: Page<FileEntry> };
  session_list: { req: SessionListReq; res: SessionSummary[] };
  session_create: { req: SessionCreateReq; res: SessionSummary };
  session_update: { req: SessionUpdateReq; res: SessionSummary };
  session_detail: { req: SessionDetailReq; res: SessionDetail };
  run_start: { req: RunStartReq; res: RunStartRes };
  run_cancel: { req: RunCancelReq; res: void };
  transcript_page: { req: TranscriptPageReq; res: TranscriptPageRes };
  artifact_read: { req: ArtifactReadReq; res: ArtifactContent };
  aliases_snapshot: { req: void; res: AliasSnapshot };
  aliases_reload: { req: void; res: AliasSnapshot };
  aliases_preview: { req: AliasesPreviewReq; res: CommandPreview };
  cli_status: { req: void; res: CliStatus[] };
  cli_probe: { req: CliProbeReq; res: CliProbeResult[] };
  // V1.1 · 策略 / 授权 / 自定义 CLI / 发送前预检（lib.rs 中紧随 cli_probe 注册）
  consent_get: { req: ConsentGetReq; res: ConsentRecord | null };
  consent_grant: { req: ConsentGrantReq; res: ConsentRecord };
  policy_get: { req: void; res: PolicyProfile };
  policy_update: { req: PolicyUpdateReq; res: PolicyProfile };
  driver_list: { req: void; res: CustomDriver[] };
  driver_upsert: { req: DriverUpsertReq; res: CustomDriver };
  driver_delete: { req: DriverDeleteReq; res: void };
  driver_probe: { req: DriverProbeReq; res: DriverProbeResult };
  preflight_check: { req: PreflightReq; res: PreflightReport };
  // V1.1 · 开放式自定义编排模板（lib.rs 中紧随 preflight_check 注册）
  workflow_list: { req: void; res: WorkflowTemplateSpec[] };
  workflow_get: { req: WorkflowGetReq; res: WorkflowTemplateSpec };
  workflow_save: { req: WorkflowSaveReq; res: WorkflowTemplateSpec };
  workflow_clone: { req: WorkflowCloneReq; res: WorkflowTemplateSpec };
  workflow_delete: { req: WorkflowDeleteReq; res: void };
  // V1.2 · 外部传输插件状态 + 9 个中立远端任务命令（Rust 形参为 `(transport_id, req)`，见 RemoteReq）
  plugin_list: { req: void; res: PluginStatusView[] };
  remote_task_inspect: { req: RemoteReq<RemoteTaskReq>; res: RemoteTaskInspect };
  remote_task_diff: { req: RemoteReq<RemoteTaskReq>; res: RemoteTaskDiff };
  remote_task_review: { req: RemoteReq<RemoteTaskReviewReq>; res: RemoteTaskSummary };
  remote_task_merge: { req: RemoteReq<RemoteTaskMergeReq>; res: RemoteTaskSummary };
  remote_task_discard: { req: RemoteReq<RemoteTaskDiscardReq>; res: RemoteTaskDiscardReport };
  remote_task_cancel: { req: RemoteReq<RemoteTaskCancelReq>; res: void };
  remote_route_preview: { req: RemoteReq<RemoteRoutePreviewReq>; res: RemoteRoutePreview };
  remote_legacy_sync_pause: { req: RemoteReq<RemoteLegacySyncPauseReq>; res: void };
  remote_iso_gc: { req: RemoteReq<RemoteIsoGcReq>; res: RemoteIsoGcReport };
  // V1.2 · 跨端算力设备 + 本机算力共享（lib.rs 中紧随 remote_iso_gc；均为标准 { req } / 无参形式）
  device_list: { req: void; res: DeviceView[] };
  device_add_ssh: { req: DeviceAddSshReq; res: DeviceView };
  device_pair_lan: { req: DevicePairLanReq; res: DeviceView };
  device_remove: { req: DeviceRemoveReq; res: void };
  local_share_status: { req: void; res: LocalShareStatus };
  local_share_toggle: { req: LocalShareToggleReq; res: LocalShareStatus };
  node_status: { req: void; res: NodeStatus[] };
  bridge_task_cancel: { req: BridgeTaskCancelReq; res: void };
  // 25–34 · M2（G0-M2）
  orch_triage_preview: { req: OrchTriagePreviewReq; res: TriagePreview };
  orch_start: { req: OrchStartReq; res: OrchStartRes };
  orch_get: { req: OrchGetReq; res: OrchestrationRunView };
  orch_decide: { req: OrchDecideReq; res: OrchestrationRunView };
  orch_cancel: { req: OrchCancelReq; res: void };
  span_tool_events: { req: SpanToolEventsReq; res: Page<SpanToolEvent> };
  board_snapshot: { req: BoardSnapshotReq; res: WorkBoardSnapshot };
  sandbox_artifact_read: { req: SandboxArtifactReadReq; res: ArtifactContent };
  bridge_iso_gc: { req: BridgeIsoGcReq; res: BridgeIsoGcReport };
  bridge_task_discard: { req: BridgeTaskDiscardReq; res: BridgeTaskDiscardReport };
  // 35–39 · M3
  bridge_task_inspect: { req: BridgeTaskReq; res: BridgeTaskInspect };
  bridge_task_diff: { req: BridgeTaskReq; res: BridgeTaskDiff };
  bridge_route_preview: { req: BridgeRoutePreviewReq; res: BridgeRoutePreview };
  bridge_task_review: { req: BridgeTaskReviewReq; res: BridgeTaskSummary };
  bridge_legacy_sync_pause: { req: BridgeLegacySyncPauseReq; res: void };
  // 40–47 · M4
  orch_interrupt: { req: OrchInterruptReq; res: void };
  audit_logs_query: { req: AuditLogQueryReq; res: AuditLogQueryRes };
  orch_export_bundle: { req: OrchExportReq; res: OrchExportRes };
  project_write_lock_status: { req: ProjectWriteLockStatusReq; res: ProjectWriteLockStatus };
  project_worktree_list: { req: ProjectWorktreeListReq; res: ProjectWorktreeView[] };
  project_worktree_discard: { req: ProjectWorktreeDiscardReq; res: void };
  sandbox_merge_outputs: { req: SandboxMergeReq; res: SandboxMergeRes };
  bridge_task_merge: { req: BridgeTaskMergeReq; res: BridgeTaskSummary };
}

export type CommandName = keyof CommandMap;
export type CommandReq<C extends CommandName> = CommandMap[C]['req'];
export type CommandRes<C extends CommandName> = CommandMap[C]['res'];
export type WireCommandMap = Omit<CommandMap, 'settings_get' | 'settings_update' | 'session_detail'> & {
  settings_get: { req: void; res: BindingSettings };
  settings_update: { req: SettingsUpdateReq; res: BindingSettings };
  session_detail: { req: SessionDetailReq; res: WireSessionDetail };
};
export type WireCommandRes<C extends CommandName> = WireCommandMap[C]['res'];

export const COMMANDS = [
  'app_info',
  'app_mark_ready',
  'settings_get',
  'settings_update',
  'project_list',
  'project_register',
  'project_update',
  'project_unregister',
  'project_files',
  'session_list',
  'session_create',
  'session_update',
  'session_detail',
  'run_start',
  'run_cancel',
  'transcript_page',
  'artifact_read',
  'aliases_snapshot',
  'aliases_reload',
  'aliases_preview',
  'cli_status',
  'cli_probe',
  'consent_get',
  'consent_grant',
  'policy_get',
  'policy_update',
  'driver_list',
  'driver_upsert',
  'driver_delete',
  'driver_probe',
  'preflight_check',
  'workflow_list',
  'workflow_get',
  'workflow_save',
  'workflow_clone',
  'workflow_delete',
  'plugin_list',
  'remote_task_inspect',
  'remote_task_diff',
  'remote_task_review',
  'remote_task_merge',
  'remote_task_discard',
  'remote_task_cancel',
  'remote_route_preview',
  'remote_legacy_sync_pause',
  'remote_iso_gc',
  'device_list',
  'device_add_ssh',
  'device_pair_lan',
  'device_remove',
  'local_share_status',
  'local_share_toggle',
  'node_status',
  'bridge_task_cancel',
  'orch_triage_preview',
  'orch_start',
  'orch_get',
  'orch_decide',
  'orch_cancel',
  'span_tool_events',
  'board_snapshot',
  'sandbox_artifact_read',
  'bridge_iso_gc',
  'bridge_task_discard',
  'bridge_task_inspect',
  'bridge_task_diff',
  'bridge_route_preview',
  'bridge_task_review',
  'bridge_legacy_sync_pause',
  'orch_interrupt',
  'audit_logs_query',
  'orch_export_bundle',
  'project_write_lock_status',
  'project_worktree_list',
  'project_worktree_discard',
  'sandbox_merge_outputs',
  'bridge_task_merge',
] as const satisfies readonly CommandName[];

/** 编译期断言：COMMANDS 覆盖 CommandMap 的全部键（缺一个即类型错误）。 */
export const COMMANDS_EXHAUSTIVE: [
  Exclude<CommandName, (typeof COMMANDS)[number]>, typeof COMMANDS.length,
] extends [never, 77] ? true : never = true;

/** V1.2 跨端算力设备与本机算力共享的 6 个命令（lib.rs 中紧随 remote_iso_gc、位于 node_status 之前）。 */
export const DEVICE_COMMANDS = [
  'device_list',
  'device_add_ssh',
  'device_pair_lan',
  'device_remove',
  'local_share_status',
  'local_share_toggle',
] as const satisfies readonly CommandName[];

/** V1.2 新增的 10 个命令：plugin_list + 9 个中立 remote_*（lib.rs 中紧随 workflow_delete、位于 node_status 之前）。 */
export const REMOTE_PLUGIN_COMMANDS = [
  'plugin_list',
  'remote_task_inspect',
  'remote_task_diff',
  'remote_task_review',
  'remote_task_merge',
  'remote_task_discard',
  'remote_task_cancel',
  'remote_route_preview',
  'remote_legacy_sync_pause',
  'remote_iso_gc',
] as const satisfies readonly CommandName[];

/** RouteEntryView.runner（bindings 中仍为字面量联合）必须能作为 RunnerKind（传输 ID 字符串）使用。 */
export const ROUTE_RUNNER_IS_TRANSPORT_ID: [BindingRouteEntryView['runner']] extends [RunnerKind] ? true : never = true;

/** V1.1 新增的 5 个编排模板命令（lib.rs 中紧随 preflight_check）。 */
export const WORKFLOW_COMMANDS = [
  'workflow_list',
  'workflow_get',
  'workflow_save',
  'workflow_clone',
  'workflow_delete',
] as const satisfies readonly CommandName[];

/** V1.1 新增的 9 个策略 / 授权 / 自定义 CLI / 预检命令（lib.rs 中紧随 cli_probe）。 */
export const POLICY_CLI_COMMANDS = [
  'consent_get',
  'consent_grant',
  'policy_get',
  'policy_update',
  'driver_list',
  'driver_upsert',
  'driver_delete',
  'driver_probe',
  'preflight_check',
] as const satisfies readonly CommandName[];

/** M2 新增的 10 个命令。 */
export const M2_COMMANDS = [
  'orch_triage_preview',
  'orch_start',
  'orch_get',
  'orch_decide',
  'orch_cancel',
  'span_tool_events',
  'board_snapshot',
  'sandbox_artifact_read',
  'bridge_iso_gc',
  'bridge_task_discard',
] as const satisfies readonly CommandName[];

/* ════════════════════════════ Events（9） ════════════════════════════ */

export interface AgentEventPayload {
  spanId: string;
  sourceSeq: number;
  event: AgentEventDto;
}

export interface TranscriptTickPayload {
  spanId: string;
  lastSeq: number;
  lines: number;
}

export interface AliasesReloadedPayload {
  ok: boolean;
  revision: string;
  issues: AliasIssue[];
}

/** 事件名 → 负载（顺序 = src-tauri/src/ipc/events.rs 常量声明顺序）。 */
export interface EventPayloadMap {
  'run:span': SpanView;
  'run:agent-event': AgentEventPayload;
  'run:transcript-tick': TranscriptTickPayload;
  'session:changed': SessionSummary;
  'aliases:reloaded': AliasesReloadedPayload;
  'cli:status': CliStatus[];
  'app:error': AppErrorPayload;
  /** 定稿 §6.4 新增：探活完成或节点状态变化时触发。 */
  'node:status': NodeStatus[];
  /** M2 §0.5 #9：run 每次落库转移后推送；rev 单调递增，前端丢弃旧版本。 */
  'orch:run': OrchestrationRunView;
}

export type EventName = keyof EventPayloadMap;

export const EVENTS = [
  'run:span',
  'run:agent-event',
  'run:transcript-tick',
  'session:changed',
  'aliases:reloaded',
  'cli:status',
  'app:error',
  'node:status',
  'orch:run',
] as const satisfies readonly EventName[];

export const EVENTS_EXHAUSTIVE: [
  Exclude<EventName, (typeof EVENTS)[number]>, typeof EVENTS.length,
] extends [never, 9] ? true : never = true;

/** 事件信封 `{ v: 1, ts, data }`（= bindings/EventEnvelope.ts）。 */
export type EventEnvelope<T> = BindingEventEnvelope<T>;
export type WireEventPayloadMap = Omit<EventPayloadMap, 'run:span'> & { 'run:span': BindingSpanView };

/* ════════════════════════════ bindings 镜像编译期断言 ════════════════════════════ */

type KeysEqual<A, B> = [Exclude<keyof A, keyof B>] extends [never]
  ? [Exclude<keyof B, keyof A>] extends [never]
    ? true
    : false
  : false;
type Assignable<From, To> = [From] extends [To] ? true : false;

/**
 * 任一项为 false 时该字段类型收窄为 never，赋值 true 即编译失败：
 *   - 派生镜像（SpanView / TurnView / Settings）与 bindings 的键集合完全相同；
 *   - bindings → 镜像可赋值（真实后端负载可直接消费）；Required<镜像> → bindings 可赋值（字段类型逐一一致）；
 *   - M1 手写的分页 / 产物 / 会话摘要与 bindings 双向可赋值；ErrorCode 列表与 bindings 双向一致。
 */
export const BINDINGS_MIRROR_CHECK: {
  spanView: KeysEqual<SpanView, BindingSpanView> &
    Assignable<BindingSpanView, SpanView> &
    Assignable<Required<SpanView>, BindingSpanView>;
  turnView: KeysEqual<TurnView, BindingTurnView> &
    Assignable<BindingTurnView, TurnView> &
    Assignable<Omit<Required<TurnView>, 'spans'> & { spans: BindingSpanView[] }, BindingTurnView>;
  settings: KeysEqual<Settings, BindingSettings> &
    Assignable<BindingSettings, Settings> &
    Assignable<Required<Settings>, BindingSettings>;
  settingsUpdate: KeysEqual<SettingsUpdateReq, Settings>;
  sessionDetail: Assignable<WireSessionDetail, SessionDetail>;
  sessionSummary: Assignable<WireSessionSummary, SessionSummary> & Assignable<SessionSummary, WireSessionSummary>;
  page: Assignable<WirePage<string>, Page<string>> & Assignable<Page<string>, WirePage<string>>;
  artifactContent: Assignable<WireArtifactContent, ArtifactContent> &
    Assignable<ArtifactContent, WireArtifactContent>;
  errorCode: Assignable<ErrorCode, (typeof ERROR_CODES)[number]> &
    Assignable<(typeof ERROR_CODES)[number], ErrorCode>;
} = {
  spanView: true,
  turnView: true,
  settings: true,
  settingsUpdate: true,
  sessionDetail: true,
  sessionSummary: true,
  page: true,
  artifactContent: true,
  errorCode: true,
};

/* ════════════════════════════ 前端内部（非后端契约） ════════════════════════════ */

export type Unlisten = () => void;

/** 开发态 mock 舞台（`?stage=`）。生产构建中不存在 mock，此类型只用于开发提示。 */
export type MockStage =
  // M1
  | 'chat'
  | 'empty'
  | 'running'
  | 'failed'
  | 'board'
  | 'canvas'
  | 'remote-running'
  | 'remote-unknown'
  | 'u01-locked'
  | 'm4-guard'
  // V1.1：全新数据库首次启动（尚未授权扫描 → 自动弹出初始化向导；策略预设为 standard）
  | 'onboarding'
  // V1.2：未安装任何外部远端插件（plugin_list 全部 not-installed），校验无插件优雅降级
  | 'no-plugins'
  // M2 §3.8（11 个）
  | 'orch-planning'
  | 'orch-d4-off'
  | 'orch-r2-returned'
  | 'orch-r3-fuse'
  | 'orch-done'
  | 'board-timeline'
  | 'board-table'
  | 'board-only-wait'
  | 'canvas-live'
  | 'canvas-gates-off'
  | 'empty-illustrations';

export type UiView = 'chat' | 'board' | 'canvas';
export type DrawerHint = 'closed' | 'artifact' | 'files' | 'audit';
export type BoardViewMode = 'timeline' | 'table';

export const M2_STAGE_VIEWS = {
  'orch-planning': 'chat',
  'orch-d4-off': 'chat',
  'orch-r2-returned': 'chat',
  'orch-r3-fuse': 'chat',
  'orch-done': 'chat',
  'board-timeline': 'board',
  'board-table': 'board',
  'board-only-wait': 'board',
  'canvas-live': 'canvas',
  'canvas-gates-off': 'canvas',
  'empty-illustrations': 'chat',
} as const satisfies Partial<Record<MockStage, UiView>>;

/** mock 模式下由 URL 参数 `?theme=&stage=&sidebar=&drawer=` 固定的界面状态（截图用）；真实 IPC 下为 null。 */
export interface DevUiHints {
  theme: ThemePreference;
  stage: MockStage;
  view: UiView;
  sidebarCollapsed: boolean;
  drawer: DrawerHint;
  openModal: 'nodes' | null;
  activeSessionId: string | null;
  summary: string;
  /** URL 参数中无法识别的取值（已回落到默认值）。 */
  warnings: string[];
}

/** client.ts 与 mock 共同实现的后端适配接口。 */
export interface IpcBackend {
  readonly kind: 'tauri' | 'mock';
  readonly devHints: DevUiHints | null;
  invoke<C extends CommandName>(cmd: C, req: CommandReq<C>): Promise<WireCommandRes<C>>;
  /** handler 收到的是未解包的原始负载（信封），由 events.ts 统一解包与校验版本。 */
  listen(event: EventName, handler: (raw: unknown) => void): Promise<Unlisten>;
}
