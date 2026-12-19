/**
 * AppError：前端统一错误类型。
 *
 * - 后端错误：`code` 属于 68 个稳定 ErrorCode（types.ts ERROR_CODES = bindings/ErrorCode.ts），
 *   由 `toAppError` 从 Tauri invoke 的 reject 值（序列化对象或 JSON 字符串）还原。
 * - 前端错误：`code` 属于 CLIENT_ERROR_CODES（不进入后端枚举，不写库），用于 IPC 不可用、协议不符等本地情形。
 */

import { ERROR_CODES, type AppErrorPayload, type ErrorCode } from './types';

export const CLIENT_ERROR_CODES = [
  /** 无法分类的异常（JS 异常、非约定形状的 reject 值）。 */
  'CLIENT_UNKNOWN',
  /** 不在 Tauri 运行时内（window.__TAURI_INTERNALS__ 缺失）且未启用开发态 mock。 */
  'CLIENT_IPC_UNAVAILABLE',
  /** app_info.ipcVersion 与前端 IPC_VERSION 不一致。 */
  'CLIENT_IPC_VERSION_MISMATCH',
  /** 后端返回了约定之外的错误码或负载形状。 */
  'CLIENT_PROTOCOL',
] as const;
export type ClientErrorCode = (typeof CLIENT_ERROR_CODES)[number];
export type AppErrorCode = ErrorCode | ClientErrorCode;

const BACKEND_CODE_SET: ReadonlySet<string> = new Set<string>(ERROR_CODES);
const CLIENT_CODE_SET: ReadonlySet<string> = new Set<string>(CLIENT_ERROR_CODES);

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && BACKEND_CODE_SET.has(value);
}

export function isClientErrorCode(value: unknown): value is ClientErrorCode {
  return typeof value === 'string' && CLIENT_CODE_SET.has(value);
}

export function isAppErrorCode(value: unknown): value is AppErrorCode {
  return isErrorCode(value) || isClientErrorCode(value);
}

export interface AppErrorInit {
  detail?: unknown;
  retryable?: boolean;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: AppErrorCode;
  readonly detail: unknown;
  readonly retryable: boolean;
  /** backend = 后端错误码；client = 前端本地错误。 */
  readonly origin: 'backend' | 'client';

  constructor(code: AppErrorCode, message: string, init: AppErrorInit = {}) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'AppError';
    this.code = code;
    this.detail = init.detail;
    this.retryable = init.retryable ?? false;
    this.origin = isErrorCode(this.code) ? 'backend' : 'client';
  }

  static fromPayload(payload: AppErrorPayload): AppError {
    return new AppError(payload.code, payload.message, {
      detail: payload.detail,
      retryable: payload.retryable,
    });
  }

  /** 是否为给定错误码之一。 */
  is(...codes: readonly AppErrorCode[]): boolean {
    return codes.includes(this.code);
  }

  /** 复制诊断（ErrorCard「复制诊断」按钮使用）。 */
  toJSON(): { code: AppErrorCode; message: string; detail?: unknown; retryable: boolean } {
    return this.detail === undefined
      ? { code: this.code, message: this.message, retryable: this.retryable }
      : { code: this.code, message: this.message, detail: this.detail, retryable: this.retryable };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 尝试把 reject 值解析为后端错误负载；不是约定形状时返回 null。 */
function fromWirePayload(value: unknown): AppError | null {
  let candidate: unknown = value;
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isRecord(candidate)) return null;
  const code = candidate.code;
  if (typeof code !== 'string') return null;

  const message = typeof candidate.message === 'string' ? candidate.message : code;
  const retryable = typeof candidate.retryable === 'boolean' ? candidate.retryable : false;
  if (isAppErrorCode(code)) {
    return new AppError(code, message, { detail: candidate.detail, retryable });
  }
  return new AppError('CLIENT_PROTOCOL', `后端返回了未登记的错误码：${code}`, {
    detail: { code, message, detail: candidate.detail },
    retryable,
  });
}

/**
 * 把任意异常统一转换为 AppError（幂等：已是 AppError 时原样返回）。
 * Tauri 2 的 invoke 在命令返回 Err 时以序列化后的错误值 reject；个别情况下是 JSON 字符串。
 */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (!(error instanceof Error)) {
    const parsed = fromWirePayload(error);
    if (parsed) return parsed;
  } else if (isErrorCode((error as Error & { code?: unknown }).code)) {
    const parsed = fromWirePayload({ ...error, message: error.message });
    if (parsed) return parsed;
  }

  if (error instanceof Error) {
    return new AppError('CLIENT_UNKNOWN', error.message || error.name || '未知错误', {
      cause: error,
      detail: { name: error.name },
    });
  }
  if (typeof error === 'string') {
    return new AppError('CLIENT_UNKNOWN', error || '未知错误', { detail: { raw: error } });
  }
  return new AppError('CLIENT_UNKNOWN', '未知 IPC 错误', { detail: { raw: error } });
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/** 任意异常是否带有给定错误码之一（会先经 toAppError 归一化）。 */
export function hasErrorCode(error: unknown, ...codes: readonly AppErrorCode[]): boolean {
  return toAppError(error).is(...codes);
}

/* ── 错误码分组（ErrorCard 与 UI 文案按组处理） ── */

/**
 * 远端传输链路相关（M1-UD-11：错误码已统一为 REMOTE_ 前缀；定稿 §4.4.3 / §9.3）。
 * 远端「需人工确认」不再是独立错误码：后端以 CONFIRMATION_REQUIRED + detail.reason = remote_redispatch
 * 且不带 digest 表达（只能在远端管理端批准，见 {@link isExternalApprovalError}）。
 */
export const REMOTE_ERROR_CODES = [
  'REMOTE_UNAVAILABLE',
  'REMOTE_AUTH_FAILED',
  'REMOTE_RESULT_UNKNOWN',
  'REMOTE_NODE_OFFLINE',
] as const satisfies readonly ErrorCode[];

/** 外部审批原因：远端任务需在远端管理端明确批准后才能继续（= arr_cnp::rpc::remote_redispatch_required）。 */
export const EXTERNAL_APPROVAL_REASON = 'remote_redispatch';

function confirmDetailOf(detail: unknown): Record<string, unknown> | null {
  if (!isRecord(detail)) return null;
  // 兼容 { confirm: {...} } 包裹形状（部分调用方把确认挑战放在 detail.confirm 下）
  const inner = isRecord(detail.confirm) ? detail.confirm : detail;
  return inner;
}

/**
 * 是否为「只能外部审批」的确认错误：CONFIRMATION_REQUIRED 且 reason = remote_redispatch，且没有可在本机签名的 digest。
 * 这类错误不能在本机一键补传确认，只能引导用户去远端管理端核对并批准（C-14）。
 */
export function isExternalApprovalError(error: Pick<AppError, 'code' | 'detail'>): boolean {
  if (error.code !== 'CONFIRMATION_REQUIRED') return false;
  const detail = confirmDetailOf(error.detail);
  if (detail === null || detail.reason !== EXTERNAL_APPROVAL_REASON) return false;
  const digest = detail.digest;
  return typeof digest !== 'string' || digest.trim() === '';
}

export const REMOTE_AUTH_RECOVERY =
  '请重新完成远端传输的登录并刷新会话凭据，再到「算力池」一键复检。继续前请先核对已有远端任务，避免重复提交。';

/** Placement errors rendered by the existing locked-state UI. */
export const U01_ERROR_CODES = [
  'PLACEMENT_RULE_DENIED',
  'EXECUTABLE_DISABLED',
] as const satisfies readonly ErrorCode[];

/** 别名解析阶段的错误（不会创建 span）。 */
export const RESOLVE_ERROR_CODES = [
  'ROLE_UNKNOWN',
  'ALIAS_NOT_FOUND',
  'ALIAS_DISABLED',
  'ALIAS_NOT_ALLOWED_FOR_ROLE',
  'EFFORT_UNSUPPORTED',
  'MODEL_UNVERIFIED',
  'CROSS_PROVIDER_FORBIDDEN',
  'NODE_UNAVAILABLE',
  'PLACEMENT_RULE_DENIED',
  'CONFIRMATION_REQUIRED',
  'EXECUTABLE_DISABLED',
  'EXECUTABLE_NOT_FOUND',
] as const satisfies readonly ErrorCode[];

/** M2 §0.5 新增的 5 个错误码（#38–#42）：编排状态机 / 决策卡 / 输出契约 / 沙箱 / 执行方式。 */
export const M2_ERROR_CODES = [
  'ORCH_INVALID_TRANSITION',
  'DECISION_STALE',
  'PLAN_OUTPUT_INVALID',
  'SANDBOX_VIOLATION',
  'EXECUTION_MODE_FORBIDDEN',
] as const satisfies readonly ErrorCode[];

/** 编排运行时相关（决策卡 / 状态机 / 输出契约）。 */
export const ORCH_ERROR_CODES = [
  'ORCH_INVALID_TRANSITION',
  'DECISION_STALE',
  'PLAN_OUTPUT_INVALID',
] as const satisfies readonly ErrorCode[];

/** A2 安全边界（C-15）：沙箱越界与被禁止的执行方式，永不提供一键重试。 */
export const SANDBOX_ERROR_CODES = [
  'SANDBOX_VIOLATION',
  'EXECUTION_MODE_FORBIDDEN',
] as const satisfies readonly ErrorCode[];

const REMOTE_SET: ReadonlySet<string> = new Set<string>(REMOTE_ERROR_CODES);
const U01_SET: ReadonlySet<string> = new Set<string>(U01_ERROR_CODES);
const RESOLVE_SET: ReadonlySet<string> = new Set<string>(RESOLVE_ERROR_CODES);
const ORCH_SET: ReadonlySet<string> = new Set<string>(ORCH_ERROR_CODES);
const SANDBOX_SET: ReadonlySet<string> = new Set<string>(SANDBOX_ERROR_CODES);

export function isOrchErrorCode(code: unknown): boolean {
  return typeof code === 'string' && ORCH_SET.has(code);
}

export function isSandboxErrorCode(code: unknown): boolean {
  return typeof code === 'string' && SANDBOX_SET.has(code);
}

export function isRemoteErrorCode(code: unknown): boolean {
  return typeof code === 'string' && REMOTE_SET.has(code);
}

export function isU01ErrorCode(code: unknown): boolean {
  return typeof code === 'string' && U01_SET.has(code);
}

export function isResolveErrorCode(code: unknown): boolean {
  return typeof code === 'string' && RESOLVE_SET.has(code);
}

/**
 * 是否允许 UI 提供「重试」入口。REMOTE_RESULT_UNKNOWN 与需外部审批的 CONFIRMATION_REQUIRED 永远不可一键重试
 * （C-14：禁止重放 tasks create、禁止代替用户补传 --confirm）。
 * M2：DECISION_STALE / ORCH_INVALID_TRANSITION 应刷新 run 快照后重新决策；SANDBOX_VIOLATION /
 * EXECUTION_MODE_FORBIDDEN 属于 A2 安全边界（C-15），同样不提供一键重试。
 */
export function canOfferRetry(error: AppError): boolean {
  if (error.is('PLACEMENT_RULE_DENIED', 'CONFIRMATION_REQUIRED', 'CONFIRM_DIGEST_MISMATCH', 'LEGACY')) return false;
  if (error.is('REMOTE_RESULT_UNKNOWN', 'REMOTE_AUTH_FAILED')) return false;
  if (error.is('DECISION_STALE', 'ORCH_INVALID_TRANSITION', 'SANDBOX_VIOLATION', 'EXECUTION_MODE_FORBIDDEN', 'INTERRUPT_GUARD_TRIGGERED')) {
    return false;
  }
  return error.retryable;
}
