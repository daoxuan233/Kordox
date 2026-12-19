// 中继邮箱隧道（ccp-frame-v1.md §2–§6；unified-plan §2.3.1 ②）：
// - 端点 wss://<relay>/v1/mailbox/<mailboxId>（16 B 无填充 base64url，22 字符）；子协议必须为
//   kordox-relay.v1（new WebSocket(url, 'kordox-relay.v1')），101 未回显该子协议即判失败；
// - 浏览器无法设置自定义请求头：dev 角色以查询参数 role=dev&minute=<十进制>&proof=<43 字符> 出示证明；
//   roleProof 每分钟轮换，故每次拨号（含一分钟内的重连）都按当下时钟重新计算，绝不复用旧 URL；
// - 中继只搬运密文帧（2 B 帧头、单帧 ≤ 65,535 B），Noise IK（路径标签 = 中继、指纹 32 × 0x00）端到端；
// - 关闭码 4400 / 4401 / 4403 / 4404 / 4409 / 4413 / 4415 / 4429 映射为可读原因并决定是否退避重试；
// - 中继段只在 L2 下发（companion.paths 含邮箱候选）且本机持有 mailboxAuthKey 时启用。

import type { PathCandidate } from '../ccp/bindings/PathCandidate';
import { parseMailboxId, roleProofQuery } from '../crypto/kdf';
import { isRelayCandidate, type Dialer } from './path-manager';
import {
  defaultWebSocketFactory,
  DialError,
  openWebSocket,
  PortLink,
  requireWssUrl,
  webSocketPort,
  type FrameLink,
  type WebSocketFactory,
  type WebSocketLike,
} from './link';

export const RELAY_SUBPROTOCOL = 'kordox-relay.v1';
export const RELAY_CONNECT_TIMEOUT_MS = 5_000;
const MAILBOX_PATH = /^(.*)\/v1\/mailbox\/([A-Za-z0-9_-]{22})$/;

export type RelayCloseReason =
  | 'malformed'
  | 'proof-invalid'
  | 'registration-mismatch'
  | 'mailbox-missing'
  | 'replaced'
  | 'frame-too-large'
  | 'bad-frame'
  | 'busy';

export const RELAY_CLOSE_CODES: Readonly<Record<number, RelayCloseReason>> = {
  4400: 'malformed',
  4401: 'proof-invalid',
  4403: 'registration-mismatch',
  4404: 'mailbox-missing',
  4409: 'replaced',
  4413: 'frame-too-large',
  4415: 'bad-frame',
  4429: 'busy',
};

/** 4401（证明过期，下次拨号重算即可）、4404（网关尚未上线）、4429（队满 / 限流）可退避重试。 */
const RETRYABLE: ReadonlySet<RelayCloseReason> = new Set(['proof-invalid', 'mailbox-missing', 'busy']);

export function relayCloseReason(code: number | null): RelayCloseReason | null {
  return code === null ? null : (RELAY_CLOSE_CODES[code] ?? null);
}

export function isRetryableRelayClose(code: number | null): boolean {
  const reason = relayCloseReason(code);
  return reason !== null && RETRYABLE.has(reason);
}

/** 候选是否为中继邮箱端点（L2 以 proto 'wss' 下发，按 URL 路径识别；兼容显式 proto 'relay'）。 */
export { isRelayCandidate };

/** 解析中继候选：返回去掉查询串的基础 URL 与 mailboxId（严格 22 字符 / 16 B）。 */
export function parseRelayCandidate(url: string): { readonly base: URL; readonly mailboxId: string } {
  const parsed = requireWssUrl(url);
  const match = MAILBOX_PATH.exec(parsed.pathname);
  if (!match) throw new DialError('relay candidate must end with /v1/mailbox/<mailboxId>');
  try {
    parseMailboxId(match[2]);
  } catch {
    throw new DialError('invalid mailboxId');
  }
  parsed.search = '';
  parsed.hash = '';
  return { base: parsed, mailboxId: match[2] };
}

/** 本次拨号的完整 URL：role=dev、minute=floor(now / 60000)、proof=roleProof(mailboxAuthKey, dev, minute)。 */
export function relayDialUrl(candidateUrl: string, mailboxKey: Uint8Array, nowMs: number): string {
  const { base } = parseRelayCandidate(candidateUrl);
  const query = roleProofQuery(mailboxKey, 'dev', nowMs);
  base.searchParams.set('role', query.role);
  base.searchParams.set('minute', query.minute);
  base.searchParams.set('proof', query.proof);
  return base.href;
}

export interface RelayDialerOptions {
  /** 配对时派生的 32 B mailboxAuthKey；返回 null 表示本机未持有（中继禁用）。 */
  readonly mailboxKey: () => Uint8Array | null;
  readonly now?: () => number;
  readonly factory?: WebSocketFactory;
  readonly connectTimeoutMs?: number;
}

export class RelayDialer implements Dialer<FrameLink> {
  private readonly factory: WebSocketFactory;
  private readonly now: () => number;

  constructor(private readonly options: RelayDialerOptions) {
    this.factory = options.factory ?? defaultWebSocketFactory;
    this.now = options.now ?? (() => Date.now());
  }

  async dial(candidate: PathCandidate, signal: AbortSignal): Promise<FrameLink> {
    if (!isRelayCandidate(candidate)) throw new DialError('not a relay mailbox candidate');
    const key = this.options.mailboxKey();
    if (!key) throw new DialError('relay is not provisioned on this device');
    const url = relayDialUrl(candidate.url, key, this.now());
    let socket: WebSocketLike;
    try {
      socket = await openWebSocket(
        this.factory,
        url,
        RELAY_SUBPROTOCOL,
        signal,
        this.options.connectTimeoutMs ?? RELAY_CONNECT_TIMEOUT_MS,
      );
    } catch (error) {
      if (error instanceof DialError && error.code !== null) {
        throw new DialError(`relay rejected the connection (${relayCloseReason(error.code) ?? error.code})`, error.code);
      }
      throw error;
    }
    if (socket.protocol !== RELAY_SUBPROTOCOL) {
      socket.close();
      throw new DialError('relay did not echo the kordox-relay.v1 subprotocol');
    }
    return new PortLink(candidate, 'relay', webSocketPort(socket));
  }
}
