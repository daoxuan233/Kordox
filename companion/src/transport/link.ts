// 帧链路（三路传输共用）：一条 DataChannel / WebSocket 二进制消息恰好一帧（ccp-frame-v1.md §1）。
// - 文本消息、帧头非法（版本 / kind / 长度）一律判协议违规并立即关闭链路，不等心跳；
// - 底层 close / error（WebSocket close、DataChannel close、ICE failed / disconnected）立即上抛，
//   PathManager 据此即时切换路径（unified-plan §2.3.1 故障类 (a)）；
// - 关闭信息（WebSocket 关闭码如 4401 / 4404、原因串）随 onCloseInfo 一并给出，供退避与撤权判断。
// 本模块不引用任何全局网络 API：WebSocket / RTCDataChannel 由各传输模块经适配器注入。

import type { PathCandidate } from '../ccp/bindings/PathCandidate';
import { decodeFrame, encodeFrame, FrameError, type Frame, type FrameKind } from '../ccp/frame';
import type { Link } from './path-manager';

export type TransportKind = 'webrtc' | 'wss' | 'relay';

export type LinkCloseCause = 'remote' | 'local' | 'error' | 'protocol';

export interface LinkCloseInfo {
  readonly cause: LinkCloseCause;
  /** WebSocket 关闭码（DataChannel 为 null）。 */
  readonly code: number | null;
  readonly reason: string;
}

/** WebRTC 路径的 DTLS 指纹（IK prologue 绑定）；WSS / 中继路径为 null（两端按 32 × 0x00 编码）。 */
export interface LinkFingerprints {
  readonly local: Uint8Array;
  readonly remote: Uint8Array;
}

export interface FrameLink extends Link {
  readonly transport: TransportKind;
  readonly fingerprints: LinkFingerprints | null;
  readonly closed: boolean;
  readonly closeInfo: LinkCloseInfo | null;
  send(kind: FrameKind, body?: Uint8Array): void;
  onFrame(listener: (frame: Frame) => void): () => void;
  onCloseInfo(listener: (info: LinkCloseInfo) => void): () => void;
  /** 本端关闭；code / reason 仅 WebSocket 生效。 */
  close(code?: number, reason?: string): void;
}

/** 底层二进制端口的最小适配面（WebSocket / RTCDataChannel 各自实现）。 */
export interface PortHandlers {
  message(data: unknown): void;
  close(code: number | null, reason: string): void;
  error(reason: string): void;
}

export interface PortAdapter {
  send(bytes: Uint8Array): void;
  close(code?: number, reason?: string): void;
  attach(handlers: PortHandlers): () => void;
}

export class LinkClosedError extends Error {
  override readonly name = 'LinkClosedError';
}

/** 入站二进制数据 → 字节；文本与其他类型返回 null（协议违规）。 */
export function binaryPayload(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export class PortLink implements FrameLink {
  private readonly frameListeners = new Set<(frame: Frame) => void>();
  private readonly closeListeners = new Set<(info: LinkCloseInfo) => void>();
  private readonly detachPort: () => void;
  private info: LinkCloseInfo | null = null;

  constructor(
    readonly candidate: PathCandidate,
    readonly transport: TransportKind,
    private readonly port: PortAdapter,
    readonly fingerprints: LinkFingerprints | null = null,
  ) {
    this.detachPort = port.attach({
      message: (data) => this.receive(data),
      close: (code, reason) => this.finish({ cause: 'remote', code, reason }),
      error: (reason) => this.finish({ cause: 'error', code: null, reason }),
    });
  }

  get closed(): boolean {
    return this.info !== null;
  }

  get closeInfo(): LinkCloseInfo | null {
    return this.info;
  }

  send(kind: FrameKind, body: Uint8Array = new Uint8Array(0)): void {
    if (this.info) throw new LinkClosedError(`link closed: ${this.info.reason || this.info.cause}`);
    this.port.send(encodeFrame(kind, body));
  }

  onFrame(listener: (frame: Frame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onCloseInfo(listener: (info: LinkCloseInfo) => void): () => void {
    if (this.info) {
      listener(this.info);
      return () => undefined;
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    return this.onCloseInfo(() => listener());
  }

  close(code?: number, reason = ''): void {
    if (this.info) return;
    try {
      this.port.close(code, reason);
    } finally {
      this.finish({ cause: 'local', code: code ?? null, reason });
    }
  }

  private receive(data: unknown): void {
    if (this.info) return;
    const bytes = binaryPayload(data);
    if (!bytes) {
      this.violation('text message');
      return;
    }
    let frame: Frame;
    try {
      frame = decodeFrame(bytes);
    } catch (error) {
      this.violation(error instanceof FrameError ? error.code : 'bad frame');
      return;
    }
    for (const listener of [...this.frameListeners]) listener(frame);
  }

  private violation(reason: string): void {
    try {
      this.port.close(4400, 'protocol violation');
    } finally {
      this.finish({ cause: 'protocol', code: null, reason });
    }
  }

  private finish(info: LinkCloseInfo): void {
    if (this.info) return;
    this.info = info;
    this.detachPort();
    this.frameListeners.clear();
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const listener of listeners) listener(info);
  }
}

// ── WebSocket 适配 ─────────────────────────────────────────────────────────────────

/** DOM WebSocket 的最小子集（便于注入测试替身）。 */
export interface WebSocketLike {
  binaryType: string;
  readonly protocol: string;
  readonly readyState: number;
  send(data: ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export type WebSocketFactory = (url: string, protocols?: string | string[]) => WebSocketLike;

export const defaultWebSocketFactory: WebSocketFactory = (url, protocols) => {
  const Ctor = globalThis.WebSocket as unknown as
    | (new (url: string, protocols?: string | string[]) => WebSocketLike)
    | undefined;
  if (!Ctor) throw new Error('WebSocket is unavailable');
  return new Ctor(url, protocols);
};

function eventField<T>(event: unknown, name: string, fallback: T): T {
  if (typeof event === 'object' && event !== null && name in event) {
    return (event as Record<string, unknown>)[name] as T;
  }
  return fallback;
}

/** 已 open 的 WebSocket → PortAdapter。 */
export function webSocketPort(socket: WebSocketLike): PortAdapter {
  return {
    send(bytes) {
      socket.send(bytes.slice().buffer as ArrayBuffer);
    },
    close(code, reason) {
      try {
        if (code !== undefined && code >= 4000 && code <= 4999) socket.close(code, reason);
        else socket.close(1000, reason);
      } catch {
        socket.close();
      }
    },
    attach(handlers) {
      const onMessage = (event: unknown): void => handlers.message(eventField<unknown>(event, 'data', null));
      const onClose = (event: unknown): void =>
        handlers.close(eventField<number | null>(event, 'code', null), eventField(event, 'reason', ''));
      const onError = (): void => handlers.error('websocket error');
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
      socket.addEventListener('error', onError);
      return () => {
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('close', onClose);
        socket.removeEventListener('error', onError);
      };
    },
  };
}

export class DialError extends Error {
  override readonly name = 'DialError';
  constructor(
    message: string,
    /** WebSocket 关闭码（升级后被拒，如中继 4401 / 4404）。 */
    readonly code: number | null = null,
  ) {
    super(message);
  }
}

/** 打开 WebSocket：open 前 error / close / 超时 / abort 一律拒绝并关闭套接字。 */
export function openWebSocket(
  factory: WebSocketFactory,
  url: string,
  protocols: string | string[] | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<WebSocketLike> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('dial aborted', 'AbortError'));
      return;
    }
    let socket: WebSocketLike;
    try {
      socket = factory(url, protocols);
    } catch (error) {
      reject(error instanceof Error ? error : new DialError(String(error)));
      return;
    }
    socket.binaryType = 'arraybuffer';
    let settled = false;
    const cleanup = (): void => {
      settled = true;
      globalThis.clearTimeout(timer);
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
      signal.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      cleanup();
      try {
        socket.close();
      } catch {
        // 已关闭
      }
      reject(error);
    };
    const onOpen = (): void => {
      if (settled) return;
      cleanup();
      resolve(socket);
    };
    const onError = (): void => fail(new DialError('websocket error before open'));
    const onClose = (event: unknown): void =>
      fail(new DialError('websocket closed before open', eventField<number | null>(event, 'code', null)));
    const onAbort = (): void => fail(new DOMException('dial aborted', 'AbortError'));
    const timer = globalThis.setTimeout(() => fail(new DialError('websocket open timed out')), timeoutMs);
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 只接受 wss:（浏览器绝不直连明文 ws://，E-21）。 */
export function requireWssUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DialError('invalid candidate url');
  }
  if (parsed.protocol !== 'wss:') throw new DialError('only wss:// endpoints are allowed');
  return parsed;
}
