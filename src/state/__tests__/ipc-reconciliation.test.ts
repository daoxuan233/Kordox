/**
 * FE-09 · FA-08 真实 IPC 联调一致性单测（ipc-reconciliation）。
 *
 * 与其他单测不同，这里**不替换 src/ipc/client.ts / src/ipc/events.ts**：只把 Tauri 运行时的两个入口
 * （`@tauri-apps/api/core` 的 invoke、`@tauri-apps/api/event` 的 listen）换成内存后端，按 src-tauri 的真实语义
 * 发出命令响应与事件信封，从而验证「client.ts 参数包装 → events.ts 信封解包 → 全局事件桥 → 各 store 合并」整条链路：
 *
 *   1. 121 个原生命令：名称 / 顺序与 src-tauri/src/lib.rs `generate_handler!` 一致；普通请求用 `{ req }`，
 *      远端请求用 `{ transportId, req }`，cli_state_import / trace_* / feature_setting_set / evidence_report_get 直传顶层参数，无参命令不传 args；
 *      请求键名 ⊆ Rust DTO 字段 / 形参且必填齐全；
 *      Rust AppError 序列化形状 → AppError。
 *   2. 10 个事件：名称与 events.rs 常量一致；`EventEnvelope { v: 1, ts, data }` 解包后负载字段与 dto.rs / events.rs
 *      一致；v ≠ 1 丢弃；同一事件只建立一个后端监听，多订阅者收到同一负载对象。
 *   3. 联调场景（runs/{service,pump}.rs · 远端传输 runner · sessions.rs 的真实推送语义）：
 *      run:span 乱序 rev / 跨快照不回退；run:agent-event 重放与过期去重、同一原始行多事件共享 sourceSeq；
 *      tick / sourceSeq 暴露缺口 → transcript_page（limit 必填 ≤ 2000）以 afterSeq 自动补洞直至与后端一致；
 *      remoteJobId 中途到达；session:changed 首轮自动标题；node:status / cli:status 实时刷新；app:error Toast；
 *      aliases:reloaded；Webview 重载后设置 / 会话 / 远端 taskId / 原始流 SHA-256 与后端一致。
 *
 * 测试不引用开发态 mock 目录（G0）；对 Tauri 模块只用 vi.mock 字符串路径替换，不直接 import（ESLint IPC 边界）。
 */

import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { remotePhaseText } from '../../components/chat/spanMeta';
import { LegacyRefsCleanup } from '../../components/nodes/LegacyRefsCleanup';
import { getBackend, invokeGuardedCommand, ipc, resetIpcBackend } from '../../ipc/client';
import { AppError } from '../../ipc/errors';
import { resetEventHub, subscribe, unwrapEnvelope, type IpcEventMeta } from '../../ipc/events';
import {
  COMMANDS,
  EVENTS,
  LIMITS,
  DEVICE_COMMANDS,
  LEGACY_REFS_COMMANDS,
  REMOTE_CANCELLABLE_STATES,
  REMOTE_PLUGIN_COMMANDS,
  SEAT_NETWORK_COMMANDS,
  WORKFLOW_COMMANDS,
  defaultReviewConfig,
  type AgentEventPayload,
  type AliasesReloadedPayload,
  type AppErrorPayload,
  type CardVerificationsListReq,
  type CardVerifyOverrideReq,
  type CardWorktreesListReq,
  type CliStatus,
  type CommandName,
  type CompanionStatus,
  type EventName,
  type ExeCapsProbeReq,
  type HarnessDecisionReq,
  type HarvestFindingsListReq,
  type NodeStatus,
  type OrchestrationRunView,
  type OrchStartReq,
  type Project,
  type RunStartReq,
  type SeatNetworkGetReq,
  type SeatNetworkSetReq,
  type SessionDetail,
  type SessionSummary,
  type SessionUpdateReq,
  type Settings,
  type SettingsUpdateReq,
  type SpanView,
  type TranscriptLine,
  type TranscriptPageReq,
  type TranscriptPageRes,
  type TranscriptTickPayload,
  type TurnView,
  type VerifyProfileGetReq,
} from '../../ipc/types';
import { resetAliasesStore, useAliasesStore } from '../aliases';
import { resetBoardStore, useBoardStore } from '../board';
import { TRANSCRIPT_PAGE_LIMIT, resetChatStore, useChatStore, withLiveRemote } from '../chat';
import { resetCliStatusStore, summarizeCliPills, useCliStatusStore } from '../cliStatus';
import { deriveSessionTitle, resetComposerStore, useComposerStore } from '../composer';
import { useGlobalEventBridge, type GlobalEventHandlers } from '../eventBridge';
import { resetOrchestrationStore, useOrchestrationStore } from '../orchestration';
import { resetWorkspaceStore, useActiveSession, useWorkspaceStore } from '../projects';
import { hydrateReview, resetReviewStore } from '../review';
import { useProjectWriteLockStore } from '../projectWriteLock';
import {
  applySettingsJournal,
  createSettingsSync,
  getStartupSettingsJournal,
  readSettingsJournal,
  resetSettingsJournalStartup,
} from '../settingsSync';
import { useToastStore } from '../toast';
import { resetUiStore, useUiStore } from '../ui';

/* ───────────────────────── Tauri 运行时替身 ───────────────────────── */

const tauri = vi.hoisted(() => {
  type Listener = (event: { event: string; id: number; payload: unknown }) => void;
  const listeners = new Map<string, Set<Listener>>();
  /** 命令名 → 处理函数（收到的是 args.req，即 Rust 形参 `req` 的值）。 */
  const handlers = new Map<string, (req: unknown) => unknown>();

  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
    const handler = handlers.get(cmd);
    if (!handler) throw { code: 'NOT_IMPLEMENTED', message: `${cmd} 未在测试后端中实现`, retryable: false };
    return handler(args?.req);
  });

  const listen = vi.fn(async (event: string, callback: Listener): Promise<() => void> => {
    const set = listeners.get(event) ?? new Set<Listener>();
    listeners.set(event, set);
    set.add(callback);
    return () => {
      set.delete(callback);
    };
  });

  /** 原样投递一个负载（已序列化 → 反序列化，与 IPC 边界一致）。 */
  const emitRaw = (event: string, payload: unknown): void => {
    const wire: unknown = JSON.parse(JSON.stringify(payload));
    for (const callback of [...(listeners.get(event) ?? [])]) callback({ event, id: 0, payload: wire });
  };

  /** 模拟 Rust `app.emit(NAME, EventEnvelope::new(data))`：信封 `{ v: 1, ts, data }`。 */
  const emit = (event: string, data: unknown, ts: number = Date.now()): void => {
    emitRaw(event, { v: 1, ts, data });
  };

  return { listeners, handlers, invoke, listen, emit, emitRaw };
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: tauri.listen }));

// VER-FE-08 记录过首轮冷启动时 5 s 缺省超时（环境慢）：本文件的多页补洞与端到端链路放宽到 15 s
vi.setConfig({ testTimeout: 15_000 });
/** 异步落定的等待上限（RTL waitFor 缺省 1 s）。 */
const WAIT = { timeout: 5000 } as const;

/* ───────────────────────── 契约表（逐字取自 src-tauri） ───────────────────────── */

/** src-tauri/src/lib.rs `generate_handler!` 的注册顺序；true = 含 `req` 形参，false = 无参，raw = 仅顶层参数。 */
const BACKEND_COMMANDS: ReadonlyArray<readonly [CommandName, boolean | 'raw']> = [
  ['app_info', false],
  ['app_mark_ready', true],
  ['settings_get', false],
  ['settings_update', true],
  ['project_list', false],
  ['project_register', true],
  ['project_update', true],
  ['project_unregister', true],
  ['project_files', true], // req: serde_json::Value → ProjectFilesReq（limit 缺失 / 非法 → INVALID_ARGUMENT）
  ['session_list', true],
  ['session_create', true],
  ['session_update', true],
  ['session_detail', true],
  ['run_start', true],
  ['run_cancel', true],
  ['transcript_page', true],
  ['artifact_read', true],
  ['aliases_snapshot', false],
  ['aliases_reload', false],
  ['aliases_preview', true],
  ['cli_status', false],
  ['cli_probe', true],
  ['consent_get', true],
  ['consent_grant', true],
  ['policy_get', false],
  ['policy_update', true],
  ['driver_list', false],
  ['driver_upsert', true],
  ['driver_delete', true],
  ['driver_probe', true],
  // M1-B10 · 可执行文件能力（lib.rs 中紧随 driver_probe、位于 preflight_check 之前）
  ['exe_caps_list', false],
  ['exe_caps_probe', true],
  // BE-N2 · 槽位席位 / V1.2 BE-N5 · 席位级联网策略（seat_network_get 的形参为顶层 `seat`，seat_network_set 为标准 `req`）
  ['slot_seats_get', false],
  ['slot_seats_set', true],
  ['seat_network_get', 'raw'],
  ['seat_network_set', true],
  ['preflight_check', true],
  ['workflow_list', false],
  ['workflow_get', true],
  ['workflow_save', true],
  ['workflow_clone', true],
  ['workflow_delete', true],
  // M1-B11 · 卡级验证 / 收割发现 / 卡级工作树（lib.rs 中紧随 workflow_delete、位于 plugin_list 之前）
  ['verify_profile_get', true],
  ['verify_profile_trust', true],
  ['card_verifications_list', true],
  ['card_verify_override', true],
  ['harvest_findings_list', true],
  ['harvest_findings_accept', true],
  ['card_worktrees_list', true],
  // V1.2 · commands/remote_jobs.rs：plugin_list 无 req；8 个中立 remote_* 为 `(transport_id, req)` 顶层双参
  ['plugin_list', false],
  ['remote_job_inspect', true],
  ['remote_job_diff', true],
  ['remote_job_review', true],
  ['remote_job_merge', true],
  ['remote_job_discard', true],
  ['remote_job_cancel', true],
  ['remote_route_preview', true],
  ['remote_iso_gc', true],
  // M1-B05 · UD-10 遗留隔离引用两步清理（lib.rs 中紧随 remote_iso_gc、位于 device_list 之前；标准 { req }）
  ['legacy_refs_preview', true],
  ['legacy_refs_cleanup', true],
  // V1.2 · commands/devices.rs：device_list / local_share_status 无 req；其余 4 个为标准 `req: XxxReq`
  ['device_list', false],
  ['device_add_ssh', true],
  ['device_pair_lan', true],
  ['device_remove', true],
  ['local_share_status', false],
  ['local_share_toggle', true],
  ['node_status', false],
  ['orch_triage_preview', true],
  ['orch_start', true],
  ['orch_get', true],
  ['orch_decide', true],
  ['orch_cancel', true],
  ['span_tool_events', true],
  ['board_snapshot', true],
  ['sandbox_artifact_read', true],
  ['orch_interrupt', true],
  ['audit_logs_query', true],
  ['orch_export_bundle', true],
  ['project_write_lock_status', true],
  ['project_worktree_list', true],
  ['project_worktree_discard', true],
  ['sandbox_merge_outputs', true],
  ['sandbox_merge_preview', true],
  ['sandbox_merge_recover', true],
  ['approval_audit_list', true],
  ['approval_audit_verify', false],
  ['companion_status', false],
  ['companion_gateway_set', true],
  ['companion_settings_set', true],
  ['companion_pair_begin', false],
  ['companion_pair_confirm', true],
  ['companion_device_update', true],
  ['companion_revoke', true],
  ['companion_sessions_list', false],
  ['merge_rollback', true],
  ['inbox_list', true],
  ['cli_state_import', 'raw'],
  ['trace_record_enabled_get', 'raw'],
  ['trace_record_enabled_set', 'raw'],
  ['trace_inspect', 'raw'],
  ['orch_wait_and_resume', true],
  ['run_events_page', true],
  ['eval_report_read', true],
  ['feature_setting_set', 'raw'],
  ['merge_queue_get', true],
  ['merge_queue_apply', true],
  ['evidence_report_get', 'raw'],
  ['race_start', true],
  ['race_schedule_list', true],
  ['race_schedule_upsert', true],
  ['race_schedule_consent', true],
  ['race_schedule_set_state', true],
  ['race_schedule_fires', true],
  ['routing_suggestion_accept', true],
  ['race_report_get', true],
  ['race_weekly_get', true],
  ['memory_candidates_list', true],
  ['memory_candidate_resolve', true],
  ['ast_grep_probe', false],
  ['memory_items_list', true],
  ['memory_item_sync', true],
  ['memory_retire_suggestions', true],
  ['memory_item_retire', true],
];

interface ReqShape {
  required: readonly string[];
  optional: readonly string[];
}

/** Rust 请求 DTO 的 camelCase 字段或顶层形参（Option / serde(default) = 可选）。 */
const REQ_FIELDS: Partial<Record<CommandName, ReqShape>> = {
  app_mark_ready: { required: ['firstPaintMs'], optional: [] },
  settings_update: { required: [], optional: ['theme', 'sidebarCollapsed', 'drawerWidth', 'debugDirectTarget', 'review', 'routeMode', 'routePins', 'writeIsolation'] },
  project_register: { required: ['path'], optional: ['name'] },
  project_update: { required: ['id'], optional: ['name', 'uiCollapsed', 'sortOrder', 'remoteProjectId'] },
  project_unregister: { required: ['id'], optional: [] },
  project_files: { required: ['projectId', 'limit'], optional: ['query', 'cursor'] },
  session_list: { required: [], optional: ['projectId', 'includeArchived'] },
  session_create: { required: ['projectId'], optional: ['title'] },
  session_update: { required: ['id'], optional: ['title', 'archived'] },
  session_detail: { required: ['sessionId'], optional: [] },
  run_start: { required: ['sessionId', 'prompt', 'refs', 'target'], optional: ['confirm'] },
  run_cancel: { required: ['spanId'], optional: ['reason'] },
  transcript_page: { required: ['spanId', 'limit'], optional: ['afterSeq'] },
  artifact_read: { required: ['projectId', 'relPath'], optional: ['maxPreviewBytes'] },
  aliases_preview: { required: ['role'], optional: ['alias', 'effort', 'node'] },
  cli_probe: { required: ['live'], optional: ['executables', 'confirm'] },
  consent_get: { required: ['scope'], optional: [] },
  consent_grant: { required: ['scope', 'granted', 'version'], optional: [] },
  policy_update: { required: ['id'], optional: ['rules', 'passthroughAllowlist', 'confirm'] },
  driver_upsert: { required: ['spec'], optional: ['enabled'] },
  driver_delete: { required: ['id'], optional: [] },
  driver_probe: { required: ['id'], optional: ['live', 'model', 'confirm'] },
  preflight_check: { required: ['projectId'], optional: ['workflowId', 'targets', 'executionMode', 'writeIsolation', 'confirm'] },
  workflow_get: { required: ['id'], optional: [] },
  workflow_save: { required: ['template'], optional: [] },
  workflow_clone: { required: ['sourceId', 'name'], optional: [] },
  workflow_delete: { required: ['id'], optional: [] },
  // M1-B10 / M1-B11（dto.rs 请求 DTO 字段）
  exe_caps_probe: { required: ['requestId', 'executableId', 'deviceId', 'aliasId'], optional: ['confirm', 'kind'] },
  // BE-N2 / V1.2 BE-N5（dto.rs 请求 DTO 字段；seat_network_get 顶层形参 `seat`；confirm 可选）
  slot_seats_set: { required: ['requestId', 'expectedRevision', 'slots'], optional: ['confirm'] },
  seat_network_get: { required: ['seat'], optional: [] },
  seat_network_set: { required: ['requestId', 'seat', 'level', 'hosts'], optional: ['confirm'] },
  verify_profile_get: { required: ['projectId', 'runId'], optional: [] },
  verify_profile_trust: { required: ['runId', 'decisionId', 'rev', 'requestId'], optional: ['confirm'] },
  card_verifications_list: { required: ['taskCardId', 'attempt', 'round'], optional: [] },
  card_verify_override: { required: ['requestId', 'runId', 'taskCardId', 'rev', 'mode'], optional: ['confirm'] },
  harvest_findings_list: { required: ['cardWorktreeId'], optional: [] },
  harvest_findings_accept: { required: ['runId', 'decisionId', 'rev', 'requestId'], optional: ['confirm'] },
  card_worktrees_list: { required: ['runId', 'taskCardId'], optional: [] },
  // remote_*：内层 req 的字段（外层固定为 { transportId, req }）
  remote_job_inspect: { required: ['taskId'], optional: [] },
  remote_job_diff: { required: ['taskId'], optional: [] },
  remote_job_review: { required: ['taskId', 'decision', 'confirmed'], optional: ['reason'] },
  remote_job_merge: { required: ['taskId', 'confirmed'], optional: [] },
  remote_job_discard: { required: ['confirmed', 'targets'], optional: [] },
  remote_job_cancel: { required: ['spanId'], optional: [] },
  remote_route_preview: { required: ['projectId'], optional: ['agent', 'node'] },
  remote_iso_gc: { required: ['dryRun'], optional: ['confirmLegacy'] },
  legacy_refs_preview: { required: ['projectId'], optional: [] },
  legacy_refs_cleanup: { required: ['projectId', 'targets'], optional: ['confirm'] },
  // arr-kernel devices.rs / local_share.rs（deny_unknown_fields；Option = 可选）
  device_add_ssh: { required: ['target'], optional: ['port', 'displayName', 'mode', 'skipProbe', 'os', 'arch'] },
  device_pair_lan: { required: ['address', 'pairCode'], optional: ['fingerprint'] },
  device_remove: { required: ['id'], optional: [] },
  local_share_toggle: { required: ['enabled'], optional: ['address'] },
  orch_triage_preview: { required: ['sessionId', 'prompt', 'refs'], optional: [] },
  orch_start: {
    required: ['sessionId', 'prompt', 'refs', 'mode', 'pins', 'execution'],
    optional: ['workflowId', 'review', 'writeIsolation', 'confirm'],
  },
  orch_get: { required: ['runId'], optional: [] },
  orch_decide: { required: ['requestId', 'runId', 'decisionId', 'rev', 'choice'], optional: ['options', 'note', 'confirm'] },
  orch_cancel: { required: ['runId'], optional: ['reason'] },
  span_tool_events: { required: ['spanId', 'limit'], optional: ['cursor'] },
  board_snapshot: { required: ['limit', 'onlyWaiting'], optional: ['projectId', 'sessionId', 'since'] },
  sandbox_artifact_read: { required: ['runId', 'taskCardId', 'relPath'], optional: ['attempt', 'maxPreviewBytes'] },
  orch_interrupt: { required: ['runId', 'scope'], optional: [] },
  audit_logs_query: { required: [], optional: ['projectId', 'runId', 'subjectId', 'actor', 'action', 'limit', 'offset'] },
  orch_export_bundle: { required: ['runId', 'outputPath'], optional: [] },
  project_write_lock_status: { required: ['projectId'], optional: [] },
  project_worktree_list: { required: ['projectId'], optional: [] },
  approval_audit_list: { required: [], optional: ['beforeSeq', 'channel', 'deviceId', 'tier', 'outcome', 'limit', 'action'] },
  project_worktree_discard: { required: ['worktreeId'], optional: ['confirm'] },
  sandbox_merge_outputs: { required: ['runId', 'taskCardId', 'expectedOutputsDigest', 'expectedTargetHead', 'expectedTargetState', 'idempotencyKey', 'confirm'], optional: ['attempt', 'targetWorktreeId', 'approvedOutOfScopePaths', 'allowRemerge'] },
  sandbox_merge_preview: { required: ['runId', 'taskCardId'], optional: ['attempt', 'targetWorktreeId'] },
  sandbox_merge_recover: { required: ['mergeId'], optional: ['confirm'] },
  companion_gateway_set: { required: ['enabled'], optional: [] },
  companion_settings_set: { required: ['tailnetWssEnabled', 'keepAwakePinned', 'relayEnabled'], optional: ['listenPort', 'relayKind', 'relayUrl', 'relayConsent'] },
  companion_pair_confirm: { required: ['pairingId', 'sasMatches'], optional: [] },
  companion_device_update: { required: ['deviceId', 'scopes', 'tierMax', 'grants', 'allowTaskDispatch', 'maxTaskBudgetTokens'], optional: ['requireWebauthnT2'] },
  companion_revoke: { required: [], optional: ['deviceId', 'all'] },
  merge_rollback: { required: ['mergeId', 'expectedPostMergeState', 'idempotencyKey'], optional: ['confirm'] },
  inbox_list: { required: ['segment'], optional: [] },
  cli_state_import: { required: ['driverId', 'confirmed'], optional: [] },
  trace_record_enabled_get: { required: ['projectId'], optional: [] },
  trace_record_enabled_set: { required: ['projectId', 'enabled'], optional: [] },
  trace_inspect: { required: ['projectId', 'runId'], optional: [] },
  orch_wait_and_resume: { required: ['requestId', 'runId'], optional: [] },
  run_events_page: { required: ['runId', 'limit'], optional: ['afterSeq'] }, // Rust defaults afterSeq to 0.
  eval_report_read: { required: [], optional: ['reportId'] },
  feature_setting_set: { required: ['key', 'value'], optional: [] },
  merge_queue_get: { required: ['projectId'], optional: ['targetWorktreeId', 'cursor'] },
  merge_queue_apply: { required: ['queueId', 'batchId', 'expectedBatchDigest', 'expectedTargetHead', 'expectedTargetState', 'idempotencyKey'], optional: ['approvedOutOfScopePaths', 'confirm'] },
  evidence_report_get: { required: ['batchId'], optional: [] },
  race_start: { required: ['spec'], optional: [] },
  race_schedule_list: { required: ['projectId'], optional: [] },
  race_schedule_upsert: { required: ['projectId', 'spec', 'daysMask', 'windowStartMin', 'windowEndMin', 'timeZone', 'refresh', 'budget'], optional: ['id'] },
  race_schedule_consent: { required: ['id', 'expectedDigest'], optional: [] },
  race_schedule_set_state: { required: ['id', 'state'], optional: [] },
  race_schedule_fires: { required: ['scheduleId'], optional: ['cursor'] },
  routing_suggestion_accept: { required: ['runId', 'slot', 'seat'], optional: [] },
  race_report_get: { required: ['runId'], optional: [] },
  race_weekly_get: { required: ['projectId'], optional: ['endMs'] },
  memory_candidates_list: { required: ['projectId'], optional: ['cursor'] },
  memory_candidate_resolve: { required: ['candidateId', 'scope', 'requestId'], optional: [] },
  memory_items_list: { required: ['projectId'], optional: ['state', 'cursor'] },
  memory_item_sync: { required: ['itemId'], optional: [] },
  memory_retire_suggestions: { required: ['projectId'], optional: [] },
  memory_item_retire: { required: ['itemId'], optional: [] },
};

/** 每个带参命令的样例请求（覆盖必填 + 可选字段）。 */
const SAMPLE_REQ: Partial<Record<CommandName, Record<string, unknown>>> = {
  app_mark_ready: { firstPaintMs: 120 },
  settings_update: { theme: 'light', sidebarCollapsed: true, drawerWidth: 480, debugDirectTarget: false,
    review: defaultReviewConfig(), routeMode: 'auto', routePins: {}, writeIsolation: 'write_lock' },
  project_register: { path: 'D:\\work\\repo', name: 'repo' },
  project_update: { id: 'p-1', name: 'repo', uiCollapsed: true, sortOrder: 2, remoteProjectId: null },
  project_unregister: { id: 'p-1' },
  project_files: { projectId: 'p-1', query: 'src', cursor: 'c-1', limit: LIMITS.projectFilesPageMax },
  session_list: { projectId: 'p-1', includeArchived: false },
  session_create: { projectId: 'p-1', title: '新会话' },
  session_update: { id: 's-1', title: '梳理 M1 IPC 契约', archived: false },
  session_detail: { sessionId: 's-1' },
  run_start: {
    sessionId: 's-1',
    prompt: '梳理 M1 IPC 契约',
    refs: ['docs/architecture.md'],
    target: { role: 'claude', alias: 'opus', effort: 'xhigh', node: 'remote-mac-a' },
  },
  run_cancel: { spanId: 'sp-1', reason: 'user' },
  transcript_page: { spanId: 'sp-1', afterSeq: 9, limit: TRANSCRIPT_PAGE_LIMIT },
  artifact_read: { projectId: 'p-1', relPath: 'docs/architecture.md', maxPreviewBytes: 1024 },
  aliases_preview: { role: 'claude', alias: 'opus', effort: 'xhigh', node: 'remote-mac-a' },
  cli_probe: { live: false, executables: ['ssh'] },
  consent_get: { scope: 'local_cli_scan' },
  consent_grant: { scope: 'local_cli_scan', granted: true, version: '2026-12.v1' },
  policy_update: { id: 'standard', rules: { placementRules: [] }, passthroughAllowlist: {} },
  driver_upsert: {
    spec: {
      version: 1,
      id: 'aider-custom',
      displayName: 'Aider',
      source: 'user',
      command: 'aider',
      probe: { versionArgs: ['--version'], listModelsArgs: null, authCheckArgs: null },
      invoke: {
        baseArgs: ['--yes'],
        promptDelivery: { mode: 'arg', flag: '--message' },
        effortDelivery: { flag: null, map: {} },
        outputParser: 'plain-text',
        capabilities: [],
      },
      profiles: { readOnlyArgs: ['--dry-run'], sandboxWriteArgs: [] },
      defaultModel: null,
      credentialPassthrough: { defaultStrip: ['*_API_KEY'], optionalAllowlist: [] },
      timeoutSec: 1800,
      maxConcurrent: 2,
    },
    enabled: true,
  },
  driver_delete: { id: 'aider-custom' },
  driver_probe: { id: 'aider-custom', live: false, model: null },
  preflight_check: {
    projectId: 'p-1',
    workflowId: 'builtin-layout-design',
    targets: [{ driverId: 'codex', modelId: 'codex-high', deviceId: 'local' }],
    executionMode: 'sandbox',
    writeIsolation: 'git_worktree',
  },
  workflow_get: { id: 'builtin-layout-design' },
  workflow_save: {
    template: {
      id: 'wf-review-pipeline',
      name: '评审流水线',
      description: '',
      builtin: false,
      dispatcher: { enabled: true, summaryModel: null, effort: null },
      nodes: [
        { id: 'design', label: '架构设计', kind: 'proposal', slot: 'planner', writePermission: 'read_only',
          promptTemplate: '设计', binding: null, x: 0, y: 0 },
        { id: 'report', label: '汇总输出', kind: 'summarize', slot: 'controller', writePermission: 'read_only',
          promptTemplate: '汇总', binding: null, x: 0, y: 150 },
      ],
      edges: [{ id: 'design-report', from: 'design', to: 'report', condition: null, label: null }],
      gates: [],
      isolation: { execution: 'sandbox', writeIsolation: 'write_lock' },
      updatedAt: 0,
    },
  },
  workflow_clone: { sourceId: 'builtin-layout-design', name: '我的流程' },
  workflow_delete: { id: 'wf-review-pipeline' },
  // M1-B05 / B06 / B09 / B14 新增命令：值逐字段符合 dto.rs（rev / attempt / round 为整数，mode 为 VerifyMode 枚举，
  // kind 为 ExeCapsProbeKind 唯一取值），satisfies 由编译期校验，不再使用占位字符串
  exe_caps_probe: {
    requestId: 'caps-req-0001', executableId: 'codex', deviceId: 'local', aliasId: 'gpt-codex', kind: 'probe:mcp',
  } satisfies ExeCapsProbeReq,
  slot_seats_set: {
    requestId: 'slot-seats-req-0001',
    expectedRevision: 0,
    slots: [{ slot: 'executor', seats: [{ executableId: 'codex', aliasId: 'gpt-codex', effort: 'high', deviceId: 'local' }] }],
  },
  seat_network_get: { seat: { executableId: 'codex', aliasId: 'gpt-codex', deviceId: 'local' } } satisfies SeatNetworkGetReq,
  seat_network_set: {
    requestId: 'net-req-0001', seat: { executableId: 'codex', aliasId: 'gpt-codex', deviceId: 'local' },
    level: 'allowlist', hosts: ['registry.npmjs.org'],
    confirm: { reason: 'network_access', digest: '0123456789abcdef'.repeat(4) },
  } satisfies SeatNetworkSetReq,
  verify_profile_get: { projectId: 'p-1', runId: 'run-1' } satisfies VerifyProfileGetReq,
  verify_profile_trust: { runId: 'run-1', decisionId: 'd-verify', rev: 3, requestId: 'trust-req-0001' } satisfies HarnessDecisionReq,
  card_verifications_list: { taskCardId: 'card-1', attempt: 1, round: 2 } satisfies CardVerificationsListReq,
  card_verify_override: {
    requestId: 'override-req-0001', runId: 'run-1', taskCardId: 'card-1', rev: 4, mode: 'advisory',
  } satisfies CardVerifyOverrideReq,
  harvest_findings_list: { cardWorktreeId: 'cw-run-1-card-1' } satisfies HarvestFindingsListReq,
  harvest_findings_accept: { runId: 'run-1', decisionId: 'd-harvest', rev: 5, requestId: 'harvest-req-0001' } satisfies HarnessDecisionReq,
  card_worktrees_list: { runId: 'run-1', taskCardId: 'card-1' } satisfies CardWorktreesListReq,
  remote_job_inspect: { transportId: 'ssh', req: { taskId: 'task-1' } },
  remote_job_diff: { transportId: 'linux-ssh', req: { taskId: 'task-2' } },
  remote_job_review: { transportId: 'ssh', req: { taskId: 'task-1', decision: 'approve', reason: 'ok', confirmed: true } },
  remote_job_merge: { transportId: 'ssh', req: { taskId: 'task-1', confirmed: true } },
  remote_job_discard: {
    transportId: 'ssh',
    req: { confirmed: true, targets: [{ projectId: 'p-1', refName: 'refs/heads/iso/1', remoteJobId: 'task-1' }] },
  },
  remote_job_cancel: { transportId: 'ssh', req: { spanId: 'sp-r' } },
  remote_route_preview: { transportId: 'ssh', req: { projectId: 'p-1', agent: 'claude', node: 'remote-mac-b' } },
  remote_iso_gc: { transportId: 'ssh', req: { dryRun: true, confirmLegacy: [] } },
  legacy_refs_preview: { projectId: 'p-1' },
  legacy_refs_cleanup: {
    projectId: 'p-1',
    targets: [{ id: 'ref-1', expectedSha: 'a'.repeat(40) }],
    confirm: { reason: 'legacy_ref_cleanup', digest: 'b'.repeat(64) },
  },
  device_add_ssh: {
    target: 'dev@mac-studio.local', port: 22, displayName: 'Studio', mode: 'asnode', skipProbe: false, os: 'macos', arch: 'aarch64',
  },
  device_pair_lan: { address: '192.168.1.88:49210', pairCode: '482915', fingerprint: 'ab'.repeat(32) },
  device_remove: { id: 'dev-ssh-1' },
  local_share_toggle: { enabled: true, address: '0.0.0.0:49210' },
  orch_triage_preview: { sessionId: 's-1', prompt: 'L1', refs: [] },
  orch_start: {
    workflowId: 'wf-review-pipeline', sessionId: 's-1', prompt: 'L1', refs: [], review: defaultReviewConfig(), mode: 'auto',
    pins: {}, execution: 'plan_only', writeIsolation: 'git_worktree',
  },
  orch_get: { runId: 'run-1' },
  orch_decide: { requestId: 'test-stop', runId: 'run-1', decisionId: 'd-1', rev: 1, choice: 'stop', options: {}, note: 'user' },
  orch_cancel: { runId: 'run-1', reason: 'user' },
  span_tool_events: { spanId: 'sp-1', cursor: 'c-1', limit: 20 },
  board_snapshot: { projectId: 'p-1', sessionId: 's-1', since: 0, limit: 20, onlyWaiting: true },
  sandbox_artifact_read: { runId: 'run-1', taskCardId: 'card-1', relPath: 'result.txt', attempt: 1, maxPreviewBytes: 10 },
  orch_interrupt: { runId: 'run-1', scope: 'subordinates_only' },
  audit_logs_query: { projectId: 'p-1', runId: 'run-1', subjectId: 'sp-1', actor: 'guard', action: 'interrupt_guard_triggered', limit: 50, offset: 0 },
  orch_export_bundle: { runId: 'run-1', outputPath: 'D:\\replays\\run-1.zip' },
  project_write_lock_status: { projectId: 'p-1' },
  project_worktree_list: { projectId: 'p-1' },
  approval_audit_list: { limit: 10, action: 'merge.apply' },
  project_worktree_discard: { worktreeId: 'run-1' },
  sandbox_merge_outputs: { runId: 'run-1', taskCardId: 'card-1', attempt: 1, targetWorktreeId: 'run-1', expectedOutputsDigest: 'a'.repeat(64), expectedTargetHead: 'NON_GIT', expectedTargetState: 'b'.repeat(64), idempotencyKey: 'example-key-0001', confirm: { reason: 'sandbox_merge', digest: 'c'.repeat(64) }, approvedOutOfScopePaths: [], allowRemerge: false },
  sandbox_merge_preview: { runId: 'run-1', taskCardId: 'card-1', attempt: 1, targetWorktreeId: 'run-1' },
  sandbox_merge_recover: { mergeId: 'merge-1', confirm: { reason: 'sandbox_merge', digest: 'c'.repeat(64) } },
  companion_gateway_set: { enabled: false },
  companion_settings_set: { tailnetWssEnabled: false, keepAwakePinned: false, relayEnabled: false, listenPort: null, relayKind: null, relayUrl: null },
  companion_pair_confirm: { pairingId: 'pair-1', sasMatches: true },
  companion_device_update: { deviceId: 'device-1', scopes: [], tierMax: 't0', grants: [], allowTaskDispatch: false, maxTaskBudgetTokens: 0 },
  companion_revoke: { deviceId: 'device-1' },
  merge_rollback: { mergeId: 'merge-1', expectedPostMergeState: 'b'.repeat(64), idempotencyKey: 'example-key-0002' },
  inbox_list: { segment: 'all' },
  cli_state_import: { driverId: 'codex', confirmed: true },
  trace_record_enabled_get: { projectId: 'p-1' },
  trace_record_enabled_set: { projectId: 'p-1', enabled: false },
  trace_inspect: { projectId: 'p-1', runId: 'run-1' },
  orch_wait_and_resume: { requestId: 'test-resume', runId: 'run-1' },
  run_events_page: { runId: 'run-1', afterSeq: 9, limit: 20 },
  eval_report_read: { reportId: 'report-1' },
  feature_setting_set: { key: 'evidence.report', value: { v: 1, enabled: false } },
  merge_queue_get: { projectId: 'p', targetWorktreeId: 'wt', cursor: 'batch:100' },
  merge_queue_apply: { queueId: 'queue', batchId: 'batch', expectedBatchDigest: 'a'.repeat(64), expectedTargetHead: 'b'.repeat(40), expectedTargetState: 'c'.repeat(64), idempotencyKey: 'example-key-0003', approvedOutOfScopePaths: [], confirm: { reason: 'sandbox_merge', digest: 'd'.repeat(64) } },
  evidence_report_get: { batchId: 'batch-1' },
  race_start: { spec: {} },
  race_schedule_list: { projectId: 'p' },
  race_schedule_upsert: { id: 'schedule', projectId: 'p', spec: {}, daysMask: 127, windowStartMin: 60, windowEndMin: 240, timeZone: 'UTC', refresh: [], budget: {} },
  race_schedule_consent: { id: 'schedule', expectedDigest: 'a'.repeat(64) },
  race_schedule_set_state: { id: 'schedule', state: 'paused' },
  race_schedule_fires: { scheduleId: 'schedule', cursor: '2026-05-01' },
  routing_suggestion_accept: { runId: 'run', slot: 'executor', seat: { executableId: 'tool', aliasId: 'next', deviceId: 'local' } },
  race_report_get: { runId: 'run-1' },
  race_weekly_get: { projectId: 'p', endMs: 604800001 },
  memory_candidates_list: { projectId: 'p', cursor: 'candidate-2' },
  memory_candidate_resolve: { candidateId: 'candidate-1', scope: 'dir', requestId: 'memory-request-1' },
  memory_items_list: { projectId: 'p', state: 'active', cursor: 'item-2' },
  memory_item_sync: { itemId: 'item-1' },
  memory_retire_suggestions: { projectId: 'p' },
  memory_item_retire: { itemId: 'item-1' },
};

/** src-tauri/src/ipc/events.rs 的 10 个事件常量（声明顺序）。 */
const BACKEND_EVENTS: readonly EventName[] = [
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
];

// Companion status is a separate IPC subscription, not a global store bridge event.
const GLOBAL_BRIDGE_EVENTS = BACKEND_EVENTS.filter((event) => event !== 'companion:status');

/** dto.rs / events.rs / error.rs 负载结构体的字段（camelCase）。 */
const SPAN_VIEW_FIELDS = [
  'id',
  'sessionId',
  'turnId',
  'parentSpanId',
  'role',
  'provider',
  'executable',
  'modelAlias',
  'cliModel',
  'effort',
  'execNode',
  'runner',
  'state',
  'queuedAt',
  'startedAt',
  'endedAt',
  'exitCode',
  'errorCode',
  'errorMessage',
  'finalText',
  'transcriptLines',
  'transcriptSha256',
  'parserCaps',
  'remoteJobId',
  'remoteState',
  'rev',
  'dispatchedAt',
  'usage',
  'step',
];
const SESSION_SUMMARY_FIELDS = [
  'id',
  'projectId',
  'title',
  'status',
  'updatedAt',
  'lastReplyPreview',
  'activeSpanCount',
  'lastErrorCode',
];
const CLI_STATUS_FIELDS = [
  'executable',
  'display',
  'resolvedPath',
  'programKind',
  'version',
  'state',
  'proxyEnv',
  'apiKeyEnvMasked',
  'runningSpans',
  'lastProbeAt',
  'detail',
  'localEnabled',
  'disabledReason',
];
const NODE_STATUS_FIELDS = [
  'id',
  'display',
  'runner',
  'enabled',
  'online',
  'agents',
  'providers',
  'runningSpans',
  'lastProbeAt',
  'detail',
];

/* ───────────────────────── fixtures ───────────────────────── */

const T0 = Date.UTC(2026, 10, 28, 6, 0, 0);
const SHA = 'ab'.repeat(32);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function camel(cmd: string): string {
  return cmd.replace(/_([a-z])/g, (_match, char: string) => char.toUpperCase());
}

function span(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'sp-1',
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'controller',
    provider: 'google',
    executable: 'agy',
    modelAlias: 'hydrogen',
    cliModel: 'gemini-4-hydrogen-low',
    effort: 'low',
    execNode: 'local',
    runner: 'local',
    state: 'running',
    queuedAt: T0,
    startedAt: T0 + 200,
    endedAt: null,
    exitCode: null,
    errorCode: null,
    errorMessage: null,
    finalText: null,
    transcriptLines: 1,
    transcriptSha256: null,
    parserCaps: { file: true, mcp: true, skill: false, usage: true, duration: true },
    remoteJobId: null,
    remoteState: null,
    rev: 1,
    dispatchedAt: null,
    usage: null,
    step: null,
    ...overrides,
  };
}

function orchestration(overrides: Partial<OrchestrationRunView> = {}): OrchestrationRunView {
  return {
    id: 'run-1', sessionId: 's-1', turnId: 't-1', projectId: 'p-1', state: 'planning', resumeState: null,
    mode: 'auto', execution: 'plan_only', writeIsolation: 'write_lock', triage: null, route: [], routeAdjustments: [], smdp: null,
    review: defaultReviewConfig(), aliasesRevision: 'rev-1',
    steps: [], taskCards: [], reviews: [], decisions: [], summarySpanId: null, replanCount: 0, queuedDecisionCount: 0, createdAt: T0,
    updatedAt: T0, endedAt: null, errorCode: null, errorMessage: null, rev: 1, ...overrides,
  };
}

/** 远端传输 runner 的 span：Claude · opus · xhigh @ remote-mac-a（ssh）。 */
function remoteSpan(overrides: Partial<SpanView> = {}): SpanView {
  return span({
    id: 'sp-r',
    role: 'claude',
    provider: 'anthropic',
    executable: 'claude',
    modelAlias: 'opus',
    cliModel: 'claude-opus-5-5',
    effort: 'xhigh',
    execNode: 'remote-mac-a',
    runner: 'ssh',
    parserCaps: { file: false, mcp: false, skill: false, usage: false, duration: true },
    ...overrides,
  });
}

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's-1',
    projectId: 'p-1',
    title: '新会话',
    status: 'idle',
    updatedAt: T0,
    lastReplyPreview: null,
    activeSpanCount: 0,
    lastErrorCode: null,
    ...overrides,
  };
}

function turn(spans: SpanView[], overrides: Partial<TurnView> = {}): TurnView {
  return {
    id: 't-1',
    seq: 1,
    userPrompt: '梳理 M1 IPC 契约',
    refs: [],
    createdAt: T0,
    replyText: null,
    spans,
    ...overrides,
  };
}

function detail(turns: TurnView[], session: SessionSummary = summary({ title: '梳理 M1 IPC 契约', status: 'running' })): SessionDetail {
  return { session, turns };
}

function cliRow(executable: string, overrides: Partial<CliStatus> = {}): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: `D:\\bin\\${executable}.exe`,
    programKind: 'exe',
    version: '1.0 (test)',
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T0,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...overrides,
  };
}

function nodeRow(id: string, overrides: Partial<NodeStatus> = {}): NodeStatus {
  return {
    id,
    display: id,
    runner: id === 'local' ? 'local' : 'ssh',
    enabled: true,
    online: true,
    agents: id === 'local' ? ['agy', 'codex'] : ['claude'],
    providers: id === 'local' ? ['google', 'openai'] : ['anthropic'],
    runningSpans: 0,
    lastProbeAt: T0,
    detail: null,
    ...overrides,
  };
}

const PROJECT: Project = {
  id: 'p-1',
  name: 'arrangement-studio',
  rootPath: 'D:\\work\\arrangement-studio',
  uiCollapsed: false,
  sortOrder: 0,
  createdAt: T0,
  remoteProjectId: 'arr-m1',
};

/* ───────────────────────── 内存后端（storage / runs 语义） ───────────────────────── */

const DB_SETTINGS: Settings = { theme: 'dark', sidebarCollapsed: false, drawerWidth: 396, debugDirectTarget: false };

const db = {
  detail: detail([]),
  transcripts: new Map<string, TranscriptLine[]>(),
  settings: { ...DB_SETTINGS },
};

function resetDb(): void {
  db.detail = detail([]);
  db.transcripts = new Map();
  db.settings = { ...DB_SETTINGS };
}

/** 追加原始行 seq ∈ [from, to]（seq 0 为启动审计 meta 行，与 runs/service.rs 一致）。 */
function appendLines(spanId: string, from: number, to: number): void {
  const list = db.transcripts.get(spanId) ?? [];
  for (let seq = from; seq <= to; seq += 1) {
    list.push({
      seq,
      stream: seq === 0 ? 'meta' : 'stdout',
      text: seq === 0 ? '{"argv":["agy"]}' : `{"type":"item.updated","n":${seq}}`,
      lossy: false,
      receivedAt: T0 + seq,
    });
  }
  db.transcripts.set(spanId, list);
}

/** storage.transcript_page：afterSeq 之后最多 limit 行；limit 必填且 ∈ 1..=TRANSCRIPT_PAGE_MAX（2000）。 */
function transcriptPage(raw: unknown): TranscriptPageRes {
  const req = raw as Partial<TranscriptPageReq>;
  const limit = req.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > LIMITS.transcriptPageMax) {
    throw { code: 'INVALID_ARGUMENT', message: `limit must be within 1..=${LIMITS.transcriptPageMax}`, retryable: false };
  }
  const after = req.afterSeq ?? -1;
  const rest = (db.transcripts.get(req.spanId ?? '') ?? []).filter((line) => line.seq > after);
  const lines = rest.slice(0, limit);
  return {
    lines: clone(lines),
    lastSeq: lines.length > 0 ? lines[lines.length - 1].seq : Math.max(after, 0),
    eof: rest.length <= limit,
  };
}

function installBackend(): void {
  tauri.handlers.set('session_detail', () => clone(db.detail));
  tauri.handlers.set('transcript_page', transcriptPage);
  tauri.handlers.set('settings_get', () => clone(db.settings));
  tauri.handlers.set('settings_update', (raw) => {
    db.settings = { ...db.settings, ...(raw as SettingsUpdateReq) };
    return clone(db.settings);
  });
}

/* ───────────────────────── 工具 ───────────────────────── */

function setTauriRuntime(present: boolean): void {
  if (present) {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true, writable: true });
  } else {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
  }
}

/** 等待事件的后端监听建立（每个事件恰好一个）。 */
async function attached(...events: readonly string[]): Promise<void> {
  await waitFor(() => {
    for (const event of events) expect(tauri.listeners.get(event)?.size ?? 0).toBe(1);
  }, WAIT);
}

/** 按 AppShell 的方式挂载全局事件桥（9 个事件只订阅一次）。 */
async function mountBridge(handlers?: GlobalEventHandlers): Promise<void> {
  renderHook(() => useGlobalEventBridge(true, handlers));
  await attached(...GLOBAL_BRIDGE_EVENTS);
  expect(tauri.listeners.get('companion:status')?.size ?? 0).toBe(0);
}

function pageCalls(): TranscriptPageReq[] {
  return tauri.invoke.mock.calls
    .filter(([cmd]) => cmd === 'transcript_page')
    .map(([, args]) => args?.req as TranscriptPageReq);
}

function cacheSeqs(spanId: string): number[] {
  return (useChatStore.getState().transcripts[spanId]?.lines ?? []).map((line) => line.seq);
}

function backendSeqs(spanId: string): number[] {
  return (db.transcripts.get(spanId) ?? []).map((line) => line.seq);
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeAll(() => {
  setTauriRuntime(true);
});

afterAll(() => {
  setTauriRuntime(false);
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('VITE_IPC_MOCK', ''); // 走真实 Tauri 适配（client.ts 的 tauri 分支）
  window.history.replaceState(null, '', '/');
  window.localStorage.clear();
  tauri.listeners.clear();
  tauri.handlers.clear();
  resetIpcBackend();
  resetEventHub();
  resetChatStore();
  resetBoardStore();
  resetOrchestrationStore();
  resetReviewStore();
  useProjectWriteLockStore.setState({ owners: {} });
  resetWorkspaceStore();
  resetCliStatusStore();
  resetAliasesStore();
  resetComposerStore();
  resetUiStore();
  resetSettingsJournalStartup();
  useToastStore.getState().clear();
  resetDb();
  installBackend();
});

afterEach(() => {
  cleanup();
  resetBoardStore();
  resetEventHub();
  resetChatStore();
  resetComposerStore();
  resetSettingsJournalStartup();
});

/* ───────────────────────── 1. 原生命令 ───────────────────────── */

describe('123 个原生 IPC 命令与 src-tauri commands/*.rs 对齐', () => {
  it('注册名称与顺序一致，原生命令与 ipc 封装一一对应', () => {
    expect(BACKEND_COMMANDS).toHaveLength(123);
    expect([...COMMANDS]).toEqual(BACKEND_COMMANDS.map(([name]) => name));
    expect(Object.keys(ipc).sort()).toEqual(COMMANDS.map(camel).sort());
    expect(BACKEND_COMMANDS.filter(([, args]) => args === true)).toHaveLength(96);
    expect(BACKEND_COMMANDS.filter(([, args]) => args === 'raw')).toHaveLength(7);
    expect([...COMMANDS.slice(34, 36)]).toEqual([...SEAT_NETWORK_COMMANDS]);
    expect([...COMMANDS.slice(37, 42)]).toEqual([...WORKFLOW_COMMANDS]);
    expect([...COMMANDS.slice(49, 58)]).toEqual([...REMOTE_PLUGIN_COMMANDS]);
    expect([...COMMANDS.slice(58, 60)]).toEqual([...LEGACY_REFS_COMMANDS]);
    expect([...COMMANDS.slice(60, 66)]).toEqual([...DEVICE_COMMANDS]);
    expect(COMMANDS.indexOf('slot_seats_get')).toBe(COMMANDS.indexOf('exe_caps_probe') + 1);
    const slotSeats = readFileSync('src-tauri/src/ipc/commands/slot_seats.rs', 'utf8');
    expect(slotSeats).toMatch(/pub async fn slot_seats_get\(state: State/);
    expect(slotSeats).toMatch(/pub async fn slot_seats_set\(\s*req: SlotSeatsSetReq,\s*state: State/);
    expect(COMMANDS.indexOf('plugin_list')).toBe(COMMANDS.indexOf('card_worktrees_list') + 1);
    expect(COMMANDS.indexOf('verify_profile_get')).toBe(COMMANDS.indexOf('workflow_delete') + 1);
    expect(COMMANDS.indexOf('exe_caps_list')).toBe(COMMANDS.indexOf('driver_probe') + 1);
    expect(COMMANDS.indexOf('legacy_refs_preview')).toBe(COMMANDS.indexOf('remote_iso_gc') + 1);
    expect(COMMANDS.indexOf('device_list')).toBe(COMMANDS.indexOf('legacy_refs_cleanup') + 1);
    expect(COMMANDS.indexOf('node_status')).toBe(COMMANDS.indexOf('local_share_toggle') + 1);
    // commands/devices.rs：带参命令的形参名均为 `req`（Tauri 参数键 req），与 { req } 包装一致
    const devices = readFileSync('src-tauri/src/ipc/commands/devices.rs', 'utf8');
    for (const cmd of DEVICE_COMMANDS) {
      const hasReq = BACKEND_COMMANDS.find(([name]) => name === cmd)?.[1] === true;
      const signature = new RegExp(`pub async fn ${cmd}\\(\\s*req: \\w+Req,`);
      if (hasReq) expect(devices).toMatch(signature);
      else expect(devices).toMatch(new RegExp(`pub async fn ${cmd}\\(state: State`));
    }

    // 逐字核对 lib.rs 的注册顺序，以及 remote_jobs.rs 中中立命令的 `transport_id: String` 形参
    const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');
    const table = lib.split('generate_handler![')[1].split(']')[0];
    const rustCommands = [...table.matchAll(/commands::\w+::(\w+),/g)].map((match) => match[1]);
    const remote = readFileSync('src-tauri/src/ipc/commands/remote_jobs.rs', 'utf8');
    expect(remote).toMatch(/pub async fn \$neutral\(\s*transport_id: String,\s*req: \$request,/);
    expect(remote).toMatch(/pub async fn remote_job_cancel\(\s*transport_id: String,\s*req: RemoteJobCancelReq,/);
    const neutral = [...remote.matchAll(/remote_command!\(\s*(\w+),/g)].map((match) => match[1]);
    expect(neutral.sort()).toEqual(
      REMOTE_PLUGIN_COMMANDS.filter((cmd) => cmd.startsWith('remote_') && cmd !== 'remote_job_cancel').sort(),
    );

    const cli = readFileSync('src-tauri/src/ipc/commands/cli.rs', 'utf8');
    expect(cli).toMatch(/pub async fn cli_state_import\(\s*driver_id: String,\s*confirmed: bool,\s*state: State/);
    const settings = readFileSync('src-tauri/src/ipc/commands/settings.rs', 'utf8');
    expect(settings).toMatch(/pub async fn trace_record_enabled_get\(\s*project_id: String,\s*recorder: State/);
    expect(settings).toMatch(/pub async fn trace_record_enabled_set\(\s*project_id: String,\s*enabled: bool,\s*recorder: State/);
    expect(settings).toMatch(/pub async fn trace_inspect\(\s*project_id: String,\s*run_id: String,\s*recorder: State/);
    expect(settings).toMatch(/pub async fn feature_setting_set\(\s*key: String,\s*value: Value,\s*state: State/);
    const orchestration = readFileSync('src-tauri/src/ipc/commands/orchestration.rs', 'utf8');
    expect(orchestration).toMatch(/pub async fn orch_wait_and_resume\(\s*req: OrchWaitAndResumeReq,\s*state: State/);
    expect(orchestration).toMatch(/pub async fn run_events_page\(\s*req: RunEventsPageReq,\s*state: State/);
    const evaluation = readFileSync('src-tauri/src/ipc/commands/eval.rs', 'utf8');
    expect(evaluation).toMatch(/pub async fn eval_report_read\(\s*req: EvalReportReadReq,\s*state: State/);
    // V1.2 BE-N5：seat_network_get 的形参为 `seat`（客户端直传顶层 { seat }），seat_network_set 为标准 `req`
    const seatNetwork = readFileSync('src-tauri/src/ipc/commands/seat_network.rs', 'utf8');
    expect(seatNetwork).toMatch(/pub async fn seat_network_get\(\s*seat: SeatRef,\s*state: State/);
    expect(seatNetwork).toMatch(/pub async fn seat_network_set\(\s*req: SeatNetworkSetReq,\s*state: State/);
    const seatNetworkAt = rustCommands.indexOf('seat_network_get');
    expect(rustCommands.slice(seatNetworkAt, seatNetworkAt + 2)).toEqual([...SEAT_NETWORK_COMMANDS]);
    expect(rustCommands.indexOf('preflight_check')).toBe(seatNetworkAt + 2);
    // 逐字全表比对放在最后：其余契约核对不受尚未镜像的 Rust 命令影响
    expect(rustCommands).toEqual([...COMMANDS]);
  });

  it('remote_* 使用顶层 { transportId, req }，已退役的兼容入口不调用 Tauri', async () => {
    tauri.handlers.set('remote_job_cancel', () => null);
    tauri.handlers.set('plugin_list', () => [
      { id: 'ssh-transport', name: 'SSH transport', state: 'not-installed', transports: ['ssh'],
        capabilities: { invoke: false, abort: false, remoteJobs: [] }, detail: null },
    ]);
    await ipc.remoteJobCancel({ transportId: 'linux-ssh', req: { spanId: 'sp-r' } });
    expect(tauri.invoke).toHaveBeenLastCalledWith('remote_job_cancel', { transportId: 'linux-ssh', req: { spanId: 'sp-r' } });
    // 旧的远端迁移入口已从客户端彻底移除（123 个原生命令之外不再暴露任何封装）
    expect(Object.keys(ipc).filter((name) => /^bridge/i.test(name))).toEqual([]);
    expect(Object.keys(ipc)).toHaveLength(123);
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    await expect(ipc.pluginList()).resolves.toMatchObject([{ state: 'not-installed' }]);
    expect(tauri.invoke).toHaveBeenLastCalledWith('plugin_list', undefined);
  });

  it('workflow_* 与 orch_start.workflowId：参数以 { req } 原样透传，内置模板请求省略 workflowId', async () => {
    const saved = SAMPLE_REQ.workflow_save?.template;
    tauri.handlers.set('workflow_list', () => [saved]);
    tauri.handlers.set('workflow_clone', (raw) => ({ ...(saved as object), id: 'wf-clone', name: (raw as { name: string }).name }));
    tauri.handlers.set('workflow_delete', () => null);
    await expect(ipc.workflowList()).resolves.toEqual([saved]);
    expect(tauri.invoke).toHaveBeenLastCalledWith('workflow_list', undefined);
    await ipc.workflowClone({ sourceId: 'builtin-layout-design', name: '我的流程' });
    expect(tauri.invoke).toHaveBeenLastCalledWith('workflow_clone', { req: { sourceId: 'builtin-layout-design', name: '我的流程' } });
    await ipc.workflowDelete({ id: 'wf-clone' });
    expect(tauri.invoke).toHaveBeenLastCalledWith('workflow_delete', { req: { id: 'wf-clone' } });

    const requests: unknown[] = [];
    tauri.handlers.set('orch_start', (request) => {
      requests.push(request);
      return { runId: 'run-wf', turnId: 't-wf' };
    });
    tauri.handlers.set('orch_get', () => orchestration({ id: 'run-wf', turnId: 't-wf', workflowId: 'wf-review-pipeline' }));
    const base = { sessionId: 's-1', prompt: 'Plan', refs: [], mode: 'auto', pins: {}, execution: 'plan_only' } satisfies OrchStartReq;
    await useOrchestrationStore.getState().start({ ...base, workflowId: 'wf-review-pipeline' });
    await useOrchestrationStore.getState().start(base);
    expect((requests[0] as OrchStartReq).workflowId).toBe('wf-review-pipeline');
    expect(Object.keys(requests[1] as object)).not.toContain('workflowId');
    expect(useOrchestrationStore.getState().runs['run-wf']?.workflowId).toBe('wf-review-pipeline');
  });

  it('参数包装：按 Rust 签名传 { req }、{ transportId, req }、顶层参数或不传 args；请求键名与必填字段匹配', async () => {
    const methods = ipc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    // The trace client methods take positional arguments, unlike cliStateImport.
    const positionalKeys: Partial<Record<CommandName, readonly string[]>> = {
      trace_record_enabled_get: ['projectId'],
      trace_record_enabled_set: ['projectId', 'enabled'],
      trace_inspect: ['projectId', 'runId'],
      // ipc.seatNetworkGet(seat)：客户端以位置参数接收席位，按 Rust 形参包装为顶层 { seat }
      seat_network_get: ['seat'],
    };
    for (const [cmd, argKind] of BACKEND_COMMANDS) {
      tauri.handlers.set(cmd, () => ({ echo: cmd }));
      tauri.invoke.mockClear();
      const req = SAMPLE_REQ[cmd];
      expect(req !== undefined, cmd).toBe(argKind !== false);
      const method = methods[camel(cmd)];
      const positions = positionalKeys[cmd];
      const callArgs = req === undefined ? [] : positions ? positions.map((key) => req[key]) : [req];
      const res = await method(...callArgs);
      expect(res).toEqual({ echo: cmd });
      expect(tauri.invoke).toHaveBeenCalledTimes(1);
      const [name, args] = tauri.invoke.mock.calls[0];
      expect(name).toBe(cmd);
      if (req === undefined) {
        expect(args).toBeUndefined();
        continue;
      }
      let inner: unknown;
      if (argKind === 'raw') {
        expect(args, cmd).toStrictEqual(req);
        inner = args;
      } else if (cmd.startsWith('remote_')) {
        // Rust：(transport_id: String, req: T) → Tauri 参数键 transportId + req（顶层，不再包一层 req）
        expect(Object.keys(args ?? {})).toEqual(['transportId', 'req']);
        expect(args).toStrictEqual(req);
        expect(typeof args?.transportId).toBe('string');
        inner = args?.req;
      } else {
        expect(Object.keys(args ?? {})).toEqual(['req']);
        expect(args?.req).toStrictEqual(req);
        inner = args?.req;
      }
      const shape = REQ_FIELDS[cmd];
      if (!shape) throw new Error(`Missing request shape for ${cmd}`);
      const keys = Object.keys(inner as object);
      for (const key of shape.required) expect(keys, cmd).toContain(key);
      for (const key of keys) expect([...shape.required, ...shape.optional], cmd).toContain(key);
    }
    // limit 必填（G0 R3）：transcript_page / project_files
    expect(REQ_FIELDS.transcript_page?.required).toContain('limit');
    expect(REQ_FIELDS.project_files?.required).toContain('limit');
    expect(REQ_FIELDS.run_events_page?.required).toContain('limit');
    await ipc.evalReportRead({});
    expect(tauri.invoke).toHaveBeenLastCalledWith('eval_report_read', { req: {} });
  });

  it('失败：Rust AppError 序列化形状 / JSON 字符串 → AppError（后端错误码）；无 Tauri 运行时 → CLIENT_IPC_UNAVAILABLE', async () => {
    tauri.handlers.set('remote_job_cancel', () => {
      throw { code: 'RUN_NOT_ACTIVE', message: 'Span has no cancellable remote task', retryable: false };
    });
    const error: unknown = await ipc.remoteJobCancel({ transportId: 'linux-ssh', req: { spanId: 'sp-r' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'RUN_NOT_ACTIVE', origin: 'backend', retryable: false });

    tauri.handlers.set('run_cancel', () => {
      throw JSON.stringify({ code: 'NOT_FOUND', message: 'Span not found', retryable: false });
    });
    await expect(ipc.runCancel({ spanId: 'missing' })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    setTauriRuntime(false);
    try {
      await expect(ipc.appInfo()).rejects.toMatchObject({ code: 'CLIENT_IPC_UNAVAILABLE' });
    } finally {
      setTauriRuntime(true);
    }
  });
});

/* ───────────────────────── 2. 10 个事件 ───────────────────────── */

describe('10 个事件与 src-tauri events.rs 对齐', () => {
  it('名称 = events.rs 常量；信封 { v: 1, ts, data } 解包后负载字段 = dto.rs / events.rs 结构体字段', async () => {
    expect([...EVENTS]).toEqual([...BACKEND_EVENTS]);
    // src-tauri/src/ipc/events.rs re-exports these arr-kernel constants.
    const rustEvents = readFileSync('crates/arr-kernel/src/ipc/events.rs', 'utf8');
    expect([...rustEvents.matchAll(/^pub const \w+: &str = "([^"]+)";/gm)].map((match) => match[1])).toEqual([...BACKEND_EVENTS]);

    const agent: AgentEventPayload = {
      spanId: 'sp-r',
      sourceSeq: 3,
      event: { kind: 'remoteJob', taskId: 'task:42', state: 'running' },
    };
    const tick: TranscriptTickPayload = { spanId: 'sp-1', lastSeq: 9, lines: 10 };
    const reloaded: AliasesReloadedPayload = { ok: true, revision: 'rev-2', issues: [] };
    const appError: AppErrorPayload = { code: 'REMOTE_UNAVAILABLE', message: 'Remote transport is unavailable', retryable: false };
    const companion: CompanionStatus = {
      gatewayEnabled: false,
      tailnetWssEnabled: false,
      keepAwakePinned: false,
      listenPort: null,
      relayEnabled: false,
      relayKind: null,
      relayUrl: null,
      relayConsentedAt: null,
      vapidPublicKey: null,
      lanAvailable: false,
      tailnetAvailable: false,
      relayConnected: false,
      keepAwakeReason: null,
      sessionCount: 0,
      pendingCount: 0,
      pairing: null,
      pairedDeviceCount: 0,
    };
    const samples: Record<EventName, { data: unknown; fields: readonly string[] }> = {
      'run:span': { data: span(), fields: SPAN_VIEW_FIELDS },
      'run:agent-event': { data: agent, fields: ['spanId', 'sourceSeq', 'event'] },
      'run:transcript-tick': { data: tick, fields: ['spanId', 'lastSeq', 'lines'] },
      'session:changed': { data: summary(), fields: SESSION_SUMMARY_FIELDS },
      'aliases:reloaded': { data: reloaded, fields: ['ok', 'revision', 'issues'] },
      'cli:status': { data: [cliRow('agy')], fields: CLI_STATUS_FIELDS },
      // error.rs：detail 为 None 时 skip_serializing
      'app:error': { data: appError, fields: ['code', 'message', 'retryable'] },
      'node:status': { data: [nodeRow('remote-mac-a')], fields: NODE_STATUS_FIELDS },
      'orch:run': { data: orchestration(), fields: [
        'id', 'sessionId', 'turnId', 'projectId', 'state', 'resumeState', 'mode', 'execution', 'writeIsolation', 'triage', 'route', 'routeAdjustments', 'smdp',
        // dto.rs OrchestrationRunView 的必填字段（声明顺序）；workflowId / workflowTemplate / isolation / smdp /
        // verifyProfileId 为 Option + skip_serializing_if，本夹具不下发
        'review', 'aliasesRevision', 'steps', 'taskCards', 'reviews', 'decisions', 'queuedDecisionCount', 'summarySpanId',
        'replanCount', 'createdAt', 'updatedAt', 'endedAt', 'errorCode', 'errorMessage', 'rev',
      ] },
      'companion:status': { data: companion, fields: [
        'gatewayEnabled', 'tailnetWssEnabled', 'keepAwakePinned', 'listenPort', 'relayEnabled', 'relayKind', 'relayUrl',
        'relayConsentedAt', 'vapidPublicKey', 'lanAvailable', 'tailnetAvailable', 'relayConnected', 'keepAwakeReason',
        'sessionCount', 'pendingCount', 'pairing', 'pairedDeviceCount',
      ] },
    };

    const received = new Map<EventName, { data: unknown; meta: IpcEventMeta }>();
    const stops = EVENTS.map((event) => subscribe(event, (data, meta) => received.set(event, { data, meta })));
    await attached(...EVENTS);

    const ts = T0 + 42;
    for (const event of EVENTS) {
      const sample = samples[event];
      tauri.emit(event, sample.data, ts);
      const got = received.get(event);
      expect(got?.data).toEqual(sample.data);
      expect(got?.meta).toEqual({ event, v: 1, ts });
      const item: unknown = Array.isArray(got?.data) ? (got?.data as unknown[])[0] : got?.data;
      expect(Object.keys(item as object).sort()).toEqual([...sample.fields].sort());
    }
    for (const stop of stops) stop();
  });

  it('orch:run 只接受更大的 rev；只用已接受的编排包与 span 事件标记看板', async () => {
    const markDirty = vi.spyOn(useBoardStore.getState(), 'markDirty');
    await mountBridge();
    try {
      const current = orchestration({ rev: 7, state: 'execution' });
      tauri.emit('orch:run', current);
      tauri.emit('orch:run', orchestration({ rev: 7, state: 'failed' }));
      tauri.emit('orch:run', orchestration({ rev: 6 }));
      tauri.emit('orch:run', orchestration({ rev: 3, state: 'completed' }));
      expect(useOrchestrationStore.getState().runs[current.id]).toEqual(current);
      expect(useOrchestrationStore.getState().byTurn[current.turnId]).toBe(current.id);
      expect(markDirty).toHaveBeenCalledTimes(1);
      tauri.emit('run:span', span());
      expect(markDirty).toHaveBeenCalledTimes(2);
      tauri.emit('orch:run', orchestration({ rev: 8, state: 'cancelled', endedAt: T0 }));
      expect(useOrchestrationStore.getState().activeRunForSession('s-1')).toBeNull();
    } finally {
      markDirty.mockRestore();
    }
  });

  it('reads the write owner when a sandbox run starts and when its terminal event arrives', async () => {
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    let owner: string | null = 'run-1';
    tauri.handlers.set('project_write_lock_status', () => ({ projectId: 'p-1', activeRunId: owner }));
    await mountBridge();
    tauri.emit('orch:run', orchestration({ execution: 'sandbox', state: 'execution' }));
    await waitFor(() => expect(useProjectWriteLockStore.getState().owners['p-1']).toBe('run-1'));
    owner = null;
    tauri.emit('orch:run', orchestration({ execution: 'sandbox', state: 'completed', rev: 2, endedAt: T0 }));
    await waitFor(() => expect(useProjectWriteLockStore.getState().owners['p-1']).toBeNull());
    expect(tauri.invoke.mock.calls.filter(([command]) => command === 'project_write_lock_status')).toHaveLength(2);
  });

  it('orchestration actions use the shared review snapshot and reconcile command responses against newer events', async () => {
    const review = { ...defaultReviewConfig(), master: false };
    hydrateReview(review);
    const store = useOrchestrationStore.getState();
    const req = { sessionId: 's-1', prompt: 'Plan', refs: [], mode: 'auto', pins: {}, execution: 'plan_only' } satisfies OrchStartReq;
    tauri.handlers.set('orch_triage_preview', () => ({
      route: [], issues: [],
      triage: { level: 'L1', scoreX10: 20, band: 'clear', reasons: [], llmReviewed: false, llmSpanId: null },
    }));
    expect(await store.preview({ sessionId: req.sessionId, prompt: req.prompt, refs: [] }))
      .toMatchObject({ triage: { level: 'L1', llmReviewed: false } });
    expect(useOrchestrationStore.getState().runs).toEqual({});

    let dbRun = orchestration({ review });
    tauri.handlers.set('orch_start', (request) => {
      expect(request).toEqual({ ...req, review, writeIsolation: 'write_lock' });
      return { runId: dbRun.id, turnId: dbRun.turnId };
    });
    tauri.handlers.set('orch_get', () => dbRun);
    const started = await store.start(req);
    // start() 返回 null 表示放置规则要求确认（待用户确认）；本例没有放置规则，必须直接启动
    if (started === null) throw new Error('orch_start unexpectedly waited for placement confirmation');
    expect(started).toEqual({ runId: dbRun.id, turnId: dbRun.turnId });
    expect(store.activeRunForSession('s-1')).toEqual(dbRun);

    await mountBridge();
    tauri.handlers.set('orch_decide', () => {
      dbRun = orchestration({ rev: 3, state: 'reporting' });
      tauri.emit('orch:run', dbRun);
      return orchestration({ rev: 2, state: 'execution' });
    });
    const decision = { requestId: 'test-accept', runId: started.runId, decisionId: 'd-1', rev: 1, choice: 'accept_current' } as const;
    expect(await store.decide(decision)).toEqual(dbRun);
    tauri.handlers.set('orch_decide', () => {
      dbRun = orchestration({ rev: 4, state: 'reporting' });
      throw { code: 'DECISION_STALE', message: 'Refresh', retryable: false };
    });
    await expect(store.decide(decision)).rejects.toMatchObject({ code: 'DECISION_STALE' });
    expect(store.activeRunForSession('s-1')?.rev).toBe(4);

    tauri.handlers.set('orch_cancel', () => {
      dbRun = orchestration({ rev: 5, state: 'cancelled', endedAt: T0 });
    });
    await store.cancel({ runId: started.runId });
    expect(store.activeRunForSession('s-1')).toBeNull();
    expect(useOrchestrationStore.getState().runs[started.runId]).toEqual(dbRun);
  });

  it('信封边界：v ≠ 1 丢弃、平铺 { v: 1, ts, ...fields } 兼容；同一事件多订阅者只建立一个后端监听且收到同一负载对象', async () => {
    expect(unwrapEnvelope({ v: 2, ts: 1, data: {} })).toBeNull();
    expect(unwrapEnvelope({ v: 1, ts: 5, spanId: 'sp-1', lastSeq: 3, lines: 4 })).toEqual({
      v: 1,
      ts: 5,
      data: { spanId: 'sp-1', lastSeq: 3, lines: 4 },
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = subscribe('run:transcript-tick', first);
    const stopSecond = subscribe('run:transcript-tick', second);
    await attached('run:transcript-tick');
    expect(tauri.listen.mock.calls.filter(([event]) => event === 'run:transcript-tick')).toHaveLength(1);

    tauri.emitRaw('run:transcript-tick', { v: 2, ts: T0, data: { spanId: 'sp-1', lastSeq: 1, lines: 2 } });
    expect(first).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();

    tauri.emit('run:transcript-tick', { spanId: 'sp-1', lastSeq: 1, lines: 2 });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(first.mock.calls[0][0]).toBe(second.mock.calls[0][0]); // store 按对象身份去重的前提

    stopFirst();
    stopSecond();
    expect(tauri.listeners.get('run:transcript-tick')?.size ?? 0).toBe(0);
  });
});

/* ───────────────────────── 3. 联调场景（FA-08） ───────────────────────── */

describe('FE-09 · 快照与增量事件的乱序 / 重复 / 缺口合并（FA-08）', () => {
  it('run:span 按 rev 单调合并：乱序 / 重复事件丢弃，较旧的快照不回退，较新的快照覆盖，最终与后端快照一致', async () => {
    db.detail = detail([turn([span({ rev: 2, state: 'queued', startedAt: null })])]);
    await mountBridge();
    await useChatStore.getState().open('s-1');
    const current = (): SpanView => useChatStore.getState().turns[0].spans[0];
    expect(current()).toMatchObject({ rev: 2, state: 'queued' });

    tauri.emit('run:span', span({ rev: 4, state: 'running' }));
    tauri.emit('run:span', span({ rev: 3, state: 'queued', startedAt: null })); // 乱序到达的旧版本
    tauri.emit('run:span', span({ rev: 4, state: 'failed' })); // 重复 rev
    expect(current()).toMatchObject({ rev: 4, state: 'running' });

    // 读库早于事件（快照较旧）：不回退
    db.detail = detail([turn([span({ rev: 3, state: 'running' })])]);
    await useChatStore.getState().refresh();
    expect(current()).toMatchObject({ rev: 4, state: 'running' });

    // 快照较新（含终态与归档原始流 SHA-256）：覆盖，并同步 turn.replyText
    const done = span({
      rev: 6,
      state: 'done',
      endedAt: T0 + 9000,
      exitCode: 0,
      finalText: '完成',
      transcriptLines: 12,
      transcriptSha256: SHA,
    });
    db.detail = detail([turn([done], { replyText: '完成' })]);
    await useChatStore.getState().refresh();
    expect(current()).toEqual(done);

    tauri.emit('run:span', span({ rev: 5, state: 'running' })); // 快照之后才到达的旧事件
    expect(useChatStore.getState().turns).toEqual(db.detail.turns);
  });

  it('run:agent-event：重放与更小的 sourceSeq 被丢弃；同一原始行派生的多条事件（共享 sourceSeq）全部应用；多订阅者同一负载只应用一次', async () => {
    await mountBridge();
    const live = () => useChatStore.getState().live['sp-1'];

    const delta: AgentEventPayload = { spanId: 'sp-1', sourceSeq: 3, event: { kind: 'textDelta', text: 'Hel' } };
    tauri.emit('run:agent-event', delta);
    tauri.emit('run:agent-event', delta); // 重放（新对象，同 sourceSeq + 同指纹）
    expect(live().text).toBe('Hel');

    // pump.rs：usage 与 parser.finish() 的 result 可共享同一个 sourceSeq
    tauri.emit('run:agent-event', { spanId: 'sp-1', sourceSeq: 5, event: { kind: 'usage', input: 1820, output: 214, cached: null } });
    tauri.emit('run:agent-event', {
      spanId: 'sp-1',
      sourceSeq: 5,
      event: { kind: 'result', finalText: null, isError: false, durationMs: 8400 },
    });
    expect(live()).toMatchObject({
      usage: { input: 1820, output: 214, cached: null },
      resultDurationMs: 8400,
      lastSourceSeq: 5,
    });

    tauri.emit('run:agent-event', { spanId: 'sp-1', sourceSeq: 4, event: { kind: 'textDelta', text: '过期' } });
    expect(live().text).toBe('Hel');

    // 遗留的组件级订阅 + 全局桥：events.ts 把同一负载对象投递给两者，store 只应用一次
    const stop = subscribe('run:agent-event', (payload) => useChatStore.getState().applyAgentEvent(payload));
    tauri.emit('run:agent-event', { spanId: 'sp-1', sourceSeq: 6, event: { kind: 'textDelta', text: 'lo' } });
    expect(live().text).toBe('Hello');
    stop();
  });

  it('缺口补洞：tick.lastSeq / agent-event.sourceSeq 超过本地缓存 → transcript_page（limit 必填 ≤ 2000）以 afterSeq 续读至与后端一致；面板关闭不请求，重新打开补齐', async () => {
    appendLines('sp-1', 0, 2);
    db.detail = detail([turn([span({ transcriptLines: 3, rev: 2 })])]);
    await mountBridge();
    await useChatStore.getState().open('s-1');

    // 打开原始流面板：读取第一页（不带 afterSeq）
    let unwatch = useChatStore.getState().watchTranscript('sp-1');
    await waitFor(() => expect(cacheSeqs('sp-1')).toEqual(backendSeqs('sp-1')), WAIT);
    expect(pageCalls()).toEqual([{ spanId: 'sp-1', limit: TRANSCRIPT_PAGE_LIMIT }]);

    // run:transcript-tick 报告新行 → afterSeq 续读
    appendLines('sp-1', 3, 9);
    tauri.emit('run:transcript-tick', { spanId: 'sp-1', lastSeq: 9, lines: 10 });
    await waitFor(() => expect(cacheSeqs('sp-1')).toEqual(backendSeqs('sp-1')), WAIT);
    expect(pageCalls()[1]).toEqual({ spanId: 'sp-1', afterSeq: 2, limit: TRANSCRIPT_PAGE_LIMIT });

    // tick 丢失：只有 agent-event 的 sourceSeq 暴露出 1,201 行缺口 → 连续多页续读
    appendLines('sp-1', 10, 1210);
    tauri.emit('run:agent-event', { spanId: 'sp-1', sourceSeq: 1210, event: { kind: 'message', text: '阶段汇报' } });
    await waitFor(() => expect(cacheSeqs('sp-1')).toEqual(backendSeqs('sp-1')), WAIT);
    expect(pageCalls().slice(2).map((req) => req.afterSeq)).toEqual([9, 509, 1009]);

    // 面板关闭：后续 tick / run:span 不触发任何请求
    unwatch();
    appendLines('sp-1', 1211, 1220);
    const before = pageCalls().length;
    tauri.emit('run:transcript-tick', { spanId: 'sp-1', lastSeq: 1220, lines: 1221 });
    const finished = span({
      rev: 9,
      state: 'done',
      endedAt: T0 + 60_000,
      exitCode: 0,
      finalText: '完成',
      transcriptLines: 1221,
      transcriptSha256: SHA,
    });
    tauri.emit('run:span', finished);
    await settle();
    expect(pageCalls()).toHaveLength(before);

    // 重新打开面板：本地缓存落后于 span.transcriptLines → 续读补齐，最终与后端逐行一致
    unwatch = useChatStore.getState().watchTranscript('sp-1');
    await waitFor(() => expect(cacheSeqs('sp-1')).toEqual(backendSeqs('sp-1')), WAIT);
    expect(useChatStore.getState().transcripts['sp-1']).toMatchObject({ status: 'ready', eof: true, lastSeq: 1220 });
    expect(useChatStore.getState().transcripts['sp-1'].lines).toEqual(db.transcripts.get('sp-1'));
    expect(useChatStore.getState().turns[0].spans[0]).toEqual(finished);
    unwatch();

    for (const req of pageCalls()) {
      expect(Number.isInteger(req.limit)).toBe(true);
      expect(req.limit).toBeGreaterThanOrEqual(1);
      expect(req.limit).toBeLessThanOrEqual(LIMITS.transcriptPageMax);
    }
  });
});

describe('FE-09 · 远端 remoteJobId 中途到达（远端传输 runner）', () => {
  it('Queued / Running（remoteJobId = null）→ AgentEvent::RemoteJob → 携带 remoteJobId 的 run:span：阶段文案「提交到 remote-mac-a…」平滑切到「远端执行中 · remote-mac-a」且不回退', async () => {
    db.detail = detail([turn([remoteSpan({ rev: 1, state: 'queued', startedAt: null })])]);
    await mountBridge();
    await useChatStore.getState().open('s-1');
    const stored = (): SpanView => useChatStore.getState().turns[0].spans[0];
    const view = (): SpanView => withLiveRemote(stored(), useChatStore.getState().live[stored().id]);
    expect(remotePhaseText(view())).toBe('排队');

    tauri.emit('run:span', remoteSpan({ rev: 2, state: 'running' }));
    expect(remotePhaseText(view())).toBe('提交到 remote-mac-a…');
    expect(view().remoteJobId).toBeNull();

    // RemoteJob 先于携带 taskId 的 run:span 到达（或 run:span 丢失）：以 agent 事件兜底展示，不改写后端快照
    tauri.emit('run:agent-event', {
      spanId: 'sp-r',
      sourceSeq: 1,
      event: { kind: 'remoteJob', taskId: 'task:42', state: 'running' },
    });
    expect(view()).toMatchObject({ remoteJobId: 'task:42', remoteState: 'running' });
    expect(remotePhaseText(view())).toBe('远端执行中 · remote-mac-a');
    expect(stored().remoteJobId).toBeNull();

    // set_span_remote（rev + 1）后的 run:span：成为唯一事实来源
    const withTask = remoteSpan({ rev: 3, state: 'running', remoteJobId: 'task:42', remoteState: 'running' });
    tauri.emit('run:span', withTask);
    expect(stored()).toEqual(withTask);
    expect(view()).toEqual(withTask);
    expect(REMOTE_CANCELLABLE_STATES.has(view().remoteState ?? '')).toBe(true);

    // pump.rs 的实际顺序（run:span 先、RemoteJob 后）与迟到的旧版本：都不闪回「提交到 remote-mac-a…」
    tauri.emit('run:agent-event', {
      spanId: 'sp-r',
      sourceSeq: 1,
      event: { kind: 'remoteJob', taskId: 'task:42', state: 'running' },
    });
    tauri.emit('run:span', remoteSpan({ rev: 2, state: 'running' }));
    expect(view()).toEqual(withTask);
    expect(remotePhaseText(view())).toBe('远端执行中 · remote-mac-a');
  });
});

describe('FE-09 · 全局订阅：session:changed / node:status / cli:status / aliases:reloaded / app:error', () => {
  it('session:changed：首轮 run_start 后会话标题 = prompt 前 30 字（后端未写时经 session_update 兜底），侧栏列表与 Chat 会话栏同源更新；较旧摘要不覆盖', async () => {
    const prompt = '请帮我梳理 M1 的 IPC 契约：24 个命令、8 个事件、37 个错误码，并标出 FE-09 联调风险';
    const title = deriveSessionTitle(prompt);
    expect(Array.from(title)).toHaveLength(30);

    useWorkspaceStore.setState({
      status: 'ready',
      sessionsStatus: 'ready',
      projects: [PROJECT],
      sessions: [summary()],
      activeSessionId: 's-1',
      activeProjectId: 'p-1',
    });
    db.detail = detail([], summary());
    tauri.handlers.set('run_start', (raw) => {
      const req = raw as RunStartReq;
      const queued = span({ state: 'queued', startedAt: null, rev: 1 });
      db.detail = detail(
        [turn([queued], { userPrompt: req.prompt })],
        summary({ status: 'running', activeSpanCount: 1, updatedAt: T0 + 1 }),
      );
      // RunService::publish：先 run:span，再 session:changed（runs/service.rs 不改标题）
      tauri.emit('run:span', queued);
      tauri.emit('session:changed', db.detail.session);
      return { turnId: 't-1', spanId: 'sp-1' };
    });
    tauri.handlers.set('session_update', (raw) => {
      const req = raw as SessionUpdateReq;
      const saved = { ...db.detail.session, title: req.title ?? db.detail.session.title, updatedAt: T0 + 2 };
      db.detail = { ...db.detail, session: saved };
      tauri.emit('session:changed', saved); // commands/sessions.rs emit_changed
      return saved;
    });

    const { result } = renderHook(() => {
      useGlobalEventBridge(true);
      return useActiveSession();
    });
    await attached(...GLOBAL_BRIDGE_EVENTS);
    await act(() => useChatStore.getState().open('s-1'));
    expect(useChatStore.getState()).toMatchObject({ status: 'ready', turns: [] });
    expect(result.current?.title).toBe('新会话');

    act(() => useComposerStore.getState().setText('s-1', prompt));
    const outcome = await act(() => useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' }));
    expect(outcome).toMatchObject({ status: 'sent', spanId: 'sp-1' });

    await waitFor(() => expect(result.current?.title).toBe(title), WAIT);
    expect(tauri.invoke).toHaveBeenCalledWith('run_start', {
      req: { sessionId: 's-1', prompt, refs: [], target: { role: 'controller' } },
    });
    expect(tauri.invoke).toHaveBeenCalledWith('session_update', { req: { id: 's-1', title } });
    expect(useWorkspaceStore.getState().sessions.map((s) => s.title)).toEqual([title]);
    await waitFor(() => expect(useChatStore.getState().turns).toHaveLength(1), WAIT);

    // 迟到的旧摘要（updatedAt 更小）不回退标题
    act(() => tauri.emit('session:changed', summary({ status: 'running', updatedAt: T0 + 1 })));
    expect(result.current?.title).toBe(title);
  });

  it('node:status / cli:status 整表替换实时刷新（侧栏胶囊 · TopBar · 看板 · 算力池同源）', async () => {
    await mountBridge();
    tauri.emit('node:status', [nodeRow('local'), nodeRow('remote-mac-a', { online: false })]);
    expect(useCliStatusStore.getState().nodes?.map((n) => [n.id, n.online])).toEqual([
      ['local', true],
      ['remote-mac-a', false],
    ]);
    expect(summarizeCliPills(null, useCliStatusStore.getState().nodes)[2]).toMatchObject({ tone: 'err', stateLabel: '离线' });

    tauri.emit('node:status', [nodeRow('local'), nodeRow('remote-mac-a', { runningSpans: 1 })]);
    tauri.emit('cli:status', [cliRow('agy', { runningSpans: 2 }), cliRow('codex', { state: 'missing' })]);
    const state = useCliStatusStore.getState();
    expect(summarizeCliPills(state.cli, state.nodes).map((pill) => [pill.id, pill.tone, pill.stateLabel])).toEqual([
      ['agy', 'run', '运行 2'],
      ['codex', 'err', '未找到'],
      ['claude@remote', 'run', '运行 1'],
    ]);
  });

  it('app:error → 错误 Toast（缺省标题「后台任务出错」并带后端错误码）；自定义处理器收到 AppError 实例', async () => {
    await mountBridge();
    tauri.emit('app:error', { code: 'REMOTE_UNAVAILABLE', message: 'Remote transport is unavailable', retryable: false });
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      tone: 'error',
      title: '后台任务出错',
      message: 'Remote transport is unavailable',
      code: 'REMOTE_UNAVAILABLE',
    });

    cleanup();
    resetEventHub();
    const onAppError = vi.fn();
    await mountBridge({ onAppError });
    tauri.emit('app:error', { code: 'DB_ERROR', message: 'database is locked', retryable: true });
    expect(onAppError).toHaveBeenCalledTimes(1);
    const error: unknown = onAppError.mock.calls[0][0];
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'DB_ERROR', retryable: true, origin: 'backend' });
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it('aliases:reloaded：revision 变化时重读 aliases_snapshot（无参命令不传 args）', async () => {
    await mountBridge();
    tauri.emit('aliases:reloaded', { ok: true, revision: 'rev-2', issues: [] });
    await waitFor(() => expect(tauri.invoke).toHaveBeenCalledWith('aliases_snapshot', undefined), WAIT);
    expect(useAliasesStore.getState().lastReload).toMatchObject({ ok: true, revision: 'rev-2', source: 'event' });
  });
});

describe('FE-09 · Webview 重载（Ctrl+R）后与后端数据库一致', () => {
  it('设置：在途 settings_update 被重载打断 → 启动日志叠加到 settings_get 并重发落库；会话：?session= 恢复，turns / spans（远端 taskId · 原始流 SHA-256）= 后端快照', async () => {
    const local = span({
      state: 'done',
      endedAt: T0 + 9000,
      exitCode: 0,
      finalText: '完成',
      transcriptLines: 42,
      transcriptSha256: SHA,
      rev: 7,
    });
    const remote = remoteSpan({ turnId: 't-2', state: 'running', remoteJobId: 'task:42', remoteState: 'running', rev: 3 });
    db.detail = detail([
      turn([local], { replyText: '完成' }),
      turn([remote], { id: 't-2', seq: 2, userPrompt: '交给 Claude 复核', createdAt: T0 + 10_000 }),
    ]);

    // 重载前：用户切了主题 / 收起侧栏 / 调宽抽屉，settings_update 在途时 Webview 被重载
    const inflight = createSettingsSync({ journal: true, delayMs: 0, update: () => new Promise<Settings>(() => undefined) });
    inflight.schedule({ theme: 'light', sidebarCollapsed: true });
    inflight.schedule({ drawerWidth: 480 });
    expect(readSettingsJournal()).toEqual({ theme: 'light', sidebarCollapsed: true, drawerWidth: 480 });
    void inflight.dispose();

    // 重载：页面级模块状态全部重建（localStorage 保留）
    resetSettingsJournalStartup();
    resetIpcBackend();
    resetEventHub();
    resetChatStore();
    resetUiStore();
    resetCliStatusStore();

    const dbSettings = await ipc.settingsGet();
    expect(dbSettings).toEqual(DB_SETTINGS);
    const settings = applySettingsJournal(dbSettings, getStartupSettingsJournal());
    expect(settings).toEqual({ theme: 'light', sidebarCollapsed: true, drawerWidth: 480, debugDirectTarget: false });
    useUiStore.getState().hydrateFromSettings(settings);
    expect(useUiStore.getState()).toMatchObject({ sidebarCollapsed: true, drawerWidth: 480 });

    const resend = createSettingsSync({ journal: true, delayMs: 0 });
    await waitFor(() =>
      expect(tauri.invoke).toHaveBeenCalledWith('settings_update', {
        req: { theme: 'light', sidebarCollapsed: true, drawerWidth: 480 },
      }),
      WAIT,
    );
    await waitFor(() => expect(readSettingsJournal()).toBeNull(), WAIT);
    expect(db.settings).toEqual(settings);
    await resend.dispose();

    // 会话：URL ?session= 在会话列表就绪后恢复选中；快照与 DB 一致，运行期缓存为空（不残留重载前的增量）
    window.history.replaceState(null, '', '/?stage=chat&session=s-1');
    resetWorkspaceStore();
    tauri.handlers.set('project_list', () => [clone(PROJECT)]);
    tauri.handlers.set('session_list', () => [clone(db.detail.session)]);
    await useWorkspaceStore.getState().load();
    expect(useWorkspaceStore.getState()).toMatchObject({ activeSessionId: 's-1', activeProjectId: 'p-1' });

    await useChatStore.getState().open('s-1');
    expect(useChatStore.getState().turns).toEqual(db.detail.turns);
    const [first, second] = useChatStore.getState().turns;
    expect(first.spans[0].transcriptSha256).toBe(SHA);
    expect(second.spans[0]).toMatchObject({ remoteJobId: 'task:42', remoteState: 'running', rev: 3 });
    expect(remotePhaseText(second.spans[0])).toBe('远端执行中 · remote-mac-a');
    expect(useChatStore.getState().live).toEqual({});
    expect(tauri.invoke).toHaveBeenCalledWith('session_detail', { req: { sessionId: 's-1' } });
  });

  it('UD-10 时序护栏（M1-F02 R3）：点击确认后若后端适配器未就绪且在微任务间切换 activeProjectId，实际派发前复核并拦下带 confirm 的请求', async () => {
    const NS = 'refs/heads/legacy-ns/';
    const SHA_A = 'a'.repeat(40);
    const DIGEST = 'd4'.repeat(32);
    useWorkspaceStore.setState({
      projects: [
        clone(PROJECT),
        { ...clone(PROJECT), id: 'p-2', name: 'project-2' },
        { ...clone(PROJECT), id: 'p-3', name: 'project-3' },
      ],
      activeProjectId: 'p-1',
    });
    tauri.handlers.set('legacy_refs_preview', () => [
      {
        id: `${NS}sp-1`,
        projectId: 'p-2',
        state: 'released',
        origin: 'recorded',
        baseSha: SHA_A,
        currentSha: SHA_A,
        createdAt: 1,
        mergedIntoHead: true,
        cleanable: true,
        blockedReason: null,
      },
    ]);
    tauri.handlers.set('legacy_refs_cleanup', () => {
      throw {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Confirm deletion',
        retryable: false,
        detail: { reason: 'legacy_ref_cleanup', tier: 't2', summary: 'Confirm deletion', digest: DIGEST },
      };
    });

    render(createElement(LegacyRefsCleanup));
    fireEvent.change(screen.getByRole('combobox', { name: /项目/ }), { target: { value: 'p-2' } });
    fireEvent.click(screen.getByRole('button', { name: /预览历史遗留引用/ }));
    const table = await screen.findByRole('table', { name: '历史遗留引用预览' });
    fireEvent.click(within(table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}sp-1` }));
    fireEvent.click(screen.getByRole('button', { name: /删除所选遗留引用/ }));
    const gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gate.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));

    // 模拟重装后端适配器产生异步微任务间隔：点击确认与切换 activeProjectId 在同一回合连续触发
    resetIpcBackend();
    fireEvent.click(within(gate).getByRole('button', { name: '确认删除 1 个遗留引用' }));
    useWorkspaceStore.setState({ activeProjectId: 'p-3' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await settle();

    const cleanupCalls = tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'legacy_refs_cleanup');
    expect(cleanupCalls).toHaveLength(1);
    expect((cleanupCalls[0][1] as { req?: Record<string, unknown> })?.req).not.toHaveProperty('confirm');
  });

  it('UD-10 时序护栏（M1-F02 R4）：活动项目在微任务间 p-1 → p-3 → p-1 往返切回时仍拦截 confirm 并作废旧弹窗', async () => {
    const NS = 'refs/heads/legacy-ns/';
    const SHA_A = 'a'.repeat(40);
    const DIGEST = 'd4'.repeat(32);
    useWorkspaceStore.setState({
      projects: [clone(PROJECT), { ...clone(PROJECT), id: 'p-3', name: 'project-3' }],
      activeProjectId: 'p-1',
    });
    tauri.handlers.set('legacy_refs_preview', () => [
      {
        id: `${NS}sp-1`,
        projectId: 'p-1',
        state: 'released',
        origin: 'recorded',
        baseSha: SHA_A,
        currentSha: SHA_A,
        createdAt: 1,
        mergedIntoHead: true,
        cleanable: true,
        blockedReason: null,
      },
    ]);
    tauri.handlers.set('legacy_refs_cleanup', () => {
      throw {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Confirm deletion',
        retryable: false,
        detail: { reason: 'legacy_ref_cleanup', tier: 't2', summary: 'Confirm deletion', digest: DIGEST },
      };
    });

    render(createElement(LegacyRefsCleanup));
    fireEvent.click(screen.getByRole('button', { name: /预览历史遗留引用/ }));
    const table = await screen.findByRole('table', { name: '历史遗留引用预览' });
    fireEvent.click(within(table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}sp-1` }));
    fireEvent.click(screen.getByRole('button', { name: /删除所选遗留引用/ }));
    const gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gate.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));

    resetIpcBackend();
    fireEvent.click(within(gate).getByRole('button', { name: '确认删除 1 个遗留引用' }));
    useWorkspaceStore.setState({ activeProjectId: 'p-3' });
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await settle();

    const cleanupCalls = tauri.invoke.mock.calls.filter(([cmd]) => cmd === 'legacy_refs_cleanup');
    expect(cleanupCalls).toHaveLength(1);
    expect((cleanupCalls[0][1] as { req?: Record<string, unknown> })?.req).not.toHaveProperty('confirm');
  });

  it('UD-10 时序护栏（M1-F02 R5 派发阶段）：点击确认后若在微任务间将 P2 移出再加回，仍拦截 confirm 并作废旧弹窗', async () => {
    const NS = 'refs/heads/legacy-ns/';
    const SHA_A = 'a'.repeat(40);
    const DIGEST = 'd4'.repeat(32);
    useWorkspaceStore.setState({
      projects: [
        clone(PROJECT),
        { ...clone(PROJECT), id: 'p-2', name: 'project-2' },
        { ...clone(PROJECT), id: 'p-3', name: 'project-3' },
      ],
      activeProjectId: 'p-1',
    });
    tauri.handlers.set('legacy_refs_preview', () => [
      {
        id: `${NS}sp-1`,
        projectId: 'p-2',
        state: 'released',
        origin: 'recorded',
        baseSha: SHA_A,
        currentSha: SHA_A,
        createdAt: 1,
        mergedIntoHead: true,
        cleanable: true,
        blockedReason: null,
      },
    ]);
    tauri.handlers.set('legacy_refs_cleanup', () => {
      throw {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Confirm deletion',
        retryable: false,
        detail: { reason: 'legacy_ref_cleanup', tier: 't2', summary: 'Confirm deletion', digest: DIGEST },
      };
    });

    render(createElement(LegacyRefsCleanup));
    fireEvent.change(screen.getByRole('combobox', { name: /项目/ }), { target: { value: 'p-2' } });
    fireEvent.click(screen.getByRole('button', { name: /预览历史遗留引用/ }));
    const table = await screen.findByRole('table', { name: '历史遗留引用预览' });
    fireEvent.click(within(table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}sp-1` }));
    fireEvent.click(screen.getByRole('button', { name: /删除所选遗留引用/ }));
    const gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gate.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));

    resetIpcBackend();
    fireEvent.click(within(gate).getByRole('button', { name: '确认删除 1 个遗留引用' }));
    useWorkspaceStore.setState({
      projects: [clone(PROJECT), { ...clone(PROJECT), id: 'p-3', name: 'project-3' }],
    });
    useWorkspaceStore.setState({
      projects: [
        clone(PROJECT),
        { ...clone(PROJECT), id: 'p-2', name: 'project-2' },
        { ...clone(PROJECT), id: 'p-3', name: 'project-3' },
      ],
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await settle();

    const confirmCalls = tauri.invoke.mock.calls.filter(
      ([cmd, payload]) => cmd === 'legacy_refs_cleanup' && 'confirm' in ((payload as { req?: Record<string, unknown> })?.req ?? {}),
    );
    expect(confirmCalls).toHaveLength(0);
  });

  it('UD-10 时序护栏（M1-F02 R6 确认前 p-1→p-3→p-1）：不点确认时弹窗自行关闭，即便同步点确认也不发送 confirm', async () => {
    const NS = 'refs/heads/legacy-ns/';
    const SHA_A = 'a'.repeat(40);
    const DIGEST = 'd4'.repeat(32);
    useWorkspaceStore.setState({
      projects: [clone(PROJECT), { ...clone(PROJECT), id: 'p-3', name: 'project-3' }],
      activeProjectId: 'p-1',
    });
    tauri.handlers.set('legacy_refs_preview', () => [
      {
        id: `${NS}sp-1`,
        projectId: 'p-1',
        state: 'released',
        origin: 'recorded',
        baseSha: SHA_A,
        currentSha: SHA_A,
        createdAt: 1,
        mergedIntoHead: true,
        cleanable: true,
        blockedReason: null,
      },
    ]);
    tauri.handlers.set('legacy_refs_cleanup', () => {
      throw {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Confirm deletion',
        retryable: false,
        detail: { reason: 'legacy_ref_cleanup', tier: 't2', summary: 'Confirm deletion', digest: DIGEST },
      };
    });

    // ① 不点确认：弹窗在 p-1 -> p-3 -> p-1 往返后应自行关闭
    const view1 = render(createElement(LegacyRefsCleanup));
    fireEvent.click(screen.getByRole('button', { name: /预览历史遗留引用/ }));
    const tableA = await screen.findByRole('table', { name: '历史遗留引用预览' });
    fireEvent.click(within(tableA).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}sp-1` }));
    fireEvent.click(screen.getByRole('button', { name: /删除所选遗留引用/ }));
    const gateA = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gateA.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));

    useWorkspaceStore.setState({ activeProjectId: 'p-3' });
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    view1.unmount();

    // ② 同一批内尚未重绘即同步点击旧确认按钮，也绝不发送 confirm 请求
    render(createElement(LegacyRefsCleanup));
    fireEvent.click(screen.getByRole('button', { name: /预览历史遗留引用/ }));
    const tableB = await screen.findByRole('table', { name: '历史遗留引用预览' });
    fireEvent.click(within(tableB).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}sp-1` }));
    fireEvent.click(screen.getByRole('button', { name: /删除所选遗留引用/ }));
    const gateB = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gateB.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));

    const confirmBtnB = within(gateB).getByRole('button', { name: '确认删除 1 个遗留引用' });
    useWorkspaceStore.setState({ activeProjectId: 'p-3' });
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    fireEvent.click(confirmBtnB);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await settle();

    const confirmCalls = tauri.invoke.mock.calls.filter(
      ([cmd, payload]) => cmd === 'legacy_refs_cleanup' && 'confirm' in ((payload as { req?: Record<string, unknown> })?.req ?? {}),
    );
    expect(confirmCalls).toHaveLength(0);
  });

  it('UD-10 时序护栏（M1-F02 R6 确认前 P2 移出再加回）：不点确认时弹窗自行关闭，即便同步点确认也不发送 confirm', async () => {
    const NS = 'refs/heads/legacy-ns/';
    const SHA_A = 'a'.repeat(40);
    const DIGEST = 'd4'.repeat(32);
    useWorkspaceStore.setState({
      projects: [
        clone(PROJECT),
        { ...clone(PROJECT), id: 'p-2', name: 'project-2' },
        { ...clone(PROJECT), id: 'p-3', name: 'project-3' },
      ],
      activeProjectId: 'p-1',
    });
    tauri.handlers.set('legacy_refs_preview', () => [
      {
        id: `${NS}sp-1`,
        projectId: 'p-2',
        state: 'released',
        origin: 'recorded',
        baseSha: SHA_A,
        currentSha: SHA_A,
        createdAt: 1,
        mergedIntoHead: true,
        cleanable: true,
        blockedReason: null,
      },
    ]);
    tauri.handlers.set('legacy_refs_cleanup', () => {
      throw {
        code: 'CONFIRMATION_REQUIRED',
        message: 'Confirm deletion',
        retryable: false,
        detail: { reason: 'legacy_ref_cleanup', tier: 't2', summary: 'Confirm deletion', digest: DIGEST },
      };
    });

    // ① 不点确认：弹窗在 P2 移出再加回往返后应自行关闭
    const view1 = render(createElement(LegacyRefsCleanup));
    fireEvent.change(screen.getByRole('combobox', { name: /项目/ }), { target: { value: 'p-2' } });
    fireEvent.click(screen.getByRole('button', { name: /预览历史遗留引用/ }));
    const tableA = await screen.findByRole('table', { name: '历史遗留引用预览' });
    fireEvent.click(within(tableA).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}sp-1` }));
    fireEvent.click(screen.getByRole('button', { name: /删除所选遗留引用/ }));
    const gateA = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gateA.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));

    useWorkspaceStore.setState({
      projects: [clone(PROJECT), { ...clone(PROJECT), id: 'p-3', name: 'project-3' }],
    });
    useWorkspaceStore.setState({
      projects: [
        clone(PROJECT),
        { ...clone(PROJECT), id: 'p-2', name: 'project-2' },
        { ...clone(PROJECT), id: 'p-3', name: 'project-3' },
      ],
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    view1.unmount();

    // ② 同一批内尚未重绘即同步点击旧确认按钮，也绝不发送 confirm 请求
    render(createElement(LegacyRefsCleanup));
    fireEvent.change(screen.getByRole('combobox', { name: /项目/ }), { target: { value: 'p-2' } });
    fireEvent.click(screen.getByRole('button', { name: /预览历史遗留引用/ }));
    const tableB = await screen.findByRole('table', { name: '历史遗留引用预览' });
    fireEvent.click(within(tableB).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}sp-1` }));
    fireEvent.click(screen.getByRole('button', { name: /删除所选遗留引用/ }));
    const gateB = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gateB.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));

    const confirmBtnB = within(gateB).getByRole('button', { name: '确认删除 1 个遗留引用' });
    useWorkspaceStore.setState({
      projects: [clone(PROJECT), { ...clone(PROJECT), id: 'p-3', name: 'project-3' }],
    });
    useWorkspaceStore.setState({
      projects: [
        clone(PROJECT),
        { ...clone(PROJECT), id: 'p-2', name: 'project-2' },
        { ...clone(PROJECT), id: 'p-3', name: 'project-3' },
      ],
    });
    fireEvent.click(confirmBtnB);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await settle();

    const confirmCalls = tauri.invoke.mock.calls.filter(
      ([cmd, payload]) => cmd === 'legacy_refs_cleanup' && 'confirm' in ((payload as { req?: Record<string, unknown> })?.req ?? {}),
    );
    expect(confirmCalls).toHaveLength(0);
  });

  it('adapter epoch 隔离（M1-F02 R4）：resetIpcBackend 后旧装载完成不能回填 cachedBackend', async () => {
    try {
      resetIpcBackend();
      vi.stubEnv('VITE_IPC_MOCK', '0');
      const staleLoad = getBackend();
      resetIpcBackend();
      vi.stubEnv('VITE_IPC_MOCK', '1');
      const resolvedStale = await staleLoad;
      expect(resolvedStale.kind).toBe('tauri');

      tauri.invoke.mockClear();
      await invokeGuardedCommand('settings_get', undefined, () => true);
      expect((await getBackend()).kind).toBe('mock');
      expect(tauri.invoke).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      resetIpcBackend();
    }
  });

  describe.each([
    {
      cmd: 'sandbox_merge_preview',
      invoke: (scope?: () => boolean) => ipc.sandboxMergePreview({ runId: 'run-1', taskCardId: 'card-1', attempt: 1 }, scope),
    },
    {
      cmd: 'sandbox_merge_recover',
      invoke: (scope?: () => boolean) => ipc.sandboxMergeRecover({ mergeId: 'merge-1' }, scope),
    },
  ])('$cmd 作用域隔离', ({ cmd, invoke }) => {
    it('适配器加载期间重新检查作用域并拒绝跨世代派发', async () => {
      resetIpcBackend();
      let active = true;
      const scoped = invoke(() => active);
      active = false;
      await expect(scoped).rejects.toMatchObject({ name: 'IpcGuardAborted' });
      resetIpcBackend();
      const oldBackend = invoke();
      resetIpcBackend();
      await expect(oldBackend).rejects.toMatchObject({ name: 'IpcGuardAborted' });
      expect(tauri.invoke.mock.calls.some(([command]) => command === cmd)).toBe(false);
    });

    it.each(['reply', 'error'])('拒绝交付旧后端已派发的 %s', async (outcome) => {
      await getBackend();
      let finish!: () => void;
      tauri.handlers.set(cmd, () => new Promise<void>((resolve, reject) => {
        finish = outcome === 'reply' ? resolve : () => reject(new Error('stale backend response'));
      }));
      const call = invoke();
      expect(tauri.invoke).toHaveBeenCalledWith(cmd, expect.objectContaining({ req: expect.any(Object) }));
      resetIpcBackend();
      finish();
      await expect(call).rejects.toMatchObject({ name: 'IpcGuardAborted' });
    });
  });
});
