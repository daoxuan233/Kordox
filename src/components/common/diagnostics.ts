/**
 * 脱敏诊断（FE-02 · ErrorCard「复制诊断」/ ErrorBoundary「复制错误详情」）。
 *
 * 脱敏规则（只影响复制出去的文本，不改原始错误对象）：
 *   1. 键名命中凭据词表（token / secret / password / api key / authorization / cookie / credential / session key
 *      等，不区分大小写）→ 值替换为「[已脱敏]」；
 *   2. 字符串中的 Bearer / Basic 凭据、`sk-` 等 API Key 形态、`KEY=value` 形式的环境变量赋值 → 掩码；
 *   3. 用户目录（C:\Users\<名> / /Users/<名> / /home/<名>）→ `<user>`；
 *   4. 单个字符串超过 2000 字符截断；对象最多展开 6 层；循环引用标记为 [Circular]。
 * prompt 正文与环境变量值本来就不会进入 AppError（后端约束 C-06），这里是前端的第二道防线。
 */

import { toAppError, type AppError } from '../../ipc/errors';
import { confirmationCopy } from './confirmationCopy';

export const REDACTED = '[已脱敏]';
const MAX_STRING = 2000;
const MAX_DEPTH = 6;

const SENSITIVE_KEY_RE =
  /(pass(word|wd)?|secret|token|api[-_]?key|apikey|auth(orization)?|cookie|credential|private[-_]?key|session[-_]?key)/i;

const VALUE_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${REDACTED}`],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, REDACTED],
  [/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))=\S+/g, `$1=${REDACTED}`],
  [/([A-Za-z]:\\Users\\)[^\\/\s"']+/gi, '$1<user>'],
  [/(\/(?:Users|home)\/)[^/\s"']+/g, '$1<user>'],
];

export function sanitizeString(value: string): string {
  let out = confirmationCopy(value);
  for (const [pattern, replacement] of VALUE_PATTERNS) out = out.replace(pattern, replacement);
  if (out.length > MAX_STRING) out = `${out.slice(0, MAX_STRING)}…（已截断，共 ${out.length} 字符）`;
  return out;
}

/** 递归脱敏任意值（返回可 JSON 序列化的新对象）。 */
export function sanitizeValue(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[…]';
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeString(value.message),
      stack: value.stack ? sanitizeString(value.stack) : undefined,
    };
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === undefined) continue;
    out[key] = SENSITIVE_KEY_RE.test(key) ? REDACTED : sanitizeValue(item, depth + 1, seen);
  }
  return out;
}

export interface DiagnosticsContext {
  /** 出错位置，如「侧栏 · 项目列表」。 */
  where?: string;
  /** 附加的非敏感上下文（同样会被脱敏）。 */
  extra?: Record<string, unknown>;
}

function environment(): Record<string, unknown> {
  const env: Record<string, unknown> = { at: new Date().toISOString() };
  if (typeof navigator !== 'undefined') env.userAgent = navigator.userAgent;
  if (typeof window !== 'undefined') {
    env.viewport = `${window.innerWidth}x${window.innerHeight}`;
    env.theme = document.documentElement.getAttribute('data-theme');
  }
  return env;
}

/** AppError 的脱敏诊断文本（JSON，两空格缩进）。 */
export function buildErrorDiagnostics(error: unknown, context: DiagnosticsContext = {}): string {
  const appError: AppError = toAppError(error);
  const payload = {
    kind: 'arrangement-studio/app-error',
    code: appError.code,
    origin: appError.origin,
    retryable: appError.retryable,
    message: appError.message,
    detail: appError.detail,
    where: context.where,
    extra: context.extra,
    env: environment(),
  };
  return JSON.stringify(sanitizeValue(payload), null, 2);
}

/** React 渲染崩溃的脱敏诊断文本。 */
export function buildCrashDiagnostics(
  error: unknown,
  componentStack: string | null | undefined,
  context: DiagnosticsContext = {},
): string {
  const err = error instanceof Error ? error : new Error(String(error));
  const payload = {
    kind: 'arrangement-studio/render-crash',
    name: err.name,
    message: err.message,
    stack: err.stack?.split('\n').slice(0, 12).join('\n'),
    componentStack: componentStack?.split('\n').filter(Boolean).slice(0, 12).join('\n'),
    where: context.where,
    extra: context.extra,
    env: environment(),
  };
  return JSON.stringify(sanitizeValue(payload), null, 2);
}

/** 写入剪贴板：优先 Clipboard API，不可用时退回隐藏 textarea + execCommand。成功返回 true。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 权限被拒或非安全上下文：继续尝试回退方案
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  area.style.pointerEvents = 'none';
  document.body.appendChild(area);
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  previous?.focus();
  return ok;
}
