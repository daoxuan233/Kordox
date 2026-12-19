// 每条路径上的 CCP 会话（PathManager 的 SessionHooks 实现）：换路径 = 新 IK 会话 + companion.hello{afterSeq}。
// 1. Noise IK（手机 = 发起方）：prologue 绑定 deviceId、路径标签（WebRTC = LAN / WSS = Tailnet / 中继）与
//    DTLS 指纹（非 WebRTC 路径两端 32 × 0x00）；第 1 条消息载荷恰为 {deviceId, afterSeq, clientNonce}；
// 2. 传输态：JSON-RPC 明文经 CcpTransport 加密后以 noise_transport 帧发送；解密失败、握手后再收握手帧
//    即协议违规并关闭链路；
// 3. 换钥（R2，与 crates/arr-ccp/src/noise.rs CcpTransport 及 arr-kernel session.rs Live::rekey 完全一致）：
//    每次 encrypt / decrypt 之后立即判定「双向消息总数 ≥ REKEY_INTERVAL」，命中即在原会话上原地轮换收发两把密钥
//    并清零计数（先换钥再发帧）；不再以关闭会话代替换钥，双向交错的 RPC 与通知不会被误判为解密失败；
// 4. 撤权（R2）：只有经 Noise IK 解密认证的 session.closing{reason: DEVICE_REVOKED} 通知或 RPC DEVICE_REVOKED
//    错误才触发 DeviceRevocation.revoke()（同步拒签、销毁传输态、断链，再清空 IndexedDB）；
//    未加密的裸 close 帧（握手完成前或会话期间）一律只断链、绝不触发擦除；close 帧 body 畸形（含非法 UTF-8
//    原因串）同样立即断链；
// 5. 撤权竞态（R2）：设备静态密钥异步返回后、握手应答到达后各复查一次撤权态；握手进行中收到撤权立即覆写
//    静态私钥、中止在途握手并断链；
//    Phase 1 R2：撤权、握手超时与外部断链在拒绝之前同步调用 NoiseHandshake.destroy()（临时私钥 e、链密钥 ck、
//    握手 CipherState 立即覆写），握手函数退出时（含成功）再幂等销毁一次；
// 6. companion.hello 之后返回会话；ping = companion.ping（心跳 / 静默探测共用）。

import type { CompanionHelloResult } from '../ccp/bindings/CompanionHelloResult';
import { CcpClient, type RpcChannel } from '../ccp/client';
import type { CcpErrorHooks, RevocationSignal } from '../ccp/errors';
import { decodeCloseBody, FrameError, type Frame } from '../ccp/frame';
import { EncodingError, fromUtf8, toBase64Url, utf8, wipe } from '../crypto/bytes';
import { sessionIdFromHandshake } from '../crypto/kdf';
import type { DeviceRevocation, RequestSigner } from '../crypto/keys';
import {
  createSessionInitiator,
  encodeIkInitPayload,
  PATH_TAG,
  ZERO_FINGERPRINT,
  type CcpTransport,
  type NoiseHandshake,
  type NoiseKeyPair,
  type PathTag,
} from '../crypto/noise';
import type { FrameLink, TransportKind } from './link';
import type { SessionContext, SessionHooks } from './path-manager';

export const HANDSHAKE_TIMEOUT_MS = 5_000;

export function pathTagFor(transport: TransportKind): PathTag {
  if (transport === 'webrtc') return PATH_TAG.lan;
  if (transport === 'wss') return PATH_TAG.tailnet;
  return PATH_TAG.relay;
}

export class SessionError extends Error {
  override readonly name = 'SessionError';
  constructor(
    message: string,
    readonly revoked = false,
  ) {
    super(message);
  }
}

export interface CcpSession {
  readonly client: CcpClient;
  readonly hello: CompanionHelloResult;
  /** 16 B 会话 ID（IK handshake_hash 的 HKDF）。 */
  readonly sessionId: Uint8Array;
  readonly link: FrameLink;
  readonly transport: CcpTransport;
  close(): void;
}

export interface CcpSessionOptions {
  readonly deviceId: string;
  /** 网关 Noise 静态公钥（配对时学到，32 B）。 */
  readonly gatewayStatic: Uint8Array;
  /** 设备 Noise 静态密钥对（由 KeyStore 解包）。 */
  readonly staticKeyPair: () => NoiseKeyPair | Promise<NoiseKeyPair>;
  /**
   * true：staticKeyPair() 每次返回新解包的私钥副本，本模块在握手结束（成功或失败）后立即覆写；
   * 缺省 false（私钥归调用方所有，只在撤权时随 DeviceRevocation 一并覆写）。
   */
  readonly disposeStaticKey?: boolean;
  readonly clientVersion: string;
  readonly features?: readonly string[];
  readonly signer?: RequestSigner;
  readonly hooks?: CcpErrorHooks;
  readonly revocation?: DeviceRevocation;
  readonly now?: () => number;
  readonly random?: (bytes: Uint8Array) => Uint8Array;
  readonly handshakeTimeoutMs?: number;
  /** 换钥阈值（双向消息总数）；仅供单测缩小，缺省 REKEY_INTERVAL = 2^20（与 arr-ccp 一致）。 */
  readonly rekeyInterval?: number;
  /** companion.hello 之前回调（挂通知监听，避免漏掉 hello 之后立即到达的事件）。 */
  readonly onClient?: (client: CcpClient, link: FrameLink) => void;
  /** 每条解密成功的入站消息（接 PathManager.markInbound，驱动直连静默丢包探测）。 */
  readonly onInbound?: () => void;
}

/** close 帧 body → 原因串（空 body 返回 null；畸形 body 或非法 UTF-8 原因串视为协议违规返回 null）。 */
export function closeFrameReason(body: Uint8Array): string | null {
  try {
    return decodeCloseBody(body)?.reason ?? null;
  } catch (error) {
    if (error instanceof FrameError || error instanceof EncodingError) return null;
    throw error;
  }
}

interface PendingHandshake {
  readonly reply: Promise<Uint8Array>;
  cancel(): void;
  /** 外部中止（撤权）：以 error 拒绝在途握手并断链。 */
  abort(error: Error): void;
}

/**
 * 等待握手应答。onAbort 在任何中止路径（撤权、超时、外部断链、握手前收到 close / 传输帧）上于拒绝之前同步调用，
 * 供调用方立即销毁在途 Noise 握手对象（临时私钥、链密钥、握手 CipherState），不等 await 续体。
 */
function awaitHandshakeReply(link: FrameLink, timeoutMs: number, onAbort: () => void): PendingHandshake {
  let detachFrame: () => void = () => undefined;
  let detachClose: () => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fail: (error: Error) => void = () => undefined;
  const cancel = (): void => {
    detachFrame();
    detachClose();
    if (timer !== undefined) globalThis.clearTimeout(timer);
  };
  const reply = new Promise<Uint8Array>((resolve, reject) => {
    fail = (error: Error): void => {
      cancel();
      onAbort();
      reject(error);
    };
    detachFrame = link.onFrame((frame: Frame) => {
      if (frame.kind === 'noise_handshake') {
        cancel();
        resolve(frame.body);
        return;
      }
      if (frame.kind === 'close') {
        // 握手完成前的 close 帧未经任何认证：只断链，原因串仅作诊断，绝不触发撤权擦除。
        const reason = closeFrameReason(frame.body);
        fail(new SessionError(`gateway closed the handshake${reason ? `: ${reason}` : ''}`));
        link.close();
        return;
      }
      fail(new SessionError('transport frame before handshake completion'));
      link.close();
    });
    detachClose = link.onCloseInfo((info) => fail(new SessionError(`link closed during handshake (${info.cause})`)));
    timer = globalThis.setTimeout(() => {
      fail(new SessionError('handshake timed out'));
      link.close();
    }, timeoutMs);
  });
  return {
    reply,
    cancel,
    abort(error) {
      fail(error);
      link.close();
    },
  };
}

interface NoiseChannel extends RpcChannel {
  dispose(): void;
}

function noiseChannel(link: FrameLink, transport: CcpTransport, onInbound: () => void): NoiseChannel {
  const messageListeners = new Set<(message: string) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  let closed = false;
  const emitClose = (reason: string): void => {
    if (closed) return;
    closed = true;
    for (const listener of [...closeListeners]) listener(reason);
  };
  const violation = (reason: string): void => {
    emitClose(reason);
    link.close();
  };
  // 与 arr-kernel Live::rekey 一致：每次 encrypt / decrypt 后判定，双向总数达到阈值即原地轮换两把密钥。
  const rekeyIfDue = (): void => {
    if (transport.needsRekey()) transport.rekey();
  };
  const detachFrame = link.onFrame((frame) => {
    if (closed) return;
    switch (frame.kind) {
      case 'noise_transport': {
        let text: string;
        try {
          const plaintext = transport.decrypt(frame.body);
          rekeyIfDue();
          text = fromUtf8(plaintext);
        } catch {
          violation('undecryptable transport frame');
          return;
        }
        onInbound();
        for (const listener of [...messageListeners]) listener(text);
        return;
      }
      case 'close':
        // 裸 close 帧未经 Noise 认证：只断链（撤权只认解密后的 session.closing / RPC DEVICE_REVOKED）。
        violation(closeFrameReason(frame.body) ?? 'closed by gateway');
        return;
      default:
        violation('handshake frame after session establishment');
    }
  });
  const detachClose = link.onCloseInfo((info) => emitClose(info.reason || `link ${info.cause}`));
  return {
    send(message) {
      if (closed || link.closed) throw new SessionError('session closed');
      const body = transport.encrypt(utf8(message));
      rekeyIfDue();
      link.send('noise_transport', body);
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    dispose() {
      detachFrame();
      detachClose();
      emitClose('session closed');
    },
  };
}

/** PathManager 会话钩子：openSession = 新 IK 握手 + companion.hello{afterSeq}。 */
export function createCcpSessionHooks(options: CcpSessionOptions): SessionHooks<CcpSession, FrameLink> {
  const random = options.random ?? ((bytes: Uint8Array) => globalThis.crypto.getRandomValues(bytes));
  // 同一设备可能先后收到 session.closing 通知与 RPC DEVICE_REVOKED 两路已认证信号：
  // DeviceRevocation 自身幂等，上层钩子也只转发首个信号。
  let revokedNotified = false;
  const revoke = (signal: RevocationSignal): void => {
    void options.revocation?.revoke(signal);
    if (revokedNotified) return;
    revokedNotified = true;
    options.hooks?.onDeviceRevoked?.(signal);
  };
  const isRevoked = (): boolean => options.revocation?.revoked === true;
  const revokedError = (): SessionError => new SessionError('device revoked', true);
  const onInbound = (): void => {
    try {
      options.onInbound?.();
    } catch (error) {
      console.error('companion inbound hook failed', error);
    }
  };
  const clientHooks: CcpErrorHooks = { ...options.hooks, onDeviceRevoked: revoke };

  /** IK 握手：撤权在任一 await 之后复查；握手在途时撤权即覆写私钥、中止握手并断链。 */
  async function handshake(link: FrameLink, context: SessionContext): Promise<CcpTransport> {
    if (isRevoked()) throw revokedError();
    const staticKeyPair = await options.staticKeyPair();
    if (isRevoked()) {
      // 解包期间已被吊销：迟到的私钥立即覆写，不再发起握手。
      wipe(staticKeyPair.privateKey);
      throw revokedError();
    }
    const untrackSecret = options.revocation?.trackSecret(staticKeyPair.privateKey) ?? (() => undefined);
    let detachAbort: () => void = () => undefined;
    let initiator: NoiseHandshake | null = null;
    try {
      const fingerprints = link.fingerprints;
      const handshakeState = createSessionInitiator({
        prologue: {
          deviceId: options.deviceId,
          pathTag: pathTagFor(link.transport),
          dtlsFpInitiator: fingerprints?.local ?? ZERO_FINGERPRINT,
          dtlsFpResponder: fingerprints?.remote ?? ZERO_FINGERPRINT,
        },
        staticKeyPair,
        gatewayStatic: options.gatewayStatic,
      });
      initiator = handshakeState;
      // 撤权、握手超时与外部断链一律在拒绝前同步 destroy()：临时私钥 e、链密钥 ck 与握手 CipherState 立即覆写。
      const pending = awaitHandshakeReply(link, options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS, () =>
        handshakeState.destroy(),
      );
      if (options.revocation) detachAbort = options.revocation.onImmediate(() => pending.abort(revokedError()));
      try {
        const clientNonce = toBase64Url(random(new Uint8Array(16)));
        link.send(
          'noise_handshake',
          handshakeState.writeMessage(
            encodeIkInitPayload({ deviceId: options.deviceId, afterSeq: context.afterSeq, clientNonce }),
          ),
        );
      } catch (error) {
        pending.cancel();
        throw error;
      }
      const reply = await pending.reply;
      if (isRevoked()) {
        link.close();
        throw revokedError();
      }
      handshakeState.readMessage(reply);
      return handshakeState.intoTransport({ rekeyInterval: options.rekeyInterval });
    } finally {
      // 任何结局（含成功切出传输态之后）都销毁握手对象：幂等，不影响已切出的 CcpTransport。
      initiator?.destroy();
      detachAbort();
      untrackSecret();
      if (options.disposeStaticKey) wipe(staticKeyPair.privateKey);
    }
  }

  return {
    async openSession(link: FrameLink, context: SessionContext): Promise<CcpSession> {
      const transport = await handshake(link, context);
      const sessionId = sessionIdFromHandshake(transport.handshakeHash);
      const channel = noiseChannel(link, transport, onInbound);
      const client = new CcpClient({
        channel,
        signer: options.signer,
        hooks: clientHooks,
        now: options.now,
        random: options.random,
      });
      client.setSession({ sessionId, deviceId: options.deviceId });
      let detachRevocation: () => void = () => undefined;
      const close = (): void => {
        detachRevocation();
        client.close();
        channel.dispose();
        transport.destroy();
      };
      if (options.revocation) {
        detachRevocation = options.revocation.onImmediate(() => {
          close();
          link.close();
        });
      }
      try {
        options.onClient?.(client, link);
        const hello = await client.call('companion.hello', {
          afterSeq: context.afterSeq,
          clientVersion: options.clientVersion,
          features: [...(options.features ?? [])],
        });
        if (isRevoked()) throw revokedError();
        return { client, hello, sessionId, link, transport, close };
      } catch (error) {
        close();
        // hello 期间被吊销：以致命的 SessionError 上抛（PathManager 据此停止重连）。
        if (isRevoked()) throw revokedError();
        throw error;
      }
    },

    async ping(session: CcpSession): Promise<void> {
      await session.client.call('companion.ping', {});
    },

    closeSession(session: CcpSession): void {
      session.close();
    },
  };
}
