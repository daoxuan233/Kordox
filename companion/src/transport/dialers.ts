// 三路真传输的统一装配（Stage 1B-1）：CompositeDialer(WebRTC 直连 / Tailnet WSS / 中继邮箱)。
// - 本文件是 src/** 中唯一引用中继客户端传输模块的地方：以 './relay.js' 后缀导入，与 eslint / 纪律单测的
//   relay/ 许可边界模式（**/relay，指向独立许可的服务端 relay/ 目录）区分；其余模块一律经本文件取用
//   RelayDialer 与关闭码判定；
// - 拨号器按需装配：WSS 恒在；WebRTC 直连仅在提供 A′ 加密信令时启用；中继仅在本机持有 mailboxAuthKey 时启用；
// - isTerminalRelayClose（R2）：已连中继链路被远端以不可重试关闭码关闭（isRetryableRelayClose 为 false，
//   如 4409 replaced / 4403 registration-mismatch / 4400 / 4413 / 4415）即返回 true，供
//   PathManager.isTerminalClose 停止退避重连；4401 / 4404 / 4429 仍按退避重试。

import type { FrameLink } from './link';
import { CompositeDialer, type CandidateTransport, type Dialer } from './path-manager';
import { isRetryableRelayClose, RelayDialer, relayCloseReason, type RelayDialerOptions } from './relay.js';
import { WebRtcDirectDialer, type WebRtcDirectDialerOptions } from './webrtc-direct';
import { WssDialer, type WssDialerOptions } from './wss';

export { isRetryableRelayClose, RelayDialer, relayCloseReason };
export type { RelayCloseReason, RelayDialerOptions } from './relay.js';

export interface LiveDialerOptions {
  /** WebRTC 直连的 A′ 加密信令；缺省不装配（由 Tailnet WSS 承担纯直连，M2-UD-02 A′）。 */
  readonly webrtc?: WebRtcDirectDialerOptions;
  readonly wss?: WssDialerOptions;
  /** 中继：本机持有 mailboxAuthKey 时装配。 */
  readonly relay?: RelayDialerOptions;
}

export function createLiveDialer(options: LiveDialerOptions = {}): CompositeDialer<FrameLink> {
  const dialers: Partial<Record<CandidateTransport, Dialer<FrameLink>>> = { wss: new WssDialer(options.wss) };
  if (options.webrtc) dialers.webrtc = new WebRtcDirectDialer(options.webrtc);
  if (options.relay) dialers.relay = new RelayDialer(options.relay);
  return new CompositeDialer<FrameLink>(dialers);
}

/** 已连中继链路是否以不可重试关闭码被远端关闭（PathManager.isTerminalClose）。 */
export function isTerminalRelayClose(link: FrameLink): boolean {
  if (link.transport !== 'relay') return false;
  const info = link.closeInfo;
  if (!info || info.cause !== 'remote' || info.code === null) return false;
  return relayCloseReason(info.code) !== null && !isRetryableRelayClose(info.code);
}
