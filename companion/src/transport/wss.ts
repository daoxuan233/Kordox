// Tailnet WSS 直连（unified-plan §2.3.1 ①b；A′ 下的官方纯直连路径）：
// - 候选 proto = 'wss' 且 URL 不是中继邮箱端点（/v1/mailbox/<id>）；只接受 wss://，绝不降级 ws://；
// - 每条 WebSocket 二进制消息恰好一帧（noise_handshake / noise_transport / close），文本消息即协议违规；
// - open 前的 error / close / 超时 / abort 均判拨号失败；open 后的 close / error 立即上抛给 PathManager；
// - Noise IK（prologue 路径标签 = Tailnet、两端指纹 32 × 0x00）与 companion.hello 由 ccp-session.ts 驱动。

import type { PathCandidate } from '../ccp/bindings/PathCandidate';
import type { Dialer } from './path-manager';
import {
  defaultWebSocketFactory,
  DialError,
  openWebSocket,
  PortLink,
  requireWssUrl,
  webSocketPort,
  type FrameLink,
  type WebSocketFactory,
} from './link';

/** 建连超时（直连探活与 Happy Eyeballs 都以此为单次上限）。 */
export const WSS_CONNECT_TIMEOUT_MS = 5_000;

export interface WssDialerOptions {
  readonly factory?: WebSocketFactory;
  /** 网关 WSS 端点要求的子协议（缺省不声明）。 */
  readonly protocols?: readonly string[];
  readonly connectTimeoutMs?: number;
}

export class WssDialer implements Dialer<FrameLink> {
  private readonly factory: WebSocketFactory;

  constructor(private readonly options: WssDialerOptions = {}) {
    this.factory = options.factory ?? defaultWebSocketFactory;
  }

  async dial(candidate: PathCandidate, signal: AbortSignal): Promise<FrameLink> {
    if (candidate.proto !== 'wss') throw new DialError(`unsupported proto ${candidate.proto}`);
    const url = requireWssUrl(candidate.url);
    const protocols = this.options.protocols?.length ? [...this.options.protocols] : undefined;
    const socket = await openWebSocket(
      this.factory,
      url.href,
      protocols,
      signal,
      this.options.connectTimeoutMs ?? WSS_CONNECT_TIMEOUT_MS,
    );
    if (protocols && !protocols.includes(socket.protocol)) {
      socket.close();
      throw new DialError('gateway did not accept the subprotocol');
    }
    return new PortLink(candidate, 'wss', webSocketPort(socket));
  }
}
