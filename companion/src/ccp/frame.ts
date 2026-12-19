// CCP 帧（docs/V1.2/m2/ccp-frame-v1.md §1）：ver (u8 = 0x01) ‖ kind (u8) ‖ body。
// 单帧总长 ≤ 65,535 B（含 2 B 帧头，body ≤ 65,533 B）；不加长度前缀；一条二进制消息恰好一帧。

import { concatBytes, fromUtf8, u16be, utf8 } from '../crypto/bytes';

export const FRAME_VERSION = 0x01;
export const FRAME_HEADER_BYTES = 2;
export const MAX_FRAME_BYTES = 65_535;
export const MAX_BODY_BYTES = MAX_FRAME_BYTES - FRAME_HEADER_BYTES;
export const MAX_CLOSE_REASON_BYTES = 123;

export const FRAME_KIND = {
  noise_handshake: 0x10,
  noise_transport: 0x20,
  close: 0x30,
} as const;

export type FrameKind = keyof typeof FRAME_KIND;
export type FrameErrorCode = 'Empty' | 'Short' | 'BadVersion' | 'UnknownKind' | 'TooLarge';

const KIND_BY_BYTE: ReadonlyMap<number, FrameKind> = new Map(
  (Object.entries(FRAME_KIND) as [FrameKind, number][]).map(([name, byte]) => [byte, name]),
);

export class FrameError extends Error {
  override readonly name = 'FrameError';
  constructor(readonly code: FrameErrorCode) {
    super(`invalid CCP frame: ${code}`);
  }
}

export interface Frame {
  readonly kind: FrameKind;
  readonly body: Uint8Array;
}

export function encodeFrame(kind: FrameKind, body: Uint8Array = new Uint8Array(0)): Uint8Array {
  const byte = FRAME_KIND[kind];
  if (byte === undefined) throw new FrameError('UnknownKind');
  if (body.length > MAX_BODY_BYTES) throw new FrameError('TooLarge');
  return concatBytes(Uint8Array.of(FRAME_VERSION, byte), body);
}

/** 解码顺序：长度（Empty / Short / TooLarge）→ 版本 → kind。 */
export function decodeFrame(bytes: Uint8Array): Frame {
  if (bytes.length === 0) throw new FrameError('Empty');
  if (bytes.length < FRAME_HEADER_BYTES) throw new FrameError('Short');
  if (bytes.length > MAX_FRAME_BYTES) throw new FrameError('TooLarge');
  if (bytes[0] !== FRAME_VERSION) throw new FrameError('BadVersion');
  const kind = KIND_BY_BYTE.get(bytes[1]);
  if (kind === undefined) throw new FrameError('UnknownKind');
  return { kind, body: bytes.subarray(FRAME_HEADER_BYTES) };
}

/** close 帧 body：空，或 u16_be(code) ‖ UTF-8 reason（≤ 123 B）。 */
export function encodeCloseBody(code?: number, reason = ''): Uint8Array {
  if (code === undefined) {
    if (reason) throw new FrameError('Short');
    return new Uint8Array(0);
  }
  const reasonBytes = utf8(reason);
  if (reasonBytes.length > MAX_CLOSE_REASON_BYTES) throw new FrameError('TooLarge');
  return concatBytes(u16be(code), reasonBytes);
}

export function decodeCloseBody(body: Uint8Array): { code: number; reason: string } | null {
  if (body.length === 0) return null;
  if (body.length < 2) throw new FrameError('Short');
  if (body.length - 2 > MAX_CLOSE_REASON_BYTES) throw new FrameError('TooLarge');
  return { code: (body[0] << 8) | body[1], reason: fromUtf8(body.subarray(2)) };
}
