// @vitest-environment node
// PathManager 状态机（假时钟 + 假拨号器，全确定性）：Happy Eyeballs 中继延后 300 ms、直连全败即起拨中继、
// 1/2/4/8/15 s 退避、5 s × 2 心跳判死、链路断开重连、中继上每 15 s 探测直连并先建后拆、stop() 收尾。

import { describe, expect, it } from 'vitest';
import type { PathCandidate } from '../../src/ccp/bindings/PathCandidate';
import {
  DIRECT_PROBE_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_MAX_MISSES,
  PathManager,
  pathKindOf,
  RELAY_DELAY_MS,
  RETRY_BACKOFF_MS,
  type PathEvent,
  type SessionContext,
  type SessionHooks,
} from '../../src/transport/path-manager';
import { FakeClock, FakeDialer, type FakeLink, type FakeRoute } from '../../src/transport/fake-transport';
import { DEMO_PATHS } from '../../fixtures/demo-hello';

const [DIRECT, TAILNET, RELAY] = DEMO_PATHS;

interface FakeSession {
  readonly id: number;
  readonly link: FakeLink;
  readonly context: SessionContext;
  closed: boolean;
}

function harness(routes: Readonly<Record<string, FakeRoute>>, candidates: readonly PathCandidate[] = DEMO_PATHS) {
  const clock = new FakeClock();
  const dialer = new FakeDialer(clock, routes);
  const sessions: FakeSession[] = [];
  const log: string[] = [];
  const rejectOpen = new Set<string>();
  const events: { at: number; event: PathEvent }[] = [];
  const hooks: SessionHooks<FakeSession, FakeLink> = {
    openSession: async (link, context) => {
      if (rejectOpen.has(link.candidate.url)) throw new Error('handshake failed');
      const session: FakeSession = { id: sessions.length + 1, link, context, closed: false };
      sessions.push(session);
      log.push(`open:${context.path}`);
      return session;
    },
    ping: (session) =>
      session.link.responsive && !session.link.closed ? Promise.resolve() : new Promise<void>(() => undefined),
    closeSession: (session) => {
      session.closed = true;
      log.push(`close:${session.context.path}`);
    },
  };
  const manager = new PathManager<FakeSession, FakeLink>({
    dialer,
    hooks,
    candidates: () => candidates,
    clock,
    onEvent: (event) => events.push({ at: clock.now(), event }),
  });
  const ofType = <T extends PathEvent['type']>(type: T) =>
    events.filter((entry) => entry.event.type === type) as { at: number; event: Extract<PathEvent, { type: T }> }[];
  return { clock, dialer, sessions, log, rejectOpen, events, manager, ofType };
}

describe('constants', () => {
  it('match the unified-plan §2.3.1 timings', () => {
    expect(RELAY_DELAY_MS).toBe(300);
    expect(HEARTBEAT_INTERVAL_MS).toBe(5_000);
    expect(HEARTBEAT_MAX_MISSES).toBe(2);
    expect(DIRECT_PROBE_INTERVAL_MS).toBe(15_000);
    expect(RETRY_BACKOFF_MS).toEqual([1_000, 2_000, 4_000, 8_000, 15_000]);
    expect(DEMO_PATHS.map(pathKindOf)).toEqual(['direct', 'direct', 'relay']);
  });
});

describe('Happy Eyeballs connect', () => {
  it('lets a fast direct path win before the relay is ever dialed', async () => {
    const h = harness({
      [DIRECT.url]: { delayMs: 50 },
      [TAILNET.url]: { delayMs: 100 },
      [RELAY.url]: { delayMs: 10 },
    });
    h.manager.start();
    h.manager.start();
    expect(h.manager.state).toEqual({ phase: 'connecting', attempt: 1 });
    await h.clock.advance(50);
    expect(h.manager.state).toEqual({ phase: 'connected', path: 'direct', candidate: DIRECT, since: 50 });
    expect(h.dialer.dialsTo(RELAY.url)).toHaveLength(0);
    expect(h.dialer.dialsTo(TAILNET.url)[0].outcome).toBe('aborted');
    expect(h.dialer.dials).toHaveLength(2);
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0].context).toEqual({ afterSeq: 0, path: 'direct', candidate: DIRECT });
    expect(h.manager.session).toBe(h.sessions[0]);
    await h.clock.advance(1_000);
    expect(h.dialer.dialsTo(RELAY.url)).toHaveLength(0);
  });

  it('starts the relay dial at exactly 300 ms while direct candidates are slow', async () => {
    const h = harness({
      [DIRECT.url]: { delayMs: 1_000 },
      [TAILNET.url]: { delayMs: 1_000 },
      [RELAY.url]: { delayMs: 50 },
    });
    h.manager.start();
    await h.clock.advance(299);
    expect(h.dialer.dialsTo(RELAY.url)).toHaveLength(0);
    await h.clock.advance(1);
    expect(h.dialer.dialsTo(RELAY.url).map((dial) => dial.at)).toEqual([300]);
    await h.clock.advance(50);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'relay', since: 350 });
    expect(h.dialer.dialsTo(DIRECT.url)[0].outcome).toBe('aborted');
    expect(h.dialer.dialsTo(TAILNET.url)[0].outcome).toBe('aborted');
    expect(h.ofType('dial').map((entry) => entry.event.probe)).toEqual([false, false, false]);
  });

  it('dials the relay immediately once every direct candidate has failed', async () => {
    const h = harness({
      [DIRECT.url]: { delayMs: 20, fail: true },
      [TAILNET.url]: { delayMs: 40, fail: true },
      [RELAY.url]: { delayMs: 10 },
    });
    h.manager.start();
    await h.clock.advance(40);
    expect(h.dialer.dialsTo(RELAY.url).map((dial) => dial.at)).toEqual([40]);
    await h.clock.advance(10);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'relay', since: 50 });
  });

  it('treats a failed session handshake like a failed dial', async () => {
    const h = harness({
      [DIRECT.url]: { delayMs: 10 },
      [TAILNET.url]: { delayMs: 10, fail: true },
      [RELAY.url]: { delayMs: 10 },
    });
    h.rejectOpen.add(DIRECT.url);
    h.manager.start();
    await h.clock.advance(20);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'relay', since: 20 });
    expect(h.dialer.links.find((link) => link.candidate.url === DIRECT.url)?.closed).toBe(true);
  });

  it('retries with 1 s, 2 s, 4 s, 8 s, then 15 s backoff and resets after success', async () => {
    const h = harness({});
    h.manager.start();
    await h.clock.advance(45_000);
    const attempts = h
      .ofType('state')
      .filter((entry) => entry.event.state.phase === 'connecting')
      .map((entry) => entry.at);
    expect(attempts).toEqual([0, 1_000, 3_000, 7_000, 15_000, 30_000, 45_000]);
    expect(h.manager.state).toEqual({ phase: 'connecting', attempt: 7 });
    h.dialer.setRoute(TAILNET.url, { delayMs: 5 });
    await h.clock.advance(15_005);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'direct', candidate: TAILNET, since: 60_005 });
    h.dialer.links[0].drop();
    expect(h.manager.state).toEqual({ phase: 'connecting', attempt: 1 });
  });
});

describe('heartbeat', () => {
  it('declares the path dead after two consecutive 5 s misses and resumes with afterSeq', async () => {
    const h = harness({ [DIRECT.url]: { delayMs: 10 }, [TAILNET.url]: { delayMs: 10, fail: true } });
    h.manager.start();
    await h.clock.advance(10);
    h.manager.ackSeq(41);
    h.manager.ackSeq(42);
    h.manager.ackSeq(7);
    expect(h.manager.afterSeq).toBe(42);
    h.dialer.links[0].responsive = false;
    await h.clock.advance(15_000);
    expect(h.ofType('heartbeat-miss').map((entry) => [entry.at, entry.event.misses])).toEqual([
      [10_010, 1],
      [15_010, 2],
    ]);
    expect(h.ofType('path-dead').map((entry) => [entry.at, entry.event.reason])).toEqual([[15_010, 'heartbeat']]);
    expect(h.sessions[0].closed).toBe(true);
    expect(h.dialer.links[0].closed).toBe(true);
    await h.clock.advance(10);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'direct', since: 15_020 });
    expect(h.sessions[1].context.afterSeq).toBe(42);
  });

  it('forgives a single miss when the next ping is answered', async () => {
    const h = harness({ [DIRECT.url]: { delayMs: 10 }, [TAILNET.url]: { delayMs: 10, fail: true } });
    h.manager.start();
    await h.clock.advance(4_990);
    h.dialer.links[0].responsive = false;
    await h.clock.advance(1_000);
    h.dialer.links[0].responsive = true;
    await h.clock.advance(30_000);
    expect(h.ofType('heartbeat-miss')).toHaveLength(1);
    expect(h.ofType('path-dead')).toHaveLength(0);
    expect(h.manager.session).toBe(h.sessions[0]);
  });

  it('reconnects when the link closes underneath the session', async () => {
    const h = harness({ [DIRECT.url]: { delayMs: 10 }, [TAILNET.url]: { delayMs: 10, fail: true } });
    h.manager.start();
    await h.clock.advance(10);
    h.dialer.links[0].drop();
    expect(h.ofType('path-dead').map((entry) => entry.event.reason)).toEqual(['link-closed']);
    expect(h.sessions[0].closed).toBe(true);
    await h.clock.advance(10);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'direct', since: 20 });
  });
});

describe('direct probing while on relay', () => {
  it('probes every 15 s and switches make-before-break with a new session', async () => {
    const h = harness({
      [DIRECT.url]: { delayMs: 10, fail: true },
      [TAILNET.url]: { delayMs: 10, fail: true },
      [RELAY.url]: { delayMs: 10 },
    });
    h.manager.start();
    await h.clock.advance(20);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'relay', since: 20 });
    h.manager.ackSeq(9);

    await h.clock.advance(15_000);
    const firstProbe = h.ofType('dial').filter((entry) => entry.event.probe);
    expect(firstProbe.map((entry) => [entry.at, entry.event.candidate.url])).toEqual([
      [15_020, DIRECT.url],
      [15_020, TAILNET.url],
    ]);
    await h.clock.advance(10);
    expect(h.manager.state).toMatchObject({ path: 'relay' });

    h.dialer.setRoute(DIRECT.url, { delayMs: 30 });
    await h.clock.advance(15_000);
    expect(h.ofType('dial').filter((entry) => entry.event.probe)).toHaveLength(4);
    await h.clock.advance(30);
    // 第一次探测 15,030 落败后重新排期 → 第二次探测 30,030 起拨，直连 30 ms 后建好会话。
    expect(h.manager.state).toEqual({ phase: 'connected', path: 'direct', candidate: DIRECT, since: 30_060 });
    expect(h.ofType('switched').map((entry) => entry.event)).toEqual([
      { type: 'switched', from: 'relay', to: 'direct' },
    ]);
    expect(h.log).toEqual(['open:relay', 'open:direct', 'close:relay']);
    const relayLink = h.dialer.links.find((link) => link.candidate.url === RELAY.url);
    expect(relayLink?.closed).toBe(true);
    expect(h.sessions[1].context).toEqual({ afterSeq: 9, path: 'direct', candidate: DIRECT });
    expect(h.dialer.dialsTo(RELAY.url)).toHaveLength(1);

    await h.clock.advance(60_000);
    expect(h.ofType('dial').filter((entry) => entry.event.probe)).toHaveLength(4);
    expect(h.ofType('path-dead')).toHaveLength(0);
  });

  it('does not probe while already on a direct path', async () => {
    const h = harness({ [DIRECT.url]: { delayMs: 10 }, [TAILNET.url]: { delayMs: 10, fail: true } });
    h.manager.start();
    await h.clock.advance(60_000);
    expect(h.ofType('dial').filter((entry) => entry.event.probe)).toHaveLength(0);
  });
});

describe('stop()', () => {
  it('aborts in-flight dials and ignores late results', async () => {
    const h = harness({ [DIRECT.url]: { delayMs: 100 }, [TAILNET.url]: { delayMs: 100 }, [RELAY.url]: { delayMs: 100 } });
    h.manager.start();
    await h.clock.advance(50);
    h.manager.stop();
    expect(h.manager.state).toEqual({ phase: 'closed' });
    expect(h.dialer.dials.map((dial) => dial.outcome)).toEqual(['aborted', 'aborted']);
    await h.clock.advance(10_000);
    expect(h.sessions).toHaveLength(0);
    expect(h.clock.pendingTimers).toBe(0);
    h.manager.start();
    expect(h.manager.state).toEqual({ phase: 'closed' });
  });

  it('closes the active session and link and cancels heartbeats', async () => {
    const h = harness({ [DIRECT.url]: { delayMs: 10 }, [TAILNET.url]: { delayMs: 10, fail: true } });
    h.manager.start();
    await h.clock.advance(10);
    h.manager.stop();
    expect(h.sessions[0].closed).toBe(true);
    expect(h.dialer.links[0].closed).toBe(true);
    expect(h.manager.session).toBeNull();
    expect(h.clock.pendingTimers).toBe(0);
  });

  it('validates acknowledged sequence numbers', () => {
    const h = harness({});
    expect(() => h.manager.ackSeq(-1)).toThrow(RangeError);
    expect(() => h.manager.ackSeq(1.5)).toThrow(RangeError);
    expect(() => h.manager.ackSeq(2 ** 53)).toThrow(RangeError);
  });
});
