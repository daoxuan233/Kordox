// 配对短认证串（SAS）：sas_code(h) = u32_be(HKDF(ikm = h, info = "kordox-sas-v1", L = 4)) mod 10^6，
// 显示为 6 位零填充十进制（含前导零）。h 为 XXpsk3 配对握手的 32 B handshake_hash。

import { readU32be } from './bytes';
import { hkdfSha256, INFO_SAS, KdfError } from './kdf';

export const SAS_DIGITS = 6;

export function sasNumber(handshakeHash: Uint8Array): number {
  if (handshakeHash.length !== 32) throw new KdfError('handshake hash must be 32 bytes');
  return readU32be(hkdfSha256(handshakeHash, INFO_SAS, 4)) % 10 ** SAS_DIGITS;
}

/** 6 位零填充 SAS 码。 */
export function sasCode(handshakeHash: Uint8Array): string {
  return String(sasNumber(handshakeHash)).padStart(SAS_DIGITS, '0');
}

/** 屏上分组展示：「123 456」。 */
export function formatSas(code: string): string {
  if (!/^\d{6}$/.test(code)) throw new KdfError('SAS code must be 6 digits');
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}
