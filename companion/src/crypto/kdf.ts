// HKDF-SHA256 / HMAC-SHA256 派生（字节口径以 docs/V1.2/m2/ccp-frame-v1.md §3 为准）：
// - salt 为零长度字节串（RFC 5869 下等价于 32 B 全零）；info 为 ASCII 标签、不含结尾 NUL；输出长度 L 显式给出；
// - session_id(h)        = HKDF(h, "kordox-session-v1", 16)
// - mailbox_auth_key(h)  = HKDF(h_pair, "kordox-relay-mailbox-v1", 32)
// - role_proof(k, r, m)  = HMAC-SHA256(k, "kordox-relay-v1" ‖ 0x1f ‖ role ‖ 0x1f ‖ u64_be(minute))
// SAS 码见 ./sas.ts。

import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha2';
import { concatBytes, fromBase64Url, toBase64Url, u64be, utf8 } from './bytes';

const EMPTY_SALT = new Uint8Array(0);
const SEP = Uint8Array.of(0x1f);

export const INFO_SAS = 'kordox-sas-v1';
export const INFO_SESSION = 'kordox-session-v1';
export const INFO_MAILBOX = 'kordox-relay-mailbox-v1';
export const ROLE_PROOF_LABEL = 'kordox-relay-v1';

export type RelayRole = 'gw' | 'dev';

export class KdfError extends Error {
  override readonly name = 'KdfError';
}

function requireLength(bytes: Uint8Array, length: number, label: string): void {
  if (bytes.length !== length) throw new KdfError(`${label} must be ${length} bytes`);
}

/** HKDF-SHA256，salt 固定为零长度字节串。 */
export function hkdfSha256(ikm: Uint8Array, info: string | Uint8Array, length: number): Uint8Array {
  const infoBytes = typeof info === 'string' ? utf8(info) : info;
  return hkdf(sha256, ikm, EMPTY_SALT, infoBytes, length);
}

export function hmacSha256(keyBytes: Uint8Array, message: Uint8Array): Uint8Array {
  return hmac(sha256, keyBytes, message);
}

/** 16 B 会话 ID（输入为 IK 握手的 32 B handshake_hash）。 */
export function sessionIdFromHandshake(handshakeHash: Uint8Array): Uint8Array {
  requireLength(handshakeHash, 32, 'handshake hash');
  return hkdfSha256(handshakeHash, INFO_SESSION, 16);
}

/** 中继邮箱注册值（输入为 XXpsk3 配对握手的 32 B handshake_hash）。 */
export function mailboxAuthKey(pairingHandshakeHash: Uint8Array): Uint8Array {
  requireLength(pairingHandshakeHash, 32, 'pairing handshake hash');
  return hkdfSha256(pairingHandshakeHash, INFO_MAILBOX, 32);
}

/** 当前分钟：floor(unix_ms / 60000)。 */
export function relayMinute(unixMs: number): number {
  if (!Number.isSafeInteger(unixMs) || unixMs < 0) throw new KdfError('invalid unix time');
  return Math.floor(unixMs / 60_000);
}

/** roleProof = HMAC-SHA256(mailboxAuthKey, "kordox-relay-v1" ‖ 0x1f ‖ role ‖ 0x1f ‖ u64_be(minute))。 */
export function roleProof(mailboxKey: Uint8Array, role: RelayRole, minute: number): Uint8Array {
  requireLength(mailboxKey, 32, 'mailbox auth key');
  if (role !== 'gw' && role !== 'dev') throw new KdfError('role must be gw or dev');
  const message = concatBytes(utf8(ROLE_PROOF_LABEL), SEP, utf8(role), SEP, u64be(minute));
  return hmacSha256(mailboxKey, message);
}

/** 中继查询参数：role / minute（十进制）/ proof（43 字符无填充 base64url）。 */
export function roleProofQuery(
  mailboxKey: Uint8Array,
  role: RelayRole,
  unixMs: number,
): { role: RelayRole; minute: string; proof: string } {
  const minute = relayMinute(unixMs);
  return { role, minute: String(minute), proof: toBase64Url(roleProof(mailboxKey, role, minute)) };
}

/** mailboxId：16 B 无填充 base64url（22 字符），严格校验。 */
export function parseMailboxId(text: string): Uint8Array {
  if (text.length !== 22) throw new KdfError('mailboxId must be 22 characters');
  return fromBase64Url(text, 16);
}
