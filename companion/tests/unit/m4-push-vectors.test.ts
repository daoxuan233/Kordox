// M4-M01 ⑩：推送计数共享向量（w2 §0.6 冻结件，TS 与 Kotlin 同一份期望）。
// - 必须实际读到 companion/tests/fixtures/push-count-vectors.json：readFileSync 失败即本文件失败，不存在「缺失即跳过」；
// - 文件内容与 §0.6 冻结文本逐字节一致（LF 规范化 SHA-256 = cfcc1253…）；
// - 判定规则：accept / acceptPadded 每项 parsePushCount 的返回与 count 数值相等（TS 对 {"n":-0} 返回 -0，与 0 数值相等），
//   渲染标题 = titleTemplate 以 shown 替换 {shown}；reject / rejectPadded 每项返回 null 且不渲染通知；*Padded 项在 payload
//   右侧补 ASCII 空格到 padRightToBytes 字节后再判定。sw.ts 本身零改动。

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_PUSH_BYTES, parsePushCount, renderPushNotification } from '../../src/sw';

interface AcceptCase {
  readonly payload: string;
  readonly count: number;
  readonly shown: string;
  readonly padRightToBytes?: number;
}

interface Vectors {
  readonly schema: string;
  readonly source: string;
  readonly maxBytes: number;
  readonly titleTemplate: string;
  readonly accept: readonly AcceptCase[];
  readonly acceptPadded: readonly AcceptCase[];
  readonly reject: readonly string[];
  readonly rejectPadded: readonly { readonly payload: string; readonly padRightToBytes: number }[];
}

const FROZEN_SHA256 = 'cfcc12530dbf1e8c62ba305c534be73c76339a0456740f1835c51bf55f7000b9';
const RAW = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'push-count-vectors.json'),
  'utf8',
);
const VECTORS = JSON.parse(RAW) as Vectors;

function padRight(payload: string, bytes: number): string {
  const padded = payload + ' '.repeat(bytes - Buffer.byteLength(payload, 'utf8'));
  expect(Buffer.byteLength(padded, 'utf8')).toBe(bytes);
  return padded;
}

const titleOf = (shown: string): string => VECTORS.titleTemplate.replace('{shown}', shown);

function expectAccepted(payload: string, count: number, shown: string): void {
  const value = parsePushCount(payload);
  // 数值相等（=== 视 -0 与 0 相等）；不用 Object.is 语义的 toBe。
  expect(value !== null && value === count, `${JSON.stringify(payload)} → ${String(value)}`).toBe(true);
  expect(renderPushNotification(payload)?.title).toBe(titleOf(shown));
}

describe('⑩ push-count-vectors.json (w2 §0.6) against sw.ts', () => {
  it('reads the frozen file byte for byte and declares the shared schema', () => {
    const digest = createHash('sha256').update(RAW.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
    expect(digest).toBe(FROZEN_SHA256);
    expect(VECTORS.schema).toBe('kordox.push-count-vectors/1');
    expect(VECTORS.source).toBe('companion/src/sw.ts parsePushCount + renderPushNotification');
    expect(VECTORS.maxBytes).toBe(MAX_PUSH_BYTES);
    expect(VECTORS.titleTemplate).toBe('Kordox：{shown} 项待你处理');
    expect(VECTORS.accept).toHaveLength(9);
    expect(VECTORS.acceptPadded).toHaveLength(1);
    expect(VECTORS.reject).toHaveLength(18);
    expect(VECTORS.rejectPadded).toHaveLength(1);
  });

  it.each(VECTORS.accept.map((item) => [item.payload, item] as const))('accepts %s', (_payload, item) => {
    expectAccepted(item.payload, item.count, item.shown);
  });

  it.each(VECTORS.acceptPadded.map((item) => [item.payload, item] as const))(
    'accepts %s right-padded to its byte limit',
    (_payload, item) => {
      expectAccepted(padRight(item.payload, item.padRightToBytes ?? 0), item.count, item.shown);
    },
  );

  it.each(VECTORS.reject.map((payload) => [payload] as const))('rejects %s without rendering', (payload) => {
    expect(parsePushCount(payload)).toBeNull();
    expect(renderPushNotification(payload)).toBeNull();
  });

  it.each(VECTORS.rejectPadded.map((item) => [item.payload, item] as const))(
    'rejects %s right-padded past the byte limit',
    (_payload, item) => {
      const padded = padRight(item.payload, item.padRightToBytes);
      expect(parsePushCount(padded)).toBeNull();
      expect(renderPushNotification(padded)).toBeNull();
    },
  );
});
