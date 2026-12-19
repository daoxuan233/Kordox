// CCP JSON-RPC 2.0 客户端骨架（Noise 传输明文之上的一层）。
// - 只发送单个请求对象：禁止 batch；入站消息首个非空白字节为 `[` 视为协议违规；
// - 请求 id 为 ≤ 64 字符字符串；鉴权信封 requestId 为 1..128 字符、跨端唯一；
// - T1+ 方法经 RequestSigner 组装 auth = {requestId, ts, sig, webauthn?, confirmCode?}，
//   sig = 设备 P-256 对 request_message 的 IEEE-P1363 签名（无填充 base64url）；
// - bindings 中 64 位 number 字段收发前以 Number.isSafeInteger 校验（可空字段先判 null），u64 / u32 字段另须 ≥ 0；
// - 错误经 ./errors.ts 的 mapCcpError 映射为界面动作（IX-3），撤权 / 会话过期 / 限流动作同步回调
//   CcpErrorHooks；session.closing{reason: DEVICE_REVOKED} 通知同样触发撤权钩子；
// - 两段式（T2 / 部分 T3）：callWithConfirmation 以同一 requestId 先发第一段，收到 CONFIRMATION_REQUIRED
//   后经 crypto/webauthn.ts 的 prepareConfirmation 本地重算并组装挑战（只读视图含已核验的摘要原文、
//   还原后的完整载荷与 params.normalized），取得断言并本地强制 UP + UV、nonce、有效期后才发第二段；
//   第二段再次 CONFIRMATION_REQUIRED 原样抛给调用方（绝不自动重签）；
// - 发送闸（Phase 1 R3）：gate(check) 登记的检查在每个请求帧写入通道前同步执行，抛错即拒发（live 运行时据此在
//   自吊销封禁 / 撤权后拦下已在准备中、尚未发出的普通调用与第二段提交）。
// 明文通道 RpcChannel 由 transport/ccp-session.ts（Noise IK 传输之上）或 fake-transport.ts（单测）提供。

import type { AuthEnvelope } from './bindings/AuthEnvelope';
import type { CompanionHelloParams } from './bindings/CompanionHelloParams';
import type { CompanionHelloResult } from './bindings/CompanionHelloResult';
import type { CompanionPathsParams } from './bindings/CompanionPathsParams';
import type { CompanionPathsResult } from './bindings/CompanionPathsResult';
import type { CompanionPingParams } from './bindings/CompanionPingParams';
import type { CompanionPingResult } from './bindings/CompanionPingResult';
import type { ConfirmationRequiredDetail } from './bindings/ConfirmationRequiredDetail';
import type { DecisionResolveParams } from './bindings/DecisionResolveParams';
import type { DecisionResolveResult } from './bindings/DecisionResolveResult';
import type { DeviceSelfRevokeParams } from './bindings/DeviceSelfRevokeParams';
import type { DeviceSelfRevokeResult } from './bindings/DeviceSelfRevokeResult';
import type { DeviceWebauthnRegisterParams } from './bindings/DeviceWebauthnRegisterParams';
import type { DeviceWebauthnRegisterResult } from './bindings/DeviceWebauthnRegisterResult';
import type { EvidenceGetParams } from './bindings/EvidenceGetParams';
import type { EvidenceGetResult } from './bindings/EvidenceGetResult';
import type { InboxListParams } from './bindings/InboxListParams';
import type { InboxListResult } from './bindings/InboxListResult';
import type { InboxSubscribeParams } from './bindings/InboxSubscribeParams';
import type { InboxSubscribeResult } from './bindings/InboxSubscribeResult';
import type { JsonRpcError } from './bindings/JsonRpcError';
import type { JsonRpcRequest } from './bindings/JsonRpcRequest';
import type { MemoryCandidateResolveParams } from './bindings/MemoryCandidateResolveParams';
import type { MemoryCandidateResolveResult } from './bindings/MemoryCandidateResolveResult';
import type { MemoryCandidatesListParams } from './bindings/MemoryCandidatesListParams';
import type { MemoryCandidatesListResult } from './bindings/MemoryCandidatesListResult';
import type { MergeApplyParams } from './bindings/MergeApplyParams';
import type { MergeApplyResult } from './bindings/MergeApplyResult';
import type { MergePreviewParams } from './bindings/MergePreviewParams';
import type { MergePreviewResult } from './bindings/MergePreviewResult';
import type { MergeQueueApplyParams } from './bindings/MergeQueueApplyParams';
import type { MergeQueueApplyResult } from './bindings/MergeQueueApplyResult';
import type { MergeQueueGetParams } from './bindings/MergeQueueGetParams';
import type { MergeQueueGetResult } from './bindings/MergeQueueGetResult';
import type { MergeRollbackParams } from './bindings/MergeRollbackParams';
import type { MergeRollbackResult } from './bindings/MergeRollbackResult';
import type { OrchStartParams } from './bindings/OrchStartParams';
import type { OrchStartResult } from './bindings/OrchStartResult';
import type { ProjectFilesSearchParams } from './bindings/ProjectFilesSearchParams';
import type { ProjectFilesSearchResult } from './bindings/ProjectFilesSearchResult';
import type { ProjectListParams } from './bindings/ProjectListParams';
import type { ProjectListResult } from './bindings/ProjectListResult';
import type { PushRegisterParams } from './bindings/PushRegisterParams';
import type { PushRegisterResult } from './bindings/PushRegisterResult';
import type { RaceReportGetParams } from './bindings/RaceReportGetParams';
import type { RaceReportGetResult } from './bindings/RaceReportGetResult';
import type { RunStartParams } from './bindings/RunStartParams';
import type { RunStartResult } from './bindings/RunStartResult';
import type { RunStopParams } from './bindings/RunStopParams';
import type { RunStopResult } from './bindings/RunStopResult';
import type { ServerNotification } from './bindings/ServerNotification';
import type { SessionListParams } from './bindings/SessionListParams';
import type { SessionListResult } from './bindings/SessionListResult';
import type { WebAuthnAssertion } from './bindings/WebAuthnAssertion';
import type { WorktreeDiscardParams } from './bindings/WorktreeDiscardParams';
import type { WorktreeDiscardResult } from './bindings/WorktreeDiscardResult';
import { fromBase64Url, toBase64Url, toHex, utf8 } from '../crypto/bytes';
import type { RequestSigner } from '../crypto/keys';
import {
  assertConfirmCode,
  assertUserVerified,
  prepareConfirmation,
  WebAuthnError,
  type PreparedConfirmation,
} from '../crypto/webauthn';
import { CHALLENGE_ACTIONS, requestMessage } from './digest';
import {
  dispatchErrorAction,
  isRevocationReason,
  mapCcpError,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  type CcpErrorAction,
  type CcpErrorHooks,
} from './errors';

/** 方法表：23 个业务方法（M2 的 18 个 + M4 的 5 个）+ 2 个辅助方法 → [Params, Result]（线类型全部取自 bindings）。 */
export interface CcpMethodMap {
  'companion.hello': [CompanionHelloParams, CompanionHelloResult];
  'companion.paths': [CompanionPathsParams, CompanionPathsResult];
  'inbox.list': [InboxListParams, InboxListResult];
  'inbox.subscribe': [InboxSubscribeParams, InboxSubscribeResult];
  'evidence.get': [EvidenceGetParams, EvidenceGetResult];
  'merge.preview': [MergePreviewParams, MergePreviewResult];
  'project.list': [ProjectListParams, ProjectListResult];
  'project.files.search': [ProjectFilesSearchParams, ProjectFilesSearchResult];
  'session.list': [SessionListParams, SessionListResult];
  'run.start': [RunStartParams, RunStartResult];
  'orch.start': [OrchStartParams, OrchStartResult];
  'run.stop': [RunStopParams, RunStopResult];
  'decision.resolve': [DecisionResolveParams, DecisionResolveResult];
  'merge.apply': [MergeApplyParams, MergeApplyResult];
  'merge.rollback': [MergeRollbackParams, MergeRollbackResult];
  'worktree.discard': [WorktreeDiscardParams, WorktreeDiscardResult];
  'push.register': [PushRegisterParams, PushRegisterResult];
  'device.self_revoke': [DeviceSelfRevokeParams, DeviceSelfRevokeResult];
  'merge.queue.get': [MergeQueueGetParams, MergeQueueGetResult];
  'merge.queue.apply': [MergeQueueApplyParams, MergeQueueApplyResult];
  'race.report.get': [RaceReportGetParams, RaceReportGetResult];
  'memory.candidates.list': [MemoryCandidatesListParams, MemoryCandidatesListResult];
  'memory.candidate.resolve': [MemoryCandidateResolveParams, MemoryCandidateResolveResult];
  'companion.ping': [CompanionPingParams, CompanionPingResult];
  'device.webauthn_register': [DeviceWebauthnRegisterParams, DeviceWebauthnRegisterResult];
}

export type CcpMethod = keyof CcpMethodMap;
export type ParamsOf<M extends CcpMethod> = CcpMethodMap[M][0];
export type ResultOf<M extends CcpMethod> = CcpMethodMap[M][1];

/** 23 个业务方法（unified-plan §2.3.3 的 18 个 + M4 的 merge.queue.* / race.report.get / memory.candidate*）。 */
export const BUSINESS_METHODS = [
  'companion.hello',
  'companion.paths',
  'inbox.list',
  'inbox.subscribe',
  'evidence.get',
  'merge.preview',
  'project.list',
  'project.files.search',
  'session.list',
  'run.start',
  'orch.start',
  'run.stop',
  'decision.resolve',
  'merge.apply',
  'merge.rollback',
  'worktree.discard',
  'push.register',
  'device.self_revoke',
  'merge.queue.get',
  'merge.queue.apply',
  'race.report.get',
  'memory.candidates.list',
  'memory.candidate.resolve',
] as const satisfies readonly CcpMethod[];
/** 2 个辅助方法。 */
export const AUXILIARY_METHODS = ['companion.ping', 'device.webauthn_register'] as const satisfies readonly CcpMethod[];
/** 全部 25 个方法（与 CcpMethodMap 键集合一致，单测断言）。 */
export const CCP_METHODS: readonly CcpMethod[] = [...BUSINESS_METHODS, ...AUXILIARY_METHODS];

/**
 * 可能进入两段式确认（WebAuthn 挑战）的方法。merge.queue.apply 的守卫动作与 merge.apply 相同（digest.ts 的
 * challengeAction 已映射为 'merge.apply'），因此不在 CHALLENGE_ACTIONS 的键集合中，单独追加。
 */
export type ConfirmableMethod =
  | 'decision.resolve'
  | 'merge.apply'
  | 'merge.rollback'
  | 'worktree.discard'
  | 'orch.start'
  | 'merge.queue.apply';
export const CONFIRMABLE_METHODS: readonly ConfirmableMethod[] = [
  ...(Object.keys(CHALLENGE_ACTIONS) as ConfirmableMethod[]),
  'merge.queue.apply',
];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** 需要鉴权信封（T1 及以上）的方法：其 Params 含 auth 字段。 */
export type SignedMethod = {
  [M in CcpMethod]: ParamsOf<M> extends { auth: AuthEnvelope } ? M : never;
}[CcpMethod];
export type SessionMethod = Exclude<CcpMethod, SignedMethod>;
export type UnsignedParams<M extends SignedMethod> = DistributiveOmit<ParamsOf<M>, 'auth'>;

export const SIGNED_METHODS: readonly SignedMethod[] = [
  'run.start',
  'orch.start',
  'run.stop',
  'decision.resolve',
  'merge.apply',
  'merge.rollback',
  'worktree.discard',
  'push.register',
  'device.self_revoke',
  'device.webauthn_register',
  'merge.queue.apply',
  'memory.candidate.resolve',
];

export const MAX_RPC_ID_LENGTH = 64;
export const MAX_REQUEST_ID_LENGTH = 128;
/** 单响应上限 60 KiB（大载荷由服务端分页）。 */
export const MAX_RESPONSE_BYTES = 60 * 1024;

/**
 * 线上以 JSON number 承载的 64 位整数字段（与 arr-ccp 的 #[ts(type = "number")] 标注同批）。
 * 收发前一律要求 Number.isSafeInteger；可空字段的 null 直接通过。
 */
export const INT64_FIELDS: ReadonlySet<string> = new Set([
  'ts',
  'seq',
  'afterSeq',
  'maxSeq',
  'serverTime',
  'epoch',
  'maxBudgetTokens',
  'maxTaskBudgetTokens',
  'newMaxTokens',
  'attempt',
  'retryAfterMs',
  'currentRev',
  'expectedRev',
  'resolvedAt',
  'revokedAt',
  'updatedAt',
  'expiresAt',
]);
/**
 * 其中 arr-ccp 声明为 u64 / u32 的字段（methods.rs / error.rs）：除安全整数外还须 ≥ 0；
 * attempt 为 u32，另须 ≤ 2^32 − 1。ts / serverTime / revokedAt / resolvedAt / updatedAt / expiresAt 为 i64，不在此列。
 */
export const UNSIGNED_INT64_FIELDS: ReadonlySet<string> = new Set([
  'seq',
  'afterSeq',
  'maxSeq',
  'epoch',
  'maxBudgetTokens',
  'maxTaskBudgetTokens',
  'newMaxTokens',
  'attempt',
  'retryAfterMs',
  'currentRev',
  'expectedRev',
]);
const U32_FIELDS: ReadonlySet<string> = new Set(['attempt']);
const U32_MAX = 0xffff_ffff;
/** 不透明载荷（摘要原文、规范化参数）：内部键名不属线类型字段，不做 64 位校验。 */
const OPAQUE_FIELDS: ReadonlySet<string> = new Set(['summary', 'normalized']);

export class CcpClientError extends Error {
  override readonly name = 'CcpClientError';
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class CcpRpcError extends Error {
  override readonly name = 'CcpRpcError';
  readonly action: CcpErrorAction;
  constructor(
    readonly method: string,
    readonly error: JsonRpcError,
  ) {
    super(`${method}: ${error.message}`);
    this.action = mapCcpError(error);
  }
}

/** 遍历 JSON 值，校验 64 位字段为安全整数；违规返回字段路径。 */
export function findUnsafeInteger(value: unknown, path = '$'): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findUnsafeInteger(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  for (const [name, member] of Object.entries(value as Record<string, unknown>)) {
    if (OPAQUE_FIELDS.has(name)) continue;
    const memberPath = `${path}.${name}`;
    if (INT64_FIELDS.has(name)) {
      if (member === null || member === undefined) continue;
      if (typeof member !== 'number' || !Number.isSafeInteger(member)) return memberPath;
      if (UNSIGNED_INT64_FIELDS.has(name) && member < 0) return memberPath;
      if (U32_FIELDS.has(name) && member > U32_MAX) return memberPath;
      continue;
    }
    const hit = findUnsafeInteger(member, memberPath);
    if (hit) return hit;
  }
  return null;
}

/** 明文 JSON 消息通道（其下为 Noise 传输与 CCP 帧；W1 由 fake-transport 实现）。 */
export interface RpcChannel {
  send(message: string): void;
  onMessage(listener: (message: string) => void): () => void;
  onClose(listener: (reason: string) => void): () => void;
}

export interface SessionContext {
  /** 16 B 会话 ID（来自 IK handshake_hash 的 HKDF）。 */
  readonly sessionId: Uint8Array;
  readonly deviceId: string;
}

export interface CcpClientOptions {
  readonly channel: RpcChannel;
  readonly signer?: RequestSigner;
  readonly now?: () => number;
  readonly random?: (bytes: Uint8Array) => Uint8Array;
  /** 撤权 / 会话过期 / 限流的副作用钩子（擦除密钥、静默重握手、退避）。 */
  readonly hooks?: CcpErrorHooks;
}

export interface SignedCallExtras {
  readonly requestId?: string;
  readonly webauthn?: WebAuthnAssertion;
  readonly confirmCode?: string;
}

/** 第二段因子：WebAuthn 断言（nonce = 挑战 nonce）与部分 T3 的 4 位确认码。 */
export interface ConfirmationFactors {
  readonly webauthn: WebAuthnAssertion;
  readonly confirmCode?: string;
}

export interface ConfirmationOptions {
  /** 构建期 rpId；与 detail.webauthn.rpId 不等即拒签。 */
  readonly rpId: string;
  /** 截断摘要（> 50 条路径）时按 merge.preview 分页拉齐的完整路径；未截断时不调用。 */
  readonly fullPaths?: (
    detail: ConfirmationRequiredDetail,
  ) => Promise<Readonly<Record<string, readonly string[]>>>;
  /** 渲染所见即所签并取得断言（navigator.credentials.get）；抛错即放弃第二段。 */
  readonly authorize: (prepared: PreparedConfirmation) => Promise<ConfirmationFactors>;
}

interface Pending {
  readonly method: string;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
}

type NotificationListener = (notification: ServerNotification) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 第二段因子的本地兜底核验：断言形状完整，且 authenticatorData 同时置 UP 与 UV。 */
function assertFactorsVerified(factors: ConfirmationFactors): void {
  const assertion: unknown = isRecord(factors) ? factors.webauthn : undefined;
  if (!isRecord(assertion) || typeof assertion.authenticatorData !== 'string' || typeof assertion.nonce !== 'string') {
    throw new WebAuthnError('RESPONSE_INVALID', 'authorize() returned no WebAuthn assertion');
  }
  let authenticatorData: Uint8Array;
  try {
    authenticatorData = fromBase64Url(assertion.authenticatorData);
  } catch {
    throw new WebAuthnError('RESPONSE_INVALID', 'authenticatorData is not unpadded base64url');
  }
  assertUserVerified(authenticatorData);
}

export class CcpClient {
  private readonly channel: RpcChannel;
  private readonly signer: RequestSigner | null;
  private readonly now: () => number;
  private readonly random: (bytes: Uint8Array) => Uint8Array;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<NotificationListener>();
  private readonly protocolErrors = new Set<(error: CcpClientError) => void>();
  private readonly idPrefix: string;
  private readonly hooks: CcpErrorHooks;
  private session: SessionContext | null = null;
  private counter = 0;
  private closed = false;
  private sendGate: ((method: CcpMethod) => void) | null = null;
  private readonly detach: (() => void)[];

  constructor(options: CcpClientOptions) {
    this.channel = options.channel;
    this.signer = options.signer ?? null;
    this.hooks = options.hooks ?? {};
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? ((bytes) => globalThis.crypto.getRandomValues(bytes));
    this.idPrefix = toHex(this.random(new Uint8Array(4)));
    this.detach = [
      this.channel.onMessage((message) => this.receive(message)),
      this.channel.onClose((reason) => this.shutdown(reason)),
    ];
  }

  /** IK 握手完成后设置会话上下文（签名消息绑定 sessionId / deviceId）。 */
  setSession(session: SessionContext | null): void {
    if (session && session.sessionId.length !== 16) {
      throw new CcpClientError(RPC_INVALID_PARAMS, 'sessionId must be 16 bytes');
    }
    this.session = session;
  }

  onNotification(listener: NotificationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onProtocolError(listener: (error: CcpClientError) => void): () => void {
    this.protocolErrors.add(listener);
    return () => this.protocolErrors.delete(listener);
  }

  /**
   * 发送前最后一道闸（Phase 1 R3）：每个请求帧写入通道之前同步调用（签名、断言、预览等异步准备全部完成之后，
   * 与真正发送之间再无 await）；抛错即拒发——该请求以此错误拒绝，不分配请求 id、不写入任何字节。null 撤除。
   */
  gate(check: ((method: CcpMethod) => void) | null): void {
    this.sendGate = check;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private nextId(): string {
    this.counter += 1;
    const id = `${this.idPrefix}-${this.counter.toString(36)}`;
    if (id.length > MAX_RPC_ID_LENGTH) throw new CcpClientError(RPC_INVALID_REQUEST, 'request id too long');
    return id;
  }

  /** 新的跨端唯一 requestId：16 B 随机数的无填充 base64url（22 字符）。 */
  newRequestId(): string {
    return toBase64Url(this.random(new Uint8Array(16)));
  }

  /** T0 会话内方法（无鉴权信封）。 */
  call<M extends SessionMethod>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    return this.send(method, params as Record<string, unknown>) as Promise<ResultOf<M>>;
  }

  /** T1+ 方法：组装鉴权信封后发送（同一 requestId 重发第二段时传入 extras.requestId）。 */
  async callSigned<M extends SignedMethod>(
    method: M,
    params: UnsignedParams<M>,
    extras: SignedCallExtras = {},
  ): Promise<ResultOf<M>> {
    const auth = await this.buildAuth(method, params as Record<string, unknown>, extras);
    const full = { ...(params as Record<string, unknown>), auth };
    return this.send(method, full) as Promise<ResultOf<M>>;
  }

  /**
   * 两段式调用：第一段不带 webauthn / confirm；收到 CONFIRMATION_REQUIRED 后本地核对（prepareConfirmation），
   * 经 authorize 取得断言，再以同一 requestId 发第二段（第一段参数原样 + confirm{reason, digest}）。
   * 任一核对失败即抛 WebAuthnError 且不发第二段；第二段的任何错误（含再次 CONFIRMATION_REQUIRED）原样抛出。
   */
  async callWithConfirmation<M extends ConfirmableMethod>(
    method: M,
    params: UnsignedParams<M>,
    options: ConfirmationOptions,
  ): Promise<ResultOf<M>> {
    const requestId = this.newRequestId();
    const firstStage = { ...(params as Record<string, unknown>) };
    delete firstStage.confirm;
    let detail: ConfirmationRequiredDetail;
    try {
      return await this.callSigned(method, firstStage as UnsignedParams<M>, { requestId });
    } catch (error) {
      if (!(error instanceof CcpRpcError) || error.action.kind !== 'confirmation-required') throw error;
      detail = error.action.detail;
    }
    const session = this.session;
    if (!session) throw new CcpClientError(RPC_INVALID_REQUEST, 'no active session');
    const truncated = isRecord(detail.confirm.summary) && 'pathsDigest' in detail.confirm.summary;
    const fullPaths = truncated && options.fullPaths ? await options.fullPaths(detail) : undefined;
    const prepared = prepareConfirmation({
      method,
      params: firstStage,
      detail,
      requestId,
      deviceId: session.deviceId,
      sessionIdHex: toHex(session.sessionId),
      rpId: options.rpId,
      now: this.now(),
      fullPaths,
    });
    const factors = await options.authorize(prepared);
    if (this.closed || this.session !== session) {
      throw new CcpClientError(RPC_INVALID_REQUEST, 'session changed during confirmation');
    }
    // R2：不论 authorize 回调如何取得断言，第二段发出前一律在本地强制 UP + UV（UV = 0 绝不发第二段）。
    assertFactorsVerified(factors);
    if (factors.webauthn.nonce !== prepared.nonce) {
      throw new WebAuthnError('CHALLENGE_INVALID', 'assertion is bound to a different nonce');
    }
    if (this.now() >= prepared.expiresAt) {
      throw new WebAuthnError('CHALLENGE_EXPIRED', 'WebAuthn challenge expired before submission');
    }
    const confirmCode = prepared.needsConfirmCode ? assertConfirmCode(factors.confirmCode) : undefined;
    return this.callSigned(method, prepared.secondStageParams as UnsignedParams<M>, {
      requestId,
      webauthn: factors.webauthn,
      confirmCode,
    });
  }

  /** 鉴权信封：sig 覆盖 request_message(method, params∖{auth}, requestId, sessionId, deviceId, ts)。 */
  async buildAuth(
    method: SignedMethod,
    params: Readonly<Record<string, unknown>>,
    extras: SignedCallExtras = {},
  ): Promise<AuthEnvelope> {
    if (!this.signer) throw new CcpClientError(RPC_INVALID_REQUEST, 'no device signer configured');
    if (!this.session) throw new CcpClientError(RPC_INVALID_REQUEST, 'no active session');
    const requestId = extras.requestId ?? this.newRequestId();
    if (requestId.length < 1 || requestId.length > MAX_REQUEST_ID_LENGTH) {
      throw new CcpClientError(RPC_INVALID_PARAMS, 'requestId must be 1..128 characters');
    }
    const ts = this.now();
    const message = requestMessage({
      method,
      params,
      requestId,
      sessionIdHex: toHex(this.session.sessionId),
      deviceId: this.session.deviceId,
      ts,
    });
    const signature = await this.signer.sign(message);
    if (signature.length !== 64) {
      throw new CcpClientError(RPC_INVALID_PARAMS, 'device signature must be IEEE-P1363 r||s (64 bytes)');
    }
    const auth: AuthEnvelope = { requestId, ts, sig: toBase64Url(signature) };
    if (extras.webauthn) auth.webauthn = extras.webauthn;
    if (extras.confirmCode !== undefined) auth.confirmCode = extras.confirmCode;
    return auth;
  }

  private send(method: CcpMethod, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new CcpClientError(RPC_INVALID_REQUEST, 'channel closed'));
    if (!isRecord(params)) {
      return Promise.reject(new CcpClientError(RPC_INVALID_PARAMS, 'params must be a JSON object'));
    }
    const unsafe = findUnsafeInteger(params, '$.params');
    if (unsafe) {
      return Promise.reject(new CcpClientError(RPC_INVALID_PARAMS, `unsafe integer at ${unsafe}`));
    }
    try {
      this.sendGate?.(method);
    } catch (error) {
      return Promise.reject(error);
    }
    const id = this.nextId();
    const request: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
    const text = JSON.stringify(request);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try {
        this.channel.send(text);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private protocolError(message: string): void {
    const error = new CcpClientError(RPC_INVALID_REQUEST, message);
    for (const listener of this.protocolErrors) listener(error);
  }

  private receive(message: string): void {
    if (/^\s*\[/.test(message)) {
      this.protocolError('batch messages are not allowed');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      this.protocolError('message is not valid JSON');
      return;
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== '2.0') {
      this.protocolError('not a JSON-RPC 2.0 object');
      return;
    }
    if (typeof parsed.method === 'string' && !('id' in parsed)) {
      this.dispatchNotification(parsed);
      return;
    }
    const id = parsed.id;
    if (typeof id !== 'string' || id.length > MAX_RPC_ID_LENGTH) {
      this.protocolError('response id must be a string of at most 64 characters');
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      this.protocolError(`unexpected response id ${id}`);
      return;
    }
    this.pending.delete(id);
    if (utf8(message).length > MAX_RESPONSE_BYTES) {
      pending.reject(new CcpClientError(RPC_INVALID_REQUEST, 'response exceeds 60 KiB'));
      return;
    }
    if ('error' in parsed && isRecord(parsed.error)) {
      const error = parsed.error;
      if (typeof error.code !== 'number' || typeof error.message !== 'string') {
        pending.reject(new CcpClientError(RPC_INVALID_REQUEST, 'malformed error object'));
        return;
      }
      const unsafe = findUnsafeInteger(error.data, '$.error.data');
      if (unsafe) {
        pending.reject(new CcpClientError(RPC_INVALID_PARAMS, `unsafe integer at ${unsafe}`));
        return;
      }
      const rpcError = new CcpRpcError(pending.method, error as unknown as JsonRpcError);
      // 钩子先于拒绝执行：撤权擦除在调用方的 catch 运行之前就已同步开始。
      this.runHook(() => dispatchErrorAction(rpcError.action, this.hooks));
      pending.reject(rpcError);
      return;
    }
    if (!('result' in parsed)) {
      pending.reject(new CcpClientError(RPC_INVALID_REQUEST, 'response has neither result nor error'));
      return;
    }
    const unsafe = findUnsafeInteger(parsed.result, '$.result');
    if (unsafe) {
      pending.reject(new CcpClientError(RPC_INVALID_PARAMS, `unsafe integer at ${unsafe}`));
      return;
    }
    pending.resolve(parsed.result);
  }

  private dispatchNotification(message: Record<string, unknown>): void {
    const method = message.method;
    if (method !== 'inbox.event' && method !== 'paths.changed' && method !== 'session.closing') {
      this.protocolError(`unknown notification ${String(method)}`);
      return;
    }
    if (!isRecord(message.params)) {
      this.protocolError('notification params must be an object');
      return;
    }
    const unsafe = findUnsafeInteger(message.params, '$.params');
    if (unsafe) {
      this.protocolError(`unsafe integer at ${unsafe}`);
      return;
    }
    const notification = message as unknown as ServerNotification;
    if (notification.method === 'session.closing' && isRevocationReason(notification.params.reason)) {
      this.runHook(() => this.hooks.onDeviceRevoked?.({ source: 'session-closing', revokedAt: null }));
    }
    for (const listener of this.listeners) listener(notification);
  }

  /** 钩子异常不得打断协议处理（擦除步骤自身另有失败计数）。 */
  private runHook(hook: () => unknown): void {
    try {
      hook();
    } catch (error) {
      console.error('companion hook failed', error);
    }
  }

  private shutdown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      pending.reject(new CcpClientError(RPC_INVALID_REQUEST, `channel closed: ${reason}`));
    }
  }

  close(): void {
    this.shutdown('client closed');
    for (const detach of this.detach) detach();
  }
}
