// live 运行时（懒块：只由 app/live.ts 经 import('./live-runtime.js') 按需加载，入口包体不含本模块）。
// 装配：KeyStore + DeviceRevocation.attachKeyStore + CompositeDialer（transport/dialers.ts）+ createCcpSessionHooks
// + PathManager（注入 activity；ccp-session 的 onInbound 接 markInbound；isFatal = 撤权 / 本机密钥不可用；
// isTerminalClose = 中继不可重试关闭码）+ CcpClient 全方法（call / callSigned / callWithConfirmation）。
// - 会话建立后：hello → inbox.list 分页快照（gap 或首次）→ inbox.subscribe{afterSeq} → companion.paths 更新候选；
// - inbox.event：ackSeq 推进 afterSeq 并串行持久化到会话票据；改变卡片集合的事件（新 runId、decision.pending /
//   resolved、merge.ready / applied / rolled_back、run.state …）触发单飞合并节流的 inbox.list 快照重拉；
// - companion.paths（Phase 1 R2）：权威候选无条件采纳（含空列表），同步持久化到会话票据，并立即中止已撤下候选的
//   在途拨号、断开其链路（PathManager.refreshCandidates）；paths.changed 重新拉取；
// - 两段式签批：fullPaths 对截断（> 50 条）的路径字段取完整列表——approvedOutOfScopePaths / refs 取自第一段参数，
//   paths 经 merge.preview 分页拉齐；merge.preview 逐页核对 outputsDigest / targetHead / targetState、路径严格按 UTF-8
//   字节序递增（重复或乱序即拒绝，绝不排序去重掩盖）、文件数硬上限；merge.apply 打开 WebAuthn 前另核对 expected* 与预览
//   逐一相等、越界文件集合与 approvedOutOfScopePaths 完全一致，任一不符即拒签；
// - 会话代次（Phase 1 R2）：配对建立、撤权、自吊销、停止时同步递增；await 前后代次不符的结果与错误一律静默丢弃
//   （不发 failed、不路由 IX-3 动作）；进行中的 WebAuthn 系统弹窗经 AbortSignal 随撤权同步中止；
// - 自吊销：确认即封禁常规操作与签署；device.self_revoke 限时 SELF_REVOKE_TIMEOUT_MS，超时照样擦除；
//   擦除等 IndexedDB 事务提交，任一步失败即显式报错；
// - RATE_LIMITED：按 retryAfterMs 对同一方法维持本地冷却（到期前不发请求），撤权 / 停止即清空；
// - SESSION_EXPIRED 静默重握手 = 断开当前链路，由 PathManager 以新 IK 会话 + companion.hello{afterSeq} 重建；
// - 本模块不触碰界面 store：一切状态经 LiveSink 交给 app/live.ts（IX-3 动作路由在那里完成）。
// Phase 1 R3（并发 / 竞态收口）：
// - resume() 入口捕获会话代次，每次 await 之后连同撤权 / 封禁一并复查：期间 stop() / 撤权 / 另一路建连即静默放弃
//   （不写 stopped = false、不发 paired(null)、不建连）；connect() 与配对 confirm() 同口径；
// - 收件箱：全部 inbox.list 全量拉取（建连初始 / 重连 gap / 手动刷新 / inbox.event 重拉）经唯一串行队列 snapshot()：
//   同一时刻至多一个在途，在途期间到达的请求合并为一次尾随拉取（在途成功或失败都照样续发）；每次拉取前递增
//   inboxReqSeq，只有序号仍为最新且代次未变的应答才写入快照——旧分页绝不覆盖更新过的快照；
// - companion.paths：pathsReqSeq 单调递增（跨停止 / 复位有效），过期应答直接丢弃，绝不把已撤下的中继写回内存与票据；
// - 发送前最后一道闸：CcpClient.gate() 在每个请求帧写入通道前同步复查——自吊销封禁或已撤权后，除那一条
//   device.self_revoke 外，任何尚未发出的普通调用 / 第二段提交一律拒发；
// - RATE_LIMITED：冷却按 CcpRpcError.method 登记到出错的那个方法（含 inbox.list / merge.preview / companion.paths），
//   refreshInbox() / previewMerge() 与内部快照拉取同样先查冷却，冷却期内不发请求（到期后补拉一次快照）。
// Phase 1 R4（最终收口）：
// - resume() 等待 KeyStore / 票据期间以拒绝结算、而期间已 stop() / 撤权 / 封禁 / 另一路建连：同样静默放弃（返回
//   'stopped' / 'revoked' / 'connecting'，不抛出），界面层绝不把已停止 / 已清空的界面改写成 error；connect() 解包中继
//   密钥迟到的拒绝同口径；
// - 建连后的 inbox.subscribe 与 companion.paths 不再以首个快照成功为前提：快照失败（由调用方路由 IX-3）之后，只要仍是
//   同一代次、同一条在用会话，照常订阅（每次建连一次）并同步路径——随后补刷成功时当前连接已在接收实时事件；
// - RATE_LIMITED 在快照队列拒绝处同步登记冷却：同一轮紧随其后的尾随批次在 coolDown() 处即被拦下（不发 inbox.list），
//   到期后补拉一次；companion.paths 同样先查冷却，冷却期内被拒的路径同步到期后补拉一次。
// Phase 2（R4 MINOR #12 收口）：
// - 冷却拦截（LiveCooldownError）的快照请求不论首个快照是否已载入（snapshotLoaded）都在到期后补拉一次——首个快照在途时
//   排队的尾随请求不再永久丢失；补拉沿用被拒批次的 gap 口径（显式 gap 优先，未指明时取拉取时会话 hello.gap）；
// - 补拉计时器按 (会话代次, 类别) 登记：同一代次同类至多一个；代次切换（撤权 / 停止 / 新建连）时精确撤销旧计时器，
//   旧代次计时器既不触发、也绝不占位挡住新代次的补拉。
// M3-P01 R3（签署目标的发送前复核）：
// - callWithConfirmation 可带界面层的 guard（签署目标复核，不可处理即同步抛错）：签批在途期间登记到 sendGuards，
//   发送闸对同一会话客户端、同一方法的每个请求帧（第一段与第二段）在写入通道前同步执行——WebAuthn 断言之后、设备签名
//   （signer.sign）在途期间事项转为只读 / 需回电脑 / 弱隔离 / 已处理 / 已退场，第二段同样以 guard 的错误拒发、零字节写出；
//   签批结算（成功 / 失败 / 作废）即撤除登记。

import type { CompanionHelloResult } from '../ccp/bindings/CompanionHelloResult';
import type { ConfirmationRequiredDetail } from '../ccp/bindings/ConfirmationRequiredDetail';
import type { InboxCard } from '../ccp/bindings/InboxCard';
import type { InboxEvent } from '../ccp/bindings/InboxEvent';
import type { MergePreviewParams } from '../ccp/bindings/MergePreviewParams';
import type { MergePreviewResult } from '../ccp/bindings/MergePreviewResult';
import type { PathCandidate } from '../ccp/bindings/PathCandidate';
import type { ServerNotification } from '../ccp/bindings/ServerNotification';
import {
  CcpRpcError,
  type CcpClient,
  type ConfirmableMethod,
  type ConfirmationFactors,
  type ParamsOf,
  type ResultOf,
  type SessionMethod,
  type SignedMethod,
  type UnsignedParams,
} from '../ccp/client';
import { ABBREVIATED_PATH_KEYS, compareUtf8, normalizePathSet, PATHS_SUMMARY_LIMIT } from '../ccp/digest';
import type { CcpErrorAction, RevocationSignal } from '../ccp/errors';
import { fromBase64Url, utf8, wipe } from '../crypto/bytes';
import { DeviceRevocation, KeyStore, KeyStoreError, type SessionTicket } from '../crypto/keys';
import { keyPairFromPrivate } from '../crypto/noise';
import { getPlatform } from '../platform';
import {
  assertConfirmation,
  registerPasskey,
  WebAuthnError,
  type CredentialsApi,
  type PreparedConfirmation,
  type WebAuthnRegistration,
} from '../crypto/webauthn';
import { createCcpSessionHooks, SessionError, type CcpSession } from '../transport/ccp-session';
import { createLiveDialer, isTerminalRelayClose, type LiveDialerOptions } from '../transport/dialers';
import type { FrameLink } from '../transport/link';
import {
  PathManager,
  SILENT_THRESHOLD_MS,
  systemClock,
  transportOf,
  type Clock,
  type Dialer,
  type PathEvent,
  type SessionHooks,
} from '../transport/path-manager';
import type { PairingResult } from './live-pairing';

/** 分页上限（merge.preview / inbox.list）：超过即判服务端异常并拒绝。 */
export const MAX_PAGES = 64;
/** merge.preview 全量文件数硬上限：超过即判服务端异常并拒绝（不截断、不去重）。 */
export const MAX_PREVIEW_FILES = 10_000;
/** device.self_revoke 的独立等待上限：到点即继续本机擦除，绝不永久悬挂。 */
export const SELF_REVOKE_TIMEOUT_MS = 1_500;
/**
 * 会改变收件箱卡片集合的事件类型（arr-kernel companion_outbox.kind）：到达即重拉 inbox.list 快照（事件驱动，零轮询、零定时器）。
 * device.updated 改变的是本设备的授权（可能影响可见事项），一并重拉；verify.result 与 budget.warn 只更新已知运行的摘要，
 * 不改变卡片集合，不重拉（未知 runId 的事件照常按 unknownRun 重拉）。
 */
export const RELIST_KINDS: ReadonlySet<string> = new Set([
  'run.state',
  'decision.pending',
  'decision.resolved',
  'merge.ready',
  'merge.applied',
  'merge.rolled_back',
  'budget.exceeded',
  'device.updated',
]);

export type LiveConnectionUpdate =
  | { readonly phase: 'connecting'; readonly attempt: number }
  | {
      readonly phase: 'connected';
      readonly path: 'direct' | 'relay';
      readonly transport: 'webrtc' | 'wss' | 'relay';
      readonly since: number;
    }
  | { readonly phase: 'closed'; readonly reason: 'stopped' | 'revoked' | 'fatal' };

export type LiveSigningUpdate =
  | { readonly phase: 'requesting'; readonly method: ConfirmableMethod }
  | { readonly phase: 'awaiting-user'; readonly method: ConfirmableMethod; readonly prepared: PreparedConfirmation }
  | { readonly phase: 'done'; readonly method: ConfirmableMethod }
  | { readonly phase: 'refused'; readonly method: ConfirmableMethod; readonly code: string }
  | { readonly phase: 'failed'; readonly method: ConfirmableMethod };

/** 签署目标的发送前复核（界面层提供）：目标已不可在手机上处理即同步抛错，发送闸据此拒发该请求帧。 */
export type LiveSendGuard = () => void;

/** 运行时 → 界面层（app/live.ts）的全部回调。 */
export interface LiveSink {
  connection(update: LiveConnectionUpdate): void;
  /** 已配对（会话票据就绪）或未配对（null）。 */
  paired(info: { readonly deviceId: string } | null): void;
  hello(hello: CompanionHelloResult): void;
  /** 进入 live：清空演示收件箱。 */
  inboxReset(): void;
  inboxSnapshot(cards: readonly InboxCard[], gap: boolean): void;
  inboxEvents(events: readonly InboxEvent[]): void;
  /** IX-3：RPC 错误映射出的界面动作。 */
  errorAction(action: CcpErrorAction): void;
  /** 经认证的撤权信号（或本机自吊销）：擦除已同步开始。 */
  revoked(signal: RevocationSignal): void;
  signing(update: LiveSigningUpdate): void;
}

export interface LiveRuntimeOptions {
  readonly sink: LiveSink;
  /** 构建期 rpId（config.ts）。 */
  readonly rpId: string;
  readonly clientVersion: string;
  readonly features?: readonly string[];
  readonly openKeyStore?: () => Promise<KeyStore>;
  /** 注入拨号器（单测）；缺省按会话票据装配 dialers.ts 的 CompositeDialer。 */
  readonly dialer?: Dialer<FrameLink>;
  readonly dialerOptions?: Omit<LiveDialerOptions, 'relay'>;
  readonly clock?: Clock;
  readonly now?: () => number;
  readonly random?: (bytes: Uint8Array) => Uint8Array;
  readonly credentials?: CredentialsApi;
  readonly handshakeTimeoutMs?: number;
}

/** 候选路径 + 传输类型（中继邮箱 / Tailnet WSS / 局域网 WebRTC）。 */
export interface LivePathCandidate {
  readonly candidate: PathCandidate;
  readonly transport: 'webrtc' | 'wss' | 'relay';
}

export interface LivePairing {
  readonly sas: string;
  confirm(): Promise<PairingResult>;
  abort(): void;
}

export interface LiveRuntime {
  readonly revocation: DeviceRevocation;
  /**
   * 读取会话票据：有则进入 live 并开始连接（已在连接中则立即重试）；没有则报告未配对。等待 KeyStore / 票据期间被
   * stop() 取代返回 'stopped'（被另一路建连取代返回 'connecting'），此时不改动任何状态——读取以拒绝结算时同样如此
   * （不抛出）；只有未被取代的失败才会拒绝。
   */
  resume(): Promise<'unpaired' | 'connecting' | 'revoked' | 'stopped'>;
  /** 扫码配对：返回 SAS；confirm() 成功后自动进入 live。 */
  beginPairing(offerText: string, deviceName: string, signal?: AbortSignal): Promise<LivePairing>;
  stop(): void;
  readonly connected: boolean;
  call<M extends SessionMethod>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  callSigned<M extends SignedMethod>(method: M, params: UnsignedParams<M>): Promise<ResultOf<M>>;
  /**
   * 两段式签批。guard（可选）= 签署目标的发送前复核：本次签批在途期间，同一会话客户端上该方法的每个请求帧写入通道前都经
   * 发送闸同步调用它，抛错即拒发（该请求以此错误拒绝、零字节写出）——覆盖 WebAuthn 之后、设备签名在途时目标转为只读的窗口。
   */
  callWithConfirmation<M extends ConfirmableMethod>(
    method: M,
    params: UnsignedParams<M>,
    authorize?: (prepared: PreparedConfirmation) => Promise<ConfirmationFactors>,
    guard?: LiveSendGuard,
  ): Promise<ResultOf<M>>;
  /**
   * 以已注册的 Passkey 对已核验的挑战取断言（部分 T3 另带 4 位确认码）。signal（界面放弃）与撤权都会中止系统弹窗；
   * 运行环境忽略中止时迟到的断言一律拒绝（WebAuthnError ABORTED）。
   */
  passkeyFactors(prepared: PreparedConfirmation, confirmCode?: string, signal?: AbortSignal): Promise<ConfirmationFactors>;
  refreshInbox(): Promise<void>;
  /** 本机自吊销：立即封禁 → 限时通知网关 → 本机擦除（等事务提交；任一步失败即拒绝）。 */
  selfRevoke(): Promise<void>;
  /**
   * 注册本机 Passkey：只接受 ES256（alg = -7）、userVerification = required（crypto/webauthn.ts 本地强制），
   * 经 device.webauthn_register 上报后才在本机缓存凭据标识（credId / rpId）。
   */
  registerPasskey(displayName: string): Promise<void>;
  /** 当前候选路径与其传输类型（只读副本；设置页「路径链路」展示）。 */
  paths(): readonly LivePathCandidate[];
  /** 合入预览全量分页（mergePreviewAll 同口径）。 */
  previewMerge(params: MergePreviewParams): Promise<MergePreviewResult>;
}

export class LiveError extends Error {
  override readonly name = 'LiveError';
}

/** RATE_LIMITED 后的本地冷却期内再次发起同一方法：不发请求，直接以剩余时长拒绝。 */
export class LiveCooldownError extends Error {
  override readonly name = 'LiveCooldown';
  constructor(readonly retryAfterMs: number) {
    super('rate limited locally');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 设备级致命错：撤权（SessionError.revoked / RPC DEVICE_REVOKED）或本机密钥不可用——重连无意义。 */
export function isFatalSessionError(error: unknown): boolean {
  if (error instanceof SessionError) return error.revoked;
  if (error instanceof KeyStoreError) return true;
  if (error instanceof CcpRpcError) return error.action.kind === 'wipe-keys-and-repair';
  return false;
}

type Caller = Pick<CcpClient, 'call'>;

/**
 * merge.preview 全量分页：恒自不带 cursor 的首页起翻（调用方残留的 cursor 一律剥离），只以 nextCursor === null 判完页；
 * 页间 outputsDigest / targetHead / targetState 必须完全不变；全部文件路径须按 UTF-8 字节序严格递增（重复或乱序即拒绝，
 * 绝不排序去重掩盖）、总数 ≤ MAX_PREVIEW_FILES；游标不得重复，页数 ≤ MAX_PAGES。
 */
export async function mergePreviewAll(client: Caller, params: MergePreviewParams): Promise<MergePreviewResult> {
  const { cursor: _ignored, ...base } = params;
  const seen = new Set<string>();
  let cursor: string | undefined;
  let first: MergePreviewResult | null = null;
  const files: MergePreviewResult['files'] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await client.call('merge.preview', cursor === undefined ? base : { ...base, cursor });
    first ??= result;
    if (
      result.outputsDigest !== first.outputsDigest ||
      result.targetHead !== first.targetHead ||
      result.targetState !== first.targetState
    ) {
      throw new LiveError('merge preview changed while paging');
    }
    for (const file of result.files) {
      if (typeof file.path !== 'string' || file.path === '' || typeof file.inScope !== 'boolean') {
        throw new LiveError('merge preview carries a malformed file');
      }
      const previous = files[files.length - 1];
      if (previous && compareUtf8(previous.path, file.path) >= 0) {
        throw new LiveError('merge preview paths are duplicated or out of order');
      }
      files.push({ path: file.path, inScope: file.inScope });
    }
    if (files.length > MAX_PREVIEW_FILES) throw new LiveError('merge preview exceeds the file limit');
    if (result.nextCursor === null) return { ...first, files, nextCursor: null };
    if (seen.has(result.nextCursor)) throw new LiveError('merge preview cursor repeated');
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new LiveError('merge preview exceeds the page limit');
}

/** merge.apply / merge.preview 共有的定位参数（runId、taskCardId、可选 attempt / targetWorktreeId）。 */
export function previewParamsOf(params: Readonly<Record<string, unknown>>): MergePreviewParams | null {
  if (typeof params.runId !== 'string' || typeof params.taskCardId !== 'string') return null;
  const preview: MergePreviewParams = { runId: params.runId, taskCardId: params.taskCardId };
  if (typeof params.attempt === 'number') preview.attempt = params.attempt;
  if (typeof params.targetWorktreeId === 'string') preview.targetWorktreeId = params.targetWorktreeId;
  return preview;
}

/**
 * merge.apply 打开 WebAuthn 前的强制核对（不符即 PREVIEW_MISMATCH 拒签）：expectedOutputsDigest / expectedTargetHead /
 * expectedTargetState 与拉齐后的预览逐一相等；预览中全部越界文件（inScope = false）与本次获准签署的
 * approvedOutOfScopePaths 集合完全一致（无未授权越界文件，也无重复或多余的授权）。
 */
export function assertMergeMatches(preview: MergePreviewResult, params: Readonly<Record<string, unknown>>): void {
  if (params.expectedOutputsDigest !== preview.outputsDigest) {
    throw new WebAuthnError('PREVIEW_MISMATCH', 'expectedOutputsDigest differs from the merge preview');
  }
  if (params.expectedTargetHead !== preview.targetHead) {
    throw new WebAuthnError('PREVIEW_MISMATCH', 'expectedTargetHead differs from the merge preview');
  }
  if (params.expectedTargetState !== preview.targetState) {
    throw new WebAuthnError('PREVIEW_MISMATCH', 'expectedTargetState differs from the merge preview');
  }
  const approved: unknown = params.approvedOutOfScopePaths;
  const granted = new Set(Array.isArray(approved) ? approved : []);
  const outside = preview.files.filter((file) => !file.inScope).map((file) => file.path);
  if (
    !Array.isArray(approved) ||
    granted.size !== approved.length ||
    outside.length !== granted.size ||
    outside.some((path) => !granted.has(path))
  ) {
    throw new WebAuthnError('PREVIEW_MISMATCH', 'out-of-scope files differ from approvedOutOfScopePaths');
  }
}

/** inbox.list 全量分页（segment = all）。 */
export async function inboxListAll(client: Caller): Promise<InboxCard[]> {
  const cards: InboxCard[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await client.call('inbox.list', cursor === undefined ? { segment: 'all' } : { segment: 'all', cursor });
    cards.push(...result.cards);
    if (result.nextCursor === null) return cards;
    if (seen.has(result.nextCursor)) throw new LiveError('inbox cursor repeated');
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new LiveError('inbox exceeds the page limit');
}

/**
 * CONFIRMATION_REQUIRED 的截断字段 → 完整路径（键只含确实被截断、即完整长度 > 50 的字段）：
 * approvedOutOfScopePaths / refs 取自第一段参数（与服务端参数规范化同口径：UTF-8 字节序排序去重），
 * paths 取自 merge.preview 全量分页（已逐页校验严格递增，原样使用；仅 merge.apply）。还原结果仍须通过 confirm.digest 本地重算。
 */
export async function fullPathsFor(
  client: Caller,
  method: ConfirmableMethod,
  params: Readonly<Record<string, unknown>>,
  detail: ConfirmationRequiredDetail,
  preview?: () => Promise<MergePreviewResult>,
): Promise<Record<string, string[]>> {
  const view = isRecord(detail.confirm.summary) ? detail.confirm.summary : {};
  const out: Record<string, string[]> = {};
  for (const key of ABBREVIATED_PATH_KEYS) {
    const shown = view[key];
    if (!Array.isArray(shown) || shown.length < PATHS_SUMMARY_LIMIT) continue;
    let full: string[] | null = null;
    if (key === 'paths') {
      const request = method === 'merge.apply' ? previewParamsOf(params) : null;
      if (request) {
        const result = await (preview ? preview() : mergePreviewAll(client, request));
        full = result.files.map((file) => file.path);
      }
    } else if (Array.isArray(params[key])) {
      full = normalizePathSet(params[key] as unknown[]);
    }
    if (full && full.length > PATHS_SUMMARY_LIMIT) out[key] = full;
  }
  return out;
}

/**
 * 两份快照请求 gap 口径的合并：任一显式 gap → true；两者都显式非 gap → false；否则 undefined（拉取时取会话 hello.gap）。
 */
export function mergeSnapshotGap(a: boolean | undefined, b: boolean | undefined): boolean | undefined {
  if (a === true || b === true) return true;
  return a === undefined || b === undefined ? undefined : false;
}

function sameCandidates(a: readonly PathCandidate[], b: readonly PathCandidate[]): boolean {
  return a.length === b.length && a.every((candidate, i) => candidate.proto === b[i].proto && candidate.url === b[i].url);
}

export function createLiveRuntime(options: LiveRuntimeOptions): LiveRuntime {
  const { sink } = options;
  const now = options.now ?? (() => Date.now());
  const clock = options.clock ?? systemClock;
  const revocation = new DeviceRevocation(now);
  let keyStorePromise: Promise<KeyStore> | null = null;
  let manager: PathManager<CcpSession, FrameLink> | null = null;
  let ticket: SessionTicket | null = null;
  let candidates: readonly PathCandidate[] = [];
  let cardRuns: ReadonlySet<string> = new Set();
  let subscribed = false;
  let stopped = false;
  let snapshotLoaded = false;
  let persistChain: Promise<void> = Promise.resolve();
  /** 会话代次：配对建立 / 撤权 / 自吊销 / 停止时同步递增；await 前后不符的结果与错误一律静默丢弃。 */
  let gen = 0;
  /** 自吊销已确认：常规操作与签署一律封禁（不等远端应答与本机擦除）。 */
  let sealed = false;
  /** 进行中的 WebAuthn 系统弹窗（撤权 / 自吊销 / 停止时同步中止）。 */
  const ceremonies = new Set<AbortController>();
  /** RATE_LIMITED 的本地冷却：方法 → 可再次发起的时刻（随撤权 / 停止清空）。 */
  const cooldowns = new Map<string, number>();
  /** 已路由过 IX-3 动作的错误（合并后的同一次拉取被多个调用方转发时只路由一次）。 */
  const routed = new WeakSet<object>();
  /** 收件箱快照请求序号：每次 inbox.list 全量拉取前递增，撤权 / 停止时同步递增；只认最新序号的应答。 */
  let inboxReqSeq = 0;
  /** 尚未开始的快照请求（在途拉取结束后合并为一次尾随拉取）；pendingTrailing = 队列非空。 */
  let inboxQueue: { readonly gap?: boolean; resolve(): void; reject(error: unknown): void }[] = [];
  let inboxBusy = false;
  /**
   * 冷却期内被拒（LiveCooldownError）的同步拉取（'inbox' 快照 / 'paths' 候选）的补拉计时器：键 = (会话代次, 类别)，
   * 同一代次同类至多一个；inbox 另记被拒批次合并后的 gap 口径。代次切换时经 disarmRetries() 精确撤销。
   */
  const retryArmed = new Map<string, { readonly at: number; timer: unknown; gap: boolean | undefined }>();
  /** companion.paths 请求序号：单调递增，跨停止 / 复位有效，只认最新一次请求的应答。 */
  let pathsReqSeq = 0;
  /** 在途签批的签署目标复核（M3-P01 R3）：发送闸对同一客户端、同一方法的请求帧逐一同步执行；签批结算即撤除。 */
  const sendGuards = new Set<{ readonly client: CcpClient; readonly method: ConfirmableMethod; readonly check: LiveSendGuard }>();

  /** 撤销全部补拉计时器（代次切换时同步调用）：旧代次的计时器既不再触发，也不再占位挡住新代次的补拉。 */
  const disarmRetries = (): void => {
    for (const armed of retryArmed.values()) clock.clearTimeout(armed.timer);
    retryArmed.clear();
  };

  const invalidate = (): void => {
    gen += 1;
    inboxReqSeq += 1;
    for (const controller of ceremonies) controller.abort();
    ceremonies.clear();
    cooldowns.clear();
    disarmRetries();
  };

  revocation.onImmediate(() => {
    subscribed = false;
    invalidate();
    manager?.stop();
  });

  // M4-M01（浏览器平台两者皆为空操作、不注册任何监听）：
  // - 壳回到前台（platform.lifecycle.onResume）只触发既有 PathManager 重连，afterSeq 补齐随重连照常进行（与 online 同口径）；
  // - UnifiedPush 端点轮换（platform.push.onSubscriptionChange）→ 以新端点重新 push.register（会话签名）；未连接或已
  //   撤权时静默丢弃（用户下次开启推送时重新登记）。
  void getPlatform().then((platform) => {
    platform.lifecycle.onResume(() => {
      if (!sealed && !revocation.revoked) manager?.retryNow();
    });
    platform.push.onSubscriptionChange((subscription) => {
      try {
        requireSession().client.callSigned('push.register', { subscription }).catch(() => undefined);
      } catch {
        // 未连接：不重试、不排队。
      }
    });
  });

  const keyStore = (): Promise<KeyStore> => {
    // M4-M01：IndexedDB 工厂唯一来自 platform.storage.indexedDB()（null 与现状「IndexedDB 不可用」同处理）。
    const open = async (): Promise<KeyStore> =>
      KeyStore.open({ indexedDB: (await getPlatform()).storage.indexedDB() ?? undefined });
    keyStorePromise ??= (options.openKeyStore ?? open)().then(
      (store) => {
        revocation.attachKeyStore(store);
        return store;
      },
      (error: unknown) => {
        keyStorePromise = null;
        throw error;
      },
    );
    return keyStorePromise;
  };

  /**
   * RPC 错误 → IX-3 动作（发起时的代次已失效则丢弃；同一错误只路由一次）；RATE_LIMITED 同时按出错请求的方法
   * （CcpRpcError.method，如两段式中的 merge.preview）登记本地冷却。
   */
  const forward = (error: unknown, at: number): void => {
    if (at !== gen || !(error instanceof CcpRpcError) || routed.has(error)) return;
    routed.add(error);
    limit(error, at);
    sink.errorAction(error.action);
  };

  /** RATE_LIMITED → 按出错请求的方法同步登记本地冷却（发起时的代次已失效则不登记）。 */
  function limit(error: unknown, at: number): void {
    if (at === gen && error instanceof CcpRpcError && error.action.kind === 'backoff') {
      cooldowns.set(error.method, now() + error.action.retryAfterMs);
    }
  }

  /**
   * 冷却期内被拒（LiveCooldownError）的同步拉取：到期后补拉一次。按 (发起代次, 类别) 登记——同一代次同类至多一个计时器
   * （再次被拒只合并 gap 口径）；发起后代次已变化则不登记；计时器到点只撤销自己那一条登记，代次已变化即不执行。
   */
  function retryLater(
    kind: 'inbox' | 'paths',
    error: unknown,
    at: number,
    task: (gap: boolean | undefined) => void,
    gap?: boolean,
  ): void {
    if (!(error instanceof LiveCooldownError) || at !== gen) return;
    const key = `${at}:${kind}`;
    const armed = retryArmed.get(key);
    if (armed) {
      armed.gap = mergeSnapshotGap(armed.gap, gap);
      return;
    }
    const entry: { readonly at: number; timer: unknown; gap: boolean | undefined } = { at, timer: null, gap };
    retryArmed.set(key, entry);
    entry.timer = clock.setTimeout(() => {
      if (retryArmed.get(key) !== entry) return;
      retryArmed.delete(key);
      if (entry.at === gen) task(entry.gap);
    }, error.retryAfterMs);
  }

  const requireSession = (): CcpSession => {
    const session = manager?.session;
    if (!session || revocation.revoked || sealed) throw new LiveError('not connected');
    return session;
  };

  const coolDown = (method: string): void => {
    const until = cooldowns.get(method);
    if (until === undefined) return;
    if (now() < until) throw new LiveCooldownError(until - now());
    cooldowns.delete(method);
  };

  /** 新的 WebAuthn 中止控制器：撤权 / 停止时同步中止；外部 signal（界面放弃）同样转发。 */
  const ceremony = (external?: AbortSignal): AbortController => {
    const controller = new AbortController();
    if (external?.aborted) controller.abort();
    else external?.addEventListener('abort', () => controller.abort(), { once: true });
    ceremonies.add(controller);
    return controller;
  };

  /**
   * Passkey 端口（M4-M01）：注入的替身优先；否则取 platform.credentials（浏览器即 navigator.credentials）。能力不可用时
   * 浏览器沿用 CREDENTIAL_MISSING，壳平台（fail-closed / 本设备无 Passkey 路径）报 PLATFORM_UNAVAILABLE（请在桌面确认）。
   */
  const credentialsApi = async (): Promise<CredentialsApi> => {
    if (options.credentials) return options.credentials;
    const platform = await getPlatform();
    if (platform.capabilities.webauthn.path !== 'none') return platform.credentials;
    throw new WebAuthnError(
      platform.kind === 'browser' ? 'CREDENTIAL_MISSING' : 'PLATFORM_UNAVAILABLE',
      'WebAuthn is unavailable',
    );
  };

  /** 会话票据串行持久化（afterSeq / 候选）；吊销后 KeyStore 拒写，错误静默丢弃。 */
  const persistTicket = (): void => {
    const current = ticket;
    if (!current || revocation.revoked) return;
    const next: SessionTicket = { ...current, afterSeq: manager?.afterSeq ?? current.afterSeq, candidates: [...candidates] };
    ticket = next;
    persistChain = persistChain
      .then(async () => (await keyStore()).storeSessionTicket(next))
      .catch(() => undefined);
  };

  /**
   * 收件箱全量快照的唯一入口（建连初始 / 重连 gap / 手动刷新 / inbox.event 重拉）：请求入队，兑现于「入队之后才开始」
   * 的那次拉取写入快照之时（失败、被更新的请求取代或代次变化即拒绝——绝不在没有写入快照时宣称已刷新）。
   */
  function snapshot(gap?: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      inboxQueue.push({ gap, resolve, reject });
      if (!inboxBusy) void pumpInbox();
    });
  }

  /**
   * 串行拉取：同一时刻至多一个 inbox.list 在途；每轮取走当时排队的全部请求合并为一次拉取，在途期间新到的请求留待
   * 下一轮（尾随）。本轮成功或失败都会继续处理尾随请求；队列为空即停（无自触发，不会无限循环）。
   */
  async function pumpInbox(): Promise<void> {
    inboxBusy = true;
    while (inboxQueue.length > 0) {
      const batch = inboxQueue;
      inboxQueue = [];
      const seq = (inboxReqSeq += 1);
      const at = gen;
      try {
        const session = requireSession();
        coolDown('inbox.list');
        const cards = await inboxListAll(session.client);
        // 只有序号仍为最新、代次未变的应答才可写入：撤权 / 停止之后才到的旧分页一律丢弃。
        if (seq !== inboxReqSeq || at !== gen) throw new LiveError('inbox snapshot superseded');
        snapshotLoaded = true;
        cardRuns = new Set(cards.map((card) => card.runId));
        sink.inboxSnapshot(cards, batch.some((request) => request.gap ?? session.hello.gap));
        for (const request of batch) request.resolve();
      } catch (error) {
        // RATE_LIMITED 在此同步登记冷却：下一轮（尾随批次）的 coolDown() 立即拦下，不等调用方下一微任务的 forward()。
        limit(error, at);
        // 冷却期内不发请求；到期后补拉一次（Phase 2：不论首个快照是否已载入），集合变化事件、手动刷新与首个快照在途时
        // 排队的尾随请求都不会因冷却而永久丢失。补拉沿用本批合并后的 gap 口径。
        const gap = batch.reduce<boolean | undefined>((merged, request) => mergeSnapshotGap(merged, request.gap), false);
        retryLater('inbox', error, at, relist, gap);
        for (const request of batch) request.reject(error);
      }
    }
    inboxBusy = false;
  }

  /**
   * inbox.event 触发的快照重拉（gap = false）与冷却到期后的补拉（沿用被拒批次的 gap 口径），经同一串行队列合并。
   * gap 须显式传入：undefined 表示「取拉取时会话 hello.gap」（与首个快照 / 手动刷新同口径）。
   */
  function relist(gap: boolean | undefined): void {
    const at = gen;
    snapshot(gap).catch((error: unknown) => forward(error, at));
  }

  /** companion.paths 同步（建连 / paths.changed）：失败路由 IX-3；冷却期内被拒（未发请求）则到期后补拉一次。 */
  function syncPaths(): Promise<void> {
    const at = gen;
    return refreshPaths().catch((error: unknown) => {
      retryLater('paths', error, at, () => void syncPaths());
      forward(error, at);
    });
  }

  async function refreshPaths(): Promise<void> {
    const session = requireSession();
    // 冷却期内不发 companion.paths（以 LiveCooldownError 拒绝，不占用请求序号）。
    coolDown('companion.paths');
    const seq = (pathsReqSeq += 1);
    const at = gen;
    const result = await session.client.call('companion.paths', {});
    // 乱序到达的旧应答（之后已发出更新的请求）或代次已变：直接丢弃，绝不覆写较新的候选列表与票据。
    if (seq !== pathsReqSeq || at !== gen) return;
    // 权威列表无条件采纳（含空列表）：持久化后立即中止已撤下候选的拨号与链路，绝不再拨已撤销的旧中继。
    const next = result.candidates.filter((candidate) => transportOf(candidate) !== null);
    if (sameCandidates(next, candidates)) return;
    candidates = next;
    persistTicket();
    manager?.refreshCandidates();
  }

  function onNotification(notification: ServerNotification): void {
    if (notification.method === 'inbox.event') {
      const event = notification.params;
      try {
        manager?.ackSeq(event.seq);
      } catch {
        return;
      }
      sink.inboxEvents([event]);
      persistTicket();
      const unknownRun = event.runId !== undefined && !cardRuns.has(event.runId);
      if (snapshotLoaded && (unknownRun || RELIST_KINDS.has(event.kind))) relist(false);
    } else if (notification.method === 'paths.changed') {
      void syncPaths();
    }
    // session.closing：撤权由 ccp-session 处理；其余原因随后的 close 帧断链，PathManager 重连。
  }

  /**
   * 建连后的同步序列：快照（gap 或首次）→ inbox.subscribe → companion.paths。三步各自路由失败、互不阻断——首个快照失败
   * 之后，只要仍是同一代次、同一条在用会话，照常订阅（每次建连一次）并同步路径；随后补刷成功时当前连接已在接收实时事件。
   */
  async function afterConnected(): Promise<void> {
    const session = manager?.session;
    if (!session) return;
    const at = gen;
    const live = (): boolean => at === gen && manager?.session === session;
    const step = (task: () => Promise<unknown>): Promise<unknown> => task().catch((error: unknown) => forward(error, at));
    sink.hello(session.hello);
    if (session.hello.gap || !snapshotLoaded) await step(snapshot);
    if (!live()) return;
    await step(async () => {
      const subscription = await session.client.call('inbox.subscribe', { afterSeq: manager?.afterSeq ?? 0 });
      if (!live()) return;
      subscribed = true;
      if (subscription.gap) await snapshot();
    });
    if (live()) await syncPaths();
  }

  function onPathEvent(event: PathEvent): void {
    if (event.type !== 'state') return;
    const state = event.state;
    if (state.phase === 'connecting') {
      subscribed = false;
      sink.connection({ phase: 'connecting', attempt: state.attempt });
    } else if (state.phase === 'connected') {
      sink.connection({
        phase: 'connected',
        path: state.path,
        transport: transportOf(state.candidate) ?? 'wss',
        since: state.since,
      });
      void afterConnected();
    } else if (state.phase === 'closed') {
      subscribed = false;
      sink.connection({ phase: 'closed', reason: revocation.revoked ? 'revoked' : stopped ? 'stopped' : 'fatal' });
    }
  }

  async function connect(store: KeyStore, loaded: SessionTicket): Promise<void> {
    if (manager || revocation.revoked || sealed) return;
    let gatewayStatic: Uint8Array;
    try {
      gatewayStatic = fromBase64Url(loaded.gatewayStatic, 32);
    } catch {
      throw new KeyStoreError('session ticket carries an invalid gateway key');
    }
    const at = (gen += 1);
    // 新建连即新代次：上一代次登记的补拉计时器同步撤销（不触发、不占位）。
    disarmRetries();
    // 解包以拒绝结算而期间已被取代：同样静默放弃（不抛出），绝不让旧建连的错误回写已停止 / 已撤权的界面。
    const mailboxKey = await store.loadMailboxKey().catch((error: unknown) => {
      if (at === gen) throw error;
      return null;
    });
    // 解包期间已停止 / 撤权 / 封禁或另一路已建连：迟到的中继密钥立即覆写，不建连、不改动票据与候选。
    if (at !== gen || manager || revocation.revoked || sealed) {
      if (mailboxKey) wipe(mailboxKey);
      return;
    }
    ticket = loaded;
    candidates = (loaded.candidates ?? []).filter((candidate) => transportOf(candidate) !== null);
    if (mailboxKey) revocation.trackSecret(mailboxKey);
    sink.paired({ deviceId: loaded.deviceId });
    sink.inboxReset();
    const dialer =
      options.dialer ??
      createLiveDialer({
        ...options.dialerOptions,
        relay: mailboxKey ? { mailboxKey: () => (revocation.revoked ? null : mailboxKey), now } : undefined,
      });
    let current: PathManager<CcpSession, FrameLink> | null = null;
    const lastInbound = new WeakMap<FrameLink, number>();
    const sessionHooks = createCcpSessionHooks({
      deviceId: loaded.deviceId,
      gatewayStatic,
      staticKeyPair: async () => {
        const privateKey = await store.loadNoiseStatic();
        if (!privateKey) throw new KeyStoreError('device noise key is missing');
        try {
          return keyPairFromPrivate(privateKey);
        } finally {
          wipe(privateKey);
        }
      },
      disposeStaticKey: true,
      clientVersion: options.clientVersion,
      features: options.features,
      signer: store,
      revocation,
      now,
      random: options.random,
      handshakeTimeoutMs: options.handshakeTimeoutMs,
      hooks: {
        onDeviceRevoked: (signal) => sink.revoked(signal),
        // SESSION_EXPIRED：静默重握手——断开当前链路，PathManager 以新 IK 会话 + hello{afterSeq} 重建。
        onSessionExpired: () => current?.session?.link.close(),
      },
      onClient: (client, link) => {
        // 发送前最后一道闸：每个请求帧写入通道前同步复查——自吊销封禁或已撤权后，除那一条限时的 device.self_revoke 外，
        // 已在准备中（签名 / 断言 / 预览之后）但尚未发出的普通调用与第二段提交一律拒发。
        // M3-P01 R3：在途签批登记的签署目标复核同样在此同步执行（同一客户端、同一方法）——设备签名期间目标转为只读，
        // 第二段在写入通道前即被拒发。
        client.gate((method) => {
          if (revocation.revoked || (sealed && method !== 'device.self_revoke')) throw new LiveError('sealed');
          for (const guard of sendGuards) if (guard.client === client && guard.method === method) guard.check();
        });
        client.onNotification(onNotification);
        // 入站新鲜度：记录每条链路最近一次收到加密传输帧的时刻（心跳与静默探测共用的「已证活」判据）。
        link.onFrame((frame) => {
          if (frame.kind === 'noise_transport') lastInbound.set(link, clock.now());
        });
      },
      onInbound: () => current?.markInbound(),
    });
    // 心跳只作空闲兜底（unified-plan §2.3.1）：同一链路在 SILENT_THRESHOLD_MS 内刚收到过入站帧即视为本拍已证活，
    // 不再插发 companion.ping（建连后的 hello 应答与 inbox.list / subscribe / paths 同步序列不被心跳打断）；
    // 静默探测只在连续 SILENT_THRESHOLD_MS 无入站后触发，此时判据必不成立，探测照常真实发出 companion.ping。
    const hooks: SessionHooks<CcpSession, FrameLink> = {
      ...sessionHooks,
      ping: (session) => {
        const at = lastInbound.get(session.link);
        return at !== undefined && clock.now() - at < SILENT_THRESHOLD_MS ? Promise.resolve() : sessionHooks.ping(session);
      },
    };
    current = new PathManager<CcpSession, FrameLink>({
      dialer,
      hooks,
      candidates: () => candidates,
      clock: options.clock,
      activity: { busy: () => subscribed || (current?.session?.client.pendingCount ?? 0) > 0 },
      isFatal: isFatalSessionError,
      isTerminalClose: isTerminalRelayClose,
      onEvent: (event) => {
        // 致命关闭后释放管理器：界面「重新连接」即以同一会话票据新建 PathManager。
        if (event.type === 'state' && event.state.phase === 'closed' && manager === current) manager = null;
        onPathEvent(event);
      },
    });
    manager = current;
    current.ackSeq(loaded.afterSeq);
    current.start();
  }

  async function passkeyFactors(
    prepared: PreparedConfirmation,
    confirmCode?: string,
    signal?: AbortSignal,
  ): Promise<ConfirmationFactors> {
    if (sealed || revocation.revoked) throw new WebAuthnError('ABORTED', 'device is being revoked');
    const at = gen;
    const credentials = await credentialsApi();
    const credential = await (await keyStore()).loadWebAuthnCredential();
    if (at !== gen) throw new WebAuthnError('ABORTED', 'session ended before the passkey prompt');
    if (!credential || credential.rpId !== prepared.rpId) {
      throw new WebAuthnError('CREDENTIAL_MISSING', 'no passkey is registered for this RP ID');
    }
    const controller = ceremony(signal);
    try {
      const webauthn = await assertConfirmation(credentials, prepared, credential.credId, now, controller.signal);
      return confirmCode === undefined ? { webauthn } : { webauthn, confirmCode };
    } finally {
      ceremonies.delete(controller);
    }
  }

  /** 远端应答的独立短期限：到点即以超时拒绝（调用方据此继续本机擦除）。 */
  const withDeadline = <T>(promise: Promise<T>, ms: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const timer = clock.setTimeout(() => reject(new LiveError('timed out')), ms);
      promise.then(
        (value) => {
          clock.clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clock.clearTimeout(timer);
          reject(error);
        },
      );
    });

  return {
    revocation,

    get connected(): boolean {
      return (manager?.session ?? null) !== null && !revocation.revoked && !sealed;
    },

    async resume() {
      if (revocation.revoked || sealed) return 'revoked';
      if (manager) {
        manager.retryNow();
        return 'connecting';
      }
      // 入口捕获会话代次：每次 await 之后连同撤权 / 封禁一并复查。期间 stop()、撤权、自吊销或另一路建连即静默放弃——
      // 绝不写 stopped = false、绝不发 paired(null)（不把已停止 / 已吊销的界面改写成「未配对」）、绝不建连。
      const at = gen;
      const superseded = (): boolean => at !== gen || revocation.revoked || sealed;
      const settled = (): 'revoked' | 'stopped' | 'connecting' =>
        revocation.revoked || sealed ? 'revoked' : stopped ? 'stopped' : 'connecting';
      let store: KeyStore | null = null;
      let loaded: SessionTicket | null = null;
      try {
        store = await keyStore();
        if (!superseded()) loaded = await store.loadSessionTicket();
      } catch (error) {
        // KeyStore / 票据读取以拒绝结算：期间已被取代同样静默放弃（不抛出，界面层据此不写 error）。
        if (!superseded()) throw error;
      }
      if (!store || superseded()) return settled();
      if (!loaded) {
        sink.paired(null);
        return 'unpaired';
      }
      stopped = false;
      await connect(store, loaded);
      // 解包中继密钥期间被 stop() / 撤权取代：如实报告（connect() 已静默放弃）。
      return settled();
    },

    async beginPairing(offerText, deviceName, signal = new AbortController().signal) {
      if (revocation.revoked || sealed) throw new LiveError('device revoked; restart before pairing again');
      const pairing = await import('./live-pairing.js');
      const offer = pairing.parsePairingOffer(offerText, now());
      let store: KeyStore;
      let link: FrameLink;
      try {
        store = await keyStore();
        link = await pairing.dialPairingLink(options.dialer ?? createLiveDialer(options.dialerOptions), offer, signal);
      } catch (error) {
        wipe(offer.psk);
        throw error;
      }
      // signal 一路传入配对握手：任一阶段（含等待本机签名密钥期间）中止都会同步覆写临时秘密并断链。
      const handshake = await pairing.startPairing({ link, offer, keyStore: store, deviceName, signal });
      return {
        sas: handshake.sas,
        abort: () => handshake.abort(),
        async confirm() {
          const at = gen;
          const result = await handshake.confirm();
          // 等待电脑确认期间已停止 / 撤权 / 自吊销：票据已落盘但不再建连（下次 resume() 照常恢复）。
          if (at === gen && !revocation.revoked && !sealed) {
            stopped = false;
            await connect(store, result.ticket);
          }
          return result;
        },
      };
    },

    stop() {
      stopped = true;
      subscribed = false;
      invalidate();
      manager?.stop();
      manager = null;
    },

    // async：未连接（LiveError）、本地冷却（LiveCooldownError）等前置失败一律以 Promise 拒绝，绝不在调用点同步抛出。
    async call(method, params) {
      const session = requireSession();
      coolDown(method);
      const at = gen;
      return session.client.call(method, params).catch((error: unknown) => {
        forward(error, at);
        throw error;
      });
    },

    async callSigned(method, params) {
      const session = requireSession();
      coolDown(method);
      const at = gen;
      return session.client.callSigned(method, params).catch((error: unknown) => {
        forward(error, at);
        throw error;
      });
    },

    async callWithConfirmation(method, params, authorize, guard) {
      const session = requireSession();
      coolDown(method);
      const at = gen;
      const live = (): boolean => at === gen && !sealed && !revocation.revoked;
      const raw = params as Record<string, unknown>;
      // 同一次签批只拉齐一次预览：截断路径还原与 merge.apply 核对共用（分页异常一律按「未能完整拉齐」拒签）。
      let preview: Promise<MergePreviewResult> | null = null;
      const previewOnce = (): Promise<MergePreviewResult> => {
        const request = previewParamsOf(raw);
        if (!request) return Promise.reject(new WebAuthnError('PREVIEW_MISMATCH', 'merge preview parameters are missing'));
        // merge.preview 冷却期内不发请求（以 LiveCooldownError 结束本次签批，绝不打开 WebAuthn）。
        preview ??= Promise.resolve()
          .then(() => {
            coolDown('merge.preview');
            return mergePreviewAll(session.client, request);
          })
          .catch((error: unknown) => {
            throw error instanceof LiveError ? new WebAuthnError('PAGINATION_REQUIRED', error.message) : error;
          });
        return preview;
      };
      sink.signing({ phase: 'requesting', method });
      // 签署目标复核登记到发送闸（本次签批在途期间有效，finally 撤除）：每个同方法请求帧写入前同步执行，抛错即拒发。
      const guarded = guard ? { client: session.client, method, check: guard } : null;
      if (guarded) sendGuards.add(guarded);
      try {
        const result = await session.client.callWithConfirmation(method, params, {
          rpId: options.rpId,
          fullPaths: (detail) => fullPathsFor(session.client, method, raw, detail, previewOnce),
          authorize: async (prepared) => {
            if (method === 'merge.apply') assertMergeMatches(await previewOnce(), raw);
            if (!live()) throw new WebAuthnError('ABORTED', 'session ended before signing');
            sink.signing({ phase: 'awaiting-user', method, prepared });
            return (authorize ?? ((p: PreparedConfirmation) => passkeyFactors(p)))(prepared);
          },
        });
        if (live()) sink.signing({ phase: 'done', method });
        return result;
      } catch (error) {
        // 撤权 / 自吊销 / 停止之后才结算的签批：静默丢弃（不发 failed、不路由 IX-3 动作）。
        if (live()) {
          sink.signing(
            error instanceof WebAuthnError ? { phase: 'refused', method, code: error.code } : { phase: 'failed', method },
          );
          forward(error, at);
        }
        throw error;
      } finally {
        if (guarded) sendGuards.delete(guarded);
      }
    },

    passkeyFactors,

    // 手动刷新与其余快照来源共用同一串行队列（冷却期内由队列以 LiveCooldownError 拒绝，不发请求）。
    refreshInbox: () => {
      const at = gen;
      return snapshot().catch((error: unknown) => {
        forward(error, at);
        throw error;
      });
    },

    async selfRevoke() {
      // 确认即同步封禁：此后常规操作、签署与系统弹窗一律拒绝，不等远端应答。
      sealed = true;
      subscribed = false;
      invalidate();
      const session = manager?.session ?? null;
      if (session && !revocation.revoked) {
        // 尽力通知网关，但最多等 SELF_REVOKE_TIMEOUT_MS：离线、拒绝或超时都照样在本机擦除。
        await withDeadline(session.client.callSigned('device.self_revoke', {}), SELF_REVOKE_TIMEOUT_MS).catch(
          () => undefined,
        );
      }
      // 确保 KeyStore 已接入擦除路径（持久步骤随 revoke() 等事务提交）；打不开即无法确认擦除。
      const attached = await keyStore().then(
        () => true,
        () => false,
      );
      const signal: RevocationSignal = { source: 'self-revoke', revokedAt: null };
      const report = await revocation.revoke(signal);
      sink.revoked(signal);
      if (!attached || report.failures > 0) throw new LiveError('local key wipe did not complete');
    },

    async registerPasskey(displayName) {
      const session = requireSession();
      const deviceId = ticket?.deviceId;
      if (!deviceId) throw new LiveError('not paired');
      const at = gen;
      const credentials = await credentialsApi();
      const random = options.random ?? ((bytes: Uint8Array) => globalThis.crypto.getRandomValues(bytes));
      const controller = ceremony();
      let registration: WebAuthnRegistration;
      try {
        registration = await registerPasskey(
          credentials,
          {
            rpId: options.rpId,
            rpName: 'Kordox',
            userId: utf8(deviceId).slice(0, 64),
            userName: deviceId,
            userDisplayName: displayName || deviceId,
            challenge: random(new Uint8Array(32)),
          },
          controller.signal,
        );
      } finally {
        ceremonies.delete(controller);
      }
      if (at !== gen) throw new WebAuthnError('ABORTED', 'session ended during passkey registration');
      try {
        await session.client.callSigned('device.webauthn_register', registration);
      } catch (error) {
        forward(error, at);
        throw error;
      }
      if (at !== gen) throw new WebAuthnError('ABORTED', 'session ended during passkey registration');
      await (await keyStore()).storeWebAuthnCredential({ credId: registration.credId, rpId: options.rpId });
    },

    paths: () =>
      candidates.flatMap((candidate) => {
        const transport = transportOf(candidate);
        return transport ? [{ candidate: { proto: candidate.proto, url: candidate.url }, transport }] : [];
      }),

    async previewMerge(params) {
      const session = requireSession();
      coolDown('merge.preview');
      const at = gen;
      return mergePreviewAll(session.client, params).catch((error: unknown) => {
        forward(error, at);
        throw error;
      });
    },
  };
}
