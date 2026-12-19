/**
 * Composer 输入区 store（FE-05 · CP §8.3 / §8.4 · 定稿 §9.1 FE-05 · D-07）。
 *
 * 职责：
 *   - 按会话保存草稿（正文 + `@引用` 相对路径列表，去重）；切换会话不丢草稿（只在内存中，不写库）。
 *   - 目标选择：D-07 单一默认出口 = 中控 controller（取别名快照中 controller 角色的默认值）。只有
 *     settings.debugDirectTarget 为 true 时组件才允许切换到调试直连目标：中控 / 审查（gemini · 本机 agy）/
 *     执行（codex · 本机 codex）/ 规划（claude · 远端），以及按安全策略开放的本机规划（claude）。选项名称一律为中立槽位名
 *     （Q5 = A），角色码与 executable 不变。是否列出逐工具判定（directTargets · 放置规则）；远端目标按工具
 *     匹配任意非本机传输的节点（cliStatus · remoteNodesFor），不绑定特定传输或节点 ID。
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
import {
  REMOTE_AUTH_FAILED_DETAIL,
  agentLabel,
  localPill,
  preferredRemoteNode,
  remoteNodesFor,
  remotePill,
  remotePillId,
  type CliPillId,
  type CliPillTone,
} from './cliStatus';
import { readPlacementScope, watchPlacementScope, type PlacementSlot } from './orchestration';
import { isPolicyLockReason, type LocalPlacementResolver } from './policy';
import { placementOwner, sendWithPlacement } from './preflight';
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

/* ───────────────────────── 目标（D-07 · 逐工具放置判定） ───────────────────────── */

export type DirectTargetId = 'controller' | 'gemini' | 'codex' | 'claude@remote' | 'claude@local';

/** 远端 Claude 直连目标：在可承载 claude 的远端节点中按可用性选择（不绑定传输或节点 ID）。 */
export const REMOTE_CLAUDE_TARGET_ID = 'claude@remote' as const;
/** 本机 Claude 直连目标（只在安全策略的放置规则明确允许本机运行 claude 时列出）。 */
export const LOCAL_CLAUDE_TARGET_ID = 'claude@local' as const;

/**
 * 目标的列出条件（directTargets 逐工具判定；判定值 = 该目标 executable 的本机放置判定）：
 * - always：始终列出（中控默认出口；远端目标的可用性由 evaluateTarget 按节点判定）；
 * - unless-denied：放置规则未禁止即列出（策略未就绪时同样列出）；
 * - when-allowed：放置规则明确允许才列出（策略未就绪时不列出）。
 */
export type TargetListing = 'always' | 'unless-denied' | 'when-allowed';

export interface DirectTargetOption {
  id: DirectTargetId;
  role: Role;
  /** 选项名称。 */
  label: string;
  /** 执行范围说明。 */
  scope: string;
  /** 目标实际调用的工具：本机放置规则逐工具判定，远端节点按该工具匹配。 */
  executable: string;
  /** 就绪状态来源的胶囊：本机 = localPill(executable)，远端 = remotePill(executable)（cliStatus）。 */
  pill: CliPillId;
  listing: TargetListing;
  remote: boolean;
}

/**
 * 调试直连选择器的固定选项（定稿 §9.1 FE-05）。远端 Claude 的实际节点由可用性与同厂商回落策略决定；
 * 本机 Claude 见 LOCAL_CLAUDE_TARGET，由 directTargets 按放置规则追加。
 */
export const DIRECT_TARGETS: readonly DirectTargetOption[] = [
  {
    id: 'controller',
    role: 'controller',
    label: '中控',
    scope: '中控 · 默认',
    executable: 'agy',
    pill: 'agy',
    listing: 'always',
    remote: false,
  },
  {
    id: 'gemini',
    role: 'gemini',
    label: '审查',
    scope: '本机 · agy',
    executable: 'agy',
    pill: 'agy',
    listing: 'unless-denied',
    remote: false,
  },
  {
    id: 'codex',
    role: 'codex',
    label: '执行',
    scope: '本机 · codex',
    executable: 'codex',
    pill: 'codex',
    listing: 'unless-denied',
    remote: false,
  },
  {
    id: REMOTE_CLAUDE_TARGET_ID,
    role: 'claude',
    label: '规划（远端）',
    scope: '远端设备 · 按可用性选择节点 · 首包较慢',
    executable: 'claude',
    pill: remotePillId('claude'),
    listing: 'always',
    remote: true,
  },
];

/** 本机 Claude（放置规则明确允许本机运行 claude 时才列出）；就绪状态取自 cli_status 的 claude 行（见 evaluateTarget）。 */
export const LOCAL_CLAUDE_TARGET: DirectTargetOption = {
  id: LOCAL_CLAUDE_TARGET_ID,
  role: 'claude',
  label: '规划（本机）',
  scope: '本机 · claude · 按安全策略开放',
  executable: 'claude',
  pill: 'claude',
  listing: 'when-allowed',
  remote: false,
};

const ALL_TARGETS: readonly DirectTargetOption[] = [...DIRECT_TARGETS, LOCAL_CLAUDE_TARGET];

/** 某目标在给定放置判定下是否列出（纯函数；access 缺省 = 策略未就绪）。 */
export function isTargetListed(
  option: DirectTargetOption,
  access: LocalPlacementResolver | null | undefined,
): boolean {
  if (option.listing === 'always') return true;
  const allowed = access ? access(option.executable) : null;
  return option.listing === 'when-allowed' ? allowed === true : allowed !== false;
}

/**
 * 当前可选的调试直连目标（逐工具判定，顺序固定）：access = 组件内 useLocalPlacementResolver() 的结果，
 * 非 React 场景用 readLocalPlacementResolver()；缺省 = 策略未就绪。
 */
export function directTargets(access: LocalPlacementResolver | null | undefined): readonly DirectTargetOption[] {
  return ALL_TARGETS.filter((option) => isTargetListed(option, access));
}

/** D-07：唯一默认出口。 */
export const DEFAULT_TARGET: DirectTargetId = 'controller';

export function targetOption(id: DirectTargetId): DirectTargetOption {
  return ALL_TARGETS.find((option) => option.id === id) ?? DIRECT_TARGETS[0];
}

/** 调试开关关闭时一律回到中控（store 中残留的直连选择不生效）。 */
export function effectiveTargetId(selected: DirectTargetId, debugDirectTarget: boolean): DirectTargetId {
  return debugDirectTarget ? selected : DEFAULT_TARGET;
}

/**
 * 直连目标 → run_start 的 target（别名 / effort 保持角色默认值）：本机 Claude 显式提交本机节点；远端目标提交
 * evaluateTarget 选出的远端节点（未选出时不带节点，由后端按角色默认路由）；其余只带角色。
 */
export function runTargetFor(id: DirectTargetId, remoteNode?: string | null, localNode?: string | null): RunTarget {
  const option = targetOption(id);
  // 本机 Claude：显式提交本机节点（策略允许时后端把本机节点加入 Claude 角色的可选节点）
  if (id === LOCAL_CLAUDE_TARGET_ID) return { role: option.role, node: localNode || FALLBACK_LOCAL_NODE };
  if (option.remote && remoteNode) return { role: option.role, node: remoteNode };
  return { role: option.role };
}

/** 目标胶囊展示用的「别名 · effort · 节点 · executable」。 */
export interface TargetProfile {
  alias: string;
  effort: Effort;
  node: string;
  executable: string;
}

/** 本机节点的回落 ID（别名快照不可用时；与本机 runner 及放置规则中的本机设备 ID 同为 local）。 */
export const FALLBACK_LOCAL_NODE = 'local';

/** §7.2 roles.*.default 的回落值（aliases_snapshot 不可用时使用；以快照为准，节点一律回落本机）。 */
export const FALLBACK_PROFILES: Readonly<Record<Role, TargetProfile>> = {
  controller: { alias: 'hydrogen', effort: 'low', node: FALLBACK_LOCAL_NODE, executable: 'agy' },
  gemini: { alias: 'neon', effort: 'high', node: FALLBACK_LOCAL_NODE, executable: 'agy' },
  codex: { alias: 'sol', effort: 'high', node: FALLBACK_LOCAL_NODE, executable: 'codex' },
  claude: { alias: 'opus', effort: 'xhigh', node: FALLBACK_LOCAL_NODE, executable: 'claude' },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 别名快照中第一个启用的本机节点 ID（本机 Claude 直连提交该节点）；不可用时回落 FALLBACK_LOCAL_NODE。 */
export function localNodeFromSnapshot(snapshot: AliasSnapshot | null | undefined): string {
  const nodes = isRecord(snapshot) && Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  const local = nodes.find((node) => isRecord(node) && node.runner === 'local' && node.enabled === true);
  return typeof local?.id === 'string' ? local.id : FALLBACK_LOCAL_NODE;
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
  /** 同厂商自动回落是否开启（别名快照 AliasSnapshot.remoteFallbackAuto 的投影；缺省 = 未知）。 */
  remoteFallbackAuto?: boolean;
  /** 当前会话所属项目（远端目标需要项目的远端映射 ID · Project.remoteProjectId）。 */
  project: Project | null;
  /** 逐工具的本机放置判定（组件内 useLocalPlacementResolver()）；缺省 = 策略未就绪。 */
  localAccess?: LocalPlacementResolver | null;
  /** 本机目标提交的本机节点（展示用）。 */
  localNode?: string | null;
  /** 远端目标的首选节点（通常为角色默认节点 profiles[role].node）；它不可承载该工具时按节点池顺序选择。 */
  preferredRemoteNode?: string | null;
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
  /** 置灰原因是「项目未关联远端项目 ID」：可就地关联。 */
  needsLink: boolean;
  /** 不置灰但需要提醒的事项（如所选远端节点尚未探活、已回落到同厂商备选节点）。 */
  note: string | null;
  /** 远端目标选出的节点（发送时经 runTargetFor 提交）。 */
  remoteNode?: string | null;
  /** 胶囊上展示的节点（本机 Claude = 本机节点）；缺省按 remoteNode / 角色默认节点展示。 */
  displayNode?: string | null;
}

/** 由胶囊状态构造的结果骨架（未置灰）。 */
function targetStatus(id: DirectTargetId, pill: { tone: CliPillTone; stateLabel: string; detail: string }): TargetStatus {
  return {
    id,
    tone: pill.tone,
    stateLabel: pill.stateLabel,
    detail: pill.detail,
    disabled: false,
    reason: null,
    needsLink: false,
    note: null,
  };
}

/**
 * 本机目标（listing = always / unless-denied）：就绪状态取本机胶囊；放置规则禁止该工具时置灰（中控默认出口除外，
 * 由后端裁决）。其余就绪问题不置灰，由后端报告具体错误码。
 */
function evaluateLocal(id: DirectTargetId, option: DirectTargetOption, ctx: TargetContext): TargetStatus {
  const status = targetStatus(id, localPill(option.executable, ctx.cli, ctx.cliError ?? null));
  if (option.listing !== 'always' && ctx.localAccess?.(option.executable) === false) {
    const reason = `当前安全策略不允许本机运行 ${option.executable}，可在「设备与模型 → 安全策略」中调整`;
    return { ...status, tone: 'idle', stateLabel: '未开放', detail: reason, disabled: true, reason };
  }
  return status;
}

/** 按策略开放的本机目标（listing = when-allowed）：须放置规则明确允许，再看 cli_status 中该工具的行。 */
function evaluateOptInLocal(id: DirectTargetId, option: DirectTargetOption, ctx: TargetContext): TargetStatus {
  const executable = option.executable;
  const name = agentLabel(executable);
  const base: TargetStatus = {
    ...targetStatus(id, { tone: 'idle', stateLabel: '未探测', detail: `本机 ${name}（按安全策略开放）` }),
    displayNode: ctx.localNode ?? FALLBACK_LOCAL_NODE,
  };
  if (ctx.localAccess?.(executable) !== true) {
    const reason = `当前安全策略未允许本机运行 ${name}，可在「设备与模型 → 安全策略」中开启`;
    return { ...base, stateLabel: '未开放', detail: reason, disabled: true, reason };
  }
  if (ctx.cliError) return { ...base, tone: 'warn', stateLabel: '状态未知', detail: '本机工具状态读取失败' };
  if (ctx.cli === null) return { ...base, stateLabel: '读取中…' };
  const entry = ctx.cli.find((item) => item.executable === executable);
  if (!entry) return { ...base, stateLabel: '未记录', note: `尚未检测本机 ${executable}：发送时由后端校验` };
  const lines = [
    `${entry.display}（${executable}）`,
    `路径：${entry.resolvedPath ?? '未记录'}`,
    `版本：${entry.version ?? '未记录'}`,
  ];
  if (entry.detail) lines.push(entry.detail);
  const detail = lines.join('\n');
  // 策略已允许而后端仍带策略锁定原因（旧推送）时视为已解除，与 nodes.isLocallyLocked 同口径
  if (entry.localEnabled === false && !isPolicyLockReason(entry.disabledReason)) {
    return { ...base, detail, disabled: true, reason: `本机 ${executable} 已停用`, stateLabel: '已停用' };
  }
  const running = Math.max(0, entry.runningSpans);
  switch (entry.state) {
    case 'ready':
      return running > 0
        ? { ...base, detail, tone: 'run', stateLabel: `运行 ${running}` }
        : { ...base, detail, tone: 'ok', stateLabel: '就绪' };
    case 'missing':
      return {
        ...base,
        detail,
        tone: 'err',
        stateLabel: '未找到',
        disabled: true,
        reason: `本机未找到 ${executable}，请先安装并登录`,
      };
    case 'error':
      return { ...base, detail, tone: 'err', stateLabel: '异常' };
    default:
      return { ...base, detail, note: `本机 ${executable} 尚未体检：可先在「设备与模型」中免费体检` };
  }
}

function remoteBlock(
  ctx: TargetContext,
  option: DirectTargetOption,
  pool: readonly NodeStatus[],
  preferred: NodeStatus | null,
  selected: NodeStatus | null,
): { reason: string; needsLink: boolean } | null {
  if (ctx.nodesError) {
    return { reason: `节点状态读取失败（${ctx.nodesError.code}），无法确认远端设备是否在线`, needsLink: false };
  }
  if (ctx.nodes === null) return { reason: '正在读取远端设备状态…', needsLink: false };
  if (pool.some((node) => node.detail === REMOTE_AUTH_FAILED_DETAIL)) {
    return { reason: `${REMOTE_AUTH_FAILED_DETAIL}：请重新登录远端传输服务并到算力池复检`, needsLink: false };
  }
  if (pool.length === 0) {
    return { reason: `没有可承载 ${agentLabel(option.executable)} 的远端设备，请先在「设备与模型」中添加`, needsLink: false };
  }
  if (selected === null) {
    const name = preferred?.id ?? '首选远端设备';
    return {
      reason: ctx.remoteFallbackAuto === false
        ? `${name} 离线或未启用，且配置已关闭自动回落`
        : `${name} 离线或未启用，且没有可用的同厂商备选节点`,
      needsLink: false,
    };
  }
  const channel = ctx.cli?.find((c) => c.executable === selected.runner) ?? null;
  if (channel && (channel.state === 'missing' || channel.state === 'error')) {
    return { reason: '远端传输异常：请先在算力池一键复检', needsLink: false };
  }
  if (ctx.project === null) return { reason: '会话未关联项目，无法映射远端项目', needsLink: false };
  if (ctx.project.remoteProjectId === null) {
    return { reason: '当前项目未关联远端项目 ID（未自动映射）', needsLink: true };
  }
  return null;
}

/**
 * 远端目标：在可承载该工具的远端节点（任意非本机传输）中选择——首选节点在线即用；首选未探活时照常选用并提醒；
 * 首选不可用且开启同厂商自动回落时改用其他在线节点。
 */
function evaluateRemote(id: DirectTargetId, option: DirectTargetOption, ctx: TargetContext): TargetStatus {
  const status = targetStatus(id, remotePill(option.executable, ctx.cli, ctx.nodes, ctx.nodesError ?? null));
  const pool = remoteNodesFor(ctx.nodes, option.executable);
  const preferred = preferredRemoteNode(ctx.nodes, option.executable, ctx.preferredRemoteNode ?? null);
  const primary = preferred?.enabled ? preferred : null;
  const backup = ctx.remoteFallbackAuto === true
    ? (pool.find((node) => node.id !== preferred?.id && node.enabled && node.online === true) ?? null)
    : null;
  const selected = primary?.online === true ? primary : (backup ?? (primary?.online === null ? primary : null));
  const block = remoteBlock(ctx, option, pool, preferred, selected);
  if (block || selected === null) {
    return { ...status, disabled: true, reason: block?.reason ?? null, needsLink: block?.needsLink ?? false };
  }
  return {
    ...status,
    remoteNode: selected.id,
    note: selected.online === null
      ? `${selected.id} 尚未探活：发送时由后端校验在线状态`
      : preferred !== null && selected.id !== preferred.id
        ? `${preferred.id} 不可用，使用同厂商 ${selected.id}`
        : null,
  };
}

export function evaluateTarget(id: DirectTargetId, ctx: TargetContext): TargetStatus {
  const option = targetOption(id);
  if (option.remote) return evaluateRemote(id, option, ctx);
  return option.listing === 'when-allowed' ? evaluateOptInLocal(id, option, ctx) : evaluateLocal(id, option, ctx);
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
  /** run_start 收到放置规则确认挑战时的待确认状态（Composer 用 PlacementConfirmPanel 展示，M1-F04-A）。 */
  placement: PlacementSlot | null;
  profiles: Record<Role, TargetProfile>;
  maxPromptBytes: number;
  aliasesStatus: LoadStatus;
}

export interface SendInput {
  sessionId: string;
  target: DirectTargetId;
  /** 远端目标提交的节点（evaluateTarget 的 remoteNode）。 */
  remoteNode?: string | null;
  /** 本机 Claude 直连提交的本机节点。 */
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
  /** 放置规则要求确认：已挂到 store.placement，等待用户在 ConfirmGate 中确认（草稿保留）。 */
  | { status: 'confirm' }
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
    placement: null,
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
/** store.placement 槽位的所有权：新的发送取代旧流程，旧会话迟到的响应既不覆盖也不清除新会话的确认状态。 */
const placementSlot = placementOwner();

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
      set((s) => ({ sending: { ...s.sending, [sessionId]: true }, errors: omit(s.errors, sessionId), placement: null }));

      const sent = (res: Awaited<ReturnType<typeof ipc.runStart>> | null | undefined, followUp: boolean): SendOutcome => {
        const spanId = typeof res?.spanId === 'string' ? res.spanId : null;
        const turnId = typeof res?.turnId === 'string' ? res.turnId : '';
        set((s) => ({
          // 确认后重发成功：草稿仍是本次发送的内容才清空（确认期间的新编辑保留）
          drafts: followUp && s.drafts[sessionId] !== draft ? s.drafts : omit(s.drafts, sessionId),
          sending: omit(s.sending, sessionId),
          pending: spanId === null ? s.pending : { ...s.pending, [sessionId]: { spanId, turnId, at: Date.now() } },
        }));
        // 乐观联动：run:span 事件会让 chat store 刷新快照；这里再主动静默刷新一次，事件迟到时也能看到新轮次
        const chat = useChatStore.getState();
        if (chat.sessionId === sessionId && chat.status === 'ready') void chat.refresh();
        if (firstTurn) scheduleAutoTitle(sessionId, prompt);
        return { status: 'sent', spanId: spanId ?? '', turnId };
      };
      const failed = (appError: AppError): SendOutcome => {
        set((s) => ({ sending: omit(s.sending, sessionId), errors: { ...s.errors, [sessionId]: appError } }));
        return { status: 'failed', error: appError };
      };

      // 首发即冻结请求并登记作用域；放置规则要求确认时挂到 placement，确认后只用冻结副本附服务端 confirm 重发
      const first = await sendWithPlacement(
        { sessionId, prompt, refs, target: runTargetFor(target, remoteNode, localNode) },
        {
          // 同步抛错同样由 sendWithPlacement 的 try 接住，按失败呈现
          send: (req) => ipc.runStart(req),
          scope: readPlacementScope,
          watch: watchPlacementScope,
          owner: placementSlot,
          publish: (state) => set({ placement: state ? { sessionId, state } : null }),
          onSent: (res) => void sent(res, true),
          onFailed: failed,
        },
      );
      if (first.kind === 'sent') return sent(first.value, false);
      if (first.kind === 'failed') return failed(first.error);
      set((s) => ({ sending: omit(s.sending, sessionId) }));
      return { status: 'confirm' };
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
  placementSlot.revoke(); // 在途 / 挂起的放置流程随之失效，之后不再写入重置后的 store
  useComposerStore.setState(initialComposerSnapshot());
}
