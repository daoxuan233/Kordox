// 测试与静态演示用的假传输：可推进的假时钟、可编排的拨号器 / 链路，以及成对的 JSON-RPC 明文通道。
// 不做任何网络 I/O；真实的 webrtc-direct / wss / relay 传输归后续卡。

import type { PathCandidate } from '../ccp/bindings/PathCandidate';
import type { RpcChannel } from '../ccp/client';
import type { Clock, Dialer, Link } from './path-manager';

const realSetTimeout = globalThis.setTimeout;

/** 让出到宏任务队列，确保此前排队的全部微任务（Promise 链）执行完毕。 */
export function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, 0));
}

interface TimerEntry {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
}

/** 确定性假时钟：advance(ms) 按到期时间顺序执行定时器，并在每个定时器之间冲刷微任务。 */
export class FakeClock implements Clock {
  private current = 0;
  private nextId = 1;
  private readonly entries = new Map<number, TimerEntry>();

  constructor(start = 0) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  setTimeout(callback: () => void, ms: number): number {
    const id = this.nextId;
    this.nextId += 1;
    this.entries.set(id, { id, at: this.current + Math.max(0, ms), callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.entries.delete(handle as number);
  }

  get pendingTimers(): number {
    return this.entries.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    await flushMicrotasks();
    for (;;) {
      let next: TimerEntry | null = null;
      for (const entry of this.entries.values()) {
        if (entry.at <= target && (!next || entry.at < next.at || (entry.at === next.at && entry.id < next.id))) {
          next = entry;
        }
      }
      if (!next) break;
      this.entries.delete(next.id);
      this.current = next.at;
      next.callback();
      await flushMicrotasks();
    }
    this.current = target;
    await flushMicrotasks();
  }
}

export interface FakeRoute {
  /** 拨号耗时（假时钟毫秒）。 */
  readonly delayMs: number;
  /** true = 拨号失败。 */
  readonly fail?: boolean;
  /** 链路是否回应心跳（缺省 true）。 */
  readonly responsive?: boolean;
}

export class FakeLink implements Link {
  closed = false;
  responsive: boolean;
  private readonly closeListeners = new Set<() => void>();

  constructor(
    readonly candidate: PathCandidate,
    readonly openedAt: number,
    responsive = true,
  ) {
    this.responsive = responsive;
  }

  close(): void {
    this.closed = true;
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** 模拟对端断开。 */
  drop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) listener();
  }
}

export interface DialRecord {
  readonly url: string;
  readonly at: number;
  outcome: 'pending' | 'connected' | 'failed' | 'aborted';
}

export class FakeDialer implements Dialer<FakeLink> {
  readonly dials: DialRecord[] = [];
  readonly links: FakeLink[] = [];
  private readonly routes = new Map<string, FakeRoute>();

  constructor(
    private readonly clock: FakeClock,
    routes: Readonly<Record<string, FakeRoute>> = {},
  ) {
    for (const [url, route] of Object.entries(routes)) this.routes.set(url, route);
  }

  setRoute(url: string, route: FakeRoute): void {
    this.routes.set(url, route);
  }

  dial(candidate: PathCandidate, signal: AbortSignal): Promise<FakeLink> {
    const record: DialRecord = { url: candidate.url, at: this.clock.now(), outcome: 'pending' };
    this.dials.push(record);
    const route = this.routes.get(candidate.url) ?? { delayMs: 0, fail: true };
    return new Promise((resolve, reject) => {
      const handle = this.clock.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        if (route.fail) {
          record.outcome = 'failed';
          reject(new Error(`dial failed: ${candidate.url}`));
          return;
        }
        record.outcome = 'connected';
        const link = new FakeLink(candidate, this.clock.now(), route.responsive ?? true);
        this.links.push(link);
        resolve(link);
      }, route.delayMs);
      const onAbort = (): void => {
        this.clock.clearTimeout(handle);
        record.outcome = 'aborted';
        reject(new DOMException('dial aborted', 'AbortError'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  dialsTo(url: string): DialRecord[] {
    return this.dials.filter((record) => record.url === url);
  }
}

/** 成对明文通道：client 端交给 CcpClient，server 端由测试脚本应答。 */
export interface FakeRpcServer {
  /** client 发出的全部消息（原样文本）。 */
  readonly received: string[];
  onRequest(listener: (message: string) => void): () => void;
  /** 向 client 投递一条消息（响应或通知）。 */
  deliver(message: string): void;
  close(reason?: string): void;
}

export function createFakeRpcPair(): { client: RpcChannel; server: FakeRpcServer } {
  const clientListeners = new Set<(message: string) => void>();
  const closeListeners = new Set<(reason: string) => void>();
  const serverListeners = new Set<(message: string) => void>();
  const received: string[] = [];
  let closed = false;

  const client: RpcChannel = {
    send(message) {
      if (closed) throw new Error('channel closed');
      received.push(message);
      for (const listener of [...serverListeners]) listener(message);
    },
    onMessage(listener) {
      clientListeners.add(listener);
      return () => clientListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
  };

  const server: FakeRpcServer = {
    received,
    onRequest(listener) {
      serverListeners.add(listener);
      return () => serverListeners.delete(listener);
    },
    deliver(message) {
      if (closed) throw new Error('channel closed');
      for (const listener of [...clientListeners]) listener(message);
    },
    close(reason = 'closed by peer') {
      if (closed) return;
      closed = true;
      for (const listener of [...closeListeners]) listener(reason);
    },
  };

  return { client, server };
}
