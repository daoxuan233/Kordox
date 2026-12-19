// AC-3 · V-06（M9 抢批与续传）：
// - 桌面先处理同一决策（控制口）→ 手机提交（同一已配对设备、真实传输 decision.resolve）→ DECISION_STALE，明细
//   state / currentRev / actorChannel / resolvedAt / choice 非空且 state === 'resolved'；每轮恰 1 个胜者，败者业务写库 + 0；
// - 反向（手机先）→ 控制口读出桌面侧被拒（STALE），落库唯一胜者为手机；
// - 续传：断线期间桌面产生的事件在换路径 / 重连后按 hello{afterSeq} 补齐（「已补齐 N 条」），游标断档 gap: true → 全量刷新；
// - M3-P01 R2 · 桌面先处理、手机失败即关闭（取代 R1 的「桌面处理后仍赶在推送之前从 M3 提交」——那依赖推送尚未到达的
//   竞态，且与 R2「事项转为只读即零提交控件」相悖）：decision.pending 摘要经真实传输带 decisionId / kind / state / rev
//   与只含类型化选项的安全 options → M3 渲染版本与选项 → 桌面抢先处理 → 确定性地等到推送的 decision.resolved 使 M3
//   失去全部提交控件（只读说明「该决策已处理」）→ 手机侧 decision.resolve 零请求、零 STALE 记录、业务写库 + 0，胜者唯一
//   且为桌面；续传屏不伪造抢批回执。真实界面提交 → DECISION_STALE → M9 回执由单测（live-screens / phase1-r2-screens，
//   内存网关可控推送时序）覆盖，真实传输上的 STALE 明细由本文件前两条（手机与桌面逐轮对抢）覆盖。

import { expect, test } from './support/fixtures';
import { businessWriteCounts, expectNoBusinessWrites, rpcCode, subscribeInbox, waitInboxEvent } from './support/ccp';
import { delay } from './support/processes';
import { ALT_CONFIRM, gotoRoute, hashRoute, resumeStats, waitPath } from './support/pwa';
import { paired } from './support/scenario';
import { recordMetric } from './support/metrics';

const ROUNDS = 3;

interface StaleDetail {
  readonly state: string;
  readonly currentRev: number | null;
  readonly actorChannel: string | null;
  readonly resolvedAt: number | null;
  readonly choice: string | null;
}

test.describe('AC-3 · V-06 race to approve (exactly one winner per round)', () => {
  test('desktop first → the phone submission hits DECISION_STALE with the complete winner detail; zero writes for the loser', async ({ world }) => {
    const { gateway, pwa } = await paired(world, 'v06-desktop-first');
    const { harness } = pwa;
    const session = await harness.invoke('open', {});
    const rounds = [];
    for (let round = 1; round <= ROUNDS; round += 1) {
      const decision = await gateway.createDecision();
      const desktop = await gateway.resolveDecision(decision.decisionId, decision.rev);
      expect(desktop.state).toBe('resolved');
      const before = await businessWriteCounts(gateway);
      const requestId = await harness.invoke('newRequestId', session.id);
      const phone = await harness.invoke(
        'signed',
        session.id,
        'decision.resolve',
        { runId: decision.runId, decisionId: decision.decisionId, expectedRev: decision.rev, choice: 'stop' },
        requestId,
      );
      expect(rpcCode(phone), `round ${round}: the phone loses the race`).toBe('DECISION_STALE');
      const detail = (phone.ok ? null : phone.rpc?.data?.detail) as StaleDetail | null;
      expect(detail?.state).toBe('resolved');
      expect(detail?.actorChannel).toBe('desktop');
      expect(detail?.choice).toBe('stop');
      expect(detail?.resolvedAt).toEqual(expect.any(Number));
      expect(detail?.currentRev).toEqual(expect.any(Number));
      expectNoBusinessWrites(before, await businessWriteCounts(gateway), `round ${round} loser`);
      const audit = await gateway.audit({ requestId });
      expect(audit.businessWrites).toBe(0);
      expect(audit.records.map((record) => [record.outcome, record.reason ?? record.code])).toEqual([['stale', 'DECISION_STALE']]);
      const rows = (await gateway.audit({ requestId: desktop.requestId })).decisions.filter((row) => row.id === decision.decisionId);
      expect(rows.map((row) => [row.state, row.actorChannel]), `round ${round}: the desktop is the only winner`).toEqual([['resolved', 'desktop']]);
      rounds.push({
        round,
        desktopState: desktop.state,
        phoneRpcCode: rpcCode(phone),
        detail: {
          state: detail?.state,
          currentRev: detail?.currentRev,
          actorChannel: detail?.actorChannel,
          resolvedAt: detail?.resolvedAt,
          choice: detail?.choice,
        },
        loserBusinessWrites: audit.businessWrites,
        winnerCount: rows.length,
        winnerChannel: rows[0]?.actorChannel,
      });
    }
    await recordMetric(test.info(), 'v06-desktop-first', { direction: 'desktop_first', rounds });
  });

  test('phone first → the desktop resolution is refused as stale; the phone is the only committed winner', async ({ world }) => {
    const { gateway, pwa } = await paired(world, 'v06-phone-first');
    const { harness } = pwa;
    const session = await harness.invoke('open', {});
    const rounds = [];
    for (let round = 1; round <= ROUNDS; round += 1) {
      const decision = await gateway.createDecision();
      const requestId = await harness.invoke('newRequestId', session.id);
      const phone = await harness.invoke(
        'signed',
        session.id,
        'decision.resolve',
        { runId: decision.runId, decisionId: decision.decisionId, expectedRev: decision.rev, choice: 'stop' },
        requestId,
      );
      expect(phone.ok, `round ${round}: the phone wins`).toBe(true);
      expect((await gateway.audit({ requestId })).businessWrites).toBe(1);
      const before = await businessWriteCounts(gateway);
      const desktop = await gateway.controlRaw('/control/decision', { decisionId: decision.decisionId, rev: decision.rev });
      expect(desktop.status, `round ${round}: the desktop resolution is refused (stale)`).toBe(400);
      expectNoBusinessWrites(before, await businessWriteCounts(gateway), `round ${round} desktop loser`);
      const rows = (await gateway.audit({ requestId })).decisions.filter((row) => row.id === decision.decisionId);
      expect(rows.map((row) => [row.state, row.actorChannel, row.requestId])).toEqual([['resolved', 'companion_direct', requestId]]);
      rounds.push({
        round,
        phoneOk: phone.ok,
        phoneBusinessWrites: 1,
        desktopStatus: desktop.status,
        desktopBusinessWritesAdded: 0,
        winnerState: rows[0]?.state,
        winnerChannel: rows[0]?.actorChannel,
        winnerCount: rows.length,
      });
    }
    await recordMetric(test.info(), 'v06-phone-first', { direction: 'phone_first', rounds });
  });
});

test.describe('AC-3 · resume after a path loss and the gap refresh', () => {
  test('gap: true on the first hello → full inbox refresh; events produced while disconnected are replayed as “已补齐 N 条” after reconnecting', async ({
    world,
  }) => {
    // 配对前桌面侧已有 3 个事件：首个 hello{afterSeq: 0} 早于保留的首个 seq → gap: true → 全量刷新（不整页重载以保留该提示）。
    const { gateway, pwa } = await paired(world, 'v06-resume', 'skip', {
      reload: false,
      before: async (gw) => {
        for (let i = 0; i < 3; i += 1) await gw.createDecision();
      },
    });
    const { page } = pwa;
    await hashRoute(page, 'resume');
    await expect(page.locator('section[aria-label="断线续传"]')).toContainText('事件游标出现断档，已全量刷新收件箱（3 项）');

    const start = (await gateway.counts()).counts.companion_outbox;
    await page.waitForFunction(
      (seq) => /事件序号\s*(\d+)/.exec(document.querySelector('section[aria-label="切换网络"]')?.textContent ?? '')?.[1] === String(seq),
      start,
      { timeout: 30_000 },
    );
    // 断线（中继未下发）期间桌面再产生 4 个事件；恢复后按 hello{afterSeq} 补齐。
    await gateway.tailnet('close');
    await expect(page.locator('section[data-fallback="unreachable"]')).toBeVisible({ timeout: 15_000 });
    for (let i = 0; i < 4; i += 1) await gateway.createDecision();
    await delay(200);
    await gateway.tailnet('normal');
    // 停留在续传屏（不整页重载）：恢复连接后壳内兜底面板退场，续传统计在同一页面内连续。
    await waitPath(page, 'tailnet', 40_000);
    const total = (await gateway.counts()).counts.companion_outbox;
    expect(total).toBe(start + 4);
    await page.waitForFunction(
      (seq) => /事件序号\s*(\d+)/.exec(document.querySelector('section[aria-label="切换网络"]')?.textContent ?? '')?.[1] === String(seq),
      total,
      { timeout: 30_000 },
    );
    const stats = await resumeStats(page);
    expect(stats.afterSeq).toBe(total);
    expect(stats.resumedFrom).toBe(start);
    expect(stats.replayed, 'every event produced while disconnected was replayed exactly once').toBe(4);
    expect(stats.listed).toEqual([start + 1, start + 2, start + 3, start + 4]);
    await recordMetric(test.info(), 'v06-resume-gap', {
      gapInitialInboxCount: 3,
      outboxStart: start,
      outboxTotal: total,
      replayedCount: stats.replayed,
      resumedFrom: stats.resumedFrom,
      afterSeq: stats.afterSeq,
      listedSeqs: stats.listed,
    });
  });
});

test.describe('AC-3 · desktop first while M3 is open: the phone fails closed instead of racing a stale submission', () => {
  test('the pushed decision.resolved turns the open M3 screen read-only — no submit control, zero phone decision.resolve, the desktop stays the only winner', async ({
    world,
  }) => {
    const { gateway, pwa, deviceId } = await paired(world, 'v06-fail-closed');
    const { page, harness } = pwa;
    const events = await subscribeInbox(harness, gateway);
    const decision = await gateway.createDecision();

    // DecisionOpened → decision.pending：摘要带 rev / kind / state 与安全 options（只有类型化选项：id / title / recommended）。
    const pending = await waitInboxEvent(harness, events, 'decision.pending', (event) => event.kind === 'decision.pending' && event.runId === decision.runId);
    expect(pending.summary).toMatchObject({
      type: 'decision.pending',
      runId: decision.runId,
      decisionId: decision.decisionId,
      state: 'pending',
      rev: decision.rev,
    });
    const summary = pending.summary as { kind?: unknown; options?: readonly Record<string, unknown>[] };
    expect(summary.kind, 'typed decision kind').toEqual(expect.any(String));
    const options = summary.options ?? [];
    expect(options.map((option) => option.id).sort()).toEqual(['resume', 'stop']);
    expect(options.filter((option) => option.recommended === true).map((option) => option.id)).toEqual(['stop']);
    for (const option of options) expect(Object.keys(option).sort(), 'only typed option fields cross the boundary').toEqual(['id', 'recommended', 'title']);

    // M3：版本与选项取自该摘要（推荐项预选），提交动作可用。
    await gotoRoute(page, world.origin, 'inbox');
    const card = page.locator(`li.inbox-card[data-run="${decision.runId}"]`);
    await expect(card).toBeVisible();
    await card.getByRole('link', { name: /^处理：/ }).click();
    const screen = page.locator('section.screen[data-screen="decision"]');
    await expect(screen).toBeVisible();
    await expect(screen).toContainText(`版本 ${decision.rev}`);
    // 网关只下发类型化选项标识（title = id）：界面换成自然中文（M3 · stop → 停止编排、resume → 恢复中断的步骤），
    // 提交的仍是冻结的选项标识（单测同口径断言提交的 choice）。
    await expect(screen.getByRole('radio', { name: /^停止编排/ })).toHaveAttribute('aria-checked', 'true');
    await expect(screen.getByRole('radio', { name: /^恢复中断的步骤/ })).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText('该事项缺少可在手机上处理的决策信息')).toHaveCount(0);

    await expect(screen.getByRole('button', { name: ALT_CONFIRM })).toBeVisible();

    // 桌面抢先处理；确定性地等到推送的 decision.resolved 到达手机：M3 失去全部提交控件（绝不与推送赛跑去提交）。
    const desktop = await gateway.resolveDecision(decision.decisionId, decision.rev);
    expect(desktop.state).toBe('resolved');
    await expect(screen.getByRole('button', { name: ALT_CONFIRM })).toHaveCount(0, { timeout: 30_000 });
    await expect(screen.getByRole('radio')).toHaveCount(0);
    await expect(screen).toContainText('该决策已处理');
    await expect(screen).toContainText('该事项仅供查看，手机上无需处理。');
    const settled = await businessWriteCounts(gateway);

    // 手机侧零 decision.resolve：没有本设备的审计记录、没有 STALE 记录；该决策的胜者唯一且为桌面。
    const phoneResolves = (await gateway.audit({ action: 'decision.resolve' })).records.filter((record) => record.actorDeviceId === deviceId);
    expect(phoneResolves, 'the phone never submits a resolution it already knows is settled').toEqual([]);
    const audit = await gateway.audit();
    expect(audit.records.filter((record) => record.outcome === 'stale')).toEqual([]);
    const rows = audit.decisions.filter((row) => row.id === decision.decisionId);
    expect(rows).toMatchObject([{ state: 'resolved', actorChannel: 'desktop', choice: 'stop', requestId: desktop.requestId }]);

    // 续传屏不伪造抢批回执；此后手机侧业务写库 + 0。
    await hashRoute(page, 'resume');
    await expect(page.locator('section[aria-label="抢批回执"]')).toContainText('暂无被另一端抢先处理的事项。');
    expectNoBusinessWrites(settled, await businessWriteCounts(gateway), 'the phone after the desktop resolved');
    await recordMetric(test.info(), 'v06-fail-closed', {
      pendingSummaryType: 'decision.pending',
      pendingRev: decision.rev,
      typedOptionIds: options.map((option) => String(option.id)).sort(),
      recommendedIds: options.filter((option) => option.recommended === true).map((option) => String(option.id)),
      optionKeys: ['id', 'recommended', 'title'],
      submitControlsAfterPush: 0,
      phoneDecisionResolves: phoneResolves.length,
      staleRecords: 0,
      winnerChannel: 'desktop',
      zeroWritesConfirmed: true,
    });
  });
});
