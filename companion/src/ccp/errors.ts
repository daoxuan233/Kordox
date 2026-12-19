// IX-3 错误映射（纯函数）：把 JSON-RPC 错误映射为界面层动作，屏组件与 PathManager 只消费动作，不解析错误码。
//   DECISION_STALE                    → 成功回执（另一端已处理）
//   GUARD_FORBIDDEN{DesktopOnly | ExternalApprovalOnlyForbidden | RollbackWindowClosed}、pc_only、
//   externalApprovalOnly              → 「此项须在电脑上处理」
//   DEVICE_REVOKED                    → 擦除本机密钥并回到配对页（客户端同时触发撤权钩子）
//   SESSION_EXPIRED                   → 静默重握手 + companion.hello{afterSeq}
//   RATE_LIMITED                      → 按 retryAfterMs 退避
//   CONFIRMATION_REQUIRED             → 进入所见即所签确认流程
//   RUN_STATE_STALE                   → 运行状态已变化：全量刷新后重新核对
//   ROLLBACK_TARGET_DRIFTED           → 回滚目标已漂移：手机不可强制，回电脑处理
//   SHADOW_MISSING                    → 影子快照缺失：手机无法继续，回电脑处理
//   WEBAUTHN_ALG_UNSUPPORTED          → Passkey 算法不受支持：本设备最高 T1
// 形状不符的 detail 一律按普通失败处理（不臆测字段）。

import type { CcpErrorCode } from './bindings/CcpErrorCode';
import type { ConfirmationRequiredDetail } from './bindings/ConfirmationRequiredDetail';
import type { DecisionStaleDetail } from './bindings/DecisionStaleDetail';
import type { GuardForbiddenReason } from './bindings/GuardForbiddenReason';
import type { InboxCard } from './bindings/InboxCard';
import type { JsonRpcError } from './bindings/JsonRpcError';
import type { RunStateStaleDetail } from './bindings/RunStateStaleDetail';
import type { SessionExpiredReason } from './bindings/SessionExpiredReason';

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
/** 业务错误统一码：error.data = {code, detail}。 */
export const RPC_BUSINESS_ERROR = -32000;

export const DESKTOP_ONLY_MESSAGE = '此项须在电脑上处理';
/** 会话关闭帧 / session.closing 里表示设备已被吊销的原因串。 */
export const DEVICE_REVOKED_REASON = 'DEVICE_REVOKED';

export type CcpErrorAction =
  | { readonly kind: 'stale-receipt'; readonly detail: DecisionStaleDetail }
  | { readonly kind: 'desktop-only'; readonly message: string }
  | { readonly kind: 'wipe-keys-and-repair'; readonly revokedAt: number }
  | { readonly kind: 'silent-rehandshake'; readonly reason: SessionExpiredReason }
  | { readonly kind: 'backoff'; readonly retryAfterMs: number }
  | { readonly kind: 'confirmation-required'; readonly detail: ConfirmationRequiredDetail }
  | { readonly kind: 'run-state-stale'; readonly detail: RunStateStaleDetail }
  | { readonly kind: 'rollback-drifted'; readonly driftedPaths: readonly string[]; readonly message: string }
  | { readonly kind: 'shadow-missing'; readonly shadowRef: string; readonly message: string }
  | { readonly kind: 'passkey-unsupported' }
  | {
      readonly kind: 'failed';
      readonly rpcCode: number;
      readonly code: CcpErrorCode | null;
      readonly reason: GuardForbiddenReason | null;
      readonly message: string;
    };

export type CcpErrorActionKind = CcpErrorAction['kind'];

const DESKTOP_ONLY_REASONS: ReadonlySet<GuardForbiddenReason> = new Set([
  'DesktopOnly',
  'ExternalApprovalOnlyForbidden',
  'RollbackWindowClosed',
]);

const SESSION_EXPIRED_REASONS: ReadonlySet<string> = new Set(['idle', 'max_age']);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function failed(
  error: JsonRpcError,
  code: CcpErrorCode | null,
  reason: GuardForbiddenReason | null = null,
): CcpErrorAction {
  return { kind: 'failed', rpcCode: error.code, code, reason, message: error.message };
}

/** 把一个 JSON-RPC 错误映射为界面动作；形状不符的 detail 一律按普通失败处理。 */
export function mapCcpError(error: JsonRpcError): CcpErrorAction {
  const data = record(error.data);
  const code = error.code === RPC_BUSINESS_ERROR && typeof data?.code === 'string' ? data.code : null;
  if (code === null) return failed(error, null);
  const ccpCode = code as CcpErrorCode;
  const detail = record(data?.detail);

  switch (ccpCode) {
    case 'DECISION_STALE':
      return detail && typeof detail.state === 'string' && nonNegativeSafeInteger(detail.currentRev)
        ? { kind: 'stale-receipt', detail: detail as unknown as DecisionStaleDetail }
        : failed(error, ccpCode);
    case 'GUARD_FORBIDDEN': {
      const reason = typeof detail?.reason === 'string' ? (detail.reason as GuardForbiddenReason) : null;
      return reason !== null && DESKTOP_ONLY_REASONS.has(reason)
        ? { kind: 'desktop-only', message: DESKTOP_ONLY_MESSAGE }
        : failed(error, ccpCode, reason);
    }
    case 'DEVICE_REVOKED': {
      const revokedAt = detail?.revokedAt;
      return nonNegativeSafeInteger(revokedAt)
        ? { kind: 'wipe-keys-and-repair', revokedAt }
        : failed(error, ccpCode);
    }
    case 'SESSION_EXPIRED': {
      const reason = detail?.reason;
      return typeof reason === 'string' && SESSION_EXPIRED_REASONS.has(reason)
        ? { kind: 'silent-rehandshake', reason: reason as SessionExpiredReason }
        : failed(error, ccpCode);
    }
    case 'RATE_LIMITED': {
      const retryAfterMs = detail?.retryAfterMs;
      return nonNegativeSafeInteger(retryAfterMs)
        ? { kind: 'backoff', retryAfterMs }
        : failed(error, ccpCode);
    }
    case 'CONFIRMATION_REQUIRED':
      return detail && record(detail.confirm) && record(detail.params)
        ? { kind: 'confirmation-required', detail: detail as unknown as ConfirmationRequiredDetail }
        : failed(error, ccpCode);
    case 'RUN_STATE_STALE':
      return detail && typeof detail.state === 'string' && nonNegativeSafeInteger(detail.updatedAt)
        ? { kind: 'run-state-stale', detail: { state: detail.state, updatedAt: detail.updatedAt } }
        : failed(error, ccpCode);
    case 'ROLLBACK_TARGET_DRIFTED':
      return detail && stringArray(detail.driftedPaths)
        ? { kind: 'rollback-drifted', driftedPaths: [...detail.driftedPaths], message: DESKTOP_ONLY_MESSAGE }
        : failed(error, ccpCode);
    case 'SHADOW_MISSING':
      return detail && typeof detail.shadowRef === 'string'
        ? { kind: 'shadow-missing', shadowRef: detail.shadowRef, message: DESKTOP_ONLY_MESSAGE }
        : failed(error, ccpCode);
    case 'WEBAUTHN_ALG_UNSUPPORTED':
      return { kind: 'passkey-unsupported' };
    default:
      return failed(error, ccpCode);
  }
}

/** 收件箱卡片：pc_only 段与 externalApprovalOnly 一律只能回电脑处理（无操作按钮）。 */
export function inboxCardAction(card: InboxCard): 'desktop-only' | 'actionable' {
  return card.segment === 'pc_only' || card.externalApprovalOnly ? 'desktop-only' : 'actionable';
}

/** 撤权信号的来源：RPC 错误、session.closing 通知、CCP close 帧或本机自吊销。 */
export type RevocationSource = 'rpc-error' | 'session-closing' | 'close-frame' | 'self-revoke';

export interface RevocationSignal {
  readonly source: RevocationSource;
  /** 服务端给出的吊销时刻（RPC detail.revokedAt）；关闭帧 / 通知不带时刻时为 null。 */
  readonly revokedAt: number | null;
}

/**
 * 错误动作的副作用钩子（撤销 / 重建）：客户端在映射出对应动作时同步回调；
 * 钩子只做调度（擦除密钥、重握手、退避），不得在回调里重发原请求。
 */
export interface CcpErrorHooks {
  onDeviceRevoked?(signal: RevocationSignal): void;
  onSessionExpired?(reason: SessionExpiredReason): void;
  onRateLimited?(retryAfterMs: number): void;
}

/** 把一个动作分派给钩子；返回是否命中了钩子类动作。 */
export function dispatchErrorAction(action: CcpErrorAction, hooks: CcpErrorHooks): boolean {
  switch (action.kind) {
    case 'wipe-keys-and-repair':
      hooks.onDeviceRevoked?.({ source: 'rpc-error', revokedAt: action.revokedAt });
      return true;
    case 'silent-rehandshake':
      hooks.onSessionExpired?.(action.reason);
      return true;
    case 'backoff':
      hooks.onRateLimited?.(action.retryAfterMs);
      return true;
    default:
      return false;
  }
}

/** 关闭原因串是否表示设备已被吊销（大小写敏感，与 session.rs 的 "DEVICE_REVOKED" 一致）。 */
export function isRevocationReason(reason: string | null | undefined): boolean {
  return reason === DEVICE_REVOKED_REASON;
}
