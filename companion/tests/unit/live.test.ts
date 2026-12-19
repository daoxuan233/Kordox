// app/live.ts（入口轻量层）+ app/inbox.ts（afterSeq 增量纯函数）+ ui-state.ts 的 inboxFeedStore：
// - IX-3：effectFor 对全部 11 种动作给出确定的界面效果；applyEffect / routeErrorAction 按效果调度；
// - LiveSink → store：连接、配对、hello、收件箱快照 / 增量（去重、排序、游标只进不退）、签批只读视图、撤权回配对页；
// - 懒加载：运行时只经一处动态 import() 加载，并发 ensureLiveRuntime 只加载一次；入口文件对 ./live-runtime 只有类型引用；
// - inboxFeedStore 初值保持演示夹具（既有屏单测不受影响），进入 live 时清空演示数据；
// - Phase 1 R4 · MAJOR 2：startLive() 等待期间已 stopLive() / 撤权（启动纪元已变），迟到的拒绝静默返回 'stopped' /
//   'revoked'，绝不把已停止 / 已撤权的界面改写成 error；未被取代的失败照常落为 error。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEMO_INBOX, DEMO_INBOX_EVENTS } from '../../src/app/demo';
import {
  inboxEventSummary,
  latestEventByRun,
  MAX_FEED_EVENTS,
  mergeInboxEvents,
  summarizeInbox,
} from '../../src/app/inbox';
import {
  applyEffect,
  CLIENT_VERSION,
  createLiveSink,
  effectFor,
  ensureLiveRuntime,
  LIVE_FEATURES,
  liveAuthStore,
  liveConnectionStore,
  liveRuntime,
  liveSignStore,
  resetLiveState,
  REVOKED_MESSAGE,
  routeErrorAction,
  startLive,
  stopLive,
  type EffectTarget,
  type RuntimeLoader,
} from '../../src/app/live';
import type { LiveRuntime, LiveRuntimeOptions, LiveSink } from '../../src/app/live-runtime';
import { routeStore } from '../../src/app/router';
import { enterLiveInbox, inboxFeedStore, resetUiState, toastStore } from '../../src/app/ui-state';
import type { InboxEvent } from '../../src/ccp/bindings/InboxEvent';
import { DESKTOP_ONLY_MESSAGE, type CcpErrorAction } from '../../src/ccp/errors';
import type { PreparedConfirmation } from '../../src/crypto/webauthn';

const COMPANION = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

afterEach(() => {
  resetLiveState();
  resetUiState();
});

const event = (seq: number, runId = `run-${seq}`, summary: unknown = {}): InboxEvent => ({
  seq,
  kind: 'run.update',
  projectId: 'demo-api',
  runId,
  summary,
});

describe('IX-3 effect routing', () => {
  const cases: [CcpErrorAction, ReturnType<typeof effectFor>][] = [
    [
      {
        kind: 'stale-receipt',
        detail: {
          state: 'resolved',
          currentRev: 4,
          actorChannel: null,
          actorDeviceId: null,
          actorDeviceName: null,
          actorDeviceRevoked: false,
          actorPath: null,
          resolvedAt: null,
          choice: null,
        },
      },
      { kind: 'refresh', message: '另一端已处理，已刷新为最新状态' },
    ],
    [{ kind: 'desktop-only', message: DESKTOP_ONLY_MESSAGE }, { kind: 'toast', message: DESKTOP_ONLY_MESSAGE }],
    [{ kind: 'wipe-keys-and-repair', revokedAt: 1 }, { kind: 'navigate', route: 'pair', message: REVOKED_MESSAGE }],
    [{ kind: 'silent-rehandshake', reason: 'idle' }, { kind: 'none' }],
    [{ kind: 'backoff', retryAfterMs: 2_500 }, { kind: 'toast', message: '操作太频繁，请 3 秒后再试' }],
    [
      {
        kind: 'confirmation-required',
        detail: { confirm: { reason: 'r', digest: 'd', summary: {} }, params: { digest: 'd', normalized: {} } },
      },
      { kind: 'navigate', route: 'sign', message: '待签内容已变化，请重新核对后再签' },
    ],
    [{ kind: 'run-state-stale', detail: { state: 'running', updatedAt: 1 } }, { kind: 'refresh', message: '运行状态已变化，已刷新为最新状态' }],
    [{ kind: 'rollback-drifted', driftedPaths: ['a'], message: DESKTOP_ONLY_MESSAGE }, { kind: 'toast', message: DESKTOP_ONLY_MESSAGE }],
    [{ kind: 'shadow-missing', shadowRef: 'x', message: DESKTOP_ONLY_MESSAGE }, { kind: 'toast', message: DESKTOP_ONLY_MESSAGE }],
    [{ kind: 'passkey-unsupported' }, { kind: 'toast', message: '此设备的通行密钥算法不受支持，本设备最高只能处理 T1 事项' }],
    [
      { kind: 'failed', rpcCode: -32000, code: 'IDEMPOTENCY_CONFLICT', reason: null, message: 'internal detail' },
      { kind: 'toast', message: '操作未完成，请稍后重试' },
    ],
  ];

  it.each(cases)('maps %j', (action, effect) => {
    expect(effectFor(action)).toEqual(effect);
  });

  it('covers every action kind exactly once', () => {
    expect(new Set(cases.map(([action]) => action.kind)).size).toBe(11);
  });

  it('applies effects through the target and never leaks raw server messages', () => {
    const log: string[] = [];
    const target: EffectTarget = {
      toast: (message) => log.push(`toast:${message}`),
      navigate: (route) => log.push(`go:${route}`),
      refresh: () => log.push('refresh'),
    };
    applyEffect({ kind: 'none' }, target);
    routeErrorAction({ kind: 'wipe-keys-and-repair', revokedAt: 1 }, target);
    routeErrorAction({ kind: 'run-state-stale', detail: { state: 'running', updatedAt: 1 } }, target);
    routeErrorAction({ kind: 'failed', rpcCode: -1, code: null, reason: null, message: 'stack trace' }, target);
    expect(log).toEqual([
      'go:pair',
      `toast:${REVOKED_MESSAGE}`,
      'refresh',
      'toast:运行状态已变化，已刷新为最新状态',
      'toast:操作未完成，请稍后重试',
    ]);
  });

  it('the default target toasts and navigates through the shared stores', () => {
    routeErrorAction({ kind: 'confirmation-required', detail: { confirm: { reason: 'r', digest: 'd', summary: {} }, params: { digest: 'd', normalized: {} } } });
    expect(routeStore.get().route).toBe('sign');
    expect(toastStore.get().message).toBe('待签内容已变化，请重新核对后再签');
  });
});

describe('inbox feed reducers (afterSeq incremental)', () => {
  it('drops replays at or below afterSeq, duplicates and invalid seq, and sorts ascending', () => {
    const current = [event(3), event(5)];
    const result = mergeInboxEvents(current, 5, [event(9), event(4), event(5), event(7), event(7, 'other'), event(-1), event(1.5), event(6)]);
    expect(result.added.map((e) => e.seq)).toEqual([6, 7, 9]);
    expect(result.events.map((e) => e.seq)).toEqual([3, 5, 6, 7, 9]);
    expect(result.afterSeq).toBe(9);
    expect(result.added.find((e) => e.seq === 7)?.runId).toBe('run-7');
  });

  it('never moves the cursor backwards and keeps the original array when nothing is new', () => {
    const current = [event(10)];
    const result = mergeInboxEvents(current, 10, [event(2), event(10)]);
    expect(result.events).toBe(current);
    expect(result.afterSeq).toBe(10);
    expect(result.added).toEqual([]);
  });

  it(`keeps at most ${MAX_FEED_EVENTS} events (the newest)`, () => {
    const incoming = Array.from({ length: 12 }, (_, i) => event(i + 1));
    const result = mergeInboxEvents([], 0, incoming, 5);
    expect(result.events.map((e) => e.seq)).toEqual([8, 9, 10, 11, 12]);
    expect(result.afterSeq).toBe(12);
  });

  it('summarises events defensively and picks the latest event per run', () => {
    expect(inboxEventSummary(event(1, 'r', { title: ' 标题 ', detail: '说明', tier: 't2', opens: 'diff', rev: 3 }))).toEqual({
      title: '标题',
      detail: '说明',
      tier: 't2',
      opens: 'diff',
      rev: 3,
    });
    expect(inboxEventSummary(event(2, 'r', { title: 42, tier: 't9', opens: 'javascript:', rev: -1 }))).toEqual({
      title: '有新的事项待你处理',
      detail: '',
      tier: 't1',
      opens: 'decision',
    });
    expect(inboxEventSummary(event(3, 'r', ['x'])).title).toBe('有新的事项待你处理');
    expect(inboxEventSummary(event(4, 'r', { title: 'x'.repeat(500) })).title).toHaveLength(200);
    const latest = latestEventByRun([event(1, 'a'), event(4, 'a'), event(2, 'b'), event(3, 'a')]);
    expect(latest.get('a')?.seq).toBe(4);
    expect(latest.get('b')?.seq).toBe(2);
  });

  it('summarises cards and events with the same segment rules as the screens', () => {
    const digest = summarizeInbox(DEMO_INBOX.cards, DEMO_INBOX_EVENTS);
    expect(digest.total).toBe(DEMO_INBOX.cards.length);
    expect(digest.actionable + digest.desktopOnly).toBe(digest.total);
    expect(digest.desktopOnly).toBe(2);
    expect(digest.segments.pc_only).toBe(2);
    expect(digest.latestSeq).toBe(480);
  });
});

describe('inboxFeedStore', () => {
  it('starts from the demo fixtures and returns to them on reset', () => {
    expect(inboxFeedStore.get()).toEqual({
      mode: 'demo',
      cards: DEMO_INBOX.cards,
      events: DEMO_INBOX_EVENTS,
      afterSeq: 480,
      gap: false,
    });
    enterLiveInbox();
    expect(inboxFeedStore.get()).toEqual({ mode: 'live', cards: [], events: [], afterSeq: 0, gap: false });
    resetUiState();
    expect(inboxFeedStore.get().mode).toBe('demo');
  });

  it('enterLiveInbox is idempotent once live data has arrived', () => {
    const sink = createLiveSink();
    sink.inboxEvents([event(3)]);
    enterLiveInbox();
    expect(inboxFeedStore.get().events.map((e) => e.seq)).toEqual([3]);
  });
});

describe('LiveSink → stores', () => {
  it('tracks connection, pairing and hello', () => {
    const sink = createLiveSink();
    sink.paired(null);
    expect(liveConnectionStore.get().phase).toBe('unpaired');
    sink.paired({ deviceId: 'dev-1' });
    expect(liveAuthStore.get()).toMatchObject({ paired: true, deviceId: 'dev-1', revoked: false });
    sink.connection({ phase: 'connecting', attempt: 2 });
    expect(liveConnectionStore.get()).toMatchObject({ phase: 'connecting', attempt: 2 });
    sink.connection({ phase: 'connected', path: 'relay', transport: 'relay', since: 5 });
    expect(liveConnectionStore.get()).toEqual({ phase: 'connected', path: 'relay', transport: 'relay', attempt: 0, since: 5 });
    sink.hello({
      sessionId: '00',
      serverTime: Date.now() + 1_000,
      maxSeq: 1,
      gap: false,
      device: {
        displayName: 'demo-phone-1',
        tierMax: 't2',
        scopes: [],
        allowTaskDispatch: false,
        maxTaskBudgetTokens: 0,
        grants: [],
        webauthnRegistered: true,
        requireWebauthnT2: true,
      },
      features: { relay: false, k1: false, k2: false },
      limits: {},
    });
    expect(liveAuthStore.get()).toMatchObject({ tierMax: 't2', webauthnRegistered: true });
    expect(liveAuthStore.get().serverOffsetMs).toBeGreaterThan(0);
    sink.connection({ phase: 'closed', reason: 'stopped' });
    expect(liveConnectionStore.get().phase).toBe('closed');
  });

  it('replaces demo data on entering live and applies snapshots and increments', () => {
    const sink = createLiveSink();
    sink.inboxReset();
    sink.inboxSnapshot([{ runId: 'r1', segment: 'decide', queuedBehind: 0, externalApprovalOnly: false }], true);
    sink.inboxEvents([event(2), event(1)]);
    sink.inboxEvents([event(2), event(3)]);
    const feed = inboxFeedStore.get();
    expect(feed.mode).toBe('live');
    expect(feed.cards.map((card) => card.runId)).toEqual(['r1']);
    expect(feed.gap).toBe(true);
    expect(feed.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(feed.afterSeq).toBe(3);
  });

  it('carries the verified read-only view while signing', () => {
    const sink = createLiveSink();
    const prepared = Object.freeze({ payload: { resolvedAttempt: 3 } }) as unknown as PreparedConfirmation;
    sink.signing({ phase: 'requesting', method: 'merge.apply' });
    expect(liveSignStore.get()).toEqual({ phase: 'requesting', method: 'merge.apply', prepared: null, code: null });
    sink.signing({ phase: 'awaiting-user', method: 'merge.apply', prepared });
    expect(liveSignStore.get().prepared).toBe(prepared);
    sink.signing({ phase: 'refused', method: 'merge.apply', code: 'USER_NOT_VERIFIED' });
    expect(liveSignStore.get()).toEqual({ phase: 'refused', method: 'merge.apply', prepared, code: 'USER_NOT_VERIFIED' });
  });

  it('on revocation clears live state and returns to pairing', () => {
    const sink = createLiveSink();
    sink.paired({ deviceId: 'dev-1' });
    sink.inboxEvents([event(1)]);
    sink.revoked({ source: 'session-closing', revokedAt: null });
    expect(liveAuthStore.get()).toMatchObject({ paired: false, revoked: true, deviceId: null });
    expect(liveConnectionStore.get().phase).toBe('revoked');
    expect(inboxFeedStore.get()).toEqual({ mode: 'live', cards: [], events: [], afterSeq: 0, gap: false });
    expect(routeStore.get().route).toBe('pair');
    expect(toastStore.get().message).toBe(REVOKED_MESSAGE);
  });
});

describe('lazy runtime loading', () => {
  function fakeLoader() {
    const created: LiveRuntimeOptions[] = [];
    let loads = 0;
    let stops = 0;
    const runtime = {
      resume: async () => 'connecting' as const,
      stop: () => {
        stops += 1;
      },
    } as unknown as LiveRuntime;
    const load: RuntimeLoader = async () => {
      loads += 1;
      return {
        createLiveRuntime: (options: LiveRuntimeOptions) => {
          created.push(options);
          return runtime;
        },
      };
    };
    return { load, created, runtime, loads: () => loads, stops: () => stops };
  }

  it('loads the runtime once even for concurrent callers and wires the sink', async () => {
    const f = fakeLoader();
    const [a, b] = await Promise.all([ensureLiveRuntime({ load: f.load, rpId: 'pwa.example.com' }), ensureLiveRuntime({ load: f.load })]);
    expect(a).toBe(f.runtime);
    expect(b).toBe(f.runtime);
    expect(f.loads()).toBe(1);
    expect(liveRuntime()).toBe(f.runtime);
    expect(f.created[0]).toMatchObject({ rpId: 'pwa.example.com', clientVersion: CLIENT_VERSION, features: LIVE_FEATURES });
    expect(typeof f.created[0].sink.inboxEvents).toBe('function');
  });

  it('startLive resumes and stopLive stops the runtime', async () => {
    const f = fakeLoader();
    expect(await startLive({ load: f.load, rpId: 'pwa.example.com' })).toBe('connecting');
    stopLive();
    expect(f.stops()).toBe(1);
    expect(liveConnectionStore.get().phase).toBe('off');
  });

  it('reports a failed load as an error phase', async () => {
    await expect(startLive({ load: () => Promise.reject(new Error('offline')) })).rejects.toThrow('offline');
    expect(liveConnectionStore.get().phase).toBe('error');
    expect(liveRuntime()).toBeNull();
  });

  it('the entry layer references ./live-runtime only through types and one dynamic import()', () => {
    const file = join(COMPANION, 'src', 'app', 'live.ts');
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
    const valueImports: string[] = [];
    const dynamicImports: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const typeOnly = node.importClause?.isTypeOnly === true;
        if (!typeOnly && node.moduleSpecifier.text.includes('live-runtime')) valueImports.push(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [first] = node.arguments;
        if (first && ts.isStringLiteralLike(first)) dynamicImports.push(first.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(valueImports).toEqual([]);
    expect(dynamicImports).toEqual(['./live-runtime.js']);
  });

  it('only transport/dialers.ts reaches the relay client module, via the .js suffix', () => {
    const runtime = readFileSync(join(COMPANION, 'src', 'app', 'live-runtime.ts'), 'utf8');
    const dialers = readFileSync(join(COMPANION, 'src', 'transport', 'dialers.ts'), 'utf8');
    expect(runtime).not.toMatch(/from '\.\.\/transport\/relay/);
    expect(dialers).toMatch(/from '\.\/relay\.js'/);
  });

  it('reports the package version to the gateway', () => {
    const pkg = JSON.parse(readFileSync(join(COMPANION, 'package.json'), 'utf8')) as { version: string };
    expect(CLIENT_VERSION).toBe(pkg.version);
  });
});

// ── Phase 1 R4 · MAJOR 2：被取代的启动绝不把已停止 / 已撤权的界面改写成 error ─────────────────────

describe('R4 MAJOR 2: a superseded startLive() never rewrites the stopped or revoked UI as error', () => {
  /** resume() 悬挂、由用例决定何时以拒绝结算的运行时替身（同时截获 sink，便于注入撤权）。 */
  function heldRuntime() {
    let rejectResume: (error: unknown) => void = () => undefined;
    let resumed = false;
    let sink: LiveSink | null = null;
    const runtime = {
      resume: () => {
        resumed = true;
        return new Promise<never>((_, reject) => (rejectResume = reject));
      },
      stop: () => undefined,
    } as unknown as LiveRuntime;
    const load: RuntimeLoader = async () => ({
      createLiveRuntime: (options: LiveRuntimeOptions) => {
        sink = options.sink;
        return runtime;
      },
    });
    return {
      load,
      reject: (error: unknown) => rejectResume(error),
      resumed: () => resumed,
      sink: (): LiveSink => {
        if (!sink) throw new Error('runtime was never created');
        return sink;
      },
    };
  }

  it('a resume() that rejects after stopLive() resolves as stopped and leaves the phase off', async () => {
    const h = heldRuntime();
    const started = startLive({ load: h.load });
    await vi.waitFor(() => expect(h.resumed()).toBe(true));
    expect(liveConnectionStore.get().phase).toBe('loading');
    stopLive();
    h.reject(new Error('IndexedDB blocked'));
    expect(await started).toBe('stopped');
    expect(liveConnectionStore.get().phase).toBe('off');
  });

  it('a resume() that rejects after the revocation resolves as revoked and leaves the cleared UI intact', async () => {
    const h = heldRuntime();
    const started = startLive({ load: h.load });
    await vi.waitFor(() => expect(h.resumed()).toBe(true));
    h.sink().revoked({ source: 'session-closing', revokedAt: null });
    h.reject(new Error('transaction aborted'));
    expect(await started).toBe('revoked');
    expect(liveConnectionStore.get().phase).toBe('revoked');
    expect(liveAuthStore.get()).toMatchObject({ paired: false, revoked: true });
  });

  it('a lazy-chunk load that rejects after stopLive() is silent as well', async () => {
    let fail: (error: unknown) => void = () => undefined;
    const started = startLive({ load: () => new Promise((_, reject) => (fail = reject)) });
    stopLive();
    fail(new Error('chunk failed to load'));
    expect(await started).toBe('stopped');
    expect(liveConnectionStore.get().phase).toBe('off');
    expect(liveRuntime()).toBeNull();
  });

  it('a rejection that was not superseded still reports the error phase', async () => {
    const h = heldRuntime();
    const started = startLive({ load: h.load });
    await vi.waitFor(() => expect(h.resumed()).toBe(true));
    h.reject(new Error('IndexedDB blocked'));
    await expect(started).rejects.toThrow('IndexedDB blocked');
    expect(liveConnectionStore.get().phase).toBe('error');
  });

  it('end to end with the real runtime: a KeyStore open that rejects after stopLive() leaves the stopped UI untouched', async () => {
    let failOpen: (error: unknown) => void = () => undefined;
    let opened = false;
    const started = startLive({
      load: () => import('../../src/app/live-runtime'),
      rpId: 'pwa.example.com',
      openKeyStore: () => {
        opened = true;
        return new Promise((_, reject) => (failOpen = reject));
      },
    });
    await vi.waitFor(() => expect(opened).toBe(true), { timeout: 5_000 });
    stopLive();
    failOpen(new Error('IndexedDB blocked'));
    expect(await started).toBe('stopped');
    expect(liveConnectionStore.get().phase).toBe('off');
    expect(liveAuthStore.get().paired).toBe(false);
  });
});
