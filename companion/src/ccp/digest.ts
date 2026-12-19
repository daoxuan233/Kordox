// 域分隔摘要（与 crates/arr-ccp/src/digest.rs、crates/arr-kernel/src/approval/{params_digest,confirm}.rs、
// crates/arr-kernel/src/companion/challenge.rs 逐字节同口径）。本模块是浏览器纯函数：零 node:* 引入，
// 向量由 Node 单测以 node:fs 读入后传参（tests/unit/vectors.test.ts）。
// - request_message = "kordox.ccp.req.v1\x1f" ‖ JCS({m, p: params∖{auth}, rid, sid, did, ts})
//   （设备签名直接对该消息做 ECDSA-P256-SHA256，算法内单次哈希；sid 为 16 B 会话 ID 的小写 hex）；
// - normalize(method, params)：仅接受 25 个 CCP 方法；顶层去掉 auth / confirm；路径集合字段
//   （merge.apply / merge.queue.apply 的 approvedOutOfScopePaths、run.start / orch.start 的 refs）缺失或 null → []，
//   否则须为字符串数组，按 UTF-8 字节序（= 码点序，不同于 JCS 对象键的 UTF-16 序）排序并去重；
//   最后递归删除值为 null 的对象成员（数组内的 null 保留）；
// - params_digest = SHA-256("kordox.ccp.params.v1\x1f" ‖ JCS(normalize(method, params)))（小写 hex）；
// - paths_digest  = SHA-256("kordox.paths.v1\x1f" ‖ JCS({key: 完整路径数组}))，仅对 > 50 条的
//   approvedOutOfScopePaths / paths / refs 生成，摘要视图只保留前 50 条（abbreviate，同 challenge.rs）；
// - confirm_gate  = SHA-256("kordox.confirm_gate.v1\x1f" ‖ JCS({reason, tier, payload}))（confirm.rs:11-21）；
// - webauthn_challenge = SHA-256("kordox.ccp.webauthn.v1\x1f" ‖ JCS({method, action, tier, confirmDigest,
//   paramsDigest, nonce, deviceId, sessionId, requestId}))；action 取守卫动作名（orch.start → run.dispatch），
//   tier = confirmCode ? 't3' : 't2'。

import { sha256 } from '@noble/hashes/sha2';
import { concatBytes, toHex, utf8 } from '../crypto/bytes';
import { canonicalize } from '../crypto/jcs';

export const REQUEST_DOMAIN = 'kordox.ccp.req.v1\x1f';
export const WEBAUTHN_DOMAIN = 'kordox.ccp.webauthn.v1\x1f';
export const CONFIRM_GATE_DOMAIN = 'kordox.confirm_gate.v1\x1f';
export const PARAMS_DOMAIN = 'kordox.ccp.params.v1\x1f';
export const PATHS_DOMAIN = 'kordox.paths.v1\x1f';

/** 摘要视图里每个路径数组最多保留的条数（challenge.rs::abbreviated）。 */
export const PATHS_SUMMARY_LIMIT = 50;
/** 会被截断并计入 pathsDigest 的字段（按此顺序检查）。 */
export const ABBREVIATED_PATH_KEYS = ['approvedOutOfScopePaths', 'paths', 'refs'] as const;

export type DigestErrorCode = 'INVALID_ARGUMENT' | 'INVALID_INPUT' | 'DIGEST_MISMATCH';

export class DigestError extends Error {
  override readonly name = 'DigestError';
  constructor(
    message: string,
    readonly code: DigestErrorCode = 'INVALID_INPUT',
  ) {
    super(message);
  }
}

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function invalidArgument(): DigestError {
  return new DigestError('Invalid Companion parameters', 'INVALID_ARGUMENT');
}

// ── request_message ────────────────────────────────────────────────────────────────

export interface RequestMessageInput {
  readonly method: string;
  /** 请求参数；`auth` 字段（若有）不进入签名消息。 */
  readonly params: Readonly<Record<string, unknown>>;
  readonly requestId: string;
  /** 16 B 会话 ID 的小写 hex（32 字符）。 */
  readonly sessionIdHex: string;
  readonly deviceId: string;
  readonly ts: number;
}

function withoutAuth(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const rest: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(params)) if (name !== 'auth') setMember(rest, name, value);
  return rest;
}

export function requestMessage(input: RequestMessageInput): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(input.sessionIdHex)) {
    throw new DigestError('sessionId must be 16 bytes of lowercase hex');
  }
  if (input.requestId.length < 1 || input.requestId.length > 128) {
    throw new DigestError('requestId must be 1..128 characters');
  }
  if (!Number.isSafeInteger(input.ts)) throw new DigestError('ts must be a safe integer');
  const body = canonicalize({
    m: input.method,
    p: withoutAuth(input.params),
    rid: input.requestId,
    sid: input.sessionIdHex,
    did: input.deviceId,
    ts: input.ts,
  });
  return utf8(REQUEST_DOMAIN + body);
}

// ── normalize / params_digest ──────────────────────────────────────────────────────

/** 方法 → 路径集合字段（null = 无路径集合）；不在表内的方法一律 INVALID_ARGUMENT（params_digest.rs:10-31）。 */
const PATH_SET_KEY: Readonly<Record<string, string | null>> = {
  'merge.apply': 'approvedOutOfScopePaths',
  'merge.queue.apply': 'approvedOutOfScopePaths',
  'merge.queue.get': null,
  'race.report.get': null,
  'memory.candidates.list': null,
  'memory.candidate.resolve': null,
  'run.start': 'refs',
  'orch.start': 'refs',
  'companion.hello': null,
  'companion.paths': null,
  'companion.ping': null,
  'inbox.list': null,
  'inbox.subscribe': null,
  'evidence.get': null,
  'merge.preview': null,
  'project.list': null,
  'project.files.search': null,
  'session.list': null,
  'run.stop': null,
  'decision.resolve': null,
  'merge.rollback': null,
  'worktree.discard': null,
  'push.register': null,
  'device.self_revoke': null,
  'device.webauthn_register': null,
};

// Check names before removing nulls, even when signing a partial request without auth.
const M4_FIELDS: Readonly<Record<string, readonly string[]>> = {
  'merge.preview': ['runId', 'taskCardId', 'attempt', 'targetWorktreeId', 'cursor', 'batchId'],
  'merge.queue.get': ['projectId', 'targetWorktreeId', 'cursor'],
  'merge.queue.apply': [
    'queueId', 'batchId', 'expectedBatchDigest', 'expectedTargetHead', 'expectedTargetState',
    'idempotencyKey', 'approvedOutOfScopePaths', 'confirm', 'auth',
  ],
  'race.report.get': ['runId'],
  'memory.candidates.list': ['projectId', 'cursor'],
  'memory.candidate.resolve': ['candidateId', 'scope', 'idempotencyKey', 'auth'],
};

/** normalize 接受的全部方法（与 Rust 白名单同集合）。 */
export const NORMALIZABLE_METHODS: readonly string[] = Object.keys(PATH_SET_KEY).sort();

/** 以定义属性的方式写成员，避免 `__proto__` 之类的键改写原型。 */
function setMember(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** 深拷贝 JSON 值并递归删除 null / undefined 对象成员；-0 归一为 0；拒绝非 JSON 值。 */
function cloneStrippingNulls(value: unknown, depth: number): unknown {
  if (depth > 128) throw new DigestError('nesting too deep');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new DigestError('non-finite number');
    return value === 0 ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => {
      if (item === undefined) throw new DigestError('undefined array element');
      return cloneStrippingNulls(item, depth + 1);
    });
  }
  if (typeof value === 'object' && isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, member] of Object.entries(value)) {
      if (member === null || member === undefined) continue;
      setMember(out, key, cloneStrippingNulls(member, depth + 1));
    }
    return out;
  }
  throw new DigestError(`unsupported JSON value: ${typeof value}`);
}

/** UTF-8 字节序比较（等价于 Unicode 码点序；与 Rust `str::cmp` 一致）。 */
export function compareUtf8(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i) as number;
    const cb = b.codePointAt(j) as number;
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

/** 路径集合：字符串数组 → UTF-8 字节序排序 + 去重。 */
export function normalizePathSet(items: readonly unknown[]): string[] {
  if (!items.every((item): item is string => typeof item === 'string')) throw invalidArgument();
  if (items.some((item) => LONE_SURROGATE.test(item))) throw invalidArgument();
  const sorted = [...items].sort(compareUtf8);
  return sorted.filter((item, index) => index === 0 || item !== sorted[index - 1]);
}

/** 规范化请求意图（与 params_digest.rs::normalize 逐字节同口径）。 */
export function normalize(method: string, params: unknown): Record<string, unknown> {
  if (!Object.hasOwn(PATH_SET_KEY, method)) throw invalidArgument();
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw invalidArgument();
  const fields = M4_FIELDS[method];
  if (fields && Object.keys(params).some((key) => !fields.includes(key))) throw invalidArgument();
  const pathKey = PATH_SET_KEY[method];
  let cloned: Record<string, unknown>;
  try {
    cloned = cloneStrippingNulls(params, 0) as Record<string, unknown>;
  } catch {
    throw invalidArgument();
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(cloned)) {
    if (key === 'auth' || key === 'confirm' || key === pathKey) continue;
    setMember(normalized, key, member);
  }
  if (pathKey !== null) {
    const raw = Object.hasOwn(cloned, pathKey) ? cloned[pathKey] : undefined;
    let items: string[];
    if (raw === undefined) items = [];
    else if (Array.isArray(raw)) items = normalizePathSet(raw);
    else throw invalidArgument();
    setMember(normalized, pathKey, items);
  }
  return normalized;
}

/** params_digest 原始 32 B。 */
export function paramsDigestBytes(method: string, params: unknown): Uint8Array {
  return sha256(utf8(PARAMS_DOMAIN + canonicalize(normalize(method, params))));
}

/** params_digest（小写 hex），即 CONFIRMATION_REQUIRED 的 `params.digest`。 */
export function paramsDigest(method: string, params: unknown): string {
  return toHex(paramsDigestBytes(method, params));
}

// ── paths_digest 与摘要视图截断 ─────────────────────────────────────────────────────

/** pathsDigest：对 {key: 完整路径数组} 的域分隔摘要（challenge.rs::abbreviated）。 */
export function pathsDigest(full: Readonly<Record<string, readonly unknown[]>>): string {
  return toHex(sha256(utf8(PATHS_DOMAIN + canonicalize(full))));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 摘要视图：> 50 条的路径数组截为前 50 条，并以完整数组计算 pathsDigest（与服务端
 * challenge.rs::abbreviated 一致，用于 `confirm.summary` 与 `params.normalized`）。
 */
export function abbreviate(value: unknown): unknown {
  const source = asRecord(value);
  if (!source) return value;
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(source)) setMember(out, key, member);
  const full: Record<string, unknown[]> = {};
  for (const key of ABBREVIATED_PATH_KEYS) {
    const items = out[key];
    if (Array.isArray(items) && items.length > PATHS_SUMMARY_LIMIT) {
      full[key] = [...(items as unknown[])];
      out[key] = items.slice(0, PATHS_SUMMARY_LIMIT);
    }
  }
  if (Object.keys(full).length > 0) setMember(out, 'pathsDigest', pathsDigest(full));
  return out;
}

/**
 * abbreviate 的逆：以分页拉齐的完整路径还原摘要视图，逐条核对前 50 条与 pathsDigest；
 * 任一不符抛 DIGEST_MISMATCH。`full` 只应包含确实被截断的字段。
 */
export function restoreAbbreviated(abbreviated: unknown, full: Readonly<Record<string, readonly string[]>>): unknown {
  const view = asRecord(abbreviated);
  const keys = Object.keys(full);
  if (!view) {
    if (keys.length > 0) throw new DigestError('summary carries no path lists', 'DIGEST_MISMATCH');
    return abbreviated;
  }
  const declared = view.pathsDigest;
  if (keys.length === 0) {
    if (declared !== undefined) throw new DigestError('missing full path lists', 'DIGEST_MISMATCH');
    return abbreviated;
  }
  if (typeof declared !== 'string' || declared !== pathsDigest(full)) {
    throw new DigestError('pathsDigest mismatch', 'DIGEST_MISMATCH');
  }
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(view)) if (key !== 'pathsDigest') setMember(out, key, member);
  for (const key of ABBREVIATED_PATH_KEYS) {
    const list = full[key];
    const shown = view[key];
    if (list === undefined) {
      if (Array.isArray(shown) && shown.length > PATHS_SUMMARY_LIMIT) {
        throw new DigestError(`${key} exceeds the summary limit`, 'DIGEST_MISMATCH');
      }
      continue;
    }
    if (
      list.length <= PATHS_SUMMARY_LIMIT ||
      !Array.isArray(shown) ||
      canonicalize(shown) !== canonicalize(list.slice(0, PATHS_SUMMARY_LIMIT))
    ) {
      throw new DigestError(`${key} does not match the summary`, 'DIGEST_MISMATCH');
    }
    out[key] = [...list];
  }
  for (const key of keys) {
    if (!(ABBREVIATED_PATH_KEYS as readonly string[]).includes(key)) {
      throw new DigestError(`unexpected path list ${key}`, 'DIGEST_MISMATCH');
    }
  }
  return out;
}

// ── confirm gate ───────────────────────────────────────────────────────────────────

/** 确认闸摘要（小写 hex）：对已组装好的 {reason, tier, payload} 对象。 */
export function confirmGateDigest(payload: unknown): string {
  return toHex(sha256(utf8(CONFIRM_GATE_DOMAIN + canonicalize(payload))));
}

/** confirm.digest = SHA-256(confirm_gate ‖ JCS({reason, tier, payload}))（confirm.rs::issue）。 */
export function confirmGateDigestOf(reason: string, tier: ChallengeTier, payload: unknown): string {
  return confirmGateDigest({ reason, tier, payload });
}

// ── WebAuthn challenge ─────────────────────────────────────────────────────────────

export type ChallengeTier = 't2' | 't3';

/** 可能下发 CONFIRMATION_REQUIRED 的方法 → 守卫动作名（guard.rs / router/t2.rs）。 */
export const CHALLENGE_ACTIONS: Readonly<Record<string, string>> = {
  'decision.resolve': 'decision.resolve',
  'merge.apply': 'merge.apply',
  'merge.rollback': 'merge.rollback',
  'worktree.discard': 'worktree.discard',
  'orch.start': 'run.dispatch',
};

/** 挑战里的 action：未登记的方法一律拒绝（不为未知方法签名）。 */
export function challengeAction(method: string): string {
  // Queue batches use the same guard action. CHALLENGE_ACTIONS also enumerates
  // client.ts dispatch methods, which do not yet include the queue API.
  if (method === 'merge.queue.apply') return CHALLENGE_ACTIONS['merge.apply'];
  if (!Object.hasOwn(CHALLENGE_ACTIONS, method)) {
    throw new DigestError(`method ${method} does not take a WebAuthn challenge`, 'INVALID_ARGUMENT');
  }
  return CHALLENGE_ACTIONS[method];
}

/** 部分 T3（服务端下发 confirmCode）为 't3'，其余为 't2'。 */
export function challengeTier(hasConfirmCode: boolean): ChallengeTier {
  return hasConfirmCode ? 't3' : 't2';
}

export interface WebAuthnChallengeInput {
  readonly method: string;
  readonly action: string;
  readonly tier: ChallengeTier;
  readonly confirmDigest: string;
  readonly paramsDigest: string;
  /** 服务端下发的 32 B 单次 nonce（无填充 base64url）。 */
  readonly nonce: string;
  readonly deviceId: string;
  readonly sessionId: string;
  readonly requestId: string;
}

/** 32 B WebAuthn challenge。 */
export function webauthnChallenge(input: WebAuthnChallengeInput): Uint8Array {
  const body = canonicalize({
    method: input.method,
    action: input.action,
    tier: input.tier,
    confirmDigest: input.confirmDigest,
    paramsDigest: input.paramsDigest,
    nonce: input.nonce,
    deviceId: input.deviceId,
    sessionId: input.sessionId,
    requestId: input.requestId,
  });
  return sha256(concatBytes(utf8(WEBAUTHN_DOMAIN), utf8(body)));
}

/** 64 位小写 hex 摘要。 */
export function isHexDigest(value: unknown): value is string {
  return typeof value === 'string' && HEX_DIGEST.test(value);
}

// ── 线上 64 位整数 ─────────────────────────────────────────────────────────────────

/** 线上无符号 64 位字段在 JS 侧的可接受值：非负安全整数（-0 归一为 0）。 */
export function isWireSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 原始 JSON 文本 → 线上 u64 金额（params-digest-v1-budget-wire.json 口径）：
 * `2` / `2.0` / `2e0` / `-0` / `9007199254740991.0` 接受；越过 2^53 − 1、负数、小数、null、字符串一律 null。
 */
export function parseWireSafeInteger(raw: string): number | null {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!isWireSafeInteger(value)) return null;
  return value === 0 ? 0 : value;
}
