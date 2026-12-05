/**
 * 产物只读预览的纯函数（FE-06 · N-1 / N-6 / FA-08）：SHA-256 前端复算、UTF-8 BOM 兼容、base64 解码、
 * 图片 data URL 白名单、行号与字节格式化。组件（ArtifactPreviewPanel）与单测共用，不依赖 React。
 *
 * 复算规则（后端 `artifact_read.sha256` 永远是全文件流式哈希，与是否截断无关）：
 *   - 文本：`!truncated && !utf8Lossy && content !== null` 才复算。先算 sha256(utf8(content))；不一致时再按
 *     N-1 兼容「后端解码时剥离了 UTF-8 BOM」的情况，算 sha256([EF BB BF] + utf8(content))。任一相等即「与磁盘一致」，
 *     否则「校验不一致（文件可能已变化）」。utf8Lossy → 无法复算；truncated → 已截断（不复算）。
 *   - 图片：`encoding === 'base64' && content !== null` 时解码出原始字节再复算；超过 8 MiB（content = null、
 *     truncated = true）只显示元信息。
 *   - 二进制：前端绝不解码、绝不复算，只展示后端哈希。
 *
 * 安全（N-6 / FA-08）：图片只允许 `data:image/<subtype>;base64,<payload>` 形式交给 <img src>；
 * SVG 同样只走 <img>（浏览器在 <img> 中不执行 SVG 脚本、不加载外部资源），**绝不**把 XML 挂到 DOM。
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { LIMITS, type ArtifactContent } from '../../ipc/types';

/** UTF-8 BOM 的三个字节（十六进制 EF BB BF）。 */
export const UTF8_BOM: readonly number[] = [239, 187, 191];

/** 校验徽章文案（单测与 VER-FE 截图核对均以此为准）。 */
export const VERIFY_TEXT = {
  match: '✓ 与磁盘一致（后端流式哈希 = 前端复算）',
  mismatch: '校验不一致（文件可能已变化）',
  lossy: '无法复算（含非 UTF-8 字节）',
  truncated: '已截断（前端未复算，SHA-256 为后端全文件哈希）',
  oversize: '图片超过 8 MiB 预览上限（未传输内容，SHA-256 为后端全文件哈希）',
  binary: '二进制文件（前端不解码、不复算，SHA-256 为后端全文件哈希）',
  invalid: '无法复算（预览内容编码异常）',
  pending: '正在前端复算 SHA-256…',
} as const;

export type VerifyState =
  | { status: 'match'; computed: string; bom: boolean }
  | { status: 'mismatch'; computed: string }
  | { status: 'lossy' }
  | { status: 'truncated'; lossy: boolean }
  | { status: 'oversize' }
  | { status: 'binary' }
  | { status: 'invalid'; reason: string };

export type VerifyStatus = VerifyState['status'];
export type VerifyTone = 'ok' | 'err' | 'warn' | 'muted';

export interface VerifyBadge {
  tone: VerifyTone;
  text: string;
  /** 补充说明（BOM 兼容、前端复算值、截断上限等）；没有时为 null。 */
  detail: string | null;
}

const encoder = new TextEncoder();

export function utf8Encode(text: string): Uint8Array {
  return encoder.encode(text);
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/** 哈希比较前统一为小写、去空白（后端约定小写十六进制，这里只做防御）。 */
export function normalizeHex(value: string): string {
  return value.trim().toLowerCase();
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** 去空白并补齐 `=`；不是合法 base64 时返回 null。 */
export function normalizeBase64(text: string): string | null {
  const compact = text.replace(/\s+/g, '');
  if (!BASE64_RE.test(compact)) return null;
  const rest = compact.length % 4;
  if (rest === 1) return null;
  return rest === 0 ? compact : compact + '='.repeat(4 - rest);
}

/** base64 → 原始字节；非法输入返回 null（不抛错）。 */
export function decodeBase64(text: string): Uint8Array | null {
  const normalized = normalizeBase64(text);
  if (normalized === null) return null;
  let binary: string;
  try {
    binary = atob(normalized);
  } catch {
    return null;
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** 在内容前补上 UTF-8 BOM（N-1：兼容后端解码时剥离 BOM 的情况）。 */
export function withUtf8Bom(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length + UTF8_BOM.length);
  out.set(UTF8_BOM, 0);
  out.set(bytes, UTF8_BOM.length);
  return out;
}

/** 依据 artifact_read 的返回值做前端复算（同步；8 MiB 图片约数十毫秒，组件放在 effect 中执行）。 */
export function verifyArtifact(content: ArtifactContent): VerifyState {
  const expected = normalizeHex(content.sha256);

  if (content.kind === 'binary') return { status: 'binary' };

  if (content.kind === 'image') {
    if (content.content === null) {
      return content.truncated ? { status: 'oversize' } : { status: 'invalid', reason: '后端未返回图片内容' };
    }
    if (content.encoding !== 'base64') {
      return { status: 'invalid', reason: `图片编码应为 base64（实际为 ${content.encoding ?? 'null'}）` };
    }
    const bytes = decodeBase64(content.content);
    if (bytes === null) return { status: 'invalid', reason: 'base64 解码失败' };
    const computed = sha256Hex(bytes);
    return computed === expected ? { status: 'match', computed, bom: false } : { status: 'mismatch', computed };
  }

  // text
  if (content.truncated) return { status: 'truncated', lossy: content.utf8Lossy };
  if (content.utf8Lossy) return { status: 'lossy' };
  if (content.content === null) return { status: 'invalid', reason: '后端未返回文本内容' };
  const bytes = utf8Encode(content.content);
  const computed = sha256Hex(bytes);
  if (computed === expected) return { status: 'match', computed, bom: false };
  const withBom = sha256Hex(withUtf8Bom(bytes));
  if (withBom === expected) return { status: 'match', computed: withBom, bom: true };
  return { status: 'mismatch', computed };
}

/** 校验状态 → 徽章语气、文案与补充说明。 */
export function verifyBadge(state: VerifyState | null): VerifyBadge {
  if (state === null) return { tone: 'muted', text: VERIFY_TEXT.pending, detail: null };
  switch (state.status) {
    case 'match':
      return {
        tone: 'ok',
        text: VERIFY_TEXT.match,
        detail: state.bom ? '已兼容 UTF-8 BOM（EF BB BF）：后端解码时剥离了 BOM，按「BOM + 内容」复算一致（N-1）' : null,
      };
    case 'mismatch':
      return { tone: 'err', text: VERIFY_TEXT.mismatch, detail: `前端复算 ${state.computed}` };
    case 'lossy':
      return {
        tone: 'warn',
        text: VERIFY_TEXT.lossy,
        detail: '预览中的非 UTF-8 字节已替换为 U+FFFD，无法还原原始字节；以后端全文件哈希为准',
      };
    case 'truncated':
      return {
        tone: 'warn',
        text: VERIFY_TEXT.truncated,
        detail: state.lossy
          ? `仅显示前 ${formatBytes(LIMITS.artifactTextPreviewMaxBytes)}，且预览部分含非 UTF-8 字节`
          : `仅显示前 ${formatBytes(LIMITS.artifactTextPreviewMaxBytes)}（后端文本预览上限）`,
      };
    case 'oversize':
      return { tone: 'muted', text: VERIFY_TEXT.oversize, detail: null };
    case 'binary':
      return { tone: 'muted', text: VERIFY_TEXT.binary, detail: null };
    default:
      return { tone: 'warn', text: VERIFY_TEXT.invalid, detail: state.reason };
  }
}

/* ───────────────────────── 图片（N-6：只读 <img src="data:...">） ───────────────────────── */

const IMAGE_MIME_RE = /^image\/[a-z0-9][a-z0-9.+-]{0,63}$/;

export function normalizeMime(mime: string): string {
  return mime.trim().toLowerCase();
}

export function isSvgMime(mime: string): boolean {
  return normalizeMime(mime) === 'image/svg+xml';
}

/**
 * 只读图片预览的 data URL：仅 kind = image、encoding = base64、MIME 形如 `image/<subtype>` 且 payload 是合法
 * base64 时返回 `data:<mime>;base64,<payload>`；其余一律返回 null（组件只显示元信息）。
 * SVG 也只经此 data URL 交给 <img>，绝不内联 XML。
 */
export function imageDataUrl(content: ArtifactContent): string | null {
  if (content.kind !== 'image' || content.encoding !== 'base64' || content.content === null) return null;
  const mime = normalizeMime(content.mime);
  if (!IMAGE_MIME_RE.test(mime)) return null;
  const payload = normalizeBase64(content.content);
  if (payload === null || payload === '') return null;
  return `data:${mime};base64,${payload}`;
}

/* ───────────────────────── 文本 ───────────────────────── */

/** 显示行数：按 `\n` 计（CRLF 的 `\r` 留在行尾）；末尾换行不额外占一行；空文本为 1 行。 */
export function countLines(text: string): number {
  if (text === '') return 1;
  let lines = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines += 1;
  return text.endsWith('\n') ? lines - 1 : lines;
}

/** 行号栏文本：`1\n2\n…\nN`（与正文同字号同行高，单个文本节点，2 MiB 文本也不会生成上万个 DOM 节点）。 */
export function lineNumberText(count: number): string {
  const n = Math.max(1, Math.floor(count));
  const parts = new Array<string>(n);
  for (let i = 0; i < n; i += 1) parts[i] = String(i + 1);
  return parts.join('\n');
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function formatExactBytes(bytes: number): string {
  return Number.isFinite(bytes) ? `${Math.round(bytes).toLocaleString('en-US')} B` : '—';
}
