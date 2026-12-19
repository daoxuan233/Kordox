// 非线 UI 状态的视图类型（路径、RTT、展示文本、演示步骤等）。
// 线数据一律取自 src/ccp/bindings（fixtures/** 以 satisfies 绑定），此处只放 bindings 中没有的界面形状；
// fixtures/** 自身不得声明类型（纪律单测断言），需要的视图类型统一从本文件导入。

import type { ConfirmationRequiredDetail } from '../ccp/bindings/ConfirmationRequiredDetail';

/** 当前承载会话的路径；offline 表示正在重连。 */
export type PathKind = 'lan' | 'tailnet' | 'relay' | 'offline';

export interface ConnectionView {
  readonly path: PathKind;
  /** 最近一次心跳往返时延；离线时为 null。 */
  readonly rttMs: number | null;
  /** 已确认的最大事件序号。 */
  readonly seq: number;
  /** 服务器时间 − 本机时间（毫秒）。 */
  readonly serverOffsetMs: number;
  readonly hostLabel: string;
}

/** 档位（展示口径）：T3 不区分部分 / 完整，细分由档位说明文字表达。 */
export type TierLevel = 't0' | 't1' | 't2' | 't3';

/** 收件箱事件摘要（InboxEvent.summary 的演示形状）。 */
export interface InboxSummary {
  readonly title: string;
  readonly detail: string;
  readonly tier: TierLevel;
  /** 卡片点开后进入的处理屏。 */
  readonly opens: 'decision' | 'budget' | 'diff' | 'boundary';
  readonly rev?: number;
}

export interface DecisionOption {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly recommended: boolean;
}

export interface DecisionView {
  readonly title: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
}

export interface FuseView {
  readonly title: string;
  readonly consumedTokens: number;
  readonly maxTokens: number;
  readonly checks: readonly { readonly label: string; readonly ok: boolean }[];
  readonly remaining: string;
}

export type DiffLineKind = 'ctx' | 'add' | 'del';

export interface DiffLine {
  readonly no: number;
  readonly kind: DiffLineKind;
  readonly text: string;
}

export interface DiffHunk {
  readonly path: string;
  readonly lines: readonly DiffLine[];
}

export interface PriorJobView {
  readonly title: string;
  readonly node: string;
  readonly state: string;
  readonly lastStep: string;
}

export type SignCaseId = 'merge' | 'dispatch' | 'budget' | 'remote';

/** WebAuthn challenge 的请求上下文（与 ccp/digest.ts 的 WebAuthnChallengeInput 对应字段同名）。 */
export interface SignRequestContext {
  readonly method: string;
  readonly action: string;
  readonly tier: 't2' | 't3';
  readonly deviceId: string;
  readonly sessionId: string;
  readonly requestId: string;
}

export interface SignCase {
  readonly id: SignCaseId;
  readonly title: string;
  readonly tier: TierLevel;
  readonly request: SignRequestContext;
  readonly detail: ConfirmationRequiredDetail;
  /** 网关侧对同一笔交易独立计算的 challenge（演示本地重算对照）。 */
  readonly expectedChallengeHex: string;
  /** 需对照的单次预算（normalized 中的字段名）与本设备封顶。 */
  readonly budgetField?: string;
}

export interface VerifierCheck {
  readonly label: string;
  readonly passed: number;
  readonly total: number;
}

export interface SeatOutcome {
  readonly seatId: string;
  readonly model: string;
  readonly passed: number;
  readonly total: number;
  readonly verdict: 'pass' | 'fail';
}

export interface PairingDemo {
  /** sas.json 样例中的握手哈希（演示时在本机实时重算 SAS）。 */
  readonly handshakeHashHex: string;
  readonly expectedSas: string;
}

export type ThemeChoice = 'system' | 'light' | 'dark';
