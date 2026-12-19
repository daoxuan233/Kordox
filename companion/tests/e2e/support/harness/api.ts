// 页内驱动（harness.js）的对外接口类型：entry.ts 实现，Node 侧经 page.evaluate 调用（全部入参 / 出参均可 JSON 序列化）。
// 驱动只使用已配对设备在本源 IndexedDB 中的合法密钥与 CDP 虚拟认证器，经真实 Tailnet WSS + Noise IK 建立新的外层会话；
// 不含任何生产旁路，也不进入产品构建。

export interface PathCandidateView {
  readonly proto: string;
  readonly url: string;
}

export interface TicketView {
  readonly deviceId: string;
  readonly afterSeq: number;
  readonly candidates: readonly PathCandidateView[];
}

export interface RpcErrorView {
  readonly code: number;
  readonly message: string;
  readonly data?: { readonly code?: string; readonly detail?: unknown } & Record<string, unknown>;
}

export interface LocalErrorView {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
}

export type Outcome =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly rpc?: RpcErrorView; readonly local?: LocalErrorView };

export interface OpenOptions {
  /** 拨号的 Tailnet WSS 端点；缺省取会话票据中的首个直连候选。 */
  readonly candidateUrl?: string;
  /** 外层信封 ts 相对本机时钟的偏移（网关时钟被推进后按当下网关时钟签名）。 */
  readonly clockOffsetMs?: number;
  /** true：使用 cacheKeys() 预先取到内存中的设备密钥（本机擦除之后仍可发起，用于「吊销后首个 T1 必拒」）。 */
  readonly cached?: boolean;
}

export interface SessionView {
  readonly id: string;
  readonly sessionIdHex: string;
  readonly hello: unknown;
}

/** 本外层会话经真实传输收到的 inbox.event 推送（线上 InboxEvent 原样；runId 缺省记为 null）。 */
export interface InboxEventView {
  readonly seq: number;
  readonly kind: string;
  readonly projectId: string;
  readonly runId: string | null;
  readonly summary: unknown;
}

export interface FirstStageView {
  readonly requestId: string;
  readonly outcome: Outcome;
  /** CONFIRMATION_REQUIRED 的 detail 原文（第一段未要求确认时为 null）。 */
  readonly detail: unknown;
}

export interface PreparedView {
  readonly key: string;
  readonly method: string;
  readonly requestId: string;
  readonly nonce: string;
  readonly expiresAt: number;
  readonly rpId: string;
  readonly tier: string;
  readonly needsConfirmCode: boolean;
  /** 本地重算的 params.digest（与 detail.params.digest 逐字节相等才会走到这里）。 */
  readonly paramsDigest: string;
  readonly serverParamsDigest: string;
  readonly confirmDigest: string;
  readonly secondStageParams: Record<string, unknown>;
  /** 截断视图经分页拉齐后的完整路径条数（键 → 条数）。 */
  readonly fullPathCounts: Readonly<Record<string, number>>;
}

export interface AssertOptions {
  /** 缺省 'required'（与生产口径一致）；'discouraged' 用于构造 UV = 0 的真实断言以测服务端拒绝分支。 */
  readonly userVerification?: 'required' | 'discouraged';
  /** 缺省为挑战的 rpId；覆写用于错 RP ID 负例。 */
  readonly rpId?: string;
}

export type AssertionView =
  | {
      readonly ok: true;
      readonly assertion: Record<string, string>;
      /** authenticatorData flags 中的 UV 位。 */
      readonly userVerified: boolean;
      readonly signCount: number;
    }
  | { readonly ok: false; readonly local: LocalErrorView };

export interface SecondStageOptions {
  /** 缺省复用 prepared.requestId（原绑定）；传入即以新 requestId 组装全新外层信封。 */
  readonly requestId?: string;
  readonly confirmCode?: string;
  /** 覆写第二段参数（摘要变化负例）。 */
  readonly paramsOverride?: Record<string, unknown>;
}

export interface HarnessApi {
  ticket(): Promise<TicketView | null>;
  recordIds(): Promise<string[]>;
  cacheKeys(): Promise<void>;
  open(options?: OpenOptions): Promise<SessionView>;
  setClockOffset(id: string, offsetMs: number): void;
  newRequestId(id: string): string;
  call(id: string, method: string, params: Record<string, unknown>): Promise<Outcome>;
  signed(id: string, method: string, params: Record<string, unknown>, requestId?: string): Promise<Outcome>;
  firstStage(id: string, method: string, params: Record<string, unknown>): Promise<FirstStageView>;
  prepare(id: string, method: string, params: Record<string, unknown>, first: FirstStageView, rpId?: string): Promise<PreparedView | { readonly error: LocalErrorView }>;
  assert(key: string, options?: AssertOptions): Promise<AssertionView>;
  secondStage(id: string, key: string, assertion: Record<string, string>, options?: SecondStageOptions): Promise<Outcome>;
  /** 本外层会话至今收到的 inbox.event（须先经 call(id, 'inbox.subscribe', {afterSeq}) 订阅）。 */
  events(id: string): InboxEventView[];
  /** Reason from the authenticated session.closing notification, not from the bare close frame. */
  closingReason(id: string): string | null;
  close(id: string): void;
  closeAll(): void;
}
