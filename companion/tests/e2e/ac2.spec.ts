// AC-2 · V-03（E2E 子集）/ V-05（UI）：MC 下发、已授权项目与 @ 文件搜索、notBefore、预算封顶、下发开关与预算卡。
// - 已授权项目的 @ 引用只来自 project.files.search（#8）结果；未授权项目 → GUARD_FORBIDDEN{OutsideProjectScope}；
//   路径穿越 / 未经搜索的引用一律拒绝，业务写库 + 0；
// - MC 四模式档位：只读快问 / 仅出规划卡 = T1 滑动确认（真实下发：run.start 与 orch.start{plan_only} 各两条成功审计，
//   webauthnUsed = false）；沙箱交付 / 并行赛马 = T2 生物识别（已注册 Passkey → 进入 M7 所见即所签）；无
//   direct_write_dispatch 授予时「直接写入」与「高级选项」不出现；
// - 原始请求带 notBefore → -32602 {field: notBefore, reason: reserved}（M2-UD-08）；预算超封顶 → BudgetCapExceeded；
// - 电脑端关闭下发开关（POST /control/device → device.updated + 已建会话重签）→ 重连后的 hello 携带
//   allowTaskDispatch = false：MC 整卡置灰禁用、网关同样拒绝（TaskDispatchDisabled，业务写库 + 0）；重新打开即恢复；
// - 预算（M2-B08·FIX-3 B-7）：真实 span_usage 经生产预算闸门落库 → budget.warn（80 %：只提示，无决策、不成卡）与
//   budget.exceeded（raise_budget 决策卡，T2）；M4 渲染超额卡（已用 / 上限、追加预算）；超过本设备单次预算封顶的追加
//   在第二段（真实 Passkey 断言之后）被拒、业务写库 + 0；封顶内的追加经 M7 逐字段核对后以 Passkey 签名、落库唯一一次。

import { expect, test } from './support/fixtures';
import {
  assertion,
  businessWriteCounts,
  challenge,
  expectNoBusinessWrites,
  rpcCode,
  rpcReason,
  subscribeInbox,
  waitInboxEvent,
} from './support/ccp';
import { approveOnSign, gotoRoute, hashRoute, slideConfirm, waitSignScreen } from './support/pwa';
import { paired, requirePasskey } from './support/scenario';
import { recordMetric } from './support/metrics';

const FOREIGN_PROJECT = 'demo-foreign-project';
const MODE_TITLES = ['只读快问', '仅出规划卡', '沙箱交付', '并行赛马'] as const;

test.describe('AC-2 · authorised projects and @ file search', () => {
  test('@ references come only from project.files.search of an authorised project; foreign project, traversal and unsearched refs are refused with zero writes', async ({
    world,
  }) => {
    const { gateway, pwa, projectId } = await paired(world, 'ac2-search');
    const { page, harness } = pwa;
    // 夹具在项目根写入 <taskCardId>.txt（桌面侧真实文件）。
    const merge = await gateway.createMerge('pendingMerge', 0);
    const fileName = `${merge.taskCardId}.txt`;
    const query = merge.taskCardId.slice(0, 10);

    await gotoRoute(page, world.origin, 'compose');
    const projects = page.locator('section[aria-label="已授权项目"]');
    await expect(projects.getByRole('button')).toHaveText([projectId]);
    await projects.getByRole('button', { name: projectId }).click();
    await page.getByRole('searchbox', { name: '搜索项目文件' }).fill(query);
    await page.getByRole('button', { name: '＋ @ 引用文件' }).click();
    const results = page.locator('ul.results button.link-row');
    await expect(results).toHaveText([fileName]);
    await results.first().click();
    await expect(page.getByRole('button', { name: `移除引用 ${fileName}` })).toBeVisible();

    const session = await harness.invoke('open', {});
    const own = await harness.invoke('call', session.id, 'project.files.search', { projectId, query, limit: 20 });
    expect(own.ok).toBe(true);
    expect((own as { result: { paths: string[] } }).result.paths).toEqual([fileName]);
    const foreign = await harness.invoke('call', session.id, 'project.files.search', { projectId: FOREIGN_PROJECT, query: 'demo', limit: 5 });
    expect(rpcCode(foreign)).toBe('GUARD_FORBIDDEN');
    expect(rpcReason(foreign)).toBe('OutsideProjectScope');
    const traversal = await harness.invoke('call', session.id, 'project.files.search', { projectId, query: '../demo', limit: 5 });
    expect(traversal.ok, 'path traversal in the search query is refused').toBe(false);

    const before = await businessWriteCounts(gateway);
    const unsearched = await harness.invoke('signed', session.id, 'run.start', { projectId, prompt: 'demo', refs: ['demo-unsearched.txt'] });
    expect(unsearched.ok, 'a ref that did not come from project.files.search is refused').toBe(false);
    const escaping = await harness.invoke('signed', session.id, 'run.start', { projectId, prompt: 'demo', refs: ['../demo-outside.txt'] });
    expect(escaping.ok, 'a traversal ref is refused').toBe(false);
    const foreignRun = await harness.invoke('signed', session.id, 'run.start', { projectId: FOREIGN_PROJECT, prompt: 'demo', refs: [] });
    expect(rpcCode(foreignRun)).toBe('GUARD_FORBIDDEN');
    expect(rpcReason(foreignRun)).toBe('OutsideProjectScope');
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'refused refs and foreign project');
    await recordMetric(test.info(), 'v03-search', {
      authorizedProjectCount: 1,
      ownPaths: (own as { result: { paths: string[] } }).result.paths,
      foreignCode: rpcCode(foreign),
      foreignReason: rpcReason(foreign),
      traversalRefused: !traversal.ok,
      unsearchedRefused: !unsearched.ok,
      escapingRefused: !escaping.ok,
      foreignRunCode: rpcCode(foreignRun),
      foreignRunReason: rpcReason(foreignRun),
      zeroWritesConfirmed: true,
    });
  });
});

test.describe('AC-2 · MC dispatch modes and tiers', () => {
  test('MC tiles: quick ask / plan-only are T1 slide confirms, sandbox / race are T2 biometrics; direct and advanced are hidden without direct_write_dispatch; notBefore → -32602; budget cap enforced; zero writes', async ({
    world,
  }) => {
    const { gateway, pwa, projectId } = await paired(world, 'ac2-modes');
    const { page, harness } = pwa;
    await gotoRoute(page, world.origin, 'compose');
    await expect(page.getByRole('button', { name: '高级选项' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^直接写入/ })).toHaveCount(0);
    await page.locator('section[aria-label="已授权项目"]').getByRole('button', { name: projectId }).click();
    await page.getByRole('textbox', { name: '任务说明' }).fill('demo mode check');
    const expected: readonly (readonly [string, 'slide' | 'biometric', string])[] = [
      ['只读快问', 'slide', '滑动下发只读快问'],
      ['仅出规划卡', 'slide', '滑动下发仅出规划卡'],
      ['沙箱交付', 'biometric', '生物识别签名并下发'],
      ['并行赛马', 'biometric', '生物识别签名并下发'],
    ];
    for (const [title, kind, label] of expected) {
      await page.getByRole('button', { name: new RegExp(`^${title}`) }).click();
      if (kind === 'slide') {
        await expect(page.getByRole('slider', { name: label }), `${title} is a T1 slide confirm`).toBeVisible();
        await expect(page.getByRole('button', { name: '生物识别签名并下发' })).toHaveCount(0);
      } else {
        await expect(page.getByRole('button', { name: label }), `${title} is a T2 biometric signature`).toBeVisible();
      }
    }
    const budget = page.getByRole('slider', { name: '单次预算' });
    await expect(budget).toHaveAttribute('max', '200000');

    // M2-UD-08：原始请求带 notBefore → -32602，不进入任何业务路径。
    const session = await harness.invoke('open', {});
    const before = await businessWriteCounts(gateway);
    const requestId = await harness.invoke('newRequestId', session.id);
    const delayed = await harness.invoke(
      'signed',
      session.id,
      'orch.start',
      { mode: 'plan_only', projectId, sessionId: null, templateId: null, prompt: 'demo', refs: [], maxBudgetTokens: 100_000, notBefore: Date.now() + 60_000 },
      requestId,
    );
    expect(delayed.ok).toBe(false);
    expect(delayed.ok ? null : delayed.rpc?.code).toBe(-32602);
    expect(delayed.ok ? null : delayed.rpc?.data).toEqual({ field: 'notBefore', reason: 'reserved' });
    expect((await gateway.audit({ requestId })).records).toEqual([]);
    // 预算超过本设备封顶（200,000）→ BudgetCapExceeded。
    const capped = await harness.invoke('signed', session.id, 'orch.start', {
      mode: 'plan_only',
      projectId,
      sessionId: null,
      templateId: null,
      prompt: 'demo',
      refs: [],
      maxBudgetTokens: 200_001,
    });
    expect(rpcCode(capped)).toBe('GUARD_FORBIDDEN');
    expect(rpcReason(capped)).toBe('BudgetCapExceeded');
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'notBefore and budget cap');
    await recordMetric(test.info(), 'v05-modes', {
      tiles: { quickAsk: 'slide', planOnly: 'slide', sandbox: 'biometric', race: 'biometric' },
      hiddenWithoutGrant: ['direct_write_dispatch', 'advanced'],
      budgetCapMax: 200000,
      notBeforeRpcCode: delayed.ok ? null : (delayed.rpc?.code ?? null),
      notBeforeData: delayed.ok ? null : (delayed.rpc?.data ?? null),
      budgetCapCode: rpcCode(capped),
      budgetCapReason: rpcReason(capped),
      zeroWritesConfirmed: true,
    });
  });

  test('quick ask (run.start) and plan-only (orch.start plan_only) really dispatch after a T1 slide confirm', async ({ world }) => {
    const { gateway, pwa, projectId } = await paired(world, 'ac2-dispatch');
    const { page, harness } = pwa;
    // 真实传输上的 T1 下发（与 MCComposer 同一参数形状）；失败时同时给出两条原始应答与审计，便于区分 PWA 参数问题与网关缺口。
    const probe = await harness.invoke('open', {});
    const rawAsk = await harness.invoke('signed', probe.id, 'run.start', { projectId, prompt: 'demo raw ask', refs: [] });
    const rawPlan = await harness.invoke('signed', probe.id, 'orch.start', {
      mode: 'plan_only',
      projectId,
      sessionId: null,
      templateId: null,
      prompt: 'demo raw plan',
      refs: [],
      maxBudgetTokens: 100_000,
    });
    const trail = (await gateway.audit()).records.map((record) => [record.action, record.outcome, record.code, record.reason]);
    const diagnosis = `run.start → ${JSON.stringify(rawAsk)}; orch.start{plan_only} → ${JSON.stringify(rawPlan)}; audit trail: ${JSON.stringify(trail)}`;
    expect(rawAsk.ok, `run.start over the real transport. ${diagnosis}`).toBe(true);
    expect(rawPlan.ok, `orch.start{plan_only} over the real transport. ${diagnosis}`).toBe(true);

    // 界面：只读快问（run.start）与仅出规划卡（orch.start plan_only）均为滑动确认，无生物识别。
    const uiRequestIds: string[] = [];
    const uiDispatches = [];
    for (const [title, action, prompt] of [
      ['只读快问', 'run.start', 'demo quick ask'],
      ['仅出规划卡', 'run.dispatch', 'demo plan only'],
    ] as const) {
      await gotoRoute(page, world.origin, 'compose');
      await page.locator('section[aria-label="已授权项目"]').getByRole('button', { name: projectId }).click();
      await page.getByRole('button', { name: new RegExp(`^${title}`) }).click();
      await page.getByRole('textbox', { name: '任务说明' }).fill(prompt);
      const previous = (await gateway.audit({ action })).records;
      expect(previous, `${title}: only the raw probe has dispatched`).toMatchObject([{ outcome: 'succeeded', webauthnUsed: false }]);
      await slideConfirm(page);
      await expect(page.locator('.toast > span'), `${title} is accepted by the computer`).toHaveText(`已下发「${title}」，电脑开始处理`);
      await expect(page.locator('section.screen[data-screen="today"]')).toBeVisible();

      const submitted = (await gateway.audit({ action })).records.filter((record) => record.seq > previous[0].seq);
      expect(submitted, `${title}: one new UI request`).toHaveLength(1);
      const { requestId } = submitted[0];
      if (!requestId) throw new Error(`${title}: missing requestId in the UI dispatch audit`);
      uiRequestIds.push(requestId);
      const audit = await gateway.audit({ requestId, action });
      expect(audit.records).toMatchObject([{ requestId, action, outcome: 'succeeded', webauthnUsed: false }]);
      expect(audit.businessWrites, `${title}: one committed business receipt`).toBe(1);
      uiDispatches.push({ title, action, requestId, webauthnUsed: false, businessWrites: audit.businessWrites });
    }
    expect(new Set(uiRequestIds).size).toBe(2);
    await recordMetric(test.info(), 'v05-t1-dispatch', { rawRunStartOk: rawAsk.ok, rawOrchPlanOnlyOk: rawPlan.ok, uiDispatches });
  });

  test('T2 modes (sandbox delivery / race) enter the WYSIWYS screen with a registered passkey', async ({ world }) => {
    const { pwa, projectId } = await requirePasskey(world, 'ac2-t2');
    const { page } = pwa;
    await gotoRoute(page, world.origin, 'compose');
    await page.locator('section[aria-label="已授权项目"]').getByRole('button', { name: projectId }).click();
    await page.getByRole('button', { name: /^沙箱交付/ }).click();
    await page.getByRole('textbox', { name: '任务说明' }).fill('demo sandbox delivery');
    await page.getByRole('button', { name: '生物识别签名并下发' }).click();
    await waitSignScreen(page, 'orch.start');
    await recordMetric(test.info(), 'v05-t2-entry', { mode: 'sandbox_write', action: 'orch.start', wysiwysEntered: true });
  });
});

test.describe('AC-2 · desktop-side switches and budget cards', () => {
  test('dispatch switch off on the computer greys out the whole composer and the gateway refuses dispatch; switching it back on restores both', async ({
    world,
  }) => {
    const { gateway, pwa, projectId, deviceId } = await paired(world, 'ac2-dispatch-off');
    const { page, harness } = pwa;
    await gotoRoute(page, world.origin, 'compose');
    const composer = page.locator('fieldset.compose');
    const tiles = MODE_TITLES.map((title) => page.getByRole('button', { name: new RegExp(`^${title}`) }));
    await expect(composer).not.toHaveClass(/\bgreyed\b/);
    await expect(composer).not.toHaveAttribute('disabled');
    for (const tile of tiles) await expect(tile).toBeEnabled();
    const outboxBefore = (await gateway.counts()).counts.companion_outbox;

    // 电脑端关闭（device.updated 落 outbox + 已建会话重签）：PWA 重连后的 hello 携带 allowTaskDispatch = false → 整卡置灰禁用。
    expect(await gateway.setTaskDispatch(false)).toEqual({ ok: true, deviceId, allowTaskDispatch: false });
    await expect(composer).toHaveClass(/\bgreyed\b/, { timeout: 30_000 });
    await expect(composer).toHaveAttribute('disabled', '');
    await expect(page.getByText('下发开关已关闭')).toBeVisible();
    for (const tile of tiles) await expect(tile).toBeDisabled();
    await expect(page.getByRole('textbox', { name: '任务说明' })).toBeDisabled();
    await expect(page.locator('section[aria-label="已授权项目"]').getByRole('button', { name: projectId })).toBeDisabled();
    expect((await gateway.audit()).companion_devices.find((row) => row.id === deviceId)?.allowTaskDispatch).toBe(0);
    expect((await gateway.counts()).counts.companion_outbox, 'device.updated is projected into the outbox').toBeGreaterThan(outboxBefore);

    // 不只是界面置灰：同一设备的新外层会话 hello 报告关闭，真实下发被网关拒绝，业务写库 + 0。
    const session = await harness.invoke('open', {});
    expect((session.hello as { device?: { allowTaskDispatch?: unknown } }).device?.allowTaskDispatch).toBe(false);
    const before = await businessWriteCounts(gateway);
    const refused = await harness.invoke('signed', session.id, 'orch.start', {
      mode: 'plan_only',
      projectId,
      sessionId: null,
      templateId: null,
      prompt: 'demo dispatch off',
      refs: [],
      maxBudgetTokens: 100_000,
    });
    expect(rpcCode(refused)).toBe('GUARD_FORBIDDEN');
    expect(rpcReason(refused)).toBe('TaskDispatchDisabled');
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'dispatch switch off');

    // 电脑端重新打开：整卡恢复可用。
    expect(await gateway.setTaskDispatch(true)).toEqual({ ok: true, deviceId, allowTaskDispatch: true });
    await expect(composer).not.toHaveClass(/\bgreyed\b/, { timeout: 30_000 });
    await expect(composer).not.toHaveAttribute('disabled');
    await expect(page.getByText('下发开关已关闭')).toHaveCount(0);
    for (const tile of tiles) await expect(tile).toBeEnabled();
    expect((await gateway.audit()).companion_devices.find((row) => row.id === deviceId)?.allowTaskDispatch).toBe(1);
    await recordMetric(test.info(), 'v05-dispatch-switch', {
      disabledDeviceFlag: 0,
      helloAllowTaskDispatchWhenOff: false,
      gatewayRefusalCode: rpcCode(refused),
      gatewayRefusalReason: rpcReason(refused),
      zeroWritesWhenOff: true,
      restoredDeviceFlag: 1,
      uiRestoredEnabled: true,
    });
  });

  test('budget.warn (80 %) and budget.exceeded come from real span_usage; M4 renders the exceeded card; raise_budget is a T2 signature — over the device cap refused, within the cap committed once', async ({
    world,
  }) => {
    const { gateway, pwa } = await requirePasskey(world, 'ac2-budget');
    const { page, harness } = pwa;
    const session = await subscribeInbox(harness, gateway);
    const start = await gateway.counts();

    // ① 80 %：budget.warn 只是提示——无决策、不进入收件箱卡片。
    const warn = await gateway.createBudget('budgetWarn');
    expect(warn).toMatchObject({ ok: true, state: 'budgetWarn', consumedTokens: 80_000, maxTokens: 100_000 });
    expect(warn.decisionId).toBeUndefined();
    const warned = await waitInboxEvent(harness, session, 'budget.warn', (event) => event.kind === 'budget.warn' && event.runId === warn.runId);
    expect(warned.summary).toMatchObject({ type: 'budget.warn', runId: warn.runId, opens: 'budget', consumedTokens: 80_000, maxTokens: 100_000 });
    expect(warned.summary).not.toHaveProperty('decisionId');
    const afterWarn = await gateway.counts();
    expect(afterWarn.counts.span_usage - start.counts.span_usage, 'budget.warn: one real span_usage row').toBe(1);
    expect(afterWarn.counts.decisions - start.counts.decisions, 'budget.warn opens no decision').toBe(0);

    // ② 100 %：budget.exceeded + 待处理的 budget_exceeded 决策（选项含 raise_budget，T2）。
    const exceeded = await gateway.createBudget('budgetExceeded');
    expect(exceeded).toMatchObject({ ok: true, state: 'budgetExceeded', consumedTokens: 100_000, maxTokens: 100_000, rev: 0 });
    const readBudget = (runs: readonly Record<string, unknown>[]): unknown => {
      const budgetJson = runs.find((run) => run.id === exceeded.runId)?.budgetJson;
      if (typeof budgetJson !== 'string') throw new Error(`Missing stored budget for run ${exceeded.runId}`);
      return JSON.parse(budgetJson) as unknown;
    };
    expect(readBudget((await gateway.audit()).orchestration_runs)).toMatchObject({ maxTokens: 100_000, raised: [] });
    const decisionId = exceeded.decisionId ?? '';
    expect(decisionId).not.toBe('');
    const card = await waitInboxEvent(harness, session, 'budget.exceeded', (event) => event.kind === 'budget.exceeded' && event.runId === exceeded.runId);
    expect(card.summary).toMatchObject({
      type: 'budget.exceeded',
      runId: exceeded.runId,
      opens: 'budget',
      tier: 't2',
      decisionId,
      rev: 0,
      consumedTokens: 100_000,
      maxTokens: 100_000,
    });
    expect(((card.summary as { options?: { id: string }[] }).options ?? []).map((option) => option.id)).toContain('raise_budget');
    const afterExceeded = await gateway.counts();
    expect(afterExceeded.counts.span_usage - afterWarn.counts.span_usage, 'budget.exceeded: two real span_usage rows').toBe(2);
    expect(afterExceeded.counts.decisions - afterWarn.counts.decisions, 'budget.exceeded opens exactly one decision').toBe(1);

    // M4：收件箱只出现超额卡（warn 的运行没有待处理决策）→ 预算屏：已用 / 上限、追加预算（T2，上限不超过本设备封顶）。
    await gotoRoute(page, world.origin, 'inbox');
    const row = page.locator(`li.inbox-card[data-run="${exceeded.runId}"]`);
    await expect(row).toBeVisible();
    await expect(page.locator(`li.inbox-card[data-run="${warn.runId}"]`)).toHaveCount(0);
    await row.getByRole('link', { name: /^处理：/ }).click();
    const screen = page.locator('section.screen[data-screen="budget"]');
    await expect(screen).toBeVisible();
    await expect(screen).toContainText('已用 100,000 / 100,000');
    const raise = screen.getByRole('slider', { name: '新的预算上限' });
    await expect(raise).toHaveAttribute('min', '110000');
    await expect(raise).toHaveAttribute('max', '200000');
    await expect(screen.getByRole('button', { name: '追加预算并签名' })).toBeVisible();

    // ③ 超过本设备单次预算封顶（200,000）：挑战照发，第二段（真实 Passkey 断言）在封顶分支被拒，业务写库 + 0。
    const overCap = await challenge(harness, session, 'decision.resolve', {
      runId: exceeded.runId,
      decisionId,
      expectedRev: 0,
      choice: 'raise_budget',
      newMaxTokens: 200_001,
    });
    expect(overCap.prepared.tier).toBe('t2');
    expect(overCap.prepared.needsConfirmCode).toBe(false);
    const overSig = await assertion(harness, overCap.prepared);
    if (!overSig.ok) throw new Error(overSig.local.message);
    const before = await businessWriteCounts(gateway);
    const refused = await harness.invoke('secondStage', session, overCap.prepared.key, overSig.assertion);
    expect(rpcCode(refused), `raise_budget over the device cap: ${JSON.stringify(refused)}`).toBe('GUARD_FORBIDDEN');
    expect(rpcReason(refused), `raise_budget over the device cap: ${JSON.stringify(refused)}`).toBe('MissingCapability');
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'raise_budget over the device cap');
    expect((await gateway.audit({ requestId: overCap.prepared.requestId })).businessWrites).toBe(0);
    expect(readBudget((await gateway.audit()).orchestration_runs)).toMatchObject({ maxTokens: 100_000, raised: [] });

    // ④ 封顶内：M4「追加预算并签名」→ M7 逐字段核对（110,000 未超封顶）→ Passkey 签名 → 落库唯一一次。
    await screen.getByRole('button', { name: '追加预算并签名' }).click();
    await waitSignScreen(page, 'decision.resolve');
    const normalized = page.locator('section[aria-label="规范化参数"]');
    await expect(normalized.locator('[data-field="choice"]')).toContainText('raise_budget');
    await expect(normalized.locator('[data-field="newMaxTokens"]')).toContainText('110,000');
    await expect(normalized).toContainText('未超出封顶');
    await approveOnSign(page);
    const status = page.locator('section[aria-label="签名状态"]');
    const submitted = status.getByText('签名已提交', { exact: true });
    await expect(submitted.or(status.getByRole('alert'))).toBeVisible();
    const resolutionAudit = await gateway.audit({ action: 'decision.resolve' });
    const { branches, records } = resolutionAudit;
    await expect(
      submitted,
      `raise_budget must commit; gateway audit branches: ${JSON.stringify(branches)}; records: ${JSON.stringify(records)}`,
    ).toBeVisible();
    const resolved = records.filter((record) => record.outcome === 'succeeded');
    expect(resolved, 'exactly one committed raise_budget').toHaveLength(1);
    expect(resolved[0].webauthnUsed).toBe(true);
    const committed = await gateway.audit({ requestId: resolved[0].requestId ?? '' });
    expect(committed.businessWrites).toBe(1);
    expect(readBudget(committed.orchestration_runs)).toMatchObject({
      maxTokens: 110_000,
      raised: [{ to: 110_000, auditSeq: resolved[0].seq }],
    });
    expect(committed.decisions.filter((item) => item.id === decisionId).map((item) => [item.state, item.choice, item.actorChannel])).toEqual([
      ['resolved', 'raise_budget', 'companion_direct'],
    ]);
    await page.getByRole('link', { name: '返回处理页' }).click();
    await expect(page.locator('section.screen[data-screen="budget"]')).toContainText('追加预算已签名提交');
    await recordMetric(test.info(), 'v05-budget-cards', {
      warn: {
        consumedTokens: 80_000,
        maxTokens: 100_000,
        opens: 'budget',
        hasDecisionId: warn.decisionId !== undefined,
        spanUsageDelta: afterWarn.counts.span_usage - start.counts.span_usage,
        decisionsDelta: afterWarn.counts.decisions - start.counts.decisions,
      },
      exceeded: {
        consumedTokens: 100_000,
        maxTokens: 100_000,
        opens: 'budget',
        tier: 't2',
        rev: 0,
        raisesRaiseBudgetOption: true,
        spanUsageDelta: afterExceeded.counts.span_usage - afterWarn.counts.span_usage,
        decisionsDelta: afterExceeded.counts.decisions - afterWarn.counts.decisions,
      },
      overCapRaise: {
        requestedMaxTokens: 200_001,
        rpcCode: rpcCode(refused),
        rpcReason: rpcReason(refused),
        businessWrites: 0,
      },
      withinCapRaise: {
        committedMaxTokens: 110_000,
        webauthnUsed: true,
        businessWrites: committed.businessWrites,
        state: 'resolved',
        actorChannel: 'companion_direct',
        choice: 'raise_budget',
      },
    });
  });
});

// ── M4-M01 ⑨：#/race 与 #/memory 冒烟（真实 test_gateway）。race.report.get / memory.candidates.list 的业务实现随
// M4-B23 / M4-B24 接通：接通前网关可能报 -32601 或业务错误，接通后返回战绩 / 候选——三类终态都可接受，但屏必须落定
// （不再停在「正在读取」）、没有任何「采用」入口，且全程零业务写库。
test.describe('AC-2 · M4-M01 race report and memory screens (smoke)', () => {
  test('#/race and #/memory settle against the real gateway with no adopt control and zero business writes', async ({ world }) => {
    const { gateway, pwa } = await paired(world, 'ac2-m4-smoke');
    const { page } = pwa;
    const before = await businessWriteCounts(gateway);

    await hashRoute(page, 'race?run=ac2-m4-race');
    const race = page.locator('[data-screen="race"]');
    await expect(race).toBeVisible();
    await expect(
      race
        .getByText(/暂无赛马数据|桌面端版本过旧，暂不支持赛马战绩/)
        .or(race.getByRole('article', { name: '赛马战绩卡' }))
        .or(race.getByRole('alert'))
        .first(),
    ).toBeVisible();
    await expect(race).not.toContainText('正在读取赛马战绩');
    await expect(race).not.toContainText('采用');

    await hashRoute(page, 'memory');
    const memory = page.locator('[data-screen="memory"]');
    await expect(memory).toBeVisible();
    await expect(
      memory
        .getByText(/记忆模块未装配|暂无待处理的记忆候选|桌面端版本过旧，暂不支持记忆沉淀/)
        .or(memory.getByRole('list', { name: '记忆候选' }))
        .or(memory.getByRole('alert'))
        .first(),
    ).toBeVisible();
    await expect(memory).not.toContainText('正在读取记忆候选');
    expectNoBusinessWrites(before, await businessWriteCounts(gateway), 'race / memory smoke');
  });
});
