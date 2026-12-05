/**
 * 开发态 IPC mock 后端（FE-00）。
 *
 * - 仅在开发构建且 VITE_IPC_MOCK=1 时由 src/ipc/client.ts 动态加载；业务代码禁止直接 import（ESLint 强制）。
 *   生产产物不得包含本目录的任何模块（FA-12：vite.config.ts 构建护栏 + scripts/fe-assert-no-mock.mjs 特征串扫描）。
 * - 与真实 IPC 实现同一个 IpcBackend 接口：47 个命令 + 9 个事件（信封 `{ v: 1, ts, data }`）。失败时以后端
 *   AppError 的序列化形状 `{ code, message, detail?, retryable }` reject，由 client.ts 统一转换为 AppError。
 * - URL 参数 `?theme=&stage=&sidebar=&drawer=` 固定界面状态（./params.ts）。舞台内置的 span 保持静态，便于截图；
 *   只有经 run_start 新建的 span 会按时间线推进（queued → running → done / failed）。
 * - 别名解析按定稿 §7.5 的顺序复刻（含 U-01 的 L1/L2/L3/L5），便于前端在后端就绪前覆盖各错误码分支。
 *   这是开发态模拟，**不是事实来源**：一切以 BE-03 / BE-07 / BE-10 的真实实现为准；回复内容不代表真实 CLI 输出。
 */

import {
  BRIDGE_PROJECT_ID_RE,
  BUILTIN_WORKFLOW_ID,
  EFFORTS,
  IPC_VERSION,
  LIMITS,
  REMOTE_CANCELLABLE_STATES,
  ROLES,
  isActiveSpanState,
  isTerminalOrchestrationState,
  type AgentEventDto,
  type AliasEffortView,
  type AliasView,
  type AppErrorPayload,
  type ArtifactContent,
  type AuditLogView,
  type BridgeTaskSummary,
  type CliProbeResult,
  type CommandName,
  type CommandPreview,
  type CommandReq,
  type Effort,
  type ErrorCode,
  type EventEnvelope,
  type EventName,
  type ExecutableView,
  type FileEntry,
  type IpcBackend,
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
import {
  addMockStep, makeMockRun, mockSandboxOutput, mockTriage, newTaskCard, pauseMockRun,
  SANDBOX_FIXTURE_PATH, SANDBOX_FIXTURE_TEXT, seedM2Stage, syncMockTurn,
} from './m2Fixtures';
import { parseMockParams, toDevUiHints, type MockUrlParams } from './params';
import {
  consentGet, consentGrant, createM1State, driverDelete, driverProbe, driverUpsert, policyUpdate, preflightCheck,
  type M1MockState,
} from './m1Policy';
import {
  createWorkflowState, mockStepKind, mockWorkflowRole, workflowClone, workflowDelete, workflowGet, workflowList,
  workflowSave, type WorkflowMockState,
} from './m2Workflows';
import { createDeviceHandlers, createDeviceState, type DeviceMockState } from './m4Devices';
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
  'mac-bridge': { passive: 620, live: 9800 },
};
/** D-05 代码内置下限（mock 仅用于 meta 行展示）。 */
const ENV_STRIP_FLOOR: readonly string[] = ['*_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
/** 定稿 §7.2 runners.mac-bridge.invoke.promptSuffix。 */
const REMOTE_PROMPT_SUFFIX =
  '【Arrangement Studio · M1 只读对话】本轮只作答，请勿创建、修改或删除任何文件；完成后以 task_report(status="succeeded") 提交最终答复正文。';
const AGY_PROXY_HINT =
  'agy 返回 FAILED_PRECONDITION (400)：多为子进程未拿到代理环境变量。请配置 HTTPS_PROXY 后点击「一键复检」。';

const encoder = new TextEncoder();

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

function resolveTarget(state: MockState, target: RunTarget): Resolved {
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

  // ⑤ U-01 不变量 L5
  if (
    alias.provider === 'anthropic' &&
    node.runner === 'local' &&
    !snap.policies.allowLocalAnthropic
  ) {
    fail('LOCAL_ANTHROPIC_FORBIDDEN', 'U-01：Claude（anthropic）模型禁止在本机运行', {
      alias: alias.id,
      node: node.id,
      lock: 'L5',
    });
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
    const runner = snap.runners.find((r) => r.id === 'mac-bridge');
    if (!runner || !runner.enabled) {
      fail('BRIDGE_UNAVAILABLE', 'mac-bridge 传输未启用', { runner: 'mac-bridge' }, true);
    }
    if (!executable.bridgeAgent || !node.agents.includes(executable.bridgeAgent)) {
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

/** 定稿 §7.2 runners.mac-bridge.invoke.createArgs；运行期占位符按 §6.3 #18–20 显示为 `<…>`。永不含 --confirm（V-20）。 */
function bridgeArgs(agent: string, bridgeNode: string, cliModel: string, effort: string): string[] {
  return [
    MOCK_SCRIPT_PATH,
    'tasks',
    'create',
    '--project',
    '<bridgeProject>',
    '--agent',
    agent,
    '--node',
    bridgeNode,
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

  if (r.node.runner === 'mac-bridge') {
    warnings.push(`远端执行：消耗 ${r.node.display} 额度，首包较慢`);
    return {
      program: 'node',
      resolvedPath: MOCK_NODE_PATH,
      args: bridgeArgs(
        r.executable.bridgeAgent ?? r.executable.id,
        r.node.bridgeNode ?? r.node.id,
        r.cliModel,
        r.effort,
      ),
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
    `**（mock 回复）${r.roleView.display} · ${r.alias.display} · ${r.effort} · ${r.node.display} · via mac-bridge**`,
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

export interface MockBackend extends IpcBackend {
  readonly kind: 'mock';
  readonly sentinel: typeof MOCK_SENTINEL;
  readonly params: MockUrlParams;
  /** 可变的 mock 内部状态（仅供单测与开发调试；业务代码只能经 IPC 命令读取）。 */
  readonly state: MockState;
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

/** FE-07：探测结果的 detail（mock 文案，不代表真实 CLI 输出）。 */
function probeDetail(cli: MockState['cli'][number], live: boolean, ok: boolean): string | null {
  if (!ok) return cli.detail;
  if (cli.executable === 'mac-bridge') {
    return live
      ? 'live：经 mac-bridge 在 mac-1 创建最小探针任务并等待回执（mock · 已消耗 mac-1 额度）'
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
  seedM2Stage(state, params.stage);
  // V1.1：策略预设投影到别名快照 / cli_status / node_status（既有舞台 = strict，onboarding = standard）
  const m1 = createM1State(params.stage, options.search ?? '', state);
  const workflows = createWorkflowState();
  const devices = createDeviceState();
  const direct = parseDirectParam(options.search ?? '');
  if (direct !== null) state.settings = { ...state.settings, debugDirectTarget: direct };
  // VER-FE-06：DB 宽度 = URL 覆盖 → localStorage 镜像（上次持久化的值）→ 400px 缺省
  const persistedWidth = parseDrawerWidthParam(options.search ?? '') ?? readDrawerWidthMirror();
  if (persistedWidth !== null) state.settings = { ...state.settings, drawerWidth: persistedWidth };
  const modalParam = parseModalParam(options.search ?? '');
  const listeners = new Map<EventName, Set<(raw: unknown) => void>>();
  const timers = new Map<string, Set<ReturnType<typeof setTimeout>>>();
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

  function checkBridgeId(id: string): void {
    if (!BRIDGE_PROJECT_ID_RE.test(id) || id.startsWith('-')) fail('UNSAFE_ARGUMENT', 'Invalid Bridge identifier');
  }

  function checkBridgeAuth(): void {
    if (state.nodes.some((node) => node.detail === 'BRIDGE_AUTH_FAILED')) {
      fail('BRIDGE_AUTH_FAILED', '请重新登录 sync-console 并刷新会话。');
    }
  }

  /* ── V1.2 · 外部传输插件（plugin_list）与中立 remote_* 的传输路由 ── */

  /** 当前远端命令作用的传输 ID：bridge_* 迁移命令固定为 mac-bridge；remote_* 由 viaTransport 临时切换。 */
  let transport = 'mac-bridge';
  const REMOTE_TASK_CAPS = [
    'inspect', 'diff', 'review', 'merge', 'discard', 'cancel', 'route_preview', 'legacy_sync_pause', 'iso_gc',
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
          ? { invoke: false, abort: false, remoteTasks: [] }
          : { invoke: true, abort: true, remoteTasks: [...REMOTE_TASK_CAPS] },
        detail: missing ? 'Optional transport plugin is not installed (mock)' : null,
      }));
  }

  /** remote_* → 校验 transportId 已加载，再以该传输复用 bridge_* 的 mock 状态机（所有 bridge 处理器均为同步）。 */
  function viaTransport<T>(transportId: unknown, run: () => T): T {
    if (typeof transportId !== 'string' || transportId.trim() === '') fail('INVALID_ARGUMENT', 'transportId is required');
    if (transportId === 'local') fail('INVALID_ARGUMENT', 'The local transport has no remote tasks', { transportId });
    const plugin = mockPlugins().find(({ transports }) => transports.includes(transportId));
    if (!plugin || plugin.state !== 'loaded') {
      fail('BRIDGE_UNAVAILABLE', `Transport ${transportId} is not loaded`, { transportId }, true);
    }
    const previous = transport;
    transport = transportId;
    try {
      return run();
    } finally {
      transport = previous;
    }
  }

  function requireBridgeTask(taskId: string): WireSpanView {
    checkBridgeId(taskId);
    checkBridgeAuth();
    for (const turns of state.turns.values()) {
      for (const turn of turns) {
        const span = turn.spans.find((item) => item.runner === transport && item.remoteTaskId === taskId);
        if (span) return span;
      }
    }
    return fail('NOT_FOUND', '远端任务不存在', { taskId });
  }

  function taskSummary(span: WireSpanView, taskId: string): BridgeTaskSummary {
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

    // 远端（mac-bridge · --wait --json）：没有增量文本，只有 taskId 与终态（以 P-02 / P-15 为准）
    if (span.runner === 'mac-bridge') {
      const taskId = `${MOCK_TASK_PREFIX}${randomHex(6)}`;
      step(900, () => {
        emitLine(
          'stdout',
          { event: 'task.created', taskId, state: 'running' },
          { kind: 'remoteTask', taskId, state: 'running' },
        );
        touch(span, { remoteTaskId: taskId, remoteState: 'running' });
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
    syncMockTurn(run, runTurn(run));
    emit('orch:run', run);
    sessionChanged(run.sessionId);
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
      if (['pending', 'running', 'reviewing', 'fused'].includes(card.execState)) {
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
        remoteState: span.runner === 'mac-bridge' ? 'cancelled' : span.remoteState,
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
    pauseMockRun(run, anchor.step, at, context, active.some(({ span }) => span.remoteTaskId !== null));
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

  /** V1.2 · 跨端算力设备 / 本机算力共享：运行期加入或移除设备后推送最新 node_status。 */
  const deviceHandlers = createDeviceHandlers(state, devices, () => emit('node:status', state.nodes));

  const handlers: HandlerTable = {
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
    settings_get: () => state.settings,

    settings_update: (req) => {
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
      return next;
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
        bridgeProjectId: null,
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
      if (req.bridgeProjectId !== undefined) {
        const value = req.bridgeProjectId;
        if (value !== null && !BRIDGE_PROJECT_ID_RE.test(value)) {
          fail('INVALID_ARGUMENT', `bridgeProjectId 格式非法（须匹配 ${BRIDGE_PROJECT_ID_RE.source}）`, {
            bridgeProjectId: value,
          });
        }
        project.bridgeProjectId = value;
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
      const resolved = resolveTarget(state, req.target);
      const remote = resolved.node.runner === 'mac-bridge';

      if (remote) {
        const status = state.nodes.find((n) => n.id === resolved.node.id);
        if (status?.online === false) {
          fail('REMOTE_NODE_OFFLINE', `${resolved.node.display} 当前离线（nodes list）`, { node: resolved.node.id }, true);
        }
        if (project.bridgeProjectId === null) {
          fail('BRIDGE_PROJECT_UNMAPPED', `项目「${project.name}」尚未关联 sync-console 项目 ID`, {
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
        remoteTaskId: null,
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
      const remote = span.runner === 'mac-bridge';
      const remoteKnown = remote && span.remoteTaskId !== null;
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
            ? '已终止本机进程；远端 taskId 尚未返回，无法定位远端任务，请到 sync-console 核对。'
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
        // U-01：live 请求显式点名本机禁用的 CLI（如 claude）→ 直接拒绝，不静默跳过，便于暴露前端回归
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
      for (const cli of state.cli) {
        if (!requested.includes(cli.executable)) continue;
        if (!cli.localEnabled) continue; // U-01：本机禁用的 CLI 永不探测（连 --version 也不执行）
        cli.lastProbeAt = probedAt;
        const authFailed = cli.executable === 'mac-bridge' && state.nodes.some((node) => node.detail === 'BRIDGE_AUTH_FAILED');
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
              ? 'BRIDGE_AUTH_FAILED'
            : cli.proxyEnv === 'missing'
              ? 'AGY_PROXY_PRECONDITION'
              : cli.state === 'missing'
                ? 'EXECUTABLE_NOT_FOUND'
                : cli.executable === 'mac-bridge'
                  ? 'BRIDGE_UNAVAILABLE'
                  : 'PROCESS_EXIT_NONZERO',
          detail: probeDetail(cli, live, ok),
          durationMs: timing ? (live ? timing.live : timing.passive) : live ? 4200 : 180,
          probedAt,
        });
      }
      emit('cli:status', state.cli);
      if (requested.includes('mac-bridge')) {
        for (const node of state.nodes) {
          if (node.runner === 'mac-bridge' && node.enabled) node.lastProbeAt = probedAt;
        }
        emit('node:status', state.nodes);
      }
      return results;
    },

    // V1.1 · 授权账本 / 策略引擎 / 声明式自定义 CLI / 发送前预检（lib.rs 中紧随 cli_probe 注册）
    consent_get: (req) => consentGet(m1, req?.scope),

    consent_grant: (req) => consentGrant(m1, req),

    policy_get: () => m1.policy,

    policy_update: (req) => {
      const profile = policyUpdate(state, m1, req);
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

    preflight_check: (req) => preflightCheck(state, m1, req, (projectId) => projectWriteOwner(projectId)?.id ?? null),

    // V1.1 · 开放式自定义编排模板（lib.rs 中紧随 preflight_check 注册）
    workflow_list: () => workflowList(workflows),
    workflow_get: (req) => workflowGet(workflows, req?.id),
    workflow_save: (req) => workflowSave(workflows, req?.template),
    workflow_clone: (req) => workflowClone(workflows, req?.sourceId, req?.name),
    workflow_delete: (req) => {
      workflowDelete(workflows, req?.id);
    },

    // V1.2 · 外部传输插件状态 + 9 个中立远端任务命令（lib.rs 中紧随 workflow_delete；按 transportId 复用 bridge_* 状态机）
    plugin_list: () => mockPlugins(),
    remote_task_inspect: ({ transportId, req }) => viaTransport(transportId, () => handlers.bridge_task_inspect(req)),
    remote_task_diff: ({ transportId, req }) => viaTransport(transportId, () => handlers.bridge_task_diff(req)),
    remote_task_review: ({ transportId, req }) => viaTransport(transportId, () => handlers.bridge_task_review(req)),
    remote_task_merge: ({ transportId, req }) => viaTransport(transportId, () => handlers.bridge_task_merge(req)),
    remote_task_discard: ({ transportId, req }) => viaTransport(transportId, () => handlers.bridge_task_discard(req)),
    remote_task_cancel: ({ transportId, req }) => viaTransport(transportId, () => handlers.bridge_task_cancel(req)),
    remote_route_preview: ({ transportId, req }) => viaTransport(transportId, () => handlers.bridge_route_preview(req)),
    remote_legacy_sync_pause: ({ transportId, req }) =>
      viaTransport(transportId, () => handlers.bridge_legacy_sync_pause(req)),
    remote_iso_gc: ({ transportId, req }) => viaTransport(transportId, () => handlers.bridge_iso_gc(req)),

    // V1.2 · 跨端算力设备 + 本机算力共享（lib.rs 中紧随 remote_iso_gc；./m4Devices.ts）
    device_list: deviceHandlers.device_list,
    device_add_ssh: deviceHandlers.device_add_ssh,
    device_pair_lan: deviceHandlers.device_pair_lan,
    device_remove: deviceHandlers.device_remove,
    local_share_status: deviceHandlers.local_share_status,
    local_share_toggle: deviceHandlers.local_share_toggle,

    // 23–24
    node_status: () => state.nodes,

    bridge_task_cancel: (req) => {
      const loc = requireSpan(req.spanId);
      const { span } = loc;
      if (span.runner !== transport || span.remoteTaskId === null) {
        fail('INVALID_ARGUMENT', `远端取消只适用于已拿到 remoteTaskId 的 ${transport} span`, {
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
          });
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
      const run = requireRun(req.runId);
      const decision = run.decisions.find(({ id }) => id === req.decisionId);
      if (run.state !== 'awaiting_decision' || decision?.state !== 'pending' || decision.rev !== req.rev) {
        fail('DECISION_STALE', 'Decision ID or revision is stale');
      }
      if (!decision.options.some(({ choice, disabledReason }) => choice === req.choice && disabledReason === null)) {
        fail('ORCH_INVALID_TRANSITION', 'Decision choice is unavailable');
      }
      if (Array.from(req.note ?? '').length > LIMITS.decisionNoteMaxChars) fail('INVALID_ARGUMENT', 'Decision note is too long');
      const at = Date.now();
      Object.assign(decision, { state: 'resolved', choice: req.choice, note: req.note ?? null, resolvedAt: at, rev: decision.rev + 1 });
      if (req.choice === 'stop') {
        cancelMockRun(run, req.note);
        return run;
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
      return run;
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

    bridge_iso_gc: (req) => {
      if (typeof req.dryRun !== 'boolean') fail('INVALID_ARGUMENT', 'dryRun is required');
      const report: WireCommandRes<'bridge_iso_gc'> = { scannedProjects: state.projects.length, deleted: [], kept: [], legacy: [], errors: [] };
      for (const ref of state.isoRefs) {
        if ((ref.state === 'gc_deleted' || ref.state === 'released') && ref.currentSha === null) continue;
        const span = ref.spanId === null ? null : findSpan(ref.spanId)?.span;
        const confirmed = ref.origin === 'legacy_inventory' && req.confirmLegacy?.some((entry) =>
          entry.projectId === ref.projectId && entry.refName === ref.refName && entry.observedSha === ref.currentSha);
        const moved = ref.state === 'kept_moved' || ref.state === 'gc_deleted' || ref.state === 'released'
          || (ref.origin === 'recorded' && ref.currentSha !== null && ref.currentSha !== ref.baseSha);
        const terminal = span && !isActiveSpanState(span.state) &&
          (ref.remoteTaskId === null || ['succeeded', 'failed', 'cancelled'].includes(ref.remoteState ?? ''));
        if (terminal && !moved && (ref.origin === 'recorded' || confirmed)) {
          report.deleted.push({ ...ref, state: 'gc_deleted', reason: req.dryRun ? 'would_delete' : 'deleted_with_cas' });
          if (!req.dryRun) Object.assign(ref, { state: 'gc_deleted', currentSha: null, reason: 'deleted_with_cas' });
        } else if (ref.origin === 'legacy_inventory') {
          report.legacy.push({ ...ref, state: 'kept_unknown', reason: 'legacy_requires_confirmation_and_terminal_span' });
        } else report.kept.push({ ...ref, state: moved ? 'kept_moved' : 'kept_uncertain', reason: moved ? 'ref_moved' : 'span_or_remote_outcome_unconfirmed' });
      }
      return report;
    },

    bridge_task_discard: (req) => {
      if (!req.confirmed) fail('BRIDGE_CONFIRM_REQUIRED', 'Explicit mock bridge task discard confirmation is required');
      const report: WireCommandRes<'bridge_task_discard'> = { discarded: [], skipped: [], errors: [] };
      for (const target of req.targets) {
        const ref = state.isoRefs.find(({ projectId, refName }) => projectId === target.projectId && refName === target.refName);
        const span = ref?.spanId ? findSpan(ref.spanId)?.span : undefined;
        const { remoteTaskId } = target;
        const reason = !BRIDGE_PROJECT_ID_RE.test(remoteTaskId) ? 'invalid_remote_task_id'
          : !ref ? 'isolation_ref_not_registered'
          : !span || isActiveSpanState(span.state) ? 'span_not_terminal'
          : ref.state !== 'released' && ref.state !== 'gc_deleted' ? 'isolation_ref_not_released'
          : ref.remoteTaskId !== remoteTaskId || span.remoteTaskId !== remoteTaskId ? 'remote_task_not_confirmed'
          : ref.remoteState === 'discarded' ? 'task_already_handled'
          : !['succeeded', 'failed', 'cancelled'].includes(ref.remoteState ?? '') ? 'remote_task_not_confirmed'
          : ref.currentSha !== null ? 'isolation_ref_still_in_use' : null;
        if (reason !== null || !ref || !span) {
          report.skipped.push({ remoteTaskId, reason: reason ?? 'remote_task_not_confirmed' });
          continue;
        }
        ref.remoteState = 'discarded';
        touch(span, { remoteState: 'discarded' });
        report.discarded.push(remoteTaskId);
      }
      return report;
    },

    bridge_task_inspect: ({ taskId }) => {
      const span = requireBridgeTask(taskId);
      return {
        task: taskSummary(span, taskId),
        verification: { valid: true },
        recentEvents: [{ seq: 1, type: 'tool_use', ts: new Date(span.queuedAt).toISOString(), payload: { name: 'Read' } }],
        eventsHasMore: false,
      };
    },

    bridge_task_diff: ({ taskId }) => {
      requireBridgeTask(taskId);
      return {
        stat: ' sample.txt | 1 +',
        patch: 'diff --git a/sample.txt b/sample.txt\n--- a/sample.txt\n+++ b/sample.txt\n@@ -0,0 +1 @@\n+sample\n',
        truncated: false, nextOffset: null, previewLimit: 4096,
      };
    },

    bridge_route_preview: ({ projectId, agent = 'auto', node = 'auto' }) => {
      for (const id of [projectId, agent, node]) checkBridgeId(id);
      checkBridgeAuth();
      if (!state.projects.some((project) => project.bridgeProjectId === projectId)) fail('NOT_FOUND', 'sync-console 项目不存在');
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

    bridge_task_review: ({ taskId, decision, reason, confirmed }) => {
      if (confirmed !== true) fail('BRIDGE_CONFIRM_REQUIRED', '请先核对评审操作与任务');
      const span = requireBridgeTask(taskId);
      if (reason !== undefined && (utf8Bytes(reason) > 2000 || /\p{Cc}/u.test(reason))) {
        fail('UNSAFE_ARGUMENT', 'Invalid bridge review reason');
      }
      const owned = state.isoRefs.find((ref) => ref.origin === 'recorded' && ref.spanId === span.id && ref.remoteTaskId === taskId);
      const next = { approve: 'approved', return: 'needs_changes', reject: 'rejected' }[decision];
      if (!owned || span.remoteState !== 'review' || !next) fail('UNSAFE_ARGUMENT', '只能审批处于评审中的隔离任务');
      owned.remoteState = next;
      touch(span, { remoteState: next });
      return taskSummary(span, taskId);
    },

    bridge_legacy_sync_pause: ({ projectId, confirmed }) => {
      if (confirmed !== true) fail('BRIDGE_CONFIRM_REQUIRED', '请先核对暂停操作与项目');
      checkBridgeId(projectId);
      checkBridgeAuth();
      if (!state.projects.some((project) => project.bridgeProjectId === projectId)) fail('NOT_FOUND', 'sync-console 项目不存在');
      state.legacySyncPaused.add(projectId);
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
    project_worktree_discard: ({ worktreeId, confirmed }) => {
      if (confirmed !== true) fail('BRIDGE_CONFIRM_REQUIRED', '请确认丢弃隔离工作树');
      const run = requireRun(worktreeId);
      const tree = projectWorktrees(run.projectId).find(({ id }) => id === worktreeId);
      if (!tree) fail('NOT_FOUND', 'Project worktree was not found');
      if (!isTerminalOrchestrationState(run.state)) fail('ORCH_INVALID_TRANSITION', '请等待会话结束');
      if (tree.discardedAt === null) discardedWorktrees.set(worktreeId, Date.now());
    },
    sandbox_merge_outputs: ({ runId, taskCardId, targetWorktreeId, attempt, confirmed }) => {
      if (confirmed !== true) fail('BRIDGE_CONFIRM_REQUIRED', '请确认沙箱差异合入');
      const run = requireRun(runId);
      if (!isTerminalOrchestrationState(run.state)) fail('ORCH_INVALID_TRANSITION', '请等待会话结束');
      if (run.execution !== 'sandbox') fail('SANDBOX_VIOLATION', '该编排没有沙箱产出');
      const owner = projectWriteOwner(run.projectId);
      if (owner) fail('PROJECT_WRITE_LOCKED', '请先结束当前写入会话', { projectId: run.projectId, activeRunId: owner.id });
      const card = run.taskCards.find(({ id }) => id === taskCardId);
      const outputs = card?.outputs.filter((output) => output.attempt === (attempt ?? card.attempts));
      if (!outputs?.length) fail('NOT_FOUND', 'Sandbox card or attempt was not found');
      if (outputs.some(({ inScope }) => !inScope)) fail('SANDBOX_VIOLATION', '产出包含越界文件');
      const tree = projectWorktrees(run.projectId).find(({ id, discardedAt }) => id === targetWorktreeId && discardedAt === null);
      if (targetWorktreeId !== undefined && !tree) fail('NOT_FOUND', 'Project worktree was not found');
      if (tree && !isTerminalOrchestrationState(tree.runState)) fail('ORCH_INVALID_TRANSITION', '请等待目标会话结束');
      audit('sandbox_merge_outputs', run, 'task_card', taskCardId, { attempt: outputs[0].attempt, fileCount: outputs.length });
      return { mergedFiles: outputs.map(({ relPath }) => relPath), targetPath: tree?.path ?? requireProject(run.projectId).rootPath, commitSha: null };
    },
    bridge_task_merge: ({ taskId, confirmed }) => {
      if (confirmed !== true) fail('BRIDGE_CONFIRM_REQUIRED', '请确认远端任务合入');
      const span = requireBridgeTask(taskId);
      const ref = state.isoRefs.find((ref) => ref.origin === 'recorded' && ref.spanId === span.id && ref.remoteTaskId === taskId);
      if (!ref || !['review', 'approved', 'merge_blocked'].includes(span.remoteState ?? '')) {
        fail('UNSAFE_ARGUMENT', '只能合入可合入的隔离任务');
      }
      Object.assign(ref, { currentSha: null, remoteState: 'done', state: 'released', reason: 'released_after_merge' });
      touch(span, { remoteState: 'done' });
      // The backend scopes by subject ID, not by the project recorded in the payload.
      audit('bridge_task_merge', null, 'bridge_task', taskId, { projectId: ref.projectId, spanId: span.id, state: 'done' });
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
    handledCommands: Object.keys(handlers) as CommandName[],

    async invoke<C extends CommandName>(cmd: C, req: CommandReq<C>): Promise<WireCommandRes<C>> {
      const handler = handlers[cmd] as Handler<C> | undefined;
      if (typeof handler !== 'function') {
        fail('NOT_IMPLEMENTED', `mock 未实现命令：${String(cmd)}`, { cmd });
      }
      await sleep(LATENCY_MS[cmd] ?? DEFAULT_LATENCY_MS);
      const result = await handler(req);
      return wire(result);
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
