/**
 * FE-09 · FA-08 真实 IPC 联调一致性单测（ipc-reconciliation）。
 *
 * 与其他单测不同，这里**不替换 src/ipc/client.ts / src/ipc/events.ts**：只把 Tauri 运行时的两个入口
 * （`@tauri-apps/api/core` 的 invoke、`@tauri-apps/api/event` 的 listen）换成内存后端，按 src-tauri 的真实语义
 * 发出命令响应与事件信封，从而验证「client.ts 参数包装 → events.ts 信封解包 → 全局事件桥 → 各 store 合并」整条链路：
 *
 *   1. 44 个命令：名称 / 顺序与 src-tauri/src/lib.rs `generate_handler!` 一致；带参命令恒以 `{ req }` 传参
 *      （commands/*.rs 的形参名均为 `req`），无参命令不传 args；请求键名 ⊆ dto.rs 字段（camelCase）且必填齐全；
 *      Rust AppError 序列化形状 → AppError。
 *   2. 9 个事件：名称与 events.rs 常量一致；`EventEnvelope { v: 1, ts, data }` 解包后负载字段与 dto.rs / events.rs
 *      一致；v ≠ 1 丢弃；同一事件只建立一个后端监听，多订阅者收到同一负载对象。
 *   3. 联调场景（runs/{service,pump}.rs · mac_bridge_cli.rs · sessions.rs 的真实推送语义）：
 *      run:span 乱序 rev / 跨快照不回退；run:agent-event 重放与过期去重、同一原始行多事件共享 sourceSeq；
 *      tick / sourceSeq 暴露缺口 → transcript_page（limit 必填 ≤ 2000）以 afterSeq 自动补洞直至与后端一致；
 *      remoteTaskId 中途到达；session:changed 首轮自动标题；node:status / cli:status 实时刷新；app:error Toast；
 *      aliases:reloaded；Webview 重载后设置 / 会话 / 远端 taskId / 原始流 SHA-256 与后端一致。
 *
 * 测试不引用开发态 mock 目录（G0）；对 Tauri 模块只用 vi.mock 字符串路径替换，不直接 import（ESLint IPC 边界）。
 */

import { readFileSync } from 'node:fs';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { remotePhaseText } from '../../components/chat/spanMeta';
import { ipc, resetIpcBackend } from '../../ipc/client';
import { AppError } from '../../ipc/errors';
import { resetEventHub, subscribe, unwrapEnvelope, type IpcEventMeta } from '../../ipc/events';
import {
  COMMANDS,
  EVENTS,
  LIMITS,
  DEVICE_COMMANDS,
  REMOTE_CANCELLABLE_STATES,
  REMOTE_PLUGIN_COMMANDS,
  WORKFLOW_COMMANDS,
  defaultReviewConfig,
  type AgentEventPayload,
  type AliasesReloadedPayload,
  type AppErrorPayload,
  type CliStatus,
  type CommandName,
  type EventName,
  type NodeStatus,
  type OrchestrationRunView,
  type OrchStartReq,
  type Project,
  type RunStartReq,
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

/** src-tauri/src/lib.rs `generate_handler!` 的注册顺序；true = Rust 签名含 `req: XxxReq`（Tauri 参数键名 `req`）。 */
const BACKEND_COMMANDS: ReadonlyArray<readonly [CommandName, boolean]> = [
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
  ['preflight_check', true],
  ['workflow_list', false],
  ['workflow_get', true],
  ['workflow_save', true],
  ['workflow_clone', true],
  ['workflow_delete', true],
  // V1.2 · commands/remote_tasks.rs：plugin_list 无 req；9 个中立 remote_* 为 `(transport_id, req)` 顶层双参
  ['plugin_list', false],
  ['remote_task_inspect', true],
  ['remote_task_diff', true],
  ['remote_task_review', true],
  ['remote_task_merge', true],
  ['remote_task_discard', true],
  ['remote_task_cancel', true],
  ['remote_route_preview', true],
  ['remote_legacy_sync_pause', true],
  ['remote_iso_gc', true],
  // V1.2 · commands/devices.rs：device_list / local_share_status 无 req；其余 4 个为标准 `req: XxxReq`
  ['device_list', false],
  ['device_add_ssh', true],
  ['device_pair_lan', true],
  ['device_remove', true],
  ['local_share_status', false],
  ['local_share_toggle', true],
  ['node_status', false],
  ['bridge_task_cancel', true],
  ['orch_triage_preview', true],
  ['orch_start', true],
  ['orch_get', true],
  ['orch_decide', true],
  ['orch_cancel', true],
  ['span_tool_events', true],
  ['board_snapshot', true],
  ['sandbox_artifact_read', true],
  ['bridge_iso_gc', true],
  ['bridge_task_discard', true],
  ['bridge_task_inspect', true],
  ['bridge_task_diff', true],
  ['bridge_route_preview', true],
  ['bridge_task_review', true],
  ['bridge_legacy_sync_pause', true],
  ['orch_interrupt', true],
  ['audit_logs_query', true],
  ['orch_export_bundle', true],
  ['project_write_lock_status', true],
  ['project_worktree_list', true],
  ['project_worktree_discard', true],
  ['sandbox_merge_outputs', true],
  ['bridge_task_merge', true],
];

interface ReqShape {
  required: readonly string[];
  optional: readonly string[];
}

/** dto.rs 请求 DTO 的字段（`#[serde(rename_all = "camelCase")]`；Option + skip_serializing_if = 可选）。 */
const REQ_FIELDS: Partial<Record<CommandName, ReqShape>> = {
  app_mark_ready: { required: ['firstPaintMs'], optional: [] },
  settings_update: { required: [], optional: ['theme', 'sidebarCollapsed', 'drawerWidth', 'debugDirectTarget', 'review', 'routeMode', 'routePins', 'writeIsolation'] },
  project_register: { required: ['path'], optional: ['name'] },
  project_update: { required: ['id'], optional: ['name', 'uiCollapsed', 'sortOrder', 'bridgeProjectId'] },
  project_unregister: { required: ['id'], optional: [] },
  project_files: { required: ['projectId', 'limit'], optional: ['query', 'cursor'] },
  session_list: { required: [], optional: ['projectId', 'includeArchived'] },
  session_create: { required: ['projectId'], optional: ['title'] },
  session_update: { required: ['id'], optional: ['title', 'archived'] },
  session_detail: { required: ['sessionId'], optional: [] },
  run_start: { required: ['sessionId', 'prompt', 'refs', 'target'], optional: [] },
  run_cancel: { required: ['spanId'], optional: ['reason'] },
  transcript_page: { required: ['spanId', 'limit'], optional: ['afterSeq'] },
  artifact_read: { required: ['projectId', 'relPath'], optional: ['maxPreviewBytes'] },
  aliases_preview: { required: ['role'], optional: ['alias', 'effort', 'node'] },
  cli_probe: { required: ['live'], optional: ['executables'] },
  consent_get: { required: ['scope'], optional: [] },
  consent_grant: { required: ['scope', 'granted', 'version'], optional: [] },
  policy_update: { required: ['id'], optional: ['rules', 'passthroughAllowlist'] },
  driver_upsert: { required: ['spec'], optional: ['enabled'] },
  driver_delete: { required: ['id'], optional: [] },
  driver_probe: { required: ['id'], optional: ['live', 'model'] },
  preflight_check: { required: ['projectId'], optional: ['workflowId', 'targets', 'executionMode', 'writeIsolation'] },
  workflow_get: { required: ['id'], optional: [] },
  workflow_save: { required: ['template'], optional: [] },
  workflow_clone: { required: ['sourceId', 'name'], optional: [] },
  workflow_delete: { required: ['id'], optional: [] },
  // remote_*：内层 req 的字段（外层固定为 { transportId, req }）
  remote_task_inspect: { required: ['taskId'], optional: [] },
  remote_task_diff: { required: ['taskId'], optional: [] },
  remote_task_review: { required: ['taskId', 'decision', 'confirmed'], optional: ['reason'] },
  remote_task_merge: { required: ['taskId', 'confirmed'], optional: [] },
  remote_task_discard: { required: ['confirmed', 'targets'], optional: [] },
  remote_task_cancel: { required: ['spanId'], optional: [] },
  remote_route_preview: { required: ['projectId'], optional: ['agent', 'node'] },
  remote_legacy_sync_pause: { required: ['projectId', 'confirmed'], optional: [] },
  remote_iso_gc: { required: ['dryRun'], optional: ['confirmLegacy'] },
  // arr-core devices.rs / local_share.rs（deny_unknown_fields；Option = 可选）
  device_add_ssh: { required: ['target'], optional: ['port', 'displayName', 'mode', 'skipProbe', 'os', 'arch'] },
  device_pair_lan: { required: ['address', 'pairCode'], optional: ['fingerprint'] },
  device_remove: { required: ['id'], optional: [] },
  local_share_toggle: { required: ['enabled'], optional: ['address'] },
  bridge_task_cancel: { required: ['spanId'], optional: [] },
  orch_triage_preview: { required: ['sessionId', 'prompt', 'refs'], optional: [] },
  orch_start: {
    required: ['sessionId', 'prompt', 'refs', 'mode', 'pins', 'execution'],
    optional: ['workflowId', 'review', 'writeIsolation'],
  },
  orch_get: { required: ['runId'], optional: [] },
  orch_decide: { required: ['runId', 'decisionId', 'rev', 'choice'], optional: ['options', 'note'] },
  orch_cancel: { required: ['runId'], optional: ['reason'] },
  span_tool_events: { required: ['spanId', 'limit'], optional: ['cursor'] },
  board_snapshot: { required: ['limit', 'onlyWaiting'], optional: ['projectId', 'sessionId', 'since'] },
  sandbox_artifact_read: { required: ['runId', 'taskCardId', 'relPath'], optional: ['attempt', 'maxPreviewBytes'] },
  bridge_iso_gc: { required: ['dryRun'], optional: ['confirmLegacy'] },
  bridge_task_discard: { required: ['confirmed', 'targets'], optional: [] },
  bridge_task_inspect: { required: ['taskId'], optional: [] },
  bridge_task_diff: { required: ['taskId'], optional: [] },
  bridge_route_preview: { required: ['projectId'], optional: ['agent', 'node'] },
  bridge_task_review: { required: ['taskId', 'decision', 'confirmed'], optional: ['reason'] },
  bridge_legacy_sync_pause: { required: ['projectId', 'confirmed'], optional: [] },
  orch_interrupt: { required: ['runId', 'scope'], optional: [] },
  audit_logs_query: { required: [], optional: ['projectId', 'runId', 'subjectId', 'actor', 'action', 'limit', 'offset'] },
  orch_export_bundle: { required: ['runId', 'outputPath'], optional: [] },
  project_write_lock_status: { required: ['projectId'], optional: [] },
  project_worktree_list: { required: ['projectId'], optional: [] },
  project_worktree_discard: { required: ['worktreeId', 'confirmed'], optional: [] },
  sandbox_merge_outputs: { required: ['runId', 'taskCardId', 'confirmed'], optional: ['attempt', 'targetWorktreeId'] },
  bridge_task_merge: { required: ['taskId', 'confirmed'], optional: [] },
};

/** 每个带参命令的样例请求（覆盖必填 + 可选字段）。 */
const SAMPLE_REQ: Partial<Record<CommandName, Record<string, unknown>>> = {
  app_mark_ready: { firstPaintMs: 120 },
  settings_update: { theme: 'light', sidebarCollapsed: true, drawerWidth: 480, debugDirectTarget: false,
    review: defaultReviewConfig(), routeMode: 'auto', routePins: {}, writeIsolation: 'write_lock' },
  project_register: { path: 'D:\\work\\repo', name: 'repo' },
  project_update: { id: 'p-1', name: 'repo', uiCollapsed: true, sortOrder: 2, bridgeProjectId: null },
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
    target: { role: 'claude', alias: 'opus', effort: 'xhigh', node: 'mac-1' },
  },
  run_cancel: { spanId: 'sp-1', reason: 'user' },
  transcript_page: { spanId: 'sp-1', afterSeq: 9, limit: TRANSCRIPT_PAGE_LIMIT },
  artifact_read: { projectId: 'p-1', relPath: 'docs/architecture.md', maxPreviewBytes: 1024 },
  aliases_preview: { role: 'claude', alias: 'opus', effort: 'xhigh', node: 'mac-1' },
  cli_probe: { live: false, executables: ['mac-bridge'] },
  consent_get: { scope: 'local_cli_scan' },
  consent_grant: { scope: 'local_cli_scan', granted: true, version: '2026-12.v1' },
  policy_update: { id: 'standard', rules: { allowLocalAnthropic: true }, passthroughAllowlist: {} },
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
        { id: 'design', label: '架构设计', kind: 'proposal', roleSlot: 'lead', writePermission: 'read_only',
          promptTemplate: '设计', binding: null, x: 0, y: 0 },
        { id: 'report', label: '汇总输出', kind: 'summarize', roleSlot: 'controller', writePermission: 'read_only',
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
  remote_task_inspect: { transportId: 'mac-bridge', req: { taskId: 'task-1' } },
  remote_task_diff: { transportId: 'linux-ssh', req: { taskId: 'task-2' } },
  remote_task_review: { transportId: 'mac-bridge', req: { taskId: 'task-1', decision: 'approve', reason: 'ok', confirmed: true } },
  remote_task_merge: { transportId: 'mac-bridge', req: { taskId: 'task-1', confirmed: true } },
  remote_task_discard: {
    transportId: 'mac-bridge',
    req: { confirmed: true, targets: [{ projectId: 'p-1', refName: 'refs/heads/bridge-iso/1', remoteTaskId: 'task-1' }] },
  },
  remote_task_cancel: { transportId: 'mac-bridge', req: { spanId: 'sp-r' } },
  remote_route_preview: { transportId: 'mac-bridge', req: { projectId: 'p-1', agent: 'claude', node: 'mac-2' } },
  remote_legacy_sync_pause: { transportId: 'mac-bridge', req: { projectId: 'p-1', confirmed: true } },
  remote_iso_gc: { transportId: 'mac-bridge', req: { dryRun: true, confirmLegacy: [] } },
  device_add_ssh: {
    target: 'dev@mac-studio.local', port: 22, displayName: 'Studio', mode: 'asnode', skipProbe: false, os: 'macos', arch: 'aarch64',
  },
  device_pair_lan: { address: '192.168.1.88:49210', pairCode: '482915', fingerprint: 'ab'.repeat(32) },
  device_remove: { id: 'dev-ssh-1' },
  local_share_toggle: { enabled: true, address: '0.0.0.0:49210' },
  bridge_task_cancel: { spanId: 'sp-r' },
  orch_triage_preview: { sessionId: 's-1', prompt: 'L1', refs: [] },
  orch_start: {
    workflowId: 'wf-review-pipeline', sessionId: 's-1', prompt: 'L1', refs: [], review: defaultReviewConfig(), mode: 'auto',
    pins: {}, execution: 'plan_only', writeIsolation: 'git_worktree',
  },
  orch_get: { runId: 'run-1' },
  orch_decide: { runId: 'run-1', decisionId: 'd-1', rev: 1, choice: 'stop', options: {}, note: 'user' },
  orch_cancel: { runId: 'run-1', reason: 'user' },
  span_tool_events: { spanId: 'sp-1', cursor: 'c-1', limit: 20 },
  board_snapshot: { projectId: 'p-1', sessionId: 's-1', since: 0, limit: 20, onlyWaiting: true },
  sandbox_artifact_read: { runId: 'run-1', taskCardId: 'card-1', relPath: 'result.txt', attempt: 1, maxPreviewBytes: 10 },
  bridge_iso_gc: { dryRun: true, confirmLegacy: [] },
  bridge_task_discard: { confirmed: true, targets: [{ projectId: 'p-1', refName: 'refs/heads/bridge-iso/1', remoteTaskId: 'task-1' }] },
  bridge_task_inspect: { taskId: 'task-1' },
  bridge_task_diff: { taskId: 'task-1' },
  bridge_route_preview: { projectId: 'p-1', agent: 'claude', node: 'mac-2' },
  bridge_task_review: { taskId: 'task-1', decision: 'return', reason: 'Update draft', confirmed: true },
  bridge_legacy_sync_pause: { projectId: 'p-1', confirmed: true },
  orch_interrupt: { runId: 'run-1', scope: 'subordinates_only' },
  audit_logs_query: { projectId: 'p-1', runId: 'run-1', subjectId: 'sp-1', actor: 'guard', action: 'interrupt_guard_triggered', limit: 50, offset: 0 },
  orch_export_bundle: { runId: 'run-1', outputPath: 'D:\\replays\\run-1.zip' },
  project_write_lock_status: { projectId: 'p-1' },
  project_worktree_list: { projectId: 'p-1' },
  project_worktree_discard: { worktreeId: 'run-1', confirmed: true },
  sandbox_merge_outputs: { runId: 'run-1', taskCardId: 'card-1', attempt: 1, targetWorktreeId: 'run-1', confirmed: true },
  bridge_task_merge: { taskId: 'task-1', confirmed: true },
};

/** src-tauri/src/ipc/events.rs 的 9 个事件常量（声明顺序）。 */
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
];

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
  'remoteTaskId',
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
    execNode: 'local-win',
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
    remoteTaskId: null,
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
    mode: 'auto', execution: 'plan_only', writeIsolation: 'write_lock', triage: null, route: [], review: defaultReviewConfig(), aliasesRevision: 'rev-1',
    steps: [], taskCards: [], reviews: [], decisions: [], summarySpanId: null, replanCount: 0, createdAt: T0,
    updatedAt: T0, endedAt: null, errorCode: null, errorMessage: null, rev: 1, ...overrides,
  };
}

/** MacBridgeCliRunner 的 span：Claude · opus · xhigh @ mac-1（mac-bridge）。 */
function remoteSpan(overrides: Partial<SpanView> = {}): SpanView {
  return span({
    id: 'sp-r',
    role: 'claude',
    provider: 'anthropic',
    executable: 'claude',
    modelAlias: 'opus',
    cliModel: 'claude-opus-5-5',
    effort: 'xhigh',
    execNode: 'mac-1',
    runner: 'mac-bridge',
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
    runner: id === 'local-win' ? 'local' : 'mac-bridge',
    enabled: true,
    online: true,
    agents: id === 'local-win' ? ['agy', 'codex'] : ['claude'],
    providers: id === 'local-win' ? ['google', 'openai'] : ['anthropic'],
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
  bridgeProjectId: 'arr-m1',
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
  await attached(...EVENTS);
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

/* ───────────────────────── 1. 61 个命令 ───────────────────────── */

describe('77 个 IPC 命令与 src-tauri commands/*.rs 对齐', () => {
  it('名称与顺序 = lib.rs generate_handler!；ipc 封装键名 = 命令名 camelCase（一一对应）', () => {
    expect(BACKEND_COMMANDS).toHaveLength(77);
    expect([...COMMANDS]).toEqual(BACKEND_COMMANDS.map(([name]) => name));
    expect(Object.keys(ipc).sort()).toEqual(COMMANDS.map(camel).sort());
    // commands/workflow.rs：workflow_list 只有 State 形参（无 req），其余 4 个 workflow_* 带 req → 47 + 4 = 51；
    // V1.2：plugin_list 无 req，9 个 remote_* 带 (transport_id, req) → 51 + 9 = 60；
    // V1.2：device_list / local_share_status 无 req，其余 4 个 device_* / local_share_toggle 带 req → 60 + 4 = 64
    expect(BACKEND_COMMANDS.filter(([, hasReq]) => hasReq)).toHaveLength(64);
    expect([...COMMANDS.slice(31, 36)]).toEqual([...WORKFLOW_COMMANDS]);
    expect([...COMMANDS.slice(36, 46)]).toEqual([...REMOTE_PLUGIN_COMMANDS]);
    expect([...COMMANDS.slice(46, 52)]).toEqual([...DEVICE_COMMANDS]);
    expect(COMMANDS.indexOf('plugin_list')).toBe(COMMANDS.indexOf('workflow_delete') + 1);
    expect(COMMANDS.indexOf('device_list')).toBe(COMMANDS.indexOf('remote_iso_gc') + 1);
    expect(COMMANDS.indexOf('node_status')).toBe(COMMANDS.indexOf('local_share_toggle') + 1);
    // commands/devices.rs：带参命令的形参名均为 `req`（Tauri 参数键 req），与 { req } 包装一致
    const devices = readFileSync('src-tauri/src/ipc/commands/devices.rs', 'utf8');
    for (const cmd of DEVICE_COMMANDS) {
      const hasReq = BACKEND_COMMANDS.find(([name]) => name === cmd)?.[1];
      const signature = new RegExp(`pub async fn ${cmd}\\(\\s*req: \\w+Req,`);
      if (hasReq) expect(devices).toMatch(signature);
      else expect(devices).toMatch(new RegExp(`pub async fn ${cmd}\\(state: State`));
    }

    // 逐字核对 lib.rs 的注册顺序，以及 remote_tasks.rs 中 9 个中立命令的 `transport_id: String` 形参
    const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');
    const table = lib.split('generate_handler![')[1].split(']')[0];
    expect([...table.matchAll(/commands::\w+::(\w+),/g)].map((match) => match[1])).toEqual([...COMMANDS]);
    const remote = readFileSync('src-tauri/src/ipc/commands/remote_tasks.rs', 'utf8');
    expect(remote).toMatch(/pub async fn \$neutral\(\s*transport_id: String,\s*req: \$request,/);
    expect(remote).toMatch(/pub async fn remote_task_cancel\(\s*transport_id: String,\s*req: RemoteTaskCancelReq,/);
    const neutral = [...remote.matchAll(/remote_command!\(\s*(\w+),\s*(\w+),/g)].map((match) => [match[1], match[2]]);
    expect(neutral.map(([name]) => name).sort()).toEqual(
      REMOTE_PLUGIN_COMMANDS.filter((cmd) => cmd.startsWith('remote_') && cmd !== 'remote_task_cancel').sort(),
    );
    // 迁移兼容：每个 remote_* 都保留同名 bridge_* 别名（仍以 { req } 传参）
    for (const [, legacy] of neutral) expect(COMMANDS).toContain(legacy);
  });

  it('remote_*：Tauri 参数为顶层 { transportId, req }（匹配 Rust (transport_id, req)）；bridge_* 迁移命令仍为 { req }', async () => {
    tauri.handlers.set('remote_task_cancel', () => null);
    tauri.handlers.set('bridge_task_cancel', () => null);
    tauri.handlers.set('plugin_list', () => [
      { id: 'mac-bridge', name: 'Bridge', state: 'not-installed', transports: ['mac-bridge'],
        capabilities: { invoke: false, abort: false, remoteTasks: [] }, detail: null },
    ]);
    await ipc.remoteTaskCancel({ transportId: 'linux-ssh', req: { spanId: 'sp-r' } });
    expect(tauri.invoke).toHaveBeenLastCalledWith('remote_task_cancel', { transportId: 'linux-ssh', req: { spanId: 'sp-r' } });
    await ipc.bridgeTaskCancel({ spanId: 'sp-r' });
    expect(tauri.invoke).toHaveBeenLastCalledWith('bridge_task_cancel', { req: { spanId: 'sp-r' } });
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

  it('参数包装：带参命令恒为 { req }（Rust 形参名 req），无参命令不传 args；请求键名 ⊆ dto.rs 字段且必填齐全', async () => {
    const methods = ipc as unknown as Record<string, (req?: unknown) => Promise<unknown>>;
    for (const [cmd, hasReq] of BACKEND_COMMANDS) {
      tauri.handlers.set(cmd, () => ({ echo: cmd }));
      tauri.invoke.mockClear();
      const req = SAMPLE_REQ[cmd];
      expect(req !== undefined).toBe(hasReq);
      const method = methods[camel(cmd)];
      const res = await (req === undefined ? method() : method(req));
      expect(res).toEqual({ echo: cmd });
      expect(tauri.invoke).toHaveBeenCalledTimes(1);
      const [name, args] = tauri.invoke.mock.calls[0];
      expect(name).toBe(cmd);
      if (req === undefined) {
        expect(args).toBeUndefined();
        continue;
      }
      let inner: Record<string, unknown> = req;
      if (cmd.startsWith('remote_')) {
        // Rust：(transport_id: String, req: T) → Tauri 参数键 transportId + req（顶层，不再包一层 req）
        expect(Object.keys(args ?? {})).toEqual(['transportId', 'req']);
        expect(args).toEqual(req);
        expect(typeof args?.transportId).toBe('string');
        inner = req.req as Record<string, unknown>;
      } else {
        expect(Object.keys(args ?? {})).toEqual(['req']);
        expect(args?.req).toEqual(req);
      }
      const shape = REQ_FIELDS[cmd] as ReqShape;
      const keys = Object.keys(inner);
      for (const key of shape.required) expect(keys).toContain(key);
      for (const key of keys) expect([...shape.required, ...shape.optional]).toContain(key);
    }
    // limit 必填（G0 R3）：transcript_page / project_files
    expect(REQ_FIELDS.transcript_page?.required).toContain('limit');
    expect(REQ_FIELDS.project_files?.required).toContain('limit');
  });

  it('失败：Rust AppError 序列化形状 / JSON 字符串 → AppError（后端错误码）；无 Tauri 运行时 → CLIENT_IPC_UNAVAILABLE', async () => {
    tauri.handlers.set('bridge_task_cancel', () => {
      throw { code: 'RUN_NOT_ACTIVE', message: 'Span has no cancellable bridge task', retryable: false };
    });
    const error: unknown = await ipc.bridgeTaskCancel({ spanId: 'sp-r' }).catch((e: unknown) => e);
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

/* ───────────────────────── 2. 9 个事件 ───────────────────────── */

describe('9 个事件与 src-tauri events.rs 对齐', () => {
  it('名称 = events.rs 常量；信封 { v: 1, ts, data } 解包后负载字段 = dto.rs / events.rs 结构体字段', async () => {
    expect([...EVENTS]).toEqual([...BACKEND_EVENTS]);

    const agent: AgentEventPayload = {
      spanId: 'sp-r',
      sourceSeq: 3,
      event: { kind: 'remoteTask', taskId: 'task:42', state: 'running' },
    };
    const tick: TranscriptTickPayload = { spanId: 'sp-1', lastSeq: 9, lines: 10 };
    const reloaded: AliasesReloadedPayload = { ok: true, revision: 'rev-2', issues: [] };
    const appError: AppErrorPayload = { code: 'BRIDGE_UNAVAILABLE', message: 'Bridge console is unavailable', retryable: false };
    const samples: Record<EventName, { data: unknown; fields: readonly string[] }> = {
      'run:span': { data: span(), fields: SPAN_VIEW_FIELDS },
      'run:agent-event': { data: agent, fields: ['spanId', 'sourceSeq', 'event'] },
      'run:transcript-tick': { data: tick, fields: ['spanId', 'lastSeq', 'lines'] },
      'session:changed': { data: summary(), fields: SESSION_SUMMARY_FIELDS },
      'aliases:reloaded': { data: reloaded, fields: ['ok', 'revision', 'issues'] },
      'cli:status': { data: [cliRow('agy')], fields: CLI_STATUS_FIELDS },
      // error.rs：detail 为 None 时 skip_serializing
      'app:error': { data: appError, fields: ['code', 'message', 'retryable'] },
      'node:status': { data: [nodeRow('mac-1')], fields: NODE_STATUS_FIELDS },
      'orch:run': { data: orchestration(), fields: [
        'id', 'sessionId', 'turnId', 'projectId', 'state', 'resumeState', 'mode', 'execution', 'writeIsolation', 'triage', 'route',
        'review', 'aliasesRevision', 'steps', 'taskCards', 'reviews', 'decisions', 'summarySpanId', 'replanCount',
        'createdAt', 'updatedAt', 'endedAt', 'errorCode', 'errorMessage', 'rev',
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
    expect(store.activeRunForSession('s-1')).toEqual(dbRun);

    await mountBridge();
    tauri.handlers.set('orch_decide', () => {
      dbRun = orchestration({ rev: 3, state: 'reporting' });
      tauri.emit('orch:run', dbRun);
      return orchestration({ rev: 2, state: 'execution' });
    });
    const decision = { runId: started.runId, decisionId: 'd-1', rev: 1, choice: 'accept_current' } as const;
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

describe('FE-09 · 远端 remoteTaskId 中途到达（MacBridgeCliRunner）', () => {
  it('Queued / Running（remoteTaskId = null）→ AgentEvent::RemoteTask → 携带 remoteTaskId 的 run:span：阶段文案「提交到 mac-1…」平滑切到「远端执行中 · mac-1」且不回退', async () => {
    db.detail = detail([turn([remoteSpan({ rev: 1, state: 'queued', startedAt: null })])]);
    await mountBridge();
    await useChatStore.getState().open('s-1');
    const stored = (): SpanView => useChatStore.getState().turns[0].spans[0];
    const view = (): SpanView => withLiveRemote(stored(), useChatStore.getState().live[stored().id]);
    expect(remotePhaseText(view())).toBe('排队');

    tauri.emit('run:span', remoteSpan({ rev: 2, state: 'running' }));
    expect(remotePhaseText(view())).toBe('提交到 mac-1…');
    expect(view().remoteTaskId).toBeNull();

    // RemoteTask 先于携带 taskId 的 run:span 到达（或 run:span 丢失）：以 agent 事件兜底展示，不改写后端快照
    tauri.emit('run:agent-event', {
      spanId: 'sp-r',
      sourceSeq: 1,
      event: { kind: 'remoteTask', taskId: 'task:42', state: 'running' },
    });
    expect(view()).toMatchObject({ remoteTaskId: 'task:42', remoteState: 'running' });
    expect(remotePhaseText(view())).toBe('远端执行中 · mac-1');
    expect(stored().remoteTaskId).toBeNull();

    // set_span_remote（rev + 1）后的 run:span：成为唯一事实来源
    const withTask = remoteSpan({ rev: 3, state: 'running', remoteTaskId: 'task:42', remoteState: 'running' });
    tauri.emit('run:span', withTask);
    expect(stored()).toEqual(withTask);
    expect(view()).toEqual(withTask);
    expect(REMOTE_CANCELLABLE_STATES.has(view().remoteState ?? '')).toBe(true);

    // pump.rs 的实际顺序（run:span 先、RemoteTask 后）与迟到的旧版本：都不闪回「提交到 mac-1…」
    tauri.emit('run:agent-event', {
      spanId: 'sp-r',
      sourceSeq: 1,
      event: { kind: 'remoteTask', taskId: 'task:42', state: 'running' },
    });
    tauri.emit('run:span', remoteSpan({ rev: 2, state: 'running' }));
    expect(view()).toEqual(withTask);
    expect(remotePhaseText(view())).toBe('远端执行中 · mac-1');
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
    await attached(...EVENTS);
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
    tauri.emit('node:status', [nodeRow('local-win'), nodeRow('mac-1', { online: false })]);
    expect(useCliStatusStore.getState().nodes?.map((n) => [n.id, n.online])).toEqual([
      ['local-win', true],
      ['mac-1', false],
    ]);
    expect(summarizeCliPills(null, useCliStatusStore.getState().nodes)[2]).toMatchObject({ tone: 'err', stateLabel: '离线' });

    tauri.emit('node:status', [nodeRow('local-win'), nodeRow('mac-1', { runningSpans: 1 })]);
    tauri.emit('cli:status', [cliRow('agy', { runningSpans: 2 }), cliRow('codex', { state: 'missing' })]);
    const state = useCliStatusStore.getState();
    expect(summarizeCliPills(state.cli, state.nodes).map((pill) => [pill.id, pill.tone, pill.stateLabel])).toEqual([
      ['agy', 'run', '运行 2'],
      ['codex', 'err', '未找到'],
      ['claude@mac-1', 'run', '运行 1'],
    ]);
  });

  it('app:error → 错误 Toast（缺省标题「后台任务出错」并带后端错误码）；自定义处理器收到 AppError 实例', async () => {
    await mountBridge();
    tauri.emit('app:error', { code: 'BRIDGE_UNAVAILABLE', message: 'Bridge console is unavailable', retryable: false });
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      tone: 'error',
      title: '后台任务出错',
      message: 'Bridge console is unavailable',
      code: 'BRIDGE_UNAVAILABLE',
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
    const remote = remoteSpan({ turnId: 't-2', state: 'running', remoteTaskId: 'task:42', remoteState: 'running', rev: 3 });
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
    expect(second.spans[0]).toMatchObject({ remoteTaskId: 'task:42', remoteState: 'running', rev: 3 });
    expect(remotePhaseText(second.spans[0])).toBe('远端执行中 · mac-1');
    expect(useChatStore.getState().live).toEqual({});
    expect(tauri.invoke).toHaveBeenCalledWith('session_detail', { req: { sessionId: 's-1' } });
  });
});
