// M4-M01 屏内回归（浏览器平台；jsdom + 内存网关，零网络 I/O）：
// ④ #/race：4:5 战绩卡、开 / 关两态（关闭态 DOM 无复制 / 分享控件，fetch / clipboard.writeText / navigator.share 调用 0 次）、
//    无数据文案、-32601 文案、无「采用」；
// ⑤ #/memory：available = false、分页拉齐、三选一（T1 会话签名、无 WebAuthn）、重试复用同一 idempotencyKey、「待同步」、-32601；
// ⑥ 收件箱两类跳转（run.state 摘要 raceReport / memoryCandidates），其余条目不变；
// ⑦ M8Evidence 报告两态与截断提示；M6Diff 批次（merge.queue.get → merge.preview{batchId} → merge.queue.apply，T2 挑战绑定
//    expectedBatchDigest / expectedTargetHead / expectedTargetState）与越界批次 T3「请在桌面确认」零网络（不读批次预览）；
//    同项目切换目标工作树（wt-1 → wt-2）后旧工作树的就绪批次、签名入口与批次回执一律失效；
//    同一工作树读取失败（merge.queue.get / 批次 merge.preview）后错误下方仍有「查看合并队列」，重读到越界批次即进入 T3。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLiveState } from '../../src/app/live';
import { resetLiveUi, selectRun } from '../../src/app/live-ui';
import { routeStore } from '../../src/app/router';
import { resetUiState } from '../../src/app/ui-state';
import { AppShell } from '../../src/components/AppShell';
import { isSecondStage, type GatewayRequest } from './support/live-gateway';
import {
  approveSigning,
  at,
  authOf,
  boot,
  card,
  emit,
  FLOW_TIMEOUT,
  LAZY,
  listing,
  navigate,
  ok,
  params,
  region,
  renderApp,
  resetEventSeq,
  script,
  signView,
  twoStage,
} from './support/live-harness';

const SCREENS_CSS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'styles', 'screens.css'), 'utf8');
const METHOD_NOT_FOUND = { error: { code: -32601, message: 'Method not found' } };
const SHARE_TEXT = '赛马战绩：family-a 以 87.5% 胜出（有效对抗测试 8 条）';

const REPORT = {
  schema: 'kordox.race-report/1',
  date: '2026-12-17',
  window: null,
  outcome: 'winner',
  windowEnded: true,
  seats: [
    {
      seatId: 'seat-a',
      family: 'family-a',
      provider: 'provider-a',
      effort: 'high',
      gate: 'passed',
      scorePermille: 875,
      validOpponentTests: 4,
      diffLines: 120,
      costTokens: 1000,
      durationMs: 60_000,
      rank: 1,
      won: true,
    },
    {
      seatId: 'seat-b',
      family: 'family-b',
      provider: 'provider-b',
      effort: null,
      gate: 'passed',
      scorePermille: 610,
      validOpponentTests: 4,
      diffLines: 90,
      costTokens: 800,
      durationMs: 50_000,
      rank: 2,
      won: false,
    },
  ],
  tests: { valid: 8, flaky: 1, invalid: 0 },
  adversarialInsufficient: false,
  winner: { entryId: 'entry-a', queueEntryId: null },
  evidence: null,
  truncated: false,
};

function defineNavigator(name: string, value: unknown): void {
  Object.defineProperty(globalThis.navigator, name, { configurable: true, value });
}

function shareSpies() {
  const writeText = vi.fn(async () => undefined);
  const share = vi.fn(async () => undefined);
  defineNavigator('clipboard', { writeText });
  defineNavigator('share', share);
  return { writeText, share };
}

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetEventSeq();
  resetLiveState();
  resetLiveUi();
  resetUiState();
  routeStore.set({ route: 'today' });
  window.location.hash = '';
  fetchSpy = vi.fn(async () => ({ ok: false, json: async () => null }));
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  cleanup();
  resetLiveState();
  resetLiveUi();
  resetUiState();
  vi.unstubAllGlobals();
  for (const name of ['clipboard', 'share']) delete (navigator as unknown as Record<string, unknown>)[name];
});

async function openRace(runId: string): Promise<HTMLElement> {
  act(() => {
    window.location.hash = `#/race?run=${runId}`;
    routeStore.set({ route: 'race' });
  });
  render(<AppShell />);
  return at('race');
}

// ── ④ 赛马战绩 ───────────────────────────────────────────────────────────────────

describe('④ #/race', () => {
  it('the card is a 4:5 container that fits the screen width and carries no brand', () => {
    const rule = /\.race-card\s*\{([^}]*)\}/.exec(SCREENS_CSS.replace(/\/\*[\s\S]*?\*\//g, ''));
    expect(rule).not.toBeNull();
    expect(rule?.[1]).toMatch(/aspect-ratio:\s*4\s*\/\s*5;/);
    expect(rule?.[1]).toMatch(/(?:^|\s)width:\s*100%;/);
    expect(rule?.[1]).toMatch(/max-width:\s*100%;/);
  });

  it(
    'enabled: renders the report, copy and share go through platform.share with the host text verbatim',
    async () => {
      const spies = shareSpies();
      const h = await boot({
        respond: script({ 'race.report.get': () => ok({ report: REPORT, reportState: 'enabled', shareText: SHARE_TEXT }) }),
      });
      const view = await openRace('run-1');
      const card = await waitFor(() => screen.getByRole('article', { name: '赛马战绩卡' }), LAZY);
      expect(card.classList.contains('race-card')).toBe(true);
      expect(card.textContent).toContain('已决出胜者');
      expect(card.textContent).toContain('87.5%');
      expect(card.textContent).not.toMatch(/kordox/i);
      expect(params(h.gateway.requests('race.report.get')[0])).toEqual({ runId: 'run-1' });
      fireEvent.click(screen.getByRole('button', { name: '复制摘要' }));
      await waitFor(() => expect(spies.writeText).toHaveBeenCalledWith(SHARE_TEXT), LAZY);
      fireEvent.click(screen.getByRole('button', { name: '分享' }));
      await waitFor(() => expect(spies.share).toHaveBeenCalledWith({ text: SHARE_TEXT }), LAZY);
      expect(view.textContent).not.toContain('采用');
      expect(fetchSpy).not.toHaveBeenCalled();
    },
    FLOW_TIMEOUT,
  );

  it.each([
    ['reportState disabled (even with text)', { reportState: 'disabled', shareText: SHARE_TEXT }],
    ['shareText null', { reportState: 'enabled', shareText: null }],
  ] as const)(
    'closed (%s): no copy / share control in the DOM and zero fetch / clipboard / share calls',
    async (_name, state) => {
      const spies = shareSpies();
      await boot({ respond: script({ 'race.report.get': () => ok({ report: REPORT, ...state }) }) });
      const view = await openRace('run-1');
      await waitFor(() => expect(screen.getByRole('article', { name: '赛马战绩卡' })).toBeTruthy(), LAZY);
      expect(screen.queryByRole('region', { name: '战绩分享' })).toBeNull();
      expect(screen.queryByRole('button', { name: '复制摘要' })).toBeNull();
      expect(screen.queryByRole('button', { name: '分享' })).toBeNull();
      expect(view.textContent).not.toMatch(/复制|分享|采用/);
      expect(spies.writeText).not.toHaveBeenCalled();
      expect(spies.share).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    },
    FLOW_TIMEOUT,
  );

  it(
    'report = null shows 暂无赛马数据; -32601 shows the outdated-desktop text once, without retrying',
    async () => {
      let missing = false;
      const h = await boot({
        respond: script({
          'race.report.get': () => (missing ? METHOD_NOT_FOUND : ok({ report: null, reportState: 'disabled', shareText: null })),
        }),
      });
      await openRace('run-1');
      await waitFor(() => expect(screen.getByText('暂无赛马数据')).toBeTruthy(), LAZY);
      cleanup();
      missing = true;
      await openRace('run-2');
      await waitFor(() => expect(screen.getByText('桌面端版本过旧，暂不支持赛马战绩')).toBeTruthy(), LAZY);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.gateway.requests('race.report.get').map((request) => params(request).runId)).toEqual(['run-1', 'run-2']);
    },
    FLOW_TIMEOUT,
  );
});

// ── ⑤ 记忆沉淀 ───────────────────────────────────────────────────────────────────

const candidate = (candidateId: string, kind: string, title: string) => ({
  candidateId,
  projectId: 'demo-api',
  captureId: `capture-${candidateId}`,
  kind,
  title,
  rationale: '复盘时多次出现同类问题',
  pathPrefix: 'src/auth/',
  payload: { file: 'tests/auth.spec.ts' },
  payloadSha256: 'c'.repeat(64),
});

const resolveRequests = (requests: readonly GatewayRequest[]) => requests.map((request) => params(request));

describe('⑤ #/memory', () => {
  it(
    'available = false shows 记忆模块未装配; -32601 shows the outdated-desktop text',
    async () => {
      let missing = false;
      await boot({
        respond: script({
          'memory.candidates.list': () => (missing ? METHOD_NOT_FOUND : ok({ available: false, items: [], nextCursor: null })),
        }),
      });
      renderApp('memory');
      await at('memory');
      await waitFor(() => expect(screen.getByText('记忆模块未装配')).toBeTruthy(), LAZY);
      cleanup();
      missing = true;
      renderApp('today');
      await navigate('memory');
      await waitFor(() => expect(screen.getByText('桌面端版本过旧，暂不支持记忆沉淀')).toBeTruthy(), LAZY);
    },
    FLOW_TIMEOUT,
  );

  it(
    'pages through the list, resolves with a T1 signature (no WebAuthn) and marks a regression test 待同步',
    async () => {
      const h = await boot({
        respond: script({
          'memory.candidates.list': (request) =>
            params(request).cursor === 'page-2'
              ? ok({ available: true, items: [candidate('cand-b', 'soft_rule', '统一错误码')], nextCursor: null })
              : ok({ available: true, items: [candidate('cand-a', 'regression_test', '登录回归测试')], nextCursor: 'page-2' }),
          'memory.candidate.resolve': (request) =>
            ok({
              candidateId: params(request).candidateId,
              resolution: params(request).scope,
              itemId: params(request).scope === 'none' ? null : 'item-1',
              syncState: params(request).scope === 'none' ? null : 'pending_sync',
            }),
        }),
      });
      renderApp('memory');
      await at('memory');
      await waitFor(() => expect(screen.getByText('统一错误码')).toBeTruthy(), LAZY);
      expect(resolveRequests(h.gateway.requests('memory.candidates.list'))).toEqual([{}, { cursor: 'page-2' }]);

      const regression = screen.getByRole('group', { name: '沉淀去向：登录回归测试' });
      expect(within(regression).getAllByRole('button').map((button) => button.textContent)).toEqual([
        '沉淀到本目录（src/auth/）',
        '沉淀到全仓',
        '不沉淀',
      ]);
      fireEvent.click(within(regression).getByRole('button', { name: '沉淀到全仓' }));
      await waitFor(() => expect(screen.getByText('已沉淀到全仓')).toBeTruthy(), LAZY);
      expect(screen.getByText('待同步')).toBeTruthy();

      fireEvent.click(within(screen.getByRole('group', { name: '沉淀去向：统一错误码' })).getByRole('button', { name: '不沉淀' }));
      await waitFor(() => expect(screen.getByText('已标记为不沉淀')).toBeTruthy(), LAZY);
      expect(screen.getAllByText('待同步')).toHaveLength(1);

      const [first, second] = h.gateway.requests('memory.candidate.resolve');
      const { auth, ...rest } = params(first);
      expect(rest).toEqual({ candidateId: 'cand-a', scope: 'repo', idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/) });
      expect(auth).toMatchObject({ sig: expect.any(String) });
      expect(authOf(first).webauthn).toBeUndefined();
      expect(params(second)).toMatchObject({ candidateId: 'cand-b', scope: 'none' });
      expect(params(second).idempotencyKey).not.toBe(params(first).idempotencyKey);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a retry after a failed resolve reuses the same idempotencyKey and scope',
    async () => {
      let calls = 0;
      const h = await boot({
        respond: script({
          'memory.candidates.list': () =>
            ok({ available: true, items: [candidate('cand-a', 'regression_test', '登录回归测试')], nextCursor: null }),
          'memory.candidate.resolve': (request) => {
            calls += 1;
            return calls === 1
              ? { error: { code: -32603, message: 'internal error' } }
              : ok({ candidateId: params(request).candidateId, resolution: 'dir', itemId: 'item-1', syncState: 'synced' });
          },
        }),
      });
      renderApp('memory');
      await at('memory');
      const group = await waitFor(() => screen.getByRole('group', { name: '沉淀去向：登录回归测试' }), LAZY);
      fireEvent.click(within(group).getByRole('button', { name: '沉淀到本目录（src/auth/）' }));
      await waitFor(() => expect(screen.getByRole('button', { name: '重试' })).toBeTruthy(), LAZY);
      fireEvent.click(screen.getByRole('button', { name: '重试' }));
      await waitFor(() => expect(screen.getByText('已沉淀到本目录（src/auth/）')).toBeTruthy(), LAZY);
      expect(screen.queryByText('待同步')).toBeNull();
      const [first, retry] = resolveRequests(h.gateway.requests('memory.candidate.resolve'));
      expect(retry.idempotencyKey).toBe(first.idempotencyKey);
      expect(retry.scope).toBe('dir');
      expect(first.scope).toBe('dir');
    },
    FLOW_TIMEOUT,
  );
});

// ── ⑥ 收件箱跳转 ─────────────────────────────────────────────────────────────────

describe('⑥ inbox jumps for run.state summaries', () => {
  it(
    'raceReport → #/race?run=<runId>, memoryCandidates → #/memory; other and desktop-only cards stay link-free',
    async () => {
      const h = await boot();
      await emit(h.gateway, 'run-1', { title: '赛马已结束', tier: 't1', opens: 'evidence', raceReport: true, memoryCandidates: 2 });
      await emit(h.gateway, 'run-2', { title: '运行进行中', tier: 't1', opens: 'evidence' });
      await emit(h.gateway, 'run-3', { title: '需回电脑的赛马', tier: 't1', opens: 'evidence', raceReport: true });
      await emit(h.gateway, 'run-7', { title: '夜间赛马', tier: 't1', opens: 'evidence', raceReport: true });
      const { container } = renderApp('inbox');
      await at('inbox');
      const row = container.querySelector('[data-run="run-1"]') as HTMLElement;
      expect(row.querySelector('a[data-link="race"]')?.getAttribute('href')).toBe('#/race?run=run-1');
      expect(row.querySelector('a[data-link="memory"]')?.getAttribute('href')).toBe('#/memory');
      expect(row.querySelector('a[data-link="memory"]')?.textContent).toContain('2');
      expect(container.querySelector('[data-run="run-2"] [data-link]')).toBeNull();
      expect(container.querySelector('[data-run="run-3"] [data-link]')).toBeNull();
      const update = container.querySelector('[data-update="run-7"]') as HTMLElement;
      expect(update.querySelector('a[data-link="race"]')?.getAttribute('href')).toBe('#/race?run=run-7');
    },
    FLOW_TIMEOUT,
  );
});

// ── ⑦ M8Evidence ────────────────────────────────────────────────────────────────

const RUNNING = {
  title: '沙箱交付：认证模块',
  tier: 't1',
  opens: 'decision',
  taskCardId: 'card-8',
  attempt: 1,
  state: 'running',
  checks: [{ label: '单元测试', ok: true }],
};

function evidenceReport(reportState: 'enabled' | 'disabled', markdown: string | null, markdownTruncated = false) {
  return {
    schema: 'kordox.evidence-report/1',
    bundleSha256: 'd'.repeat(64),
    integrationCommit: 'e'.repeat(40),
    summary: {
      verifier: { passed: 5, total: 5 },
      adversarial: { valid: 3, passed: 2 },
      ledger: 4,
      openFindings: 1,
      contractChanges: null,
      mutation: 'not_run',
    },
    reportState,
    markdown,
    markdownTruncated,
  };
}

async function openEvidence(report: unknown): Promise<HTMLElement> {
  const h = await boot({
    respond: script({ 'inbox.list': listing(card('run-8', 'decide')), 'evidence.get': () => ok({ evidenceReport: report }) }),
  });
  await emit(h.gateway, 'run-8', RUNNING);
  act(() => selectRun('run-8'));
  renderApp('evidence');
  await at('evidence');
  return waitFor(() => {
    const node = document.querySelector('.evidence-report');
    expect(node).not.toBeNull();
    return node as HTMLElement;
  }, LAZY);
}

describe('⑦ M8Evidence renders EvidenceReportView', () => {
  it(
    'enabled: summary, the report body and 复制报告 (clipboard gets the markdown verbatim)',
    async () => {
      const { writeText } = shareSpies();
      const markdown = '# 证据报告\n- 验证 5/5';
      const report = await openEvidence(evidenceReport('enabled', markdown));
      expect(report.dataset.reportState).toBe('enabled');
      expect(report.textContent).toContain('有效 3，通过 2');
      expect(report.querySelector('pre')?.textContent).toBe(markdown);
      fireEvent.click(within(report).getByRole('button', { name: '复制报告' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(markdown), LAZY);
    },
    FLOW_TIMEOUT,
  );

  it(
    'disabled: the summary stays, no body and no copy control',
    async () => {
      const { writeText } = shareSpies();
      const report = await openEvidence(evidenceReport('disabled', null));
      expect(report.textContent).toContain('5/5');
      expect(report.textContent).toContain('有效 3，通过 2');
      expect(report.querySelector('pre')).toBeNull();
      expect(within(report).queryByRole('button')).toBeNull();
      expect(report.textContent).not.toContain('报告过长');
      expect(writeText).not.toHaveBeenCalled();
    },
    FLOW_TIMEOUT,
  );

  it(
    'markdownTruncated → 报告过长，请在桌面查看',
    async () => {
      const report = await openEvidence(evidenceReport('enabled', '# 部分报告', true));
      expect(report.textContent).toContain('报告过长，请在桌面查看。');
    },
    FLOW_TIMEOUT,
  );
});

// ── ⑦ M6Diff 批次 ───────────────────────────────────────────────────────────────

const BATCH = {
  batchId: 'batch-0001',
  batchDigest: 'f'.repeat(64),
  targetHead: 'b'.repeat(40),
  targetState: 'clean',
  files: [],
  nextCursor: null,
  outOfScopePaths: [] as string[],
  confirm: { reason: 'merge_apply', digest: '0'.repeat(64) },
};

const queueOf = (batch: typeof BATCH | null) => ({
  queueId: 'queue-1',
  entries: [{ entryId: 'entry-1', runId: 'run-2', taskCardId: 'card-2', attempt: 2, seq: 1, integrationPos: 0, state: 'ready' }],
  readyBatch: batch,
  lastBisection: null,
  interruptedMergeId: null,
});

function preview(request: GatewayRequest): Record<string, unknown> {
  const batch = params(request).batchId !== undefined;
  return ok({
    outputsDigest: 'a'.repeat(64),
    targetHead: 'b'.repeat(40),
    targetState: 'clean',
    files: batch
      ? [
          { path: 'src/auth/a.ts', inScope: true },
          { path: 'src/auth/b.ts', inScope: true },
        ]
      : [{ path: 'src/auth/a.ts', inScope: true }],
    nextCursor: null,
  });
}

const DIFF_SUMMARY = { title: '认证模块待合入', tier: 't2', opens: 'diff', taskCardId: 'card-2', attempt: 2 };

async function openDiff(
  respond: Record<string, (request: GatewayRequest) => Record<string, unknown> | undefined>,
  targetWorktreeId?: string,
) {
  const h = await boot({ respond: script({ 'merge.preview': preview, ...respond }) });
  await emit(h.gateway, 'run-2', targetWorktreeId === undefined ? DIFF_SUMMARY : { ...DIFF_SUMMARY, targetWorktreeId });
  renderApp('inbox');
  await at('inbox');
  fireEvent.click(screen.getByRole('link', { name: '处理：认证模块待合入' }));
  await at('diff');
  await waitFor(() => expect(screen.getByText('共 1 个文件，全部在写入范围内')).toBeTruthy(), LAZY);
  // 合并队列按需读取：打开差异屏本身不发 merge.queue.get。
  expect(h.gateway.requests('merge.queue.get')).toHaveLength(0);
  fireEvent.click(within(region('批次合入')).getByRole('button', { name: '查看合并队列' }));
  return h;
}

describe('⑦ M6Diff merge-queue batches', () => {
  it(
    'lists the ready batch, previews it with batchId and applies it as T2 bound to the batch digest / head / state',
    async () => {
      const receipt = { batchId: 'batch-0001', applied: [{ entryId: 'entry-1', mergeId: 'merge-1' }], shadowRef: 'refs/x', targetHeadAfter: 'c'.repeat(40) };
      const h = await openDiff({
        'merge.queue.get': () => ok(queueOf(BATCH)),
        'merge.queue.apply': twoStage({ mode: 'merge_queue', batchId: 'batch-0001' }, receipt, { reason: 'merge_apply' }),
      });
      const batch = region('批次合入');
      await waitFor(() => expect(within(batch).getByRole('button', { name: '签名合入批次' })).toBeTruthy(), LAZY);
      expect(params(h.gateway.requests('merge.queue.get')[0])).toEqual({ projectId: 'demo-api' });
      expect(params(h.gateway.requests('merge.preview').at(-1))).toEqual({ runId: 'run-2', taskCardId: 'card-2', batchId: 'batch-0001' });
      expect(within(screen.getByRole('list', { name: '批次文件' })).getAllByRole('listitem')).toHaveLength(2);

      fireEvent.click(within(batch).getByRole('button', { name: '签名合入批次' }));
      await signView();
      await approveSigning();
      const requests = h.gateway.requests('merge.queue.apply');
      expect(requests).toHaveLength(2);
      const second = requests.find(isSecondStage) as GatewayRequest;
      const { auth, confirm, ...rest } = params(second);
      expect(rest).toEqual({
        queueId: 'queue-1',
        batchId: 'batch-0001',
        expectedBatchDigest: BATCH.batchDigest,
        expectedTargetHead: BATCH.targetHead,
        expectedTargetState: 'clean',
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/),
      });
      expect(confirm).toMatchObject({ reason: 'merge_apply' });
      expect(auth).toMatchObject({ webauthn: expect.any(Object) });
      await navigate('diff');
      await waitFor(() => expect(screen.getByText('已签名合入批次（1 项）。')).toBeTruthy(), LAZY);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a batch with out-of-scope paths is T3: 请在桌面确认, no apply control, zero batch merge.preview and zero merge.queue.apply requests',
    async () => {
      const h = await openDiff({
        'merge.queue.get': () => ok(queueOf({ ...BATCH, outOfScopePaths: ['config/secrets.env'] })),
        // 即便桌面对越界批次的预览报错，也不得把 T3「请在桌面确认」换成查询错误（手机根本不该发这条预览）。
        'merge.preview': (request) =>
          params(request).batchId === undefined ? preview(request) : { error: { code: -32603, message: 'internal error' } },
        'merge.queue.apply': () => ok({}),
      });
      const batch = region('批次合入');
      await waitFor(() => expect(within(batch).getByText(/请在桌面确认/)).toBeTruthy(), LAZY);
      expect(within(batch).queryByRole('alert')).toBeNull();
      expect(within(batch).queryByRole('button', { name: '签名合入批次' })).toBeNull();
      expect(screen.queryByRole('list', { name: '批次文件' })).toBeNull();
      expect(batch.querySelector('.tier-t3')).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));
      // 零批次 merge.preview：唯一的一条 merge.preview 是差异卡自己的产出预览（不带 batchId）。
      expect(h.gateway.requests('merge.preview').filter((request) => params(request).batchId !== undefined)).toHaveLength(0);
      expect(h.gateway.requests('merge.preview').map((request) => params(request))).toEqual([
        { runId: 'run-2', taskCardId: 'card-2', attempt: 2 },
      ]);
      expect(h.gateway.requests('merge.queue.apply')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );

  it.each([
    ['merge.queue.get', 0],
    ['the batch merge.preview', 1],
  ] as const)(
    'a failed read (%s) keeps 查看合并队列 under the error on the same worktree; the re-read lands on the T3 batch with no new batch merge.preview and no merge.queue.apply',
    async (failing, failedBatchPreviews) => {
      let reads = 0;
      const h = await openDiff({
        'merge.queue.get': () => {
          reads += 1;
          // 桌面队列随后变为越界批次：只有重读才能看到它并进入 T3「请在桌面确认」。
          if (reads > 1) return ok(queueOf({ ...BATCH, outOfScopePaths: ['config/secrets.env'] }));
          return failing === 'merge.queue.get' ? { error: { code: -32603, message: 'internal error' } } : ok(queueOf(BATCH));
        },
        'merge.preview': (request) =>
          params(request).batchId === undefined ? preview(request) : { error: { code: -32603, message: 'internal error' } },
        'merge.queue.apply': () => ok({}),
      });
      await waitFor(() => expect(within(region('批次合入')).getByRole('alert')).toBeTruthy(), LAZY);
      expect(within(region('批次合入')).queryByRole('button', { name: '签名合入批次' })).toBeNull();

      // 离开后回到同一工作树：失败态随查询键保留，但错误下方仍有重读入口，不会停在旧错误上。
      await navigate('inbox');
      fireEvent.click(screen.getByRole('link', { name: '处理：认证模块待合入' }));
      await at('diff');
      await waitFor(() => expect(within(region('批次合入')).getByRole('alert')).toBeTruthy(), LAZY);
      expect(h.gateway.requests('merge.queue.get')).toHaveLength(1);

      fireEvent.click(within(region('批次合入')).getByRole('button', { name: '查看合并队列' }));
      await waitFor(() => expect(within(region('批次合入')).getByText(/请在桌面确认/)).toBeTruthy(), LAZY);
      const batch = region('批次合入');
      expect(within(batch).queryByRole('alert')).toBeNull();
      expect(within(batch).queryByRole('button', { name: '签名合入批次' })).toBeNull();
      expect(within(batch).queryByRole('button', { name: '查看合并队列' })).toBeNull();
      expect(screen.queryByRole('list', { name: '批次文件' })).toBeNull();
      expect(batch.querySelector('.tier-t3')).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.gateway.requests('merge.queue.get')).toHaveLength(2);
      // 重读后零批次 merge.preview：带 batchId 的只有首次失败读取发出的那一条（若失败点在 merge.preview）。
      expect(h.gateway.requests('merge.preview').filter((request) => params(request).batchId !== undefined)).toHaveLength(
        failedBatchPreviews,
      );
      expect(h.gateway.requests('merge.queue.apply')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );

  it(
    'switching targetWorktreeId wt-1 → wt-2 on the same project drops the wt-1 ready batch and its sign entry; the reload is scoped to wt-2',
    async () => {
      const h = await openDiff(
        {
          'merge.queue.get': (request) =>
            ok(params(request).targetWorktreeId === 'wt-1' ? queueOf(BATCH) : { ...queueOf(null), queueId: 'queue-2' }),
          'merge.queue.apply': () => ok({}),
        },
        'wt-1',
      );
      await waitFor(() => expect(within(region('批次合入')).getByRole('button', { name: '签名合入批次' })).toBeTruthy(), LAZY);
      expect(params(h.gateway.requests('merge.queue.get')[0])).toEqual({ projectId: 'demo-api', targetWorktreeId: 'wt-1' });

      // 同一 projectId（demo-api）的推送把目标工作树换成 wt-2：wt-1 的就绪批次与「签名合入批次」立即消失。
      await emit(h.gateway, 'run-2', { ...DIFF_SUMMARY, targetWorktreeId: 'wt-2' });
      await waitFor(() => expect(within(region('批次合入')).getByRole('button', { name: '查看合并队列' })).toBeTruthy(), LAZY);
      expect(within(region('批次合入')).queryByRole('button', { name: '签名合入批次' })).toBeNull();
      expect(within(region('批次合入')).queryByText('批次摘要')).toBeNull();
      expect(screen.queryByRole('list', { name: '批次文件' })).toBeNull();
      expect(h.gateway.requests('merge.queue.get')).toHaveLength(1);

      fireEvent.click(within(region('批次合入')).getByRole('button', { name: '查看合并队列' }));
      await waitFor(() => expect(within(region('批次合入')).getByText('合并队列中暂无可合入的批次。')).toBeTruthy(), LAZY);
      expect(params(h.gateway.requests('merge.queue.get').at(-1))).toEqual({ projectId: 'demo-api', targetWorktreeId: 'wt-2' });
      expect(within(region('批次合入')).queryByRole('button', { name: '签名合入批次' })).toBeNull();
      expect(h.gateway.requests('merge.queue.apply')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a batch receipt is scoped to its worktree: after signing on wt-1, wt-2 (same batchId) still offers 签名合入批次 bound to its own queue',
    async () => {
      const wt2Batch = { ...BATCH, batchDigest: '9'.repeat(64), targetHead: '8'.repeat(40) };
      const receipt = { batchId: 'batch-0001', applied: [{ entryId: 'entry-1', mergeId: 'merge-1' }], shadowRef: 'refs/x', targetHeadAfter: 'c'.repeat(40) };
      const h = await openDiff(
        {
          'merge.queue.get': (request) =>
            ok(params(request).targetWorktreeId === 'wt-2' ? { ...queueOf(wt2Batch), queueId: 'queue-2' } : queueOf(BATCH)),
          'merge.queue.apply': twoStage({ mode: 'merge_queue', batchId: 'batch-0001' }, receipt, { reason: 'merge_apply' }),
        },
        'wt-1',
      );
      fireEvent.click(await waitFor(() => within(region('批次合入')).getByRole('button', { name: '签名合入批次' }), LAZY));
      await signView();
      await approveSigning();
      await navigate('diff');
      await waitFor(() => expect(screen.getByText('已签名合入批次（1 项）。')).toBeTruthy(), LAZY);

      await emit(h.gateway, 'run-2', { ...DIFF_SUMMARY, targetWorktreeId: 'wt-2' });
      await waitFor(() => expect(within(region('批次合入')).getByRole('button', { name: '查看合并队列' })).toBeTruthy(), LAZY);
      expect(screen.queryByText('已签名合入批次（1 项）。')).toBeNull();
      fireEvent.click(within(region('批次合入')).getByRole('button', { name: '查看合并队列' }));
      const sign = await waitFor(() => within(region('批次合入')).getByRole('button', { name: '签名合入批次' }), LAZY);
      expect(screen.queryByText('已签名合入批次（1 项）。')).toBeNull();

      fireEvent.click(sign);
      await signView();
      await approveSigning();
      await waitFor(() => expect(h.gateway.requests('merge.queue.apply').filter(isSecondStage)).toHaveLength(2), LAZY);
      const second = h.gateway.requests('merge.queue.apply').filter(isSecondStage).at(-1);
      const { auth, confirm, ...rest } = params(second);
      expect(rest).toEqual({
        queueId: 'queue-2',
        batchId: 'batch-0001',
        expectedBatchDigest: wt2Batch.batchDigest,
        expectedTargetHead: wt2Batch.targetHead,
        expectedTargetState: 'clean',
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/),
      });
      expect(confirm).toMatchObject({ reason: 'merge_apply' });
      expect(auth).toMatchObject({ webauthn: expect.any(Object) });
    },
    FLOW_TIMEOUT,
  );

  it(
    '-32601 on merge.queue.get shows the outdated-desktop text',
    async () => {
      await openDiff({ 'merge.queue.get': () => METHOD_NOT_FOUND });
      await waitFor(() => expect(within(region('批次合入')).getByText('桌面端版本过旧，暂不支持批次合入')).toBeTruthy(), LAZY);
    },
    FLOW_TIMEOUT,
  );
});
