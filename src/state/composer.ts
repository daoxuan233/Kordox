/**
 * Composer 输入区 store（FE-05 · CP §8.3 / §8.4 · 定稿 §9.1 FE-05 · D-07 · U-01）。
 *
 * 职责：
 *   - 按会话保存草稿（正文 + `@引用` 相对路径列表，去重）；切换会话不丢草稿（只在内存中，不写库）。
 *   - 目标选择：D-07 单一默认出口 = 中控 controller（hydrogen·low @ local-win）。只有 settings.debugDirectTarget
 *     为 true 时组件才允许切换到调试直连目标；选项固定为 controller / gemini（本机 agy）/ codex（本机 codex）/
 *     远端 Claude（保留 claude@mac-1 选择键），**没有任何本机 claude 选项（U-01）**。
 *   - 发送：前端先按 §6.7 的组装顺序估算本轮 UTF-8 字节（[本轮请求] + [引用文件]，历史由后端裁剪），超过
 *     maxPromptBytes（128 KiB，V-13）直接拦截、**不调用 run_start**；通过后调用 ipc.runStart，成功即清空草稿，
 *     并记下 { spanId, turnId } 作为乐观的「运行中」状态（run:span 尚未到达时主按钮也能切换为停止）。
 *   - 取消：ipc.runCancel（防连击：同一 span 在途期间不重复发出）；RUN_NOT_ACTIVE 视为已结束。
 *   - 别名默认值：aliases_snapshot 读取一次（失败静默回落到 §7.2 的默认值），用于目标胶囊展示与 maxPromptBytes。
 *
 * 纯函数（IME 判定 / 字节估算 / `@` 词元 / 目标可用性 / 运行中 span）全部导出，供组件与单测共用。
 * 本文件只经 src/ipc/client.ts 通信，不引用开发态 mock（G0）。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import {
  LIMITS,
  ROLES,
  isActiveSpanState,
  type AliasSnapshot,
  type CliStatus,
  type Effort,
  type NodeStatus,
  type Project,
  type Role,
  type RunTarget,
  type SpanView,
  type TurnView,
} from '../ipc/types';
import { useChatStore, utf8Length } from './chat';
import { CLAUDE_REMOTE_NODE, CLAUDE_REMOTE_NODES, claudeRemoteNodes, summarizeCliPills, type ClaudeRemoteNode, type CliPillId, type CliPillTone } from './cliStatus';
import { DEFAULT_SESSION_TITLE, useWorkspaceStore, type LoadStatus } from './projects';
import { toast } from './toast';

/* ───────────────────────── 常量 ───────────────────────── */

/** `invoke.prompt.mode = arg` 时的有效上限（CP §7.3：仅当 CLI 不支持 stdin 时启用，P-08 待实测）。 */
export const ARG_PROMPT_MAX_BYTES = 24 * 1024;
/** 达到 maxPromptBytes 的该比例即提示「接近上限」。 */
export const PROMPT_NEAR_RATIO = 0.9;
/** agy 目标达到 24 KiB 的该比例即温和提示。 */
export const ARG_NEAR_RATIO = 0.85;
/** `@文件` 弹层每次查询的条数：project_files 的 limit 为必填（1..=LIMITS.projectFilesPageMax）。 */
export const AT_FILES_LIMIT = Math.min(50, LIMITS.projectFilesPageMax);
/** `@文件` 查询防抖。 */
export const AT_SEARCH_DEBOUNCE_MS = 150;
/** 单轮最多的 `@引用` 数（只写相对路径，不内联文件内容，CP §5.8）。 */
export const MAX_REFS = 24;
/** 输入框自适应增高的上限（超出后内部滚动）。 */
export const TEXTAREA_MAX_PX = 168;
/** 只有 `@引用`、没有正文时发送的默认说明（占位文案中明示给用户）。 */
export const REFS_ONLY_PROMPT = '请阅读下列 @引用 文件，并给出要点。';
/** run_cancel 的 reason。 */
export const CANCEL_REASON = 'user';
/** 已发出停止请求但迟迟收不到终态时，允许再次点击的等待时长。 */
export const CANCEL_STALE_MS = 8000;

/** §6.7 组装顺序中本轮请求与引用清单的段头（与后端 / mock 的 assemblePrompt 一致）。 */
const REQUEST_HEADER = '[本轮请求]\n';
const REFS_HEADER = '\n\n[引用文件]\n';

/** CP §8.4：首次 run_start 时以 prompt 前 30 字（按 Unicode 码点）作为会话标题。 */
export const AUTO_TITLE_CHARS = 30;

/** 首轮 prompt → 会话标题：空白折叠为单个空格、去首尾空白，截取前 AUTO_TITLE_CHARS 个字符（与 mock 一致）。 */
export function deriveSessionTitle(prompt: string): string {
  return Array.from(prompt.replace(/\s+/g, ' ').trim()).slice(0, AUTO_TITLE_CHARS).join('');
}

/* ───────────────────────── 目标（D-07 / U-01） ───────────────────────── */

export type DirectTargetId = 'controller' | 'gemini' | 'codex' | 'claude@mac-1' | 'claude@local';

/** V1.1：本机 Claude 直连目标（只在安全策略允许本机运行仅支持 Anthropic 的工具时出现）。 */
export const LOCAL_CLAUDE_TARGET_ID = 'claude@local' as const;

export interface DirectTargetOption {
  id: DirectTargetId;
  role: Role;
  /** 选项名称。 */
  label: string;
  /** 执行范围说明。 */
  scope: string;
  /** 就绪状态取自侧栏 CLI 胶囊的同名条目（cliStatus.summarizeCliPills）。 */
  pill: CliPillId;
  /** 默认节点：远端 Claude 优先 mac-1；其余交给 role.default。 */
  node: string | null;
  remote: boolean;
}

/**
 * 调试直连选择器的全部选项（定稿 §9.1 FE-05）。**不存在本机 claude 选项（U-01）**：
 * Claude 只以 `claude@mac-1` 选择键出现；实际节点由可用性和同厂商回落策略决定。
 */
export const DIRECT_TARGETS: readonly DirectTargetOption[] = [
  { id: 'controller', role: 'controller', label: '中控', scope: '中控 · 默认', pill: 'agy', node: null, remote: false },
  { id: 'gemini', role: 'gemini', label: 'Gemini', scope: '本机 · agy', pill: 'agy', node: null, remote: false },
  { id: 'codex', role: 'codex', label: 'Codex', scope: '本机 · codex', pill: 'codex', node: null, remote: false },
  {
    id: 'claude@mac-1',
    role: 'claude',
    label: 'Claude（远端）',
    scope: '远端 · mac-1 / mac-2 · 消耗 Mac 额度 · 首包较慢',
    pill: 'claude@mac-1',
    node: CLAUDE_REMOTE_NODE,
    remote: true,
  },
];

/**
 * V1.1：本机 Claude（安全策略为标准模式或自定义允许时才加入选项列表；策略未就绪或不允许时不出现）。
 * 就绪状态取自 cli_status 的 claude 行（见 evaluateTarget）。
 */
export const LOCAL_CLAUDE_TARGET: DirectTargetOption = {
  id: LOCAL_CLAUDE_TARGET_ID,
  role: 'claude',
  label: 'Claude（本机）',
  scope: '本机 · claude · 按安全策略开放',
  pill: 'claude@mac-1',
  node: null,
  remote: false,
};

/** 当前可选的调试直连目标：策略允许本机 Anthropic 时追加本机 Claude。 */
export function directTargets(allowLocalAnthropic: boolean | null | undefined): readonly DirectTargetOption[] {
  return allowLocalAnthropic === true ? [...DIRECT_TARGETS, LOCAL_CLAUDE_TARGET] : DIRECT_TARGETS;
}

/** D-07：M1 唯一默认出口。 */
export const DEFAULT_TARGET: DirectTargetId = 'controller';

export function targetOption(id: DirectTargetId): DirectTargetOption {
  if (id === LOCAL_CLAUDE_TARGET_ID) return LOCAL_CLAUDE_TARGET;
  return DIRECT_TARGETS.find((option) => option.id === id) ?? DIRECT_TARGETS[0];
}

/** 调试开关关闭时一律回到中控（store 中残留的直连选择不生效）。 */
export function effectiveTargetId(selected: DirectTargetId, debugDirectTarget: boolean): DirectTargetId {
  return debugDirectTarget ? selected : DEFAULT_TARGET;
}

/** Claude 直连显式提交已选远端节点，别名 / effort 保持角色默认值。 */
export function runTargetFor(
  id: DirectTargetId,
  remoteNode?: ClaudeRemoteNode | null,
  localNode?: string | null,
): RunTarget {
  const option = targetOption(id);
  // 本机 Claude：显式提交本机节点（策略允许时后端把本机节点加入 Claude 角色的可选节点）
  if (id === LOCAL_CLAUDE_TARGET_ID) return { role: 'claude', node: localNode || FALLBACK_LOCAL_NODE };
  if (!option.remote) return { role: option.role };
  const node = CLAUDE_REMOTE_NODES.find((item) => item === remoteNode) ?? CLAUDE_REMOTE_NODE;
  return { role: option.role, node };
}

/** 目标胶囊展示用的「别名 · effort · 节点 · executable」。 */
export interface TargetProfile {
  alias: string;
  effort: Effort;
  node: string;
  executable: string;
}

/** §7.2 roles.*.default 的回落值（aliases_snapshot 不可用时使用；以快照为准）。 */
export const FALLBACK_PROFILES: Readonly<Record<Role, TargetProfile>> = {
  controller: { alias: 'hydrogen', effort: 'low', node: 'local-win', executable: 'agy' },
  gemini: { alias: 'neon', effort: 'high', node: 'local-win', executable: 'agy' },
  codex: { alias: 'sol', effort: 'high', node: 'local-win', executable: 'codex' },
  claude: { alias: 'opus', effort: 'xhigh', node: CLAUDE_REMOTE_NODE, executable: 'claude' },
};

/** 本机节点的回落 ID（别名快照不可用时）。 */
export const FALLBACK_LOCAL_NODE = 'local-win';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 别名快照中第一个启用的本机节点 ID（本机 Claude 直连提交该节点）；不可用时回落 FALLBACK_LOCAL_NODE。 */
export function localNodeFromSnapshot(snapshot: AliasSnapshot | null | undefined): string {
  const nodes = isRecord(snapshot) && Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  const local = nodes.find((node) => isRecord(node) && node.runner === 'local' && node.enabled === true);
  return typeof local?.id === 'string' ? local.id : FALLBACK_LOCAL_NODE;
}

/** 远端节点 ID → 设备 ID（mac-bridge 节点的 bridgeNode；缺失时即节点 ID）。 */
export function deviceIdForNode(snapshot: AliasSnapshot | null | undefined, nodeId: string): string {
  const nodes = isRecord(snapshot) && Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  const node = nodes.find((item) => isRecord(item) && item.id === nodeId);
  return typeof node?.bridgeNode === 'string' && node.bridgeNode !== '' ? node.bridgeNode : nodeId;
}

/** 从别名快照取各角色默认的 alias / effort / node 与 executable；形状不符的条目保留回落值。 */
export function profilesFromSnapshot(snapshot: AliasSnapshot | null | undefined): Record<Role, TargetProfile> {
  const out: Record<Role, TargetProfile> = { ...FALLBACK_PROFILES };
  if (!isRecord(snapshot) || !Array.isArray(snapshot.roles)) return out;
  const aliases = Array.isArray(snapshot.aliases) ? snapshot.aliases : [];
  for (const role of snapshot.roles) {
    if (!isRecord(role) || !(ROLES as readonly string[]).includes(role.id) || !isRecord(role.default)) continue;
    const def = role.default;
    if (typeof def.alias !== 'string' || typeof def.effort !== 'string' || typeof def.node !== 'string') continue;
    const alias = aliases.find((a) => isRecord(a) && a.id === def.alias);
    out[role.id] = {
      alias: def.alias,
      effort: def.effort,
      node: def.node,
      executable: typeof alias?.executable === 'string' ? alias.executable : FALLBACK_PROFILES[role.id].executable,
    };
  }
  // U-01：默认显示远端节点，不随配置漂移到本机。
  out.claude = { ...out.claude, node: CLAUDE_REMOTE_NODE };
  return out;
}

/** 快照中的 maxPromptBytes（不得超过 V-13 的 131072）；缺失或非法时取 LIMITS.maxPromptBytes。 */
export function maxPromptFromSnapshot(snapshot: AliasSnapshot | null | undefined): number {
  const value = isRecord(snapshot) && isRecord(snapshot.limits) ? snapshot.limits.maxPromptBytes : undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return LIMITS.maxPromptBytes;
  return Math.min(Math.floor(value), LIMITS.maxPromptBytes);
}

/* ───────────────────────── 键盘（FA-07 / FA-08） ───────────────────────── */

export type ComposerKeyAction = 'send' | 'newline' | 'ignore';

export interface ComposerKeyInput {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * 发送快捷键判定（Settings 暂无发送键字段，采用默认：Enter 发送、Shift+Enter 换行；Ctrl/⌘+Enter 同样发送）。
 * 输入法组字期间（isComposing 或 keyCode 229）一律忽略——中文输入法按回车上屏绝不误发。
 */
export function classifyComposerKey(event: ComposerKeyInput): ComposerKeyAction {
  if (event.isComposing === true || event.keyCode === 229) return 'ignore';
  if (event.key !== 'Enter') return 'ignore';
  if (event.shiftKey) return 'newline';
  if (event.altKey) return 'ignore';
  return 'send';
}

/* ───────────────────────── prompt 字节（V-13 前端拦截） ───────────────────────── */

/** 去掉开头空行与末尾空白（保留首行缩进，代码块不受影响）。 */
export function normalizePromptText(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
}

/** 实际发送的 prompt：有正文取正文；只有 `@引用` 时取 REFS_ONLY_PROMPT；两者皆无返回 null（不发送）。 */
export function resolveOutgoingPrompt(text: string, refs: readonly string[]): string | null {
  const body = normalizePromptText(text);
  if (body.trim() !== '') return body;
  return refs.length > 0 ? REFS_ONLY_PROMPT : null;
}

/** 本轮 prompt 的 UTF-8 字节（§6.7：[本轮请求] + [引用文件]；历史上文由后端另行裁剪，不计入）。 */
export function composePromptBytes(prompt: string, refs: readonly string[]): number {
  let bytes = utf8Length(`${REQUEST_HEADER}${prompt}`);
  if (refs.length > 0) bytes += utf8Length(`${REFS_HEADER}${refs.map((ref) => `- ${ref}`).join('\n')}`);
  return bytes;
}

/** 草稿当前的字节数（无可发送内容时为 0）。 */
export function draftPromptBytes(text: string, refs: readonly string[]): number {
  const prompt = resolveOutgoingPrompt(text, refs);
  return prompt === null ? 0 : composePromptBytes(prompt, refs);
}

/**
 * 字节阈值等级：over = 超过 maxPromptBytes（拦截）；near = ≥ 90%；
 * arg-over / arg-near = 目标经 agy 时超过 / 接近 24 KiB（只提示，不拦截）。
 */
export type PromptLimitLevel = 'ok' | 'arg-near' | 'arg-over' | 'near' | 'over';

export function promptLimitLevel(bytes: number, maxBytes: number, viaAgy: boolean): PromptLimitLevel {
  if (bytes > maxBytes) return 'over';
  if (bytes >= Math.floor(maxBytes * PROMPT_NEAR_RATIO)) return 'near';
  if (viaAgy && bytes > ARG_PROMPT_MAX_BYTES) return 'arg-over';
  if (viaAgy && bytes >= Math.floor(ARG_PROMPT_MAX_BYTES * ARG_NEAR_RATIO)) return 'arg-near';
  return 'ok';
}

export function formatPromptBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function formatKiB(bytes: number): string {
  return `${Math.round(bytes / 1024)} KiB`;
}

/* ───────────────────────── `@文件` 词元 ───────────────────────── */

export interface AtToken {
  /** `@` 在正文中的下标。 */
  start: number;
  /** `@` 与光标之间的关键字（可为空串）。 */
  query: string;
}

/** `@` 前一个字符若属于邮箱 / 标识符字符集，则不视为引用触发（避免 a@b.com 误触发）；中文字符后可直接触发。 */
const AT_BLOCKING_PREV = /[A-Za-z0-9._%+-]/;

/** 光标前的 `@关键字` 词元；不存在（或关键字含空白）时返回 null。 */
export function findAtToken(text: string, caret: number): AtToken | null {
  if (!Number.isInteger(caret) || caret < 1 || caret > text.length) return null;
  const before = text.slice(0, caret);
  const at = before.lastIndexOf('@');
  if (at === -1) return null;
  if (at > 0 && AT_BLOCKING_PREV.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (/\s/.test(query) || query.length > 128) return null;
  return { start: at, query };
}

/** 「文件」按钮：在光标处插入 `@`（前一字符属于标识符字符集时先补一个空格），返回新正文与光标位置。 */
export function insertAtTrigger(text: string, caret: number): { text: string; caret: number } {
  const pos = Number.isInteger(caret) ? Math.min(Math.max(caret, 0), text.length) : text.length;
  const prev = pos > 0 ? text[pos - 1] : '';
  const insert = prev !== '' && AT_BLOCKING_PREV.test(prev) ? ' @' : '@';
  return { text: `${text.slice(0, pos)}${insert}${text.slice(pos)}`, caret: pos + insert.length };
}

/** 选中文件后从正文移除 `@关键字` 词元（文件改由上下文芯片承载），返回新正文与光标位置。 */
export function removeAtToken(text: string, token: AtToken): { text: string; caret: number } {
  const end = token.start + 1 + token.query.length;
  return { text: `${text.slice(0, token.start)}${text.slice(end)}`, caret: token.start };
}

/** 引用路径规范化：项目内相对路径（统一 `/`）；绝对路径、盘符、UNC、`..`、URL 返回 null。 */
export function normalizeRefPath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (value.startsWith('@')) value = value.slice(1);
  if (value === '' || value.length > 512 || /[\r\n\t]/.test(value)) return null;
  if (/^[A-Za-z]:/.test(value) || /^[\\/]/.test(value) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null;
  const parts = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  return parts.join('/');
}

/* ───────────────────────── 目标可用性 ───────────────────────── */

export interface TargetContext {
  cli: readonly CliStatus[] | null;
  nodes: readonly NodeStatus[] | null;
  cliError?: AppError | null;
  nodesError?: AppError | null;
  bridgeFallbackAuto?: boolean;
  /** 当前会话所属项目（远端 Claude 需要 bridgeProjectId）。 */
  project: Project | null;
  /** V1.1：当前安全策略是否允许本机运行仅支持 Anthropic 的工具（null = 未就绪，按不允许处理）。 */
  allowLocalAnthropic?: boolean | null;
  /** V1.1：本机 Claude 直连提交的本机节点（展示用）。 */
  localNode?: string | null;
}

export interface TargetStatus {
  id: DirectTargetId;
  tone: CliPillTone;
  /** 就绪文案：就绪 / 运行 1 / 离线 / 未记录 …（与侧栏 CLI 胶囊一致）。 */
  stateLabel: string;
  detail: string;
  disabled: boolean;
  /** 置灰原因（disabled 时必有）。 */
  reason: string | null;
  /** 置灰原因是「项目未关联 sync-console 项目 ID」：可就地关联。 */
  needsLink: boolean;
  /** 不置灰但需要提醒的事项（如 mac-1 尚未探活）。 */
  note: string | null;
  remoteNode?: ClaudeRemoteNode | null;
  /** 胶囊上展示的节点（本机 Claude = 本机节点）；缺省按 remoteNode / 角色默认节点展示。 */
  displayNode?: string | null;
}

/** V1.1：本机 Claude 的可用性（安全策略 + cli_status 的 claude 行）。 */
function evaluateLocalClaude(ctx: TargetContext): TargetStatus {
  const base: TargetStatus = {
    id: LOCAL_CLAUDE_TARGET_ID,
    tone: 'idle',
    stateLabel: '未探测',
    detail: '本机 Claude（按安全策略开放）',
    disabled: false,
    reason: null,
    needsLink: false,
    note: null,
    displayNode: ctx.localNode ?? FALLBACK_LOCAL_NODE,
  };
  if (ctx.allowLocalAnthropic !== true) {
    const reason = '当前安全策略未允许本机运行 Claude，可在「设备与模型 → 安全策略」中开启';
    return { ...base, stateLabel: '未开放', detail: reason, disabled: true, reason };
  }
  if (ctx.cliError) return { ...base, tone: 'warn', stateLabel: '状态未知', detail: '本机工具状态读取失败' };
  if (ctx.cli === null) return { ...base, stateLabel: '读取中…' };
  const entry = ctx.cli.find((item) => item.executable === 'claude');
  if (!entry) return { ...base, stateLabel: '未记录', note: '尚未检测本机 claude：发送时由后端校验' };
  const lines = [
    `${entry.display}（claude）`,
    `路径：${entry.resolvedPath ?? '未记录'}`,
    `版本：${entry.version ?? '未记录'}`,
  ];
  if (entry.detail) lines.push(entry.detail);
  const detail = lines.join('\n');
  if (entry.localEnabled === false && entry.disabledReason !== 'U-01') {
    const reason = '本机 claude 已停用';
    return { ...base, detail, disabled: true, reason, stateLabel: '已停用' };
  }
  const running = Math.max(0, entry.runningSpans);
  switch (entry.state) {
    case 'ready':
      return running > 0
        ? { ...base, detail, tone: 'run', stateLabel: `运行 ${running}` }
        : { ...base, detail, tone: 'ok', stateLabel: '就绪' };
    case 'missing':
      return { ...base, detail, tone: 'err', stateLabel: '未找到', disabled: true, reason: '本机未找到 claude，请先安装并登录' };
    case 'error':
      return { ...base, detail, tone: 'err', stateLabel: '异常' };
    default:
      return { ...base, detail, note: '本机 claude 尚未体检：可先在「设备与模型」中免费体检' };
  }
}

function remoteBlock(ctx: TargetContext, selectedNode: ClaudeRemoteNode | null): { reason: string; needsLink: boolean } | null {
  if (ctx.nodesError) {
    return { reason: `节点状态读取失败（${ctx.nodesError.code}），无法确认远端 Mac 是否在线`, needsLink: false };
  }
  if (ctx.nodes === null) return { reason: '正在读取远端 Mac 节点状态…', needsLink: false };
  if (ctx.nodes.some((node) => node.runner === 'mac-bridge' && node.detail === 'BRIDGE_AUTH_FAILED')) {
    return { reason: 'BRIDGE_AUTH_FAILED：请重新登录 sync-console 并到算力池复检', needsLink: false };
  }
  if (selectedNode === null) {
    return { reason: ctx.bridgeFallbackAuto === false ? 'mac-1 离线或未启用，且配置已关闭自动回落'
      : 'mac-1 离线或未启用，且没有可用的同厂商备选节点', needsLink: false };
  }
  const bridge = ctx.cli?.find((c) => c.executable === 'mac-bridge') ?? null;
  if (bridge && (bridge.state === 'missing' || bridge.state === 'error')) {
    return { reason: 'mac-bridge 传输异常：请先在算力池一键复检', needsLink: false };
  }
  if (ctx.project === null) return { reason: '会话未关联项目，无法映射 sync-console 项目', needsLink: false };
  if (ctx.project.bridgeProjectId === null) {
    return { reason: '当前项目未关联 sync-console 项目 ID（未自动映射）', needsLink: true };
  }
  return null;
}

export function evaluateTarget(id: DirectTargetId, ctx: TargetContext): TargetStatus {
  if (id === LOCAL_CLAUDE_TARGET_ID) return evaluateLocalClaude(ctx);
  const option = targetOption(id);
  const pills = summarizeCliPills(ctx.cli, ctx.nodes, { cli: ctx.cliError ?? null, nodes: ctx.nodesError ?? null });
  const pill = pills.find((p) => p.id === option.pill) ?? pills[0];
  const status: TargetStatus = {
    id,
    tone: pill.tone,
    stateLabel: pill.stateLabel,
    detail: pill.detail,
    disabled: false,
    reason: null,
    needsLink: false,
    note: null,
  };
  if (!option.remote) return status;
  const pool = claudeRemoteNodes(ctx.nodes);
  const primary = pool.find((node) => node.id === CLAUDE_REMOTE_NODE && node.enabled);
  const backup = ctx.bridgeFallbackAuto === true
    ? pool.find((node) => node.id !== CLAUDE_REMOTE_NODE && node.enabled && node.online === true) : undefined;
  const node = primary?.online === true ? primary : backup ?? (primary?.online === null ? primary : undefined);
  const block = remoteBlock(ctx, node?.id ?? null);
  if (block) return { ...status, disabled: true, reason: block.reason, needsLink: block.needsLink };
  return {
    ...status,
    remoteNode: node?.id,
    note: node?.online === null ? `${node.id} 尚未探活：发送时由后端校验在线状态`
      : node?.id === 'mac-2' ? 'mac-1 不可用，使用同厂商 mac-2' : null,
  };
}

/* ───────────────────────── 运行中 span ───────────────────────── */

/** 当前会话已知的全部 span（快照 + 运行期 rev 缓存，取较新版本）。 */
export function collectSessionSpans(
  turns: readonly TurnView[],
  latestSpans: Readonly<Record<string, SpanView>>,
  sessionId: string,
): SpanView[] {
  const byId = new Map<string, SpanView>();
  for (const turn of turns) {
    for (const span of turn.spans) {
      if (span.sessionId === sessionId) byId.set(span.id, span);
    }
  }
  for (const span of Object.values(latestSpans)) {
    if (span.sessionId !== sessionId) continue;
    const known = byId.get(span.id);
    if (!known || known.rev < span.rev) byId.set(span.id, span);
  }
  return [...byId.values()];
}

/** 当前会话最近一个运行中（queued / running / waiting_user）的 span。 */
export function findActiveSpan(spans: readonly SpanView[]): SpanView | null {
  let found: SpanView | null = null;
  for (const span of spans) {
    if (!isActiveSpanState(span.state)) continue;
    if (found === null || span.queuedAt >= found.queuedAt) found = span;
  }
  return found;
}

/* ───────────────────────── store ───────────────────────── */

export interface ComposerDraft {
  text: string;
  refs: string[];
}

export interface PendingRun {
  spanId: string;
  turnId: string;
  at: number;
}

export interface ComposerSnapshot {
  /** sessionId → 草稿。 */
  drafts: Record<string, ComposerDraft>;
  /** 调试直连选择（只在 debugDirectTarget = true 时生效）。 */
  target: DirectTargetId;
  /** sessionId → run_start 在途（防连击）。 */
  sending: Record<string, true>;
  /** sessionId → run_start 已成功但 span 尚未进入终态（乐观的运行中）。 */
  pending: Record<string, PendingRun>;
  /** spanId → run_cancel 已发出、尚未落定（防连击）。 */
  cancelling: Record<string, true>;
  /** sessionId → 最近一次发送失败。 */
  errors: Record<string, AppError>;
  profiles: Record<Role, TargetProfile>;
  maxPromptBytes: number;
  aliasesStatus: LoadStatus;
}

export interface SendInput {
  sessionId: string;
  target: DirectTargetId;
  remoteNode?: ClaudeRemoteNode | null;
  /** V1.1：本机 Claude 直连提交的本机节点。 */
  localNode?: string | null;
  /** 目标不可用时的原因（组件按节点状态与项目映射计算）；非空即拦截。 */
  blockedReason?: string | null;
  /** 缺省取 store.maxPromptBytes。 */
  maxPromptBytes?: number;
}

export type SendOutcome =
  | { status: 'sent'; spanId: string; turnId: string }
  | { status: 'skipped'; reason: 'empty' | 'busy' }
  | { status: 'blocked'; reason: 'too-large'; bytes: number; maxBytes: number }
  | { status: 'blocked'; reason: 'target-unavailable'; message: string }
  | { status: 'failed'; error: AppError };

export type CancelOutcome = 'requested' | 'skipped' | 'not-active' | 'failed';

export interface ComposerActions {
  setText(sessionId: string, text: string): void;
  /** 加入 `@引用`（规范化 + 去重）；返回是否新加入。 */
  addRef(sessionId: string, path: string): boolean;
  removeRef(sessionId: string, path: string): void;
  clearDraft(sessionId: string): void;
  setTarget(target: DirectTargetId): void;
  dismissError(sessionId: string): void;
  send(input: SendInput): Promise<SendOutcome>;
  cancel(spanId: string): Promise<CancelOutcome>;
  /** span 进入终态（或确认不存在）后清除乐观的运行中标记。 */
  settlePending(sessionId: string): void;
  settleCancel(spanId: string): void;
  /** 读取一次 aliases_snapshot（失败静默回落；force 重新读取）。 */
  loadAliasDefaults(options?: { force?: boolean }): Promise<void>;
}

export type ComposerStore = ComposerSnapshot & ComposerActions;

export const EMPTY_DRAFT: ComposerDraft = Object.freeze({ text: '', refs: [] }) as ComposerDraft;

export function initialComposerSnapshot(): ComposerSnapshot {
  return {
    drafts: {},
    target: DEFAULT_TARGET,
    sending: {},
    pending: {},
    cancelling: {},
    errors: {},
    profiles: { ...FALLBACK_PROFILES },
    maxPromptBytes: LIMITS.maxPromptBytes,
    aliasesStatus: 'idle',
  };
}

function omit<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  if (!(key in record)) return record as Record<string, T>;
  const next = { ...record };
  delete next[key];
  return next;
}

/** 把同步抛错也转成 rejection（测试桩缺少命令时不打断流程）。 */
function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

let aliasesPromise: Promise<void> | null = null;
const cancelTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearCancelTimer(spanId: string): void {
  const timer = cancelTimers.get(spanId);
  if (timer !== undefined) clearTimeout(timer);
  cancelTimers.delete(spanId);
}

/** 当前会话是否确定还没有任何轮次（chat store 已就绪且 turns 为空）；未知时返回 false。 */
function isFirstTurn(sessionId: string): boolean {
  const chat = useChatStore.getState();
  return chat.sessionId === sessionId && chat.status === 'ready' && chat.turns.length === 0;
}

/**
 * FE-09 兜底：CP §8.4 约定后端在首次 run_start 时把默认标题替换为 prompt 前 30 字，但当前后端
 * （runs/service.rs · projects/sessions.rs）尚未实现。run_start 成功后若会话仍是默认标题，由前端经既有命令
 * session_update 补写一次；后端随即推送 `session:changed`，侧栏与 Chat 会话栏同步更新。后端补齐后标题已不是
 * 默认值，本兜底自动失效（延后一个任务执行，先让同批到达的 session:changed 落地）。
 */
function scheduleAutoTitle(sessionId: string, prompt: string): void {
  const title = deriveSessionTitle(prompt);
  if (title === '' || title === DEFAULT_SESSION_TITLE) return;
  setTimeout(() => {
    const session = useWorkspaceStore.getState().sessions.find((s) => s.id === sessionId);
    if (!session || session.title !== DEFAULT_SESSION_TITLE) return;
    attempt(() => ipc.sessionUpdate({ id: sessionId, title })).then(
      (saved) => useWorkspaceStore.getState().applySessionChanged(saved),
      (error: unknown) => {
        console.info(`[composer] 会话自动标题未写入（保留默认标题）：${toAppError(error).message}`);
      },
    );
  }, 0);
}

export const useComposerStore = create<ComposerStore>()((set, get) => {
  const patchDraft = (sessionId: string, update: (draft: ComposerDraft) => ComposerDraft): void => {
    set((state) => {
      const current = state.drafts[sessionId] ?? EMPTY_DRAFT;
      const next = update(current);
      if (next === current) return state;
      if (next.text === '' && next.refs.length === 0) return { drafts: omit(state.drafts, sessionId) };
      return { drafts: { ...state.drafts, [sessionId]: next } };
    });
  };

  return {
    ...initialComposerSnapshot(),

    setText: (sessionId, text) => {
      patchDraft(sessionId, (draft) => (draft.text === text ? draft : { ...draft, text }));
    },

    addRef: (sessionId, path) => {
      const ref = normalizeRefPath(path);
      if (ref === null) return false;
      const draft = get().drafts[sessionId] ?? EMPTY_DRAFT;
      if (draft.refs.includes(ref) || draft.refs.length >= MAX_REFS) return false;
      patchDraft(sessionId, (d) => ({ ...d, refs: [...d.refs, ref] }));
      return true;
    },

    removeRef: (sessionId, path) => {
      patchDraft(sessionId, (draft) =>
        draft.refs.includes(path) ? { ...draft, refs: draft.refs.filter((ref) => ref !== path) } : draft,
      );
    },

    clearDraft: (sessionId) => {
      set((state) => ({ drafts: omit(state.drafts, sessionId) }));
    },

    setTarget: (target) => {
      if (get().target === target) return;
      set({ target });
    },

    dismissError: (sessionId) => {
      set((state) => ({ errors: omit(state.errors, sessionId) }));
    },

    send: async ({ sessionId, target, remoteNode, localNode, blockedReason = null, maxPromptBytes }) => {
      const state = get();
      if (state.sending[sessionId]) return { status: 'skipped', reason: 'busy' };
      const draft = state.drafts[sessionId] ?? EMPTY_DRAFT;
      const prompt = resolveOutgoingPrompt(draft.text, draft.refs);
      if (prompt === null) return { status: 'skipped', reason: 'empty' };

      // V-13：超过 maxPromptBytes 前端直接拦截，不触发 run_start
      const maxBytes = maxPromptBytes ?? state.maxPromptBytes;
      const bytes = composePromptBytes(prompt, draft.refs);
      if (bytes > maxBytes) return { status: 'blocked', reason: 'too-large', bytes, maxBytes };
      if (blockedReason) return { status: 'blocked', reason: 'target-unavailable', message: blockedReason };

      const refs = [...draft.refs];
      const firstTurn = isFirstTurn(sessionId);
      set((s) => ({ sending: { ...s.sending, [sessionId]: true }, errors: omit(s.errors, sessionId) }));
      try {
        const res = await ipc.runStart({ sessionId, prompt, refs, target: runTargetFor(target, remoteNode, localNode) });
        const spanId = typeof res?.spanId === 'string' ? res.spanId : null;
        const turnId = typeof res?.turnId === 'string' ? res.turnId : '';
        set((s) => ({
          drafts: omit(s.drafts, sessionId),
          sending: omit(s.sending, sessionId),
          pending: spanId === null ? s.pending : { ...s.pending, [sessionId]: { spanId, turnId, at: Date.now() } },
        }));
        // 乐观联动：run:span 事件会让 chat store 刷新快照；这里再主动静默刷新一次，事件迟到时也能看到新轮次
        const chat = useChatStore.getState();
        if (chat.sessionId === sessionId && chat.status === 'ready') void chat.refresh();
        if (firstTurn) scheduleAutoTitle(sessionId, prompt);
        return { status: 'sent', spanId: spanId ?? '', turnId };
      } catch (error) {
        const appError = toAppError(error);
        set((s) => ({ sending: omit(s.sending, sessionId), errors: { ...s.errors, [sessionId]: appError } }));
        return { status: 'failed', error: appError };
      }
    },

    cancel: async (spanId) => {
      if (get().cancelling[spanId]) return 'skipped';
      set((s) => ({ cancelling: { ...s.cancelling, [spanId]: true } }));
      try {
        await ipc.runCancel({ spanId, reason: CANCEL_REASON });
        // 保持「停止中」直到 span 进入终态（组件调用 settleCancel）；迟迟没有终态时允许再次点击
        clearCancelTimer(spanId);
        cancelTimers.set(
          spanId,
          setTimeout(() => get().settleCancel(spanId), CANCEL_STALE_MS),
        );
        return 'requested';
      } catch (error) {
        const appError = toAppError(error);
        get().settleCancel(spanId);
        if (appError.is('RUN_NOT_ACTIVE')) {
          // 已经结束：清除指向该 span 的乐观运行中标记
          set((s) => {
            const pending = Object.fromEntries(Object.entries(s.pending).filter(([, run]) => run.spanId !== spanId));
            return { pending };
          });
          return 'not-active';
        }
        toast.error('停止运行失败', { message: appError.message, code: appError.code });
        return 'failed';
      }
    },

    settlePending: (sessionId) => {
      if (!(sessionId in get().pending)) return;
      set((s) => ({ pending: omit(s.pending, sessionId) }));
    },

    settleCancel: (spanId) => {
      clearCancelTimer(spanId);
      if (!get().cancelling[spanId]) return;
      set((s) => ({ cancelling: omit(s.cancelling, spanId) }));
    },

    loadAliasDefaults: ({ force = false } = {}) => {
      if (!force && aliasesPromise) return aliasesPromise;
      set({ aliasesStatus: 'loading' });
      const promise = attempt(() => ipc.aliasesSnapshot()).then(
        (snapshot) => {
          if (aliasesPromise !== promise) return;
          set({
            aliasesStatus: 'ready',
            profiles: profilesFromSnapshot(snapshot),
            maxPromptBytes: maxPromptFromSnapshot(snapshot),
          });
        },
        () => {
          // NOT_IMPLEMENTED / 后端未就绪：保留 §7.2 回落值（目标胶囊与 128 KiB 上限照常可用）
          if (aliasesPromise === promise) set({ aliasesStatus: 'error' });
        },
      );
      aliasesPromise = promise;
      return promise;
    },
  };
});

/** 某会话的草稿（无草稿时返回稳定的 EMPTY_DRAFT，避免无谓重渲染）。 */
export function useComposerDraft(sessionId: string | null): ComposerDraft {
  return useComposerStore((state) => (sessionId === null ? EMPTY_DRAFT : (state.drafts[sessionId] ?? EMPTY_DRAFT)));
}

/** 测试隔离：清空全部状态、定时器与别名缓存。 */
export function resetComposerStore(): void {
  for (const timer of cancelTimers.values()) clearTimeout(timer);
  cancelTimers.clear();
  aliasesPromise = null;
  useComposerStore.setState(initialComposerSnapshot());
}
