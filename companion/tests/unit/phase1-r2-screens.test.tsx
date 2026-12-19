// M2-P02 Phase 1 R2 屏内回归（jsdom + @testing-library/preact 真渲染；内存网关，零网络 I/O）：
// - MAJOR 1：经认证的撤权（session.closing{DEVICE_REVOKED}）瞬间同步清空各屏模块级状态——MCComposer 的任务说明 /
//   搜索词 / @ 引用、M6Diff 的回滚回执、M8Evidence 的停止结果、M10Settings 的推送开关与吊销确认框、M7Sign 的 4 位确认码
//   与在途签署、M1Pair 的粘贴框与本机名称；同页重新配对后各屏零残留；
// - MAJOR 5：单一在途签署——等待本机确认时底部导航停用，离开签署屏即出现锁定横幅；第二个签署被直接拒绝且不触碰在途流的
//   挑战与进度，返回核对后原签署照常完成；从横幅放弃即释放锁、绝不发第二段；
// - MINOR 2：M9Resume 只把 actorChannel 属于线上枚举、resolvedAt 为安全非负整数、获胜选项为非空字符串的明细视为成功回执；
//   刷新回执只在收件箱刷新兑现后才说「已刷新」，刷新失败显式提示。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLiveSink,
  ensureLiveRuntime,
  liveAuthStore,
  liveSessionGen,
  liveSignStore,
  liveStaleStore,
  REFRESH_FAILED_MESSAGE,
  resetLiveState,
} from '../../src/app/live';
import type { LiveRuntime } from '../../src/app/live-runtime';
import {
  approveSigning as approveLiveSigning,
  beginLivePairing,
  DEFAULT_DEVICE_NAME,
  liveFlowStore,
  livePairStore,
  liveQueryStore,
  PUSH_UNSUBSCRIBE_FAILED_MESSAGE,
  PUSH_UNSUBSCRIBE_TIMEOUT_MS,
  resetLiveUi,
  restartLivePairing,
  runConfirmable,
  runLiveQuery,
  selectRun,
  selfRevokeLive,
  SIGN_BUSY_MESSAGE,
  signingLocked,
  type PushEnvironment,
} from '../../src/app/live-ui';
import { go, routeStore } from '../../src/app/router';
import { resetUiState, signStore, toastStore } from '../../src/app/ui-state';
import type { DecisionStaleDetail } from '../../src/ccp/bindings/DecisionStaleDetail';
import { isWinningStale, M9Resume, STALE_REFRESH_TEXT, staleReceipt } from '../../src/components/screens/M9Resume';
import { toBase64Url } from '../../src/crypto/bytes';
import type { KeyStore } from '../../src/crypto/keys';
import { NoiseHandshake } from '../../src/crypto/noise';
import { CARDS, DEVICE_ID, helloResult, isSecondStage, NOW, RELAY, rpcError, TAILNET } from './support/live-gateway';
import {
  ALT_CONFIRM,
  approveSigning,
  at,
  authOf,
  boot,
  card,
  connected,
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
  type Harness,
} from './support/live-harness';

// ── 事项摘要（InboxEvent.summary） ─────────────────────────────────────────────────

const DECISION = {
  title: '选择缓存策略',
  detail: '两种方案二选一',
  tier: 't1',
  opens: 'decision',
  decisionId: 'dec-1',
  rev: 3,
  // 选项标识取电脑冻结的 DecisionChoiceKind（未知标识在手机上一律丢弃）；中文标题原样展示。
  options: [
    { id: 'adopt_claude', title: '方案 A：内存缓存', recommended: true },
    { id: 'adopt_gemini', title: '方案 B：磁盘缓存', detail: '启动更慢' },
  ],
};
const T2_DECISION = { ...DECISION, tier: 't2' };
const PAYLOAD = { title: '选择缓存策略', choice: 'opt-a' };

const ROLLBACK = {
  title: '已合入：认证模块',
  tier: 't2',
  opens: 'diff',
  mergeId: 'merge-0077',
  postMergeState: 'applied',
};

const RUNNING = {
  title: '沙箱交付：认证模块',
  tier: 't1',
  opens: 'decision',
  taskCardId: 'card-8',
  attempt: 1,
  state: 'running',
  checks: [{ label: '单元测试', ok: true }],
};

const VAPID = `B${'A'.repeat(86)}`;
const PAIRING_ID = 'AAECAwQFBgcICQoLDA0ODw';
const PASTE_LABEL = '或粘贴电脑上显示的配对码';
const NAME_LABEL = '本机名称（显示在电脑的设备列表中）';
const CODE_LABEL = '请输入电脑屏幕上显示的 4 位确认码';
const LOCK_TEXT = '有一项签署等待你核对确认，完成或放弃后才能发起新的签署。';

function offerText(psk: Uint8Array): string {
  return JSON.stringify({ v: 1, id: PAIRING_ID, psk: toBase64Url(psk), candidates: [TAILNET, RELAY], exp: NOW + 60_000 });
}

/** 推送事项 → 收件箱「处理」→ 决策屏（壳已渲染时只切路由）。 */
async function openDecision(h: Harness, summary: Record<string, unknown> = DECISION): Promise<void> {
  await emit(h.gateway, 'run-1', summary);
  if (document.querySelector('.shell-nav')) act(() => go('inbox'));
  else renderApp('inbox');
  await at('inbox');
  fireEvent.click(screen.getByRole('link', { name: `处理：${String(summary.title)}` }));
  await at('decision');
}

function stubPush(): void {
  const subscription = {
    toJSON: () => ({ endpoint: 'https://push.example.com/send/abc', keys: { p256dh: 'BPk-key', auth: 'auth-secret' } }),
    unsubscribe: vi.fn(async () => true),
  };
  let current: typeof subscription | null = null;
  const pushManager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async () => {
      current = subscription;
      return subscription;
    }),
  };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager }) },
  });
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn(async () => 'granted') });
  vi.stubGlobal('PushManager', class FakePushManager {});
}

beforeEach(() => {
  resetEventSeq();
  resetLiveState();
  resetLiveUi();
  resetUiState();
  routeStore.set({ route: 'today' });
  window.location.hash = '';
  // 设置页的构建哈希读取：不发任何真实请求。
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false, json: async () => null })),
  );
});

afterEach(() => {
  cleanup();
  resetLiveState();
  resetLiveUi();
  resetUiState();
  vi.unstubAllGlobals();
  delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
});

// ── MAJOR 1：撤权同步清空各屏模块级状态，同页重新配对零残留 ──────────────────────────────

describe('MAJOR 1: revocation scrubs every screen at once and same-page re-pairing starts clean', () => {
  it(
    'clears MCComposer, M6Diff, M8Evidence and M10Settings module state, the M7Sign code and the M1Pair paste box',
    async () => {
      stubPush();
      const rollback = { mergeId: 'merge-0077', shadowRef: 'refs/kordox/shadow/run-7', files: 3 };
      const h = await boot({
        respond: script({
          'companion.hello': () => ok({ ...helloResult(), vapidPublicKey: VAPID }),
          'inbox.list': listing(card('run-7', 'merge'), card('run-8', 'decide')),
          'merge.rollback': twoStage(rollback),
          'evidence.get': () => ok({ evidenceReport: null }),
          'project.list': () => ok({ projects: [{ projectId: 'demo-api' }] }),
          'project.files.search': () => ok({ paths: ['src/auth/login.ts'], truncated: false }),
          'decision.resolve': twoStage(PAYLOAD, {}, { confirmCode: true }),
        }),
      });

      // ── 上一会话：在每一屏留下模块级状态 ──
      // M6Diff：签名回滚后的回执。
      await emit(h.gateway, 'run-7', { ...ROLLBACK, rollbackUntil: Date.now() + 15 * 60_000 });
      act(() => selectRun('run-7'));
      renderApp('diff');
      await at('diff');
      fireEvent.click(within(region('回滚')).getByRole('button', { name: '签名回滚' }));
      await signView();
      await approveSigning();
      fireEvent.click(screen.getByRole('link', { name: '返回处理页' }));
      await at('diff');
      expect(within(region('回滚')).getByText('已签名回滚。')).toBeTruthy();

      // M8Evidence：已停止本次运行的结果态。
      await emit(h.gateway, 'run-8', RUNNING);
      act(() => selectRun('run-8'));
      await navigate('evidence');
      await waitFor(() => expect(screen.getByText('完整证据包请在电脑上查看。')).toBeTruthy(), LAZY);
      fireEvent.click(within(region('运行控制')).getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(screen.getByText('已停止本次运行。')).toBeTruthy(), LAZY);

      // MCComposer：任务说明、搜索词与 @ 引用。
      await navigate('compose');
      fireEvent.click(await screen.findByRole('button', { name: 'demo-api' }, LAZY));
      fireEvent.input(screen.getByRole('textbox', { name: '任务说明' }), { target: { value: '上一会话的任务说明' } });
      fireEvent.input(screen.getByRole('searchbox', { name: '搜索项目文件' }), { target: { value: 'login' } });
      fireEvent.click(screen.getByRole('button', { name: '＋ @ 引用文件' }));
      fireEvent.click(await screen.findByRole('button', { name: 'src/auth/login.ts' }, LAZY));
      await waitFor(() => expect(screen.getByRole('button', { name: '移除引用 login.ts' })).toBeTruthy());

      // M10Settings：推送已开启，吊销确认框已展开（未确认）。
      await navigate('settings');
      fireEvent.click(screen.getByRole('switch', { name: /推送提醒/ }));
      await waitFor(() => expect(screen.getByText('推送提醒已开启')).toBeTruthy(), LAZY);
      fireEvent.click(screen.getByRole('button', { name: '本机退出并吊销' }));
      expect(screen.getByRole('alertdialog', { name: '确认吊销' })).toBeTruthy();

      // M1Pair：粘贴框里留有一份配对码（含 psk），本机名称已改。
      await navigate('pair');
      fireEvent.input(screen.getByRole('textbox', { name: PASTE_LABEL }), {
        target: { value: offerText(new Uint8Array(32).fill(0x11)) },
      });
      fireEvent.input(screen.getByRole('textbox', { name: NAME_LABEL }), { target: { value: '上一台手机' } });

      // M7Sign：部分 T3 签署等待本机确认，4 位确认码已输入。
      await openDecision(h, T2_DECISION);
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await signView();
      fireEvent.input(screen.getByRole('textbox', { name: CODE_LABEL }), { target: { value: '1234' } });
      expect(signStore.get().code).toBe('1234');
      expect(signingLocked()).toBe(true);

      // ── 经认证的撤权：同步清空（断言之前没有任何 await） ──
      act(() => h.gateway.notify('session.closing', { reason: 'DEVICE_REVOKED' }));
      expect(routeStore.get().route).toBe('pair');
      expect(signStore.get().code).toBe('');
      expect(signingLocked()).toBe(false);
      expect(liveFlowStore.get()).toMatchObject({ submitting: false, awaiting: false });
      expect(livePairStore.get()).toMatchObject({ step: 'scan', sas: null, failure: null });
      const pair = await at('pair');
      expect((within(pair).getByRole('textbox', { name: PASTE_LABEL }) as HTMLTextAreaElement).value).toBe('');
      expect((within(pair).getByRole('textbox', { name: NAME_LABEL }) as HTMLInputElement).value).toBe(DEFAULT_DEVICE_NAME);
      expect(h.gateway.requests('decision.resolve').filter(isSecondStage)).toHaveLength(0);
      // 擦除结算后才重新配对（否则新写入的密钥可能被在途擦除覆盖）。
      await waitFor(async () => expect(await h.keyStore().recordIds()).toEqual([]), LAZY);

      // ── 同页重新配对 ──
      const psk = new Uint8Array(32).fill(0x44);
      h.gateway.armPairing(psk);
      fireEvent.input(screen.getByRole('textbox', { name: PASTE_LABEL }), { target: { value: offerText(psk) } });
      fireEvent.click(screen.getByRole('button', { name: '开始配对' }));
      await waitFor(() => expect(document.querySelector('[aria-label="配对核对码"]')).not.toBeNull(), LAZY);
      fireEvent.click(screen.getByRole('button', { name: '两边一致，继续' }));
      await waitFor(() => expect(screen.getByText('等待电脑确认…')).toBeTruthy(), LAZY);
      act(() => h.gateway.confirmPairing(DEVICE_ID));
      await waitFor(() => expect(livePairStore.get().step).toBe('passkey'), LAZY);
      await connected(h.gateway, 2);
      expect(liveAuthStore.get()).toMatchObject({ paired: true, revoked: false, sealed: false });
      expect(signStore.get().code).toBe('');
      expect(signingLocked()).toBe(false);

      // ── 零残留 ──
      await navigate('compose');
      await screen.findByRole('button', { name: 'demo-api' }, LAZY);
      expect((screen.getByRole('textbox', { name: '任务说明' }) as HTMLTextAreaElement).value).toBe('');
      expect((screen.getByRole('searchbox', { name: '搜索项目文件' }) as HTMLInputElement).value).toBe('');
      expect(screen.queryByRole('button', { name: /^移除引用/ })).toBeNull();

      await navigate('settings');
      expect(screen.getByRole('switch', { name: /推送提醒/ }).getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByText('推送提醒已开启')).toBeNull();
      expect(screen.queryByRole('alertdialog', { name: '确认吊销' })).toBeNull();
      expect(screen.getByRole('button', { name: '本机退出并吊销' })).toBeTruthy();

      await emit(h.gateway, 'run-8', RUNNING);
      act(() => selectRun('run-8'));
      await navigate('evidence');
      await waitFor(() => expect(screen.getByText('完整证据包请在电脑上查看。')).toBeTruthy(), LAZY);
      expect(screen.queryByText('已停止本次运行。')).toBeNull();
      expect(within(region('运行控制')).getByRole('button', { name: ALT_CONFIRM })).toBeTruthy();

      await emit(h.gateway, 'run-7', { ...ROLLBACK, rollbackUntil: Date.now() + 15 * 60_000 });
      act(() => selectRun('run-7'));
      await navigate('diff');
      expect(within(region('回滚')).queryByText('已签名回滚。')).toBeNull();
      expect(within(region('回滚')).getByRole('button', { name: '签名回滚' })).toBeTruthy();
    },
    FLOW_TIMEOUT,
  );
});

// ── MAJOR 5：单一在途签署 ─────────────────────────────────────────────────────────

describe('MAJOR 5: only one signing flow can be in flight', () => {
  async function awaitingSignature(): Promise<Harness> {
    const h = await boot({ respond: script({ 'decision.resolve': twoStage(PAYLOAD) }) });
    await openDecision(h, T2_DECISION);
    fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
    await signView();
    expect(signingLocked()).toBe(true);
    return h;
  }

  const nav = (): HTMLElement => screen.getByRole('navigation', { name: '主导航' });

  it(
    'locks the bottom nav, shows the lock banner off the sign screen, refuses a second flow without touching the pending one, then completes',
    async () => {
      const h = await awaitingSignature();
      const prepared = liveSignStore.get().prepared;
      const flow = liveFlowStore.get();
      expect(prepared).not.toBeNull();
      expect(flow).toMatchObject({ awaiting: true, method: 'decision.resolve', returnTo: 'decision' });

      // 等待本机确认期间底部导航停用：没有任何可点的导航链接。
      expect(within(nav()).queryAllByRole('link')).toHaveLength(0);
      expect(nav().querySelectorAll('[aria-disabled="true"]')).toHaveLength(4);

      // 经路由离开（如外部深链）：顶部锁定横幅，本屏签署入口停用。
      await navigate('decision');
      expect(within(region('签署进行中')).getByText(LOCK_TEXT)).toBeTruthy();
      expect(screen.getByText('正在提交…')).toBeTruthy();
      expect(screen.queryByRole('button', { name: ALT_CONFIRM })).toBeNull();

      // 第二个签署：直接拒绝，不发请求，在途流的挑战与进度原样保留。
      let second: unknown = 'unsettled';
      await act(async () => {
        second = await runConfirmable(
          'decision.resolve',
          { runId: 'run-1', decisionId: 'dec-1', expectedRev: 3, choice: 'adopt_gemini' },
          { title: '另一项签署', returnTo: 'decision' },
        );
      });
      expect(second).toBeNull();
      expect(toastStore.get().message).toBe(SIGN_BUSY_MESSAGE);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);
      expect(liveSignStore.get().prepared).toBe(prepared);
      expect(liveFlowStore.get()).toEqual(flow);
      expect(signingLocked()).toBe(true);

      // 返回核对：原签署照常完成（同一 requestId 的第二段只发一次）。
      fireEvent.click(within(region('签署进行中')).getByRole('link', { name: '返回核对' }));
      await signView();
      expect(screen.queryByRole('region', { name: '签署进行中' })).toBeNull();
      await approveSigning();
      const [first, stageTwo] = h.gateway.requests('decision.resolve');
      expect(h.gateway.requests('decision.resolve')).toHaveLength(2);
      expect(isSecondStage(stageTwo)).toBe(true);
      expect(params(stageTwo).choice).toBe('adopt_claude');
      expect(authOf(stageTwo).requestId).toBe(authOf(first).requestId);
      expect(h.credentials.gets).toHaveLength(1);
      expect(signingLocked()).toBe(false);
      expect(within(nav()).getAllByRole('link')).toHaveLength(4);
    },
    FLOW_TIMEOUT,
  );

  it(
    'abandoning from the lock banner releases the lock and never sends the second stage',
    async () => {
      const h = await awaitingSignature();
      await navigate('inbox');
      fireEvent.click(within(region('签署进行中')).getByRole('button', { name: '放弃本次签署' }));
      await waitFor(() => expect(liveFlowStore.get().outcome).toBe('cancelled'), LAZY);
      expect(signingLocked()).toBe(false);
      expect(screen.queryByRole('region', { name: '签署进行中' })).toBeNull();
      expect(within(nav()).getAllByRole('link')).toHaveLength(4);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);
      expect(h.credentials.gets).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── MINOR 2：M9Resume 回执校验与刷新回执 ────────────────────────────────────────────

const WINNING: DecisionStaleDetail = {
  state: 'resolved',
  currentRev: 4,
  actorChannel: 'desktop',
  actorDeviceId: null,
  actorDeviceName: null,
  actorDeviceRevoked: false,
  actorPath: null,
  resolvedAt: new Date(2026, 0, 2, 9, 41).getTime(),
  choice: 'opt-a',
};

describe('MINOR 2: M9Resume only trusts a fully valid winning stale detail', () => {
  it.each(['desktop', 'companion_direct', 'companion_relay', 'system'] as const)(
    'accepts the wire actorChannel %s',
    (actorChannel) => {
      expect(isWinningStale({ ...WINNING, actorChannel })).toBe(true);
    },
  );

  it.each([
    ['an actorChannel outside the wire enum', { actorChannel: 'carrier_pigeon' }],
    ['a missing actorChannel', { actorChannel: null }],
    ['a negative resolvedAt', { resolvedAt: -1 }],
    ['a fractional resolvedAt', { resolvedAt: 1.5 }],
    ['an unsafe resolvedAt', { resolvedAt: 2 ** 53 }],
    ['a string resolvedAt', { resolvedAt: '2026-01-02T09:41:00Z' }],
    ['a missing resolvedAt', { resolvedAt: null }],
    ['an empty winning choice', { choice: '' }],
    ['a blank winning choice', { choice: '   ' }],
    ['a non-string winning choice', { choice: 1 }],
    ['a missing winning choice', { choice: null }],
    ['a superseded state', { state: 'superseded' }],
  ])('treats %s as a change, never as a success receipt', (_name, patch) => {
    expect(isWinningStale({ ...WINNING, ...patch } as unknown as DecisionStaleDetail)).toBe(false);
  });

  it('never invents a channel label', () => {
    expect(staleReceipt(WINNING)).toBe('已在 电脑 于 09:41 处理');
    expect(staleReceipt({ ...WINNING, actorChannel: 'system', resolvedAt: null })).toBe('已在 系统 处理');
    const unknown = { ...WINNING, actorChannel: 'carrier_pigeon' } as unknown as DecisionStaleDetail;
    expect(staleReceipt(unknown)).toBe('已在 另一端 于 09:41 处理');
  });

  // R3 MINOR #11：刷新失败不再停在「正在刷新」，而是明确提示「刷新未完成」并给出重试入口。
  it.each([
    ['fails', false, REFRESH_FAILED_MESSAGE, '你在手机上的确认未生效，但收件箱刷新未完成，请重新刷新。'],
    ['succeeds', true, '另一端已处理，已刷新为最新状态', '你在手机上的确认未生效，收件箱已全量刷新为最新状态。'],
  ])(
    'a malformed "resolved" detail only reports the change; when the inbox refresh %s the receipt says exactly that',
    async (_outcome, refreshes, toast, status) => {
      // 线上合法（resolvedAt 为 i64，负数可过客户端 64 位整数校验）、语义不合格（渠道越界 + 时刻为负）的明细：
      // 非整数 resolvedAt（如 1.5）会在 ccp/client.ts 的 findUnsafeInteger 处被当作协议违规拒收（CcpClientError），
      // 根本到不了续传屏——该路径由 client.test.ts 与上方 isWinningStale 用例覆盖。
      const malformed = { ...WINNING, actorChannel: 'carrier_pigeon', resolvedAt: -1 };
      let lists = 0;
      const h = await boot({
        respond: script({
          'decision.resolve': () => rpcError('DECISION_STALE', malformed),
          // 第 1 次 = 建连快照，第 2 次 = decision.pending（M3 真实事件类型、集合类）触发的重拉；其后（抢批后的刷新）才按用例失败。
          'inbox.list': () => {
            lists += 1;
            return lists <= 2 || refreshes ? ok({ cards: CARDS, nextCursor: null }) : rpcError('INTERNAL_ERROR');
          },
        }),
      });
      await openDecision(h);
      expect(lists).toBe(2);
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await at('resume');
      const receipt = region('抢批回执');
      expect(receipt.dataset.staleState).toBe('resolved');
      expect(within(receipt).getByText('该事项已变化')).toBeTruthy();
      expect(within(receipt).queryByText('这项已经处理好了')).toBeNull();
      expect(receipt.textContent).not.toContain('carrier_pigeon');

      await waitFor(() => expect(toastStore.get().message).toBe(toast), LAZY);
      expect(lists).toBeGreaterThanOrEqual(3);
      expect(liveStaleStore.get().refreshed).toBe(refreshes);
      await waitFor(() => expect(within(region('抢批回执')).getByRole('status').textContent).toBe(status), LAZY);
      const note = within(region('抢批回执')).getByRole('status');
      expect(note.dataset.refreshed).toBe(String(refreshes));
      expect(note.dataset.refreshFailed).toBe(String(!refreshes));
      expect(within(region('抢批回执')).queryByRole('button', { name: '重新刷新收件箱' }) === null).toBe(refreshes);
    },
    FLOW_TIMEOUT,
  );
});

// ══ Phase 1 R3：并发 / 竞态收口 ═══════════════════════════════════════════════════════

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 只供界面层使用的最小运行时替身（复位时会调用 stop()）。 */
async function fakeRuntime(extra: Partial<LiveRuntime> = {}): Promise<LiveRuntime> {
  const runtime = { stop: () => undefined, ...extra } as unknown as LiveRuntime;
  await ensureLiveRuntime({ load: async () => ({ createLiveRuntime: () => runtime }) });
  return runtime;
}

// ── MAJOR 2：resetLiveUi() 同步递增会话代次 ─────────────────────────────────────────

describe('R3 MAJOR 2: resetLiveUi() advances the session generation', () => {
  it('a query resolving or rejecting after resetLiveUi() never refills the cleared store', async () => {
    await fakeRuntime();
    const before = liveSessionGen();

    const resolving = deferred<string>();
    const first = runLiveQuery('r3.resolve', () => resolving.promise);
    expect(liveQueryStore.get()['r3.resolve']).toEqual({ status: 'loading' });
    resetLiveUi();
    expect(liveSessionGen()).toBe(before + 1);
    expect(liveQueryStore.get()).toEqual({});
    resolving.resolve('stale result from before the reset');
    expect(await first).toBeNull();
    expect(liveQueryStore.get()).toEqual({});

    const rejecting = deferred<string>();
    const second = runLiveQuery('r3.reject', () => rejecting.promise);
    resetLiveUi();
    expect(liveSessionGen()).toBe(before + 2);
    rejecting.reject(new Error('late failure from before the reset'));
    expect(await second).toBeNull();
    expect(liveQueryStore.get()).toEqual({});
  });
});

// ── MAJOR 3：配对等待签名密钥期间重新开始 ───────────────────────────────────────────

describe('R3 MAJOR 3: restarting while the pairing waits for the signing key leaves no handshake behind', () => {
  it(
    'aborts the in-flight pairing through its signal: no handshake object, link closed, progress stays idle',
    async () => {
      const h = await boot();
      const store = h.keyStore();
      const signing = deferred<void>();
      const getKey = store.getOrCreateSigningKey.bind(store);
      let asked = 0;
      (store as { getOrCreateSigningKey: KeyStore['getOrCreateSigningKey'] }).getOrCreateSigningKey = async () => {
        asked += 1;
        await signing.promise;
        return getKey();
      };
      const write = vi.spyOn(NoiseHandshake.prototype, 'writeMessage');
      const psk = new Uint8Array(32).fill(0x55);
      h.gateway.armPairing(psk);
      const linksBefore = h.links.length;

      const begun = beginLivePairing(offerText(psk), '新手机');
      await waitFor(() => expect(asked).toBe(1), LAZY);
      expect(livePairStore.get().step).toBe('connecting');
      restartLivePairing();
      expect(h.links[linksBefore].closed).toBe(true);

      signing.resolve();
      await begun;
      expect(write).not.toHaveBeenCalled();
      expect(h.gateway.pairingHash()).toBeNull();
      expect(livePairStore.get()).toMatchObject({ step: 'scan', sas: null, failure: null });
      // 正常会话不受影响。
      expect(h.links).toHaveLength(linksBefore + 1);
    },
    FLOW_TIMEOUT,
  );
});

// ── MAJOR 4：自吊销等待浏览器推送退订 ───────────────────────────────────────────────

describe('R3 MAJOR 4: selfRevokeLive() settles the browser push unsubscribe before it returns', () => {
  function pushEnvironment(unsubscribe: () => Promise<boolean>) {
    const subscription = { toJSON: () => ({}), unsubscribe: vi.fn(unsubscribe) };
    const env: PushEnvironment = {
      ready: async () => ({ pushManager: { getSubscription: async () => subscription, subscribe: async () => subscription } }),
      permission: async () => 'granted',
    };
    return { env, subscription };
  }

  it(
    'resolves true only after both the committed key wipe and the unsubscribe have finished',
    async () => {
      const h = await boot();
      const gate = deferred<boolean>();
      const { env, subscription } = pushEnvironment(() => gate.promise);
      let settled = false;
      const revoking = selfRevokeLive(env).then((ok) => {
        settled = true;
        return ok;
      });
      await waitFor(async () => expect(await h.keyStore().recordIds()).toEqual([]), LAZY);
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      expect(h.gateway.requests('device.self_revoke')).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      gate.resolve(true);
      expect(await revoking).toBe(true);
    },
    FLOW_TIMEOUT,
  );

  it(
    `an unsubscribe that does not finish within ${PUSH_UNSUBSCRIBE_TIMEOUT_MS} ms is reported, never awaited forever`,
    async () => {
      await boot();
      const { env } = pushEnvironment(() => new Promise<boolean>(() => undefined));
      const started = Date.now();
      expect(await selfRevokeLive(env)).toBe(false);
      expect(Date.now() - started).toBeGreaterThanOrEqual(PUSH_UNSUBSCRIBE_TIMEOUT_MS - 50);
      expect(toastStore.get().message).toBe(PUSH_UNSUBSCRIBE_FAILED_MESSAGE);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a browser that refuses the unsubscribe is reported as well',
    async () => {
      await boot();
      const { env } = pushEnvironment(async () => false);
      expect(await selfRevokeLive(env)).toBe(false);
      expect(toastStore.get().message).toBe(PUSH_UNSUBSCRIBE_FAILED_MESSAGE);
    },
    FLOW_TIMEOUT,
  );
});

// ── MINOR #5：approveSigning() 防重入 ─────────────────────────────────────────────

describe('R3 MINOR #5: approveSigning() is not re-entrant', () => {
  it(
    'repeated approvals while the passkey assertion is in flight neither prompt again nor interrupt the first',
    async () => {
      const h = await boot({ respond: script({ 'decision.resolve': twoStage(PAYLOAD) }) });
      await openDecision(h, T2_DECISION);
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await signView();
      await act(async () => {
        await Promise.all([approveLiveSigning(), approveLiveSigning(), approveLiveSigning()]);
      });
      await waitFor(() => expect(liveFlowStore.get().outcome).toBe('done'), LAZY);
      expect(h.credentials.gets).toHaveLength(1);
      expect(h.gateway.requests('decision.resolve').filter(isSecondStage)).toHaveLength(1);
      expect(signingLocked()).toBe(false);
    },
    FLOW_TIMEOUT,
  );
});

// ── MINOR #11：抢批回执的刷新绑定具体回执 ───────────────────────────────────────────

describe('R3 MINOR #11: the stale-receipt refresh is bound to its own receipt', () => {
  it('an older refresh never marks a newer receipt; a failure stops "refreshing" and offers a retry for the same receipt', async () => {
    const refreshes: { resolve(): void; reject(error: unknown): void }[] = [];
    await fakeRuntime({
      refreshInbox: () =>
        new Promise<void>((resolve, reject) => {
          refreshes.push({ resolve, reject });
        }),
    });
    liveAuthStore.update((state) => ({ ...state, paired: true }));
    const sink = createLiveSink();
    const malformed = { ...WINNING, actorChannel: 'carrier_pigeon', resolvedAt: -1 } as unknown as DecisionStaleDetail;
    render(<M9Resume />);
    act(() => sink.errorAction({ kind: 'stale-receipt', detail: malformed }));
    const firstToken = liveStaleStore.get().token;
    act(() => sink.errorAction({ kind: 'stale-receipt', detail: { ...malformed, currentRev: 5 } }));
    expect(liveStaleStore.get().token).toBeGreaterThan(firstToken);
    expect(refreshes).toHaveLength(2);
    const note = (): HTMLElement => within(region('抢批回执')).getByRole('status');

    // 上一张回执的刷新此刻才成功：新回执仍是「正在刷新」，绝不被标为已刷新。
    await act(async () => {
      refreshes[0].resolve();
    });
    expect(liveStaleStore.get()).toMatchObject({ refreshed: false, failed: false });
    expect(note().textContent).toBe(STALE_REFRESH_TEXT.pending);
    expect(within(region('抢批回执')).getByText('当前版本 5')).toBeTruthy();

    // 新回执自己的刷新失败：复位「正在刷新」，明确提示并给出重试。
    await act(async () => {
      refreshes[1].reject(new Error('inbox refresh failed'));
    });
    await waitFor(() => expect(note().dataset.refreshFailed).toBe('true'));
    expect(note().textContent).toBe(STALE_REFRESH_TEXT.failed);
    expect(note().dataset.refreshed).toBe('false');
    await waitFor(() => expect(toastStore.get().message).toBe(REFRESH_FAILED_MESSAGE));

    // 重试同样只写回这一张回执。
    fireEvent.click(screen.getByRole('button', { name: '重新刷新收件箱' }));
    expect(refreshes).toHaveLength(3);
    await waitFor(() => expect(note().textContent).toBe(STALE_REFRESH_TEXT.pending));
    await act(async () => {
      refreshes[2].resolve();
    });
    await waitFor(() => expect(note().dataset.refreshed).toBe('true'));
    expect(note().textContent).toBe(STALE_REFRESH_TEXT.done);
    expect(screen.queryByRole('button', { name: '重新刷新收件箱' })).toBeNull();
  });
});
