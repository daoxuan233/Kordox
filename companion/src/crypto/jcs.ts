// RFC 8785 JSON Canonicalization Scheme（JCS）。
//
// - 对象键按 UTF-16 码元序排序（JS 字符串默认比较即为码元序）；
// - 数值按 ECMAScript Number::toString（JSON.stringify）输出：-0 → 0、1e21 → 1e+21、1e-7 → 1e-7；
// - 字符串按 ECMAScript JSON.stringify 转义（控制字符 \u00XX 小写），孤立代理项一律拒绝；
// - 非有限数、bigint、函数、symbol 与 undefined（对象成员除外，与 JSON.stringify 一样省略）一律拒绝。
// 与 crates/arr-ccp 的 jcs.rs、crates/arr-kernel 的 confirm.rs::canonical_json 经 vectors/jcs.json 互证。

import { utf8 } from './bytes';

export class JcsError extends Error {
  override readonly name = 'JcsError';
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function writeString(value: string): string {
  if (LONE_SURROGATE.test(value)) throw new JcsError('lone surrogate in string');
  return JSON.stringify(value);
}

function writeNumber(value: number): string {
  if (!Number.isFinite(value)) throw new JcsError('non-finite number');
  // JSON.stringify 对有限数即 ECMAScript Number::toString，且把 -0 写为 0。
  return JSON.stringify(value);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function write(value: unknown, depth: number): string {
  if (depth > 128) throw new JcsError('nesting too deep');
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return writeNumber(value);
    case 'string':
      return writeString(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value
          .map((item) => {
            if (item === undefined) throw new JcsError('undefined array element');
            return write(item, depth + 1);
          })
          .join(',')}]`;
      }
      if (!isPlainObject(value)) throw new JcsError('only plain objects are supported');
      const members: string[] = [];
      for (const key of Object.keys(value).sort()) {
        const member = value[key];
        if (member === undefined) continue;
        members.push(`${writeString(key)}:${write(member, depth + 1)}`);
      }
      return `{${members.join(',')}}`;
    }
    default:
      throw new JcsError(`unsupported JSON value: ${typeof value}`);
  }
}

/** 规范化 JSON 文本。 */
export function canonicalize(value: unknown): string {
  return write(value, 0);
}

/** 规范化 JSON 的 UTF-8 字节。 */
export function canonicalBytes(value: unknown): Uint8Array {
  return utf8(canonicalize(value));
}

/** 原始 JSON 源文本 → JSON.parse（正确舍入）→ 规范化。 */
export function canonicalizeText(text: string): string {
  return canonicalize(JSON.parse(text) as unknown);
}
