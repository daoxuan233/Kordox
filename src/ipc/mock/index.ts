/**
 * 开发态 IPC mock 后端（FE-00）。
 *
 * - 仅在开发构建且 VITE_IPC_MOCK=1 时由 src/ipc/client.ts 动态加载；业务代码禁止直接 import（ESLint 强制）。
 *   生产产物不得包含本目录的任何模块（FA-12：vite.config.ts 构建护栏 + scripts/fe-assert-no-mock.mjs 特征串扫描）。
 * - 与真实 IPC 实现同一个 IpcBackend 接口：123 个命令 + 10 个事件（信封 `{ v: 1, ts, data }`）。失败时以后端
 *   AppError 的序列化形状 `{ code, message, detail?, retryable }` reject，由 client.ts 统一转换为 AppError。
 * - URL 参数 `?theme=&stage=&sidebar=&drawer=` 固定界面状态（./params.ts）。舞台内置的 span 保持静态，便于截图；
 *   只有经 run_start 新建的 span 会按时间线推进（queued → running → done / failed）。
 * - 别名解析按定稿 §7.5 的顺序复刻（含本机策略锁定的 L1/L2/L3/L5），便于前端在后端就绪前覆盖各错误码分支。
 *   这是开发态模拟，**不是事实来源**：一切以 BE-03 / BE-07 / BE-10 的真实实现为准；回复内容不代表真实 CLI 输出。
 */

import {
  REMOTE_PROJECT_ID_RE,
  BUILTIN_WORKFLOW_ID,
  EFFORTS,
  IPC_VERSION,
  LIMITS,
  REMOTE_CANCELLABLE_STATES,
  ROLES,
  isActiveSpanState,
  isNativeCommand,
  isTerminalOrchestrationState,
  type AgentEventDto,
  type AliasEffortView,
  type AliasView,
  type AppErrorPayload,
  type ArtifactContent,
  type AuditLogView,
  type CliProbeResult,
  type CommandName,
  type CommandPreview,
  type CommandReq,
  type ConfirmGate,
  type Effort,
  type ErrorCode,
  type EventEnvelope,
  type EventName,
  type ExecutableView,
  type FileEntry,
  type IpcBackend,
  type LegacyRefPreview,
  type NodeConfigView,
  type OrchestrationRunView,
  type PluginStatusView,
  type Project,
  type RoleView,
  type ReviewConfig,
  type RunTarget,
  type SessionSummary,
  type SpanToolEvent,
  type TranscriptStream,
  type TurnView,
  type Unlisten,
  type WireCommandRes,
  type WireEventPayloadMap,
  type WireSettings,
  type WireSpanView,
  type WireTurnView,
  type WorkflowTemplateSpec,
} from '../types';
import {
  MOCK_DATA_URL,
  MOCK_NODE_PATH,
  MOCK_REMOTE_TRANSPORT,
  MOCK_SCRIPT_PATH,
  MOCK_SENTINEL,
  MOCK_TASK_PREFIX,
  REPLY_REMOTE,
  T0,
  buildAliasSnapshot,
  buildState,
  fileSet,
  parserCapsFor,
  recomputeSession,
  sha256Hex,
  sha256HexBytes,
  utf8Bytes,
  type MockFile,
  type MockState,
} from './fixtures';
import { mockBoardSnapshot } from './m2Board';
import { approvalHistory, canonical, requireGate } from './approval';
import { LEGACY_ISO_REF_NAMESPACE } from './legacyNamespace';
import {
  addMockStep, makeMockRun, mockSandboxOutput, mockTriage, newTaskCard, pauseMockRun,
  SANDBOX_FIXTURE_PATH, SANDBOX_FIXTURE_TEXT, seedM2Stage, syncMockTurn,
} from './m2Fixtures';
import { createFeatureSettingsMock, rejectFeatureSettingsPatch } from './m4FeatureSettings';
import { createMergeQueueMock } from './m4MergeQueue';
import { createRaceMock } from './m4Race';
import { createRaceReportMock } from './m4RaceReport';
import { createMemoryRulesMock } from './m4MemoryRules';
import { astGrepProbe } from './m4HardCheck';
import { createRoutingMock } from './m4Routing';
import { createSeatNetworkMock } from './m4SeatNetwork';
import { createEvidenceMock } from './m4Evidence';
import { parseMockParams, toDevUiHints, type MockUrlParams } from './params';
import {
  consentGet, consentGrant, createM1State, driverDelete, driverProbe, driverUpsert, mockPlacementError, policyUpdate, preflightCheck,
  type M1MockState,
} from './m1Policy';
import {
  createWorkflowState, mockStepKind, mockWorkflowRole, workflowClone, workflowDelete, workflowGet, workflowList,
  workflowSave, type WorkflowMockState,
} from './m2Workflows';
import { createDeviceHandlers, createDeviceState, type DeviceMockState } from './m4Devices';
import { createSlotSeatHandlers, createSlotSeatsState } from './n4SlotSeats';
import {
  cardVerificationsList, cardVerifyOverride, cardWorktreesList, createHarnessState, decisionGate, exeCapsList,
  exeCapsProbe, harvestFindingsList, switchSeatAdjustment, verifyProfileGet,
} from './m1Harness';
import { dependencyGraph, topoOrder } from '../../lib/workflowGraph';

export { MOCK_STAGES, STAGE_SPECS, parseMockParams, toDevUiHints } from './params';
export {
  MOCK_CONSENT_VERSION, parseConsentParam, parsePolicyParam, parsePreflightParam, validateDriverSpec,
} from './m1Policy';
export type { ForcedPreflight, M1MockState } from './m1Policy';
export { builtinLayoutDesignTemplate, createWorkflowState } from './m2Workflows';
export type { WorkflowMockState } from './m2Workflows';
export { DEMO_DEVICE_ID, MOCK_SHARE_ADDRESS, createDeviceState } from './m4Devices';
export type { DeviceMockState } from './m4Devices';
export type { MockUrlParams, StageSpec } from './params';
export { MOCK_SENTINEL } from './fixtures';
export type { MockState } from './fixtures';

/* ───────────────────────── 常量 ───────────────────────── */

const DEFAULT_SESSION_TITLE = '新会话';
const DEFAULT_LATENCY_MS = 24;
/** 命令往返延迟（latencyScale = 1 时）；cli_probe 在内部按 live / 被动分别模拟。 */
const LATENCY_MS: Partial<Record<CommandName, number>> = {
  app_info: 8,
  app_mark_ready: 4,
  project_files: 40,
  artifact_read: 60,
  run_start: 60,
  aliases_reload: 120,
  cli_probe: 0,
};
/**
 * artifact_read 按文件类别的预览上限（与 src/ipc/bindings/ArtifactReadReq.ts 对齐，G0 R3）：
 * 省略 maxPreviewBytes 时即为上限；显式 n 取 min(n, 上限)；n = 0 → INVALID_ARGUMENT；binary 永不返回内容。
 */
const PREVIEW_LIMITS: Readonly<Record<'text' | 'image', number>> = {
  text: LIMITS.artifactTextPreviewMaxBytes,
  image: LIMITS.artifactImagePreviewMaxBytes,
};
const THEMES: readonly string[] = ['dark', 'light', 'system'];

/**
 * VER-FE-06 走查项（FE-07 修复）：mock 的「DB」drawerWidth 与前端 localStorage 镜像对齐。
 * 真实后端的 settings 落在 SQLite，重载后仍在；mock 后端随文档重建，若每次都回到 400px 就会在 boot 的
 * hydrateFromSettings 中覆盖镜像里用户调过的宽度。因此：创建 mock 时以镜像为「已持久化的 DB 值」，
 * settings_update{drawerWidth} 时同步回写镜像。全新 profile（无镜像）仍是 400px；URL `?drawerWidth=` 覆盖优先。
 * 键名与范围必须与 src/state/ui.ts 的 DRAWER_WIDTH_STORAGE_KEY / DRAWER_WIDTH 保持一致（mock 不反向依赖 state 层）。
 */
const DRAWER_WIDTH_MIRROR_KEY = 'arrangement-studio:drawer-width';
const DRAWER_WIDTH_RANGE = { min: 300, max: 680 } as const;
const DRAWER_WIDTH_RE = /^\s*\d{1,5}\s*$/;

/** FE-07：live 探针（被动 / live）每个 executable 的模拟耗时（ms）。 */
const PROBE_DURATION_MS: Readonly<Record<string, { passive: number; live: number }>> = {
  agy: { passive: 180, live: 4200 },
  codex: { passive: 240, live: 5100 },
  // 缺省远端传输的通道行（被动 = doctor + nodes list；live = 远端最小探针任务）
  [MOCK_REMOTE_TRANSPORT]: { passive: 620, live: 9800 },
};

/**
 * 远端传输 ID：别名快照中的非本机 runner 与节点上报的非本机 runner（与 state/nodes · remoteTransportIds 同口径）。
 * 它们在 cli_status 中以通道行出现，不属于本机 CLI；不写死任何特定传输。
 */
function remoteTransportsOf(state: MockState): Set<string> {
  const ids = new Set<string>();
  for (const runner of state.aliases.runners) if (runner.id !== 'local') ids.add(runner.id);
  for (const node of state.nodes) if (node.runner !== 'local') ids.add(node.runner);
  return ids;
}
/** D-05 代码内置下限（mock 仅用于 meta 行展示）。 */
const ENV_STRIP_FLOOR: readonly string[] = ['*_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
/** 定稿 §7.2 远端 runner 的 invoke.promptSuffix。 */
const REMOTE_PROMPT_SUFFIX =
  '【Arrangement Studio · M1 只读对话】本轮只作答，请勿创建、修改或删除任何文件；完成后以 task_report(status="succeeded") 提交最终答复正文。';
const AGY_PROXY_HINT =
  'agy 返回 FAILED_PRECONDITION (400)：多为子进程未拿到代理环境变量。请配置 HTTPS_PROXY 后点击「一键复检」。';

const encoder = new TextEncoder();

/**
 * 远端要求人工批准（= arr_cnp::rpc::remote_redispatch_required）：CONFIRMATION_REQUIRED + reason = remote_redispatch，
 * 不带 digest——只能在远端管理端批准，前端不得代替用户补传确认（C-14）。
 */
const REMOTE_APPROVAL_DETAIL = Object.freeze({ reason: 'remote_redispatch', tier: 't2' });

/** M1-B05 · UD-10：遗留引用清理的目标约束（= crates/arr-kernel/src/sandbox/legacy_refs.rs）。 */
const LEGACY_REF_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LEGACY_REFS_MAX_TARGETS = 128;
const LEGACY_REFS_CLEANUP_SUMMARY = 'Confirm deletion of the selected legacy Git refs';

/* ───────────────────────── 通用工具 ───────────────────────── */

/** 以后端 AppError 的序列化形状 reject（与 Tauri invoke 的失败形状一致）。 */
function fail(code: ErrorCode, message: string, detail?: unknown, retryable = false): never {
  const payload: AppErrorPayload = { code, message, retryable };
  if (detail !== undefined) payload.detail = detail;
  throw payload;
}

/**
 * 必填的分页 limit（bindings 中 ProjectFilesReq / TranscriptPageReq 的 limit 均为必填，G0 R3）：
 * 缺省、非整数或越界一律 INVALID_ARGUMENT，不再静默回落默认页大小。
 */
function requirePageLimit(limit: unknown, max: number): number {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > max) {
    fail('INVALID_ARGUMENT', `limit 为必填项，且必须是 1..${max} 的整数`, { limit: limit ?? null, max });
  }
  return limit;
}

function validateReview(review: ReviewConfig): void {
  if (!review || [review.master, review.r1, review.r2, review.r3].some((value) => typeof value !== 'boolean') ||
    (review.r3Limit !== 1 && review.r3Limit !== 2)) {
    fail('INVALID_ARGUMENT', 'Invalid review config');
  }
}

function readToolCursor(raw: string): { occurredAt: number; id: string } {
  try {
    const match = /^(-?\d+):(.+)$/.exec(atob(raw));
    if (match && Number.isSafeInteger(Number(match[1]))) return { occurredAt: Number(match[1]), id: match[2] };
  } catch {
    // The cursor is opaque and malformed values must not silently restart the page.
  }
  return fail('INVALID_ARGUMENT', 'Invalid tool event cursor');
}

function compareToolPosition(a: Pick<SpanToolEvent, 'occurredAt' | 'id'>, b: Pick<SpanToolEvent, 'occurredAt' | 'id'>): number {
  return a.occurredAt - b.occurredAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** 模拟 IPC 序列化边界：返回 / 推送的数据与 mock 内部状态完全隔离（也会像 serde 一样丢弃 undefined 字段）。 */
function wire<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function isAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\') || path.startsWith('/');
}

/** 项目内相对路径规范化；绝对路径、盘符或含 `..` 时返回 null（→ PATH_OUTSIDE_PROJECT）。 */
function normalizeRel(relPath: string): string | null {
  if (typeof relPath !== 'string') return null;
  const trimmed = relPath.trim();
  if (trimmed === '' || isAbsolutePath(trimmed) || /^[A-Za-z]:/.test(trimmed)) return null;
  const parts = trimmed
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  return parts.join('/');
}

function rootKey(path: string): string {
  return path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function excerpt(text: string, max: number, ellipsis = true): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, max).join('') + (ellipsis ? '…' : '');
}

function splitChunks(text: string, parts: number): string[] {
  const chars = Array.from(text);
  const size = Math.max(1, Math.ceil(chars.length / parts));
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

function randomHex(length: number): string {
  let out = '';
  while (out.length < length) out += Math.floor(Math.random() * 16).toString(16);
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/* ── FE-06：文件字节 / 大小 / 全文件哈希（bytes 覆盖 text；virtualBytes 不生成内容；按文件对象缓存） ── */

const sizeCache = new WeakMap<MockFile, number>();
const shaCache = new WeakMap<MockFile, string>();

function fileBytes(file: MockFile): Uint8Array {
  return file.bytes ?? encoder.encode(file.text);
}

function fileSize(file: MockFile): number {
  if (file.virtualBytes !== undefined) return file.virtualBytes;
  if (file.bytes !== undefined) return file.bytes.length;
  let size = sizeCache.get(file);
  if (size === undefined) {
    size = utf8Bytes(file.text);
    sizeCache.set(file, size);
  }
  return size;
}

/** verified 语义：全文件哈希；虚拟大文件用确定性的占位哈希（mock 不生成其内容）。 */
function fileSha256(file: MockFile, bytes: Uint8Array | null): string {
  if (file.virtualBytes !== undefined) {
    return sha256Hex(`${MOCK_SENTINEL}:virtual:${file.relPath}:${file.virtualBytes}`);
  }
  let sha = shaCache.get(file);
  if (sha === undefined) {
    sha = sha256HexBytes(bytes ?? fileBytes(file));
    shaCache.set(file, sha);
  }
  return sha;
}

/**
 * UTF-8 解码（与后端约定一致）：先严格解码；遇到非法字节回落为替换字符并标记 utf8Lossy。
 * 截断时以流式模式解码——截断点落在多字节字符中间不算非法，残缺尾字节直接舍弃。
 * TextDecoder 缺省剥离开头的 UTF-8 BOM（N-1：sha256 仍是含 BOM 的全文件哈希）。
 */
function decodeUtf8(bytes: Uint8Array, truncated: boolean): { content: string; lossy: boolean } {
  try {
    return { content: new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated }), lossy: false };
  } catch {
    let content = new TextDecoder('utf-8').decode(bytes);
    if (truncated) content = content.replace(/�+$/u, '');
    return { content, lossy: true };
  }
}

/** 由文件清单派生目录项，按相对路径排序（FE-00 提议的 FileEntry 形状）。 */
function listEntries(files: readonly MockFile[]): FileEntry[] {
  const dirs = new Map<string, number>();
  for (const file of files) {
    const parts = file.relPath.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/');
      dirs.set(dir, Math.max(dirs.get(dir) ?? 0, file.modifiedAt));
    }
  }
  const entries: FileEntry[] = [
    ...[...dirs].map(([relPath, modifiedAt]) => ({
      relPath,
      name: baseName(relPath),
      kind: 'dir' as const,
      bytes: null,
      modifiedAt,
    })),
    ...files.map((file) => ({
      relPath: file.relPath,
      name: baseName(file.relPath),
      kind: 'file' as const,
      bytes: fileSize(file),
      modifiedAt: file.modifiedAt,
    })),
  ];
  return entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

/** 定稿 §6.7：取最近 ≤ maxTurns 轮已完成 turn；超过 maxBytes 时从最早一轮起整轮丢弃。 */
function pickHistory(
  turns: readonly TurnView[],
  maxTurns: number,
  maxBytes: number,
): { turns: TurnView[]; bytes: number } {
  const picked: TurnView[] = [];
  let bytes = 0;
  for (let i = turns.length - 1; i >= 0 && picked.length < maxTurns; i -= 1) {
    const turn = turns[i];
    if (turn.replyText === null) continue;
    const size = utf8Bytes(turn.userPrompt) + utf8Bytes(turn.replyText);
    if (bytes + size > maxBytes) break;
    picked.unshift(turn);
    bytes += size;
  }
  return { turns: picked, bytes };
}

/** 定稿 §6.7 的 prompt 组装顺序：[历史对话] → [本轮请求] → [引用文件] → [运行约束]。 */
function assemblePrompt(
  history: readonly TurnView[],
  prompt: string,
  refs: readonly string[],
  suffix: string | null,
): string {
  const parts: string[] = [];
  if (history.length > 0) {
    parts.push(
      `[历史对话]\n${history.map((t) => `用户：${t.userPrompt}\n助手：${t.replyText ?? ''}`).join('\n\n')}`,
    );
  }
  parts.push(`[本轮请求]\n${prompt}`);
  if (refs.length > 0) parts.push(`[引用文件]\n${refs.map((r) => `- ${r}`).join('\n')}`);
  if (suffix) parts.push(`[运行约束]\n${suffix}`);
  return parts.join('\n\n');
}

/* ───────────────────────── 别名解析（定稿 §7.5 的 mock 复刻） ───────────────────────── */

interface Resolved {
  roleView: RoleView;
  alias: AliasView;
  effort: Effort;
  effortView: AliasEffortView;
  cliModel: string;
  node: NodeConfigView;
  executable: ExecutableView;
}

function resolveTarget(state: MockState, target: RunTarget, confirm?: ConfirmGate): Resolved {
  const snap = state.aliases;
  if (typeof target !== 'object' || target === null) fail('INVALID_ARGUMENT', '缺少 target');
  if (!(ROLES as readonly string[]).includes(target.role)) {
    fail('ROLE_UNKNOWN', `未知角色：${String(target.role)}`, { role: target.role });
  }
  const roleView = snap.roles.find((r) => r.id === target.role);
  if (!roleView) fail('ROLE_UNKNOWN', `别名快照中没有角色：${target.role}`, { role: target.role });

  const aliasId = target.alias ?? roleView.default.alias;
  const effort = target.effort ?? roleView.default.effort;
  const nodeId = target.node ?? roleView.default.node;

  // ② alias
  const alias = snap.aliases.find((a) => a.id === aliasId);
  if (!alias) fail('ALIAS_NOT_FOUND', `别名不存在：${aliasId}`, { alias: aliasId });
  if (!roleView.aliases.includes(alias.id)) {
    fail('ALIAS_NOT_ALLOWED_FOR_ROLE', `角色 ${roleView.id} 不允许使用别名 ${alias.id}`, {
      role: roleView.id,
      alias: alias.id,
    });
  }
  if (!alias.enabled) fail('ALIAS_DISABLED', `别名 ${alias.id} 已禁用`, { alias: alias.id });
  if (!roleView.providers.includes(alias.provider)) {
    fail('CROSS_PROVIDER_FORBIDDEN', `角色 ${roleView.id} 不允许厂商 ${alias.provider}`, {
      role: roleView.id,
      provider: alias.provider,
    });
  }

  // ③ effort：不降级
  if (!(EFFORTS as readonly string[]).includes(effort)) {
    fail('INVALID_ARGUMENT', `effort 取值非法：${String(effort)}`);
  }
  const effortView = alias.efforts.find((e) => e.effort === effort);
  if (!effortView || !roleView.efforts.includes(effort)) {
    fail('EFFORT_UNSUPPORTED', `${alias.id} 不支持 effort ${effort}（不做降级）`, {
      alias: alias.id,
      effort,
    });
  }
  if (effortView.verified === 'pending') {
    fail('MODEL_UNVERIFIED', `${alias.id}·${effort} 尚未实测（pending），不可选`, {
      alias: alias.id,
      effort,
    });
  }

  // ④ node（L1 / L2）。u01-locked 舞台模拟「伪造快照绕过加载器」：L1/L2 失效，交由 L5 兜底。
  const node = snap.nodes.find((n) => n.id === nodeId);
  const forged =
    state.forgedLocalAnthropic && node?.runner === 'local' && alias.provider === 'anthropic';
  if (
    !node ||
    !node.enabled ||
    (!forged && (!roleView.nodes.includes(node.id) || !node.providers.includes(alias.provider)))
  ) {
    fail('NODE_UNAVAILABLE', `节点 ${nodeId} 对角色 ${roleView.id} 不可用`, {
      role: roleView.id,
      node: nodeId,
    });
  }

  const placement = mockPlacementError(snap.policies.placementRules ?? [], {
    provider: alias.provider, executable: alias.executable, model: effortView.cliModel ?? alias.cliModel,
    deviceId: node.id, local: node.runner === 'local',
  });
  if (placement?.code === 'CONFIRMATION_REQUIRED') {
    // M1-B06 PlacementConfirm：服务端签发带摘要的 placement_confirm 挑战（范围 = 规则 + 设备 + 可执行项 + 厂商 + 模型）；
    // 调用方把用户确认后的门票原样作为 confirm 回传即放行，门票与本次放置不符则 CONFIRM_DIGEST_MISMATCH。
    const { ruleId, summary } = placement.detail as { ruleId: string; summary: string };
    requireGate('placement_confirm', {
      ruleId, deviceId: node.id, executable: alias.executable, provider: alias.provider,
      model: effortView.cliModel ?? alias.cliModel ?? null,
    }, confirm, summary, { ruleId });
  } else if (placement) {
    fail(placement.code, placement.message, placement.detail);
  }

  // ⑥ 按 runner 分支
  const executable = snap.executables.find((x) => x.id === alias.executable);
  if (!executable || !executable.enabled) {
    fail('EXECUTABLE_DISABLED', `executable ${alias.executable} 未启用`, {
      executable: alias.executable,
    });
  }
  if (node.runner === 'local') {
    if (!executable.localEnabled) {
      fail('EXECUTABLE_DISABLED', `${executable.id} 不允许在本机运行（${executable.localDisabledReason ?? '已禁用'}）`, {
        executable: executable.id,
        reason: executable.localDisabledReason,
      });
    }
    const cli = state.cli.find((c) => c.executable === executable.id);
    if (cli?.state === 'missing') {
      fail('EXECUTABLE_NOT_FOUND', `PATH 中找不到 ${executable.id}`, { executable: executable.id });
    }
  } else {
    // 远端：节点的 runner 即远端传输 ID；能否承载该工具以节点按工具声明的 agents 为准（远端 agent = 工具 ID）
    const remoteTransport = snap.runners.find((r) => r.id === node.runner);
    if (!remoteTransport || !remoteTransport.enabled) {
      fail('REMOTE_UNAVAILABLE', '远端传输未启用', { runner: node.runner }, true);
    }
    if (!node.agents.includes(executable.id)) {
      fail('NODE_UNAVAILABLE', `节点 ${node.id} 不能执行 ${executable.id}`, {
        node: node.id,
        executable: executable.id,
      });
    }
  }

  // ⑦ cliModel
  const cliModel = effortView.cliModel ?? alias.cliModel;
  if (!cliModel) {
    fail('CONFIG_INVALID', `${alias.id}·${effort} 缺少 cliModel`, { alias: alias.id, effort });
  }
  return { roleView, alias, effort, effortView, cliModel, node, executable };
}

interface LocalTemplate {
  args(cliModel: string, effort: string): string[];
  promptDelivery: string;
  profileNote: string;
}

/** 定稿 §7.2 executables.*.invoke 的 mock 投影（readonly-chat profile 已并入）。 */
const LOCAL_TEMPLATES: Partial<Record<string, LocalTemplate>> = {
  agy: {
    args: (cliModel) => ['--print', '--output-format', 'stream-json', '--model', cliModel],
    promptDelivery: 'stdin（写入后立即关闭写端）',
    profileNote: 'readonly-chat：agy 的只读 / 禁写工具机制待实测（P-08）',
  },
  codex: {
    args: (cliModel, effort) => [
      'exec',
      '--json',
      '-m',
      cliModel,
      '-c',
      `model_reasoning_effort=${effort}`,
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '-',
    ],
    promptDelivery: 'stdin（argMarker "-"，写入后立即关闭写端）',
    profileNote: 'readonly-chat：--sandbox read-only / --skip-git-repo-check 待实测（P-06）',
  },
};

/**
 * 定稿 §7.2 远端 runner 的 invoke.createArgs（mock：缺省远端传输插件入口脚本 + 中立的 tasks create）；
 * 运行期占位符按 §6.3 #18–20 显示为 `<…>`（`<remoteProject>` 为 CommandPreview 契约既有占位符）。永不含 --confirm（V-20）。
 */
function remoteTransportArgs(remoteAgent: string, remoteNode: string, cliModel: string, effort: string): string[] {
  return [
    MOCK_SCRIPT_PATH,
    'tasks',
    'create',
    '--project',
    '<remoteProject>',
    '--agent',
    remoteAgent,
    '--node',
    remoteNode,
    '--model',
    cliModel,
    '--effort',
    effort,
    '--prompt-file',
    '<promptFile>',
    '--wait',
    '--json',
  ];
}

function buildPreview(state: MockState, r: Resolved): CommandPreview {
  const warnings: string[] = [];
  if (r.effortView.verified === 'listed') {
    warnings.push(`⚠ ${r.alias.id}·${r.effort} 为 listed：仅出现在模型列表中，尚未经 live 实测`);
  }
  const envRemoved = [
    ...new Set([...state.cli.flatMap((c) => c.apiKeyEnvMasked), 'ANTHROPIC_AUTH_TOKEN']),
  ].sort();

  if (r.node.runner !== 'local') {
    warnings.push(`远端执行：消耗 ${r.node.display} 额度，首包较慢`);
    return {
      program: 'node',
      resolvedPath: MOCK_NODE_PATH,
      // 远端 agent = 目标工具 ID（resolveTarget 已按节点 agents 校验），远端节点 = 节点 ID
      args: remoteTransportArgs(r.executable.id, r.node.id, r.cliModel, r.effort),
      promptDelivery: 'file-ref（--prompt-file；stdin 在 spawn 后立即关闭）',
      envRemoved,
      envSetKeys: [],
      warnings,
    };
  }

  const template = LOCAL_TEMPLATES[r.executable.id];
  const cli = state.cli.find((c) => c.executable === r.executable.id);
  if (template) warnings.push(template.profileNote);
  if (cli?.proxyEnv === 'missing') {
    warnings.push('未检测到 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY：agy 可能返回 FAILED_PRECONDITION (400)');
  }
  return {
    program: r.executable.id,
    resolvedPath: cli?.resolvedPath ?? null,
    args: template ? template.args(r.cliModel, r.effort) : [],
    promptDelivery: template?.promptDelivery ?? 'stdin',
    envRemoved,
    envSetKeys: [],
    warnings,
  };
}

function localReply(r: Resolved, prompt: string, refs: readonly string[], historyTurns: number, limits: MockState['aliases']['limits']): string {
  return [
    `**（mock 回复）${r.roleView.display} · ${r.alias.display} · ${r.effort}**`,
    '',
    `已收到：「${excerpt(prompt, 60)}」`,
    '',
    `- 路由：\`${r.alias.id}\` → \`${r.cliModel}\` @ ${r.node.display}（${r.node.runner}）`,
    `- 上文：携带 ${historyTurns} 轮（上限 ${limits.historyMaxTurns} 轮 / ${Math.round(limits.historyMaxBytes / 1024)} KiB）`,
    refs.length > 0 ? `- 引用：${refs.map((ref) => `\`${ref}\``).join('、')}` : '- 引用：无',
    '',
    '> 开发态回放数据，不代表真实 CLI 输出。',
  ].join('\n');
}

function remoteReply(r: Resolved, prompt: string, historyTurns: number): string {
  return [
    `**（mock 回复）${r.roleView.display} · ${r.alias.display} · ${r.effort} · ${r.node.display} · via ${r.node.runner}**`,
    '',
    REPLY_REMOTE,
    '',
    `- 已收到：「${excerpt(prompt, 60)}」`,
    `- 携带上文 ${historyTurns} 轮`,
    '',
    '> 开发态回放数据，不代表真实 CLI 输出。',
  ].join('\n');
}

/* ───────────────────────── 后端工厂 ───────────────────────── */

export interface MockBackendOptions {
  /** URL 查询串（`?theme=&stage=&sidebar=&drawer=`）；默认空串 = 默认舞台。 */
  search?: string;
  /** 延迟倍率：1 = 默认节奏（便于肉眼观察流式效果）；0 = 不等待（单测）。 */
  latencyScale?: number;
}

/** 沙箱合入记录（对齐 sandbox_merges 表：idempotency_key 唯一；state = applying / applied / failed）。 */
export interface MockSandboxMergeRecord {
  mergeId: string;
  idempotencyKey: string;
  /** 载荷摘要：三摘要 + 解析后的 attempt + 目标 + 排序后的越界审批路径 + allowRemerge。 */
  payloadDigest: string;
  state: 'applying' | 'applied' | 'failed';
  runId: string;
  taskCardId: string;
  attempt: number;
  targetWorktreeId: string | null;
  targetPath: string;
  receipt: WireCommandRes<'sandbox_merge_outputs'> | null;
}

/** 沙箱合入的 mock 状态（仅供单测与开发调试；业务代码只能经 IPC 命令读取）。 */
export interface MockSandboxMergeState {
  /** 合入记录；可把某条记录改为 applying / failed，模拟写入中断或上次失败。 */
  records: MockSandboxMergeRecord[];
  /** 目标目录的文件快照：targetPath → relPath → SHA-256（无条目 = 文件不存在）；合入成功后随之更新。 */
  targets: Map<string, Map<string, string>>;
  /** 目标中的符号链接 / 目录联接（不可覆写）：targetPath → relPath 集合。路径含 `.git` 段时同样不可覆写。 */
  links: Map<string, Set<string>>;
  /** 目标中已暂存（git add）的路径：与产出重叠时提交报 MERGE_CONFLICT（只读预览无法提前发现）。 */
  staged: Map<string, Set<string>>;
  /** 目标 Git HEAD 覆盖：targetPath → 提交 SHA；缺省时工作树取 baseSha、项目主目录为 NON_GIT。 */
  heads: Map<string, string>;
  /** 为 true 时下一次写盘失败（记录置 failed；同键重试报「上次失败」）。 */
  failNextApply: boolean;
}

export interface MockBackend extends IpcBackend {
  readonly kind: 'mock';
  readonly sentinel: typeof MOCK_SENTINEL;
  readonly params: MockUrlParams;
  /** 可变的 mock 内部状态（仅供单测与开发调试；业务代码只能经 IPC 命令读取）。 */
  readonly state: MockState;
  /** 沙箱合入状态机（幂等记录、目标文件快照与故障注入；仅供单测与开发调试）。 */
  readonly sandboxMerges: MockSandboxMergeState;
  /** V1.1 策略 / 授权 / 自定义 CLI / 预检的 mock 状态（仅供单测与开发调试）。 */
  readonly m1: M1MockState;
  /** V1.1 编排模板（内置黄金模板 + 用户自建）的 mock 状态（仅供单测与开发调试）。 */
  readonly workflows: WorkflowMockState;
  /** V1.2 跨端算力设备与本机算力共享的 mock 状态（仅供单测与开发调试）。 */
  readonly devices: DeviceMockState;
  readonly handledCommands: readonly CommandName[];
  /** 直接推送一个后端事件（开发调试用，例如模拟 `app:error`）。 */
  emit<E extends EventName>(event: E, data: WireEventPayloadMap[E]): void;
  /** 清理全部定时器与监听（测试隔离）。 */
  dispose(): void;
}

type Handler<C extends CommandName> = (
  req: CommandReq<C>,
) => WireCommandRes<C> | Promise<WireCommandRes<C>>;
type HandlerTable = { [C in CommandName]: Handler<C> };

/**
 * 中立 remote_* 命令共用的远端任务状态机（只经 viaTransport 按 transportId 调用；不是独立 IPC 命令，
 * 也不会出现在 handledCommands 中）。
 */
interface RemoteOps {
  remoteCancel(req: CommandReq<'remote_job_cancel'>['req']): void;
  remoteIsoGc(req: CommandReq<'remote_iso_gc'>['req']): WireCommandRes<'remote_iso_gc'>;
  remoteDiscard(req: CommandReq<'remote_job_discard'>['req']): WireCommandRes<'remote_job_discard'>;
  remoteInspect(req: CommandReq<'remote_job_inspect'>['req']): WireCommandRes<'remote_job_inspect'>;
  remoteDiff(req: CommandReq<'remote_job_diff'>['req']): WireCommandRes<'remote_job_diff'>;
  remoteRoutePreview(req: CommandReq<'remote_route_preview'>['req']): WireCommandRes<'remote_route_preview'>;
  remoteReview(req: CommandReq<'remote_job_review'>['req']): WireCommandRes<'remote_job_review'>;
  remoteMerge(req: CommandReq<'remote_job_merge'>['req']): WireCommandRes<'remote_job_merge'>;
}

interface SpanLocation {
  span: WireSpanView;
  turn: WireTurnView;
  sessionId: string;
}

interface RunContext {
  resolved: Resolved;
  prompt: string;
  refs: string[];
  historyTurns: number;
}

/**
 * FE-05：开发态 `?direct=` 覆盖 settings.debugDirectTarget（只影响 mock 的 settings_get；真实 IPC 以 DB 设置为准）。
 * 1 / true / on → 显示调试直连选择器；0 / false / off → 隐藏；缺省或无法识别 → 沿用舞台默认值（null）。
 */
export function parseDirectParam(search: string): boolean | null {
  let raw: string | null;
  try {
    raw = new URLSearchParams(search).get('direct');
  } catch {
    return null;
  }
  const value = raw?.trim().toLowerCase() ?? '';
  if (['1', 'true', 'on'].includes(value)) return true;
  if (['0', 'false', 'off'].includes(value)) return false;
  return null;
}

function clampMirrorWidth(value: number): number {
  return Math.min(DRAWER_WIDTH_RANGE.max, Math.max(DRAWER_WIDTH_RANGE.min, Math.round(value)));
}

function mirrorStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null; // 受限 WebView / 隐私模式
  }
}

/** VER-FE-06：localStorage 镜像中的抽屉宽度（夹到 300–680）；缺失、非法或不可用时返回 null。 */
export function readDrawerWidthMirror(): number | null {
  const storage = mirrorStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(DRAWER_WIDTH_MIRROR_KEY);
    return raw !== null && DRAWER_WIDTH_RE.test(raw) ? clampMirrorWidth(Number(raw)) : null;
  } catch {
    return null;
  }
}

function writeDrawerWidthMirror(width: number): void {
  const storage = mirrorStorage();
  if (!storage) return;
  try {
    storage.setItem(DRAWER_WIDTH_MIRROR_KEY, String(clampMirrorWidth(width)));
  } catch {
    // 写入失败不影响 mock 的 settings 返回值
  }
}

/** 截图用：`?drawerWidth=NNN` 覆盖 mock 的 DB 宽度（优先于镜像）；非法取值返回 null。 */
export function parseDrawerWidthParam(search: string): number | null {
  let raw: string | null;
  try {
    raw = new URLSearchParams(search).get('drawerWidth');
  } catch {
    return null;
  }
  return raw !== null && DRAWER_WIDTH_RE.test(raw) ? clampMirrorWidth(Number(raw)) : null;
}

/**
 * FE-07 截图 / 走查：`?modal=nodes` 在任意舞台打开 NodesModal（配合 `?nodesTab=aliases`、`?nodesConfirm=local|remote`）；
 * `?modal=none` 关闭舞台自带的模态（如 u01-locked）。缺省或无法识别 → 沿用舞台默认（null）。
 */
export function parseModalParam(search: string): 'nodes' | 'none' | null {
  let raw: string | null;
  try {
    raw = new URLSearchParams(search).get('modal');
  } catch {
    return null;
  }
  const value = raw?.trim().toLowerCase() ?? '';
  if (value === 'nodes') return 'nodes';
  if (['none', 'closed', '0', 'false'].includes(value)) return 'none';
  return null;
}

/* ───────────────────────── 审批审计演示夹具（`?audit=demo` / `?audit=broken`） ───────────────────────── */

export type AuditFixture = 'demo' | 'broken';

/**
 * 审批审计截图 / 走查（配合 `?drawer=audit&auditTab=approvals`）：
 * - `?audit=demo`：播种一组覆盖各动作 / 档位 / 结果的审批记录（连同创世记录共 24 条，多于一页 20 条，可演示「加载更多」）；
 * - `?audit=broken`：在 demo 基础上模拟一条已落链记录在落链后被改写（哈希未重算），approval_audit_verify 在该序号报告断裂。
 * 缺省或无法识别 → null：不播种，既有舞台与 approval_audit_* 的行为保持不变。
 * mock 的 record() 只记录桌面端操作，按渠道 / 设备筛选随行设备时为空结果（用于走查空态）。
 */
export function parseAuditParam(search: string): AuditFixture | null {
  let raw: string | null;
  try {
    raw = new URLSearchParams(search).get('audit');
  } catch {
    return null;
  }
  const value = raw?.trim().toLowerCase() ?? '';
  return value === 'demo' || value === 'broken' ? value : null;
}

type ApprovalHistory = ReturnType<typeof approvalHistory>;
type ApprovalAuditView = Pick<ApprovalHistory, 'list' | 'verify'>;

/** 播种演示记录；返回 `?audit=broken` 要篡改的序号（一条 SANDBOX_MERGE_STALE 驳回记录）。 */
function seedApprovalDemo(approvals: ApprovalHistory): number {
  const target = 'D:\\mock-app-data\\worktrees\\run-audit-demo';
  const challenge = (reason: string, tier: string) => ({
    code: 'CONFIRMATION_REQUIRED',
    detail: { reason, tier, summary: '请确认本次操作', digest: 'c'.repeat(64) },
  });
  const merged = (mergeId: string, forcedOutOfScope: string[], error: string | null = null) =>
    ({ mergeId, targetPath: target, forcedOutOfScope, error });
  approvals.record('consent.decide', 'remote_dispatch', 't1', 'succeeded', { previous_value: null, new_value: { granted: true } });
  approvals.record('policy.update', 'standard', 't2', 'rejected', challenge('policy_change', 't2'));
  approvals.record('policy.update', 'standard', 't2', 'succeeded', { previous_value: 'strict', new_value: 'standard' });
  approvals.record('placement.confirm', 'span-audit-demo-1', 't2', 'succeeded', { reason: 'placement_confirm' });
  approvals.record('decision.resolve', 'decision-audit-demo-1', 't1', 'succeeded',
    { previous_value: { state: 'pending', rev: 3 }, choice: 'retry_step', runId: 'run-audit-demo' }, 'req-audit-demo-0001');
  approvals.record('decision.resolve', 'decision-audit-demo-1', 't1', 'replayed', {}, 'req-audit-demo-0001');
  approvals.record('decision.resolve', 'decision-audit-demo-2', 't1', 'stale',
    { code: 'DECISION_STALE', detail: { currentRev: 5 } }, 'req-audit-demo-0002');
  approvals.record('decision.resolve', 'decision-audit-demo-3', 't2', 'rejected',
    challenge('accept_blocking_review', 't2'), 'req-audit-demo-0003');
  approvals.record('decision.resolve', 'decision-audit-demo-3', 't2', 'succeeded',
    { previous_value: { state: 'pending', rev: 1 }, choice: 'accept', runId: 'run-audit-demo' }, 'req-audit-demo-0003');
  approvals.record('merge.apply', 'card-audit-demo-1', 't2', 'rejected', challenge('sandbox_merge', 't2'), 'merge-key-audit-demo-0001');
  approvals.record('merge.apply', 'card-audit-demo-1', 't2', 'succeeded', merged('merge-audit-demo-1', []), 'merge-key-audit-demo-0001');
  approvals.record('merge.apply', 'card-audit-demo-1', 't2', 'replayed', {}, 'merge-key-audit-demo-0001');
  const stale = approvals.record('merge.apply', 'card-audit-demo-2', 't2', 'rejected',
    { code: 'SANDBOX_MERGE_STALE', detail: { expectedTargetHead: 'a'.repeat(40) } }, 'merge-key-audit-demo-0002');
  approvals.record('merge.apply', 'card-audit-demo-3', 't3', 'rejected',
    challenge('out_of_scope_merge', 't3'), 'merge-key-audit-demo-0003');
  approvals.record('merge.apply', 'card-audit-demo-3', 't3', 'succeeded',
    merged('merge-audit-demo-3', ['docs/notes.md']), 'merge-key-audit-demo-0003');
  approvals.record('merge.apply', 'card-audit-demo-4', 't2', 'rejected',
    merged('merge-audit-demo-4', [], 'MERGE_CONFLICT'), 'merge-key-audit-demo-0004');
  approvals.record('worktree.discard', 'wt-audit-demo-1', 't2', 'rejected', challenge('discard_worktree', 't2'));
  approvals.record('worktree.discard', 'wt-audit-demo-1', 't2', 'succeeded',
    { previous_value: { discardedAt: null }, discardedAt: T0, phase: 'logical_discard' });
  approvals.record('worktree.discard', 'wt-audit-demo-1', 't2', 'rejected', { code: 'PROCESS_EXIT_NONZERO', phase: 'git_cleanup' });
  approvals.record('worktree.discard', 'wt-audit-demo-1', 't2', 'replayed', {});
  approvals.record('policy.update', 'permissive', 't2', 'forbidden', { code: 'GUARD_FORBIDDEN', detail: null });
  approvals.record('consent.decide', 'remote_dispatch', 't1', 'succeeded',
    { previous_value: { granted: true }, new_value: { granted: false } });
  approvals.record('placement.confirm', 'span-audit-demo-2', 't2', 'rejected', challenge('placement_confirm', 't2'));
  return stale;
}

/**
 * `?audit=broken`：第 seq 条记录在落链后被改写（哈希未重算）。list 返回改写后的内容（筛选字段不变，结果集一致）；
 * verify 与真实实现的报告语义一致：checked 含首条失败记录，head 为最后一条通过校验的记录。
 */
function tamperedApprovalView(approvals: ApprovalHistory, seq: number): ApprovalAuditView {
  return {
    list: (req) =>
      approvals.list(req).map((row) => {
        if (row.seq !== seq) return row;
        const detail = typeof row.entry.detail === 'object' && row.entry.detail !== null ? row.entry.detail : {};
        return { ...row, entry: { ...row.entry, detail: { ...detail, tampered: '落链后被改写（演示）' } } };
      }),
    verify: () => {
      const report = approvals.verify();
      if (report.first_broken_seq !== null || report.head_seq === null || report.head_seq < seq) return report;
      const [head] = approvals.list({ beforeSeq: seq, limit: 1 });
      return { checked: seq, head_seq: head?.seq ?? null, head_hash: head?.entry_hash ?? null, first_broken_seq: seq };
    },
  };
}

/** FE-07：探测结果的 detail（mock 文案，不代表真实 CLI 输出）；`channel` = 该行是远端传输的通道行。 */
function probeDetail(cli: MockState['cli'][number], live: boolean, ok: boolean, channel: boolean): string | null {
  if (!ok) return cli.detail;
  if (channel) {
    return live
      ? 'live：经远端传输在远端节点创建最小探针任务并等待回执（mock · 已消耗远端额度）'
      : 'doctor --json + nodes list --json：ok（mock · 被动，不消耗额度）';
  }
  return live
    ? 'live：最小 prompt 真实往返一次（mock · 已消耗模型配额）'
    : `--version：${cli.version ?? '未记录'}（mock · 被动，不消耗配额）`;
}

export function createMockBackend(options: MockBackendOptions = {}): MockBackend {
  const params = parseMockParams(options.search ?? '');
  const scale = Math.max(0, options.latencyScale ?? 1);
  const state = buildState(params);
  const featureSettings = createFeatureSettingsMock();
  const mergeQueue = createMergeQueueMock(fail);
  seedM2Stage(state, params.stage);
  // V1.1：策略预设投影到别名快照 / cli_status / node_status（既有舞台 = strict，onboarding = standard）
  const m1 = createM1State(params.stage, options.search ?? '', state);
  const workflows = createWorkflowState();
  const harness = createHarnessState();
  const devices = createDeviceState();
  const direct = parseDirectParam(options.search ?? '');
  if (direct !== null) state.settings = { ...state.settings, debugDirectTarget: direct };
  // VER-FE-06：DB 宽度 = URL 覆盖 → localStorage 镜像（上次持久化的值）→ 400px 缺省
  const persistedWidth = parseDrawerWidthParam(options.search ?? '') ?? readDrawerWidthMirror();
  if (persistedWidth !== null) state.settings = { ...state.settings, drawerWidth: persistedWidth };
  const modalParam = parseModalParam(options.search ?? '');
  const auditFixture = parseAuditParam(options.search ?? '');
  const listeners = new Map<EventName, Set<(raw: unknown) => void>>();
  const timers = new Map<string, Set<ReturnType<typeof setTimeout>>>();
  const recording = new Set<string>();
  const waitRequests = new Set<string>();
  const runTimeline = new Map<string, import('../types').RunEventView[]>();
  const traces = new Map<string, string>();
  let serial = 100;
  let changedRun = false;
  let disposed = false;

  for (const warning of params.warnings) console.warn(`[ipc:mock] ${warning}`);

  const nextId = (prefix: string): string => {
    serial += 1;
    return `${prefix}-${serial}`;
  };

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms * scale);
    });

  /* ── 事件 ── */

  function emit<E extends EventName>(event: E, data: WireEventPayloadMap[E]): void {
    if (disposed) return;
    const set = listeners.get(event);
    if (!set || set.size === 0) return;
    const envelope: EventEnvelope<WireEventPayloadMap[E]> = { v: 1, ts: Date.now(), data: wire(data) };
    // 与 Tauri 一样异步投递；投递时再取一次快照，避免已退订的 handler 收到事件
    queueMicrotask(() => {
      for (const handler of [...set]) handler(envelope);
    });
  }

  /* ── 定时器（按 span 归组，取消时整组清除） ── */

  function schedule(spanId: string, delayMs: number, fn: () => void): void {
    const set = timers.get(spanId) ?? new Set<ReturnType<typeof setTimeout>>();
    timers.set(spanId, set);
    const handle = setTimeout(() => {
      set.delete(handle);
      if (set.size === 0 && timers.get(spanId) === set) timers.delete(spanId);
      if (!disposed) fn();
    }, delayMs * scale);
    set.add(handle);
  }

  function clearTimers(spanId: string): void {
    const set = timers.get(spanId);
    if (!set) return;
    for (const handle of set) clearTimeout(handle);
    timers.delete(spanId);
  }

  /* ── 状态访问 ── */

  function requireProject(id: string): Project {
    const project = state.projects.find((p) => p.id === id);
    if (!project) fail('NOT_FOUND', `项目不存在：${id}`, { projectId: id });
    return project;
  }

  function requireSession(id: string): SessionSummary {
    const summary = state.sessions.find((s) => s.id === id);
    if (!summary) fail('NOT_FOUND', `会话不存在：${id}`, { sessionId: id });
    return summary;
  }

  function findSpan(spanId: string): SpanLocation | null {
    for (const [sessionId, turns] of state.turns) {
      for (const turn of turns) {
        const span = turn.spans.find((s) => s.id === spanId);
        if (span) return { span, turn, sessionId };
      }
    }
    return null;
  }

  function requireSpan(spanId: string): SpanLocation {
    const loc = findSpan(spanId);
    if (!loc) fail('NOT_FOUND', `span 不存在：${spanId}`, { spanId });
    return loc;
  }

  function checkRemoteId(id: string): void {
    if (!REMOTE_PROJECT_ID_RE.test(id) || id.startsWith('-')) fail('UNSAFE_ARGUMENT', 'Invalid remote identifier');
  }

  function checkRemoteAuth(): void {
    if (state.nodes.some((node) => node.detail === 'REMOTE_AUTH_FAILED')) {
      fail('REMOTE_AUTH_FAILED', '请重新登录远端传输服务并刷新会话。');
    }
  }

  /* ── V1.2 · 外部传输插件（plugin_list）与中立 remote_* 的传输路由 ── */

  /** 当前远端命令作用的传输 ID：只由 viaTransport 在一次 remote_* 调用期间临时设置。 */
  let transport = '';
  const REMOTE_JOB_CAPS = [
    'inspect', 'diff', 'review', 'merge', 'discard', 'cancel', 'route_preview', 'iso_gc',
  ];

  /** 每个非本机 runner 视为一个外部传输插件；`?stage=no-plugins` 时全部未安装。 */
  function mockPlugins(): PluginStatusView[] {
    const missing = params.stage === 'no-plugins';
    return state.aliases.runners
      .filter(({ id }) => id !== 'local')
      .map((runner): PluginStatusView => ({
        id: runner.id,
        name: runner.display,
        state: missing ? 'not-installed' : 'loaded',
        transports: [runner.id],
        capabilities: missing
          ? { invoke: false, abort: false, remoteJobs: [] }
          : { invoke: true, abort: true, remoteJobs: [...REMOTE_JOB_CAPS] },
        detail: missing ? 'Optional transport plugin is not installed (mock)' : null,
      }));
  }

  /** remote_* → 校验 transportId 已加载，再以该传输复用 bridge_* 的 mock 状态机（所有 bridge 处理器均为同步）。 */
  function viaTransport<T>(transportId: unknown, run: () => T): T {
    if (typeof transportId !== 'string' || transportId.trim() === '') fail('INVALID_ARGUMENT', 'transportId is required');
    if (transportId === 'local') fail('INVALID_ARGUMENT', 'The local transport has no remote tasks', { transportId });
    const plugin = mockPlugins().find(({ transports }) => transports.includes(transportId));
    if (!plugin || plugin.state !== 'loaded') {
      fail('REMOTE_UNAVAILABLE', `Transport ${transportId} is not loaded`, { transportId }, true);
    }
    const previous = transport;
    transport = transportId;
    try {
      return run();
    } finally {
      transport = previous;
    }
  }

  /* ── M1-B05 · UD-10：遗留隔离引用两步清理（preview → 用户二次确认 → cleanup；mock 复刻 legacy_refs.rs） ── */

  /** 本项目遗留命名空间下的引用（按 ID 排序）；只读 state.legacyRefs，不与活跃远端 remote_iso_gc 混用。 */
  function legacyRefPreview(projectId: string): LegacyRefPreview[] {
    return state.legacyRefs
      .filter((ref) => ref.projectId === projectId && ref.refName.startsWith(LEGACY_ISO_REF_NAMESPACE))
      .map((ref): LegacyRefPreview => {
        const span = ref.spanId === null ? undefined : findSpan(ref.spanId)?.span;
        const blockedReason = ref.currentSha === null ? 'already_cleaned'
          : span && isActiveSpanState(span.state) ? 'span_active' : null;
        return {
          id: ref.refName,
          projectId: ref.projectId,
          state: ref.origin === 'recorded' ? ref.state : null,
          origin: ref.origin,
          baseSha: ref.baseSha,
          currentSha: ref.currentSha,
          createdAt: span?.queuedAt ?? null,
          // mock 口径：引用未越过基线提交即视为已包含在 HEAD 中
          mergedIntoHead: ref.currentSha !== null && ref.currentSha === ref.baseSha,
          cleanable: blockedReason === null,
          blockedReason,
        };
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  /** 校验目标 → 比对预览（不可清理 / SHA 已变 → DECISION_STALE）→ 确认门（LegacyRefCleanup）→ 按 SHA 比较删除并写审批审计。 */
  function legacyRefsCleanup(req: CommandReq<'legacy_refs_cleanup'>): WireCommandRes<'legacy_refs_cleanup'> {
    const project = requireProject(req?.projectId);
    const targets = Array.isArray(req.targets) ? req.targets : null;
    if (targets === null || targets.length === 0 || targets.length > LEGACY_REFS_MAX_TARGETS) {
      fail('INVALID_ARGUMENT', `Select 1..${LEGACY_REFS_MAX_TARGETS} legacy refs to clean up`);
    }
    const seen = new Set<string>();
    for (const target of targets) {
      const id = typeof target?.id === 'string' ? target.id : '';
      if (id.length <= LEGACY_ISO_REF_NAMESPACE.length || !id.startsWith(LEGACY_ISO_REF_NAMESPACE) || seen.has(id)
        || typeof target.expectedSha !== 'string' || !LEGACY_REF_SHA_RE.test(target.expectedSha)) {
        fail('INVALID_ARGUMENT', 'Invalid legacy ref cleanup target', { id: id || null });
      }
      seen.add(id);
    }
    const rows = new Map(legacyRefPreview(project.id).map((row) => [row.id, row]));
    const selected = targets.map((target) => {
      const row = rows.get(target.id);
      if (!row || !row.cleanable || row.currentSha !== target.expectedSha) {
        fail('DECISION_STALE', 'The legacy ref changed after the preview; refresh the preview and review again', {
          id: target.id, currentSha: row?.currentSha ?? null, blockedReason: row?.blockedReason ?? 'ref_missing',
        });
      }
      return { id: target.id, expectedSha: target.expectedSha, mergedIntoHead: row.mergedIntoHead };
    });
    requireGate('legacy_ref_cleanup', { projectId: project.id, targets: selected }, req.confirm, LEGACY_REFS_CLEANUP_SUMMARY);
    const report: WireCommandRes<'legacy_refs_cleanup'> = { deleted: [], skipped: [] };
    for (const target of selected) {
      const ref = state.legacyRefs.find((item) => item.projectId === project.id && item.refName === target.id);
      if (!ref || ref.currentSha !== target.expectedSha) {
        report.skipped.push(target.id);
        continue;
      }
      Object.assign(ref, { state: 'gc_deleted', currentSha: null, reason: 'legacy_ref_cleanup' });
      report.deleted.push(target.id);
    }
    approvals.record('legacy_ref.cleanup', project.id, 't2', 'succeeded', {
      targets: selected, deleted: report.deleted, skipped: report.skipped,
    });
    return report;
  }

  function requireRemoteJob(taskId: string): WireSpanView {
    checkRemoteId(taskId);
    checkRemoteAuth();
    for (const turns of state.turns.values()) {
      for (const turn of turns) {
        const span = turn.spans.find((item) => item.runner === transport && item.remoteJobId === taskId);
        if (span) return span;
      }
    }
    return fail('NOT_FOUND', '远端任务不存在', { taskId });
  }

  function taskSummary(span: WireSpanView, taskId: string): WireCommandRes<'remote_job_merge'> {
    return {
      taskId,
      state: span.remoteState ?? 'unknown',
      threadId: `thread-${taskId}`,
      nodeId: span.execNode,
      outcome: span.state === 'done' ? 'succeeded' : null,
      diagnosticCode: span.errorCode,
      reportStatus: span.state === 'done' ? 'succeeded' : null,
      reportMessage: span.finalText,
    };
  }

  function normalizeRefs(project: Project, refs: readonly string[]): string[] {
    if (!Array.isArray(refs as unknown)) fail('INVALID_ARGUMENT', 'refs 必须是数组');
    const known = new Set(listEntries(state.files.get(project.id) ?? []).map((e) => e.relPath));
    const out: string[] = [];
    for (const raw of refs) {
      const rel = normalizeRel(raw);
      if (rel === null) fail('PATH_OUTSIDE_PROJECT', `引用路径越出项目根：${String(raw)}`, { relPath: raw });
      if (!known.has(rel)) fail('NOT_FOUND', `引用文件不存在：${rel}`, { relPath: rel });
      if (!out.includes(rel)) out.push(rel);
    }
    return out;
  }

  /* ── span 推进 ── */

  /** rev 单调递增：每次 span 变更都 +1 并推送 run:span。 */
  function touch(span: WireSpanView, patch: Partial<WireSpanView>): void {
    Object.assign(span, patch);
    span.rev += 1;
    emit('run:span', span);
  }

  function appendLine(span: WireSpanView, stream: TranscriptStream, text: string): number {
    const lines = state.transcripts.get(span.id) ?? [];
    state.transcripts.set(span.id, lines);
    const seq = lines.length;
    lines.push({ seq, stream, text, lossy: false, receivedAt: Date.now() });
    span.transcriptLines = lines.length;
    return seq;
  }

  function sessionChanged(sessionId: string): void {
    const summary = recomputeSession(state, sessionId);
    if (summary) emit('session:changed', summary);
  }

  /** 进入终态：transcriptSha256 = 全部 stdout 行（各自带 \n）的 SHA-256，与 fixtures.seedSpan 一致。 */
  function finish(loc: SpanLocation, patch: Partial<WireSpanView>): void {
    const { span, turn } = loc;
    clearTimers(span.id);
    const stdout = (state.transcripts.get(span.id) ?? [])
      .filter((line) => line.stream === 'stdout')
      .map((line) => `${line.text}\n`)
      .join('');
    Object.assign(span, { endedAt: Date.now(), transcriptSha256: sha256Hex(stdout) }, patch);
    span.rev += 1;
    if (span.state === 'done' && (turn.replySpanId !== null ? turn.replySpanId === span.id : turn.orchestration === null)) {
      turn.replyText = span.finalText;
    }
    emit('run:span', span);
    sessionChanged(loc.sessionId);
  }

  function simulateRun(loc: SpanLocation, ctx: RunContext): void {
    const { span } = loc;
    let elapsed = 0;
    const step = (ms: number, fn: () => void): void => {
      elapsed += ms;
      schedule(span.id, elapsed, fn);
    };
    /** 先归档再解析：每条原始行先入 transcript（tick），再派生归一化事件。 */
    const emitLine = (stream: TranscriptStream, payload: unknown, event?: AgentEventDto): void => {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const seq = appendLine(span, stream, text);
      const at = state.transcripts.get(span.id)![seq].receivedAt;
      if (event?.kind === 'toolCall') {
        const items = state.toolEvents.get(span.id) ?? [];
        items.push({
          id: `${span.id}-event-${seq}`, spanId: span.id, shape: event.shape, title: event.name, target: event.target,
          durationMs: null, tokensIn: null, tokensOut: null, ok: null, callId: event.callId, sourceSeq: seq, occurredAt: at,
          detail: JSON.stringify({ callId: event.callId, call: event.detail }),
        });
        state.toolEvents.set(span.id, items);
      } else if (event?.kind === 'toolResult') {
        const item = state.toolEvents.get(span.id)?.find((item) => item.callId === event.callId);
        if (item) {
          const trace = JSON.parse(item.detail ?? '{}') as object;
          Object.assign(item, {
            durationMs: event.durationMs, ok: event.ok,
            detail: JSON.stringify({ ...trace, result: event.detail, ok: event.ok, resultSeq: seq }),
          });
        }
      } else if (event?.kind === 'usage') {
        span.usage = {
          tokensIn: event.input, tokensOut: event.output, tokensCached: event.cached, sourceSeq: seq, occurredAt: at,
        };
      }
      emit('run:transcript-tick', { spanId: span.id, lastSeq: seq, lines: span.transcriptLines });
      if (event) emit('run:agent-event', { spanId: span.id, sourceSeq: seq, event });
    };

    step(250, () => {
      const at = Date.now();
      touch(span, { state: 'running', dispatchedAt: at, startedAt: at });
    });

    // 远端传输（--wait --json）：没有增量文本，只有 taskId 与终态（以 P-02 / P-15 为准）
    if (span.runner !== 'local') {
      const taskId = `${MOCK_TASK_PREFIX}${randomHex(6)}`;
      step(900, () => {
        emitLine(
          'stdout',
          { event: 'task.created', taskId, state: 'running' },
          { kind: 'remoteJob', taskId, state: 'running' },
        );
        touch(span, { remoteJobId: taskId, remoteState: 'running' });
      });
      step(2400, () => {
        const text = remoteReply(ctx.resolved, ctx.prompt, ctx.historyTurns);
        emitLine(
          'stdout',
          { event: 'task.report', taskId, status: 'succeeded', message: text },
          { kind: 'result', finalText: text, isError: false, durationMs: null },
        );
        finish(loc, { state: 'done', exitCode: 0, finalText: text, remoteState: 'succeeded' });
      });
      return;
    }

    // failed 舞台：agy 缺少代理变量
    const cli = state.cli.find((c) => c.executable === span.executable);
    if (cli?.state === 'error') {
      const code: ErrorCode =
        cli.proxyEnv === 'missing' ? 'AGY_PROXY_PRECONDITION' : 'PROCESS_EXIT_NONZERO';
      const message = code === 'AGY_PROXY_PRECONDITION' ? AGY_PROXY_HINT : `${span.executable} 非零退出（mock）`;
      step(600, () => {
        emitLine('stdout', { type: 'init', model: span.cliModel }, { kind: 'sessionStarted', sessionRef: null });
        emitLine('stderr', 'Error: FAILED_PRECONDITION (400): network request failed (mock)', {
          kind: 'error',
          code,
          message,
        });
        finish(loc, { state: 'failed', exitCode: 1, errorCode: code, errorMessage: message });
      });
      return;
    }

    const reply = localReply(ctx.resolved, ctx.prompt, ctx.refs, ctx.historyTurns, state.aliases.limits);

    // codex exec --json：整段 agent_message + 只读工具调用 + 用量
    if (span.executable === 'codex') {
      step(300, () =>
        emitLine(
          'stdout',
          { type: 'thread.started', thread_id: 'mock-thread' },
          { kind: 'sessionStarted', sessionRef: 'mock-thread' },
        ),
      );
      step(350, () =>
        emitLine(
          'stdout',
          { type: 'item.started', item: { id: 'item_0', type: 'command_execution', command: 'rg --files' } },
          { kind: 'toolCall', shape: 'tool', name: 'command_execution', target: null, callId: 'item_0',
            detail: { command: 'rg --files' } },
        ),
      );
      step(450, () =>
        emitLine(
          'stdout',
          { type: 'item.completed', item: { id: 'item_0', type: 'command_execution', exit_code: 0 } },
          { kind: 'toolResult', callId: 'item_0', ok: true, durationMs: null, detail: { exitCode: 0, output: 'README.md\n' } },
        ),
      );
      step(700, () =>
        emitLine(
          'stdout',
          { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: reply } },
          { kind: 'message', text: reply },
        ),
      );
      step(200, () => {
        emitLine(
          'stdout',
          { type: 'turn.completed', usage: { input_tokens: 1820, output_tokens: 214 } },
          { kind: 'usage', input: 1820, output: 214, cached: null },
        );
        finish(loc, { state: 'done', exitCode: 0, finalText: reply });
      });
      return;
    }

    // agy stream-json（事件结构以 P-12 夹具为准）：增量文本
    step(300, () =>
      emitLine('stdout', { type: 'init', model: span.cliModel }, { kind: 'sessionStarted', sessionRef: null }),
    );
    for (const chunk of splitChunks(reply, 4)) {
      step(220, () =>
        emitLine(
          'stdout',
          { type: 'message', role: 'assistant', delta: chunk },
          { kind: 'textDelta', text: chunk },
        ),
      );
    }
    step(200, () => {
      emitLine(
        'stdout',
        { type: 'result', status: 'success' },
        { kind: 'result', finalText: reply, isError: false, durationMs: null },
      );
      finish(loc, { state: 'done', exitCode: 0, finalText: reply });
    });
  }

  function requireRun(runId: string): OrchestrationRunView {
    const run = state.orchestrationRuns.get(runId);
    if (!run) fail('NOT_FOUND', 'Mock orchestration run not found', { runId });
    return run;
  }

  function runTurn(run: OrchestrationRunView): WireTurnView {
    return state.turns.get(run.sessionId)!.find(({ id }) => id === run.turnId)!;
  }

  function publishRun(run: OrchestrationRunView): void {
    changedRun = true;
    run.updatedAt = Date.now();
    run.rev += 1;
    const timeline = runTimeline.get(run.id) ?? [initialRunEvent(run)];
    if (timeline.at(-1)?.summary.state !== run.state) {
      timeline.push({
        seq: timeline.length + 1, kind: isTerminalOrchestrationState(run.state) ? 'run.finished' : 'run.changed',
        schemaVersion: 1, createdAt: run.updatedAt, summary: { state: run.state },
      });
    }
    runTimeline.set(run.id, timeline);
    syncMockTurn(run, runTurn(run));
    if (recording.has(run.projectId) && isTerminalOrchestrationState(run.state) && !traces.has(run.id)) {
      const id = run.workflowId ?? BUILTIN_WORKFLOW_ID;
      const header = {
        format: 'kordox-rollout/v1', redaction: 1, kordox: 'mock', synthetic: true, createdAt: run.createdAt,
        template: { id, builtin: id === BUILTIN_WORKFLOW_ID, sha256: sha256Hex(canonical(run.workflowTemplate ?? id)) },
        engine: run.workflowTemplate ? 'graph' : 'standard',
        drivers: [{ id: 'codex', version: '1' }], modelAliases: [...new Set(run.route.map((r) => r.alias))],
      };
      traces.set(run.id, [
        header,
        { t: 'event', seq: 1, kind: 'run.started', schemaVersion: 1, payload: { receipt: { runId: run.id } } },
        { t: 'event', seq: 2, kind: 'run.finished', schemaVersion: 1, payload: { state: run.state } },
      ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    }
    emit('orch:run', run);
    sessionChanged(run.sessionId);
  }

  function initialRunEvent(run: OrchestrationRunView): import('../types').RunEventView {
    return { seq: 1, kind: 'run.started', schemaVersion: 1, createdAt: run.createdAt, summary: {} };
  }

  function scheduleReport(run: OrchestrationRunView): void {
    schedule(run.id, 1200, () => {
      run.state = 'reporting';
      publishRun(run);
      schedule(run.id, 500, () => {
        const turn = runTurn(run);
        const step = addMockStep(state, run, turn, {
          kind: 'summary', phase: 'reporting', role: 'controller', at: Date.now(), instantaneous: true,
          text: run.execution === 'plan_only' ? '## 中控汇报\n\n计划已归档，任务卡未执行。'
            : '## 中控汇报\n\n验收已完成，沙箱产出已归档，未修改项目。',
        });
        run.summarySpanId = step.spanId;
        run.state = 'completed';
        run.endedAt = step.endedAt;
        publishRun(run);
        emit('run:span', turn.spans[turn.spans.length - 1]);
      });
    });
  }

  /**
   * 自定义编排（mock 近似 dag_runtime.rs 的 DagScheduler）：按依赖层级逐波派发，同一层的节点并行；
   * 每一步带 workflowNodeId；审阅一律通过；仅规划时可写节点以「已短路」落库；全部完成后由中控统一汇报。
   */
  function scheduleWorkflow(run: OrchestrationRunView, turn: WireTurnView, template: WorkflowTemplateSpec): void {
    const graph = dependencyGraph(template);
    const order = topoOrder(graph) ?? template.nodes.map((_, index) => index);
    const level = template.nodes.map(() => 0);
    for (const node of order) for (const to of graph[node]) level[to] = Math.max(level[to], level[node] + 1);
    const waves: number[][] = [];
    for (const node of order) (waves[level[node]] ??= []).push(node);
    const queue = waves.filter((wave) => wave !== undefined && wave.length > 0);
    const runWave = (index: number): void => {
      const wave = queue[index];
      if (wave === undefined) {
        scheduleReport(run);
        return;
      }
      const at = Date.now();
      const spanStart = turn.spans.length;
      const started = wave.map((nodeIndex) => {
        const node = template.nodes[nodeIndex];
        const [phase, kind] = mockStepKind(node);
        const skipped = node.writePermission === 'sandbox_write' && run.execution === 'plan_only';
        if (!skipped) run.state = phase === 'execution' ? 'execution' : phase === 'reporting' ? 'reporting' : 'planning';
        const step = addMockStep(state, run, turn, {
          kind, phase, role: mockWorkflowRole(node), at, state: skipped ? 'skipped' : 'running',
        });
        step.workflowNodeId = node.id;
        return { node, step, skipped };
      });
      publishRun(run);
      for (const span of turn.spans.slice(spanStart)) emit('run:span', span);
      schedule(run.id, 900, () => {
        const endedAt = Date.now();
        for (const { node, step, skipped } of started) {
          if (skipped) continue;
          Object.assign(step, { state: 'done', endedAt, outputSummary: `${node.label} 已完成。` });
          const span = turn.spans.find(({ id }) => id === step.spanId);
          if (span) finish({ span, turn, sessionId: run.sessionId }, { state: 'done', finalText: step.outputSummary, exitCode: 0 });
        }
        publishRun(run);
        runWave(index + 1);
      });
    };
    schedule(run.id, 600, () => runWave(0));
  }

  function cancelMockRun(run: OrchestrationRunView, reason?: string): void {
    clearTimers(run.id);
    const turn = runTurn(run);
    const at = Date.now();
    run.state = 'cancelled';
    run.resumeState = null;
    run.endedAt = at;
    run.errorCode = 'CANCELLED_BY_USER';
    run.errorMessage = reason ?? '用户取消了编排。';
    for (const step of run.steps) {
      if (step.state !== 'pending' && step.state !== 'running') continue;
      step.state = 'cancelled';
      step.endedAt = at;
    }
    for (const card of run.taskCards) {
      if (['pending', 'running', 'verifying', 'reviewing', 'fused'].includes(card.execState)) {
        Object.assign(card, { execState: 'cancelled', updatedAt: at, rev: card.rev + 1 });
      }
    }
    for (const decision of run.decisions) {
      if (decision.state !== 'pending') continue;
      Object.assign(decision, { state: 'superseded', resolvedAt: at, rev: decision.rev + 1 });
    }
    publishRun(run);
    for (const span of turn.spans) {
      if (!isActiveSpanState(span.state)) continue;
      finish({ span, turn, sessionId: run.sessionId }, {
        state: 'interrupted', errorCode: 'CANCELLED_BY_USER', errorMessage: reason ?? '用户取消了编排。',
        remoteState: span.runner !== 'local' ? 'cancelled' : span.remoteState,
      });
    }
  }

  function interruptMockSubordinates(run: OrchestrationRunView): void {
    const turn = runTurn(run);
    const active = run.steps.flatMap((step) => {
      if (step.state !== 'running' || (step.role !== 'codex' && step.role !== 'gemini')) return [];
      const span = turn.spans.find(({ id }) => id === step.spanId);
      return span && isActiveSpanState(span.state) ? [{ step, span }] : [];
    });
    const anchor = active[0];
    if (!anchor || isTerminalOrchestrationState(run.state)) {
      fail('RUN_NOT_ACTIVE', '没有正在运行的 Codex 或 Gemini 步骤。');
    }
    const at = Date.now();
    const context = '已打断 Codex / Gemini 下属步骤；Claude 与已落盘文件保留。';
    clearTimers(run.id);
    for (const { step, span } of active) {
      Object.assign(step, { state: 'cancelled', endedAt: at, outputError: context });
      const card = run.taskCards.find(({ id }) => id === step.taskCardId);
      if (card) Object.assign(card, { execState: 'failed', updatedAt: at, rev: card.rev + 1 });
      finish({ span, turn, sessionId: run.sessionId }, { state: 'interrupted', errorCode: 'CANCELLED_BY_USER', errorMessage: context });
    }
    pauseMockRun(run, anchor.step, at, context, active.some(({ span }) => span.remoteJobId !== null));
    publishRun(run);
    audit('interrupt_subordinates', run, 'run', run.id, { spanCount: active.length });
  }

  /* ── 47 个命令 ── */

  const auditLogs: { entry: AuditLogView; projectId: string | null; runId: string | null }[] = [];
  function audit(
    action: string,
    scope: { id: string; projectId: string } | null,
    subjectType: string,
    subjectId: string,
    payload: AuditLogView['payload'] = null,
    at = Date.now(),
    actor = 'user',
  ): void {
    auditLogs.push({
      projectId: scope?.projectId ?? null, runId: scope?.id ?? null,
      entry: { id: `audit-mock-${auditLogs.length + 1}`, at, actor, action, subjectType, subjectId, payload },
    });
  }
  for (const run of state.orchestrationRuns.values()) {
    const guarded = runTurn(run).spans.find(({ errorCode }) => errorCode === 'INTERRUPT_GUARD_TRIGGERED');
    if (guarded) audit('interrupt_guard_triggered', run, 'span', guarded.id, { rule: 'write_scope' }, run.updatedAt, 'guard');
    if (!isTerminalOrchestrationState(run.state)) continue;
    const copies = params.stage === 'm4-guard' ? 22 : 1;
    for (let n = 0; n < copies; n += 1) {
      audit('orch_export_bundle', run, 'run', run.id, { bytes: 4096, filesCount: 6 }, run.updatedAt + (n + 1) * 1000);
    }
  }

  const discardedWorktrees = new Map<string, number>();
  const approvals = approvalHistory();
  const memory = createMemoryRulesMock(state.projects[0]?.id, fail, approvals);
  const seatNetwork = createSeatNetworkMock(fail, approvals);
  // `?audit=demo|broken`：审批审计演示夹具；缺省不播种（既有舞台与 m4-parity 的链头断言不受影响）
  const tamperedSeq = auditFixture === null ? null : seedApprovalDemo(approvals);
  const approvalAudit: ApprovalAuditView =
    auditFixture === 'broken' && tamperedSeq !== null ? tamperedApprovalView(approvals, tamperedSeq) : approvals;
  const receipts = new Map<string, { fingerprint: string; view: OrchestrationRunView }>();
  function projectWriteOwner(projectId: string) {
    return [...state.orchestrationRuns.values()].find((run) => run.projectId === projectId
      && run.execution === 'sandbox' && run.writeIsolation === 'write_lock' && !isTerminalOrchestrationState(run.state));
  }
  function projectWorktrees(projectId: string): WireCommandRes<'project_worktree_list'> {
    return [...state.orchestrationRuns.values()].filter((run) => run.projectId === projectId
      && run.writeIsolation === 'git_worktree' && run.steps.some(({ kind }) => kind === 'execution'))
      .map((run) => ({
        id: run.id, runId: run.id, projectId, path: `D:\\mock-app-data\\worktrees\\${run.id}`,
        branch: `arrangement/wt-${run.id}`, baseSha: 'a'.repeat(40), runState: run.state,
        createdAt: run.createdAt, discardedAt: discardedWorktrees.get(run.id) ?? null,
      }));
  }

  /* ── 沙箱合入状态机（对齐 crates/arr-kernel/src/sandbox/merge.rs 与 storage/repo/sandbox_merges.rs） ── */

  const sandboxMerges: MockSandboxMergeState = {
    records: [], targets: new Map(), links: new Map(), staged: new Map(), heads: new Map(), failNextApply: false,
  };
  const MERGE_KEY_RE = /^[^\s\p{Cc}]{16,128}$/u;
  const MERGE_SHA_RE = /^[0-9a-fA-F]{64}$/;
  const MERGE_HEAD_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
  type MergeReason = 'sandbox_merge' | 'out_of_scope_merge';

  function mergeStale(reason: string, interruptedMergeId?: string): never {
    return fail('SANDBOX_MERGE_STALE', 'Sandbox merge needs a fresh review', { reason, interruptedMergeId });
  }

  /** 解析合入来源与目标（validate_selection → destination → merge_attempt → git_state）。 */
  function mergeSelection(req: CommandReq<'sandbox_merge_preview'>) {
    if (typeof req?.runId !== 'string' || typeof req.taskCardId !== 'string' || !req.taskCardId.trim() || req.attempt === 0) {
      fail('INVALID_ARGUMENT', 'Invalid sandbox merge selection');
    }
    const run = requireRun(req.runId);
    if (!isTerminalOrchestrationState(run.state)) fail('ORCH_INVALID_TRANSITION', '请等待会话结束');
    if (run.execution !== 'sandbox') fail('SANDBOX_VIOLATION', 'Merge source is not a sandbox run');
    const card = run.taskCards.find(({ id }) => id === req.taskCardId);
    const attempt = req.attempt ?? card?.attempts;
    const files = card?.outputs.filter((output) => output.attempt === attempt)
      .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    if (!card || attempt === undefined || !files?.length) fail('NOT_FOUND', 'Sandbox card or attempt was not found');
    let targetPath: string;
    let head: string;
    if (req.targetWorktreeId !== undefined) {
      const tree = projectWorktrees(run.projectId).find(({ id, discardedAt }) => id === req.targetWorktreeId && discardedAt === null);
      if (!tree) fail('NOT_FOUND', 'Project worktree was not found');
      if (!isTerminalOrchestrationState(tree.runState)) fail('ORCH_INVALID_TRANSITION', '请等待目标会话结束');
      targetPath = tree.path;
      head = sandboxMerges.heads.get(targetPath) ?? tree.baseSha;
    } else {
      targetPath = requireProject(run.projectId).rootPath;
      head = sandboxMerges.heads.get(targetPath) ?? 'NON_GIT';
    }
    return { run, card, attempt, files, targetPath, head, targetWorktreeId: req.targetWorktreeId ?? null };
  }
  type MergeSelection = ReturnType<typeof mergeSelection>;

  function interruptedMerge(sel: MergeSelection): MockSandboxMergeRecord | undefined {
    return sandboxMerges.records.find((record) => record.state === 'applying' &&
      (record.targetPath === sel.targetPath || (sel.targetWorktreeId !== null && record.targetWorktreeId === sel.targetWorktreeId)));
  }

  /** 确认凭据绑定的已审阅载荷（merge.rs `reviewed`）。 */
  function mergeReviewed(sel: MergeSelection, outputsDigest: string, head: string, targetState: string) {
    return { runId: sel.run.id, taskCardId: sel.card.id, resolvedAttempt: sel.attempt, targetWorktreeId: sel.targetWorktreeId,
      expectedOutputsDigest: outputsDigest, expectedTargetHead: head, expectedTargetState: targetState };
  }

  function mergeGateDigest(reason: MergeReason, reviewed: unknown): string {
    const tier = reason === 'out_of_scope_merge' ? 't3' : 't2';
    return sha256Hex('kordox.confirm_gate.v1\x1f' + canonical({ reason, tier, payload: reviewed }));
  }

  /** Git 内部文件、符号链接 / 目录联接：只读列出，永不可经界面覆写。 */
  function mergeNonOverridable(targetPath: string, relPath: string): boolean {
    return relPath.split('/').some((part) => part.toLowerCase() === '.git')
      || (sandboxMerges.links.get(targetPath)?.has(relPath) ?? false);
  }

  /** 服务端权威快照（merge.rs `snapshot`）：三摘要、越界 / 不可覆写路径与确认凭据。 */
  function mergeSnapshot(sel: MergeSelection) {
    const disk = sandboxMerges.targets.get(sel.targetPath);
    const outOfScopePaths: string[] = [];
    const nonOverridablePaths: string[] = [];
    const states = sel.files.map(({ relPath, inScope }) => {
      if (!inScope) outOfScopePaths.push(relPath);
      if (mergeNonOverridable(sel.targetPath, relPath)) {
        nonOverridablePaths.push(relPath);
        return { relPath, exists: false, sha256: null };
      }
      const sha = disk?.get(relPath) ?? null;
      return { relPath, exists: sha !== null, sha256: sha };
    });
    const outputsDigest = sha256Hex('kordox.merge.outputs.v1\x1f' + canonical(sel.files.map(
      ({ relPath, changeKind, inScope, sha256, bytes }) => ({ relPath, changeKind, inScope, sha256, bytes }))));
    const targetState = sha256Hex('kordox.merge.target.v1\x1f' + canonical(states));
    const reason: MergeReason = outOfScopePaths.length > 0 ? 'out_of_scope_merge' : 'sandbox_merge';
    const digest = mergeGateDigest(reason, mergeReviewed(sel, outputsDigest, sel.head, targetState));
    return { outputsDigest, targetHead: sel.head, targetState, files: sel.files, outOfScopePaths, nonOverridablePaths,
      confirm: { reason, digest } };
  }

  function latestMerge(sel: MergeSelection): WireCommandRes<'sandbox_merge_preview'>['alreadyApplied'] {
    const record = sandboxMerges.records.filter(({ taskCardId, attempt, targetPath, state }) => taskCardId === sel.card.id
      && attempt === sel.attempt && targetPath === sel.targetPath && state === 'applied').at(-1);
    if (!record?.receipt) return null;
    const { replayed: _replayed, ...receipt } = record.receipt;
    return receipt;
  }

  /** V1.2 · 跨端算力设备 / 本机算力共享：运行期加入或移除设备后推送最新 node_status。 */
  const deviceHandlers = createDeviceHandlers(state, devices, () => emit('node:status', state.nodes));
  // BE-N4 / BE-N5：槽位席位 + 席位级网络策略（诊断按当前别名快照与已知设备判定）
  const slotSeatHandlers = createSlotSeatHandlers(createSlotSeatsState(), {
    fail,
    approvals,
    aliases: () => state.aliases.aliases,
    deviceIds: () => ['local', ...devices.devices.map((device) => device.id), ...state.nodes.map((node) => node.id)],
  });

  const companionOnline = new URLSearchParams(options.search ?? '').get('companion') === 'online';
  const pairedDevices = new Set(companionOnline ? ['demo-phone-1'] : []);
  const companionStatus: WireCommandRes<'companion_status'> = {
    gatewayEnabled: companionOnline,
    tailnetWssEnabled: false,
    keepAwakePinned: false,
    listenPort: null,
    relayEnabled: false,
    relayKind: null,
    relayUrl: null,
    relayConsentedAt: null,
    vapidPublicKey: null,
    lanAvailable: companionOnline,
    tailnetAvailable: false,
    relayConnected: false,
    keepAwakeReason: companionOnline ? 'active_session' : null,
    sessionCount: companionOnline ? 1 : 0,
    pendingCount: companionOnline ? 1 : 0,
    pairing: null,
    get pairedDeviceCount() { return pairedDevices.size; },
  };
  const emitCompanion = () => emit('companion:status', { ...companionStatus });

  const handlers: HandlerTable & RemoteOps = {
    // 1–2
    app_info: () => ({
      version: '1.0.0',
      ipcVersion: IPC_VERSION,
      dataDir: MOCK_DATA_URL,
      dbPath: `${MOCK_DATA_URL}/arrangement.db`,
      aliasesPath: state.aliases.sourcePath,
      platform: 'windows-x86_64 (mock)',
    }),

    app_mark_ready: (req) => {
      const ms = req?.firstPaintMs;
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
        fail('INVALID_ARGUMENT', 'app_mark_ready.firstPaintMs 必须是非负有限数', { firstPaintMs: ms });
      }
      state.readyMarks.push(ms);
    },

    // 3–4
    settings_get: () => ({ ...state.settings, features: featureSettings.get() }),

    settings_update: (req) => {
      rejectFeatureSettingsPatch(req);
      const next: WireSettings = { ...state.settings };
      if (req.theme !== undefined) {
        if (!THEMES.includes(req.theme)) fail('INVALID_ARGUMENT', `theme 取值非法：${String(req.theme)}`);
        next.theme = req.theme;
      }
      if (req.sidebarCollapsed !== undefined) {
        if (typeof req.sidebarCollapsed !== 'boolean') fail('INVALID_ARGUMENT', 'sidebarCollapsed 必须是布尔值');
        next.sidebarCollapsed = req.sidebarCollapsed;
      }
      if (req.drawerWidth !== undefined) {
        if (typeof req.drawerWidth !== 'number' || !Number.isFinite(req.drawerWidth) || req.drawerWidth <= 0) {
          fail('INVALID_ARGUMENT', 'drawerWidth 必须是正数');
        }
        next.drawerWidth = Math.round(req.drawerWidth);
        // VER-FE-06：「落库」的同时回写镜像，重载后新建的 mock 后端读回同一宽度
        writeDrawerWidthMirror(next.drawerWidth);
      }
      if (req.debugDirectTarget !== undefined) {
        if (typeof req.debugDirectTarget !== 'boolean') fail('INVALID_ARGUMENT', 'debugDirectTarget 必须是布尔值');
        next.debugDirectTarget = req.debugDirectTarget;
      }
      if (req.review !== undefined) {
        validateReview(req.review);
        next.review = { ...req.review };
      }
      if (req.routeMode !== undefined) {
        if (req.routeMode !== 'auto' && req.routeMode !== 'manual') fail('INVALID_ARGUMENT', 'Invalid route mode');
        next.routeMode = req.routeMode;
      }
      if (req.routePins !== undefined) next.routePins = wire(req.routePins);
      if (req.writeIsolation !== undefined) {
        if (req.writeIsolation !== 'write_lock' && req.writeIsolation !== 'git_worktree') {
          fail('INVALID_ARGUMENT', 'Invalid write isolation mode');
        }
        next.writeIsolation = req.writeIsolation;
      }
      state.settings = next;
      return { ...next, features: featureSettings.get() };
    },

    // 5–9
    project_list: () => [...state.projects].sort((a, b) => a.sortOrder - b.sortOrder),

    project_register: (req) => {
      const path = typeof req.path === 'string' ? req.path.trim() : '';
      if (!isAbsolutePath(path)) {
        fail('PROJECT_PATH_INVALID', `项目路径必须是绝对路径：${path || '（空）'}`, { path });
      }
      const key = rootKey(path);
      if (state.projects.some((p) => rootKey(p.rootPath) === key)) {
        fail('PROJECT_ALREADY_REGISTERED', `项目已登记：${path}`, { path });
      }
      const name = req.name?.trim() || baseName(path);
      const project: Project = {
        id: nextId('p-arr-mock-fixture'),
        name,
        rootPath: path,
        uiCollapsed: false,
        sortOrder: Math.max(-1, ...state.projects.map((p) => p.sortOrder)) + 1,
        createdAt: Date.now(),
        remoteProjectId: null,
      };
      state.projects.push(project);
      state.files.set(project.id, fileSet(name));
      return project;
    },

    project_update: (req) => {
      const project = requireProject(req.id);
      if (req.name !== undefined) {
        const name = req.name.trim();
        if (name === '') fail('INVALID_ARGUMENT', '项目名称不能为空');
        project.name = name;
      }
      if (req.uiCollapsed !== undefined) project.uiCollapsed = req.uiCollapsed;
      if (req.sortOrder !== undefined) {
        if (!Number.isInteger(req.sortOrder)) fail('INVALID_ARGUMENT', 'sortOrder 必须是整数');
        project.sortOrder = req.sortOrder;
      }
      if (req.remoteProjectId !== undefined) {
        const value = req.remoteProjectId;
        if (value !== null && !REMOTE_PROJECT_ID_RE.test(value)) {
          fail('INVALID_ARGUMENT', `remoteProjectId 格式非法（须匹配 ${REMOTE_PROJECT_ID_RE.source}）`, {
            remoteProjectId: value,
          });
        }
        project.remoteProjectId = value;
      }
      return project;
    },

    project_unregister: (req) => {
      const project = requireProject(req.id);
      const sessionIds = state.sessions.filter((s) => s.projectId === project.id).map((s) => s.id);
      const busy = sessionIds.some((id) =>
        (state.turns.get(id) ?? []).some((turn) => turn.spans.some((s) => isActiveSpanState(s.state)) ||
          (turn.orchestration && !isTerminalOrchestrationState(turn.orchestration.state))),
      );
      if (busy) fail('INVALID_ARGUMENT', `项目「${project.name}」仍有运行中的 span，请先取消`, { projectId: project.id });
      for (const id of sessionIds) {
        for (const turn of state.turns.get(id) ?? []) {
          for (const span of turn.spans) {
            state.transcripts.delete(span.id);
            state.toolEvents.delete(span.id);
          }
          if (turn.orchestration) state.orchestrationRuns.delete(turn.orchestration.runId);
        }
        state.turns.delete(id);
        state.archivedSessions.delete(id);
      }
      state.sessions = state.sessions.filter((s) => s.projectId !== project.id);
      state.projects = state.projects.filter((p) => p.id !== project.id);
      state.files.delete(project.id);
      state.isoRefs = state.isoRefs.filter(({ projectId }) => projectId !== project.id);
      state.legacyRefs = state.legacyRefs.filter(({ projectId }) => projectId !== project.id);
    },

    project_files: (req) => {
      const project = requireProject(req.projectId);
      const limit = requirePageLimit(req.limit, LIMITS.projectFilesPageMax);
      const offset = req.cursor === undefined ? 0 : Number(req.cursor);
      if (!Number.isInteger(offset) || offset < 0) fail('INVALID_ARGUMENT', `cursor 非法：${String(req.cursor)}`);
      const query = (req.query ?? '').trim().toLowerCase();
      const all = listEntries(state.files.get(project.id) ?? []).filter(
        (entry) => query === '' || entry.relPath.toLowerCase().includes(query),
      );
      const items = all.slice(offset, offset + limit);
      const end = offset + items.length;
      return { items, nextCursor: end < all.length ? String(end) : null, truncated: false };
    },

    // 10–13
    session_list: (req) => {
      const projectId = req?.projectId;
      const includeArchived = req?.includeArchived ?? false;
      return state.sessions
        .filter(
          (s) =>
            (projectId === undefined || s.projectId === projectId) &&
            (includeArchived || !state.archivedSessions.has(s.id)),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt);
    },

    session_create: (req) => {
      const project = requireProject(req.projectId);
      const summary: SessionSummary = {
        id: nextId('s-mock'),
        projectId: project.id,
        title: req.title?.trim() || DEFAULT_SESSION_TITLE,
        status: 'idle',
        updatedAt: Date.now(),
        lastReplyPreview: null,
        activeSpanCount: 0,
        lastErrorCode: null,
      };
      state.sessions.push(summary);
      state.turns.set(summary.id, []);
      emit('session:changed', summary);
      return summary;
    },

    session_update: (req) => {
      const summary = requireSession(req.id);
      if (req.title !== undefined) {
        const title = req.title.trim();
        if (title === '') fail('INVALID_ARGUMENT', '会话标题不能为空');
        summary.title = title;
      }
      if (req.archived === true) state.archivedSessions.add(summary.id);
      if (req.archived === false) state.archivedSessions.delete(summary.id);
      emit('session:changed', summary);
      return summary;
    },

    session_detail: (req) => {
      const summary = requireSession(req.sessionId);
      return { session: summary, turns: state.turns.get(summary.id) ?? [] };
    },

    // 14–16
    run_start: (req) => {
      const summary = requireSession(req.sessionId);
      const project = requireProject(summary.projectId);
      const prompt = typeof req.prompt === 'string' ? req.prompt : '';
      if (prompt.trim() === '') fail('INVALID_ARGUMENT', 'prompt 不能为空');
      const refs = normalizeRefs(project, req.refs ?? []);
      const resolved = resolveTarget(state, req.target, req.confirm);
      const remote = resolved.node.runner !== 'local';

      if (remote) {
        const status = state.nodes.find((n) => n.id === resolved.node.id);
        if (status?.online === false) {
          fail('REMOTE_NODE_OFFLINE', `${resolved.node.display} 当前离线（nodes list）`, { node: resolved.node.id }, true);
        }
        if (project.remoteProjectId === null) {
          fail('INVALID_ARGUMENT', `项目「${project.name}」尚未关联远端项目 ID`, {
            projectId: project.id,
          });
        }
      }

      // §6.7：先裁剪历史再判断；只有本轮请求本身过长才报 PROMPT_TOO_LARGE（且不创建 span）
      const suffix = remote ? REMOTE_PROMPT_SUFFIX : null;
      const limits = state.aliases.limits;
      const ownBytes = utf8Bytes(assemblePrompt([], prompt, refs, suffix));
      if (ownBytes > limits.maxPromptBytes) {
        fail('PROMPT_TOO_LARGE', `prompt 共 ${ownBytes} 字节，超过上限 ${limits.maxPromptBytes}`, {
          bytes: ownBytes,
          maxPromptBytes: limits.maxPromptBytes,
        });
      }

      const turns = state.turns.get(summary.id) ?? [];
      state.turns.set(summary.id, turns);
      const history = pickHistory(turns, limits.historyMaxTurns, limits.historyMaxBytes);
      const assembled = assemblePrompt(history.turns, prompt, refs, suffix);
      const preview = buildPreview(state, resolved);
      const now = Date.now();
      const turnId = nextId('t-mock');
      const spanId = nextId('sp-mock');

      const span: WireSpanView = {
        id: spanId,
        sessionId: summary.id,
        turnId,
        parentSpanId: null,
        role: resolved.roleView.id,
        provider: resolved.alias.provider,
        executable: resolved.executable.id,
        modelAlias: resolved.alias.id,
        cliModel: resolved.cliModel,
        effort: resolved.effort,
        execNode: resolved.node.id,
        runner: resolved.node.runner,
        state: 'queued',
        queuedAt: now,
        startedAt: null,
        endedAt: null,
        exitCode: null,
        errorCode: null,
        errorMessage: null,
        finalText: null,
        transcriptLines: 0,
        transcriptSha256: null,
        parserCaps: parserCapsFor(resolved.executable.id),
        remoteJobId: null,
        remoteState: null,
        rev: 1,
        dispatchedAt: null,
        usage: null,
        step: null,
      };
      const turn: WireTurnView = {
        id: turnId,
        seq: turns.length + 1,
        userPrompt: prompt,
        refs,
        createdAt: now,
        replyText: null,
        spans: [span],
        replySpanId: null,
        orchestration: null,
      };
      // CP §8.4：首次 run_start 时取 prompt 前 30 字作为默认标题
      if (turns.length === 0 && summary.title === DEFAULT_SESSION_TITLE) {
        summary.title = excerpt(prompt, 30, false);
      }
      turns.push(turn);

      // meta 行：argv / env 键名 / cwd / prompt sha / 上文审计（§6.7）；永不包含 prompt 正文与环境变量值
      appendLine(
        span,
        'meta',
        JSON.stringify({
          mock: MOCK_SENTINEL,
          program: preview.program,
          resolvedPath: preview.resolvedPath,
          args: preview.args,
          cwd: remote ? `<temp>/arrangement-studio/${spanId}` : project.rootPath,
          promptDelivery: preview.promptDelivery,
          envKeysRemoved: ENV_STRIP_FLOOR,
          promptSha256: sha256Hex(assembled),
          promptBytes: utf8Bytes(assembled),
          historyTurnIds: history.turns.map((t) => t.id),
          historyBytes: history.bytes,
          refs: refs.length,
          aliasesRevision: state.aliases.revision,
        }),
      );

      emit('run:span', span);
      sessionChanged(summary.id);
      simulateRun(
        { span, turn, sessionId: summary.id },
        { resolved, prompt, refs, historyTurns: history.turns.length },
      );
      return { turnId, spanId };
    },

    run_cancel: (req) => {
      const loc = requireSpan(req.spanId);
      const { span } = loc;
      if (!isActiveSpanState(span.state)) {
        fail('RUN_NOT_ACTIVE', `span ${span.id} 当前状态为 ${span.state}，无法取消`, { spanId: span.id, state: span.state });
      }
      clearTimers(span.id);
      const remote = span.runner !== 'local';
      const remoteKnown = remote && span.remoteJobId !== null;
      appendLine(
        span,
        'meta',
        JSON.stringify({ mock: MOCK_SENTINEL, cancel: 'user', reason: req.reason ?? null, remoteCancel: remoteKnown }),
      );
      emit('run:transcript-tick', { spanId: span.id, lastSeq: span.transcriptLines - 1, lines: span.transcriptLines });
      finish(loc, {
        state: 'interrupted',
        exitCode: null,
        errorCode: 'CANCELLED_BY_USER',
        errorMessage:
          remote && !remoteKnown
            ? '已终止本机进程；远端 taskId 尚未返回，无法定位远端任务，请在远端核对该任务。'
            : '已由用户取消。',
        remoteState: remote ? (remoteKnown ? 'cancelled' : null) : span.remoteState,
      });
    },

    transcript_page: (req) => {
      const loc = requireSpan(req.spanId);
      const limit = requirePageLimit(req.limit, LIMITS.transcriptPageMax);
      const afterSeq = req.afterSeq;
      if (afterSeq !== undefined && (!Number.isInteger(afterSeq) || afterSeq < -1)) {
        fail('INVALID_ARGUMENT', `afterSeq 非法：${String(afterSeq)}`);
      }
      const all = state.transcripts.get(loc.span.id) ?? [];
      const from = afterSeq === undefined ? 0 : afterSeq + 1;
      const lines = all.slice(from, from + limit); // seq 从 0 连续递增，等于下标
      const lastSeq = lines.length > 0 ? lines[lines.length - 1].seq : (afterSeq ?? -1);
      // eof（FE-00 提议语义）：已读到当前末尾，且 span 已终态（不会再有新行）
      const eof = from + lines.length >= all.length && !isActiveSpanState(loc.span.state);
      return { lines, lastSeq, eof };
    },

    // 17
    artifact_read: (req) => {
      // 显式 n 必须是正整数（0 / 负数 / 小数 → INVALID_ARGUMENT）；省略时按文件类别取上限
      const requested: unknown = req.maxPreviewBytes;
      if (
        requested !== undefined &&
        (typeof requested !== 'number' || !Number.isInteger(requested) || requested < 1)
      ) {
        fail('INVALID_ARGUMENT', 'maxPreviewBytes 必须是正整数（省略则文本取 2 MiB、图片取 8 MiB）', {
          maxPreviewBytes: requested ?? null,
        });
      }
      const project = requireProject(req.projectId);
      const rel = normalizeRel(req.relPath);
      if (rel === null) fail('PATH_OUTSIDE_PROJECT', `路径越出项目根：${String(req.relPath)}`, { relPath: req.relPath });
      const file = (state.files.get(project.id) ?? []).find((f) => f.relPath === rel);
      if (!file) fail('NOT_FOUND', `文件不存在：${rel}`, { relPath: rel });
      /** 该文件类别的实际预览上限：min(n, 上限)。 */
      const capFor = (kind: 'text' | 'image'): number =>
        typeof requested === 'number' ? Math.min(requested, PREVIEW_LIMITS[kind]) : PREVIEW_LIMITS[kind];

      // FE-06：虚拟大文件（如 > 8 MiB 图片）不生成内容，只返回元信息 + 占位全文件哈希
      const bytes = file.virtualBytes === undefined ? fileBytes(file) : null;
      // verified 语义：sha256 永远是全文件哈希，与是否截断无关
      const base: Omit<ArtifactContent, 'encoding' | 'content' | 'truncated'> = {
        projectId: project.id,
        relPath: rel,
        bytes: fileSize(file),
        sha256: fileSha256(file, bytes),
        mime: file.mime,
        kind: file.kind,
        utf8Lossy: false,
      };
      if (bytes === null) {
        if (file.kind === 'binary') return { ...base, encoding: null, content: null, truncated: false };
        return { ...base, encoding: file.kind === 'text' ? 'utf8' : null, content: file.kind === 'text' ? '' : null, truncated: true };
      }
      if (file.kind === 'text') {
        const cap = capFor('text');
        const truncated = bytes.length > cap;
        // 截断点落在多字节字符中间时舍弃残缺尾字节；非 UTF-8 字节 → utf8Lossy（FE-06）
        const { content, lossy } = decodeUtf8(truncated ? bytes.subarray(0, cap) : bytes, truncated);
        return { ...base, utf8Lossy: lossy, encoding: 'utf8', content, truncated };
      }
      if (file.kind === 'image') {
        // 图片不做部分预览：不超过上限整图 base64；超过则 content = null、truncated = true
        if (bytes.length <= capFor('image')) {
          return { ...base, encoding: 'base64', content: toBase64(bytes), truncated: false };
        }
        return { ...base, encoding: null, content: null, truncated: true };
      }
      return { ...base, encoding: null, content: null, truncated: false };
    },

    // 18–20
    aliases_snapshot: () => state.aliases,

    aliases_reload: () => {
      const next = buildAliasSnapshot(params.stage);
      if (next.issues.some((issue) => issue.level === 'error')) {
        // error：整体拒绝，保留上一版快照，只更新问题列表
        state.aliases.issues = next.issues;
        emit('aliases:reloaded', { ok: false, revision: state.aliases.revision, issues: next.issues });
        return state.aliases;
      }
      next.loadedAt = Date.now();
      state.aliases = next;
      emit('aliases:reloaded', { ok: true, revision: next.revision, issues: next.issues });
      return next;
    },

    aliases_preview: (req) => buildPreview(state, resolveTarget(state, req)),

    // 21–22
    cli_status: () => state.cli,

    cli_probe: async (req) => {
      const live = req.live === true;
      const known = state.cli.map((c) => c.executable);
      const explicit = Array.isArray(req.executables) ? [...new Set(req.executables)] : null;
      // FE-07（mock 约束，真实语义以 BE-05a / BE-10 为准）：live 探针必须由前端在用户二次确认后显式列出 executables；
      // 被动探针缺省遍历全部（本机禁用的 CLI 照旧跳过）
      if (live && explicit === null) {
        fail('INVALID_ARGUMENT', 'live 探针必须显式列出 executables（前端二次确认后传入）', { live });
      }
      const requested = explicit ?? known;
      for (const id of requested) {
        if (!known.includes(id)) fail('INVALID_ARGUMENT', `未知 executable：${id}`, { executable: id });
      }
      if (live) {
        // 策略锁定：live 请求显式点名本机禁用的 CLI（如 claude）→ 直接拒绝，不静默跳过，便于暴露前端回归
        const locked = state.cli.find((c) => requested.includes(c.executable) && !c.localEnabled);
        if (locked) {
          fail(
            'EXECUTABLE_DISABLED',
            `${locked.executable} 不允许在本机探测（${locked.disabledReason ?? '已禁用'}）`,
            { executable: locked.executable, reason: locked.disabledReason },
          );
        }
      }
      await sleep(live ? 1200 : 400);
      const probedAt = Date.now();
      const results: CliProbeResult[] = [];
      const remoteTransports = remoteTransportsOf(state);
      for (const cli of state.cli) {
        if (!requested.includes(cli.executable)) continue;
        if (!cli.localEnabled) continue; // 策略锁定：本机禁用的 CLI 永不探测（连 --version 也不执行）
        cli.lastProbeAt = probedAt;
        // 远端通道行：该传输下任一节点探活鉴权失败即判为鉴权失败
        const channel = remoteTransports.has(cli.executable);
        const authFailed =
          channel && state.nodes.some((node) => node.runner === cli.executable && node.detail === 'REMOTE_AUTH_FAILED');
        const ok = cli.state === 'ready' && !authFailed;
        const timing = PROBE_DURATION_MS[cli.executable];
        results.push({
          executable: cli.executable,
          ok,
          live,
          version: cli.version,
          resolvedPath: cli.resolvedPath,
          programKind: cli.programKind,
          errorCode: ok
            ? null
            : authFailed
              ? 'REMOTE_AUTH_FAILED'
            : cli.proxyEnv === 'missing'
              ? 'AGY_PROXY_PRECONDITION'
              : cli.state === 'missing'
                ? 'EXECUTABLE_NOT_FOUND'
                : channel
                  ? 'REMOTE_UNAVAILABLE'
                  : 'PROCESS_EXIT_NONZERO',
          detail: probeDetail(cli, live, ok, channel),
          durationMs: timing ? (live ? timing.live : timing.passive) : live ? 4200 : 180,
          probedAt,
        });
      }
      emit('cli:status', state.cli);
      // 探测了远端通道行 → 同步刷新经这些传输接入的已启用节点的探活时间
      const probedTransports = requested.filter((id) => remoteTransports.has(id));
      if (probedTransports.length > 0) {
        for (const node of state.nodes) {
          if (node.enabled && probedTransports.includes(node.runner)) node.lastProbeAt = probedAt;
        }
        emit('node:status', state.nodes);
      }
      return results;
    },

    // V1.1 · 授权账本 / 策略引擎 / 声明式自定义 CLI / 发送前预检（lib.rs 中紧随 cli_probe 注册）
    consent_get: (req) => consentGet(m1, req?.scope),

    consent_grant: (req) => {
      const previous_value = consentGet(m1, req.scope);
      const value = consentGrant(m1, req);
      approvals.record('consent.decide', req.scope, 't1', 'succeeded', { previous_value, new_value: value });
      return value;
    },

    policy_get: () => m1.policy,

    policy_update: (req) => {
      const previous_value = m1.policy;
      requireGate('policy_change', { id: req.id, previous_value, rules: req.rules ?? null,
        passthroughAllowlist: req.passthroughAllowlist ?? null }, req.confirm);
      const profile = policyUpdate(state, m1, req);
      approvals.record('policy.update', req.id, 't2', 'succeeded', { previous_value, new_value: profile });
      // 与后端一致：策略变化后推送最新 cli_status（mock 另推 node_status：本机节点的 agents 随策略变化）
      emit('cli:status', state.cli);
      emit('node:status', state.nodes);
      return profile;
    },

    driver_list: () => [...m1.drivers.values()].sort((a, b) => a.createdAt - b.createdAt || (a.spec.id < b.spec.id ? -1 : 1)),

    driver_upsert: (req) => {
      const driver = driverUpsert(state, m1, req);
      emit('cli:status', state.cli);
      return driver;
    },

    driver_delete: (req) => {
      driverDelete(state, m1, req?.id);
      emit('cli:status', state.cli);
    },

    driver_probe: async (req) => {
      await sleep(req?.live === true ? 900 : 260);
      const result = driverProbe(state, m1, req);
      emit('cli:status', state.cli);
      return result;
    },

    // M1-B10 · 可执行文件能力（lib.rs 中紧随 driver_probe）
    exe_caps_list: () => exeCapsList(harness),
    exe_caps_probe: async (req) => {
      await sleep(260);
      return exeCapsProbe(harness, req, Date.now());
    },

    // BE-N2 · 槽位席位（./n4SlotSeats.ts）；V1.2 BE-N5 · 席位级联网策略（./m4SeatNetwork.ts，含 T2/T3 确认与审计）
    slot_seats_get: slotSeatHandlers.slot_seats_get,
    slot_seats_set: slotSeatHandlers.slot_seats_set,
    seat_network_get: seatNetwork.seat_network_get,
    seat_network_set: seatNetwork.seat_network_set,

    preflight_check: (req) => preflightCheck(state, m1, req, (projectId) => projectWriteOwner(projectId)?.id ?? null),

    // V1.1 · 开放式自定义编排模板（lib.rs 中紧随 preflight_check 注册）
    workflow_list: () => workflowList(workflows),
    workflow_get: (req) => workflowGet(workflows, req?.id),
    workflow_save: (req) => workflowSave(workflows, req?.template),
    workflow_clone: (req) => workflowClone(workflows, req?.sourceId, req?.name),
    workflow_delete: (req) => {
      workflowDelete(workflows, req?.id);
    },

    // M1-B11 · 卡级验证 / 收割发现 / 卡级工作树（lib.rs 中紧随 workflow_delete；决策类转交同一决策邮箱）
    verify_profile_get: (req) => verifyProfileGet(harness, req),
    verify_profile_trust: (req) => handlers.orch_decide({ ...req, choice: 'trust_and_run' }),
    card_verifications_list: (req) => {
      const run = [...state.orchestrationRuns.values()].find(({ taskCards }) => taskCards.some(({ id }) => id === req?.taskCardId));
      return run ? cardVerificationsList(harness, run, req) : [];
    },
    card_verify_override: (req) => {
      const run = requireRun(req?.runId);
      cardVerifyOverride(run, req, Date.now());
      approvals.record(req.mode === 'skip' ? 'verify.skip' : 'verify.mode_override', req.taskCardId,
        req.mode === 'skip' ? 't2' : 't1', 'succeeded', { mode: req.mode }, req.requestId);
      publishRun(run);
    },
    harvest_findings_list: (req) => harvestFindingsList(req),
    harvest_findings_accept: (req) => handlers.orch_decide({ ...req, choice: 'accept_findings' }),
    card_worktrees_list: (req) => cardWorktreesList(requireRun(req?.runId), req),

    // V1.2 · 外部传输插件状态 + 8 个中立远端任务命令（lib.rs 中紧随 workflow_delete；按 transportId 驱动 RemoteOps 状态机）
    plugin_list: () => mockPlugins(),
    remote_job_inspect: ({ transportId, req }) => viaTransport(transportId, () => handlers.remoteInspect(req)),
    remote_job_diff: ({ transportId, req }) => viaTransport(transportId, () => handlers.remoteDiff(req)),
    remote_job_review: ({ transportId, req }) => viaTransport(transportId, () => handlers.remoteReview(req)),
    remote_job_merge: ({ transportId, req }) => viaTransport(transportId, () => handlers.remoteMerge(req)),
    remote_job_discard: ({ transportId, req }) => viaTransport(transportId, () => handlers.remoteDiscard(req)),
    remote_job_cancel: ({ transportId, req }) => viaTransport(transportId, () => handlers.remoteCancel(req)),
    remote_route_preview: ({ transportId, req }) => viaTransport(transportId, () => handlers.remoteRoutePreview(req)),
    remote_iso_gc: ({ transportId, req }) => viaTransport(transportId, () => handlers.remoteIsoGc(req)),

    // M1-B05 · UD-10 遗留隔离引用两步清理（lib.rs 中紧随 remote_iso_gc；标准 { req }，与传输无关）
    legacy_refs_preview: (req) => legacyRefPreview(requireProject(req?.projectId).id),
    legacy_refs_cleanup: (req) => legacyRefsCleanup(req),

    // V1.2 · 跨端算力设备 + 本机算力共享（lib.rs 中紧随 legacy_refs_cleanup；./m4Devices.ts）
    device_list: deviceHandlers.device_list,
    device_add_ssh: deviceHandlers.device_add_ssh,
    device_pair_lan: deviceHandlers.device_pair_lan,
    device_remove: deviceHandlers.device_remove,
    local_share_status: deviceHandlers.local_share_status,
    local_share_toggle: deviceHandlers.local_share_toggle,

    // 23–24
    node_status: () => state.nodes,

    remoteCancel: (req) => {
      const loc = requireSpan(req.spanId);
      const { span } = loc;
      if (span.runner !== transport || span.remoteJobId === null) {
        fail('INVALID_ARGUMENT', `远端取消只适用于已拿到 remoteJobId 的 ${transport} span`, {
          spanId: span.id,
          transportId: transport,
        });
      }
      if (span.remoteState === null || !REMOTE_CANCELLABLE_STATES.has(span.remoteState)) {
        fail('INVALID_ARGUMENT', `remoteState=${span.remoteState ?? 'null'} 不允许取消远端任务`, {
          spanId: span.id,
          remoteState: span.remoteState,
        });
      }
      if (isActiveSpanState(span.state)) {
        // 远端任务取消后 --wait 进程随之结束
        finish(loc, {
          state: 'interrupted',
          exitCode: null,
          errorCode: 'CANCELLED_BY_USER',
          errorMessage: '远端任务已由用户取消。',
          remoteState: 'cancelled',
        });
        return;
      }
      // 已终态（超时 / 重启）：只更新远端状态，已归档的原始行保持不变
      touch(span, { remoteState: 'cancelled' });
    },

    // 25–29
    orch_triage_preview: (req) => mockTriage(state, req.prompt, req.refs, state.settings.routeMode, state.settings.routePins),

    orch_start: (req) => {
      const session = requireSession(req.sessionId);
      const project = requireProject(session.projectId);
      // V1.1：可选 workflowId（缺省 / 内置黄金模板 = 原有固定流程；自定义模板 = 通用 DAG 调度）
      const workflowId = typeof req.workflowId === 'string' ? req.workflowId : null;
      const template = workflowId === null || workflowId === BUILTIN_WORKFLOW_ID ? null : workflowGet(workflows, workflowId);
      if (!req.prompt?.trim() || req.prompt.includes('\0')) fail('INVALID_ARGUMENT', 'A nonempty prompt without NUL is required');
      if (utf8Bytes(req.prompt) > state.aliases.limits.maxPromptBytes) fail('PROMPT_TOO_LARGE', 'Prompt exceeds the byte budget');
      if (req.review !== undefined) validateReview(req.review);
      if (req.execution !== 'plan_only' && req.execution !== 'sandbox') {
        fail('EXECUTION_MODE_FORBIDDEN', 'Only read-only planning or sandbox execution is available');
      }
      if (req.execution === 'sandbox' && (req.writeIsolation ?? state.settings.writeIsolation) === 'write_lock') {
        const active = projectWriteOwner(project.id);
        if (active) fail('PROJECT_WRITE_LOCKED', '请结束或取消此项目的写入会话，或选择 Git Worktree。', {
          projectId: project.id, activeRunId: active.id,
        });
      }
      if ([...state.orchestrationRuns.values()].some((run) =>
        run.sessionId === session.id && !isTerminalOrchestrationState(run.state))) {
        fail('INVALID_ARGUMENT', 'This session already has an active orchestration');
      }
      if (req.mode === 'manual') {
        for (const role of ROLES) {
          const pin = req.pins[role];
          if (!pin) continue;
          const target = resolveTarget(state, {
            role, alias: pin.alias ?? undefined, effort: pin.effort ?? undefined, node: pin.node ?? undefined,
          }, req.confirm);
          if (req.execution === 'sandbox' && role === 'codex' && target.node.runner !== 'local') {
            fail('EXECUTION_MODE_FORBIDDEN', 'Sandbox execution requires local Codex');
          }
        }
      }
      const runId = nextId('orch-mock');
      const turnId = nextId('t-mock');
      const refs = normalizeRefs(project, req.refs);
      const at = Date.now();
      const { run, turn } = makeMockRun(state, session, { ...req, refs }, runId, turnId, at);
      if (workflowId !== null) run.workflowId = workflowId;
      if (template !== null) {
        run.workflowTemplate = wire(template);
        if (template.isolation.execution === 'plan_only') run.execution = 'plan_only';
        emit('orch:run', run);
        sessionChanged(session.id);
        scheduleWorkflow(run, turn, template);
        return { runId, turnId };
      }
      emit('orch:run', run);
      sessionChanged(session.id);
      schedule(runId, 1000, () => {
        const at = Date.now();
        const spanStart = turn.spans.length;
        for (const role of ['claude', 'gemini'] as const) {
          addMockStep(state, run, turn, {
            kind: 'proposal', phase: 'planning', role, at, instantaneous: true, text: '提案已归档。',
          });
        }
        const card = newTaskCard(run, at);
        Object.assign(card, {
          stage: req.execution === 'sandbox' ? 'dispatched' : 'r2_result',
          r2Result: run.review.master && run.review.r2 ? 'passed' : 'skipped',
          execState: req.execution === 'sandbox' ? 'running' : 'not_run',
        });
        if (req.execution === 'sandbox') {
          run.state = 'execution';
          const step = addMockStep(state, run, turn, { kind: 'execution', phase: 'execution', role: 'codex', at, state: 'running', card });
          card.attempts = 1;
          schedule(runId, 2200, () => {
            const endedAt = Date.now();
            const span = turn.spans.find(({ id }) => id === step.spanId)!;
            Object.assign(step, { state: 'done', endedAt, outputSummary: '沙箱验收文档已归档。' });
            Object.assign(card, { execState: 'passed', updatedAt: endedAt, rev: card.rev + 1 });
            card.outputs.push(mockSandboxOutput(1));
            finish({ span, turn, sessionId: run.sessionId }, { state: 'done', finalText: step.outputSummary, exitCode: 0 });
            publishRun(run);
            scheduleReport(run);
          });
        } else run.state = 'assign_tasks';
        publishRun(run);
        for (const span of turn.spans.slice(spanStart)) emit('run:span', span);
        if (req.execution === 'plan_only') scheduleReport(run);
      });
      return { runId, turnId };
    },

    orch_get: ({ runId }) => requireRun(runId),

    orch_decide: (req) => {
      if (!req.requestId?.trim() || Array.from(req.requestId).length > 128) fail('INVALID_ARGUMENT', 'Invalid approval request ID');
      const fingerprint = canonical(req);
      const receipt = receipts.get(req.requestId);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT', 'Request ID was used for a different decision');
        approvals.record('decision.resolve', req.decisionId, 't1', 'replayed', {}, req.requestId);
        return wire(receipt.view);
      }
      const run = requireRun(req.runId);
      const decision = run.decisions.find(({ id }) => id === req.decisionId);
      if (run.state !== 'awaiting_decision' || decision?.state !== 'pending' || decision.rev !== req.rev) {
        fail('DECISION_STALE', 'Decision ID or revision is stale', { actorChannel: decision?.resolvedByChannel ?? null,
          actorDeviceId: decision?.resolvedByDeviceId ?? null, resolvedAt: decision?.resolvedAt ?? null });
      }
      if (!decision.options.some(({ choice, disabledReason }) => choice === req.choice && disabledReason === null)) {
        fail('ORCH_INVALID_TRANSITION', 'Decision choice is unavailable');
      }
      if (Array.from(req.note ?? '').length > LIMITS.decisionNoteMaxChars) fail('INVALID_ARGUMENT', 'Decision note is too long');
      const at = Date.now();
      const gate = decision.options.some(o => o.choice === req.choice && o.requiresConfirm)
        ? decisionGate(decision, req.choice) : null;
      const gated = gate !== null;
      if (gate) requireGate(gate.reason,
        { decisionId: decision.id, rev: String(req.rev), choice: req.choice, effortMax: req.options?.effortMax ?? false, note: req.note ?? null },
        req.confirm ?? req.options?.confirm, gate.summary, gate.extra);
      if (req.choice === 'switch_seat') {
        const adjustment = switchSeatAdjustment(decision);
        if (adjustment) run.routeAdjustments = [...run.routeAdjustments, adjustment];
      }
      const resolved = () => {
        receipts.set(req.requestId, { fingerprint, view: wire(run) });
        approvals.record('decision.resolve', req.decisionId, gated ? 't2' : 't1', 'succeeded', { previous_value: 'pending', choice: req.choice }, req.requestId);
        return run;
      };
      Object.assign(decision, { state: 'resolved', choice: req.choice, note: req.note ?? null, resolvedAt: at, resolvedByChannel: 'desktop', rev: decision.rev + 1 });
      if (req.choice === 'stop') {
        cancelMockRun(run, req.note);
        return resolved();
      }
      run.state = run.resumeState ?? 'reporting';
      run.resumeState = null;
      if (req.choice === 'replan') run.replanCount += 1;
      const card = run.taskCards.find(({ id }) => id === decision.taskCardId);
      const turn = runTurn(run);
      const before = turn.spans.length;
      if (card) {
        if (req.choice === 'accept_current') card.execState = 'accepted';
        else {
          if (req.choice === 'authorize_extra_round') card.r3ExtraRounds += 1;
          if (req.choice === 'revise_once') {
            card.revision += 1;
            card.r2Result = 'passed';
            addMockStep(state, run, turn, { kind: 'card_revision', phase: 'assign_tasks', role: 'claude', at,
              card, instantaneous: true, text: '验收范围已补充重载对照。' });
          }
          card.attempts += 1;
          card.stage = 'dispatched';
          card.execState = 'passed';
          const subject = addMockStep(state, run, turn, { kind: 'execution', phase: 'execution', role: 'codex', at,
            card, attempt: card.attempts, instantaneous: true, text: '验收结果已归档。' });
          card.outputs.push(mockSandboxOutput(card.attempts));
          if (run.review.master && run.review.r3) {
            const step = addMockStep(state, run, turn, { kind: 'r3_review', phase: 'execution', role: 'gemini', at,
              card, subject, round: card.attempts, instantaneous: true, text: '补充证据已核对。' });
            run.reviews.push({
              id: `${step.id}-review`, gate: 'r3', round: step.round, reviewerRole: step.role, reviewerStepId: step.id,
              subjectStepId: subject.id, taskCardId: card.id, verdict: 'pass', points: [],
              authorizedByDecisionId: req.choice === 'authorize_extra_round' ? decision.id : null,
              createdAt: at, decidedAt: step.endedAt,
            });
          }
          run.state = 'execution';
        }
        card.updatedAt = at;
        card.rev += 1;
      }
      publishRun(run);
      for (const span of turn.spans.slice(before)) emit('run:span', span);
      scheduleReport(run);
      return resolved();
    },

    orch_cancel: (req) => {
      const run = requireRun(req.runId);
      if (isTerminalOrchestrationState(run.state)) fail('ORCH_INVALID_TRANSITION', 'Run already ended');
      cancelMockRun(run, req.reason);
    },

    // 30–34
    span_tool_events: (req) => {
      const limit = requirePageLimit(req.limit, LIMITS.spanToolEventsPageMax);
      const cursor = req.cursor === undefined ? null : readToolCursor(req.cursor);
      requireSpan(req.spanId);
      const pending = (state.toolEvents.get(req.spanId) ?? [])
        .filter((item) => cursor === null || compareToolPosition(item, cursor) > 0).sort(compareToolPosition);
      const items = pending.slice(0, limit);
      const last = items.at(-1);
      const truncated = pending.length > limit;
      return { items, truncated, nextCursor: last && truncated ? btoa(`${last.occurredAt}:${last.id}`) : null };
    },

    board_snapshot: (req) => {
      requirePageLimit(req.limit, LIMITS.boardSnapshotGroupsMax);
      if (typeof req.onlyWaiting !== 'boolean') fail('INVALID_ARGUMENT', 'onlyWaiting is required');
      return mockBoardSnapshot(state, req, serial === 100 && !changedRun ? T0 : Math.max(T0, Date.now()));
    },

    sandbox_artifact_read: (req) => {
      if (normalizeRel(req.relPath) !== req.relPath) fail('SANDBOX_VIOLATION', 'Invalid sandbox path');
      for (const n of [req.maxPreviewBytes, req.attempt]) {
        if (n !== undefined && (!Number.isInteger(n) || n < 1)) fail('INVALID_ARGUMENT', 'Preview limit and attempt must be positive');
      }
      const run = requireRun(req.runId);
      const card = run.taskCards.find(({ id }) => id === req.taskCardId);
      const output = card?.outputs.filter(({ relPath, attempt }) =>
        relPath === req.relPath && (req.attempt === undefined || attempt === req.attempt)).at(-1);
      if (!output || output.changeKind === 'deleted' || output.relPath !== SANDBOX_FIXTURE_PATH) {
        fail('NOT_FOUND', 'Sandbox artifact was deleted, expired or not found');
      }
      const all = encoder.encode(SANDBOX_FIXTURE_TEXT);
      const cap = Math.min(req.maxPreviewBytes ?? PREVIEW_LIMITS.text, PREVIEW_LIMITS.text);
      const truncated = all.length > cap;
      const { content, lossy } = decodeUtf8(all.subarray(0, cap), truncated);
      return {
        projectId: run.projectId, relPath: output.relPath, bytes: all.length, sha256: sha256HexBytes(all),
        mime: 'text/markdown', kind: 'text', encoding: 'utf8', content, truncated, utf8Lossy: lossy,
      };
    },

    remoteIsoGc: (req) => {
      if (typeof req.dryRun !== 'boolean') fail('INVALID_ARGUMENT', 'dryRun is required');
      const report: WireCommandRes<'remote_iso_gc'> = { scannedProjects: state.projects.length, deleted: [], kept: [], legacy: [], errors: [] };
      for (const ref of state.isoRefs) {
        if ((ref.state === 'gc_deleted' || ref.state === 'released') && ref.currentSha === null) continue;
        const span = ref.spanId === null ? null : findSpan(ref.spanId)?.span;
        const confirmed = ref.origin === 'legacy_inventory' && req.confirmLegacy?.some((entry) =>
          entry.projectId === ref.projectId && entry.refName === ref.refName && entry.observedSha === ref.currentSha);
        const moved = ref.state === 'kept_moved' || ref.state === 'gc_deleted' || ref.state === 'released'
          || (ref.origin === 'recorded' && ref.currentSha !== null && ref.currentSha !== ref.baseSha);
        const terminal = span && !isActiveSpanState(span.state) &&
          (ref.remoteJobId === null || ['succeeded', 'failed', 'cancelled'].includes(ref.remoteState ?? ''));
        if (terminal && !moved && (ref.origin === 'recorded' || confirmed)) {
          report.deleted.push({ ...ref, state: 'gc_deleted', reason: req.dryRun ? 'would_delete' : 'deleted_with_cas' });
          if (!req.dryRun) Object.assign(ref, { state: 'gc_deleted', currentSha: null, reason: 'deleted_with_cas' });
        } else if (ref.origin === 'legacy_inventory') {
          report.legacy.push({ ...ref, state: 'kept_unknown', reason: 'legacy_requires_confirmation_and_terminal_span' });
        } else report.kept.push({ ...ref, state: moved ? 'kept_moved' : 'kept_uncertain', reason: moved ? 'ref_moved' : 'span_or_remote_outcome_unconfirmed' });
      }
      return report;
    },

    remoteDiscard: (req) => {
      if (!req.confirmed) fail('CONFIRMATION_REQUIRED', 'Explicit remote job discard confirmation is required (mock)', REMOTE_APPROVAL_DETAIL);
      const report: WireCommandRes<'remote_job_discard'> = { discarded: [], skipped: [], errors: [] };
      for (const target of req.targets) {
        const ref = state.isoRefs.find(({ projectId, refName }) => projectId === target.projectId && refName === target.refName);
        const span = ref?.spanId ? findSpan(ref.spanId)?.span : undefined;
        const { remoteJobId } = target;
        const reason = !REMOTE_PROJECT_ID_RE.test(remoteJobId) ? 'invalid_remote_job_id'
          : !ref ? 'isolation_ref_not_registered'
          : !span || isActiveSpanState(span.state) ? 'span_not_terminal'
          : ref.state !== 'released' && ref.state !== 'gc_deleted' ? 'isolation_ref_not_released'
          : ref.remoteJobId !== remoteJobId || span.remoteJobId !== remoteJobId ? 'remote_job_not_confirmed'
          : ref.remoteState === 'discarded' ? 'task_already_handled'
          : !['succeeded', 'failed', 'cancelled'].includes(ref.remoteState ?? '') ? 'remote_job_not_confirmed'
          : ref.currentSha !== null ? 'isolation_ref_still_in_use' : null;
        if (reason !== null || !ref || !span) {
          report.skipped.push({ remoteJobId, reason: reason ?? 'remote_job_not_confirmed' });
          continue;
        }
        ref.remoteState = 'discarded';
        touch(span, { remoteState: 'discarded' });
        report.discarded.push(remoteJobId);
      }
      return report;
    },

    remoteInspect: ({ taskId }) => {
      const span = requireRemoteJob(taskId);
      return {
        task: taskSummary(span, taskId),
        verification: { valid: true },
        recentEvents: [{ seq: 1, type: 'tool_use', ts: new Date(span.queuedAt).toISOString(), payload: { name: 'Read' } }],
        eventsHasMore: false,
      };
    },

    remoteDiff: ({ taskId }) => {
      requireRemoteJob(taskId);
      return {
        stat: ' sample.txt | 1 +',
        patch: 'diff --git a/sample.txt b/sample.txt\n--- a/sample.txt\n+++ b/sample.txt\n@@ -0,0 +1 @@\n+sample\n',
        truncated: false, nextOffset: null, previewLimit: 4096,
      };
    },

    remoteRoutePreview: ({ projectId, agent = 'auto', node = 'auto' }) => {
      for (const id of [projectId, agent, node]) checkRemoteId(id);
      checkRemoteAuth();
      if (!state.projects.some((project) => project.remoteProjectId === projectId)) fail('NOT_FOUND', '远端项目不存在');
      const requestedAgent = agent === 'auto' ? 'claude' : agent;
      const candidates = state.nodes.filter((item) => item.runner === transport && (node === 'auto' || node === item.id))
        .map((item) => {
          const reasons = [];
          const effectiveMaxSessions = item.maxConcurrent ?? null;
          if (!item.enabled) reasons.push('NODE_DISABLED');
          if (item.online !== true) reasons.push('NODE_NOT_ONLINE');
          if (!item.agents.includes(requestedAgent)) reasons.push('AGENT_UNAVAILABLE');
          if (effectiveMaxSessions !== null && item.runningSpans >= effectiveMaxSessions) reasons.push('CAPACITY_REACHED');
          return {
            nodeId: item.id, agent: requestedAgent, eligible: reasons.length === 0, reasons,
            activeSessions: item.runningSpans, effectiveMaxSessions,
          };
        });
      const selected = candidates.find((item) => item.eligible);
      return {
        selectedNodeId: selected?.nodeId ?? null, selectedAgent: selected?.agent ?? null,
        reason: selected ? 'eligible (mock)' : 'no eligible node (mock)', candidates,
      };
    },

    remoteReview: ({ taskId, decision, reason, confirmed }) => {
      if (confirmed !== true) fail('CONFIRMATION_REQUIRED', '请先核对评审操作与任务', REMOTE_APPROVAL_DETAIL);
      const span = requireRemoteJob(taskId);
      if (reason !== undefined && (utf8Bytes(reason) > 2000 || /\p{Cc}/u.test(reason))) {
        fail('UNSAFE_ARGUMENT', 'Invalid remote review reason');
      }
      const owned = state.isoRefs.find((ref) => ref.origin === 'recorded' && ref.spanId === span.id && ref.remoteJobId === taskId);
      const next = { approve: 'approved', return: 'needs_changes', reject: 'rejected' }[decision];
      if (!owned || span.remoteState !== 'review' || !next) fail('UNSAFE_ARGUMENT', '只能审批处于评审中的隔离任务');
      owned.remoteState = next;
      touch(span, { remoteState: next });
      return taskSummary(span, taskId);
    },

    orch_interrupt: ({ runId, scope }) => {
      const run = requireRun(runId);
      if (scope === 'whole_run') {
        if (isTerminalOrchestrationState(run.state)) fail('ORCH_INVALID_TRANSITION', 'Run already ended');
        cancelMockRun(run);
        audit('interrupt_whole_run', run, 'run', run.id);
      } else interruptMockSubordinates(run);
    },
    audit_logs_query: ({ projectId, runId, subjectId, actor, action, limit = 50, offset = 0 }) => {
      const items = auditLogs.filter((row) => (projectId === undefined || projectId === row.projectId)
        && (runId === undefined || runId === row.runId)
        && (subjectId === undefined || subjectId === row.entry.subjectId)
        && (actor === undefined || actor === row.entry.actor)
        && (action === undefined || action === row.entry.action))
        .reverse().sort((a, b) => b.entry.at - a.entry.at);
      const count = Math.min(200, Math.max(1, limit));
      return { items: items.slice(offset, offset + count).map(({ entry }) => entry), total: items.length };
    },
    orch_export_bundle: ({ runId, outputPath }) => {
      const run = requireRun(runId);
      if (!/\.zip$/i.test(outputPath)) fail('INVALID_ARGUMENT', '请选择 .zip 保存路径');
      const receipt = { outputPath, bytes: 4096, filesCount: 6, manifestSha256: sha256Hex(`mock-replay:${runId}`) };
      audit('orch_export_bundle', run, 'run', runId, { bytes: receipt.bytes, filesCount: receipt.filesCount });
      return receipt;
    },
    project_write_lock_status: ({ projectId }) => ({
      projectId, activeRunId: projectWriteOwner(projectId)?.id ?? null,
    }),
    project_worktree_list: ({ projectId }) => projectWorktrees(projectId),
    project_worktree_discard: ({ worktreeId, confirm }) => {
      const run = requireRun(worktreeId);
      const tree = projectWorktrees(run.projectId).find(({ id }) => id === worktreeId);
      if (!tree) fail('NOT_FOUND', 'Project worktree was not found');
      if (tree.discardedAt !== null) {
        approvals.record('worktree.discard', worktreeId, 't2', 'replayed', {});
        return;
      }
      if (!isTerminalOrchestrationState(run.state)) fail('ORCH_INVALID_TRANSITION', '请等待会话结束');
      requireGate('discard_worktree', tree, confirm);
      discardedWorktrees.set(worktreeId, Date.now());
      const seq = approvals.record('worktree.discard', worktreeId, 't2', 'succeeded', { previous_value: tree });
      audit('project_worktree_discard', run, 'run', worktreeId, { approvalAuditSeq: seq });
    },
    sandbox_merge_outputs: (req) => {
      // ① 形状校验先于任何状态读取（SandboxMergeReq::from_wire / validate）
      for (const field of ['runId', 'taskCardId', 'expectedOutputsDigest', 'expectedTargetHead', 'expectedTargetState', 'idempotencyKey'] as const) {
        if (typeof req?.[field] !== 'string') fail('INVALID_ARGUMENT', 'Invalid sandbox merge request');
      }
      if (!req.confirm) fail('CONFIRMATION_REQUIRED', 'Confirm the reviewed sandbox merge');
      if (!MERGE_KEY_RE.test(req.idempotencyKey) || !MERGE_SHA_RE.test(req.expectedOutputsDigest)
        || !MERGE_SHA_RE.test(req.expectedTargetState)
        || !(req.expectedTargetHead === 'NON_GIT' || MERGE_HEAD_RE.test(req.expectedTargetHead))) {
        fail('INVALID_ARGUMENT', 'Invalid sandbox merge key or expected digest');
      }
      const { reason } = req.confirm;
      if (typeof req.confirm.digest !== 'string' || !MERGE_SHA_RE.test(req.confirm.digest)
        || (reason !== 'sandbox_merge' && reason !== 'out_of_scope_merge')) {
        fail('CONFIRM_DIGEST_MISMATCH', 'Invalid sandbox confirmation');
      }
      const approved = [...(req.approvedOutOfScopePaths ?? [])].sort();
      const allowRemerge = req.allowRemerge === true;
      const sel = mergeSelection(req);
      const owner = projectWriteOwner(sel.run.projectId);
      if (owner) fail('PROJECT_WRITE_LOCKED', '请先结束当前写入会话', { projectId: sel.run.projectId, activeRunId: owner.id });
      // ② Guard：确认凭据绑定请求携带的三摘要（前端只能原样回传预览下发的 confirm）
      const reviewed = mergeReviewed(sel, req.expectedOutputsDigest, req.expectedTargetHead, req.expectedTargetState);
      if (req.confirm.digest !== mergeGateDigest(reason, reviewed)) fail('CONFIRM_DIGEST_MISMATCH', 'Confirm the reviewed sandbox merge');
      const tier = reason === 'out_of_scope_merge' ? 't3' : 't2';
      // ③ 幂等：同键同载荷按成功重放原回执（不重复写盘）；同键不同载荷冲突；写入中 / 已失败按 reason 区分
      const payload = sha256Hex(canonical({ ...reviewed, sortedApprovedOutOfScopePaths: approved, allowRemerge }));
      const prior = sandboxMerges.records.find(({ idempotencyKey }) => idempotencyKey === req.idempotencyKey);
      if (prior) {
        if (prior.payloadDigest !== payload) fail('IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another payload');
        if (prior.state === 'applying') mergeStale('interrupted_applying', prior.mergeId);
        if (prior.state === 'failed') mergeStale('previously_failed');
        if (!prior.receipt) mergeStale('missing_receipt');
        approvals.record('merge.apply', sel.card.id, tier, 'replayed', { mergeId: prior.mergeId }, req.idempotencyKey);
        return { ...prior.receipt, replayed: true };
      }
      // ④ 同一目标：残留「写入中」记录 → 恢复保护；已合入且未允许再次合入 → 重复合入
      const interrupted = interruptedMerge(sel);
      if (interrupted) mergeStale('interrupted_applying', interrupted.mergeId);
      if (!allowRemerge && latestMerge(sel)) {
        fail('SANDBOX_MERGE_DUPLICATE', 'This attempt has already been merged into the target');
      }
      // ⑤ 重算三摘要：任一不一致即陈旧（含不提交 commit 直接改目标文件）
      const current = mergeSnapshot(sel);
      if (current.outputsDigest !== req.expectedOutputsDigest) mergeStale('outputs_digest');
      if (current.targetHead !== req.expectedTargetHead) mergeStale('target_head');
      if (current.targetState !== req.expectedTargetState) mergeStale('target_state');
      // ⑥ 越界：存在不可覆写路径一律拒绝；审批路径必须与越界路径集合完全相等（子集 / 超集 / 重复都拒绝）
      if (current.nonOverridablePaths.length > 0 || canonical([...current.outOfScopePaths].sort()) !== canonical(approved)) {
        fail('SANDBOX_VIOLATION', 'Merge requires exact approval of all overridable out-of-scope paths');
      }
      if (current.confirm.reason !== reason || current.confirm.digest !== req.confirm.digest) {
        fail('CONFIRM_DIGEST_MISMATCH', 'Invalid sandbox confirmation tier');
      }
      // ⑦ 预检：目标中已暂存的修改与产出重叠（只读预览无法提前发现）
      const staged = sandboxMerges.staged.get(sel.targetPath);
      const clash = sel.files.find(({ relPath }) => staged?.has(relPath));
      if (clash) fail('MERGE_CONFLICT', `目标文件已更改或存在暂存修改，未合入：${clash.relPath}`);
      // ⑧ 预留 applying → 写盘 → applied（写盘失败置 failed 并记失败审计）
      const receipt: WireCommandRes<'sandbox_merge_outputs'> = {
        mergeId: nextId('merge'), mergedFiles: sel.files.map(({ relPath }) => relPath), targetPath: sel.targetPath,
        commitSha: null, replayed: false, forcedOutOfScope: current.outOfScopePaths,
      };
      const record: MockSandboxMergeRecord = {
        mergeId: receipt.mergeId, idempotencyKey: req.idempotencyKey, payloadDigest: payload, state: 'applying',
        runId: sel.run.id, taskCardId: sel.card.id, attempt: sel.attempt,
        targetPath: sel.targetPath, targetWorktreeId: sel.targetWorktreeId, receipt: null,
      };
      sandboxMerges.records.push(record);
      const detail = { mergeId: receipt.mergeId, targetPath: receipt.targetPath, forcedOutOfScope: receipt.forcedOutOfScope };
      if (sandboxMerges.failNextApply) {
        sandboxMerges.failNextApply = false;
        record.state = 'failed';
        approvals.record('merge.apply', sel.card.id, tier, 'rejected', { ...detail, error: 'MERGE_CONFLICT' }, req.idempotencyKey);
        audit('sandbox_merge_outputs', sel.run, 'task_card', sel.card.id, { ...detail, error: 'MERGE_CONFLICT' });
        fail('MERGE_CONFLICT', '写入目标文件失败，已撤销本次合入');
      }
      const disk = sandboxMerges.targets.get(sel.targetPath) ?? new Map<string, string>();
      sandboxMerges.targets.set(sel.targetPath, disk);
      for (const { relPath, changeKind, sha256 } of sel.files) {
        if (changeKind === 'deleted' || sha256 === null) disk.delete(relPath);
        else disk.set(relPath, sha256);
      }
      receipt.postMergeState = mergeSnapshot(sel).targetState;
      receipt.shadowRef = `${sel.head === 'NON_GIT' ? 'file:' : 'refs/kordox/shadows/'}pre-merge/${receipt.mergeId}`;
      record.state = 'applied';
      record.receipt = receipt;
      if (receipt.forcedOutOfScope.length > 0 && !(sel.card.riskFlags ?? []).includes('out_of_scope_forced')) {
        sel.card.riskFlags = [...(sel.card.riskFlags ?? []), 'out_of_scope_forced'];
      }
      const seq = approvals.record('merge.apply', sel.card.id, tier, 'succeeded', detail, req.idempotencyKey);
      audit('sandbox_merge_outputs', sel.run, 'task_card', sel.card.id,
        { ...detail, attempt: sel.attempt, fileCount: receipt.mergedFiles.length, approvalAuditSeq: seq });
      return receipt;
    },
    sandbox_merge_preview: (req) => {
      const sel = mergeSelection(req);
      const interruptedMergeId = interruptedMerge(sel)?.mergeId;
      return { ...mergeSnapshot(sel), alreadyApplied: latestMerge(sel), ...(interruptedMergeId ? { interruptedMergeId } : {}) };
    },
    sandbox_merge_recover: (req) => {
      if (typeof req?.mergeId !== 'string' || !req.mergeId.trim()) fail('INVALID_ARGUMENT', 'Invalid merge ID');
      const row = sandboxMerges.records.find(({ mergeId }) => mergeId === req.mergeId);
      if (!row) fail('NOT_FOUND', 'Sandbox merge was not found');
      const run = requireRun(row.runId);
      const owner = projectWriteOwner(run.projectId);
      if (owner) fail('PROJECT_WRITE_LOCKED', '请先结束当前写入会话', { projectId: run.projectId, activeRunId: owner.id });
      if (row.state !== 'applying') mergeStale('not_applying');
      let observed: ReturnType<typeof mergeSnapshot> | undefined;
      try {
        observed = mergeSnapshot(mergeSelection({
          runId: row.runId, taskCardId: row.taskCardId, attempt: row.attempt,
          ...(row.targetWorktreeId !== null ? { targetWorktreeId: row.targetWorktreeId } : {}),
        }));
      } catch {
        // Recovery is still possible when the source or target cannot be inspected.
      }
      const detail = {
        operation: 'mark_interrupted_merge_failed', mergeId: row.mergeId, targetPath: row.targetPath,
        targetHead: observed?.targetHead ?? null, targetState: observed?.targetState ?? null, filesystemModified: false,
      };
      requireGate('sandbox_merge', detail, req.confirm, '标记中断记录为失败，不修改目标文件。');
      row.state = 'failed';
      approvals.record('merge.recover', row.mergeId, 't2', 'succeeded', detail);
    },
    approval_audit_list: (req) => approvalAudit.list(req),
    approval_audit_verify: () => approvalAudit.verify(),
    companion_status: () => ({ ...companionStatus }),
    companion_gateway_set: ({ enabled }) => {
      companionStatus.gatewayEnabled = enabled;
      companionStatus.sessionCount = enabled && companionOnline && pairedDevices.has('demo-phone-1') ? 1 : 0;
      companionStatus.lanAvailable = enabled && companionOnline;
      companionStatus.tailnetAvailable = enabled && companionStatus.tailnetWssEnabled;
      companionStatus.relayConnected = enabled && companionStatus.relayEnabled;
      companionStatus.keepAwakeReason = !enabled ? null : companionStatus.sessionCount > 0
        ? 'active_session' : companionStatus.keepAwakePinned ? 'pinned' : null;
      if (!enabled) companionStatus.pairing = null;
      emitCompanion();
    },
    companion_settings_set: (req) => {
      const { relayConsent, ...settings } = req;
      const sameRelay = req.relayKind === companionStatus.relayKind && req.relayUrl === companionStatus.relayUrl;
      const consent = sameRelay ? companionStatus.relayConsentedAt : null;
      if (req.relayEnabled && (!req.relayKind || !req.relayUrl?.startsWith('wss://') || (consent === null && !relayConsent))) {
        fail('INVALID_ARGUMENT', 'Enabling the relay requires informed consent');
      }
      Object.assign(companionStatus, settings, {
        relayConsentedAt: consent ?? (req.relayEnabled && relayConsent ? Date.now() : null),
        relayConnected: companionStatus.gatewayEnabled && req.relayEnabled,
        tailnetAvailable: companionStatus.gatewayEnabled && req.tailnetWssEnabled,
      });
      handlers.companion_gateway_set({ enabled: companionStatus.gatewayEnabled });
    },
    companion_pair_begin: () => {
      if (!companionStatus.gatewayEnabled) fail('INVALID_ARGUMENT', 'Companion gateway is not enabled');
      const pairingId = nextId('demo-phone');
      const expiresAt = Date.now() + 120_000;
      companionStatus.pairing = { pairingId, expiresAt, sas: '012345' };
      emitCompanion();
      return {
        pairingId,
        expiresAt,
        qrPayload: JSON.stringify({
          v: 1, id: pairingId, psk: 'A'.repeat(43), exp: expiresAt,
          candidates: [{ proto: 'wss', url: 'wss://192.0.2.10/ccp' }],
        }),
      };
    },
    companion_pair_confirm: ({ pairingId, sasMatches }) => {
      if (companionStatus.pairing?.pairingId !== pairingId) {
        if (sasMatches) fail('INVALID_ARGUMENT', 'Pairing is not active');
        return;
      }
      if (sasMatches && companionStatus.pairing.expiresAt <= Date.now()) {
        fail('INVALID_ARGUMENT', 'Pairing expired');
      }
      if (sasMatches) pairedDevices.add(pairingId);
      companionStatus.pairing = null;
      emitCompanion();
    },
    companion_device_update: ({ requireWebauthnT2 }) => {
      if (requireWebauthnT2 === false) fail('INVALID_ARGUMENT', 'WebAuthn is required');
    },
    companion_revoke: ({ deviceId, all }) => {
      if (Number(Boolean(deviceId)) + Number(all === true) !== 1) {
        fail('INVALID_ARGUMENT', 'Choose one device or all devices');
      }
      if (all) pairedDevices.clear();
      else if (!deviceId || !pairedDevices.delete(deviceId)) return;
      if (all || deviceId === 'demo-phone-1') {
        companionStatus.sessionCount = 0;
        companionStatus.keepAwakeReason = companionStatus.gatewayEnabled && companionStatus.keepAwakePinned ? 'pinned' : null;
      }
      emitCompanion();
    },
    companion_sessions_list: () => companionStatus.sessionCount > 0 ? [{
      id: 'demo-phone-1-session', deviceId: 'demo-phone-1', path: 'lan',
      createdAt: 0, lastRequestAt: 0,
    }] : [],
    merge_rollback: ({ mergeId, confirm }) => {
      const record = sandboxMerges.records.find((row) => row.mergeId === mergeId && row.state === 'applied');
      if (!record?.receipt) fail('NOT_FOUND', 'Applied merge not found');
      requireGate('sandbox_merge', { mergeId }, confirm, 'Confirm merge rollback');
      record.receipt = { ...record.receipt, rolledBackAt: record.receipt.rolledBackAt ?? Date.now() };
    },
    inbox_list: ({ segment }) => ({
      cards: companionOnline && (segment === 'all' || segment === 'decide')
        ? [{ runId: 'demo-run-1', queuedBehind: 0, externalApprovalOnly: false, segment: 'decide' }]
        : [],
      nextCursor: null,
    }),
    cli_state_import: ({ driverId, confirmed }) => {
      if (confirmed !== true) fail('CONFIRMATION_REQUIRED', '请确认本次凭据导入');
      const driver = m1.drivers.get(driverId);
      const login = driver?.spec.state?.login;
      if (!driver?.enabled || !login || typeof login === 'string' || !login.state_file.files.length) {
        fail('EXECUTION_MODE_FORBIDDEN', '此驱动不支持凭据文件导入');
      }
    },
    trace_record_enabled_get: ({ projectId }) => {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) fail('INVALID_ARGUMENT', 'Invalid project ID');
      return recording.has(projectId);
    },
    trace_record_enabled_set: ({ projectId, enabled }) => {
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(projectId)) fail('INVALID_ARGUMENT', 'Invalid project ID');
      requireProject(projectId);
      if (enabled) recording.add(projectId);
      else recording.delete(projectId);
      return enabled;
    },
    trace_inspect: ({ projectId, runId }) => {
      const trace = traces.get(runId);
      if (!recording.has(projectId) || !trace || requireRun(runId).projectId !== projectId) {
        fail('NOT_FOUND', 'Rollout trace not found');
      }
      return trace;
    },
    orch_wait_and_resume: ({ requestId, runId }) => {
      if (!requestId || new TextEncoder().encode(requestId).length > 128 || /\p{Cc}/u.test(requestId)) {
        fail('INVALID_ARGUMENT', 'Invalid wait-and-resume request ID');
      }
      const run = requireRun(runId);
      const key = JSON.stringify([runId, requestId]);
      if (waitRequests.has(key)) return run;
      if (isTerminalOrchestrationState(run.state) || run.decisions.some((decision) => decision.state === 'pending')
        || !run.decisions.some((decision) => decision.state === 'resolved' && decision.choice === 'wait_and_resume'
          && (decision.kind === 'capacity_exhausted' || decision.kind === 'sandbox_unavailable'))) {
        fail('DECISION_STALE', 'Run is not waiting to resume');
      }
      // Mock never performs a CLI or network probe; keep the run parked.
      waitRequests.add(key);
      return run;
    },
    run_events_page: ({ runId, afterSeq = 0, limit }) => {
      if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(afterSeq) || afterSeq < 0) {
        fail('INVALID_ARGUMENT', 'Invalid run events cursor or limit');
      }
      const run = state.orchestrationRuns.get(runId);
      const timeline = runTimeline.get(runId) ?? (run ? [initialRunEvent(run)] : []);
      const after = timeline.filter((event) => event.seq > afterSeq);
      const items = after.slice(0, Math.min(limit, 200));
      return { items, nextSeq: items.at(-1)?.seq ?? afterSeq, hasMore: after.length > items.length };
    },
    eval_report_read: ({ reportId = 'latest' }) => {
      if (!/^[A-Za-z0-9_-]{1,96}$/.test(reportId)) fail('INVALID_ARGUMENT', 'Invalid local eval report');
      if (reportId !== 'latest') fail('NOT_FOUND', 'Eval report not found');
      const metrics = {
        engineKnown: true, completedRuns: 4, reviewRounds: 6, decisions: 2, usageEvents: 8,
        inputTokens: 4100, outputTokens: 900, totalTokens: 5000, costMicros: 12000, elapsedMs: 48000,
        eventKinds: { 'run.finished': 4 }, unknownEventKinds: {}, unknownRowTypes: {}, newerSchemaEvents: 0,
      };
      return {
        reportId, comparisonSetVersion: 'fixture-v1',
        a: { ...metrics, passedRuns: 3, passRate: 0.75 },
        b: { ...metrics, passedRuns: 4, passRate: 1 },
      };
    },
    feature_setting_set: featureSettings.set,
    merge_queue_get: mergeQueue.get,
    merge_queue_apply: mergeQueue.apply,
    evidence_report_get: createEvidenceMock(() => featureSettings.get().evidenceReport.enabled),
    ...createRaceMock(fail, approvals),
    routing_suggestion_accept: createRoutingMock(requireRun, fail, approvals),
    ...createRaceReportMock(() => featureSettings.get().evidenceReport.enabled, fail),
    ...memory.candidates,
    ast_grep_probe: astGrepProbe,
    ...memory.rules,
    remoteMerge: ({ taskId, confirmed }) => {
      if (confirmed !== true) fail('CONFIRMATION_REQUIRED', '请确认远端任务合入', REMOTE_APPROVAL_DETAIL);
      const span = requireRemoteJob(taskId);
      const ref = state.isoRefs.find((ref) => ref.origin === 'recorded' && ref.spanId === span.id && ref.remoteJobId === taskId);
      if (!ref || !['review', 'approved', 'merge_blocked'].includes(span.remoteState ?? '')) {
        fail('UNSAFE_ARGUMENT', '只能合入可合入的隔离任务');
      }
      Object.assign(ref, { currentSha: null, remoteState: 'done', state: 'released', reason: 'released_after_merge' });
      touch(span, { remoteState: 'done' });
      // The backend scopes by subject ID, not by the project recorded in the payload.
      audit('remote_job_merge', null, 'remote_job', taskId, { projectId: ref.projectId, spanId: span.id, state: 'done' });
      return taskSummary(span, taskId);
    },
  };

  const devHints = toDevUiHints(params, state.activeSessionId);
  // FE-07：`?modal=nodes` / `?modal=none` 覆盖舞台自带的模态提示（截图与走查用）
  if (modalParam === 'nodes') devHints.openModal = 'nodes';
  else if (modalParam === 'none') devHints.openModal = null;

  const backend: MockBackend = {
    kind: 'mock',
    sentinel: MOCK_SENTINEL,
    devHints,
    params,
    state,
    m1,
    workflows,
    devices,
    sandboxMerges,
    handledCommands: (Object.keys(handlers) as CommandName[]).filter(isNativeCommand),

    async invoke<C extends CommandName>(cmd: C, req: CommandReq<C>): Promise<WireCommandRes<C>> {
      const handler = (handlers as HandlerTable)[cmd] as Handler<C> | undefined;
      if (typeof handler !== 'function') {
        fail('NOT_IMPLEMENTED', `mock 未实现命令：${String(cmd)}`, { cmd });
      }
      await sleep(LATENCY_MS[cmd] ?? DEFAULT_LATENCY_MS);
      try {
        return wire(await handler(req));
      } catch (error) {
        if (req && typeof req === 'object') {
          const problem = error as AppErrorPayload;
          if (cmd === 'orch_decide' && 'decisionId' in req)
            approvals.record('decision.resolve', req.decisionId, 't1', problem.code === 'DECISION_STALE' ? 'stale' : 'rejected', problem, req.requestId);
          else if (cmd === 'policy_update' && 'id' in req && typeof req.id === 'string') approvals.record('policy.update', req.id, 't2', 'rejected', problem);
          else if (cmd === 'project_worktree_discard' && 'worktreeId' in req) approvals.record('worktree.discard', req.worktreeId, 't2', 'rejected', problem);
          else if (cmd === 'sandbox_merge_recover' && 'mergeId' in req) approvals.record('merge.recover', req.mergeId, 't2', 'rejected', problem);
          else if (cmd === 'consent_grant' && 'scope' in req && typeof req.scope === 'string') approvals.record('consent.decide', req.scope, 't1', 'rejected', problem);
          else if (cmd === 'legacy_refs_cleanup' && 'projectId' in req && typeof req.projectId === 'string')
            approvals.record('legacy_ref.cleanup', req.projectId, 't2', problem.code === 'DECISION_STALE' ? 'stale' : 'rejected', problem);
        }
        throw error;
      }
    },

    listen(event: EventName, handler: (raw: unknown) => void): Promise<Unlisten> {
      const set = listeners.get(event) ?? new Set<(raw: unknown) => void>();
      listeners.set(event, set);
      // 与 Tauri 相同：每次 listen 都是独立注册（去重由 events.ts 负责）
      const entry = (raw: unknown): void => handler(raw);
      set.add(entry);
      return Promise.resolve(() => {
        set.delete(entry);
      });
    },

    emit,

    dispose() {
      disposed = true;
      for (const set of timers.values()) {
        for (const handle of set) clearTimeout(handle);
      }
      timers.clear();
      listeners.clear();
    },
  };

  return backend;
}
