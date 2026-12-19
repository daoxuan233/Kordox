// live 配对（懒块，由 live-runtime 经 import('./live-pairing.js') 按需加载）：Noise_XXpsk3（手机 = 发起方）。
// - 配对码（二维码内容）：JSON {v: 1, id: 22 字符 base64url, psk: 32 B 无填充 base64url,
//   candidates: [{proto, url}] (1..8), exp?: unix ms}；未知字段、过期或任一字段不符即拒绝；
// - 握手与 arr-ccp PairingResponder 逐字节同口径：prologue 为空，psk 位置 3；第 1 条消息载荷为空，
//   第 2 条（网关）载荷必须为空，第 3 条载荷为 PairingDevicePayload {deviceName (≤ 64 B), signPubSpki}；
// - SAS：sas_code(handshake_hash) 6 位，手机与电脑独立计算后由人工核对；核对不一致（abort）立即断链并覆写全部临时秘密；
// - 电脑端确认后，网关经配对握手的传输态下发 {deviceId}；此时才把设备 Noise 静态私钥与中继 mailboxAuthKey
//   （KEK 包裹）以及会话票据 {deviceId, gatewayStatic, afterSeq: 0, candidates} 写入 KeyStore；
//   网关的裸 close 帧（拒绝 / 过期）未经认证，只结束本次配对，不改动任何持久数据。
// 中继要求 mailboxAuthKey（由本次握手派生），故配对只经直连候选（Tailnet / 局域网 WSS）进行。
// Phase 1 R3：startPairing 接受外部 AbortSignal（任一阶段到达即 finish()）；每次 await 之后复查是否已结束——等待本机
// 签名密钥期间被中止时绝不再创建 NoiseHandshake（复查与创建、登记处于同一同步块），任何路径都不残留未销毁的握手对象。

import type { PathCandidate } from '../ccp/bindings/PathCandidate';
import type { Frame } from '../ccp/frame';
import { fromBase64Url, fromUtf8, toBase64Url, utf8, wipe } from '../crypto/bytes';
import { mailboxAuthKey } from '../crypto/kdf';
import type { KeyStore, SessionTicket } from '../crypto/keys';
import {
  createPairingInitiator,
  encodePairingDevicePayload,
  generateKeyPair,
  type CcpTransport,
  type NoiseHandshake,
} from '../crypto/noise';
import { sasCode } from '../crypto/sas';
import type { FrameLink } from '../transport/link';
import { isRelayCandidate, transportOf, type Dialer } from '../transport/path-manager';

/** 网关侧配对码有效期为 120 s（pairing.rs::begin）。 */
export const PAIRING_TIMEOUT_MS = 120_000;
export const PAIRING_OFFER_VERSION = 1;
const MAX_CANDIDATES = 8;
const MAX_URL_LENGTH = 2_048;
const OFFER_KEYS: ReadonlySet<string> = new Set(['v', 'id', 'psk', 'candidates', 'exp']);

export type PairingErrorCode = 'invalid-offer' | 'expired' | 'mismatch' | 'rejected' | 'protocol' | 'timeout' | 'closed';

export class PairingError extends Error {
  override readonly name = 'PairingError';
  constructor(
    readonly code: PairingErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface PairingOffer {
  readonly pairingId: string;
  /** 32 B 预共享密钥（二维码带出，用后覆写）。 */
  readonly psk: Uint8Array;
  readonly candidates: readonly PathCandidate[];
  readonly expiresAt: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(message: string): PairingError {
  return new PairingError('invalid-offer', message);
}

/** 解析配对码（严格）：任一字段不符抛 invalid-offer；已过期抛 expired。 */
export function parsePairingOffer(text: string, now: number): PairingOffer {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid('pairing code is not JSON');
  }
  if (!isRecord(value) || value.v !== PAIRING_OFFER_VERSION) throw invalid('unsupported pairing code version');
  if (Object.keys(value).some((key) => !OFFER_KEYS.has(key))) throw invalid('pairing code carries unknown fields');
  if (typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value.id)) throw invalid('invalid pairing id');
  let psk: Uint8Array;
  try {
    psk = fromBase64Url(typeof value.psk === 'string' ? value.psk : '', 32);
  } catch {
    throw invalid('psk must be 32 bytes of unpadded base64url');
  }
  const list = value.candidates;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CANDIDATES) {
    wipe(psk);
    throw invalid('pairing code needs 1..8 candidates');
  }
  const candidates: PathCandidate[] = [];
  for (const item of list) {
    if (
      !isRecord(item) ||
      typeof item.proto !== 'string' ||
      typeof item.url !== 'string' ||
      item.url.length > MAX_URL_LENGTH ||
      transportOf({ proto: item.proto, url: item.url }) === null
    ) {
      wipe(psk);
      throw invalid('invalid pairing candidate');
    }
    candidates.push({ proto: item.proto, url: item.url });
  }
  let expiresAt: number | null = null;
  if (value.exp !== undefined) {
    if (typeof value.exp !== 'number' || !Number.isSafeInteger(value.exp) || value.exp < 0) {
      wipe(psk);
      throw invalid('exp must be a non-negative safe integer');
    }
    expiresAt = value.exp;
    if (now >= expiresAt) {
      wipe(psk);
      throw new PairingError('expired', 'pairing code has expired');
    }
  }
  return { pairingId: value.id, psk, candidates, expiresAt };
}

/** 配对只走直连 WSS 候选（中继需要本次握手才派生的 mailboxAuthKey）。 */
export function pairingCandidates(offer: PairingOffer): PathCandidate[] {
  return offer.candidates.filter((candidate) => !isRelayCandidate(candidate) && transportOf(candidate) === 'wss');
}

/** 依次拨号直连候选，返回首条可用链路。 */
export async function dialPairingLink(dialer: Dialer<FrameLink>, offer: PairingOffer, signal: AbortSignal): Promise<FrameLink> {
  let lastError: unknown = new PairingError('closed', 'no direct candidate in the pairing code');
  for (const candidate of pairingCandidates(offer)) {
    try {
      return await dialer.dial(candidate, signal);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

interface FrameQueue {
  next(timeoutMs: number): Promise<Frame>;
  dispose(): void;
}

/** 缓冲式取帧：await 之间到达的帧不会丢失；链路关闭或超时即拒绝。 */
function frameQueue(link: FrameLink): FrameQueue {
  const queue: Frame[] = [];
  let waiter: { resolve(frame: Frame): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | null = null;
  let closedError: PairingError | null = null;
  const settle = (): typeof waiter => {
    const current = waiter;
    waiter = null;
    if (current) globalThis.clearTimeout(current.timer);
    return current;
  };
  const detachFrame = link.onFrame((frame) => {
    const current = settle();
    if (current) current.resolve(frame);
    else queue.push(frame);
  });
  const detachClose = link.onCloseInfo((info) => {
    closedError = new PairingError('closed', `pairing link closed (${info.cause})`);
    settle()?.reject(closedError);
  });
  return {
    next(timeoutMs) {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      if (closedError) return Promise.reject(closedError);
      return new Promise<Frame>((resolve, reject) => {
        const timer = globalThis.setTimeout(() => {
          waiter = null;
          reject(new PairingError('timeout', 'pairing timed out'));
        }, timeoutMs);
        waiter = { resolve, reject, timer };
      });
    },
    dispose() {
      detachFrame();
      detachClose();
      settle()?.reject(new PairingError('closed', 'pairing aborted'));
      queue.length = 0;
    },
  };
}

function unexpected(frame: Frame): PairingError {
  return frame.kind === 'close'
    ? new PairingError('rejected', 'the computer ended the pairing')
    : new PairingError('protocol', `unexpected ${frame.kind} frame during pairing`);
}

/** 网关确认消息：{deviceId}（1..128 字符）；其余字段忽略。 */
function parseConfirmation(text: string): string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PairingError('protocol', 'pairing confirmation is not JSON');
  }
  const deviceId = isRecord(value) ? value.deviceId : undefined;
  if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 128) {
    throw new PairingError('protocol', 'pairing confirmation carries no deviceId');
  }
  return deviceId;
}

export interface PairingOptions {
  readonly link: FrameLink;
  readonly offer: PairingOffer;
  readonly keyStore: KeyStore;
  /** 设备显示名（≤ 64 B UTF-8）。 */
  readonly deviceName: string;
  readonly timeoutMs?: number;
  /**
   * 外部中止（界面放弃 / 重新开始 / 撤权清理）：任一阶段到达即同步结束本次配对（含等待本机签名密钥期间），
   * 覆写全部临时秘密并断链；已中止的 signal 传入即直接拒绝。
   */
  readonly signal?: AbortSignal;
}

export interface PairingResult {
  readonly deviceId: string;
  readonly ticket: SessionTicket;
}

export interface PairingHandshake {
  /** 6 位核对码（与电脑屏幕上的核对码逐位比对）。 */
  readonly sas: string;
  readonly gatewayStatic: Uint8Array;
  /** 用户核对一致后调用：等待电脑端确认（deviceId），随后写入密钥与会话票据。 */
  confirm(): Promise<PairingResult>;
  /** 核对不一致或取消：断链并覆写全部临时秘密。 */
  abort(): void;
}

/** XXpsk3 三条握手消息 → SAS；返回的 confirm() / abort() 二选一结束本次配对。 */
export async function startPairing(options: PairingOptions): Promise<PairingHandshake> {
  const { link, offer, keyStore } = options;
  const timeoutMs = options.timeoutMs ?? PAIRING_TIMEOUT_MS;
  if (utf8(options.deviceName).length > 64) throw new PairingError('invalid-offer', 'device name exceeds 64 bytes');
  const frames = frameQueue(link);
  const staticKeyPair = generateKeyPair();
  const psk = offer.psk.slice();
  const secrets: Uint8Array[] = [staticKeyPair.privateKey, psk, offer.psk];
  let transport: CcpTransport | null = null;
  let initiator: NoiseHandshake | null = null;
  let finished = false;
  const { signal } = options;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    signal?.removeEventListener('abort', finish);
    for (const secret of secrets) wipe(secret);
    // 握手未完成即结束（超时 / 拒绝 / 中止）：同步覆写临时私钥、链密钥与握手 CipherState。
    initiator?.destroy();
    transport?.destroy();
    frames.dispose();
    link.close();
  };
  const failWith = (error: unknown): Error => {
    finish();
    if (error instanceof PairingError) return error;
    return new PairingError('protocol', error instanceof Error ? error.message : String(error));
  };
  /** 每次 await 之后复查：期间已中止 / 结束即放弃后续步骤（finish() 已覆写秘密并销毁已建的握手对象）。 */
  const ensureActive = (): void => {
    if (finished) throw new PairingError('closed', 'pairing aborted');
  };
  signal?.addEventListener('abort', finish, { once: true });
  if (signal?.aborted) finish();

  try {
    ensureActive();
    const signing = await keyStore.getOrCreateSigningKey();
    // R3：等待签名密钥期间被中止——finish() 已执行且不会再执行，此时绝不再创建握手对象（否则无人销毁）。
    // 复查与「创建 + 登记到 initiator」处于同一同步块：finish() 只可能发生在其之前（不创建）或之后（随之销毁）。
    ensureActive();
    const handshake = createPairingInitiator({ prologue: new Uint8Array(0), psk, staticKeyPair });
    initiator = handshake;
    link.send('noise_handshake', handshake.writeMessage());
    const second = await frames.next(timeoutMs);
    ensureActive();
    if (second.kind !== 'noise_handshake') throw unexpected(second);
    if (handshake.readMessage(second.body).length !== 0) {
      throw new PairingError('protocol', 'gateway pairing reply must carry an empty payload');
    }
    link.send(
      'noise_handshake',
      handshake.writeMessage(encodePairingDevicePayload({ deviceName: options.deviceName, signPubSpki: toBase64Url(signing.spki) })),
    );
    const handshakeHash = handshake.handshakeHash;
    secrets.push(handshakeHash);
    const gatewayStatic = handshake.remoteStaticKey;
    if (!gatewayStatic) throw new PairingError('protocol', 'gateway static key missing');
    transport = handshake.intoTransport();
    const sas = sasCode(handshakeHash);
    const session = transport;

    return {
      sas,
      gatewayStatic: gatewayStatic.slice(),
      async confirm(): Promise<PairingResult> {
        if (finished) throw new PairingError('closed', 'pairing already ended');
        try {
          const frame = await frames.next(timeoutMs);
          ensureActive();
          if (frame.kind !== 'noise_transport') throw unexpected(frame);
          const deviceId = parseConfirmation(fromUtf8(session.decrypt(frame.body)));
          const mailboxKey = mailboxAuthKey(handshakeHash);
          secrets.push(mailboxKey);
          // 写入期间被中止：秘密已被覆写，不再把（已清零的）密钥与票据继续落盘。
          await keyStore.storeNoiseStatic(staticKeyPair.privateKey);
          ensureActive();
          await keyStore.storeMailboxKey(mailboxKey);
          ensureActive();
          const ticket: SessionTicket = {
            deviceId,
            gatewayStatic: toBase64Url(gatewayStatic),
            afterSeq: 0,
            candidates: offer.candidates.map((candidate) => ({ proto: candidate.proto, url: candidate.url })),
          };
          await keyStore.storeSessionTicket(ticket);
          finish();
          return { deviceId, ticket };
        } catch (error) {
          throw failWith(error);
        }
      },
      abort(): void {
        finish();
      },
    };
  } catch (error) {
    throw failWith(error);
  }
}
