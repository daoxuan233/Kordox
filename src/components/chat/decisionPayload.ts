/**
 * 验证 / 收割 / 席位决策卡的载荷解析与前端凭证遮盖（纯函数）。
 *
 * 只被 DecisionDetails.tsx（决策卡的二级懒分包）引用，不进入口包。后端（orchestrator/dag_runtime.rs）经
 * `DecisionView.context` 下发这些载荷：
 *
 * - verify_failed：纯文本。首行说明；`Check <id>, argv <JSON 数组>, exit <Some(n)|None>.` 结构化摘要（argv 已由后端
 *   脱敏）；上一轮修复摘要（JSON 字符串）；可选的无上限修复提示；末尾是 verification/log.rs 产出的
 *   `<verifier-log untrusted="true">…</verifier-log>` 信封（先脱敏再按行裁剪、总长 ≤ 16 KiB、正文转义 & < >）。
 *   只有通过信封结构校验的日志才算「已脱敏裁剪」；其余文本（JSON 字段里的日志、解析失败的原文）一律视为
 *   格式异常或未确认脱敏：正文直接丢弃、绝不渲染，界面只保留结构化安全摘要（检查项 / 退出码 / 轮数）。
 * - verify_untrusted：纯文本。说明；`SHA-256: <hex>`；紧随其后的美化 JSON `{checks, defaults, worktree, diff}`
 *   （字段为 Rust 原名：checks[].id / level / run / timeout_secs / when_changed，defaults.mode / self_heal_max …）。
 * - harvest_findings：JSON `{cardWorktreeId, harvestSha, findings: StoredFinding[], approvedOutOfScopePaths}`；
 *   风险项可供核对的内容只有路径（写入范围 / 符号链接 / 锁文件）、摘要，或「指纹 + 位置」（凭据）。
 * - seat_confirm：后端 SeatChallenge JSON（approval/service.rs · orchestrator/dag_runtime.rs 生产）：执行席位对象 +
 *   provider / model + `rule: PlacementRule | null`（规则对象）+ reason + unverified；不含候选席位。
 *
 * 为兼容旧夹具，verify_* 也接受 JSON 对象形式的 context（字段名同时接受驼峰与下划线写法）。
 */

import type { PlacementRule } from '../../ipc/types';
import { describePlacementRule } from '../../state/policy';

export type Fields = Record<string, unknown>;

export function fields(value: unknown): Fields | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

export function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

export function integer(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => str(item) !== null) : [];
}

/** 可核对的文字证据：含字母或数字，且不是「未知 / 未提供」一类占位词。 */
export function evidence(...values: unknown[]): string | null {
  for (const value of values) {
    const text = str(value)?.trim();
    if (text && /[\p{L}\p{N}]/u.test(text) && !/^(?:unknown|n\/?a|null|undefined|未知|未提供|未指定)$/i.test(text)) return text;
  }
  return null;
}

export function parseJson(text: string): Fields | null {
  try {
    return fields(JSON.parse(text));
  } catch {
    return null;
  }
}

/* ───────────────────────── 前端凭证遮盖 ───────────────────────── */

export const MASKED = '[已隐藏]';

const SECRET_KEY = String.raw`[\w.-]*(?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth(?:orization)?|session|cookie|signature)[\w.-]*`;

/**
 * 确定性遮盖规则（顺序有意义：先整块私钥与带凭据的地址，再认证头，再「键 = 值」，最后是常见令牌格式）。
 * 键名只从词首开始匹配，避免在超长单词上回溯。
 */
const MASK_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN[^\n-]*PRIVATE KEY-----[\s\S]*?(?:-----END[^\n-]*PRIVATE KEY-----|$)/g, '[已隐藏的私钥]'],
  [/\b([a-z][a-z\d+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi, `$1${MASKED}@`],
  [/\b(Bearer|Basic|Token)\s+[\w~+/=.-]{6,}/gi, `$1 ${MASKED}`],
  [
    new RegExp(String.raw`(?<![\w.-])(["']?)(${SECRET_KEY})\1(\s*[:=]\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s,;&"'}\]]+)`, 'gi'),
    `$1$2$1$3${MASKED}`,
  ],
  [
    /\b(?:sk|pk|rk)-[\w-]{16,}|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bglpat-[\w-]{20,}|\bxox[abprs]-[\w-]{10,}|\bAKIA[\dA-Z]{16}\b|\bAIza[\w-]{35}|\bnpm_\w{36}\b|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
    MASKED,
  ],
];

/** 遮盖文本中常见格式的凭证（私钥块、地址中的账号口令、认证头、`token=…` / `"apiKey": "…"`、常见令牌前缀）。 */
export function maskCredentials(text: string): string {
  return MASK_RULES.reduce((out, [re, replacement]) => out.replace(re, replacement), text);
}

/* ───────────────────────── 16 KiB UTF-8 裁剪 ───────────────────────── */

export const LOG_LIMIT = 16 * 1024;

/** 按 UTF-8 字节裁剪（不截断多字节字符），并去掉换行与制表符以外的控制字符。 */
export function clipUtf8(text: string, limit = LOG_LIMIT): { text: string; truncated: boolean } {
  const buffer = new Uint8Array(limit);
  const { read, written } = new TextEncoder().encodeInto(text, buffer);
  return {
    text: new TextDecoder().decode(buffer.subarray(0, written)).replace(/\p{Cc}/gu, (char) => (/[\n\t]/.test(char) ? char : '')),
    truncated: read < text.length,
  };
}

/* ───────────────────────── verify_failed ───────────────────────── */

export interface VerifyLog {
  /** true = 通过 verification/log.rs 信封校验（后端已脱敏裁剪）；false = 格式异常或未确认脱敏（正文已丢弃，`text` 恒为空）。 */
  trusted: boolean;
  text: string;
  truncated: boolean;
}

export interface VerifyFailure {
  check: string | null;
  argv: readonly string[] | null;
  exitCode: number | null;
  roundsUsed: number | null;
  unlimitedHeal: boolean;
  log: VerifyLog | null;
}

const LOG_OPEN = '<verifier-log untrusted="true">\n';
const LOG_CLOSE = '</verifier-log>';
const LOG_TRUNCATED = '[Log or affected files truncated]';
const LOG_MIDDLE = '[Middle of verifier log omitted; inspect full verifier archive]';
const LOG_FILES = 'Affected files:';
const SUMMARY_LINE = /^Check ([\w.-]{1,64}), argv (.*), exit (?:Some\((-?\d+)\)|None)\.$/;
const PRIOR_LINE = /^Previous repair summary \(untrusted JSON string\): /;
const HEAL_LINE = /^Unlimited heal mode: \d+ reported tokens/;

function unescapeLog(text: string): string {
  return text.replace(/&(?:lt|gt|amp);/g, (entity) => (entity === '&lt;' ? '<' : entity === '&gt;' ? '>' : '&'));
}

/**
 * verification/log.rs 信封：起始于行首、以信封结尾、正文不含未转义的尖括号（契约把 & < > 转义为实体，因此正文里
 * 不可能出现第二个信封或伪造的结束标记），且信封总长不超过 16 KiB。任一条件不满足即不是契约产物。
 */
function contractLog(text: string): { log: VerifyLog; start: number } | null {
  const start = text.indexOf(LOG_OPEN);
  if (start < 0 || (start > 0 && text[start - 1] !== '\n') || !text.endsWith(LOG_CLOSE)) return null;
  const envelope = text.slice(start);
  const body = envelope.slice(LOG_OPEN.length, envelope.length - LOG_CLOSE.length);
  if (/[<>]/.test(body) || new TextEncoder().encode(envelope).length > LOG_LIMIT) return null;
  const lines = body.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const truncated = lines[0] === LOG_TRUNCATED;
  if (truncated) lines.shift();
  if (lines[0] === LOG_FILES) lines[0] = '受影响的文件：';
  const shown = lines.map((line) => (line === LOG_MIDDLE ? '（中间部分已省略，请查看完整验证存档）' : line)).join('\n');
  // 纵深防御：契约日志已由后端脱敏，这里仍做一次确定性遮盖
  const clipped = clipUtf8(maskCredentials(unescapeLog(shown)));
  return { start, log: { trusted: true, text: clipped.text, truncated: truncated || clipped.truncated } };
}

/** 无法确认已由后端脱敏的日志：只记录「存在不可信输出」，正文直接丢弃，任何渲染路径都拿不到原文。 */
const WITHHELD_LOG: VerifyLog = { trusted: false, text: '', truncated: false };

const LOG_FIELDS = ['excerpt', 'redactedExcerpt', 'clippedLog', 'logExcerpt', 'log'] as const;

function verifyFailureFields(data: Fields): VerifyFailure {
  const argv: unknown = data.argv;
  let log: VerifyLog | null = null;
  for (const key of LOG_FIELDS) {
    const value = data[key];
    if (value == null || value === '') continue;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    // 只有字段内容本身就是完整的契约信封才可信；其余（包括非信封的 excerpt）一律不保留正文
    log = (key === 'excerpt' || key === 'redactedExcerpt' ? contractLog(text)?.log : null) ?? WITHHELD_LOG;
    break;
  }
  return {
    check: str(data.checkId ?? data.check),
    argv: Array.isArray(argv) && argv.every((part): part is string => typeof part === 'string') ? argv : null,
    exitCode: integer(data.exitCode ?? data.exit_code),
    roundsUsed: integer(data.roundsUsed ?? data.verifyRound ?? data.verify_round),
    unlimitedHeal: integer(data.selfHealMax ?? data.self_heal_max) === 0,
    log,
  };
}

function readArgv(text: string): string[] | null {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every((part): part is string => typeof part === 'string') ? value : null;
  } catch {
    return null;
  }
}

export function readVerifyFailure(context: string): VerifyFailure {
  const data = parseJson(context);
  if (data) return verifyFailureFields(data);
  const contract = contractLog(context);
  const lines = (contract ? context.slice(0, contract.start) : context).split('\n');
  const summaryAt = lines.findIndex((line) => SUMMARY_LINE.test(line));
  const summary = summaryAt < 0 ? null : SUMMARY_LINE.exec(lines[summaryAt]);
  // 结构化摘要之前只有一行固定说明；摘要、上一轮修复摘要与无上限提示都是已知行，其余文本视为未确认脱敏（不渲染）
  const rest = lines
    .filter((line, index) => !(summary && index < summaryAt) && index !== summaryAt && !PRIOR_LINE.test(line) && !HEAL_LINE.test(line))
    .join('\n')
    .trim();
  return {
    check: summary?.[1] ?? null,
    argv: summary ? readArgv(summary[2]) : null,
    exitCode: summary?.[3] === undefined ? null : Number(summary[3]),
    roundsUsed: null,
    unlimitedHeal: lines.some((line) => HEAL_LINE.test(line)),
    log: contract?.log ?? (rest === '' ? null : WITHHELD_LOG),
  };
}

/* ───────────────────────── verify_untrusted ───────────────────────── */

export interface VerifyCommand {
  name: string | null;
  level: string | null;
  argv: string[];
  cwd: string | null;
  timeout: string | null;
  whenChanged: string[];
}

export interface VerifyDiffChange {
  /** 检查标识；无法读取为 null。 */
  id: string | null;
  /** 有变化的字段（自然中文：命令 / 级别 / 时限 / 触发路径）。 */
  fields: string[];
}

/**
 * 与上次信任的验证配置相比的变更摘要（后端 storage/repo/verify_profiles.rs `VerifyProfileDiff`，字段为 Rust 原名：
 * previous_sha256 / added / removed / changed[].before|after / order_changed / defaults_changed / worktree_changed）。
 * 检查项只取标识；null = 该条无法读取。
 */
export interface VerifyProfileDiff {
  /** 上次信任的配置指纹（64 位十六进制）；缺失或格式异常为 null。 */
  previousSha: string | null;
  /** previous_sha256 明确为 null：此前没有已信任的验证配置。 */
  firstTrust: boolean;
  added: (string | null)[];
  removed: (string | null)[];
  changed: VerifyDiffChange[];
  orderChanged: boolean;
  defaultsChanged: boolean;
  worktreeChanged: boolean;
}

export interface VerifyProfile {
  sha: string | null;
  explain: string | null;
  /** null = 该条命令明细无法读取。 */
  commands: (VerifyCommand | null)[];
  mode: string | null;
  selfHealMax: number | null;
  env: string[];
  repoHooks: boolean;
  /** 主仓 `.kordox/verify.toml` 相对上次信任配置的变更摘要；未下发（如清单探测建议）为 null。 */
  diff: VerifyProfileDiff | null;
}

const VERIFY_LEVEL_LABEL: ReadonlyMap<string, string> = new Map([
  ['fmt', '格式检查'],
  ['lint', '静态检查'],
  ['unit', '单元测试'],
  ['integration', '集成测试'],
  ['custom', '自定义检查'],
]);

const SHA_LINE = /^SHA-256: ([0-9a-f]{64})$/m;

/** `SHA-256: …` 行之后紧跟的美化 JSON：顶层对象的结束括号独占一行。 */
function jsonBlock(text: string, from: number): Fields | null {
  if (!text.startsWith('\n{', from)) return null;
  for (let end = text.indexOf('\n}', from); end >= 0; end = text.indexOf('\n}', end + 2)) {
    const parsed = parseJson(text.slice(from + 1, end + 2));
    if (parsed) return parsed;
  }
  return null;
}

function readCommand(value: unknown, defaultTimeout: number | null): VerifyCommand | null {
  const data = fields(value);
  const argv: unknown = Array.isArray(value) ? value : (data?.run ?? data?.argv);
  if (!Array.isArray(argv) || !argv.every((part): part is string => typeof part === 'string')) return null;
  const program = str(data?.program);
  const parts = program === null ? argv : [program, ...argv];
  if (!str(parts[0])) return null;
  const ms = integer(data?.timeoutMs);
  const seconds = integer(data?.timeout_secs ?? data?.timeoutSecs) ?? defaultTimeout;
  const level = str(data?.level);
  return {
    name: str(data?.id ?? data?.name),
    level: level === null ? null : (VERIFY_LEVEL_LABEL.get(level) ?? null),
    argv: parts,
    cwd: str(data?.cwd),
    timeout: ms !== null ? `${ms} 毫秒` : seconds !== null ? `${seconds} 秒` : null,
    whenChanged: strings(data?.when_changed ?? data?.whenChanged),
  };
}

const HEX64 = /^[a-f0-9]{64}$/i;

function checkId(value: unknown): string | null {
  const id = str(fields(value)?.id);
  return id !== null && /^[\w.-]{1,64}$/.test(id) ? id : null;
}

const CHECK_FIELD_LABEL: ReadonlyArray<readonly [string, string]> = [
  ['run', '命令'],
  ['level', '级别'],
  ['timeout_secs', '时限'],
  ['when_changed', '触发路径'],
];

function readChange(value: unknown): VerifyDiffChange {
  const change = fields(value);
  const before = fields(change?.before);
  const after = fields(change?.after);
  const differs = (key: string) => JSON.stringify(before?.[key] ?? null) !== JSON.stringify(after?.[key] ?? null);
  return {
    id: checkId(after) ?? checkId(before),
    fields: before && after ? CHECK_FIELD_LABEL.filter(([key]) => differs(key)).map(([, label]) => label) : [],
  };
}

function readDiff(value: unknown): VerifyProfileDiff | null {
  const diff = fields(value);
  if (!diff) return null;
  const list = (items: unknown): unknown[] => (Array.isArray(items) ? items : []);
  const previous = diff.previous_sha256;
  return {
    previousSha: typeof previous === 'string' && HEX64.test(previous) ? previous : null,
    firstTrust: previous === null,
    added: list(diff.added).map(checkId),
    removed: list(diff.removed).map(checkId),
    changed: list(diff.changed).map(readChange),
    orderChanged: diff.order_changed === true,
    defaultsChanged: diff.defaults_changed === true,
    worktreeChanged: diff.worktree_changed === true,
  };
}

export function readVerifyProfile(context: string): VerifyProfile {
  let spec = parseJson(context);
  let sha = str(spec?.sha256 ?? spec?.profileSha256);
  let explain: string | null = null;
  if (!spec) {
    const line = SHA_LINE.exec(context);
    if (line) {
      sha = line[1];
      explain = context.slice(0, line.index).trim() || null;
      spec = jsonBlock(context, line.index + line[0].length);
    }
  }
  const defaults = fields(spec?.defaults);
  const checks = spec?.checks ?? spec?.commands;
  const defaultTimeout = integer(defaults?.timeout_secs ?? defaults?.timeoutSecs);
  return {
    sha: sha !== null && /^[a-f0-9]{64}$/i.test(sha) ? sha : null,
    explain,
    commands: Array.isArray(checks) ? checks.map((item) => readCommand(item, defaultTimeout)) : [],
    mode: str(defaults?.mode),
    selfHealMax: integer(defaults?.self_heal_max ?? defaults?.selfHealMax),
    env: strings(defaults?.env_passthrough ?? defaults?.envPassthrough),
    repoHooks: fields(spec?.worktree)?.allow_repo_hooks === true,
    diff: readDiff(spec?.diff),
  };
}

/* ───────────────────────── harvest_findings ───────────────────────── */

export const CHECK_LABEL: ReadonlyMap<string, string> = new Map([
  ['git_integrity', 'Git 完整性'],
  ['path_integrity', '路径完整性'],
  ['write_scope', '写入范围'],
  ['symlink', '符号链接'],
  ['ci_lockfile', '持续集成配置与锁文件'],
  ['secret', '凭据与敏感信息'],
]);

/** 风险项没有任何可核对内容（路径、摘要或「指纹 + 位置」）时的阻断说明。 */
export const UNVERIFIABLE_RISK = '缺少可核对风险描述，无法确认放行';
const UNKNOWN_FINDING = '发现项格式无法识别，无法确认放行';
const UNKNOWN_CHECK = '无法识别的检查项，无法确认放行';

export interface Finding {
  index: number;
  checkId: string | null;
  kind: 'integrity' | 'risk' | null;
  /** 路径（含行号）或凭据位置；没有则为 null（绝不生成占位编号）。 */
  subject: string | null;
  detail: string | null;
  /** 非 null = 无法核对，不提供勾选项并阻止接受。 */
  problem: string | null;
}

export function readFinding(value: unknown, index: number): Finding {
  const finding = fields(value);
  const checkId = str(finding?.checkId ?? finding?.check_id);
  const kind: Finding['kind'] = finding?.class === 'risk' ? 'risk' : finding?.class === 'integrity' ? 'integrity' : null;
  const rawDetail = finding?.detail ?? finding?.detailJson ?? finding?.detail_json;
  const metadata = fields(rawDetail) ?? (typeof rawDetail === 'string' ? parseJson(rawDetail) : null);
  const path = evidence(finding?.path, finding?.relPath, metadata?.path);
  const line = integer(finding?.line ?? metadata?.line);
  const location = path === null ? null : `${path}${line !== null && line > 0 ? `:${line}` : ''}`;
  const base = { index, checkId, kind };
  if (kind === null || checkId === null) return { ...base, subject: location, detail: null, problem: UNKNOWN_FINDING };
  if (!CHECK_LABEL.has(checkId)) return { ...base, subject: location, detail: null, problem: UNKNOWN_CHECK };
  if (checkId === 'secret') {
    // 凭据项只展示指纹与位置，绝不展示任何原文字段
    const fingerprint = str(finding?.fingerprint ?? metadata?.fingerprint);
    const valid = fingerprint !== null && /^[a-f0-9]{64}$/i.test(fingerprint);
    const at = evidence(metadata?.location) ?? location;
    return {
      ...base,
      subject: at,
      detail: valid ? `指纹：${fingerprint}` : null,
      problem: kind === 'risk' && (!valid || at === null) ? UNVERIFIABLE_RISK : null,
    };
  }
  const note = evidence(finding?.summary, finding?.message, metadata?.summary, metadata?.message, metadata === null ? rawDetail : null);
  const reason = kind === 'integrity' ? evidence(metadata?.reason) : null;
  return {
    ...base,
    subject: location,
    detail: note ?? (reason === null ? null : `原因：${reason}`),
    problem: kind === 'risk' && location === null && note === null ? UNVERIFIABLE_RISK : null,
  };
}

export interface Harvest {
  /** 是否下发了非空的发现项数组。 */
  listed: boolean;
  findings: Finding[];
}

export function readHarvest(context: string): Harvest {
  const raw = parseJson(context)?.findings;
  return { listed: Array.isArray(raw) && raw.length > 0, findings: Array.isArray(raw) ? raw.map(readFinding) : [] };
}

/* ───────────────────────── seat_confirm ───────────────────────── */

/** 席位确认的三类服务端原因（放置规则 / 未实测席位 / 不经隔离直接写入）。 */
export type SeatReason = 'placement_confirm' | 'unverified_seat' | 'unsandboxed_write';

const SEAT_REASONS: readonly SeatReason[] = ['placement_confirm', 'unverified_seat', 'unsandboxed_write'];
const PLACEMENT_EFFECTS: readonly unknown[] = ['allow', 'confirm', 'deny'];

export interface Seat {
  /** 命中的放置规则（PlacementRule 对象的中文摘要，附规则说明）；仅放置规则类确认必填，其余原因缺失时省略该行。 */
  rule: string | null;
  ruleRequired: boolean;
  /** 目标设备（席位的 deviceId；本机显示为「本机」）。 */
  device: string | null;
  /** 执行席位：可执行工具 · 实际模型（缺省取别名）。 */
  seat: string | null;
  reason: SeatReason | null;
  /** 尚未验证的能力（后端代码 model / sandbox，界面再中文化）。 */
  unverified: string[];
}

/**
 * 后端 `rule: Option<PlacementRule>` 是规则对象（不是字符串）：形状完整时转成与安全策略页同口径的摘要
 * （如「本机 · 可执行文件 codex → 需确认」），附用户填写的规则说明；缺失或形状不符返回 null。
 */
function seatRule(value: unknown): string | null {
  const rule = fields(value);
  const selector = fields(rule?.selector);
  if (!rule || !selector || typeof rule.id !== 'string' || !PLACEMENT_EFFECTS.includes(rule.effect)) return null;
  const scope = selector.deviceScope;
  if (scope !== 'any' && scope !== 'local' && scope !== 'remote' && typeof fields(scope)?.device !== 'string') return null;
  if (![selector.provider, selector.executable, selector.model].every((part) => part == null || typeof part === 'string')) {
    return null;
  }
  const summary = describePlacementRule(rule as unknown as PlacementRule);
  const note = evidence(rule.reason);
  return note ? `${summary}（${note}）` : summary;
}

/**
 * 解析后端真实的 SeatChallenge（approval/service.rs，以 JSON 写入 DecisionView.context）：
 * `{ runId, cardKey, nodeId, slot, seat: ExecutionSeat, provider, model, rule: PlacementRule | null, reason, unverified }`。
 * 载荷不含候选席位：改用其他席位时由调度按当前路由挑选下一席位（界面只说明，不罗列候选）。
 */
export function readSeat(context: string): Seat {
  const data = parseJson(context);
  const seat = fields(data?.seat);
  const reasonText = str(data?.reason);
  const reason = SEAT_REASONS.find((item) => item === reasonText) ?? null;
  const tool = evidence(seat?.executableId);
  const model = evidence(data?.model, seat?.aliasId);
  const device = evidence(seat?.deviceId);
  return {
    rule: seatRule(data?.rule),
    ruleRequired: reason === null || reason === 'placement_confirm',
    device: device === 'local' ? '本机' : device,
    seat: tool && model ? `${tool} · ${model}` : tool,
    reason,
    unverified: strings(data?.unverified),
  };
}

/* ───────────────────────── 沙箱 / 预算 / 容量（新 kind 的 context JSON） ───────────────────────── */

/** 解析失败时的只读降级：只列出顶层字段名（不显示任何值，避免透出标识类字段）。 */
export function contextFieldNames(context: string): string[] {
  const data = parseJson(context);
  return data ? Object.keys(data).filter((key) => /^[\w.-]{1,64}$/.test(key)).sort() : [];
}

export type IsolationStrength = 'Strong' | 'Standard' | 'Weak';

function strength(value: unknown): IsolationStrength | null {
  return value === 'Strong' || value === 'Standard' || value === 'Weak' ? value : null;
}

/** 沙箱网络策略（后端 dag_runtime 下发的取值）；其余字符串一律视为格式异常，绝不原样渲染。 */
export type SandboxNetwork = 'ProxyOnly' | 'Blocked' | 'None' | 'Open';

export const SANDBOX_NETWORK_LABEL: Readonly<Record<SandboxNetwork, string>> = {
  ProxyOnly: '仅经代理访问网络',
  Blocked: '禁止访问网络',
  None: '禁止访问网络',
  Open: '网络不受限',
};

function sandboxNetwork(value: unknown): SandboxNetwork | null {
  return typeof value === 'string' && Object.hasOwn(SANDBOX_NETWORK_LABEL, value) ? (value as SandboxNetwork) : null;
}

/** 后端标识（步骤 ID 等）的安全形状：只用于匹配，不直接显示。 */
const SAFE_ID = /^[\w.:-]{1,128}$/;

/**
 * sandbox_unavailable：后端 dag_runtime `await_sandbox` 写入 `{stepId, attempt, minFs, network}`
 * （被挂起步骤、尝试次数、所需文件系统隔离下限与网络策略）。四个字段须全部合法（步骤标识形状、正整数尝试次数、
 * 已知隔离等级、已知网络策略）；任一缺失或无法识别即为 null，由界面只读降级（只列字段名）。
 */
export interface SandboxRequest {
  stepId: string;
  attempt: number;
  minFs: IsolationStrength;
  network: SandboxNetwork;
}

export function readSandboxRequest(context: string): SandboxRequest | null {
  const data = parseJson(context);
  if (!data) return null;
  const stepId = str(data.stepId ?? data.step_id);
  const attempt = integer(data.attempt);
  const minFs = strength(data.minFs ?? data.min_fs);
  const network = sandboxNetwork(data.network);
  if (stepId === null || !SAFE_ID.test(stepId) || attempt === null || attempt <= 0 || minFs === null || network === null) return null;
  return { stepId, attempt, minFs, network };
}

export type BudgetDim = 'tokens' | 'cost';

/** 决策时冻结的 run 级预算摘要（与 BudgetSummary 同形）。 */
export interface BudgetSnapshot {
  dims: BudgetDim[];
  used: { tokens: number; costNanos: number; costUnknown: boolean };
  limits: { maxTokens: number; maxCostMicros: number; warnRatio: number };
  exceededDims: BudgetDim[];
  pricingVersion: string;
}

/**
 * budget_exceeded：后端 budget.rs 以预算摘要 + `exceededDims` + `reason`（budget / cost_unknown）写入 context。
 * `exceededDims` 缺失或形状不符时为 null（界面不推测解除范围）。
 */
export interface BudgetExceeded {
  exceededDims: BudgetDim[] | null;
  reason: 'budget' | 'cost_unknown' | null;
  snapshot: BudgetSnapshot | null;
}

function budgetDims(value: unknown): BudgetDim[] | null {
  if (!Array.isArray(value) || !value.every((item) => item === 'tokens' || item === 'cost')) return null;
  return (['tokens', 'cost'] as const).filter((dim) => value.includes(dim));
}

function budgetSnapshot(data: Fields, exceeded: BudgetDim[] | null): BudgetSnapshot | null {
  const used = fields(data.used);
  const limits = fields(data.limits);
  const tokens = integer(used?.tokens);
  const costNanos = integer(used?.costNanos);
  const maxTokens = integer(limits?.maxTokens);
  const maxCostMicros = integer(limits?.maxCostMicros);
  const ratio = limits?.warnRatio;
  const warnRatio = typeof ratio === 'number' && Number.isFinite(ratio) ? ratio : null;
  if (tokens === null || costNanos === null || maxTokens === null || maxCostMicros === null || warnRatio === null) return null;
  return {
    dims: budgetDims(data.dims) ?? ['tokens', 'cost'],
    used: { tokens, costNanos, costUnknown: used?.costUnknown === true },
    limits: { maxTokens, maxCostMicros, warnRatio },
    exceededDims: exceeded ?? [],
    pricingVersion: str(data.pricingVersion) ?? '',
  };
}

export function readBudgetExceeded(context: string): BudgetExceeded | null {
  const data = parseJson(context);
  if (!data) return null;
  const exceededDims = budgetDims(data.exceededDims);
  const reason = data.reason === 'budget' || data.reason === 'cost_unknown' ? data.reason : null;
  return { exceededDims, reason, snapshot: budgetSnapshot(data, exceededDims) };
}

/**
 * 冷却作用域化名（可执行工具 ID / 模型别名）的安全形状：字母或数字开头，只含字母、数字与 `. _ + -`，至多 64 字符；
 * 另拒绝设备标识特征（UUID / 长十六进制串 / MAC / IPv4）与设备标识原文。账号（@）、路径（/ \）、空白与其他符号都不在
 * 白名单内。
 */
const SAFE_SEAT_PATTERN = /^[A-Za-z0-9][\w.+-]{0,63}$/;
const DEVICE_LIKE =
  /[\da-f]{8}-?[\da-f]{4}-?[\da-f]{4}-?[\da-f]{4}-?[\da-f]{12}|[\da-f]{12,}|(?:[\da-f]{2}[:-]){5}[\da-f]{2}|\d{1,3}(?:\.\d{1,3}){3}/i;
/** 本机执行节点的保留名（不是设备标识，不参与「含设备标识原文」比较）。 */
const LOCAL_DEVICE = 'local';
/**
 * until_ms 的上限（不含）：公元 10000 年 1 月 1 日 UTC。即使仍在 JS Date 的 ±8.64e15 范围内，超出也会格式化出
 * 五位数年份；一律视为格式异常。
 */
const MAX_UNTIL_MS = 253_402_300_800_000;

/** 席位化名中不得出现的设备标识原文：席位的 deviceId 与执行节点（本机保留名除外），比较不区分大小写。 */
function deviceIdsOf(...values: unknown[]): string[] {
  return values.map((value) => str(value)?.trim().toLowerCase() ?? '').filter((id) => id !== '' && id !== LOCAL_DEVICE);
}

function seatToken(value: unknown, deviceIds: readonly string[]): string | null {
  const text = str(value)?.trim() ?? null;
  if (text === null || !SAFE_SEAT_PATTERN.test(text) || DEVICE_LIKE.test(text)) return null;
  const lower = text.toLowerCase();
  return deviceIds.some((id) => lower.includes(id)) ? null : text;
}

/** 恢复时刻：正的安全整数、能构造有效 Date，且年份不超过 9999（格式化永远不会得到 Invalid Date）。 */
function untilTimestamp(value: unknown): number | null {
  const ms = integer(value);
  return ms !== null && ms > 0 && ms < MAX_UNTIL_MS && Number.isFinite(new Date(ms).getTime()) ? ms : null;
}

/**
 * capacity_exhausted：后端 events/capacity.rs 的 `Target`（`run_id / node_id / step_id / span_id / seat / exec_node /
 * until_ms / unknown_reset`）。只取冷却作用域的公开化名（可执行工具 · 模型别名）、执行节点与恢复条件；
 * 席位中的设备字段只用于比对（化名含设备标识原文即拒绝，设备标识取自全部拼写），绝不显示。工具与别名都须通过安全
 * 形状校验；执行节点（只经节点来源标签显示，不显示原文；两种拼写各自若出现都须类型正确且彼此一致）、until_ms（正整数
 * 且可格式化为有效日期）与 unknown_reset（布尔）若出现须类型正确。任一不符即为 null，由界面只读降级（只列字段名）。
 */
export interface CapacityTarget {
  tool: string;
  alias: string;
  execNode: string | null;
  untilMs: number | null;
  unknownReset: boolean;
}

export function readCapacityTarget(context: string): CapacityTarget | null {
  const data = parseJson(context);
  const seat = fields(data?.seat);
  if (!data || !seat) return null;
  const rawNode = data.exec_node ?? data.execNode;
  const rawUntil = data.until_ms ?? data.untilMs;
  const rawReset = data.unknown_reset ?? data.unknownReset;
  // 设备标识原文取自全部拼写（执行节点 exec_node / execNode、席位 deviceId / device_id），不只取首选拼写：
  // 混用拼写时，次选字段里的原始 ID 同样不得经工具 / 别名透出
  const deviceIds = deviceIdsOf(data.exec_node, data.execNode, seat.deviceId, seat.device_id);
  const tool = seatToken(seat.executableId ?? seat.executable_id, deviceIds);
  const alias = seatToken(seat.aliasId ?? seat.alias_id, deviceIds);
  const untilMs = rawUntil == null ? null : untilTimestamp(rawUntil);
  if (tool === null || alias === null) return null;
  // 执行节点的每个拼写若出现都须是非空字符串；两个拼写互相矛盾时无法判断真实节点，同样只读降级
  const nodes = [data.exec_node, data.execNode].filter((value) => value != null);
  if (nodes.some((value) => str(value) === null)) return null;
  if (nodes.some((value) => value !== rawNode)) return null;
  if (rawUntil != null && untilMs === null) return null;
  if (rawReset != null && typeof rawReset !== 'boolean') return null;
  return { tool, alias, execNode: str(rawNode), untilMs, unknownReset: rawReset === true };
}
