// WebRTC 直连（unified-plan §2.3.1 ①a；M2-S01 结论 A′）：
// - 候选 proto = 'webrtc'，URL = webrtc://<host>:<port>#<网关 DTLS 证书 SHA-256 指纹 64 hex>
//   （演示夹具的 webrtc-direct:// 亦按同一格式解析）；
// - A′：不合成远端 SDP；本端建 offer 后经已建立的 Noise 密文信道（DirectSignaling，通常为中继会话）
//   交换标准 SDP / ICE，网关 answer 中承载 DataChannel 的 m=application 段的 a=fingerprint:sha-256
//   （会话级 ∪ 段内，须唯一且无矛盾）必须与候选预知指纹逐字节相等，否则立即拒绝；
//   没有可用信令（中继未下发）时本路径直接判拨号失败，由 Tailnet WSS 承担纯直连（M2-UD-02 A′）；
// - DataChannel 'kordox-ccp'（有序、可靠），一条二进制消息恰好一帧；DataChannel close、ICE failed /
//   disconnected 立即上抛给 PathManager（故障类 (a)）；
// - IK prologue 路径标签 = LAN，并绑定两端 DTLS 指纹（本端取自 localDescription）；
// - 懒加载友好：模块顶层不触碰 RTCPeerConnection，构造在拨号时按需解析。

import type { PathCandidate } from '../ccp/bindings/PathCandidate';
import { equalBytes, fromHex } from '../crypto/bytes';
import type { Dialer } from './path-manager';
import { DialError, PortLink, type FrameLink, type PortAdapter } from './link';

export const DATA_CHANNEL_LABEL = 'kordox-ccp';
export const DIRECT_OPEN_TIMEOUT_MS = 5_000;
const FINGERPRINT_LENGTH = 32;
/** 单行匹配（非全局，避免 lastIndex 状态）：哈希名与指纹值格式在 sdpFingerprint 中逐项校验。 */
const FINGERPRINT_LINE = /^a=fingerprint:(\S+)\s+(\S+)$/;

export interface SessionDescriptionLike {
  readonly type: string;
  readonly sdp: string;
}

export interface DataChannelLike {
  binaryType: string;
  readonly readyState: string;
  send(data: ArrayBuffer): void;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface PeerConnectionLike {
  readonly localDescription: SessionDescriptionLike | null;
  readonly connectionState: string;
  createDataChannel(label: string, init?: { ordered?: boolean }): DataChannelLike;
  createOffer(): Promise<SessionDescriptionLike>;
  setLocalDescription(description: SessionDescriptionLike): Promise<void>;
  setRemoteDescription(description: SessionDescriptionLike): Promise<void>;
  close(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

/** A′ 信令：经 Noise 密文信道把 offer 交给网关并取回 answer（不经任何明文通道）。 */
export interface DirectSignaling {
  exchange(offer: SessionDescriptionLike, signal: AbortSignal): Promise<SessionDescriptionLike>;
}

export interface DirectCandidate {
  readonly host: string;
  readonly port: number;
  /** 网关 DTLS 证书指纹（32 B）；缺失时不可拨号。 */
  readonly fingerprint: Uint8Array | null;
}

/** 解析 webrtc://host:port#fingerprint（严格：端口 1..65535，指纹恰为 64 hex）。 */
export function parseDirectCandidate(url: string): DirectCandidate {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new DialError('invalid direct candidate url');
  }
  if (parsed.protocol !== 'webrtc:' && parsed.protocol !== 'webrtc-direct:') {
    throw new DialError('direct candidate must use the webrtc scheme');
  }
  const port = Number(parsed.port);
  if (!parsed.hostname || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new DialError('direct candidate needs host and port');
  }
  const hash = parsed.hash.replace(/^#/, '');
  let fingerprint: Uint8Array | null = null;
  if (hash) {
    if (!/^[0-9a-fA-F]{64}$/.test(hash)) throw new DialError('direct candidate fingerprint must be 32 bytes of hex');
    fingerprint = fromHex(hash);
  }
  return { host: parsed.hostname, port, fingerprint };
}

interface SdpMediaSection {
  readonly mLine: string;
  readonly lines: readonly string[];
}

/** SDP → 会话级行 + 各媒体段（以 m= 行切分；CRLF / LF 均可）。 */
function splitSdp(sdp: string): { readonly session: readonly string[]; readonly media: readonly SdpMediaSection[] } {
  const session: string[] = [];
  const media: { mLine: string; lines: string[] }[] = [];
  for (const raw of sdp.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.startsWith('m=')) media.push({ mLine: line, lines: [] });
    else if (media.length === 0) session.push(line);
    else media[media.length - 1].lines.push(line);
  }
  return { session, media };
}

/**
 * 承载 DataChannel 的 m=application 媒体段的 DTLS sha-256 指纹（R2：不再抓整份 SDP 的首个指纹）：
 * - SDP 必须恰有一个 m=application 段，且其传输为 …DTLS/SCTP、端口非 0（缺失、多个或已拒绝即返回 null）；
 * - 该段的生效指纹 = 会话级 a=fingerprint ∪ 段内 a=fingerprint 中的全部 sha-256 指纹，须恰为同一个值；
 *   没有 sha-256 指纹、任一 sha-256 指纹格式不符、或出现互相矛盾的多个指纹一律返回 null；
 * - 其他媒体段（m=audio / m=video）内的指纹一概不采信；非 sha-256 指纹忽略。
 */
export function sdpFingerprint(sdp: string): Uint8Array | null {
  const { session, media } = splitSdp(sdp);
  const applications = media.filter((section) => /^m=application\s/.test(section.mLine));
  if (applications.length !== 1) return null;
  const [application] = applications;
  const fields = application.mLine.slice(2).split(/\s+/);
  if (fields.length < 4 || fields[1] === '0' || !/(?:^|\/)DTLS\/SCTP$/i.test(fields[2])) return null;
  let found: Uint8Array | null = null;
  for (const line of [...session, ...application.lines]) {
    const match = FINGERPRINT_LINE.exec(line);
    if (!match || match[1].toLowerCase() !== 'sha-256') continue;
    const hex = match[2].split(':');
    if (hex.length !== FINGERPRINT_LENGTH || hex.some((pair) => !/^[0-9A-Fa-f]{2}$/.test(pair))) return null;
    const value = fromHex(hex.join(''));
    if (found && !equalBytes(found, value)) return null;
    found = value;
  }
  return found;
}

export interface WebRtcDirectDialerOptions {
  /** A′ 信令；返回 null 表示当前没有可承载 SDP 交换的 Noise 会话。 */
  readonly signaling: () => DirectSignaling | null;
  readonly createPeerConnection?: () => PeerConnectionLike;
  readonly openTimeoutMs?: number;
}

function defaultPeerConnection(): PeerConnectionLike {
  const Ctor = (globalThis as unknown as Record<string, unknown>).RTCPeerConnection as
    | (new (config?: unknown) => PeerConnectionLike)
    | undefined;
  if (!Ctor) throw new DialError('WebRTC is unavailable');
  return new Ctor({ iceServers: [] });
}

const DEAD_ICE_STATES: ReadonlySet<string> = new Set(['failed', 'disconnected', 'closed']);

function dataChannelPort(channel: DataChannelLike, pc: PeerConnectionLike): PortAdapter {
  return {
    send(bytes) {
      channel.send(bytes.slice().buffer as ArrayBuffer);
    },
    close() {
      try {
        channel.close();
      } finally {
        pc.close();
      }
    },
    attach(handlers) {
      const onMessage = (event: unknown): void =>
        handlers.message(typeof event === 'object' && event !== null ? (event as { data?: unknown }).data : null);
      const onClose = (): void => handlers.close(null, 'datachannel closed');
      const onError = (): void => handlers.error('datachannel error');
      const onState = (): void => {
        if (DEAD_ICE_STATES.has(pc.connectionState)) handlers.error(`ice ${pc.connectionState}`);
      };
      channel.addEventListener('message', onMessage);
      channel.addEventListener('close', onClose);
      channel.addEventListener('error', onError);
      pc.addEventListener('connectionstatechange', onState);
      return () => {
        channel.removeEventListener('message', onMessage);
        channel.removeEventListener('close', onClose);
        channel.removeEventListener('error', onError);
        pc.removeEventListener('connectionstatechange', onState);
      };
    },
  };
}

function waitOpen(
  channel: DataChannelLike,
  pc: PeerConnectionLike,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (channel.readyState === 'open') {
      resolve();
      return;
    }
    let done = false;
    const finish = (error?: Error): void => {
      if (done) return;
      done = true;
      globalThis.clearTimeout(timer);
      channel.removeEventListener('open', onOpen);
      channel.removeEventListener('close', onFail);
      channel.removeEventListener('error', onFail);
      pc.removeEventListener('connectionstatechange', onState);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onOpen = (): void => finish();
    const onFail = (): void => finish(new DialError('datachannel failed before open'));
    const onState = (): void => {
      if (DEAD_ICE_STATES.has(pc.connectionState)) finish(new DialError(`ice ${pc.connectionState}`));
    };
    const onAbort = (): void => finish(new DOMException('dial aborted', 'AbortError'));
    const timer = globalThis.setTimeout(() => finish(new DialError('datachannel open timed out')), timeoutMs);
    channel.addEventListener('open', onOpen);
    channel.addEventListener('close', onFail);
    channel.addEventListener('error', onFail);
    pc.addEventListener('connectionstatechange', onState);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class WebRtcDirectDialer implements Dialer<FrameLink> {
  constructor(private readonly options: WebRtcDirectDialerOptions) {}

  async dial(candidate: PathCandidate, signal: AbortSignal): Promise<FrameLink> {
    if (candidate.proto !== 'webrtc' && candidate.proto !== 'webrtc-direct') {
      throw new DialError(`unsupported proto ${candidate.proto}`);
    }
    const { fingerprint } = parseDirectCandidate(candidate.url);
    if (!fingerprint) throw new DialError('direct candidate lacks the gateway DTLS fingerprint');
    const signaling = this.options.signaling();
    if (!signaling) throw new DialError('no encrypted signaling channel for a direct upgrade');
    const pc = (this.options.createPeerConnection ?? defaultPeerConnection)();
    try {
      const channel = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
      channel.binaryType = 'arraybuffer';
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      const local = pc.localDescription;
      const localFingerprint = local ? sdpFingerprint(local.sdp) : null;
      if (!local || !localFingerprint) throw new DialError('local description lacks a DTLS fingerprint');
      const answer = await signaling.exchange({ type: local.type, sdp: local.sdp }, signal);
      if (answer.type !== 'answer') throw new DialError('gateway did not answer the offer');
      const remoteFingerprint = sdpFingerprint(answer.sdp);
      if (!remoteFingerprint || !equalBytes(remoteFingerprint, fingerprint)) {
        throw new DialError('gateway DTLS fingerprint does not match the paired fingerprint');
      }
      await pc.setRemoteDescription(answer);
      await waitOpen(channel, pc, signal, this.options.openTimeoutMs ?? DIRECT_OPEN_TIMEOUT_MS);
      return new PortLink(candidate, 'webrtc', dataChannelPort(channel, pc), {
        local: localFingerprint,
        remote: remoteFingerprint,
      });
    } catch (error) {
      pc.close();
      throw error;
    }
  }
}
