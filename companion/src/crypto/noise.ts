// Noise Protocol Framework（rev 34）的最小实现：Noise_XXpsk3_25519_ChaChaPoly_SHA256（配对）与
// Noise_IK_25519_ChaChaPoly_SHA256（会话）。手机恒为发起方；网关侧由 crates/arr-ccp（snow）实现，
// 两端经 crates/arr-ccp/vectors/noise-*.json 逐字节互证。
//
// - DH：X25519（@noble/curves），全零共享密钥由库拒绝；
// - AEAD：ChaCha20-Poly1305（@noble/ciphers），nonce = 4 B 零 ‖ u64_le(n)；
// - HASH：SHA-256 / HMAC-SHA256（@noble/hashes），Noise HKDF 按规范 §4.3；
// - REKEY：ENCRYPT(k, 2^64 − 1, ε, 32 B 零) 取前 32 B，nonce 不归零（与 snow 一致）；
// - 单条 Noise 消息 ≤ 65,535 B；CCP 传输明文 ≤ 65,517 B（65,535 − 2 B 帧头 − 16 B 标签）。

import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { x25519 } from '@noble/curves/ed25519';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha2';
import { concatBytes, u16be, utf8, wipe } from './bytes';
import { canonicalBytes } from './jcs';

export const PROTOCOL_XXPSK3 = 'Noise_XXpsk3_25519_ChaChaPoly_SHA256';
export const PROTOCOL_IK = 'Noise_IK_25519_ChaChaPoly_SHA256';
export const NOISE_MAX_MESSAGE = 65_535;
export const TAG_LENGTH = 16;
/** CCP 帧上限 65,535 B 含 2 B 帧头，故传输明文上限为 65,535 − 2 − 16。 */
export const CCP_MAX_PLAINTEXT = 65_517;
/** 双向传输消息合计 2^20 条即需要 rekey（与 arr-ccp REKEY_INTERVAL = 1 << 20 同口径，不分方向）。 */
export const REKEY_INTERVAL = 2 ** 20;

const DHLEN = 32;
const HASHLEN = 32;
const EMPTY = new Uint8Array(0);

export class NoiseError extends Error {
  override readonly name = 'NoiseError';
}

export interface NoiseKeyPair {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
}

export function keyPairFromPrivate(privateKey: Uint8Array): NoiseKeyPair {
  if (privateKey.length !== DHLEN) throw new NoiseError('X25519 private key must be 32 bytes');
  return { privateKey: privateKey.slice(), publicKey: x25519.getPublicKey(privateKey) };
}

export function generateKeyPair(): NoiseKeyPair {
  return keyPairFromPrivate(x25519.utils.randomPrivateKey());
}

function dh(local: NoiseKeyPair, remotePublic: Uint8Array): Uint8Array {
  if (remotePublic.length !== DHLEN) throw new NoiseError('X25519 public key must be 32 bytes');
  return x25519.getSharedSecret(local.privateKey, remotePublic);
}

function nonce(n: number): Uint8Array {
  const out = new Uint8Array(12);
  const view = new DataView(out.buffer);
  view.setUint32(4, n % 2 ** 32, true);
  view.setUint32(8, Math.floor(n / 2 ** 32), true);
  return out;
}

/** 2^64 − 1：REKEY 专用 nonce。 */
const MAX_NONCE = Uint8Array.of(0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff);

function hmacSha256(k: Uint8Array, data: Uint8Array): Uint8Array {
  return hmac(sha256, k, data);
}

/** Noise HKDF（规范 §4.3）：返回 2 或 3 个 32 B 输出。 */
function noiseHkdf(chainingKey: Uint8Array, ikm: Uint8Array, outputs: 2 | 3): Uint8Array[] {
  const tempKey = hmacSha256(chainingKey, ikm);
  const out1 = hmacSha256(tempKey, Uint8Array.of(0x01));
  const out2 = hmacSha256(tempKey, concatBytes(out1, Uint8Array.of(0x02)));
  if (outputs === 2) return [out1, out2];
  const out3 = hmacSha256(tempKey, concatBytes(out2, Uint8Array.of(0x03)));
  return [out1, out2, out3];
}

export class CipherState {
  private k: Uint8Array | null = null;
  private n = 0;

  initializeKey(k: Uint8Array | null): void {
    wipe(this.k);
    this.k = k ? k.slice(0, 32) : null;
    this.n = 0;
  }

  hasKey(): boolean {
    return this.k !== null;
  }

  /** 已用 nonce 计数（下一条消息的 n）。 */
  get nonce(): number {
    return this.n;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.k === null) return plaintext.slice();
    if (this.n >= Number.MAX_SAFE_INTEGER) throw new NoiseError('nonce exhausted');
    const ciphertext = chacha20poly1305(this.k, nonce(this.n), ad).encrypt(plaintext);
    this.n += 1;
    return ciphertext;
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.k === null) return ciphertext.slice();
    if (this.n >= Number.MAX_SAFE_INTEGER) throw new NoiseError('nonce exhausted');
    let plaintext: Uint8Array;
    try {
      plaintext = chacha20poly1305(this.k, nonce(this.n), ad).decrypt(ciphertext);
    } catch {
      throw new NoiseError('decryption failed');
    }
    this.n += 1;
    return plaintext;
  }

  rekey(): void {
    if (this.k === null) throw new NoiseError('cannot rekey without a key');
    const ciphertext = chacha20poly1305(this.k, MAX_NONCE, EMPTY).encrypt(new Uint8Array(32));
    this.initializeKeyKeepingNonce(ciphertext.slice(0, 32));
  }

  private initializeKeyKeepingNonce(k: Uint8Array): void {
    wipe(this.k);
    this.k = k;
  }

  destroy(): void {
    wipe(this.k);
    this.k = null;
  }
}

class SymmetricState {
  readonly cipher = new CipherState();
  private ck: Uint8Array;
  private h: Uint8Array;

  constructor(protocolName: string) {
    const name = utf8(protocolName);
    if (name.length <= HASHLEN) {
      this.h = new Uint8Array(HASHLEN);
      this.h.set(name);
    } else {
      this.h = sha256(name);
    }
    this.ck = this.h.slice();
  }

  get handshakeHash(): Uint8Array {
    return this.h.slice();
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, tempK] = noiseHkdf(this.ck, ikm, 2);
    this.ck = ck;
    this.cipher.initializeKey(tempK);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(concatBytes(this.h, data));
  }

  mixKeyAndHash(ikm: Uint8Array): void {
    const [ck, tempH, tempK] = noiseHkdf(this.ck, ikm, 3);
    this.ck = ck;
    this.mixHash(tempH);
    this.cipher.initializeKey(tempK);
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = noiseHkdf(this.ck, EMPTY, 2);
    const c1 = new CipherState();
    const c2 = new CipherState();
    c1.initializeKey(k1);
    c2.initializeKey(k2);
    wipe(this.ck);
    this.cipher.destroy();
    return [c1, c2];
  }

  /** 幂等：覆写链密钥 ck 与握手哈希 h，并销毁握手阶段的 CipherState（split 出的传输态不受影响）。 */
  destroy(): void {
    wipe(this.ck);
    wipe(this.h);
    this.cipher.destroy();
  }
}

type Token = 'e' | 's' | 'ee' | 'es' | 'se' | 'ss' | 'psk';

interface PatternSpec {
  readonly protocolName: string;
  /** 响应方静态公钥是否为预消息（IK 的 `<- s`）。 */
  readonly responderStaticPremessage: boolean;
  readonly messages: readonly (readonly Token[])[];
  readonly psk: boolean;
}

export type HandshakePattern = 'XXpsk3' | 'IK';

const PATTERNS: Readonly<Record<HandshakePattern, PatternSpec>> = {
  XXpsk3: {
    protocolName: PROTOCOL_XXPSK3,
    responderStaticPremessage: false,
    messages: [['e'], ['e', 'ee', 's', 'es'], ['s', 'se', 'psk']],
    psk: true,
  },
  IK: {
    protocolName: PROTOCOL_IK,
    responderStaticPremessage: true,
    messages: [
      ['e', 'es', 's', 'ss'],
      ['e', 'ee', 'se'],
    ],
    psk: false,
  },
};

export interface HandshakeOptions {
  readonly pattern: HandshakePattern;
  readonly initiator: boolean;
  readonly prologue: Uint8Array;
  /** 本端静态密钥对。 */
  readonly staticKeyPair: NoiseKeyPair;
  /** 对端静态公钥：IK 发起方必填（预消息）。 */
  readonly remoteStatic?: Uint8Array;
  /** XXpsk3 预共享密钥（32 B，psk 位置 3）。 */
  readonly psk?: Uint8Array;
  /**
   * 仅供黄金向量重放：固定本端临时私钥。正式路径一律缺省（运行期随机生成）。
   */
  readonly fixedEphemeralForTesting?: Uint8Array;
}

export class NoiseHandshake {
  private readonly spec: PatternSpec;
  private readonly symmetric: SymmetricState;
  private readonly initiator: boolean;
  private readonly s: NoiseKeyPair;
  private e: NoiseKeyPair | null = null;
  private rs: Uint8Array | null;
  private re: Uint8Array | null = null;
  private readonly psk: Uint8Array | null;
  private readonly fixedEphemeral: Uint8Array | null;
  private index = 0;
  private failed = false;

  constructor(options: HandshakeOptions) {
    this.spec = PATTERNS[options.pattern];
    this.initiator = options.initiator;
    this.s = options.staticKeyPair;
    this.rs = options.remoteStatic ? options.remoteStatic.slice() : null;
    this.fixedEphemeral = options.fixedEphemeralForTesting?.slice() ?? null;
    if (this.spec.psk) {
      if (!options.psk || options.psk.length !== 32) throw new NoiseError('psk must be 32 bytes');
      this.psk = options.psk.slice();
    } else {
      if (options.psk) throw new NoiseError('pattern does not take a psk');
      this.psk = null;
    }
    if (this.spec.responderStaticPremessage && this.initiator && this.rs === null) {
      throw new NoiseError('IK initiator requires the responder static public key');
    }

    this.symmetric = new SymmetricState(this.spec.protocolName);
    this.symmetric.mixHash(options.prologue);
    if (this.spec.responderStaticPremessage) {
      const responderStatic = this.initiator ? this.rs : this.s.publicKey;
      if (!responderStatic || responderStatic.length !== DHLEN) {
        throw new NoiseError('invalid responder static key');
      }
      this.symmetric.mixHash(responderStatic);
    }
  }

  get isComplete(): boolean {
    return this.index >= this.spec.messages.length;
  }

  /** 当前轮到本端写消息。 */
  get isMyTurn(): boolean {
    return !this.isComplete && (this.index % 2 === 0) === this.initiator;
  }

  get handshakeHash(): Uint8Array {
    return this.symmetric.handshakeHash;
  }

  /** 握手过程中学到的对端静态公钥。 */
  get remoteStaticKey(): Uint8Array | null {
    return this.rs ? this.rs.slice() : null;
  }

  /**
   * 握手失败：经 destroy() 置失败态并立即清零全部握手秘密（静态密钥对归调用方所有，不在此擦除），
   * 返回待抛出的 NoiseError；此后任何读写都在 guard() 处以「handshake already failed」拒绝。
   */
  private fail(error: unknown): NoiseError {
    this.destroy();
    return error instanceof NoiseError ? error : new NoiseError(String(error));
  }

  /**
   * 幂等销毁（撤权、握手超时、外部断链时由调用方同步调用）：覆写临时私钥 e、psk、固定临时私钥（向量重放用）、
   * 链密钥 ck 与握手哈希，销毁握手 CipherState 并置失败态；此后任何读写都在 guard() 处拒绝。
   * 静态密钥对归调用方所有，不在此擦除；intoTransport() 之后调用不影响已切出的传输态。
   */
  destroy(): void {
    this.failed = true;
    wipe(this.e?.privateKey);
    wipe(this.psk);
    wipe(this.fixedEphemeral);
    this.symmetric.destroy();
  }

  /** 已销毁或已失败（不可再读写）。 */
  get isDestroyed(): boolean {
    return this.failed;
  }

  private guard(write: boolean): readonly Token[] {
    if (this.failed) throw new NoiseError('handshake already failed');
    if (this.isComplete) throw new NoiseError('handshake already complete');
    if (this.isMyTurn !== write) throw new NoiseError(write ? 'not our turn to write' : 'not our turn to read');
    return this.spec.messages[this.index];
  }

  private dhToken(token: 'ee' | 'es' | 'se' | 'ss'): Uint8Array {
    const e = this.e;
    const re = this.re;
    const rs = this.rs;
    const need = <T>(value: T | null): T => {
      if (value === null) throw new NoiseError(`missing key for ${token}`);
      return value;
    };
    switch (token) {
      case 'ee':
        return dh(need(e), need(re));
      case 'es':
        return this.initiator ? dh(need(e), need(rs)) : dh(this.s, need(re));
      case 'se':
        return this.initiator ? dh(this.s, need(re)) : dh(need(e), need(rs));
      case 'ss':
        return dh(this.s, need(rs));
    }
  }

  writeMessage(payload: Uint8Array = EMPTY): Uint8Array {
    const tokens = this.guard(true);
    try {
      const parts: Uint8Array[] = [];
      for (const token of tokens) {
        switch (token) {
          case 'e': {
            this.e = this.fixedEphemeral ? keyPairFromPrivate(this.fixedEphemeral) : generateKeyPair();
            parts.push(this.e.publicKey);
            this.symmetric.mixHash(this.e.publicKey);
            if (this.spec.psk) this.symmetric.mixKey(this.e.publicKey);
            break;
          }
          case 's':
            parts.push(this.symmetric.encryptAndHash(this.s.publicKey));
            break;
          case 'psk':
            this.symmetric.mixKeyAndHash(this.psk as Uint8Array);
            break;
          default:
            this.symmetric.mixKey(this.dhToken(token));
        }
      }
      parts.push(this.symmetric.encryptAndHash(payload));
      const message = concatBytes(...parts);
      if (message.length > NOISE_MAX_MESSAGE) throw new NoiseError('handshake message too large');
      this.index += 1;
      return message;
    } catch (error) {
      throw this.fail(error);
    }
  }

  readMessage(message: Uint8Array): Uint8Array {
    const tokens = this.guard(false);
    try {
      if (message.length > NOISE_MAX_MESSAGE) throw new NoiseError('handshake message too large');
      let offset = 0;
      const take = (length: number): Uint8Array => {
        if (offset + length > message.length) throw new NoiseError('handshake message truncated');
        const part = message.slice(offset, offset + length);
        offset += length;
        return part;
      };
      for (const token of tokens) {
        switch (token) {
          case 'e': {
            this.re = take(DHLEN);
            this.symmetric.mixHash(this.re);
            if (this.spec.psk) this.symmetric.mixKey(this.re);
            break;
          }
          case 's': {
            const length = this.symmetric.cipher.hasKey() ? DHLEN + TAG_LENGTH : DHLEN;
            this.rs = this.symmetric.decryptAndHash(take(length));
            break;
          }
          case 'psk':
            this.symmetric.mixKeyAndHash(this.psk as Uint8Array);
            break;
          default:
            this.symmetric.mixKey(this.dhToken(token));
        }
      }
      const payload = this.symmetric.decryptAndHash(message.slice(offset));
      this.index += 1;
      return payload;
    } catch (error) {
      throw this.fail(error);
    }
  }

  /** 握手完成后切换为传输态；本对象随即不可再用。 */
  intoTransport(options: { rekeyInterval?: number } = {}): CcpTransport {
    if (!this.isComplete) throw new NoiseError('handshake not complete');
    const handshakeHash = this.symmetric.handshakeHash;
    const [c1, c2] = this.symmetric.split();
    if (this.e) wipe(this.e.privateKey);
    wipe(this.psk);
    const [send, recv] = this.initiator ? [c1, c2] : [c2, c1];
    return new CcpTransport(send, recv, handshakeHash, this.rs, options.rekeyInterval ?? REKEY_INTERVAL);
  }
}

/**
 * 传输态：nonce 单调递增。换钥计数与 crates/arr-ccp/src/noise.rs 的 CcpTransport 完全一致——
 * 单一计数器累计「双向消息总数」（每次 encrypt 与 decrypt 各 +1），达到 rekeyInterval 即 needsRekey()；
 * rekey() 原地轮换收发两把密钥（nonce 不归零）并清零计数。两端须在同一有序消息边界上调用 rekey()
 * （ccp-session 在每次 encrypt / decrypt 之后立即判定，与 arr-kernel session.rs 的 Live::rekey 同序）。
 */
export class CcpTransport {
  /** 自上次换钥以来的双向消息总数（arr-ccp: messages）。 */
  private messages = 0;
  /** destroy() 之后 CipherState 的 k = null；若不拦截，encrypt 会退化为明文直通，故一律拒绝。 */
  private destroyed = false;

  constructor(
    private readonly send: CipherState,
    private readonly recv: CipherState,
    readonly handshakeHash: Uint8Array,
    readonly remoteStatic: Uint8Array | null,
    private readonly rekeyInterval: number = REKEY_INTERVAL,
  ) {
    if (!Number.isSafeInteger(rekeyInterval) || rekeyInterval < 1) {
      throw new NoiseError('invalid rekey interval');
    }
  }

  get sendNonce(): number {
    return this.send.nonce;
  }

  get receiveNonce(): number {
    return this.recv.nonce;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  private ensureLive(): void {
    if (this.destroyed) throw new NoiseError('transport destroyed');
  }

  encrypt(plaintext: Uint8Array): Uint8Array {
    this.ensureLive();
    if (plaintext.length > CCP_MAX_PLAINTEXT) throw new NoiseError('plaintext exceeds 65,517 bytes');
    const ciphertext = this.send.encryptWithAd(EMPTY, plaintext);
    this.messages += 1;
    return ciphertext;
  }

  decrypt(ciphertext: Uint8Array): Uint8Array {
    this.ensureLive();
    if (ciphertext.length > CCP_MAX_PLAINTEXT + TAG_LENGTH) {
      throw new NoiseError('ciphertext exceeds the CCP frame budget');
    }
    const plaintext = this.recv.decryptWithAd(EMPTY, ciphertext);
    this.messages += 1;
    return plaintext;
  }

  /** 自上次换钥以来的双向消息总数。 */
  get messagesSinceRekey(): number {
    return this.messages;
  }

  /** arr-ccp: needs_rekey() = messages ≥ REKEY_INTERVAL（双向合计，不分方向）。 */
  needsRekey(): boolean {
    return this.messages >= this.rekeyInterval;
  }

  /** arr-ccp: rekey() = rekey_outgoing + rekey_incoming，计数清零（nonce 不归零）。 */
  rekey(): void {
    this.ensureLive();
    this.send.rekey();
    this.recv.rekey();
    this.messages = 0;
  }

  /** 单方向轮换（黄金向量逐步重放用；会话路径一律走 rekey()）。 */
  rekeyOutgoing(): void {
    this.ensureLive();
    this.send.rekey();
    this.messages = 0;
  }

  rekeyIncoming(): void {
    this.ensureLive();
    this.recv.rekey();
    this.messages = 0;
  }

  /** 幂等：清零双向密钥，此后 encrypt / decrypt 一律抛错（撤权与换路径时调用）。 */
  destroy(): void {
    this.destroyed = true;
    this.send.destroy();
    this.recv.destroy();
  }
}

// ── CCP 握手前导与载荷 ────────────────────────────────────────────────────────────

/** IK prologue 路径标签：LAN = 1、Tailnet = 2、中继 = 3。 */
export const PATH_TAG = { lan: 1, tailnet: 2, relay: 3 } as const;
export type PathTagName = keyof typeof PATH_TAG;
export type PathTag = (typeof PATH_TAG)[PathTagName];

const IK_PROLOGUE_LABEL = 'kordox-ccp/1';
/** 非 WebRTC 路径（Tailnet WSS / 中继）两端指纹均为 32 × 0x00。 */
export const ZERO_FINGERPRINT: Uint8Array = new Uint8Array(32);

export interface IkPrologueInput {
  readonly deviceId: string;
  readonly pathTag: PathTag;
  /** IK 发起方（手机）DTLS 证书 SHA-256 指纹。 */
  readonly dtlsFpInitiator: Uint8Array;
  /** IK 响应方（网关）DTLS 证书 SHA-256 指纹。 */
  readonly dtlsFpResponder: Uint8Array;
}

/**
 * IK prologue = "kordox-ccp/1" ‖ 0x1f ‖ u16_be(byte_len(deviceId)) ‖ utf8(deviceId) ‖ u8(pathTag)
 *             ‖ dtlsFpInitiator (32 B) ‖ dtlsFpResponder (32 B)。
 * 指纹按角色绝对序排列；byte_len 为 UTF-8 字节数（不是字符数或 UTF-16 码元数）。
 */
export function encodeIkPrologue(input: IkPrologueInput): Uint8Array {
  const id = utf8(input.deviceId);
  if (id.length === 0 || id.length > 0xffff) throw new NoiseError('deviceId must be 1..65535 UTF-8 bytes');
  if (!Object.values(PATH_TAG).includes(input.pathTag)) throw new NoiseError('invalid path tag');
  if (input.dtlsFpInitiator.length !== 32 || input.dtlsFpResponder.length !== 32) {
    throw new NoiseError('DTLS fingerprints must be 32 bytes');
  }
  return concatBytes(
    utf8(IK_PROLOGUE_LABEL),
    Uint8Array.of(0x1f),
    u16be(id.length),
    id,
    Uint8Array.of(input.pathTag),
    input.dtlsFpInitiator,
    input.dtlsFpResponder,
  );
}

/**
 * 节点视角编码：调用方只知道「本端 / 对端」指纹，按自身角色映射回绝对序。
 * initiator 视角与 responder 视角对同一会话必须得到同一字节串。
 */
export function encodeIkPrologueFromView(
  view: 'initiator' | 'responder',
  input: {
    readonly deviceId: string;
    readonly pathTag: PathTag;
    readonly localFingerprint: Uint8Array;
    readonly remoteFingerprint: Uint8Array;
  },
): Uint8Array {
  const local = input.localFingerprint;
  const remote = input.remoteFingerprint;
  return encodeIkPrologue({
    deviceId: input.deviceId,
    pathTag: input.pathTag,
    dtlsFpInitiator: view === 'initiator' ? local : remote,
    dtlsFpResponder: view === 'initiator' ? remote : local,
  });
}

/** IK 第 1 条消息载荷：恰为 {deviceId, afterSeq, clientNonce}（网关 deny_unknown_fields）。 */
export interface IkInitPayload {
  readonly deviceId: string;
  readonly afterSeq: number;
  readonly clientNonce: string;
}

/**
 * 以 JCS（RFC 8785，键按 UTF-16 码元序）编码，与网关 serde 输出逐字节一致：
 * `{"afterSeq":…,"clientNonce":…,"deviceId":…}`（noise-ik.json 第 1 条握手消息载荷）。
 */
export function encodeIkInitPayload(payload: IkInitPayload): Uint8Array {
  if (!Number.isSafeInteger(payload.afterSeq) || payload.afterSeq < 0) {
    throw new NoiseError('afterSeq must be a non-negative safe integer');
  }
  const { deviceId, afterSeq, clientNonce } = payload;
  return canonicalBytes({ deviceId, afterSeq, clientNonce });
}

/** XX 第 3 条消息载荷：PairingDevicePayload { deviceName (≤ 64 B), signPubSpki }。 */
export interface PairingDevicePayload {
  readonly deviceName: string;
  readonly signPubSpki: string;
}

export function encodePairingDevicePayload(payload: PairingDevicePayload): Uint8Array {
  if (utf8(payload.deviceName).length > 64) throw new NoiseError('deviceName exceeds 64 bytes');
  const { deviceName, signPubSpki } = payload;
  return canonicalBytes({ deviceName, signPubSpki });
}

/** 手机侧配对握手（XXpsk3 发起方，psk 位置 3）。 */
export function createPairingInitiator(options: {
  readonly prologue: Uint8Array;
  readonly psk: Uint8Array;
  readonly staticKeyPair: NoiseKeyPair;
}): NoiseHandshake {
  return new NoiseHandshake({ pattern: 'XXpsk3', initiator: true, ...options });
}

/** 手机侧会话握手（IK 发起方）。 */
export function createSessionInitiator(options: {
  readonly prologue: IkPrologueInput;
  readonly staticKeyPair: NoiseKeyPair;
  readonly gatewayStatic: Uint8Array;
}): NoiseHandshake {
  return new NoiseHandshake({
    pattern: 'IK',
    initiator: true,
    prologue: encodeIkPrologue(options.prologue),
    staticKeyPair: options.staticKeyPair,
    remoteStatic: options.gatewayStatic,
  });
}
