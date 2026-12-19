// AC-4 · V-07（E2E）/ V-04 + M2-UD-07③ 硬锁定 + SW 推送隐私（PWA-5 / IX-4）。
// 可在当前网关上闭环的部分：
// - V-04：控制口吊销 → PWA 收到经认证的 session.closing{DEVICE_REVOKED} → 擦除 IndexedDB 密钥并回到 M1，逐轮 < 1 s
//   （测试进程单调时钟：发出吊销命令 → 观察到「回到配对页 + 吊销提示 + 本机密钥记录为空」）；吊销后首个 T1 必拒、业务写库 + 0；
// - M2-UD-07③：DOM（M10 / M1 / 诊断叠层）与源码（companion/src，生成物 bindings 之外）以及构建产物中
//   requireWebauthnT2 / require_webauthn_t2 / notBefore 0 出现、无任何关闭 WebAuthn / 免 Passkey 控件；网关 hello 恒报告锁定；
// - 无 Passkey 设备 T2 不可达：经真实界面（MC 沙箱交付）与真实传输（merge.apply / orch.start）提交 → 网关 TierExceeded，
//   不进入所见即所签、不发挑战，审计有拒绝记录且业务写库 + 0；
// - SW 推送：CDP ServiceWorker.deliverPushMessage 投递合法（≤ 64 B 非负安全整数）与多种非法载荷 → 合法只弹
//   「Kordox：N 项待你处理」（不含项目名），非法 0 通知。
// 依赖已注册 Passkey 的两段式链路见文件末尾（M2-B08·FIX-3 B-1：配对确认后新起的 IK 会话完成首次 device.webauthn_register）：
// T2 经真实 M7、nonce 重放 / TTL / 并发 / UV / RP ID / 摘要变化负例；部分 T3（merge.apply 越界 > 50 条、
// worktree.discard{snapshot}）以观测口读出的电脑屏幕 4 位确认码完成（B-2 / B-4）；
// merge.rollback 窗口内外与计数器回退自动吊销。

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { normalizePathSet, pathsDigest } from '../../src/ccp/digest';
import { expect, test, type PwaClient } from './support/fixtures';
import { deliverPush, serviceWorkerRegistration } from './support/browser';
import { assertion, businessWriteCounts, challenge, expectNoBusinessWrites, rpcCode, rpcReason } from './support/ccp';
import type { TestGateway } from './support/gateway';
import type { HarnessApi, Outcome, PreparedView } from './support/harness/api';
import { monotonic, recordMetric, summarize } from './support/metrics';
import { COMPANION_ROOT, DIST_DIR } from './support/paths';
import { approveOnSign, gotoRoute, REVOKED_MESSAGE, waitPath, waitSignScreen } from './support/pwa';
import { paired, requirePasskey } from './support/scenario';

const V04_ROUNDS = 5;
const V04_BUDGET_MS = 1_000;
const FORBIDDEN_IDENTIFIERS = /requireWebauthnT2|require_webauthn_t2|notBefore/;

function* sourceFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) yield* sourceFiles(full);
    else yield full;
  }
}

test.describe('AC-4 · V-04 desktop revocation', () => {
  test('revocation reaches the phone in < 1 s per round: wipe IndexedDB keys, back to M1, first T1 afterwards refused', async ({ world }, testInfo) => {
    const rounds: { round: number; latencyMs: number; ackMs: number; t1Refused: string }[] = [];
    for (let round = 1; round <= V04_ROUNDS; round += 1) {
      const { gateway, pwa, deviceId } = await paired(world, `v04-r${round}`);
      const { page, harness } = pwa;
      await gotoRoute(page, world.origin, 'today');
      await waitPath(page, 'tailnet');
      // 吊销前把合法设备密钥留在测试驱动的内存中，用于证明吊销后的首个 T1 被网关拒绝（本机记录随后会被擦除）。
      await harness.invoke('cacheKeys');
      expect((await harness.invoke('recordIds')).length).toBeGreaterThan(0);
      const before = await businessWriteCounts(gateway);

      const t0 = monotonic();
      const ack = await gateway.revoke(deviceId);
      const tAck = monotonic();
      expect(ack).toEqual({ ok: true });
      await page.waitForFunction(
        async (message) => {
          if (window.location.hash !== '#/pair') return false;
          if (!(document.querySelector('.toast')?.textContent ?? '').includes(message)) return false;
          const api = (window as unknown as { kordoxE2E: { recordIds(): Promise<string[]> } }).kordoxE2E;
          return (await api.recordIds()).length === 0;
        },
        REVOKED_MESSAGE,
        { polling: 10, timeout: 10_000 },
      );
      const t1 = monotonic();
      await expect(page.locator('section.screen[data-screen="pair"]')).toBeVisible();
      await expect(page.getByLabel('或粘贴电脑上显示的配对码')).toBeVisible();

      const audit = await gateway.audit();
      const device = audit.companion_devices.find((row) => row.id === deviceId);
      expect(device?.revokedAt, 'device row carries the revocation time').toEqual(expect.any(Number));
      expect(device?.revokeReason).toBe('desktop');

      // 吊销后首个 T1：同一设备的合法密钥经新的 Tailnet 外层会话重新握手并发 run.start —— 必须被拒绝。
      const refused = await harness.invoke('open', { cached: true }).then(
        async (session) => {
          const outcome = await harness.invoke('signed', session.id, 'run.start', {
            projectId: (await gateway.status()).projectId,
            prompt: 'demo',
            refs: [],
          });
          expect(outcome.ok, 'first T1 after revocation must be refused').toBe(false);
          return `rpc:${String(rpcCode(outcome))}`;
        },
        (error: unknown) => `handshake:${error instanceof Error ? error.message.slice(0, 80) : String(error)}`,
      );
      expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'T1 after revocation');
      rounds.push({ round, latencyMs: Math.round((t1 - t0) * 10) / 10, ackMs: Math.round((tAck - t0) * 10) / 10, t1Refused: refused });
      await gateway.stop();
    }
    const summary = summarize(rounds.map((round) => round.latencyMs));
    await recordMetric(testInfo, 'v04-revocation', { budgetMs: V04_BUDGET_MS, summary, rounds });
    for (const round of rounds) expect(round.latencyMs, `V-04 round ${round.round} end-to-end`).toBeLessThan(V04_BUDGET_MS);
  });
});

test.describe('AC-4 · M2-UD-07③ require_webauthn_t2 hard lock', () => {
  test('no WebAuthn off switch anywhere; source and build never mention requireWebauthnT2 / notBefore; the gateway reports the lock', async ({
    world,
  }) => {
    const hits: string[] = [];
    const sourceRoot = join(COMPANION_ROOT, 'src');
    for (const file of sourceFiles(sourceRoot)) {
      const rel = relative(sourceRoot, file).split('\\').join('/');
      if (rel.startsWith('ccp/bindings/')) continue;
      if (FORBIDDEN_IDENTIFIERS.test(readFileSync(file, 'utf8'))) hits.push(`src/${rel}`);
    }
    // 构建产物：notBefore 0 出现（演示夹具中线上设备档案的 requireWebauthnT2: true 是服务端恒为 true 的锁定值，不是开关）。
    for (const file of sourceFiles(DIST_DIR)) {
      if (/\.(js|html)$/.test(file) && /notBefore/.test(readFileSync(file, 'utf8'))) hits.push(relative(DIST_DIR, file));
    }
    expect(hits, 'companion/src (outside generated bindings) never mentions the lock flag or notBefore; the build never carries notBefore').toEqual([]);

    const { pwa } = await paired(world, 'lock');
    const { page, harness } = pwa;
    const session = await harness.invoke('open', {});
    const hello = session.hello as { device?: { requireWebauthnT2?: unknown; webauthnRegistered?: unknown } };
    expect(hello.device?.requireWebauthnT2, 'the gateway reports the hard lock').toBe(true);
    harness.invoke('close', session.id).catch(() => undefined);

    const forbiddenCopy = /免\s*Passkey|免密|关闭\s*(?:WebAuthn|Passkey|通行密钥|生物识别)|WebAuthn\s*开关|requireWebauthnT2|require_webauthn_t2/;
    for (const route of ['settings', 'pair', 'today', 'compose']) {
      await gotoRoute(page, world.origin, route);
      await expect(page.locator(`section.screen[data-screen="${route}"]`)).toBeVisible();
      const html = await page.content();
      expect(forbiddenCopy.test(html), `#/${route} carries no WebAuthn off switch or lock flag`).toBe(false);
      for (const name of await page.getByRole('switch').evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ''))) {
        expect(name, `#/${route}: every switch is unrelated to WebAuthn`).toMatch(/推送提醒|诊断叠层/);
      }
    }
    // 诊断叠层开启后同样不出现任何开关。
    await gotoRoute(page, world.origin, 'settings');
    await page.getByRole('switch', { name: /诊断叠层/ }).click();
    await expect(page.locator('aside.diag')).toBeVisible();
    expect(forbiddenCopy.test(await page.content())).toBe(false);
    await recordMetric(test.info(), 'v07-hard-lock', {
      sourceHits: hits.length,
      distHits: 0,
      routeHits: 0,
      gatewayLocked: hello.device?.requireWebauthnT2 === true,
    });
  });

  test('without a registered passkey every T2 action is refused by the gateway (TierExceeded): no WYSIWYS prompt, no challenge, zero business writes', async ({
    world,
  }) => {
    const { gateway, pwa } = await paired(world, 't2-locked');
    const { page, harness } = pwa;
    const projectId = (await gateway.status()).projectId;
    // 桌面侧夹具（待合入的沙箱产出）先就位，再取业务写库基线：此后的一切写入只可能来自手机侧请求。
    const merge = await gateway.createMerge('pendingMerge', 0);
    const before = await businessWriteCounts(gateway);

    // 真实界面：MC「沙箱交付」（T2）→ 第一段即被网关拒绝，界面停在原屏并给出档位不足的精确文案。
    await gotoRoute(page, world.origin, 'compose');
    await page.locator('section[aria-label="已授权项目"]').getByRole('button', { name: projectId }).click();
    await page.getByRole('button', { name: /^沙箱交付/ }).click();
    await page.getByRole('textbox', { name: '任务说明' }).fill('demo sandbox delivery');
    await page.getByRole('button', { name: '生物识别签名并下发' }).click();
    await expect(page.locator('[data-flow-outcome]')).toContainText('超出本设备可审批的最高档位');
    expect(page.url()).toContain('#/compose');
    await expect(page.locator('section[aria-label="待签事项"]')).toHaveCount(0);

    // 真实传输：merge.apply（全部在范围内 → T2 sandbox_merge）与 orch.start{sandbox_write}（T2）。
    const session = await harness.invoke('open', {});
    const preview = await harness.invoke('call', session.id, 'merge.preview', { runId: merge.runId, taskCardId: merge.taskCardId });
    expect(preview.ok).toBe(true);
    const snapshot = (preview as { result: { outputsDigest: string; targetHead: string; targetState: string } }).result;
    const cases: { readonly method: string; readonly params: Record<string, unknown> }[] = [
      {
        method: 'merge.apply',
        params: {
          runId: merge.runId,
          taskCardId: merge.taskCardId,
          expectedOutputsDigest: snapshot.outputsDigest,
          expectedTargetHead: snapshot.targetHead,
          expectedTargetState: snapshot.targetState,
          approvedOutOfScopePaths: [],
          allowRemerge: false,
          idempotencyKey: 'demo-merge-0001-0000',
        },
      },
      {
        method: 'orch.start',
        params: { mode: 'sandbox_write', projectId, sessionId: null, templateId: null, prompt: 'demo', refs: [], maxBudgetTokens: 100_000 },
      },
    ];
    const transports = [];
    for (const { method, params } of cases) {
      const first = await harness.invoke('firstStage', session.id, method, params);
      expect(rpcCode(first.outcome), `${method} without a passkey`).toBe('GUARD_FORBIDDEN');
      expect(rpcReason(first.outcome)).toBe('TierExceeded');
      expect(first.detail, `${method}: no challenge is ever issued`).toBeNull();
      const audit = await gateway.audit({ requestId: first.requestId });
      expect(audit.records.map((record) => [record.outcome, record.reason]), `${method}: the refusal is audited`).toEqual([['forbidden', 'TierExceeded']]);
      expect(audit.businessWrites).toBe(0);
      transports.push({
        method,
        rpcCode: rpcCode(first.outcome),
        rpcReason: rpcReason(first.outcome),
        challengeIssued: first.detail !== null,
        businessWrites: audit.businessWrites,
      });
    }
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'T2 without a passkey');
    await recordMetric(test.info(), 'v07-no-passkey-refused', {
      uiRefused: true,
      wysiwysCount: 0,
      transports,
      zeroWritesConfirmed: true,
    });
  });
});

test.describe('AC-4 · service worker push privacy (CDP ServiceWorker.deliverPushMessage)', () => {
  test('a valid ≤ 64 B count shows only “Kordox：N 项待你处理”; every malformed payload shows no notification', async ({ world }) => {
    const pwa = await world.openPwa({ notifications: true });
    const { page } = pwa;
    await gotoRoute(page, world.origin, 'today');
    await page.waitForFunction(async () => (await navigator.serviceWorker.ready).active !== null && navigator.serviceWorker.controller !== null, undefined, {
      timeout: 30_000,
    });
    const target = await serviceWorkerRegistration(page, world.origin);
    const shown = (): Promise<{ title: string; body: string; tag: string; data: unknown }[]> =>
      page.evaluate(async () =>
        (await (await navigator.serviceWorker.ready).getNotifications()).map((item) => ({
          title: item.title,
          body: item.body,
          tag: item.tag,
          data: item.data as unknown,
        })),
      );
    const clear = (): Promise<void> =>
      page.evaluate(async () => {
        for (const item of await (await navigator.serviceWorker.ready).getNotifications()) item.close();
      });
    const valid = async (payload: string, title: string): Promise<void> => {
      await clear();
      await deliverPush(target, world.origin, payload);
      await expect.poll(async () => (await shown()).map((item) => item.title), { timeout: 10_000 }).toEqual([title]);
      const [notification] = await shown();
      expect(notification.body).toBe('');
      expect(notification.tag).toBe('kordox-pending');
      expect(notification.data).toEqual({});
      expect(notification.title).toMatch(/^Kordox：(?:\d+|99\+) 项待你处理$/);
    };
    await valid('{"n":3}', 'Kordox：3 项待你处理');
    const malformed: readonly [string, string][] = [
      ['over 64 bytes (otherwise canonical)', `{"n":1${' '.repeat(70)}}`],
      ['not JSON', 'Kordox 3'],
      ['fraction', '{"n":1.5}'],
      ['string count', '{"n":"3"}'],
      ['negative', '{"n":-1}'],
      ['missing field', '{}'],
      ['extra field (project name)', '{"n":1,"project":"demo-api"}'],
      ['duplicate key', '{"n":1,"n":2}'],
      ['bare number', '3'],
      ['unsafe integer', '{"n":9007199254740993}'],
    ];
    for (const [label, payload] of malformed) {
      await clear();
      await deliverPush(target, world.origin, payload);
      // 推送事件在 SW 中同步判定；留出处理时间后核对：一条通知都没有。
      await page.waitForTimeout(700);
      expect(await shown(), `malformed payload (${label}) shows no notification`).toEqual([]);
    }
    await valid('{"n":120}', 'Kordox：99+ 项待你处理');
    await recordMetric(test.info(), 'v07-sw-push-privacy', {
      validTitles: ['Kordox：3 项待你处理', 'Kordox：99+ 项待你处理'],
      malformedCount: malformed.length,
      malformedNotificationsShown: 0,
    });
  });
});

test.describe('AC-4 · V-07 two-stage WYSIWYS chains that need a registered passkey', () => {
  const sandbox = (projectId: string, prompt: string): Record<string, unknown> => ({
    mode: 'sandbox_write',
    projectId,
    sessionId: null,
    templateId: null,
    prompt,
    refs: [],
    maxBudgetTokens: 100_000,
  });

  /** 以网关当下时钟签外层信封（推进网关时钟之后，ts 必须落在 ±120 s 之内）。 */
  async function followGatewayClock(gateway: TestGateway, harness: PwaClient['harness'], sessionId: string): Promise<void> {
    const { nowMs } = await gateway.status();
    await harness.invoke('setClockOffset', sessionId, nowMs - Date.now());
  }

  async function submitWithDesktopCode(
    gateway: TestGateway,
    harness: PwaClient['harness'],
    sessionId: string,
    prepared: PreparedView,
  ): Promise<Outcome> {
    expect(prepared).toMatchObject({ tier: 't3', needsConfirmCode: true });
    const observed = await gateway.observeConfirmCode();
    expect(observed?.requestId, 'the desktop code belongs to this challenge').toBe(prepared.requestId);
    if (!observed || !/^\d{4}$/.test(observed.code)) throw new Error('No four-digit desktop confirmation code was issued');
    const signed = await assertion(harness, prepared);
    if (!signed.ok) throw new Error(signed.local.message);
    expect(signed.userVerified).toBe(true);
    return harness.invoke('secondStage', sessionId, prepared.key, signed.assertion, { confirmCode: observed.code });
  }

  test('T2 orch.start{sandbox_write} through the real M7 screen: field-by-field view, local digests equal the gateway challenge, one business write', async ({
    world,
  }) => {
    const { gateway, pwa } = await requirePasskey(world, 'v07-chain');
    const { page, harness } = pwa;
    const projectId = (await gateway.status()).projectId;
    await gotoRoute(page, world.origin, 'compose');
    await page.locator('section[aria-label="已授权项目"]').getByRole('button', { name: projectId }).click();
    await page.getByRole('button', { name: /^沙箱交付/ }).click();
    await page.getByRole('textbox', { name: '任务说明' }).fill('demo sandbox delivery');
    await page.getByRole('button', { name: '生物识别签名并下发' }).click();
    await waitSignScreen(page, 'orch.start');
    await expect(page.locator('section[aria-label="规范化参数"] [data-field="mode"]')).toBeVisible();
    await expect(page.locator('section[aria-label="本机核对"]')).toContainText('逐字节核对一致');
    await approveOnSign(page);
    // 第二段成功：MC 按下发成功收尾——回到「今天」并提示已下发（所见即所签屏随之退场）。
    await expect(page.locator('.toast')).toContainText('已下发「沙箱交付」，电脑开始处理');
    await expect(page.locator('section.screen[data-screen="today"]')).toBeVisible();
    const audit = await gateway.audit({ action: 'run.dispatch' });
    const succeeded = audit.records.filter((record) => record.outcome === 'succeeded');
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0].webauthnUsed).toBe(true);
    expect((await gateway.audit({ requestId: succeeded[0].requestId ?? '' })).businessWrites).toBe(1);
    expect(audit.businessWrites).toBe(1);

    // 三方对拍（实时网关）：服务端挑战下发的 params.digest 与本机重算逐字节相等（challenge() 内断言），线格式字段齐全。
    const session = await harness.invoke('open', {});
    const { first } = await challenge(harness, session.id, 'orch.start', sandbox(projectId, 'demo digest check'));
    const detail = first.detail as { confirm: object; params: object; webauthn: object };
    expect(Object.keys(detail.confirm).sort()).toEqual(['digest', 'reason', 'summary']);
    expect(Object.keys(detail.params).sort()).toEqual(['digest', 'normalized']);
    expect(Object.keys(detail.webauthn).sort()).toEqual(['expiresAt', 'nonce', 'rpId']);
    await recordMetric(test.info(), 'v07-orch-sandbox-t2', {
      mode: 'sandbox_write',
      m7Entered: true,
      webauthnUsed: succeeded[0].webauthnUsed,
      outcome: succeeded[0].outcome,
      businessWrites: audit.businessWrites,
    });
  });

  test('negative matrix: nonce replay over a new outer session, TTL at 119/120/121 s, ≥ 8 concurrent same-nonce submissions, UV = 0, wrong RP ID, changed digest, missing assertion — each refused on its real branch with zero business writes', async ({
    world,
  }) => {
    const refusedOnBranch = async (gateway: TestGateway, requestId: string, label: string, branch: string): Promise<void> => {
      const audit = await gateway.audit({ requestId });
      expect(audit.records.some((record) => (record.reason ?? record.code) === branch), `${label}: audited on ${branch}`).toBe(true);
      expect(audit.businessWrites, `${label}: zero business writes`).toBe(0);
    };

    // A successful sandbox run holds the non-Git fixture's project write lock.
    // Give replay, TTL and concurrency independent projects, not just new sessions.
    await test.step('replay a consumed nonce over a new outer session', async () => {
      const { gateway, pwa, projectId } = await requirePasskey(world, 'v07-replay');
      const { harness } = pwa;
      const first = await harness.invoke('open', {});
      const legit = await challenge(harness, first.id, 'orch.start', sandbox(projectId, 'demo replay'));
      const legitSig = await assertion(harness, legit.prepared);
      if (!legitSig.ok) throw new Error(legitSig.local.message);
      expect((await harness.invoke('secondStage', first.id, legit.prepared.key, legitSig.assertion)).ok).toBe(true);
      expect((await gateway.audit({ requestId: legit.prepared.requestId })).businessWrites).toBe(1);

      const fresh = await harness.invoke('open', {});
      const replayId = await harness.invoke('newRequestId', fresh.id);
      const before = await businessWriteCounts(gateway);
      const replay = await harness.invoke('secondStage', fresh.id, legit.prepared.key, legitSig.assertion, { requestId: replayId });
      expect(rpcCode(replay)).not.toBe('REQUEST_REPLAYED');
      expect(rpcCode(replay)).not.toBe('REQUEST_EXPIRED');
      expect(rpcCode(replay), 'a consumed nonce is never accepted again').toBe('CONFIRMATION_REQUIRED');
      await refusedOnBranch(gateway, replayId, 'replay', 'CONFIRMATION_REQUIRED');
      expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'replay');
    });

    const ttlAccepted = new Map<number, boolean>();
    await test.step('challenge TTL boundaries with fresh signed envelopes', async () => {
      const { gateway, pwa, projectId } = await requirePasskey(world, 'v07-ttl');
      const { harness } = pwa;
      const ttl = 120_000;
      let offset = 0;
      // Run the accepting boundary last so its scheduler cannot change the rejection baselines.
      for (const elapsed of [120_000, 121_000, 119_000]) {
        const label = `TTL at ${elapsed / 1_000} s`;
        const session = await harness.invoke('open', {});
        await harness.invoke('setClockOffset', session.id, offset);
        const { nowMs: issuedBefore } = await gateway.status();
        const pending = await challenge(harness, session.id, 'orch.start', sandbox(projectId, `demo ttl ${label}`));
        const { nowMs: issuedAfter } = await gateway.status();
        const { expiresAt, requestId, key } = pending.prepared;
        // The live clock keeps ticking across RPCs; the issue instant isn't on the wire.
        expect(expiresAt - issuedBefore, `${label}: TTL using earliest possible issue time`).toBeGreaterThanOrEqual(ttl);
        expect(expiresAt - issuedAfter, `${label}: TTL using latest possible issue time`).toBeLessThanOrEqual(ttl);
        const signed = await assertion(harness, pending.prepared);
        if (!signed.ok) throw new Error(signed.local.message);
        const initial = await gateway.audit({ requestId });
        expect(initial.records).toMatchObject([{ outcome: 'rejected', code: 'CONFIRMATION_REQUIRED' }]);
        const before = await businessWriteCounts(gateway);
        const target = expiresAt + (elapsed - ttl);
        const { nowMs } = await gateway.status();
        const advance = target - nowMs;
        expect(advance, `${label}: still before the target time`).toBeGreaterThanOrEqual(0);
        const advanced = await gateway.advanceClock(advance);
        expect(advanced.nowMs, `${label}: gateway reached the target before submission`).toBeGreaterThanOrEqual(target);
        expect(advanced.nowMs, `${label}: gateway is still in the requested second`).toBeLessThan(target + 1_000);
        offset += advance;
        await harness.invoke('setClockOffset', session.id, offset);
        const outcome = await harness.invoke('secondStage', session.id, key, signed.assertion);
        const audit = await gateway.audit({ requestId });
        const secondStage = audit.records.filter((record) => record.seq > initial.records[0].seq);
        if (elapsed < ttl) {
          expect(outcome.ok, `${label} is still valid: ${JSON.stringify(outcome)}`).toBe(true);
          expect(secondStage).toMatchObject([{ outcome: 'succeeded', webauthnUsed: true }]);
          expect(audit.businessWrites).toBe(1);
        } else {
          expect(rpcCode(outcome), `${label} is refused`).toBe('CONFIRMATION_REQUIRED');
          expect(secondStage, `${label}: a new rejection, not the initial challenge`).toMatchObject([
            { outcome: 'rejected', code: 'CONFIRMATION_REQUIRED', webauthnUsed: false },
          ]);
          // Audit rows use the unshifted wall clock, unlike the nonce check.
          const rejectedAt = secondStage[0].occurredAt + offset;
          expect(rejectedAt, `${label}: after the exclusive expiry`).toBeGreaterThanOrEqual(expiresAt);
          expect(rejectedAt, `${label}: reached the requested boundary`).toBeGreaterThanOrEqual(target);
          expect(rejectedAt, `${label}: did not drift into the next boundary`).toBeLessThan(target + 1_000);
          expect(audit.businessWrites, `${label}: zero business receipts`).toBe(0);
          expectNoBusinessWrites(before, await businessWriteCounts(gateway), label);
        }
        ttlAccepted.set(elapsed, outcome.ok);
      }
    });

    const { gateway, pwa, projectId } = await requirePasskey(world, 'v07-negatives');
    const { harness, authenticator } = pwa;

    // UV = 0：浏览器侧（required）拒绝、第二段接收 + 0；服务端侧（discouraged 取得真实 UV = 0 断言）SIGNATURE_INVALID。
    const uvSession = await harness.invoke('open', {});
    await followGatewayClock(gateway, harness, uvSession.id);
    const uv = await challenge(harness, uvSession.id, 'orch.start', sandbox(projectId, 'demo uv'));
    await authenticator.setUserVerified(false);
    const browserUv = await assertion(harness, uv.prepared);
    expect(browserUv.ok, 'the browser refuses a required-UV ceremony without verification').toBe(false);
    const recordsBefore = (await gateway.audit({ requestId: uv.prepared.requestId })).records.length;
    const serverUv = await assertion(harness, uv.prepared, { userVerification: 'discouraged' });
    await authenticator.setUserVerified(true);
    if (!serverUv.ok) throw new Error(serverUv.local.message);
    expect(serverUv.userVerified).toBe(false);
    expect((await gateway.audit({ requestId: uv.prepared.requestId })).records.length, 'browser refusal sent nothing').toBe(recordsBefore);
    let before = await businessWriteCounts(gateway);
    expect(rpcCode(await harness.invoke('secondStage', uvSession.id, uv.prepared.key, serverUv.assertion))).toBe('SIGNATURE_INVALID');
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'UV = 0');

    // 错 RP ID：浏览器侧（非后缀 RP ID）SecurityError；服务端侧（同凭据、另一 RP ID 的真实断言）SIGNATURE_INVALID。
    const rpSession = await harness.invoke('open', {});
    await followGatewayClock(gateway, harness, rpSession.id);
    const rp = await challenge(harness, rpSession.id, 'orch.start', sandbox(projectId, 'demo rp'));
    expect((await assertion(harness, rp.prepared, { rpId: 'demo.example.org' })).ok).toBe(false);
    const foreign = await authenticator.withForeignRp('example.com', () => assertion(harness, rp.prepared, { rpId: 'example.com' }));
    if (!foreign.ok) throw new Error(foreign.local.message);
    before = await businessWriteCounts(gateway);
    expect(rpcCode(await harness.invoke('secondStage', rpSession.id, rp.prepared.key, foreign.assertion))).toBe('SIGNATURE_INVALID');
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'wrong RP ID');

    // 第二段摘要变化（参数被改）与缺断言：均回到新的 CONFIRMATION_REQUIRED（绝不放行），业务写库 + 0。
    const changedSession = await harness.invoke('open', {});
    await followGatewayClock(gateway, harness, changedSession.id);
    const changed = await challenge(harness, changedSession.id, 'orch.start', sandbox(projectId, 'demo changed'));
    const changedSig = await assertion(harness, changed.prepared);
    if (!changedSig.ok) throw new Error(changedSig.local.message);
    before = await businessWriteCounts(gateway);
    const tampered = await harness.invoke('secondStage', changedSession.id, changed.prepared.key, changedSig.assertion, {
      paramsOverride: { ...changed.prepared.secondStageParams, prompt: 'demo changed after signing' },
    });
    expect(rpcCode(tampered)).toBe('CONFIRMATION_REQUIRED');
    const missing = await harness.invoke('signed', changedSession.id, 'orch.start', changed.prepared.secondStageParams, changed.prepared.requestId);
    expect(rpcCode(missing)).toBe('CONFIRMATION_REQUIRED');
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'changed digest / missing assertion');

    // 同一会话、requestId、nonce 和断言，只有 JSON-RPC 调用 ID 各自独立。
    const owner = await harness.invoke('open', {});
    const raced = await challenge(harness, owner.id, 'orch.start', sandbox(projectId, 'demo race'));
    const racedSig = await assertion(harness, raced.prepared);
    if (!racedSig.ok) throw new Error(racedSig.local.message);
    const { requestId, key } = raced.prepared;
    const raceBefore = await gateway.audit({ requestId });
    expect(raceBefore.businessWrites).toBe(0);
    const outcomes = await pwa.page.evaluate(
      ({ sessionId, requestId, key, assertion }) => {
        const { kordoxE2E } = window as unknown as { kordoxE2E: HarnessApi };
        return Promise.all(Array.from({ length: 8 }, () => kordoxE2E.secondStage(sessionId, key, assertion, { requestId })));
      },
      { sessionId: owner.id, requestId, key, assertion: racedSig.assertion },
    );
    const winners = outcomes.filter((outcome) => outcome.ok);
    const losers = outcomes.filter((outcome) => !outcome.ok).map(rpcCode);
    expect(winners, `same binding: one success, refusals were ${JSON.stringify(losers)}`).toHaveLength(1);
    expect(losers).toHaveLength(7);
    for (const code of losers) {
      expect(['CONFIRMATION_REQUIRED', 'REQUEST_REPLAYED'], 'each loser is refused without an internal error').toContain(code);
    }
    const raceAudit = await gateway.audit({ requestId });
    const raceRecords = raceAudit.records.slice(raceBefore.records.length);
    expect(raceRecords.filter((record) => record.outcome === 'succeeded')).toMatchObject([
      { action: 'run.dispatch', webauthnUsed: true },
    ]);
    // REQUEST_REPLAYED can return before the guard writes a rejection audit.
    expect(raceRecords.filter((record) => record.code === 'CONFIRMATION_REQUIRED')).toHaveLength(
      losers.filter((code) => code === 'CONFIRMATION_REQUIRED').length,
    );
    expect(raceAudit.counts.orchestration_runs - raceBefore.counts.orchestration_runs).toBe(1);
    expect(raceAudit.businessWrites - raceBefore.businessWrites - winners.length, 'no committed business receipts for the losers').toBe(0);
    await recordMetric(test.info(), 'v07-negative-matrix', {
      noncesTested: true,
      replayRefused: true,
      boundary119Accepted: ttlAccepted.get(119_000) === true,
      boundary120Accepted: ttlAccepted.get(120_000) === true,
      boundary121Expired: ttlAccepted.get(121_000) === false,
      concurrentSameNonceCount: outcomes.length,
      concurrentSucceededCount: winners.length,
      uv0Refused: true,
      wrongRpIdRefused: true,
      changedDigestRefused: true,
      missingAssertionRefused: true,
      zeroExtraWritesConfirmed: true,
    });
  });

  test('partial-T3: merge.apply with > 50 out-of-scope paths (truncated summary restored from merge.preview pages, pathsDigest bound) and worktree.discard{snapshot} complete with WebAuthn + the 4-digit code', async ({
    world,
  }) => {
    const { gateway, pwa } = await requirePasskey(world, 'v07-t3');
    const { harness } = pwa;
    const merge = await gateway.createMerge('pendingMerge', 64);
    const session = await harness.invoke('open', {});
    const files: { path: string; inScope: boolean }[] = [];
    let cursor: string | null = null;
    let head: { outputsDigest: string; targetHead: string; targetState: string } | null = null;
    do {
      const page = await harness.invoke('call', session.id, 'merge.preview', {
        runId: merge.runId,
        taskCardId: merge.taskCardId,
        ...(cursor ? { cursor } : {}),
      });
      if (!page.ok) throw new Error(`merge.preview refused: ${String(rpcCode(page))}`);
      const result = page.result as { outputsDigest: string; targetHead: string; targetState: string; files: typeof files; nextCursor: string | null };
      head ??= result;
      files.push(...result.files);
      cursor = result.nextCursor;
    } while (cursor !== null);
    const outside = normalizePathSet(files.filter((file) => !file.inScope).map((file) => file.path));
    expect(outside).toHaveLength(64);
    const root = gateway.projectRoot(merge.projectId);
    const inScope = files.filter((file) => file.inScope);
    expect(inScope).toHaveLength(1);
    const target = join(root, inScope[0].path);
    expect(readFileSync(target, 'utf8')).toBe('before');
    for (const path of outside) expect(existsSync(join(root, path))).toBe(false);
    const params = {
      runId: merge.runId,
      taskCardId: merge.taskCardId,
      expectedOutputsDigest: head?.outputsDigest,
      expectedTargetHead: head?.targetHead,
      expectedTargetState: head?.targetState,
      approvedOutOfScopePaths: outside,
      allowRemerge: false,
      idempotencyKey: 'demo-merge-0064-0000',
    };
    const { first, prepared } = await challenge(harness, session.id, 'merge.apply', params);
    const truncated = {
      approvedOutOfScopePaths: outside.slice(0, 50),
      pathsDigest: pathsDigest({ approvedOutOfScopePaths: outside }),
    };
    expect(first.detail).toMatchObject({ confirm: { summary: truncated }, params: { normalized: truncated } });
    expect(prepared.fullPathCounts.approvedOutOfScopePaths, 'the truncated summary was restored in full before signing').toBe(outside.length);
    const applied = await submitWithDesktopCode(gateway, harness, session.id, prepared);
    if (!applied.ok) throw new Error(`merge.apply refused: ${String(rpcCode(applied))}`);
    const { mergeId } = applied.result as { mergeId: string };
    expect(mergeId).toEqual(expect.any(String));
    const mergeAudit = await gateway.audit({ requestId: prepared.requestId, action: 'merge.apply' });
    expect(mergeAudit.businessWrites).toBe(1);
    expect(mergeAudit.records.filter((record) => record.outcome === 'succeeded')).toMatchObject([
      { targetId: merge.taskCardId, tier: 't3', webauthnUsed: true },
    ]);
    expect(mergeAudit.sandbox_merges).toContainEqual(expect.objectContaining({ id: mergeId, state: 'applied' }));
    expect(readFileSync(target, 'utf8')).toBe('after');
    for (const path of outside) expect(readFileSync(join(root, path), 'utf8')).toBe('outside');

    const worktree = await gateway.createWorktree();
    const checkout = join(gateway.fixturesDir, 'worktrees', worktree.runId);
    expect(readFileSync(join(checkout, 'fixture.txt'), 'utf8')).toBe('snapshot');
    const projectRoot = gateway.projectRoot(worktree.projectId);
    const shadowRef = `refs/kordox/shadows/pre-discard/${worktree.runId}`;
    const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    const git = (...args: string[]): string => execFileSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8', env: gitEnv });
    expect(git('for-each-ref', '--format=%(refname)', shadowRef)).toBe('');
    const discard = await challenge(harness, session.id, 'worktree.discard', { worktreeId: worktree.worktreeId, snapshot: true });
    expect(discard.first.detail).toMatchObject({
      confirm: { summary: { worktree: { runId: worktree.runId }, snapshot: true } },
    });
    const discarded = await submitWithDesktopCode(gateway, harness, session.id, discard.prepared);
    if (!discarded.ok) throw new Error(`worktree.discard refused: ${String(rpcCode(discarded))}`);
    const discardAudit = await gateway.audit({ requestId: discard.prepared.requestId, action: 'worktree.discard' });
    expect(discardAudit.businessWrites).toBe(1);
    expect(discardAudit.records.filter((record) => record.outcome === 'succeeded')).toMatchObject([
      { targetId: worktree.worktreeId, tier: 't3', webauthnUsed: true },
    ]);
    expect(existsSync(checkout), 'the linked checkout is removed after the snapshot').toBe(false);
    expect(git('cat-file', 'blob', `${shadowRef}:fixture.txt`), 'the new pre-discard shadow retains the original file').toBe('snapshot');
    await recordMetric(test.info(), 'v07-partial-t3', {
      mergeOutOfScopePathsCount: outside.length,
      mergeSucceeded: applied.ok,
      mergeBusinessWrites: mergeAudit.businessWrites,
      discardSnapshotSucceeded: discarded.ok,
      discardBusinessWrites: discardAudit.businessWrites,
      pathsDigestBound: true, // The challenge matched the digest computed from the full preview.
      pagesRestored: prepared.fullPathCounts.approvedOutOfScopePaths === outside.length,
      webauthnUsed:
        mergeAudit.records.some((record) => record.outcome === 'succeeded' && record.webauthnUsed) &&
        discardAudit.records.some((record) => record.outcome === 'succeeded' && record.webauthnUsed),
      // Both submissions succeeded after submitWithDesktopCode passed the observed code.
      confirmCodeUsed: prepared.needsConfirmCode && discard.prepared.needsConfirmCode && applied.ok && discarded.ok,
    });
  });

  test('merge.rollback succeeds inside the 15 min window and is refused (RollbackWindowClosed → pc_only) after it; a counter rollback auto-revokes on the same path', async ({
    world,
  }) => {
    const { gateway, pwa, deviceId } = await requirePasskey(world, 'v07-rollback');
    const { page, harness, authenticator } = pwa;
    const merged = await gateway.createMerge('merged');
    const postMergeState = (await gateway.audit()).sandbox_merges.find((row) => row.id === merged.mergeId)?.postMergeState;
    const session = await harness.invoke('open', {});
    const inWindow = await challenge(harness, session.id, 'merge.rollback', {
      mergeId: merged.mergeId,
      expectedPostMergeState: postMergeState,
      idempotencyKey: 'demo-rollback-0001-0000',
    });
    const inWindowSig = await assertion(harness, inWindow.prepared);
    if (!inWindowSig.ok) throw new Error(inWindowSig.local.message);
    expect((await harness.invoke('secondStage', session.id, inWindow.prepared.key, inWindowSig.assertion)).ok).toBe(true);
    expect((await gateway.audit({ requestId: inWindow.prepared.requestId })).businessWrites).toBe(1);

    // 窗口外：合入记录先生成，再推进网关时钟 16 min；推进后另开外层会话（旧会话已超 15 min 空闲）并按当下网关时钟签名。
    const late = await gateway.createMerge('merged');
    const latePost = (await gateway.audit()).sandbox_merges.find((row) => row.id === late.mergeId)?.postMergeState;
    await gateway.advanceClock(16 * 60_000);
    const later = await harness.invoke('open', {});
    await followGatewayClock(gateway, harness, later.id);
    const lateChallenge = await challenge(harness, later.id, 'merge.rollback', {
      mergeId: late.mergeId,
      expectedPostMergeState: latePost,
      idempotencyKey: 'demo-rollback-0002-0000',
    });
    const lateSig = await assertion(harness, lateChallenge.prepared);
    if (!lateSig.ok) throw new Error(lateSig.local.message);
    const closed = await harness.invoke('secondStage', later.id, lateChallenge.prepared.key, lateSig.assertion);
    expect(rpcReason(closed), 'the rollback window closes after 15 min of gateway time').toBe('RollbackWindowClosed');

    await authenticator.rollbackCounter(1);
    const regress = await challenge(harness, later.id, 'orch.start', sandbox((await gateway.status()).projectId, 'demo counter'));
    const regressSig = await assertion(harness, regress.prepared);
    if (!regressSig.ok) throw new Error(regressSig.local.message);
    const before = await businessWriteCounts(gateway);
    const regressed = await harness.invoke('secondStage', later.id, regress.prepared.key, regressSig.assertion);
    // Eviction removes the Noise session before the sink can encrypt an RPC reply.
    // The authenticated closing notification precedes the bare close frame.
    expect(regressed).toEqual({ ok: false, local: { name: 'CcpClientError', message: 'channel closed: closed by gateway' } });
    expect(await harness.invoke('closingReason', later.id)).toBe('DEVICE_REVOKED');
    await expect(page.locator('.toast')).toContainText(REVOKED_MESSAGE);
    await expect(page.locator('section.screen[data-screen="pair"]')).toBeVisible();
    await expect.poll(() => harness.invoke('recordIds')).toEqual([]);

    const requestAudit = await gateway.audit({ requestId: regress.prepared.requestId });
    expect(requestAudit.records).toContainEqual(expect.objectContaining({ outcome: 'forbidden', reason: 'WebAuthnCounterRegressed' }));
    expect(requestAudit.businessWrites).toBe(0);
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'counter rollback');
    const revoked = await gateway.audit({ action: 'companion.security.counter_regressed' });
    expect(revoked.records).toMatchObject([{ outcome: 'succeeded', targetId: deviceId, reason: 'counter_regressed' }]);
    const device = revoked.companion_devices.find((row) => row.id === deviceId);
    expect(device).toMatchObject({ revokeReason: 'counter_regressed', revokedAt: expect.any(Number) });
    await recordMetric(test.info(), 'v07-rollback-and-counter', {
      inWindowSucceeded: true,
      inWindowBusinessWrites: 1,
      outOfWindowReason: rpcReason(closed),
      counterRegressClosed: true,
      closingReason: 'DEVICE_REVOKED',
      auditForbiddenReason: 'WebAuthnCounterRegressed',
      counterBusinessWrites: requestAudit.businessWrites,
      deviceRevokeReason: device?.revokeReason ?? null,
    });
  });
});
