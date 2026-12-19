// WebAuthn（Passkey）注册与断言的本地构造：
// - 注册：pubKeyCredParams 只给 alg = -7（ES256），userVerification: 'required'，residentKey: 'preferred'；
//   取 getPublicKey() 的 SPKI 并严格校验为 91 B P-256 未压缩点；getPublicKeyAlgorithm() ≠ -7 本地拒绝；
// - 断言：challenge 为 32 B（由 ccp/digest.ts 的 webauthnChallenge 计算），userVerification: 'required'；
// - 两段式（所见即所签）：prepareConfirmation 对 CONFIRMATION_REQUIRED 的 detail 做本地重算——
//   params.digest（第二段参数 ∖ {auth, confirm} 经 normalize）、params.normalized 摘要视图、
//   confirm.digest（SHA-256(confirm_gate ‖ JCS({reason, tier, payload}))，截断视图须以完整路径还原）、
//   webauthn.rpId = 构建期 rpId、webauthn.expiresAt 为安全整数且未过期、nonce 为 32 B；
//   tier = confirmCode ? 't3' : 't2'，action 经 challengeAction 映射（orch.start → run.dispatch）；
//   任一不符即拒签（不调用 navigator.credentials.get、不发第二段）；
// - 本模块不发任何网络请求，只返回可直接放入 CCP 线类型的 base64url 字段。

import type { ConfirmationRequiredDetail } from '../ccp/bindings/ConfirmationRequiredDetail';
import type { ConfirmGate } from '../ccp/bindings/ConfirmGate';
import type { DeviceWebauthnRegisterParams } from '../ccp/bindings/DeviceWebauthnRegisterParams';
import type { WebAuthnAssertion } from '../ccp/bindings/WebAuthnAssertion';
import {
  abbreviate,
  challengeAction,
  challengeTier,
  confirmGateDigestOf,
  DigestError,
  isHexDigest,
  normalize,
  paramsDigest,
  restoreAbbreviated,
  webauthnChallenge,
  type ChallengeTier,
} from '../ccp/digest';
import { equalBytes, fromBase64Url, fromHex, toArrayBuffer, toBase64Url } from './bytes';
import { canonicalize } from './jcs';

export const COSE_ALG_ES256 = -7;
export const P256_SPKI_LENGTH = 91;
/** id-ecPublicKey + prime256v1 的 26 B DER 前缀；其后为 0x04 ‖ X(32) ‖ Y(32)。 */
export const P256_SPKI_PREFIX: Uint8Array = fromHex('3059301306072a8648ce3d020106082a8648ce3d030107034200');
/** 部分 T3 的确认码位数（ConfirmCodeChallenge.length）。 */
export const CONFIRM_CODE_LENGTH = 4;
/** authenticatorData：rpIdHash(32) ‖ flags(1) ‖ signCount(4)；flags 的 UP = 0x01、UV = 0x04。 */
const AUTH_DATA_MIN_LENGTH = 37;
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;

export type WebAuthnErrorCode =
  | 'WEBAUTHN_ALG_UNSUPPORTED'
  | 'SPKI_UNSUPPORTED'
  | 'CHALLENGE_INVALID'
  | 'CHALLENGE_EXPIRED'
  | 'RP_ID_MISMATCH'
  | 'DIGEST_MISMATCH'
  | 'PAGINATION_REQUIRED'
  | 'CONFIRM_CODE_INVALID'
  | 'USER_NOT_VERIFIED'
  | 'CREDENTIAL_MISSING'
  | 'RESPONSE_INVALID'
  /** merge.apply：待签参数与拉齐后的合入预览不一致（摘要 / 目标提交 / 目标状态 / 越界文件集合）。 */
  | 'PREVIEW_MISMATCH'
  /** 撤权、自吊销或用户放弃时中止了进行中的系统弹窗（或运行环境忽略中止后迟到的结果）。 */
  | 'ABORTED'
  /** 壳平台的 Passkey 能力不可用（platform.capabilities.webauthn.path = 'none'）：T2 / T3 须在桌面确认。 */
  | 'PLATFORM_UNAVAILABLE';

export class WebAuthnError extends Error {
  override readonly name = 'WebAuthnError';
  constructor(
    readonly code: WebAuthnErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** 只接受 91 B 的 id-ecPublicKey + prime256v1 未压缩点 SPKI。 */
export function isP256Spki(spki: Uint8Array): boolean {
  return (
    spki.length === P256_SPKI_LENGTH &&
    equalBytes(spki.subarray(0, P256_SPKI_PREFIX.length), P256_SPKI_PREFIX) &&
    spki[P256_SPKI_PREFIX.length] === 0x04
  );
}

export interface RegistrationInput {
  readonly rpId: string;
  readonly rpName: string;
  readonly userId: Uint8Array;
  readonly userName: string;
  readonly userDisplayName: string;
  readonly challenge: Uint8Array;
  readonly timeoutMs?: number;
}

export function buildRegistrationOptions(input: RegistrationInput): PublicKeyCredentialCreationOptions {
  if (input.challenge.length < 16) {
    throw new WebAuthnError('CHALLENGE_INVALID', 'registration challenge must be at least 16 bytes');
  }
  return {
    rp: { id: input.rpId, name: input.rpName },
    user: {
      id: toArrayBuffer(input.userId),
      name: input.userName,
      displayName: input.userDisplayName,
    },
    challenge: toArrayBuffer(input.challenge),
    pubKeyCredParams: [{ type: 'public-key', alg: COSE_ALG_ES256 }],
    authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
    attestation: 'none',
    timeout: input.timeoutMs ?? 120_000,
  };
}

/** 断言选项：challenge 必须恰为 32 B；allowCredentials 只含已注册凭据。 */
export function buildAssertionOptions(input: {
  readonly rpId: string;
  readonly challenge: Uint8Array;
  readonly credId: string;
  readonly timeoutMs?: number;
}): PublicKeyCredentialRequestOptions {
  if (input.challenge.length !== 32) {
    throw new WebAuthnError('CHALLENGE_INVALID', 'assertion challenge must be 32 bytes');
  }
  return {
    rpId: input.rpId,
    challenge: toArrayBuffer(input.challenge),
    allowCredentials: [{ type: 'public-key', id: toArrayBuffer(fromBase64Url(input.credId)) }],
    userVerification: 'required',
    timeout: input.timeoutMs ?? 120_000,
  };
}

/** navigator.credentials 的最小子集（便于注入模拟实现）。 */
export interface CredentialsApi {
  create(options: CredentialCreationOptions): Promise<Credential | null>;
  get(options: CredentialRequestOptions): Promise<Credential | null>;
}

interface AttestationLike {
  getPublicKey(): ArrayBuffer | null;
  getPublicKeyAlgorithm(): number;
  getTransports?(): string[];
}

interface AssertionLike {
  authenticatorData: ArrayBuffer;
  clientDataJSON: ArrayBuffer;
  signature: ArrayBuffer;
}

interface PublicKeyCredentialLike {
  rawId: ArrayBuffer;
  response: unknown;
}

function asPublicKeyCredential(credential: Credential | null): PublicKeyCredentialLike {
  if (!credential) throw new WebAuthnError('CREDENTIAL_MISSING', 'no credential returned');
  const candidate = credential as unknown as Partial<PublicKeyCredentialLike>;
  if (!(candidate.rawId instanceof ArrayBuffer) || typeof candidate.response !== 'object') {
    throw new WebAuthnError('RESPONSE_INVALID', 'not a public-key credential');
  }
  return candidate as PublicKeyCredentialLike;
}

export type WebAuthnRegistration = Omit<DeviceWebauthnRegisterParams, 'auth'>;

/**
 * 校验注册结果：alg ≠ -7 → WEBAUTHN_ALG_UNSUPPORTED；SPKI 不是 91 B P-256 → SPKI_UNSUPPORTED。
 * 返回值直接作为 device.webauthn_register 的业务字段（auth 由 ccp/client.ts 补齐）。
 */
export function parseRegistration(credential: Credential | null): WebAuthnRegistration {
  const cred = asPublicKeyCredential(credential);
  const response = cred.response as Partial<AttestationLike>;
  if (typeof response.getPublicKeyAlgorithm !== 'function' || typeof response.getPublicKey !== 'function') {
    throw new WebAuthnError('RESPONSE_INVALID', 'attestation response lacks public key accessors');
  }
  const alg = response.getPublicKeyAlgorithm();
  if (alg !== COSE_ALG_ES256) {
    throw new WebAuthnError('WEBAUTHN_ALG_UNSUPPORTED', `unsupported COSE algorithm ${alg}`);
  }
  const spkiBuffer = response.getPublicKey();
  const spki = spkiBuffer ? new Uint8Array(spkiBuffer) : new Uint8Array(0);
  if (!isP256Spki(spki)) throw new WebAuthnError('SPKI_UNSUPPORTED', 'public key is not a P-256 SPKI');
  const transports = typeof response.getTransports === 'function' ? response.getTransports() : [];
  return {
    credId: toBase64Url(new Uint8Array(cred.rawId)),
    publicKeySpki: toBase64Url(spki),
    alg,
    transports: [...transports].sort(),
  };
}

/**
 * 中止守卫：signal 已中止即拒绝。系统弹窗前后各查一次——运行环境不支持或忽略 AbortSignal 时，
 * 迟到的注册 / 断言结果同样被拒绝，绝不回写到已撤权的会话。
 */
function ensureNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new WebAuthnError('ABORTED', 'the WebAuthn ceremony was aborted');
}

export async function registerPasskey(
  credentials: CredentialsApi,
  input: RegistrationInput,
  signal?: AbortSignal,
): Promise<WebAuthnRegistration> {
  ensureNotAborted(signal);
  const publicKey = buildRegistrationOptions(input);
  const credential = await credentials.create(signal ? { publicKey, signal } : { publicKey });
  ensureNotAborted(signal);
  return parseRegistration(credential);
}

/** 断言结果 → 线类型 WebAuthnAssertion（nonce 为服务端下发的 32 B 单次值，原样回传）。 */
export function parseAssertion(credential: Credential | null, nonce: string): WebAuthnAssertion {
  const cred = asPublicKeyCredential(credential);
  const response = cred.response as Partial<AssertionLike>;
  if (
    !(response.authenticatorData instanceof ArrayBuffer) ||
    !(response.clientDataJSON instanceof ArrayBuffer) ||
    !(response.signature instanceof ArrayBuffer)
  ) {
    throw new WebAuthnError('RESPONSE_INVALID', 'assertion response is incomplete');
  }
  fromBase64Url(nonce, 32);
  return {
    credId: toBase64Url(new Uint8Array(cred.rawId)),
    nonce,
    authenticatorData: toBase64Url(new Uint8Array(response.authenticatorData)),
    clientDataJSON: toBase64Url(new Uint8Array(response.clientDataJSON)),
    signature: toBase64Url(new Uint8Array(response.signature)),
  };
}

export async function assertPasskey(
  credentials: CredentialsApi,
  input: { readonly rpId: string; readonly challenge: Uint8Array; readonly credId: string; readonly nonce: string },
  signal?: AbortSignal,
): Promise<WebAuthnAssertion> {
  ensureNotAborted(signal);
  const publicKey = buildAssertionOptions(input);
  const credential = await credentials.get(signal ? { publicKey, signal } : { publicKey });
  ensureNotAborted(signal);
  return parseAssertion(credential, input.nonce);
}

// ── 两段式确认（所见即所签） ─────────────────────────────────────────────────────────

/** authenticatorData 必须同时置 UP 与 UV（userVerification: 'required' 的本地兜底，绝不降级）。 */
export function assertUserVerified(authenticatorData: Uint8Array): void {
  if (authenticatorData.length < AUTH_DATA_MIN_LENGTH) {
    throw new WebAuthnError('RESPONSE_INVALID', 'authenticatorData is too short');
  }
  const flags = authenticatorData[32];
  if ((flags & FLAG_USER_PRESENT) === 0 || (flags & FLAG_USER_VERIFIED) === 0) {
    throw new WebAuthnError('USER_NOT_VERIFIED', 'authenticator did not verify the user');
  }
}

export interface ConfirmationInput {
  readonly method: string;
  /** 第一段原样参数（不含 auth；含 confirm 也会被替换）。 */
  readonly params: Readonly<Record<string, unknown>>;
  readonly detail: ConfirmationRequiredDetail;
  /** 第一段使用的 requestId；第二段必须原样复用。 */
  readonly requestId: string;
  readonly deviceId: string;
  /** 16 B 会话 ID 的小写 hex。 */
  readonly sessionIdHex: string;
  /** 构建期 rpId（VITE_COMPANION_RP_ID）。 */
  readonly rpId: string;
  /** 当前时刻（unix ms）。 */
  readonly now: number;
  /** 摘要视图被截断（> 50 条）时，经分页拉齐的完整路径（键 ∈ approvedOutOfScopePaths / paths / refs）。 */
  readonly fullPaths?: Readonly<Record<string, readonly string[]>>;
}

export interface PreparedConfirmation {
  readonly method: string;
  readonly action: string;
  readonly tier: ChallengeTier;
  readonly requestId: string;
  readonly confirm: ConfirmGate;
  readonly paramsDigest: string;
  readonly nonce: string;
  readonly expiresAt: number;
  readonly rpId: string;
  /** 32 B navigator.credentials.get challenge。 */
  readonly challenge: Uint8Array;
  /** 部分 T3：第二段须另带 auth.confirmCode（4 位数字）。 */
  readonly needsConfirmCode: boolean;
  /**
   * 网关下发的摘要视图原文（confirm.summary；> 50 条路径时为截断视图 {count, head, pathsDigest}）。
   * 只读深冻结副本，仅供展示对照。
   */
  readonly summary: unknown;
  /**
   * 经本地 confirm.digest 重算核验的完整载荷（截断视图已以分页完整路径还原）：所见即所签界面（M7Sign）
   * 直接展示本字段，含 resolvedAttempt / shadowRef 等网关生成字段。只读深冻结副本。
   */
  readonly payload: unknown;
  /** 经本地重算逐字节核验的规范化参数视图（params.normalized）。只读深冻结副本。 */
  readonly normalized: unknown;
  /** 第二段业务参数 = 第一段原样 + confirm{reason, digest}（auth 由客户端签名时补齐）。只读深冻结副本。 */
  readonly secondStageParams: Readonly<Record<string, unknown>>;
}

function mismatch(message: string): WebAuthnError {
  return new WebAuthnError('DIGEST_MISMATCH', message);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const member of Object.values(value)) deepFreeze(member);
    Object.freeze(value);
  }
  return value;
}

/**
 * JSON 值深拷贝后深冻结：authorize() 回调拿到的展示内容与第二段参数既不能被回调改写，
 * 也不与调用方传入的参数对象共享引用（不冻结调用方自己的对象）。
 */
function frozenJson<T>(value: T): T {
  if (value === undefined) return value;
  return deepFreeze(JSON.parse(JSON.stringify(value)) as T);
}

function withoutAuthAndConfirm(params: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (key === 'auth' || key === 'confirm') continue;
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * 第二段前的全部本地核对与挑战组装；任一不符抛 WebAuthnError（调用方据此拒签并丢弃本次挑战）。
 * 绝不在此处重试、降级或复用旧 nonce。
 */
export function prepareConfirmation(input: ConfirmationInput): PreparedConfirmation {
  const { detail } = input;
  const challengeInfo = detail.webauthn;
  if (!challengeInfo) throw new WebAuthnError('CHALLENGE_INVALID', 'confirmation carries no WebAuthn challenge');
  if (!Number.isSafeInteger(challengeInfo.expiresAt) || challengeInfo.expiresAt < 0) {
    throw new WebAuthnError('CHALLENGE_INVALID', 'expiresAt must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(input.now) || input.now >= challengeInfo.expiresAt) {
    throw new WebAuthnError('CHALLENGE_EXPIRED', 'WebAuthn challenge has expired');
  }
  if (challengeInfo.rpId !== input.rpId) throw new WebAuthnError('RP_ID_MISMATCH', 'unexpected WebAuthn RP ID');
  try {
    fromBase64Url(challengeInfo.nonce, 32);
  } catch {
    throw new WebAuthnError('CHALLENGE_INVALID', 'nonce must be 32 bytes of unpadded base64url');
  }
  if (detail.confirmCode !== undefined && detail.confirmCode.length !== CONFIRM_CODE_LENGTH) {
    throw new WebAuthnError('CHALLENGE_INVALID', 'confirmation code must have 4 digits');
  }
  const confirm = detail.confirm;
  if (typeof confirm.reason !== 'string' || confirm.reason.length === 0 || !isHexDigest(confirm.digest)) {
    throw new WebAuthnError('CHALLENGE_INVALID', 'malformed confirmation summary');
  }
  if (!isHexDigest(detail.params.digest)) throw new WebAuthnError('CHALLENGE_INVALID', 'malformed params digest');

  let action: string;
  try {
    action = challengeAction(input.method);
  } catch {
    throw new WebAuthnError('CHALLENGE_INVALID', `method ${input.method} does not take a WebAuthn challenge`);
  }
  const tier = challengeTier(detail.confirmCode !== undefined);
  const gate: ConfirmGate = { reason: confirm.reason, digest: confirm.digest };
  const secondStageParams: Record<string, unknown> = { ...withoutAuthAndConfirm(input.params), confirm: gate };

  // ① params.digest 与 params.normalized：对即将提交的第二段参数本地重算。
  let localParamsDigest: string;
  let localNormalized: string;
  try {
    localParamsDigest = paramsDigest(input.method, secondStageParams);
    localNormalized = canonicalize(abbreviate(normalize(input.method, secondStageParams)));
  } catch {
    throw mismatch('parameters cannot be normalized');
  }
  if (localParamsDigest !== detail.params.digest) throw mismatch('params digest mismatch');
  let shownNormalized: string;
  try {
    shownNormalized = canonicalize(detail.params.normalized);
  } catch {
    throw mismatch('normalized view is not canonical JSON');
  }
  if (shownNormalized !== localNormalized) throw mismatch('normalized view differs from the submitted parameters');

  // ② confirm.digest：摘要视图（截断时以完整路径还原）在 {reason, tier, payload} 上重算。
  const summary = confirm.summary as unknown;
  const truncated =
    typeof summary === 'object' && summary !== null && !Array.isArray(summary) && 'pathsDigest' in summary;
  if (truncated && !input.fullPaths) {
    throw new WebAuthnError('PAGINATION_REQUIRED', 'full path lists are required before signing');
  }
  let payload: unknown;
  try {
    payload = restoreAbbreviated(summary, truncated ? (input.fullPaths ?? {}) : {});
  } catch (error) {
    throw mismatch(error instanceof DigestError ? error.message : 'summary cannot be restored');
  }
  let localConfirmDigest: string;
  try {
    localConfirmDigest = confirmGateDigestOf(confirm.reason, tier, payload);
  } catch {
    throw mismatch('summary is not canonical JSON');
  }
  if (localConfirmDigest !== confirm.digest) throw mismatch('confirm digest mismatch');

  const challenge = webauthnChallenge({
    method: input.method,
    action,
    tier,
    confirmDigest: confirm.digest,
    paramsDigest: localParamsDigest,
    nonce: challengeInfo.nonce,
    deviceId: input.deviceId,
    sessionId: input.sessionIdHex,
    requestId: input.requestId,
  });
  // R2：authorize() 拿到的是只读视图——摘要原文、经核验的完整载荷、规范化参数与第二段参数均为深冻结副本。
  return Object.freeze({
    method: input.method,
    action,
    tier,
    requestId: input.requestId,
    confirm: Object.freeze({ ...gate }),
    paramsDigest: localParamsDigest,
    nonce: challengeInfo.nonce,
    expiresAt: challengeInfo.expiresAt,
    rpId: challengeInfo.rpId,
    challenge,
    needsConfirmCode: detail.confirmCode !== undefined,
    summary: frozenJson(summary),
    payload: frozenJson(payload),
    normalized: frozenJson(detail.params.normalized as unknown),
    secondStageParams: frozenJson(secondStageParams),
  });
}

/** 4 位数字确认码（部分 T3）；非数字或位数不符一律拒绝。 */
export function assertConfirmCode(code: string | undefined): string {
  if (code === undefined || !/^\d{4}$/.test(code)) {
    throw new WebAuthnError('CONFIRM_CODE_INVALID', 'confirmation code must be 4 digits');
  }
  return code;
}

/**
 * 对已核对的挑战取断言：challenge / rpId / nonce 均取自 prepared；返回前校验 UV 与 nonce 原样回传。
 * `now` 给出时再次检查有效期（用户在系统弹窗中停留过久即丢弃）。
 */
export async function assertConfirmation(
  credentials: CredentialsApi,
  prepared: PreparedConfirmation,
  credId: string,
  now?: () => number,
  signal?: AbortSignal,
): Promise<WebAuthnAssertion> {
  const assertion = await assertPasskey(
    credentials,
    { rpId: prepared.rpId, challenge: prepared.challenge, credId, nonce: prepared.nonce },
    signal,
  );
  assertUserVerified(fromBase64Url(assertion.authenticatorData));
  if (now && now() >= prepared.expiresAt) {
    throw new WebAuthnError('CHALLENGE_EXPIRED', 'WebAuthn challenge expired during the assertion');
  }
  return assertion;
}
