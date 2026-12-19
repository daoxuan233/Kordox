/**
 * 事件订阅器：前端唯一的后端事件订阅点（CP §8.1）。
 *
 * StrictMode 安全 / 幂等语义：
 * - 每个事件名在底层只建立 **一个** 后端监听（引用计数）；本地 handler 按身份去重：同一 handler 重复订阅
 *   只投递一次，需对应次数的退订才会移除。
 * - `subscribe` 同步返回退订函数，可重复调用（第二次起为空操作）。StrictMode 的「挂载 → 卸载 → 再挂载」
 *   不会产生重复监听，也不会在异步 listen 尚未完成时泄漏（完成时若已无 handler 立即退订）。
 * - 负载信封 `{ v: 1, ts, data }`（同时兼容平铺 `{ v: 1, ts, ...fields }`）在此统一解包；v ≠ 1 的事件被丢弃。
 *
 * 事件规模：10 个，= crates/arr-kernel/src/ipc/events.rs 的常量（IPC_EVENT 逐一镜像，EVENTS_EXHAUSTIVE /
 * IPC_EVENT_EXHAUSTIVE 编译期断言）。M2 新增 `orch:run`（负载 OrchestrationRunView，rev 单调递增；
 * 乱序 / 重复 / 过期由 src/state/orchestration.ts 按 rev 丢弃）。
 */

import { useEffect, useRef } from 'react';
import { getBackend } from './client';
import { toAppError } from './errors';
import { ORCHESTRATION_STATES } from './types';
import type { EventName, EventPayloadMap, OrchestrationRunView, Unlisten } from './types';

/** 后端 events.rs 事件常量的前端镜像（10 个，声明顺序一致）。 */
export const IPC_EVENT = {
  RUN_SPAN: 'run:span',
  RUN_AGENT_EVENT: 'run:agent-event',
  RUN_TRANSCRIPT_TICK: 'run:transcript-tick',
  SESSION_CHANGED: 'session:changed',
  ALIASES_RELOADED: 'aliases:reloaded',
  CLI_STATUS: 'cli:status',
  APP_ERROR: 'app:error',
  NODE_STATUS: 'node:status',
  /** M2 §0.5 #9：`EventEnvelope<OrchestrationRunView>`。 */
  ORCH_RUN: 'orch:run',
  COMPANION_STATUS: 'companion:status',
} as const satisfies Readonly<Record<string, EventName>>;

/** 编译期断言：IPC_EVENT 的取值覆盖全部 10 个事件名。 */
export const IPC_EVENT_EXHAUSTIVE: [Exclude<EventName, (typeof IPC_EVENT)[keyof typeof IPC_EVENT]>] extends [never]
  ? true
  : never = true;

export const ORCH_RUN_EVENT: 'orch:run' = IPC_EVENT.ORCH_RUN;

/** `orch:run` 负载的最小形状校验（id / sessionId / turnId / state / rev），不符合时由 store 丢弃。 */
export function isOrchestrationRunView(value: unknown): value is OrchestrationRunView {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.sessionId === 'string' &&
    typeof value.turnId === 'string' &&
    ORCHESTRATION_STATES.some((state) => state === value.state) &&
    typeof value.rev === 'number' &&
    Number.isSafeInteger(value.rev) &&
    value.rev >= 0 &&
    Array.isArray(value.steps) &&
    Array.isArray(value.decisions)
  );
}

export interface IpcEventMeta {
  event: EventName;
  v: 1;
  ts: number;
}

export type IpcEventHandler<E extends EventName> = (
  data: EventPayloadMap[E],
  meta: IpcEventMeta,
) => void;

type AnyHandler = (data: unknown, meta: IpcEventMeta) => void;

interface Channel {
  readonly event: EventName;
  /** handler → 订阅次数 */
  readonly handlers: Map<AnyHandler, number>;
  unlisten: Unlisten | null;
  attaching: boolean;
}

const channels = new Map<EventName, Channel>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 解包事件信封；形状不符或版本不符时返回 null。 */
export function unwrapEnvelope(raw: unknown): { v: 1; ts: number; data: unknown } | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  const ts = typeof raw.ts === 'number' ? raw.ts : Date.now();
  if (Object.prototype.hasOwnProperty.call(raw, 'data')) {
    return { v: 1, ts, data: raw.data };
  }
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'v' && key !== 'ts') data[key] = value;
  }
  return { v: 1, ts, data };
}

function dispatch(channel: Channel, raw: unknown): void {
  const envelope = unwrapEnvelope(raw);
  if (!envelope) {
    console.warn(`[ipc:event] 丢弃不符合信封约定的事件 ${channel.event}`, raw);
    return;
  }
  const meta: IpcEventMeta = { event: channel.event, v: envelope.v, ts: envelope.ts };
  // 先复制，避免 handler 内部退订影响本轮遍历
  for (const handler of [...channel.handlers.keys()]) {
    try {
      handler(envelope.data, meta);
    } catch (error) {
      console.error(`[ipc:event] ${channel.event} handler 抛出异常`, error);
    }
  }
}

function attach(channel: Channel): void {
  if (channel.unlisten || channel.attaching) return;
  channel.attaching = true;
  getBackend()
    .then((backend) => backend.listen(channel.event, (raw) => dispatch(channel, raw)))
    .then(
      (unlisten) => {
        channel.attaching = false;
        if (channel.handlers.size === 0 || channels.get(channel.event) !== channel) {
          unlisten(); // 监听建立期间已全部退订（StrictMode 卸载）或订阅器已重置
          return;
        }
        channel.unlisten = unlisten;
      },
      (error: unknown) => {
        channel.attaching = false;
        const appError = toAppError(error);
        console.error(`[ipc:event] 订阅 ${channel.event} 失败：${appError.code} ${appError.message}`);
      },
    );
}

function detach(channel: Channel): void {
  const unlisten = channel.unlisten;
  channel.unlisten = null;
  if (unlisten) unlisten();
}

/** 订阅后端事件；返回幂等的退订函数。 */
export function subscribe<E extends EventName>(event: E, handler: IpcEventHandler<E>): Unlisten {
  let channel = channels.get(event);
  if (!channel) {
    channel = { event, handlers: new Map(), unlisten: null, attaching: false };
    channels.set(event, channel);
  }
  const ch = channel;
  const key = handler as unknown as AnyHandler;
  ch.handlers.set(key, (ch.handlers.get(key) ?? 0) + 1);
  attach(ch);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const remaining = (ch.handlers.get(key) ?? 0) - 1;
    if (remaining > 0) {
      ch.handlers.set(key, remaining);
    } else {
      ch.handlers.delete(key);
    }
    if (ch.handlers.size === 0) detach(ch);
  };
}

/** React 绑定：组件生命周期内订阅；handler 变化不会导致重新订阅。 */
export function useIpcEvent<E extends EventName>(
  event: E,
  handler: IpcEventHandler<E>,
  enabled = true,
): void {
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  });
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribe(event, (data, meta) => handlerRef.current(data, meta));
  }, [event, enabled]);
}

/** 诊断信息（测试与 NodesModal 调试面板使用）。 */
export function eventHubStats(event: EventName): {
  handlers: number;
  attached: boolean;
  attaching: boolean;
} {
  const channel = channels.get(event);
  return {
    handlers: channel ? channel.handlers.size : 0,
    attached: channel ? channel.unlisten !== null : false,
    attaching: channel ? channel.attaching : false,
  };
}

/** 退订全部并清空订阅器（测试隔离 / 后端切换时使用）。 */
export function resetEventHub(): void {
  for (const channel of channels.values()) {
    channel.handlers.clear();
    detach(channel);
  }
  channels.clear();
}
