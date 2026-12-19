// AC-1 · V-01 / V-02（unified-plan V-01 P95 ≤ 3 s、V-02 100%）+ 已激活 SW 的 Cache Storage 负例。
// - V-02：relay_enabled = 0 时只经 Tailnet WSS 直连；本轮两角色中继连接与转发均为 0；模拟离网（Tailnet close）→ 10 s 内
//   显示「需与电脑同网或开启中继」；在 vite build 产物上 SW 已激活并接管、完成 CCP 往返与非壳请求后，Cache Storage 恰为
//   构建期应用壳预缓存清单。
// - V-01：两类故障（(a) 可控关闭 close、(b) 静默丢弃 blackhole）各 20 轮；每轮在新的回环随机端口拉起干净的 kordox-relay 子进程，
//   经网关的回环 WSS 终结端点切换；网关以约 20 条/s 产生事件；t0 = 向 POST /control/tailnet 发令之前的测试进程单调时钟，
//   t1 = 已收到故障回执且页面已显示「加密中继」并补齐首条缺失 seq（事件序号 ≥ 发令后首个新事件）；t1 - t0 含控制 IPC 往返，
//   为保守上界；逐轮比对 0 丢失 / 0 重复，并按 (轮次, 角色, 邮箱哈希) 取 /observe/relay 证据。

import { createHash } from 'node:crypto';
import type { Page, TestInfo } from '@playwright/test';
import { expect, test, type PwaClient, type World } from './support/fixtures';
import type { RelaySnapshot, TestGateway } from './support/gateway';
import { monotonic, recordMetric, summarize } from './support/metrics';
import { RP_ID } from './support/paths';
import { delay } from './support/processes';
import type { RelayProcess } from './support/relay-process';
import { gotoRoute, pairDevice, resumeStats, UNREACHABLE_TEXT, waitPath, waitSeq } from './support/pwa';

const ROUNDS = 20;
/** 20 条/s。 */
const EVENT_INTERVAL_MS = 50;
const P95_BUDGET_MS = 3_000;
const UNREACHABLE_BUDGET_MS = 10_000;

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

async function outboxSeq(gateway: TestGateway): Promise<number> {
  return (await gateway.counts()).counts.companion_outbox;
}

/** 已连接且已收齐当前全部事件（续传屏的事件序号 = 网关 outbox 当前最大 seq）。 */
async function settle(page: Page, gateway: TestGateway, kind: 'tailnet' | 'relay'): Promise<number> {
  const seq = await outboxSeq(gateway);
  await waitSeq(page, seq, kind, 30_000);
  return seq;
}

/** 约 20 条/s 的桌面侧事件源（经控制口创建待拍板事项，每条恰好产生 1 个 outbox 事件）。 */
class EventPump {
  readonly created: string[] = [];
  private running = true;
  private readonly started = monotonic();
  private stoppedAt = 0;
  private readonly done: Promise<void>;

  constructor(private readonly gateway: TestGateway) {
    this.done = this.loop();
  }

  private async loop(): Promise<void> {
    while (this.running) {
      const begin = monotonic();
      const decision = await this.gateway.createDecision();
      this.created.push(decision.decisionId);
      const wait = EVENT_INTERVAL_MS - (monotonic() - begin);
      if (wait > 0) await delay(wait);
    }
  }

  async stop(): Promise<{ readonly events: number; readonly perSecond: number }> {
    this.running = false;
    await this.done;
    this.stoppedAt = monotonic();
    const seconds = Math.max(0.001, (this.stoppedAt - this.started) / 1000);
    return { events: this.created.length, perSecond: Math.round((this.created.length / seconds) * 10) / 10 };
  }
}

/** 逐轮中继证据：本轮唯一邮箱哈希下 gw / app 各恰 1 条到本轮子进程的连接、两个方向均有实际转发；不泄露原始 ID。 */
function assertRoundEvidence(snapshot: RelaySnapshot, round: number, mailboxId: string): { mailboxHash: string } {
  expect(snapshot.round, 'observe/relay reports the current round').toBe(round);
  expect(snapshot.byRole.every((row) => row.round === round), 'no rows from other rounds').toBe(true);
  const hashes = [...new Set(snapshot.byRole.map((row) => row.mailboxHash))];
  expect(hashes, 'exactly one mailbox hash in this round').toHaveLength(1);
  const gw = snapshot.byRole.find((row) => row.role === 'gw');
  const app = snapshot.byRole.find((row) => row.role === 'app');
  expect(gw?.connections, 'gateway role: exactly one upstream connection to this round relay').toBe(1);
  expect(app?.connections, 'browser role: exactly one upstream connection to this round relay').toBe(1);
  expect(gw?.forwardedFrames ?? 0, 'frames from the gateway actually forwarded to the browser').toBeGreaterThan(0);
  expect(app?.forwardedFrames ?? 0, 'frames from the browser actually forwarded to the gateway').toBeGreaterThan(0);
  const mailboxHash = hashes[0];
  expect(mailboxHash).toMatch(/^[0-9a-f]{64}$/);
  expect(mailboxHash).not.toBe(sha256Hex(mailboxId));
  const text = JSON.stringify(snapshot);
  expect(text.includes(mailboxId), 'raw mailbox ID never exported').toBe(false);
  expect(text.includes(sha256Hex(mailboxId)), 'unkeyed SHA-256 of the mailbox ID never exported').toBe(false);
  return { mailboxHash };
}

async function pairFresh(world: World, label: string): Promise<{ gateway: TestGateway; pwa: PwaClient; deviceId: string }> {
  const gateway = await world.startGateway({ label });
  const pwa = await world.openPwa();
  const { deviceId } = await pairDevice(pwa.page, world.origin, gateway, pwa.harness, 'skip');
  return { gateway, pwa, deviceId };
}

async function waitCandidate(pwa: PwaClient, url: string): Promise<void> {
  await expect
    .poll(async () => ((await pwa.harness.invoke('ticket'))?.candidates ?? []).map((candidate) => candidate.url), {
      timeout: 20_000,
      intervals: [100, 200, 400],
    })
    .toContain(url);
}

interface RoundSample {
  readonly round: number;
  readonly latencyMs: number;
  readonly ackMs: number;
  readonly firstMissingSeq: number;
  readonly finalSeq: number;
  readonly resumedFrom: number;
  readonly replayed: number;
  readonly events: number;
  readonly eventsPerSecond: number;
  readonly relayRound: number;
  readonly mailboxHash: string;
  readonly gwFrames: number;
  readonly appFrames: number;
}

async function failoverRounds(world: World, mode: 'close' | 'blackhole', testInfo: TestInfo): Promise<void> {
  const { gateway, pwa } = await pairFresh(world, `v01-${mode}`);
  const { page } = pwa;
  const mailboxId = gateway.ready.pairingOffer.id;
  const samples: RoundSample[] = [];
  let previous: RelayProcess | null = null;
  // 全程停留在续传屏（不整页重载：界面事件计数与续传统计在各轮之间连续）。
  await gotoRoute(page, world.origin, 'resume');
  await waitPath(page, 'tailnet');
  for (let round = 1; round <= ROUNDS; round += 1) {
    await gateway.tailnet('normal');
    // 先撤下上一轮中继：手机回到纯直连，权威候选中不再有任何中继端点（之后才下发本轮中继）。
    await gateway.relay(false);
    await waitPath(page, 'tailnet', 30_000);
    // 零基线（早于本轮任何预连）；切到新的上游进程时网关另起新一轮计数。
    const baseline = await gateway.resetRelayCounters();
    const relay = await world.startRelay(`v01-${mode}-r${round}`);
    const switched = await gateway.relay(true, relay.url);
    expect(switched.enabled).toBe(true);
    expect(switched.relayWssUrl ?? '').toMatch(/^wss:\/\/127\.0\.0\.1:\d+$/);
    expect(switched.certs.relaySpki, 'relay WSS endpoint uses the runtime identity').toBe(world.identity.spkiPin);
    if (previous) await previous.stop();
    previous = relay;
    const relayCandidate = `${switched.relayWssUrl ?? ''}/v1/mailbox/${mailboxId}`;

    // 本轮中继候选只经直连会话上的 companion.paths 下发：短暂可控关闭 Tailnet 使手机重建会话（此刻本轮中继 URL 尚未下发给
    // 手机，重连竞速里绝不会拨到它），恢复后经直连取得权威候选——本轮故障注入之前浏览器侧对本轮中继的连接恒为 0。
    await gateway.tailnet('close');
    await expect(page.locator('button.conn-chip.path-tailnet')).toHaveCount(0, { timeout: 15_000 });
    await gateway.tailnet('normal');
    await waitPath(page, 'tailnet', 30_000);
    await waitCandidate(pwa, relayCandidate);
    const caughtUp = await settle(page, gateway, 'tailnet');
    const before = await gateway.relayStats();
    // 首次启用中继沿用刚清零的计数轮；此后每换一个上游进程网关另起新一轮——两者都早于本轮任何连接。
    expect(before.round, 'this round counts from the zero baseline taken before switching').toBeGreaterThanOrEqual(baseline.round);
    expect(
      before.byRole.filter((row) => row.role === 'app').reduce((sum, row) => sum + row.connections, 0),
      'no browser relay connection before the fault',
    ).toBe(0);

    // 事件流先在直连上跑起来（界面已实时收到至少一条新事件），再发令注入故障。
    const pump = new EventPump(gateway);
    await waitSeq(page, caughtUp + 1, 'tailnet', 20_000);
    await delay(200);
    const t0 = monotonic();
    const ack = await gateway.tailnet(mode);
    const tAck = monotonic();
    expect(ack).toEqual({ ok: true, mode });
    const firstMissingSeq = (await outboxSeq(gateway)) + 1;
    await waitSeq(page, firstMissingSeq, 'relay', 20_000);
    const t1 = monotonic();
    const rate = await pump.stop();

    const finalSeq = await settle(page, gateway, 'relay');
    const stats = await resumeStats(page);
    expect(stats.afterSeq).toBe(finalSeq);
    expect(stats.resumedFrom).toBeLessThan(firstMissingSeq);
    // 0 丢失：续传起点之后的每一个 seq 都恰好到达一次（界面去重后条数 = 区间长度）。
    expect(stats.replayed, '0 lost: every seq after the resume point arrived').toBe(stats.afterSeq - stats.resumedFrom);
    // 0 重复 / 单调：续传清单逐条严格递增且落在 (resumedFrom, afterSeq]。
    for (let i = 0; i < stats.listed.length; i += 1) {
      expect(stats.listed[i]).toBeGreaterThan(i === 0 ? stats.resumedFrom : stats.listed[i - 1]);
      expect(stats.listed[i]).toBeLessThanOrEqual(stats.afterSeq);
    }
    const snapshot = await gateway.relayStats();
    const { mailboxHash } = assertRoundEvidence(snapshot, before.round, mailboxId);
    samples.push({
      round,
      latencyMs: Math.round((t1 - t0) * 10) / 10,
      ackMs: Math.round((tAck - t0) * 10) / 10,
      firstMissingSeq,
      finalSeq,
      resumedFrom: stats.resumedFrom,
      replayed: stats.replayed,
      events: rate.events,
      eventsPerSecond: rate.perSecond,
      relayRound: snapshot.round,
      mailboxHash: `${mailboxHash.slice(0, 12)}…`,
      gwFrames: snapshot.byRole.find((row) => row.role === 'gw')?.forwardedFrames ?? 0,
      appFrames: snapshot.byRole.find((row) => row.role === 'app')?.forwardedFrames ?? 0,
    });
    // 收件箱保持有界：本轮生成的事项由桌面侧处理掉（测量窗口之外）。
    for (const decisionId of pump.created) await gateway.resolveDecision(decisionId, 0);
  }
  await gateway.tailnet('normal');
  const latencies = samples.map((sample) => sample.latencyMs);
  const summary = summarize(latencies);
  await recordMetric(testInfo, `v01-${mode}`, {
    mode,
    rounds: samples.length,
    clock: 'performance.now() in the test process; t0 before POST /control/tailnet, t1 after ack + relay recovery + first missing seq',
    p95BudgetMs: P95_BUDGET_MS,
    summary,
    samples,
  });
  expect(samples).toHaveLength(ROUNDS);
  expect(summary.p95, `V-01 (${mode}) P95 ≤ ${P95_BUDGET_MS} ms`).toBeLessThanOrEqual(P95_BUDGET_MS);
}

test.describe('AC-1 · V-02 relay off and the activated service worker', () => {
  test('relay disabled: Tailnet WSS only, zero relay traffic, unreachable hint within 10 s, Cache Storage holds only the app shell', async ({
    world,
  }, testInfo) => {
    const { gateway, pwa } = await pairFresh(world, 'v02');
    const { page, harness } = pwa;
    const status = await gateway.status();
    expect(status.status.relayEnabled).toBe(false);
    expect(status.rpId).toBe(RP_ID);
    expect(status.allowedOrigins).toEqual([world.origin]);
    const ticket = await harness.invoke('ticket');
    expect(ticket?.candidates.map((candidate) => candidate.url)).toContain(gateway.ready.tailnetUrl);
    for (const candidate of ticket?.candidates ?? []) expect(candidate.url).not.toMatch(/\/v1\/mailbox\//);
    const baseline = await gateway.resetRelayCounters();

    // CCP 往返（直连）：桌面侧新事项 → inbox.event → 快照重拉 → 收件箱出现该卡片。
    await gotoRoute(page, world.origin, 'resume');
    const decision = await gateway.createDecision();
    await settle(page, gateway, 'tailnet');
    await gotoRoute(page, world.origin, 'inbox');
    await expect(page.locator(`li.inbox-card[data-run="${decision.runId}"]`)).toBeVisible();

    // 已激活并接管页面的 SW；再整页重载，使随后的全部请求都经过它（壳走缓存、其余直通）。
    await page.waitForFunction(async () => (await navigator.serviceWorker.ready).active !== null && navigator.serviceWorker.controller !== null, undefined, {
      timeout: 30_000,
    });
    await page.reload();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 30_000 });
    for (const route of ['settings', 'resume', 'compose', 'inbox']) {
      await gotoRoute(page, world.origin, route);
      await expect(page.locator(`section.screen[data-screen="${route}"]`)).toBeVisible();
    }
    await waitPath(page, 'tailnet');
    await harness.invoke('ticket');
    const fetched = await page.evaluate(async () => (await fetch('/build-info.json', { cache: 'no-store' })).status);
    expect(fetched).toBe(200);
    const precacheUrls = world.setup.precache.map((path) => `${world.origin}/${path}`).sort();
    const nonShell = [...world.server.requested].filter((path) => !world.setup.precache.includes(path.slice(1)) && path !== '/');
    expect(nonShell, 'non-shell requests went through the activated worker').toEqual(
      expect.arrayContaining(['/build-info.json', '/__e2e__/harness.js']),
    );
    expect(nonShell.some((path) => /^\/assets\/.+\.js$/.test(path)), 'lazy chunks (non-shell) were fetched').toBe(true);
    const cacheState = await page.evaluate(async () => {
      const names = await caches.keys();
      const entries: Record<string, string[]> = {};
      for (const name of names) entries[name] = (await (await caches.open(name)).keys()).map((request) => request.url).sort();
      return { names, entries };
    });
    const shellCache = `kordox-shell-${world.setup.buildHash.slice(0, 16)}`;
    expect(cacheState.names, 'exactly the shell cache of this build').toEqual([shellCache]);
    expect(cacheState.entries[shellCache], 'cache entries equal the build-time shell precache list').toEqual(precacheUrls);

    const relayIdle = await gateway.relayStats();
    expect(relayIdle.round).toBe(baseline.round);
    expect(relayIdle.connections).toBe(0);
    expect(relayIdle.forwardedFrames).toBe(0);
    expect(relayIdle.byRole).toEqual([]);

    // 模拟离网：Tailnet 端点可控关闭（中继未下发）→ 10 s 内出现提示。
    const t0 = monotonic();
    await gateway.tailnet('close');
    await expect(page.getByText(UNREACHABLE_TEXT).first()).toBeVisible({ timeout: UNREACHABLE_BUDGET_MS });
    const hintMs = Math.round((monotonic() - t0) * 10) / 10;
    expect(hintMs).toBeLessThanOrEqual(UNREACHABLE_BUDGET_MS);
    const relayAfter = await gateway.relayStats();
    expect(relayAfter.connections, 'relay off: no relay connection even while unreachable').toBe(0);
    expect(relayAfter.forwardedFrames).toBe(0);
    await gateway.tailnet('normal');
    await waitPath(page, 'tailnet', 40_000);
    await recordMetric(testInfo, 'v02', {
      unreachableHintMs: hintMs,
      budgetMs: UNREACHABLE_BUDGET_MS,
      relayRound: baseline.round,
      relayConnections: relayAfter.connections,
      relayForwardedFrames: relayAfter.forwardedFrames,
      shellCache,
      cachedEntries: cacheState.entries[shellCache].length,
      nonShellRequests: nonShell.length,
    });
  });
});

test.describe('AC-1 · V-01 path failover through a fresh kordox-relay per round', () => {
  // 每类故障 20 轮、每轮新起一个中继子进程并在测量窗口外收尾：单个用例需要更长的上限。
  test.describe.configure({ timeout: 45 * 60_000 });

  test('(a) controllable close: 20 rounds, P95 ≤ 3 s, 0 lost / 0 duplicated, per-round relay evidence', async ({ world }, testInfo) => {
    await failoverRounds(world, 'close', testInfo);
  });

  test('(b) silent blackhole: 20 rounds, P95 ≤ 3 s, 0 lost / 0 duplicated, per-round relay evidence', async ({ world }, testInfo) => {
    await failoverRounds(world, 'blackhole', testInfo);
  });
});
