/**
 * Arrangement Studio · IPC 契约前端镜像（M1–M4）
 *
 * 规模：**123 Native Commands / 10 Events / 69 ErrorCode**（BE-N2 / BE-N5 新增 slot_seats_get / slot_seats_set /
 * seat_network_get / seat_network_set；M1-B10 新增 exe_caps_list / exe_caps_probe，M1-B11 新增
 * 7 个 Harness 只读 / 覆写命令；workflow_* 返回带 smdp 的模板文档。V1.1 新增 9 个策略 / 授权 / 自定义 CLI / 预检命令与
 * 5 个 workflow_* 编排模板命令；orch_start 新增可选 workflowId；V1.2 新增 plugin_list 与 8 个中立 remote_*
 * 命令，旧的远端迁移命令已全部退役；V1.2 再新增 4 个 device_* 与 2 个 local_share_* 命令；M0-B07 新增 2 个只读审批审计命令；
 * M1-B06 / M1-B05：远端任务命令统一为 remote_job_*，错误码统一为 REMOTE_* 并新增 7 个验证 / 收割 / 供给 / 能力错误码，
 * 新增 2 个遗留隔离引用两步清理命令 legacy_refs_preview / legacy_refs_cleanup）。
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
import type { ApprovalAuditListReq } from './bindings/ApprovalAuditListReq';
import type { ApprovalAuditRecord } from './bindings/ApprovalAuditRecord';
import type { AuditChainReport } from './bindings/AuditChainReport';
import type { AuditLogQueryRes } from './bindings/AuditLogQueryRes';
import type { BoardSnapshotReq } from './bindings/BoardSnapshotReq';
import type { CompanionDeviceUpdateReq } from './bindings/CompanionDeviceUpdateReq';
import type { CompanionGatewaySetReq } from './bindings/CompanionGatewaySetReq';
import type { CompanionPairBeginRes } from './bindings/CompanionPairBeginRes';
import type { CompanionPairConfirmReq } from './bindings/CompanionPairConfirmReq';
import type { CompanionRevokeReq } from './bindings/CompanionRevokeReq';
import type { CompanionSessionInfo } from './bindings/CompanionSessionInfo';
import type { CompanionSettingsSetReq } from './bindings/CompanionSettingsSetReq';
import type { CompanionStatus } from './bindings/CompanionStatus';
import type { ErrorCode as BindingErrorCode } from './bindings/ErrorCode';
import type { EventEnvelope as BindingEventEnvelope } from './bindings/EventEnvelope';
import type { InboxListReq } from './bindings/InboxListReq';
import type { InboxListResult } from './bindings/InboxListResult';
import type { MergeRollbackReq } from './bindings/MergeRollbackReq';
import type { MergeQueueGetReq } from './bindings/MergeQueueGetReq';
import type { RaceStartReq } from './bindings/RaceStartReq';
import type { RaceScheduleListReq } from './bindings/RaceScheduleListReq';
import type { RaceScheduleUpsertReq } from './bindings/RaceScheduleUpsertReq';
import type { RaceScheduleConsentReq } from './bindings/RaceScheduleConsentReq';
import type { RaceScheduleSetStateReq } from './bindings/RaceScheduleSetStateReq';
import type { RaceScheduleFiresReq } from './bindings/RaceScheduleFiresReq';
import type { RaceScheduleView } from './bindings/RaceScheduleView';
import type { RaceScheduleFiresRes } from './bindings/RaceScheduleFiresRes';
import type { RaceStarted } from './bindings/RaceStarted';
import type { RaceReportGetReq } from './bindings/RaceReportGetReq';
import type { RaceReportGetResult } from './bindings/RaceReportGetResult';
import type { RaceWeeklyGetReq } from './bindings/RaceWeeklyGetReq';
import type { RaceWeeklyDto } from './bindings/RaceWeeklyDto';
import type { MemoryCandidatesListReq } from './bindings/MemoryCandidatesListReq';
import type { MemoryCandidatesPage } from './bindings/MemoryCandidatesPage';
import type { MemoryCandidateResolveReq } from './bindings/MemoryCandidateResolveReq';
import type { MemoryResolveReceipt } from './bindings/MemoryResolveReceipt';
import type { MemoryItemReq } from './bindings/MemoryItemReq';
import type { MemoryItemView } from './bindings/MemoryItemView';
import type { MemoryItemsListReq } from './bindings/MemoryItemsListReq';
import type { MemoryItemsPage } from './bindings/MemoryItemsPage';
import type { MemoryRetireReceipt } from './bindings/MemoryRetireReceipt';
import type { MemoryRetireSuggestionsReq } from './bindings/MemoryRetireSuggestionsReq';
import type { AstGrepProbeView } from './bindings/AstGrepProbeView';
import type { RoutingSuggestionAcceptReq } from './bindings/RoutingSuggestionAcceptReq';
import type { RoutingSuggestionAccepted } from './bindings/RoutingSuggestionAccepted';
import type { MergeQueueApplyReq } from './bindings/MergeQueueApplyReq';
import type { MergeQueueView } from './bindings/MergeQueueView';
import type { MergeBatchReceipt } from './bindings/MergeBatchReceipt';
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
import type { OrchWaitAndResumeReq } from './bindings/OrchWaitAndResumeReq';
import type { EvalMetrics } from './bindings/EvalMetrics';
import type { EvalReportReadReq } from './bindings/EvalReportReadReq';
import type { EvalReportView } from './bindings/EvalReportView';
import type { RunEventsPageReq } from './bindings/RunEventsPageReq';
import type { RunEventsPageRes } from './bindings/RunEventsPageRes';
export type { RunEventView } from './bindings/RunEventView';
export type { EvalMetrics, EvalReportReadReq, EvalReportView };
export type { OrchWaitAndResumeReq, RunEventsPageReq, RunEventsPageRes };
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
import type { SandboxMergePreviewReq } from './bindings/SandboxMergePreviewReq';
import type { SandboxMergePreviewRes } from './bindings/SandboxMergePreviewRes';
import type { SandboxMergeRecoverReq } from './bindings/SandboxMergeRecoverReq';
import type { SandboxMergeRes } from './bindings/SandboxMergeRes';
import type { SessionDetail as WireSessionDetail } from './bindings/SessionDetail';
import type { SessionSummary as WireSessionSummary } from './bindings/SessionSummary';
import type { Settings as BindingSettings } from './bindings/Settings';
import type { SettingsUpdateReq as BindingSettingsUpdateReq } from './bindings/SettingsUpdateReq';
import type { FeatureSettings } from './bindings/FeatureSettings';
import type { EvidenceReportGetRes } from './bindings/EvidenceReportGetRes';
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
import type { PluginStatusView } from './bindings/PluginStatusView';
import type { RemoteIsoGcReport } from './bindings/RemoteIsoGcReport';
import type { RemoteIsoGcReq } from './bindings/RemoteIsoGcReq';
import type { RemoteRoutePreview } from './bindings/RemoteRoutePreview';
import type { RemoteRoutePreviewReq } from './bindings/RemoteRoutePreviewReq';
import type { RemoteJobCancelReq } from './bindings/RemoteJobCancelReq';
import type { RemoteJobDiff } from './bindings/RemoteJobDiff';
import type { RemoteJobDiscardReport } from './bindings/RemoteJobDiscardReport';
import type { RemoteJobDiscardReq } from './bindings/RemoteJobDiscardReq';
import type { RemoteJobInspect } from './bindings/RemoteJobInspect';
import type { RemoteJobMergeReq } from './bindings/RemoteJobMergeReq';
import type { RemoteJobReq } from './bindings/RemoteJobReq';
import type { RemoteJobReviewReq } from './bindings/RemoteJobReviewReq';
import type { RemoteJobSummary } from './bindings/RemoteJobSummary';
import type { RouteEntryView as BindingRouteEntryView } from './bindings/RouteEntryView';
import type { RunnerKind } from './bindings/RunnerKind';
import type { DeviceAddSshReq } from './bindings/DeviceAddSshReq';
import type { DevicePairLanReq } from './bindings/DevicePairLanReq';
import type { DeviceRemoveReq } from './bindings/DeviceRemoveReq';
import type { DeviceView } from './bindings/DeviceView';
import type { LocalShareStatus } from './bindings/LocalShareStatus';
import type { LocalShareToggleReq } from './bindings/LocalShareToggleReq';
import type { ConfirmGate } from './bindings/ConfirmGate';
import type { SlotSeatsSetReq } from './bindings/SlotSeatsSetReq';
import type { SlotSeatsView } from './bindings/SlotSeatsView';
import type { LegacyRefPreview } from './bindings/LegacyRefPreview';
import type { LegacyRefsCleanupReport } from './bindings/LegacyRefsCleanupReport';
import type { LegacyRefsCleanupReq } from './bindings/LegacyRefsCleanupReq';
import type { LegacyRefsPreviewReq } from './bindings/LegacyRefsPreviewReq';
import type { LegacyRefTarget } from './bindings/LegacyRefTarget';
import type { CardVerificationView } from './bindings/CardVerificationView';
import type { CardVerificationsListReq } from './bindings/CardVerificationsListReq';
import type { CardVerifyOverrideReq } from './bindings/CardVerifyOverrideReq';
import type { CardWorktreeView } from './bindings/CardWorktreeView';
import type { CardWorktreesListReq } from './bindings/CardWorktreesListReq';
import type { ExeCapsEntry } from './bindings/ExeCapsEntry';
import type { ExeCapsList } from './bindings/ExeCapsList';
import type { ExeCapsProbeReq } from './bindings/ExeCapsProbeReq';
import type { SeatNetworkSetReq } from './bindings/SeatNetworkSetReq';
import type { SeatNetworkView } from './bindings/SeatNetworkView';
import type { SeatRef as BindingSeatRef } from './bindings/SeatRef';
import type { HarnessDecisionReq } from './bindings/HarnessDecisionReq';
import type { HarvestFindingView } from './bindings/HarvestFindingView';
import type { HarvestFindingsListReq } from './bindings/HarvestFindingsListReq';
import type { VerifyProfileGetReq } from './bindings/VerifyProfileGetReq';
import type { VerifyProfileView } from './bindings/VerifyProfileView';
import type { WorkflowTemplateDocument } from './bindings/WorkflowTemplateDocument';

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
export type { ConfirmGate } from './bindings/ConfirmGate';
export type { ConfirmReason } from './bindings/ConfirmReason';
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
// 沙箱与隔离引用（远端隔离引用的盘点 / 清理走中立 remote_iso_gc / remote_job_discard）
export type { SandboxArtifactReadReq } from './bindings/SandboxArtifactReadReq';
export type { IsoRefView } from './bindings/IsoRefView';
export type { IsoRefState } from './bindings/IsoRefState';
export type { IsoRefOrigin } from './bindings/IsoRefOrigin';
export type { WriteIsolationMode } from './bindings/WriteIsolationMode';
export type {
  ProjectWorktreeDiscardReq, ProjectWorktreeListReq, ProjectWorktreeView,
  ProjectWriteLockStatus, ProjectWriteLockStatusReq, SandboxMergeReq, SandboxMergeRes,
  SandboxMergePreviewReq, SandboxMergePreviewRes, SandboxMergeRecoverReq,
};
// V1.1 · 策略引擎 / 授权账本 / 声明式 CLI 驱动 / 发送前预检（直接重新导出 bindings）
export type { ConsentScope } from './bindings/ConsentScope';
export type { ConsentRecord } from './bindings/ConsentRecord';
export type { ConsentGetReq } from './bindings/ConsentGetReq';
export type { ConsentGrantReq } from './bindings/ConsentGrantReq';
export type { PolicyPresetId } from './bindings/PolicyPresetId';
export type { PolicyRules } from './bindings/PolicyRules';
export type { DeviceScope } from './bindings/DeviceScope';
export type { PlacementEffect } from './bindings/PlacementEffect';
export type { PlacementRule } from './bindings/PlacementRule';
export type { PlacementSelector } from './bindings/PlacementSelector';
export type { RuleOrigin } from './bindings/RuleOrigin';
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
export type { RemoteJobDiscardSkip } from './bindings/RemoteJobDiscardSkip';
export type { RemoteDiscardTarget } from './bindings/RemoteDiscardTarget';
export type { RemoteIsoGcConfirmation } from './bindings/RemoteIsoGcConfirmation';
export type { RemoteRouteCandidate } from './bindings/RemoteRouteCandidate';
export type { RemoteReviewDecision } from './bindings/RemoteReviewDecision';
export type {
  PluginStatusView, RemoteIsoGcReport, RemoteIsoGcReq, RemoteRoutePreview,
  RemoteRoutePreviewReq, RemoteJobCancelReq, RemoteJobDiff, RemoteJobDiscardReport, RemoteJobDiscardReq,
  RemoteJobInspect, RemoteJobMergeReq, RemoteJobReq, RemoteJobReviewReq, RemoteJobSummary, RunnerKind,
};
// M1-B05 · UD-10 遗留隔离引用两步清理（legacy_refs_preview → legacy_refs_cleanup；标准 { req } 命令）
export type {
  LegacyRefPreview, LegacyRefsCleanupReport, LegacyRefsCleanupReq, LegacyRefsPreviewReq, LegacyRefTarget,
};
// M1-B06 · 槽位 / 席位与验证状态（SpanView.slot / seat、TaskCardView.verifyState 等增量字段）
export type { Slot } from './bindings/Slot';
export type { VerifyMode } from './bindings/VerifyMode';
export type { VerifyState } from './bindings/VerifyState';
// M1-B10 · 六槽位 / 执行席位 / 可执行文件能力（exe_caps_*；RouteEntryView.slot / seat / adjustments）
export type { WorkflowSlot } from './bindings/WorkflowSlot';
export type { ExecutionSeat } from './bindings/ExecutionSeat';
export type { SeatRef } from './bindings/SeatRef';
// BE-N4 · 槽位席位全量配置（slot_seats_get / slot_seats_set；CAS revision + 两段确认）
export type { SlotSeats } from './bindings/SlotSeats';
export type { SlotSeatIssue } from './bindings/SlotSeatIssue';
export type { SlotSeatsEntryView } from './bindings/SlotSeatsEntryView';
export type { SlotSeatsSetReq, SlotSeatsView };
export type { RouteAdjustment } from './bindings/RouteAdjustment';
export type { DataDrivenMode } from './bindings/DataDrivenMode';
export type { RoutingSuggestionAcceptReq, RoutingSuggestionAccepted };
export type { UnavailableReason } from './bindings/UnavailableReason';
export type { ExeCaps } from './bindings/ExeCaps';
export type { ExeCapsProbeKind } from './bindings/ExeCapsProbeKind';
export type { Verified } from './bindings/Verified';
export type { VerifiedBy } from './bindings/VerifiedBy';
export type { SandboxCap } from './bindings/SandboxCap';
export type { LaunchKind } from './bindings/LaunchKind';
export type { PromptDelivery } from './bindings/PromptDelivery';
export type { ModelFamilyKey } from './bindings/ModelFamilyKey';
export type { Persona } from './bindings/Persona';
export type { ExeCapsEntry, ExeCapsList, ExeCapsProbeReq };
// V1.2 BE-N5 · 席位级联网策略（seat_network_get / seat_network_set；enforcement 由后端按载体实时判定，none = 不受控）
export type { NetworkLevel } from './bindings/NetworkLevel';
export type { NetworkEnforcement } from './bindings/NetworkEnforcement';
export type { SeatNetworkSetReq, SeatNetworkView };
/** seat_network_get 的 Tauri 参数：Rust 形参为 `seat: SeatRef`（顶层参数，不包一层 `req`）。 */
export interface SeatNetworkGetReq {
  seat: BindingSeatRef;
}
// M1-B11 · 卡级验证 / 收割发现 / 卡级工作树 / 模板级多模型独立性（verify_* / card_* / harvest_*）
export type { SmdpConfig } from './bindings/SmdpConfig';
export type { SmdpView } from './bindings/SmdpView';
export type { SmdpMode } from './bindings/SmdpMode';
export type { SmdpLayer } from './bindings/SmdpLayer';
export type { SmdpIndependenceEvent } from './bindings/SmdpIndependenceEvent';
export type { WorkflowSaveTemplate } from './bindings/WorkflowSaveTemplate';
export type {
  CardVerificationView, CardVerificationsListReq, CardVerifyOverrideReq, CardWorktreeView, CardWorktreesListReq,
  HarnessDecisionReq, HarvestFindingView, HarvestFindingsListReq, VerifyProfileGetReq, VerifyProfileView,
  WorkflowTemplateDocument,
};
// M1-B14 · 上下文 MCP 注入（DriverSpec.mcpInjection / ContextConfig）
export type { McpInjection } from './bindings/McpInjection';
export type { ContextConfig } from './bindings/ContextConfig';
export type { ContextMcpConfig } from './bindings/ContextMcpConfig';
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
  WireSessionDetail,
};

// The legacy mock seed predates M4. WireCommandMap still requires the full response.
export type WireSettings = WithOptional<BindingSettings, 'features'>;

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

/** `remote_job_cancel` 只允许用于 remoteState 属于此集合的 span（定稿 §6.3 #24）。 */
export const REMOTE_CANCELLABLE_STATES: ReadonlySet<string> = new Set(['unknown', 'created', 'running']);

export const LIMITS = {
  /** 与远端传输的 128k 提示上限对齐（V-13）。 */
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

/** `project_update.remoteProjectId` 格式（定稿 §4.4.6）。 */
export const REMOTE_PROJECT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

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

/* ════════════════════════════ 错误码（69） ════════════════════════════ */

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
  // 定稿 §6.6 新增（M1-UD-11：远端链路错误码统一为 REMOTE_ 前缀；远端人工确认并入 CONFIRMATION_REQUIRED）
  'EXECUTABLE_DISABLED',
  'REMOTE_UNAVAILABLE',
  'REMOTE_AUTH_FAILED',
  'REMOTE_RESULT_UNKNOWN',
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
  'PLACEMENT_RULE_DENIED',
  'CONFIRMATION_REQUIRED',
  'CONFIRM_DIGEST_MISMATCH',
  'GUARD_FORBIDDEN',
  'IDEMPOTENCY_CONFLICT',
  'SANDBOX_MERGE_STALE',
  'SANDBOX_MERGE_DUPLICATE',
  // M1-B06 · 验证 / 收割 / 工作树供给 / 上下文包 / 协议版本 / 能力核验 · 7 个
  'VERIFY_FAILED',
  'VERIFY_UNTRUSTED',
  'HARVEST_INTEGRITY_VIOLATION',
  'WORKTREE_PROVISION_FAILED',
  'CONTEXT_BUNDLE_INCOMPLETE',
  'CNP_VERSION_UNSUPPORTED',
  'CAPABILITY_UNVERIFIED',
  // M2 Companion
  'PROTOCOL_VERSION',
  'DEVICE_NOT_PROVISIONED',
  'DEVICE_REVOKED',
  'SESSION_EXPIRED',
  'SIGNATURE_INVALID',
  'REQUEST_EXPIRED',
  'REQUEST_REPLAYED',
  'RUN_STATE_STALE',
  'ROLLBACK_TARGET_DRIFTED',
  'SHADOW_MISSING',
  'WEBAUTHN_ALG_UNSUPPORTED',
  'RATE_LIMITED',
  'MERGE_QUEUED',
  'LEGACY',
] as const satisfies readonly ErrorCode[];

/** Compile-time check against the 69 generated error codes. */
export const ERROR_CODES_EXHAUSTIVE: [
  Exclude<ErrorCode, (typeof ERROR_CODES)[number]>, typeof ERROR_CODES.length,
] extends [never, 69] ? true : never = true;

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
export type Settings = WithOptional<BindingSettings, 'review' | 'routeMode' | 'routePins' | 'writeIsolation' | 'features'>;
export type { FeatureSettings };
export type { EvidenceReportGetRes };
export type { EvidenceReportView } from './bindings/EvidenceReportView';
export type { AstGrepSource } from './bindings/AstGrepSource';
export type { EvidenceReportSetting } from './bindings/EvidenceReportSetting';
export type { RoutingLearningMode } from './bindings/RoutingLearningMode';
export type { RoutingLearningSetting } from './bindings/RoutingLearningSetting';

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  uiCollapsed: boolean;
  sortOrder: number;
  createdAt: number;
  /** 远端项目 ID（P-17 自动映射或手动关联）；本机运行不使用。 */
  remoteProjectId: string | null;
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
  /** 证据路径，如 'local'、'<传输>@<节点>'。 */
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
  /** 例如策略锁定代号（内部代号只在开发者模式中显示）。 */
  localDisabledReason: string | null;
  supportsProviders: string[];
}

export interface NodeConfigView {
  id: string;
  display: string;
  runner: RunnerKind;
  enabled: boolean;
  providers: string[];
  agents: string[];
}

export interface RunnerView {
  id: RunnerKind;
  display: string;
  enabled: boolean;
}

export interface AliasSnapshot extends Pick<import('./bindings/AliasSnapshot').AliasSnapshot, 'remoteFallbackAuto' | 'policies'> {
  schemaVersion: string;
  revision: string;
  sourcePath: string;
  sourceSha256: string;
  loadedAt: number;
  /** 最近一次加载 / 重载的校验问题（error 时保留上一版快照）。 */
  issues: AliasIssue[];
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
  /** 运行期占位符显示为 `<promptFile>`、`<remoteProject>`。 */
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
  /** 定稿 §6.5 新增：例如策略锁定代号。 */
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

/** 归一化 Agent 事件（CP §5.4 + 定稿 §6.1 的 RemoteJob），以 `kind` 作为判别字段。 */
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
  /** 定稿 §6.3 #7 新增；null 表示清除关联。格式见 REMOTE_PROJECT_ID_RE。 */
  remoteProjectId?: string | null;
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
  /** 策略不允许本机运行时，Claude 只允许选择远端节点。 */
  node?: string;
}

export interface RunStartReq {
  sessionId: string;
  prompt: string;
  refs: string[];
  target: RunTarget;
  /** M1-B06 PlacementConfirm：首次调用返回 CONFIRMATION_REQUIRED 挑战后，用户确认的门票原样回传（= bindings/RunStartReq.ts）。 */
  confirm?: ConfirmGate;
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
  /** 可以包含远端传输的可执行项；被动探针永不包含策略禁用的本机 CLI。 */
  executables?: string[];
  /** M1-B06 PlacementConfirm：放置规则要求确认时回传的确认门票（= bindings/CliProbeReq.ts）。 */
  confirm?: ConfirmGate;
}

/* ════════════════════════════ Commands（123） ════════════════════════════ */

export type { AuditLogQueryReq, AuditLogQueryRes, OrchExportReq, OrchExportRes, OrchInterruptReq };
export type { ApprovalAuditListReq, ApprovalAuditRecord, AuditChainReport };
export type {
  CompanionDeviceUpdateReq, CompanionGatewaySetReq, CompanionPairBeginRes, CompanionPairConfirmReq,
  CompanionRevokeReq, CompanionSessionInfo, CompanionSettingsSetReq, CompanionStatus,
  InboxListReq, InboxListResult, MergeRollbackReq,
  MergeQueueGetReq, MergeQueueApplyReq, MergeQueueView, MergeBatchReceipt,
  RaceStartReq, RaceStarted, RaceScheduleView, RaceScheduleListReq, RaceScheduleUpsertReq,
  RaceScheduleConsentReq, RaceScheduleSetStateReq, RaceScheduleFiresReq, RaceScheduleFiresRes,
  RaceReportGetReq, RaceReportGetResult, RaceWeeklyGetReq, RaceWeeklyDto,
  MemoryCandidatesListReq, MemoryCandidatesPage, MemoryCandidateResolveReq, MemoryResolveReceipt,
  MemoryItemReq, MemoryItemView, MemoryItemsListReq, MemoryItemsPage, MemoryRetireReceipt, MemoryRetireSuggestionsReq,
  AstGrepProbeView,
};
export type { BundledAstGrep } from './bindings/BundledAstGrep';
export type { ExternalAstGrep } from './bindings/ExternalAstGrep';
export type { MemoryCandidateKind } from './bindings/MemoryCandidateKind';
export type { MemoryCandidateView } from './bindings/MemoryCandidateView';
export type { MemoryCaptureFailureView } from './bindings/MemoryCaptureFailureView';
export type { MemoryScope } from './bindings/MemoryScope';
export type { MemorySyncState } from './bindings/MemorySyncState';
export type { MemoryBlockState } from './bindings/MemoryBlockState';
export type { MemoryBlockView } from './bindings/MemoryBlockView';
export type { MemoryItemState } from './bindings/MemoryItemState';
export type { RaceReportDto } from './bindings/RaceReportDto';
export type { RaceSpecDto } from './bindings/RaceSpecDto';
export type { RaceScheduleFireView } from './bindings/RaceScheduleFireView';
export type { BudgetLimitsV2 } from './bindings/BudgetLimitsV2';
export type { AdversarialSpec } from './bindings/AdversarialSpec';
export type { RaceSeat } from './bindings/RaceSeat';
export type { RaceRefresh } from './bindings/RaceRefresh';
export type { AuditLogView } from './bindings/AuditLogView';
export type { InterruptScope } from './bindings/InterruptScope';

/**
 * 中立远端任务命令（`remote_*`）的请求：Rust 签名为 `(transport_id: String, req: T)`，client.ts 把该对象原样作为
 * Tauri invoke 参数（`{ transportId, req }`）；cli_state_import 和 trace_* 也直接传原始参数。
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
  // M1-B10 · 可执行文件能力（lib.rs 中紧随 driver_probe；exe_caps_list 无参）
  exe_caps_list: { req: void; res: ExeCapsList };
  exe_caps_probe: { req: ExeCapsProbeReq; res: ExeCapsEntry };
  // BE-N2 · 槽位席位（lib.rs 中紧随 exe_caps_probe；始终返回 6 个槽位，SET 全量替换，省略的槽位恢复自动路由）
  slot_seats_get: { req: void; res: SlotSeatsView };
  slot_seats_set: { req: SlotSeatsSetReq; res: SlotSeatsView };
  // V1.2 BE-N5 · 席位级联网策略（lib.rs 中位于 slot_seats_set 之后、preflight_check 之前；seat_network_get 直传顶层 { seat }）
  seat_network_get: { req: SeatNetworkGetReq; res: SeatNetworkView };
  seat_network_set: { req: SeatNetworkSetReq; res: SeatNetworkView };
  preflight_check: { req: PreflightReq; res: PreflightReport };
  // V1.1 · 开放式自定义编排模板（lib.rs 中紧随 preflight_check 注册；M1-B11 起返回带 smdp 的模板文档）
  workflow_list: { req: void; res: WorkflowTemplateDocument[] };
  workflow_get: { req: WorkflowGetReq; res: WorkflowTemplateDocument };
  workflow_save: { req: WorkflowSaveReq; res: WorkflowTemplateDocument };
  workflow_clone: { req: WorkflowCloneReq; res: WorkflowTemplateDocument };
  workflow_delete: { req: WorkflowDeleteReq; res: void };
  // M1-B11 · 卡级验证 / 收割发现 / 卡级工作树（lib.rs 中紧随 workflow_delete）
  verify_profile_get: { req: VerifyProfileGetReq; res: VerifyProfileView | null };
  verify_profile_trust: { req: HarnessDecisionReq; res: OrchestrationRunView };
  card_verifications_list: { req: CardVerificationsListReq; res: CardVerificationView[] };
  card_verify_override: { req: CardVerifyOverrideReq; res: void };
  harvest_findings_list: { req: HarvestFindingsListReq; res: HarvestFindingView[] };
  harvest_findings_accept: { req: HarnessDecisionReq; res: OrchestrationRunView };
  card_worktrees_list: { req: CardWorktreesListReq; res: CardWorktreeView[] };
  // V1.2 · 外部传输插件状态 + 9 个中立远端任务命令（Rust 形参为 `(transport_id, req)`，见 RemoteReq）
  plugin_list: { req: void; res: PluginStatusView[] };
  remote_job_inspect: { req: RemoteReq<RemoteJobReq>; res: RemoteJobInspect };
  remote_job_diff: { req: RemoteReq<RemoteJobReq>; res: RemoteJobDiff };
  remote_job_review: { req: RemoteReq<RemoteJobReviewReq>; res: RemoteJobSummary };
  remote_job_merge: { req: RemoteReq<RemoteJobMergeReq>; res: RemoteJobSummary };
  remote_job_discard: { req: RemoteReq<RemoteJobDiscardReq>; res: RemoteJobDiscardReport };
  remote_job_cancel: { req: RemoteReq<RemoteJobCancelReq>; res: void };
  remote_route_preview: { req: RemoteReq<RemoteRoutePreviewReq>; res: RemoteRoutePreview };
  remote_iso_gc: { req: RemoteReq<RemoteIsoGcReq>; res: RemoteIsoGcReport };
  // M1-B05 · UD-10 遗留隔离引用两步清理（lib.rs 中紧随 remote_iso_gc；标准 { req } 形式，与传输无关）
  legacy_refs_preview: { req: LegacyRefsPreviewReq; res: LegacyRefPreview[] };
  legacy_refs_cleanup: { req: LegacyRefsCleanupReq; res: LegacyRefsCleanupReport };
  // V1.2 · 跨端算力设备 + 本机算力共享（lib.rs 中紧随 legacy_refs_cleanup；均为标准 { req } / 无参形式）
  device_list: { req: void; res: DeviceView[] };
  device_add_ssh: { req: DeviceAddSshReq; res: DeviceView };
  device_pair_lan: { req: DevicePairLanReq; res: DeviceView };
  device_remove: { req: DeviceRemoveReq; res: void };
  local_share_status: { req: void; res: LocalShareStatus };
  local_share_toggle: { req: LocalShareToggleReq; res: LocalShareStatus };
  node_status: { req: void; res: NodeStatus[] };
  // 25–34 · M2（G0-M2）
  orch_triage_preview: { req: OrchTriagePreviewReq; res: TriagePreview };
  orch_start: { req: OrchStartReq; res: OrchStartRes };
  orch_get: { req: OrchGetReq; res: OrchestrationRunView };
  orch_decide: { req: OrchDecideReq; res: OrchestrationRunView };
  orch_cancel: { req: OrchCancelReq; res: void };
  span_tool_events: { req: SpanToolEventsReq; res: Page<SpanToolEvent> };
  board_snapshot: { req: BoardSnapshotReq; res: WorkBoardSnapshot };
  sandbox_artifact_read: { req: SandboxArtifactReadReq; res: ArtifactContent };
  // M4
  orch_interrupt: { req: OrchInterruptReq; res: void };
  audit_logs_query: { req: AuditLogQueryReq; res: AuditLogQueryRes };
  approval_audit_list: { req: ApprovalAuditListReq; res: ApprovalAuditRecord[] };
  approval_audit_verify: { req: void; res: AuditChainReport };
  orch_export_bundle: { req: OrchExportReq; res: OrchExportRes };
  project_write_lock_status: { req: ProjectWriteLockStatusReq; res: ProjectWriteLockStatus };
  project_worktree_list: { req: ProjectWorktreeListReq; res: ProjectWorktreeView[] };
  project_worktree_discard: { req: ProjectWorktreeDiscardReq; res: void };
  sandbox_merge_outputs: { req: SandboxMergeReq; res: SandboxMergeRes };
  sandbox_merge_preview: { req: SandboxMergePreviewReq; res: SandboxMergePreviewRes };
  sandbox_merge_recover: { req: SandboxMergeRecoverReq; res: void };
  companion_status: { req: void; res: CompanionStatus };
  companion_gateway_set: { req: CompanionGatewaySetReq; res: void };
  companion_settings_set: { req: CompanionSettingsSetReq; res: void };
  companion_pair_begin: { req: void; res: CompanionPairBeginRes };
  companion_pair_confirm: { req: CompanionPairConfirmReq; res: void };
  companion_device_update: { req: CompanionDeviceUpdateReq; res: void };
  companion_revoke: { req: CompanionRevokeReq; res: void };
  companion_sessions_list: { req: void; res: CompanionSessionInfo[] };
  merge_rollback: { req: MergeRollbackReq; res: void };
  inbox_list: { req: InboxListReq; res: InboxListResult };
  cli_state_import: { req: { driverId: string; confirmed: boolean }; res: void };
  trace_record_enabled_get: { req: { projectId: string }; res: boolean };
  trace_record_enabled_set: { req: { projectId: string; enabled: boolean }; res: boolean };
  trace_inspect: { req: { projectId: string; runId: string }; res: string };
  orch_wait_and_resume: { req: OrchWaitAndResumeReq; res: OrchestrationRunView };
  run_events_page: { req: RunEventsPageReq; res: RunEventsPageRes };
  eval_report_read: { req: EvalReportReadReq; res: EvalReportView };
  feature_setting_set: { req: { key: string; value: unknown }; res: FeatureSettings };
  merge_queue_get: { req: MergeQueueGetReq; res: MergeQueueView };
  merge_queue_apply: { req: MergeQueueApplyReq; res: MergeBatchReceipt };
  evidence_report_get: { req: { batchId: string }; res: EvidenceReportGetRes };
  race_start: { req: RaceStartReq; res: RaceStarted };
  race_schedule_list: { req: RaceScheduleListReq; res: RaceScheduleView[] };
  race_schedule_upsert: { req: RaceScheduleUpsertReq; res: RaceScheduleView };
  race_schedule_consent: { req: RaceScheduleConsentReq; res: RaceScheduleView };
  race_schedule_set_state: { req: RaceScheduleSetStateReq; res: RaceScheduleView };
  race_schedule_fires: { req: RaceScheduleFiresReq; res: RaceScheduleFiresRes };
  routing_suggestion_accept: { req: RoutingSuggestionAcceptReq; res: RoutingSuggestionAccepted };
  race_report_get: { req: RaceReportGetReq; res: RaceReportGetResult };
  race_weekly_get: { req: RaceWeeklyGetReq; res: RaceWeeklyDto };
  memory_candidates_list: { req: MemoryCandidatesListReq; res: MemoryCandidatesPage };
  memory_candidate_resolve: { req: MemoryCandidateResolveReq; res: MemoryResolveReceipt };
  ast_grep_probe: { req: void; res: AstGrepProbeView };
  memory_items_list: { req: MemoryItemsListReq; res: MemoryItemsPage };
  memory_item_sync: { req: MemoryItemReq; res: MemoryItemView };
  memory_retire_suggestions: { req: MemoryRetireSuggestionsReq; res: MemoryItemView[] };
  memory_item_retire: { req: MemoryItemReq; res: MemoryRetireReceipt };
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

export const M3_B21_COMMANDS = ['orch_wait_and_resume', 'run_events_page'] as const satisfies readonly CommandName[];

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
  'exe_caps_list',
  'exe_caps_probe',
  'slot_seats_get',
  'slot_seats_set',
  'seat_network_get',
  'seat_network_set',
  'preflight_check',
  'workflow_list',
  'workflow_get',
  'workflow_save',
  'workflow_clone',
  'workflow_delete',
  'verify_profile_get',
  'verify_profile_trust',
  'card_verifications_list',
  'card_verify_override',
  'harvest_findings_list',
  'harvest_findings_accept',
  'card_worktrees_list',
  'plugin_list',
  'remote_job_inspect',
  'remote_job_diff',
  'remote_job_review',
  'remote_job_merge',
  'remote_job_discard',
  'remote_job_cancel',
  'remote_route_preview',
  'remote_iso_gc',
  'legacy_refs_preview',
  'legacy_refs_cleanup',
  'device_list',
  'device_add_ssh',
  'device_pair_lan',
  'device_remove',
  'local_share_status',
  'local_share_toggle',
  'node_status',
  'orch_triage_preview',
  'orch_start',
  'orch_get',
  'orch_decide',
  'orch_cancel',
  'span_tool_events',
  'board_snapshot',
  'sandbox_artifact_read',
  'orch_interrupt',
  'audit_logs_query',
  'orch_export_bundle',
  'project_write_lock_status',
  'project_worktree_list',
  'project_worktree_discard',
  'sandbox_merge_outputs',
  'sandbox_merge_preview',
  'sandbox_merge_recover',
  'approval_audit_list',
  'approval_audit_verify',
  'companion_status',
  'companion_gateway_set',
  'companion_settings_set',
  'companion_pair_begin',
  'companion_pair_confirm',
  'companion_device_update',
  'companion_revoke',
  'companion_sessions_list',
  'merge_rollback',
  'inbox_list',
  'cli_state_import',
  'trace_record_enabled_get',
  'trace_record_enabled_set',
  'trace_inspect',
  ...M3_B21_COMMANDS,
  'eval_report_read',
  'feature_setting_set',
  'merge_queue_get',
  'merge_queue_apply',
  'evidence_report_get',
  'race_start',
  'race_schedule_list',
  'race_schedule_upsert',
  'race_schedule_consent',
  'race_schedule_set_state',
  'race_schedule_fires',
  'routing_suggestion_accept',
  'race_report_get',
  'race_weekly_get',
  'memory_candidates_list',
  'memory_candidate_resolve',
  'ast_grep_probe',
  'memory_items_list',
  'memory_item_sync',
  'memory_retire_suggestions',
  'memory_item_retire',
] as const satisfies readonly CommandName[];

/** 运行期校验：只有 COMMANDS 中登记的原生命令才会交给 Tauri invoke（未知字符串一律拒绝）。 */
export function isNativeCommand(cmd: string): cmd is CommandName {
  return COMMANDS.some((name) => name === cmd);
}

/** 编译期断言：COMMANDS 与 CommandMap 的键一一对应且恰为 123 个（缺一个或多一个即类型错误）。 */
export const COMMANDS_EXHAUSTIVE: [
  Exclude<CommandName, (typeof COMMANDS)[number]>, typeof COMMANDS.length,
] extends [never, 123] ? true : never = true;

/** M1-B10 可执行文件能力的 2 个命令（lib.rs 中紧随 driver_probe、位于 preflight_check 之前）。 */
export const EXE_CAPS_COMMANDS = [
  'exe_caps_list',
  'exe_caps_probe',
] as const satisfies readonly CommandName[];

/**
 * V1.2 BE-N5 席位级联网策略的 2 个命令（lib.rs 中位于 slot_seats_set 之后、preflight_check 之前）。
 * seat_network_get 的 Rust 形参为 `seat`（顶层参数 `{ seat }`），seat_network_set 为标准 `{ req }`。
 */
export const SEAT_NETWORK_COMMANDS = [
  'seat_network_get',
  'seat_network_set',
] as const satisfies readonly CommandName[];

/** BE-N2 槽位席位 2 个命令 + BE-N5 席位级网络策略 2 个命令（lib.rs 中紧随 exe_caps_probe、位于 preflight_check 之前）。 */
export const SEAT_COMMANDS = [
  'slot_seats_get',
  'slot_seats_set',
  ...SEAT_NETWORK_COMMANDS,
] as const satisfies readonly CommandName[];

/** M1-B11 卡级验证 / 收割发现 / 卡级工作树的 7 个命令（lib.rs 中紧随 workflow_delete、位于 plugin_list 之前）。 */
export const HARNESS_COMMANDS = [
  'verify_profile_get',
  'verify_profile_trust',
  'card_verifications_list',
  'card_verify_override',
  'harvest_findings_list',
  'harvest_findings_accept',
  'card_worktrees_list',
] as const satisfies readonly CommandName[];

/**
 * M1-B05 · UD-10 遗留隔离引用两步清理命令（lib.rs 中紧随 remote_iso_gc、位于 device_list 之前）。
 * 与传输插件无关（只作用于本机仓库的历史命名空间），因此不属于 REMOTE_PLUGIN_COMMANDS。
 */
export const LEGACY_REFS_COMMANDS = [
  'legacy_refs_preview',
  'legacy_refs_cleanup',
] as const satisfies readonly CommandName[];

/** V1.2 跨端算力设备与本机算力共享的 6 个命令（lib.rs 中紧随 legacy_refs_cleanup、位于 node_status 之前）。 */
export const DEVICE_COMMANDS = [
  'device_list',
  'device_add_ssh',
  'device_pair_lan',
  'device_remove',
  'local_share_status',
  'local_share_toggle',
] as const satisfies readonly CommandName[];

/** plugin_list + 8 个中立 remote_*（lib.rs 中紧随 card_worktrees_list、位于 legacy_refs_preview 之前）。 */
export const REMOTE_PLUGIN_COMMANDS = [
  'plugin_list',
  'remote_job_inspect',
  'remote_job_diff',
  'remote_job_review',
  'remote_job_merge',
  'remote_job_discard',
  'remote_job_cancel',
  'remote_route_preview',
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

/**
 * V1.1 新增的 9 个策略 / 授权 / 自定义 CLI / 预检命令（lib.rs 中紧随 cli_probe；M1-B10 起 exe_caps_list /
 * exe_caps_probe 插在 driver_probe 与 preflight_check 之间，见 EXE_CAPS_COMMANDS）。
 */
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

/** M2 保留的 8 个命令。 */
export const M2_COMMANDS = [
  'orch_triage_preview',
  'orch_start',
  'orch_get',
  'orch_decide',
  'orch_cancel',
  'span_tool_events',
  'board_snapshot',
  'sandbox_artifact_read',
] as const satisfies readonly CommandName[];

/* ════════════════════════════ Events（10） ════════════════════════════ */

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
  'companion:status': CompanionStatus;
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
  'companion:status',
] as const satisfies readonly EventName[];

export const EVENTS_EXHAUSTIVE: [
  Exclude<EventName, (typeof EVENTS)[number]>, typeof EVENTS.length,
] extends [never, 10] ? true : never = true;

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
  /** M1-B10：`revokeSeat` 是一次性指令（撤销某个席位的未验证授权），不回写为设置字段。 */
  settingsUpdate: KeysEqual<Omit<SettingsUpdateReq, 'revokeSeat'>, Omit<Settings, 'features'>>;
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
