// Phase 1 R2 屏内回归共用装配（jsdom + @testing-library/preact 真渲染，零网络 I/O）：
// - startLive 注入 support/live-gateway.ts 的内存网关；拨号经「电脑可达」开关（false = 每次拨号立即失败，模拟电脑
//   不可达 / 恢复），并记录运行时拨出的每条链路（本地 close() 即模拟链路中断）；
// - 网关脚本、收件箱事件推送与路由 / 所见即所签屏的等待助手（与 live-screens.test.tsx 同口径）。

import { act, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { expect } from 'vitest';
import { liveConnectionStore, startLive } from '../../../src/app/live';
import * as liveRuntimeModule from '../../../src/app/live-runtime';
import { liveFlowStore } from '../../../src/app/live-ui';
import { go, type RouteId } from '../../../src/app/router';
import { inboxFeedStore } from '../../../src/app/ui-state';
import { AppShell } from '../../../src/components/AppShell';
import type { KeyStore } from '../../../src/crypto/keys';
import { FakeClock } from '../../../src/transport/fake-transport';
import type { FrameLink } from '../../../src/transport/link';
import type { Dialer } from '../../../src/transport/path-manager';
import {
  CARDS,
  confirmationRequired,
  fakeCredentials,
  isSecondStage,
  liveGateway,
  NOW,
  provisionedStore,
  random,
  RP_ID,
  type FakeCredentials,
  type GatewayRequest,
  type LiveGateway,
  type Responder,
} from './live-gateway';

export const LAZY = { timeout: 5000 };
export const ALT_CONFIRM = '无法滑动？改用按钮确认';
export const FLOW_TIMEOUT = 30_000;

// ── 网关脚本 ──────────────────────────────────────────────────────────────────────

export type Handler = (request: GatewayRequest) => Record<string, unknown> | undefined;

export function script(handlers: Readonly<Record<string, Handler>>): Responder {
  return (request) => handlers[request.method]?.(request);
}

export const ok = (result: unknown = {}): Record<string, unknown> => ({ result });

/** 第一段要求确认（网关同口径构造），第二段返回 result。 */
export function twoStage(
  payload: unknown,
  result: unknown = {},
  options: Parameters<typeof confirmationRequired>[2] = {},
): Handler {
  return (request) => (isSecondStage(request) ? ok(result) : confirmationRequired(request, payload, options));
}

export function card(runId: string, segment: 'decide' | 'merge' | 'pc_only', externalApprovalOnly = false) {
  return { runId, segment, queuedBehind: 0, externalApprovalOnly };
}

/** inbox.list 快照：缺省三张卡片之外再加若干（只有快照里的 runId 才能被选中处理）。 */
export function listing(...extra: readonly ReturnType<typeof card>[]): Handler {
  return () => ok({ cards: [...CARDS, ...extra], nextCursor: null });
}

export const params = (request: GatewayRequest | undefined): Record<string, unknown> => request?.params ?? {};
export const authOf = (request: GatewayRequest | undefined): Record<string, unknown> =>
  (params(request).auth as Record<string, unknown> | undefined) ?? {};

// ── 装配 ─────────────────────────────────────────────────────────────────────────

export interface Harness {
  readonly gateway: LiveGateway;
  readonly credentials: FakeCredentials;
  /** 电脑是否可达：false 时运行时的每次拨号都立即失败（重连随之进入退避）。 */
  readonly desktop: { reachable: boolean };
  /** 运行时拨出的全部链路（含配对链路），按拨号顺序。 */
  readonly links: FrameLink[];
  /** 运行时最近一次打开的 KeyStore（IndexedDB 擦除断言）。 */
  keyStore(): KeyStore;
}

/** 等到已连接且第 sessions 个会话的 hello → inbox.list → inbox.subscribe → companion.paths 全部完成。 */
export async function connected(gateway: LiveGateway, sessions = 1): Promise<void> {
  await waitFor(() => {
    expect(liveConnectionStore.get().phase).toBe('connected');
    expect(gateway.requests('companion.paths').length).toBeGreaterThanOrEqual(sessions);
  }, LAZY);
}

/** 已配对设备启动 live（startLive）；reachable = false 时冷启动即连不上电脑（不等连接）。 */
export async function boot(options: { readonly respond?: Responder; readonly reachable?: boolean } = {}): Promise<Harness> {
  const gateway = liveGateway();
  gateway.respond = options.respond;
  const stores = await provisionedStore(gateway.keys);
  const desktop = { reachable: options.reachable ?? true };
  const links: FrameLink[] = [];
  const dialer: Dialer<FrameLink> = {
    dial: async (candidate, signal) => {
      if (!desktop.reachable) throw new Error('desktop unreachable');
      const link = await gateway.dialer.dial(candidate, signal);
      links.push(link);
      return link;
    },
  };
  const credentials = fakeCredentials();
  let opened: KeyStore | null = null;
  await startLive({
    load: async () => liveRuntimeModule,
    rpId: RP_ID,
    openKeyStore: async () => {
      opened = await stores.open();
      return opened;
    },
    dialer,
    clock: new FakeClock(NOW),
    now: () => NOW,
    random,
    credentials: credentials.api,
  });
  if (desktop.reachable) await connected(gateway);
  return {
    gateway,
    credentials,
    desktop,
    links,
    keyStore: () => {
      if (!opened) throw new Error('key store was never opened');
      return opened;
    },
  };
}

// ── 事件与导航 ────────────────────────────────────────────────────────────────────

let seq = 0;

/** 每个用例开始前调用：事件序号从 1 重新计数。 */
export function resetEventSeq(): void {
  seq = 0;
}

/**
 * 按摘要推断网关真实会下发的事件类型（arr-kernel companion_outbox.kind 十类之一）：未识别类型在界面上一律只读兜底
 * （不给处理入口、不渲染提交动作），需要处理动作的用例必须以已识别的类型推送。
 */
export function kindFor(summary: Record<string, unknown>): string {
  if (summary.opens === 'diff') return summary.mergeId === undefined ? 'merge.ready' : 'merge.applied';
  if (summary.opens === 'budget') return 'budget.exceeded';
  if (summary.decisionId !== undefined) return 'decision.pending';
  return 'run.state';
}

/**
 * 网关推送一条 inbox.event 并等到收件箱游标推进到它；集合类事件（RELIST_KINDS）或未知 runId 会触发一次 inbox.list
 * 重拉——一并等它落定（请求已发出且快照已写回），之后按请求计数的断言才是确定的。
 */
export async function emit(
  gateway: LiveGateway,
  runId: string,
  summary: unknown,
  kind = kindFor(typeof summary === 'object' && summary !== null ? (summary as Record<string, unknown>) : {}),
): Promise<number> {
  seq += 1;
  const at = seq;
  const lists = gateway.requests('inbox.list').length;
  const cards = inboxFeedStore.get().cards;
  const relists = liveRuntimeModule.RELIST_KINDS.has(kind) || !cards.some((card) => card.runId === runId);
  act(() => {
    gateway.notify('inbox.event', { seq: at, kind, projectId: 'demo-api', runId, summary });
  });
  await waitFor(() => expect(inboxFeedStore.get().afterSeq).toBe(at), LAZY);
  if (relists) {
    await waitFor(() => {
      expect(gateway.requests('inbox.list').length).toBeGreaterThan(lists);
      expect(inboxFeedStore.get().cards).not.toBe(cards);
    }, LAZY);
  }
  return at;
}

export function renderApp(route: RouteId) {
  act(() => go(route));
  return render(<AppShell />);
}

export async function at(route: RouteId): Promise<HTMLElement> {
  const selector = `[data-screen="${route}"]`;
  await waitFor(() => expect(document.querySelector(selector)).not.toBeNull(), LAZY);
  return document.querySelector(selector) as HTMLElement;
}

export function navigate(route: RouteId): Promise<HTMLElement> {
  act(() => go(route));
  return at(route);
}

export function region(name: string): HTMLElement {
  return screen.getByRole('region', { name });
}

/** 所见即所签屏：等到只读视图就绪。 */
export async function signView(): Promise<HTMLElement> {
  await at('sign');
  await waitFor(() => expect(screen.getByRole('region', { name: '待签事项' })).toBeTruthy(), LAZY);
  return region('待签事项');
}

/** 滑动确认（以显式按钮代替拖动）→ Passkey 断言 → 第二段。 */
export async function approveSigning(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
  await waitFor(() => expect(liveFlowStore.get().outcome).toBe('done'), LAZY);
  await waitFor(() => expect(screen.getByText('签名已提交')).toBeTruthy(), LAZY);
}
