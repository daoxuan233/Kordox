// live 模式十二屏集成（Stage 1B-3；jsdom + @testing-library/preact 真渲染，零网络 I/O）：
// 运行时经 startLive 注入 support/live-gateway.ts 的内存网关（Noise IK / XXpsk3 响应方、网关同口径的
// CONFIRMATION_REQUIRED、navigator.credentials 替身），应用壳按路由表懒加载各屏。覆盖：
// - live 激活：清空演示收件箱、真实路径胶囊、计数 / 焦点卡 / 徽标取 inbox.list + inbox.event；未配对保持演示态（Y-3）；
// - M1Pair：粘贴配对码 → XXpsk3 → 两端 SAS 一致 → 电脑确认 → 会话票据 + IK 连上 → 注册 ES256 Passkey；核对码不一致即中止；
// - M0Today / M2Inbox：实时事件推进，「去拍板」/「处理」选定 runId 跳转；需回电脑卡片零操作；
// - M3 / M4 / M5 / M6 / MC → M7Sign：第一段 CONFIRMATION_REQUIRED → 本地核验后的只读视图逐字段展示（confirm.summary
//   还原载荷、params.normalized、摘要指纹）→ > 50 条路径经 merge.preview 分页还原并分页展示 → Passkey（UP + UV）断言
//   放行第二段（同一 requestId、confirm{reason, digest}、部分 T3 确认码）；取消 / 内容变化 / 摘要不符一律不发（或不重发）第二段；
// - 错态：DECISION_STALE → 续传屏回执；ROLLBACK_TARGET_DRIFTED / SHADOW_MISSING / RollbackWindowClosed → 横幅；回滚窗口已过；
// - M8Evidence：evidence.get + T1 run.stop（RUN_STATE_STALE）；M9Resume：gap 全量刷新与续传统计；
// - M10Settings：WebPush 订阅 → push.register / 注销；device.self_revoke 与 DEVICE_REVOKED（session.closing / RPC）即刻擦除清零。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_INBOX_EVENTS } from '../../src/app/demo';
import { inboxEventSummary } from '../../src/app/inbox';
import {
  CLIENT_VERSION,
  liveAuthStore,
  liveConnectionStore,
  liveDeviceStore,
  livePushKeyStore,
  liveRuntime,
  liveSignStore,
  liveStaleStore,
  REVOKED_MESSAGE,
  resetLiveState,
  startLive,
} from '../../src/app/live';
import * as liveRuntimeModule from '../../src/app/live-runtime';
import {
  liveDraftStore,
  liveFlowStore,
  livePairStore,
  liveQueryStore,
  liveSelectionStore,
  resetLiveUi,
  selectRun,
} from '../../src/app/live-ui';
import { go, routeStore, ROUTES, type RouteId } from '../../src/app/router';
import { inboxFeedStore, resetUiState, toastStore } from '../../src/app/ui-state';
import { confirmGateDigestOf } from '../../src/ccp/digest';
import { DESKTOP_ONLY_MESSAGE } from '../../src/ccp/errors';
import { AppShell } from '../../src/components/AppShell';
import { toBase64Url, toHex } from '../../src/crypto/bytes';
import type { KeyStore } from '../../src/crypto/keys';
import { formatSas, sasCode } from '../../src/crypto/sas';
import { FakeClock } from '../../src/transport/fake-transport';
import {
  CARDS,
  confirmationRequired,
  CRED_ID,
  DEVICE_ID,
  fakeCredentials,
  helloResult,
  isSecondStage,
  keyStoreFactory,
  liveGateway,
  NONCE,
  NOW,
  provisionedStore,
  random,
  RELAY,
  RP_ID,
  rpcError,
  TAILNET,
  type FakeCredentials,
  type GatewayRequest,
  type LiveGateway,
  type Responder,
} from './support/live-gateway';
import { emit as emitInboxEvent, resetEventSeq } from './support/live-harness';

const LAZY = { timeout: 5000 };
const ALT_CONFIRM = '无法滑动？改用按钮确认';
const FLOW_TIMEOUT = 20_000;

// ── 网关脚本 ──────────────────────────────────────────────────────────────────────

type Handler = (request: GatewayRequest) => Record<string, unknown> | undefined;

function script(handlers: Readonly<Record<string, Handler>>): Responder {
  return (request) => handlers[request.method]?.(request);
}

const ok = (result: unknown = {}): Record<string, unknown> => ({ result });

/** 第一段要求确认（网关同口径构造），第二段返回 result。 */
function twoStage(
  payload: unknown,
  result: unknown = {},
  options: Parameters<typeof confirmationRequired>[2] = {},
): Handler {
  return (request) => (isSecondStage(request) ? ok(result) : confirmationRequired(request, payload, options));
}

function card(runId: string, segment: 'decide' | 'merge' | 'pc_only', externalApprovalOnly = false) {
  return { runId, segment, queuedBehind: 0, externalApprovalOnly };
}

/** inbox.list 快照：缺省三张卡片之外再加若干（只有快照里的 runId 才能被选中处理）。 */
function listing(...extra: readonly ReturnType<typeof card>[]): Handler {
  return () => ok({ cards: [...CARDS, ...extra], nextCursor: null });
}

const params = (request: GatewayRequest | undefined): Record<string, unknown> => request?.params ?? {};
const authOf = (request: GatewayRequest | undefined): Record<string, unknown> =>
  (params(request).auth as Record<string, unknown> | undefined) ?? {};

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

const PATHS = Array.from({ length: 60 }, (_, n) => `src/out-${String(n).padStart(3, '0')}.ts`);

function previewPage(request: GatewayRequest): Record<string, unknown> {
  const second = request.params.cursor === 'files-2';
  return ok({
    outputsDigest: 'a'.repeat(64),
    targetHead: 'b'.repeat(40),
    targetState: 'clean',
    files: (second ? PATHS.slice(30) : PATHS.slice(0, 30)).map((path) => ({ path, inScope: true })),
    nextCursor: second ? null : 'files-2',
  });
}

// ── 装配 ─────────────────────────────────────────────────────────────────────────

interface Harness {
  readonly gateway: LiveGateway;
  readonly credentials: FakeCredentials;
  readonly outcome: Awaited<ReturnType<typeof startLive>>;
  /** 运行时实际使用的 KeyStore（IndexedDB 擦除断言）。 */
  keyStore(): KeyStore;
}

async function connected(gateway: LiveGateway): Promise<void> {
  await waitFor(() => {
    expect(liveConnectionStore.get().phase).toBe('connected');
    expect(gateway.requests('companion.paths').length).toBeGreaterThan(0);
  }, LAZY);
}

/** startLive：已配对（缺省）时等到 hello → inbox.list → inbox.subscribe → companion.paths 全部完成。 */
async function boot(options: { readonly paired?: boolean; readonly respond?: Responder } = {}): Promise<Harness> {
  const gateway = liveGateway();
  gateway.respond = options.respond;
  const stores = options.paired === false ? keyStoreFactory() : await provisionedStore(gateway.keys);
  const credentials = fakeCredentials();
  let opened: KeyStore | null = null;
  const outcome = await startLive({
    load: async () => liveRuntimeModule,
    rpId: RP_ID,
    openKeyStore: async () => {
      opened = await stores.open();
      return opened;
    },
    dialer: gateway.dialer,
    clock: new FakeClock(NOW),
    now: () => NOW,
    random,
    credentials: credentials.api,
  });
  if (options.paired !== false) await connected(gateway);
  return {
    gateway,
    credentials,
    outcome,
    keyStore: () => {
      if (!opened) throw new Error('key store was never opened');
      return opened;
    },
  };
}

/**
 * 网关推送一条 inbox.event 并等到收件箱游标推进到它（support/live-harness.ts 同口径）：事件类型取 M3 十类之一——
 * 缺省按摘要推断（kindFor），未识别类型在界面上一律只读兜底；集合类事件触发的 inbox.list 重拉一并等它落定。
 */
function emit(gateway: LiveGateway, runId: string, summary: Record<string, unknown>, kind?: string): Promise<number> {
  return emitInboxEvent(gateway, runId, summary, kind);
}

function renderApp(route: RouteId) {
  act(() => go(route));
  return render(<AppShell />);
}

async function at(route: RouteId): Promise<HTMLElement> {
  const selector = `[data-screen="${route}"]`;
  await waitFor(() => expect(document.querySelector(selector)).not.toBeNull(), LAZY);
  return document.querySelector(selector) as HTMLElement;
}

function navigate(route: RouteId): Promise<HTMLElement> {
  act(() => go(route));
  return at(route);
}

function region(name: string): HTMLElement {
  return screen.getByRole('region', { name });
}

function field(root: HTMLElement, name: string): HTMLElement {
  const el = root.querySelector(`[data-field="${name}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing field ${name}`);
  return el;
}

/** 所见即所签屏：等到只读视图就绪。 */
async function signView(): Promise<HTMLElement> {
  await at('sign');
  await waitFor(() => expect(screen.getByRole('region', { name: '待签事项' })).toBeTruthy(), LAZY);
  return region('待签事项');
}

/** 滑动确认（以显式按钮代替拖动）→ Passkey 断言 → 第二段。 */
async function approveSigning(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
  await waitFor(() => expect(liveFlowStore.get().outcome).toBe('done'), LAZY);
  await waitFor(() => expect(screen.getByText('签名已提交')).toBeTruthy(), LAZY);
}

function challengeBytes(options: CredentialRequestOptions | undefined): Uint8Array {
  const raw = options?.publicKey?.challenge;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (raw && ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  throw new Error('assertion request carries no challenge');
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
  delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
});

// ── live 激活 / Y-3 ───────────────────────────────────────────────────────────────

describe('live activation', () => {
  it('without a session ticket keeps every data screen in demo mode (Y-3) while pairing goes live', async () => {
    const h = await boot({ paired: false });
    expect(h.outcome).toBe('unpaired');
    expect(h.gateway.sessions).toHaveLength(0);
    expect(liveConnectionStore.get().phase).toBe('unpaired');
    expect(inboxFeedStore.get().mode).toBe('demo');

    const { container } = renderApp('today');
    await at('today');
    expect(screen.getByRole('button', { name: /点按切换路径（演示）$/ })).toBeTruthy();
    expect(container.querySelector('[data-live-phase]')).toBeNull();

    await navigate('pair');
    expect(screen.getByRole('button', { name: '开始配对' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '模拟扫到二维码' })).toBeNull();
  });

  it(
    'clears the demo inbox, shows the real path chip and follows live events from M0Today',
    async () => {
      const h = await boot();
      expect(inboxFeedStore.get()).toMatchObject({ mode: 'live', cards: CARDS, events: [], afterSeq: 0 });
      expect(params(h.gateway.requests('companion.hello')[0])).toMatchObject({ afterSeq: 0, clientVersion: CLIENT_VERSION });
      expect(params(h.gateway.requests('inbox.subscribe')[0])).toEqual({ afterSeq: 0 });

      const { container } = renderApp('today');
      await at('today');
      const chip = screen.getByRole('button', { name: '当前连接：Tailnet 直连，点按查看路径链路' });
      expect(container.querySelector('[data-live-phase="connected"] [data-path="tailnet"]')).not.toBeNull();
      for (const event of DEMO_INBOX_EVENTS) expect(container.textContent).not.toContain(inboxEventSummary(event).title);
      expect(screen.getByRole('link', { name: '待拍板 1 项' })).toBeTruthy();
      expect(screen.getByRole('link', { name: '待合入 1 项' })).toBeTruthy();
      expect(screen.getByRole('link', { name: '需回电脑 1 项' })).toBeTruthy();
      expect(container.querySelector('.shell-nav .badge')?.textContent).toBe('2');
      expect(within(region('焦点待拍板')).getByText('有新的事项待你处理')).toBeTruthy();

      await emit(h.gateway, 'run-1', DECISION);
      await waitFor(() => expect(within(region('焦点待拍板')).getByText('选择缓存策略')).toBeTruthy(), LAZY);
      expect(within(region('连接状态')).getByText('已同步到第 1 条事件')).toBeTruthy();

      fireEvent.click(screen.getByRole('link', { name: '去拍板' }));
      await at('decision');
      expect(liveSelectionStore.get().runId).toBe('run-1');
      expect(screen.getByRole('radiogroup', { name: '决策选项' })).toBeTruthy();

      fireEvent.click(chip);
      await at('settings');
      const candidates = screen.getByRole('list', { name: '候选路径' });
      expect(within(candidates).getByText(TAILNET.url)).toBeTruthy();
      expect(candidates.querySelector('[data-transport="wss"]')).not.toBeNull();
    },
    FLOW_TIMEOUT,
  );

  it(
    'lazily mounts all twelve screens in live mode without any demo control',
    async () => {
      const h = await boot({ respond: script({ 'project.list': () => ok({ projects: [{ projectId: 'demo-api' }] }) }) });
      await emit(h.gateway, 'run-1', DECISION);
      act(() => selectRun('run-1'));
      const { container } = renderApp('today');
      for (const { id, title } of ROUTES) {
        await navigate(id);
        expect(container.querySelectorAll('[data-screen]')).toHaveLength(1);
        expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(title);
        expect(screen.getByRole('button', { name: /^当前连接：Tailnet 直连/ })).toBeTruthy();
        expect(container.textContent).not.toContain('演示');
      }
    },
    FLOW_TIMEOUT,
  );
});

// ── M1Pair ───────────────────────────────────────────────────────────────────────

const PAIRING_ID = 'AAECAwQFBgcICQoLDA0ODw';

function offerText(psk: Uint8Array): string {
  return JSON.stringify({ v: 1, id: PAIRING_ID, psk: toBase64Url(psk), candidates: [TAILNET, RELAY], exp: NOW + 60_000 });
}

async function startPairing(h: Harness): Promise<HTMLElement> {
  const psk = new Uint8Array(32).fill(0x33);
  h.gateway.armPairing(psk);
  renderApp('pair');
  await at('pair');
  fireEvent.input(screen.getByRole('textbox', { name: '或粘贴电脑上显示的配对码' }), { target: { value: offerText(psk) } });
  fireEvent.click(screen.getByRole('button', { name: '开始配对' }));
  await waitFor(() => expect(document.querySelector('[aria-label="配对核对码"]')).not.toBeNull(), LAZY);
  return document.querySelector('[aria-label="配对核对码"]') as HTMLElement;
}

describe('M1Pair: XXpsk3 pairing', () => {
  it(
    'shows the same SAS as the computer, connects after confirmation and registers an ES256 passkey',
    async () => {
      const h = await boot({ paired: false });
      const sas = await startPairing(h);
      const hash = h.gateway.pairingHash();
      expect(hash).not.toBeNull();
      expect(sas.textContent).toBe(formatSas(sasCode(hash as Uint8Array)));
      expect(await h.keyStore().loadSessionTicket()).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: '两边一致，继续' }));
      await waitFor(() => expect(screen.getByText('等待电脑确认…')).toBeTruthy(), LAZY);
      act(() => h.gateway.confirmPairing(DEVICE_ID));

      await waitFor(() => expect(livePairStore.get().step).toBe('passkey'), LAZY);
      await connected(h.gateway);
      expect(liveAuthStore.get()).toMatchObject({ paired: true, deviceId: DEVICE_ID, revoked: false });
      expect(inboxFeedStore.get()).toMatchObject({ mode: 'live', cards: CARDS });
      expect(await h.keyStore().loadSessionTicket()).toMatchObject({
        deviceId: DEVICE_ID,
        gatewayStatic: toBase64Url(h.gateway.keys.publicKey),
      });

      const register = screen.getByRole('button', { name: '注册 Passkey' });
      await waitFor(() => expect((register as HTMLButtonElement).disabled).toBe(false), LAZY);
      fireEvent.click(register);
      await waitFor(() => expect(screen.getByText('已注册 Passkey，本设备最高可审批 T3（部分）。')).toBeTruthy(), LAZY);

      expect(h.credentials.created).toHaveLength(1);
      const created = h.credentials.created[0].publicKey;
      expect(created?.pubKeyCredParams).toEqual([{ type: 'public-key', alg: -7 }]);
      expect(created?.authenticatorSelection?.userVerification).toBe('required');
      expect(created?.rp.id).toBe(RP_ID);
      const [registration] = h.gateway.requests('device.webauthn_register');
      expect(params(registration)).toMatchObject({ credId: toBase64Url(CRED_ID), alg: -7, transports: ['internal'] });
      expect(authOf(registration).sig).toEqual(expect.any(String));
      expect(await h.keyStore().loadWebAuthnCredential()).toEqual({ credId: toBase64Url(CRED_ID), rpId: RP_ID });
      expect(liveAuthStore.get().webauthnRegistered).toBe(true);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a SAS mismatch aborts the pairing and stores no session secret',
    async () => {
      const h = await boot({ paired: false });
      await startPairing(h);
      fireEvent.click(screen.getByRole('button', { name: '号码不一致，中止配对' }));
      await waitFor(() => expect(document.querySelector('[data-pair-failure="mismatch"]')).not.toBeNull(), LAZY);
      expect(screen.getByText('核对码不一致，配对已中止')).toBeTruthy();
      expect(await h.keyStore().recordIds()).toEqual(['device-signing']);
      expect(liveAuthStore.get().paired).toBe(false);
      expect(h.gateway.sessions).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── M2Inbox ──────────────────────────────────────────────────────────────────────

describe('M2Inbox', () => {
  it(
    'lists live cards, keeps desktop-only cards action-free and opens the selected run',
    async () => {
      const h = await boot();
      // 待合入须带工作树或任务卡标识才给「处理」（R2：处理字段不完整即只读）。
      await emit(h.gateway, 'run-2', { title: '认证模块待合入', tier: 't2', opens: 'diff', rev: 7, worktreeId: 'wt-2' });
      const { container } = renderApp('inbox');
      await at('inbox');
      expect(container.querySelectorAll('.inbox-list > li')).toHaveLength(3);
      expect(screen.getByText('版本 7')).toBeTruthy();
      expect(screen.getByText('另有 1 项排队')).toBeTruthy();
      expect(screen.getByText('已同步到第 1 条事件')).toBeTruthy();

      const desktop = container.querySelector('[data-run="run-3"]') as HTMLElement;
      expect(desktop.dataset.desktopOnly).toBe('true');
      expect(within(desktop).queryAllByRole('link')).toHaveLength(0);
      expect(within(desktop).queryAllByRole('button')).toHaveLength(0);
      expect(within(desktop).getByText(DESKTOP_ONLY_MESSAGE)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: '需回电脑 1' }));
      await waitFor(() => expect(container.querySelectorAll('.inbox-list > li')).toHaveLength(1));
      fireEvent.click(screen.getByRole('button', { name: '全部 3' }));
      await waitFor(() => expect(container.querySelectorAll('.inbox-list > li')).toHaveLength(3));

      // merge.ready 属集合类事件，推送时已重拉过一次快照：手动刷新在此之上恰好再拉一次。
      const lists = h.gateway.requests('inbox.list').length;
      fireEvent.click(screen.getByRole('button', { name: '刷新收件箱' }));
      await waitFor(() => expect(h.gateway.requests('inbox.list')).toHaveLength(lists + 1), LAZY);

      fireEvent.click(screen.getByRole('link', { name: '处理：认证模块待合入' }));
      await at('diff');
      expect(liveSelectionStore.get().runId).toBe('run-2');
      expect(region('合入预览').dataset.run).toBe('run-2');
    },
    FLOW_TIMEOUT,
  );
});

// ── M3Decision / M9Resume ────────────────────────────────────────────────────────

async function openDecision(h: Harness, summary: Record<string, unknown> = DECISION): Promise<void> {
  await emit(h.gateway, 'run-1', summary);
  renderApp('inbox');
  await at('inbox');
  fireEvent.click(screen.getByRole('link', { name: `处理：${String(summary.title)}` }));
  await at('decision');
}

describe('M3Decision', () => {
  it(
    'a T1 slide submits decision.resolve with the chosen option and trimmed note',
    async () => {
      const h = await boot();
      await openDecision(h);
      const group = screen.getByRole('radiogroup', { name: '决策选项' });
      expect(within(group).getByRole('radio', { name: /方案 A/ }).getAttribute('aria-checked')).toBe('true');
      fireEvent.click(within(group).getByRole('radio', { name: /方案 B/ }));
      fireEvent.input(screen.getByRole('textbox', { name: /批注/ }), { target: { value: '  先观察一周  ' } });
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));

      await waitFor(() => expect(screen.getByText('已提交：方案 B：磁盘缓存')).toBeTruthy(), LAZY);
      const requests = h.gateway.requests('decision.resolve');
      expect(requests).toHaveLength(1);
      const { auth, ...rest } = params(requests[0]);
      expect(rest).toEqual({ runId: 'run-1', decisionId: 'dec-1', expectedRev: 3, choice: 'adopt_gemini', note: '先观察一周' });
      expect(auth).toMatchObject({ requestId: expect.any(String), sig: expect.any(String) });
      expect(liveFlowStore.get().outcome).toBe('done');
      expect(toastStore.get().message).toBe('已提交决策：方案 B：磁盘缓存');
    },
    FLOW_TIMEOUT,
  );

  const resolvedAt = new Date(2026, 0, 2, 9, 41).getTime();
  it.each([
    [
      'a winning desktop resolution shows the success receipt',
      {
        state: 'resolved',
        currentRev: 4,
        actorChannel: 'desktop',
        actorDeviceId: null,
        actorDeviceName: null,
        actorDeviceRevoked: false,
        actorPath: 'desktop',
        resolvedAt,
        choice: 'opt-a',
      },
      ['这项已经处理好了', '已在 电脑 于 09:41 处理'],
    ],
    [
      'a superseded decision only reports the change',
      {
        state: 'superseded',
        currentRev: 4,
        actorChannel: null,
        actorDeviceId: null,
        actorDeviceName: null,
        actorDeviceRevoked: false,
        actorPath: null,
        resolvedAt: null,
        choice: null,
      },
      ['该事项已变化', '当前版本 4'],
    ],
  ])(
    'DECISION_STALE: %s on M9Resume and refreshes the inbox',
    async (_name, detail, texts) => {
      const h = await boot({ respond: script({ 'decision.resolve': () => rpcError('DECISION_STALE', detail) }) });
      await openDecision(h);
      const lists = h.gateway.requests('inbox.list').length;
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));

      await at('resume');
      const receipt = region('抢批回执');
      expect(receipt.dataset.staleState).toBe(detail.state);
      for (const text of texts) expect(within(receipt).getByText(text)).toBeTruthy();
      expect(liveStaleStore.get().detail).toEqual(detail);
      await waitFor(() => expect(h.gateway.requests('inbox.list')).toHaveLength(lists + 1), LAZY);
      // 「已刷新」只在收到刷新后的收件箱结果之后才提示（Phase 1 R2），回执随之标记已刷新。
      await waitFor(() => expect(toastStore.get().message).toBe('另一端已处理，已刷新为最新状态'), LAZY);
      expect(liveStaleStore.get().refreshed).toBe(true);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);

      await navigate('decision');
      expect(document.querySelector('[data-flow-outcome="failed"]')?.textContent).toBe('另一端已处理该事项，已刷新为最新状态');
    },
    FLOW_TIMEOUT,
  );
});

// ── M7Sign 护栏（取消 / 内容变化 / 摘要不符） ──────────────────────────────────────────

describe('M7Sign guards', () => {
  const T2_DECISION = { ...DECISION, tier: 't2' };
  const PAYLOAD = { title: '选择缓存策略', choice: 'opt-a' };

  it(
    'cancelling on the sign screen never sends the second stage',
    async () => {
      const h = await boot({ respond: script({ 'decision.resolve': twoStage(PAYLOAD) }) });
      await openDecision(h, T2_DECISION);
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await signView();
      fireEvent.click(screen.getByRole('button', { name: '放弃本次签署' }));
      await waitFor(() => expect(screen.getByText('已取消签名')).toBeTruthy(), LAZY);
      expect(liveFlowStore.get()).toMatchObject({ outcome: 'cancelled', message: '已取消签名，未提交任何操作' });
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);
      expect(h.credentials.gets).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a second CONFIRMATION_REQUIRED is reported as changed and never re-signed automatically',
    async () => {
      const h = await boot({
        respond: script({ 'decision.resolve': (request) => confirmationRequired(request, PAYLOAD) }),
      });
      await openDecision(h, T2_DECISION);
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await signView();
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(liveFlowStore.get().outcome).toBe('changed'), LAZY);
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('内容已变化，请重新核对'), LAZY);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(2);
      expect(isSecondStage(h.gateway.requests('decision.resolve')[1])).toBe(true);
      expect(h.credentials.gets).toHaveLength(1);

      fireEvent.click(screen.getByRole('button', { name: '重新发起并核对' }));
      await waitFor(() => expect(h.gateway.requests('decision.resolve')).toHaveLength(3), LAZY);
      expect(isSecondStage(h.gateway.requests('decision.resolve')[2])).toBe(false);
      await signView();
      expect(h.credentials.gets).toHaveLength(1);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a confirm digest that does not match the summary is refused before any passkey prompt',
    async () => {
      const h = await boot({
        respond: script({
          'decision.resolve': (request) => {
            const shown = confirmationRequired(request, PAYLOAD) as { error: { data: { detail: { confirm: { summary: unknown } } } } };
            shown.error.data.detail.confirm.summary = { title: '另一件事', choice: 'opt-b' };
            return shown;
          },
        }),
      });
      await openDecision(h, T2_DECISION);
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(liveFlowStore.get().outcome).toBe('refused'), LAZY);
      await waitFor(
        () =>
          expect(document.querySelector('[data-flow-outcome="refused"]')?.textContent).toBe(
            '摘要不一致：本机重算结果与电脑不符，已拒绝签名',
          ),
        LAZY,
      );
      expect(routeStore.get().route).toBe('decision');
      expect(liveSignStore.get()).toMatchObject({ phase: 'refused', code: 'DIGEST_MISMATCH' });
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);
      expect(h.credentials.gets).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── M4Fuse ───────────────────────────────────────────────────────────────────────

describe('M4Fuse', () => {
  const FUSE = {
    title: '预算即将耗尽',
    tier: 't2',
    opens: 'budget',
    decisionId: 'dec-5',
    rev: 2,
    consumedTokens: 90_000,
    maxTokens: 100_000,
    checks: [
      { label: '单元测试', ok: true },
      { label: '类型检查', ok: false },
    ],
    remaining: '类型检查未通过',
    options: [
      { id: 'accept_current', title: '采纳当前产出' },
      { id: 'raise_budget', title: '追加预算' },
    ],
  };
  const FUSE_PAYLOAD = { title: '追加预算', project: 'demo-api', newMaxTokens: 150_000 };

  it(
    'raising the budget goes through M7Sign: verified summary / params, ES256 assertion, second stage',
    async () => {
      const h = await boot({
        respond: script({ 'inbox.list': listing(card('run-5', 'decide')), 'decision.resolve': twoStage(FUSE_PAYLOAD) }),
      });
      await emit(h.gateway, 'run-5', FUSE);
      renderApp('inbox');
      await at('inbox');
      fireEvent.click(screen.getByRole('link', { name: '处理：预算即将耗尽' }));
      await at('budget');
      expect(screen.getByText('Token 用量：已用 90,000 / 100,000')).toBeTruthy();
      expect(screen.getByText('Token 用量：已用 90,000 / 100,000（90%）')).toBeTruthy();
      expect(screen.getByText('剩余卡点：类型检查未通过')).toBeTruthy();
      const slider = screen.getByRole('slider', { name: '新的预算上限' }) as HTMLInputElement;
      expect([slider.min, slider.max, slider.value]).toEqual(['110000', '200000', '110000']);
      fireEvent.input(slider, { target: { value: '150000' } });
      await waitFor(() => expect(screen.getByText('150,000 / 封顶 200,000')).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: '追加预算并签名' }));

      const pending = await signView();
      expect(pending.dataset.liveSign).toBe('decision.resolve');
      expect(within(pending).getByRole('heading', { level: 2 }).textContent).toBe('追加预算');
      expect(field(pending, 'title').querySelector('dd')?.textContent).toBe('追加预算');
      expect(field(pending, 'newMaxTokens').querySelector('dd')?.textContent).toBe('150,000');
      const normalized = region('规范化参数');
      expect(field(normalized, 'choice').querySelector('dd')?.textContent).toBe('raise_budget');
      expect(field(normalized, 'expectedRev').querySelector('dd')?.textContent).toBe('2');
      expect(normalized.querySelector('[data-field="auth"]')).toBeNull();
      expect(within(normalized).getByText('预算 150,000 · 本设备封顶 200,000 · 未超出封顶')).toBeTruthy();
      const prepared = liveSignStore.get().prepared;
      expect(prepared).not.toBeNull();
      const digest = confirmGateDigestOf('tier_gate', 't2', FUSE_PAYLOAD);
      const local = region('本机核对');
      expect(within(local).getByText(digest.slice(0, 12))).toBeTruthy();
      expect(within(local).getByText(toHex(prepared?.challenge ?? new Uint8Array(0)).slice(0, 12))).toBeTruthy();

      await approveSigning();
      const [first, second] = h.gateway.requests('decision.resolve');
      expect(params(first)).toMatchObject({ runId: 'run-5', decisionId: 'dec-5', expectedRev: 2, choice: 'raise_budget', newMaxTokens: 150_000 });
      expect(params(first).confirm).toBeUndefined();
      expect(params(second).confirm).toEqual({ reason: 'tier_gate', digest });
      expect(authOf(second).requestId).toBe(authOf(first).requestId);
      expect(authOf(second).webauthn).toMatchObject({ credId: toBase64Url(CRED_ID), nonce: NONCE });
      expect(h.credentials.gets).toHaveLength(1);
      const request = h.credentials.gets[0].publicKey;
      expect(request?.rpId).toBe(RP_ID);
      expect(request?.userVerification).toBe('required');
      expect(toHex(challengeBytes(h.credentials.gets[0]))).toBe(toHex(prepared?.challenge ?? new Uint8Array(0)));

      fireEvent.click(screen.getByRole('link', { name: '返回处理页' }));
      await at('budget');
      expect(screen.getByText('追加预算已签名提交')).toBeTruthy();
    },
    FLOW_TIMEOUT,
  );
});

// ── M5RedLine ────────────────────────────────────────────────────────────────────

describe('M5RedLine', () => {
  const REDLINE = {
    title: '远端构建重试',
    tier: 't3',
    opens: 'boundary',
    decisionId: 'dec-6',
    rev: 1,
    remoteJobId: 'job-9',
    priorSummaryDigest: 'ab'.repeat(32),
    priorJob: { title: '夜间构建 #41', node: 'build-02', state: 'failed', lastStep: 'link' },
    options: [{ id: 'retry_step', title: '重试' }],
  };
  const REDLINE_PAYLOAD = { title: '远端任务重试', node: 'build-02', remoteJobId: 'job-9' };

  it(
    'external-approval items render no action; the retry needs the prior summary, a T3 code and a passkey',
    async () => {
      const h = await boot({
        respond: script({
          'inbox.list': () => ok({ cards: [card('run-6', 'decide'), card('run-3', 'pc_only', true)], nextCursor: null }),
          'decision.resolve': twoStage(REDLINE_PAYLOAD, {}, { confirmCode: true }),
        }),
      });
      act(() => selectRun('run-3'));
      renderApp('boundary');
      const external = await at('boundary');
      const guard = external.querySelector('[data-external-approval="true"]') as HTMLElement;
      expect(guard.dataset.run).toBe('run-3');
      expect(external.querySelectorAll('button')).toHaveLength(0);
      expect(within(guard).getByText(DESKTOP_ONLY_MESSAGE)).toBeTruthy();

      await emit(h.gateway, 'run-6', REDLINE);
      await navigate('inbox');
      fireEvent.click(screen.getByRole('link', { name: '处理：远端构建重试' }));
      await at('boundary');
      const confirm = screen.getByRole('button', { name: '确认重试并签名' }) as HTMLButtonElement;
      const check = screen.getByRole('checkbox', { name: /我已核对旧任务状态/ }) as HTMLInputElement;
      expect(confirm.disabled).toBe(true);
      expect(check.disabled).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '展开旧任务摘要' }));
      await waitFor(() => expect(screen.getByText('夜间构建 #41')).toBeTruthy());
      expect(screen.getByText('build-02')).toBeTruthy();
      expect(screen.getByText('ab'.repeat(6))).toBeTruthy();
      fireEvent.click(screen.getByRole('checkbox', { name: /我已核对旧任务状态/ }));
      await waitFor(() => expect((screen.getByRole('button', { name: '确认重试并签名' }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: '确认重试并签名' }));

      const pending = await signView();
      expect(liveSignStore.get().prepared?.tier).toBe('t3');
      expect(field(pending, 'remoteJobId').textContent).toContain('job-9');
      const alt = screen.getByRole('button', { name: ALT_CONFIRM }) as HTMLButtonElement;
      expect(alt.disabled).toBe(true);
      fireEvent.input(screen.getByRole('textbox', { name: '请输入电脑屏幕上显示的 4 位确认码' }), { target: { value: '12a34' } });
      await waitFor(() => expect((screen.getByRole('button', { name: ALT_CONFIRM }) as HTMLButtonElement).disabled).toBe(false));
      await approveSigning();

      const [first, second] = h.gateway.requests('decision.resolve');
      expect(params(first)).toMatchObject({
        runId: 'run-6',
        decisionId: 'dec-6',
        expectedRev: 1,
        choice: 'retry_step',
        ackPriorRemoteJob: { remoteJobId: 'job-9', priorSummaryDigest: 'ab'.repeat(32) },
      });
      expect(params(second).confirm).toEqual({
        reason: 'tier_gate',
        digest: confirmGateDigestOf('tier_gate', 't3', REDLINE_PAYLOAD),
      });
      expect(authOf(second).confirmCode).toBe('1234');
      expect(authOf(second).webauthn).toMatchObject({ nonce: NONCE });

      fireEvent.click(screen.getByRole('link', { name: '返回处理页' }));
      await at('boundary');
      expect(screen.getByText('已签名派发新的尝试。')).toBeTruthy();
    },
    FLOW_TIMEOUT,
  );
});

// ── M6Diff ───────────────────────────────────────────────────────────────────────

describe('M6Diff', () => {
  it(
    'merges through M7Sign with merge.preview pagination restoring 60 full paths across two pages',
    async () => {
      const payload = { mode: 'merge', paths: PATHS, resolvedAttempt: 2, shadowRef: 'refs/kordox/shadow/run-2' };
      const h = await boot({
        respond: script({
          'merge.preview': previewPage,
          'merge.apply': twoStage(payload, { mergeId: 'merge-0042' }, { reason: 'merge_apply' }),
        }),
      });
      await emit(h.gateway, 'run-2', { title: '认证模块待合入', tier: 't2', opens: 'diff', taskCardId: 'card-2', attempt: 2 });
      renderApp('inbox');
      await at('inbox');
      fireEvent.click(screen.getByRole('link', { name: '处理：认证模块待合入' }));
      await at('diff');
      await waitFor(() => expect(screen.getByText('共 60 个文件，全部在写入范围内')).toBeTruthy(), LAZY);
      expect(within(screen.getByRole('list', { name: '改动文件' })).getAllByRole('listitem')).toHaveLength(50);
      expect(screen.getByText('另有 10 个文件，签名前会逐条展示并核验完整清单。')).toBeTruthy();
      expect(within(region('合入预览')).getByText('a'.repeat(12))).toBeTruthy();
      expect(h.gateway.requests('merge.preview').map((request) => params(request))).toEqual([
        { runId: 'run-2', taskCardId: 'card-2', attempt: 2 },
        { runId: 'run-2', taskCardId: 'card-2', attempt: 2, cursor: 'files-2' },
      ]);

      fireEvent.click(screen.getByRole('button', { name: '签名合入' }));
      const pending = await signView();
      const first = h.gateway.requests('merge.apply')[0];
      expect(params(first)).toMatchObject({
        runId: 'run-2',
        taskCardId: 'card-2',
        attempt: 2,
        expectedOutputsDigest: 'a'.repeat(64),
        expectedTargetHead: 'b'.repeat(40),
        expectedTargetState: 'clean',
        approvedOutOfScopePaths: [],
        allowRemerge: false,
      });
      expect(params(first).idempotencyKey).toMatch(/^[0-9a-f]{32}$/);
      // 截断视图（> 50 条）经 merge.preview 第二轮分页拉齐后才核验通过。
      const cursors = h.gateway.requests('merge.preview').filter((request) => params(request).cursor === 'files-2');
      expect(cursors.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(liveSignStore.get().prepared?.summary)).toContain('pathsDigest');
      expect(liveSignStore.get().prepared?.payload).toEqual(payload);

      const paths = field(pending, 'paths');
      expect(within(paths).getByText('第 1 / 2 页（共 60 条）')).toBeTruthy();
      expect(within(paths).getAllByRole('listitem')).toHaveLength(50);
      expect(field(pending, 'resolvedAttempt').querySelector('dd')?.textContent).toBe('2');
      expect(field(pending, 'shadowRef').querySelector('dd')?.textContent).toBe('refs/kordox/shadow/run-2');
      fireEvent.click(within(paths).getByRole('button', { name: '下一页' }));
      await waitFor(() => expect(within(field(region('待签事项'), 'paths')).getByText('第 2 / 2 页（共 60 条）')).toBeTruthy());
      const second = field(region('待签事项'), 'paths');
      expect(within(second).getAllByRole('listitem')).toHaveLength(10);
      expect(within(second).getByText('src/out-059.ts')).toBeTruthy();
      expect(second.querySelector('ol')?.getAttribute('start')).toBe('51');

      await approveSigning();
      const [stageOne, stageTwo] = h.gateway.requests('merge.apply');
      expect(params(stageTwo).idempotencyKey).toBe(params(stageOne).idempotencyKey);
      expect(params(stageTwo).confirm).toEqual({
        reason: 'merge_apply',
        digest: confirmGateDigestOf('merge_apply', 't2', payload),
      });
      expect(authOf(stageTwo).requestId).toBe(authOf(stageOne).requestId);
      fireEvent.click(screen.getByRole('link', { name: '返回处理页' }));
      await at('diff');
      await waitFor(() => expect(within(region('合入')).getByText('已合入（合入记录 merge-0042）')).toBeTruthy(), LAZY);
    },
    FLOW_TIMEOUT,
  );

  // M6Diff 的合入草稿按 runId 保存在模块级 store 中：每个回滚用例使用各自的 runId，互不沾染。
  const ROLLBACK = {
    title: '已合入：认证模块',
    tier: 't2',
    opens: 'diff',
    mergeId: 'merge-0077',
    postMergeState: 'applied',
  };

  it(
    'rolls back a fresh merge through M7Sign',
    async () => {
      const payload = { mergeId: 'merge-0077', shadowRef: 'refs/kordox/shadow/run-7', files: 3 };
      const h = await boot({
        respond: script({ 'inbox.list': listing(card('run-7', 'merge')), 'merge.rollback': twoStage(payload) }),
      });
      await emit(h.gateway, 'run-7', { ...ROLLBACK, rollbackUntil: Date.now() + 15 * 60_000 });
      act(() => selectRun('run-7'));
      renderApp('diff');
      await at('diff');
      const rollbackCard = region('回滚');
      expect(rollbackCard.dataset.merge).toBe('merge-0077');
      expect(rollbackCard.querySelector('[aria-label="回滚倒计时"]')?.textContent).toMatch(/^可回滚至 \d\d:\d\d$/);
      fireEvent.click(within(rollbackCard).getByRole('button', { name: '签名回滚' }));
      await signView();
      await approveSigning();
      const [first, second] = h.gateway.requests('merge.rollback');
      expect(params(first)).toMatchObject({ mergeId: 'merge-0077', expectedPostMergeState: 'applied' });
      expect(params(second).idempotencyKey).toBe(params(first).idempotencyKey);
      expect(authOf(second).webauthn).toMatchObject({ nonce: NONCE });
      fireEvent.click(screen.getByRole('link', { name: '返回处理页' }));
      await at('diff');
      expect(within(region('回滚')).getByText('已签名回滚。')).toBeTruthy();
    },
    FLOW_TIMEOUT,
  );

  it.each([
    [
      'ROLLBACK_TARGET_DRIFTED',
      'run-71',
      rpcError('ROLLBACK_TARGET_DRIFTED', { driftedPaths: ['src/a.ts', 'src/b.ts'] }),
      `回滚目标已变化（2 个文件），手机不可强制回滚。${DESKTOP_ONLY_MESSAGE}`,
    ],
    [
      'SHADOW_MISSING',
      'run-72',
      rpcError('SHADOW_MISSING', { shadowRef: 'refs/kordox/shadow/run-72' }),
      `合入前快照缺失，手机无法回滚。${DESKTOP_ONLY_MESSAGE}`,
    ],
    [
      'GUARD_FORBIDDEN{RollbackWindowClosed}',
      'run-73',
      rpcError('GUARD_FORBIDDEN', { reason: 'RollbackWindowClosed' }),
      DESKTOP_ONLY_MESSAGE,
    ],
  ])(
    'a rollback refused with %s stays on M6Diff with the exact banner and no signing',
    async (_code, runId, response, message) => {
      const h = await boot({
        respond: script({ 'inbox.list': listing(card(runId, 'merge')), 'merge.rollback': () => response }),
      });
      await emit(h.gateway, runId, { ...ROLLBACK, rollbackUntil: Date.now() + 15 * 60_000 });
      act(() => selectRun(runId));
      renderApp('diff');
      await at('diff');
      fireEvent.click(within(region('回滚')).getByRole('button', { name: '签名回滚' }));
      await waitFor(() => expect(document.querySelector('[data-flow-outcome="failed"]')?.textContent).toBe(message), LAZY);
      expect(routeStore.get().route).toBe('diff');
      expect(toastStore.get().message).toBe(DESKTOP_ONLY_MESSAGE);
      expect(h.gateway.requests('merge.rollback')).toHaveLength(1);
      expect(h.credentials.gets).toHaveLength(0);
      expect(within(region('回滚')).getByRole('button', { name: '签名回滚' })).toBeTruthy();
    },
    FLOW_TIMEOUT,
  );

  it(
    'a closed rollback window or an interrupted merge offers no rollback on the phone',
    async () => {
      const h = await boot({ respond: script({ 'inbox.list': listing(card('run-74', 'merge')) }) });
      await emit(h.gateway, 'run-74', { ...ROLLBACK, rollbackUntil: Date.now() - 1_000 });
      act(() => selectRun('run-74'));
      renderApp('diff');
      await at('diff');
      expect(within(region('回滚')).getByText(`已超过 15 分钟回滚窗口。${DESKTOP_ONLY_MESSAGE}`)).toBeTruthy();
      expect(within(region('回滚')).queryByRole('button')).toBeNull();

      await emit(h.gateway, 'run-74', { ...ROLLBACK, mergeState: 'interrupted_applying' });
      await waitFor(() => expect(within(region('回滚')).getByText('合入中断的记录只能在电脑上恢复，手机不提供回滚。')).toBeTruthy());
      expect(within(region('回滚')).queryByRole('button')).toBeNull();
      expect(h.gateway.requests('merge.rollback')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── M8Evidence ───────────────────────────────────────────────────────────────────

describe('M8Evidence', () => {
  const RUNNING = {
    title: '沙箱交付：认证模块',
    tier: 't1',
    opens: 'decision',
    taskCardId: 'card-8',
    attempt: 1,
    state: 'running',
    checks: [{ label: '单元测试', ok: true }],
  };

  it(
    'reads evidence.get for the selected run and stops it with a T1 run.stop',
    async () => {
      const h = await boot({
        respond: script({ 'inbox.list': listing(card('run-8', 'decide')), 'evidence.get': () => ok({ evidenceReport: null }) }),
      });
      await emit(h.gateway, 'run-8', RUNNING);
      act(() => selectRun('run-8'));
      const { container } = renderApp('evidence');
      await at('evidence');
      await waitFor(() => expect(screen.getByText('完整证据包请在电脑上查看。')).toBeTruthy(), LAZY);
      expect(params(h.gateway.requests('evidence.get')[0])).toEqual({ runId: 'run-8', taskCardId: 'card-8', attempt: 1 });
      expect(screen.getByText('全部通过')).toBeTruthy();
      for (const grey of container.querySelectorAll('[data-grey="true"]')) expect(grey.textContent).not.toMatch(/\d/);

      fireEvent.click(within(region('运行控制')).getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(screen.getByText('已停止本次运行。')).toBeTruthy(), LAZY);
      const [stop] = h.gateway.requests('run.stop');
      const { auth, ...rest } = params(stop);
      expect(rest).toEqual({ runId: 'run-8', expectedState: 'running' });
      expect(auth).toMatchObject({ sig: expect.any(String) });
      expect(toastStore.get().message).toBe('已停止本次运行');
    },
    FLOW_TIMEOUT,
  );

  it(
    'RUN_STATE_STALE on run.stop shows the IX-3 text and refreshes the inbox',
    async () => {
      const h = await boot({
        respond: script({
          'inbox.list': listing(card('run-9', 'decide')),
          'evidence.get': () => ok({ evidenceReport: null }),
          'run.stop': () => rpcError('RUN_STATE_STALE', { state: 'completed', updatedAt: NOW }),
        }),
      });
      await emit(h.gateway, 'run-9', { ...RUNNING, taskCardId: 'card-9' });
      act(() => selectRun('run-9'));
      renderApp('evidence');
      await at('evidence');
      const lists = h.gateway.requests('inbox.list').length;
      fireEvent.click(within(region('运行控制')).getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(
        () => expect(within(region('运行控制')).getByRole('alert').textContent).toBe('运行状态已变化，已刷新为最新状态'),
        LAZY,
      );
      await waitFor(() => expect(h.gateway.requests('inbox.list')).toHaveLength(lists + 1), LAZY);
    },
    FLOW_TIMEOUT,
  );
});

// ── M9Resume ─────────────────────────────────────────────────────────────────────

describe('M9Resume', () => {
  it(
    'reports a gap full refresh and the events replayed since the resume cursor',
    async () => {
      const h = await boot({ respond: script({ 'companion.hello': () => ok({ ...helloResult(), gap: true }) }) });
      await waitFor(() => expect(h.gateway.requests('inbox.list').length).toBeGreaterThanOrEqual(1), LAZY);
      expect(inboxFeedStore.get().gap).toBe(true);
      // 只更新已知运行摘要的进度类事件（verify.result 不在 RELIST_KINDS 中）：不重拉快照，断档标记保持。
      await emit(h.gateway, 'run-1', { title: '第一条' }, 'verify.result');
      await emit(h.gateway, 'run-2', { title: '第二条' }, 'verify.result');
      renderApp('resume');
      await at('resume');
      const resume = region('断线续传');
      expect(within(resume).getByText('从第 0 条之后续传，已补齐 2 条。')).toBeTruthy();
      expect(within(resume).getByText('事件游标出现断档，已全量刷新收件箱（3 项）。')).toBeTruthy();
      expect(resume.textContent).toContain('#1 第一条');
      expect(resume.textContent).toContain('#2 第二条');
      expect(within(region('切换网络')).getByText('当前路径：Tailnet 直连 · 已切换 0 次 · 事件序号 2')).toBeTruthy();
      expect(within(region('抢批回执')).getByText('暂无被另一端抢先处理的事项。')).toBeTruthy();

      await navigate('today');
      expect(screen.getByText('事件游标出现断档，已全量刷新收件箱。')).toBeTruthy();
    },
    FLOW_TIMEOUT,
  );
});

// ── MCComposer ───────────────────────────────────────────────────────────────────

describe('MCComposer', () => {
  it(
    'dispatches a sandbox task through M7Sign with authorised projects and @ refs from file search',
    async () => {
      const payload = {
        mode: 'sandbox_write',
        projectId: 'demo-api',
        prompt: '修复登录超时',
        refs: ['src/auth/login.ts'],
        maxBudgetTokens: 200_000,
      };
      const h = await boot({
        respond: script({
          'project.list': () => ok({ projects: [{ projectId: 'demo-api' }, { projectId: 'not-granted' }] }),
          'project.files.search': () => ok({ paths: ['src/auth/login.ts', 'src/auth/token.ts'], truncated: false }),
          'orch.start': twoStage(payload, { runId: 'run-new', seats: [] }),
        }),
      });
      renderApp('compose');
      await at('compose');
      const project = await screen.findByRole('button', { name: 'demo-api' }, LAZY);
      expect(screen.queryByRole('button', { name: 'not-granted' })).toBeNull();
      fireEvent.click(project);
      await waitFor(() => expect(screen.getByRole('button', { name: 'demo-api' }).getAttribute('aria-pressed')).toBe('true'));
      fireEvent.input(screen.getByRole('textbox', { name: '任务说明' }), { target: { value: '修复登录超时' } });
      fireEvent.input(screen.getByRole('searchbox', { name: '搜索项目文件' }), { target: { value: 'login' } });
      fireEvent.click(screen.getByRole('button', { name: '＋ @ 引用文件' }));
      fireEvent.click(await screen.findByRole('button', { name: 'src/auth/login.ts' }, LAZY));
      await waitFor(() => expect(screen.getByRole('button', { name: '移除引用 login.ts' })).toBeTruthy());
      expect(params(h.gateway.requests('project.files.search')[0])).toEqual({ projectId: 'demo-api', query: 'login', limit: 20 });
      expect(screen.getByText('200,000 / 封顶 200,000')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: '生物识别签名并下发' }));
      const pending = await signView();
      expect(pending.dataset.liveSign).toBe('orch.start');
      expect(within(pending).getByRole('heading', { level: 2 }).textContent).toBe('下发：沙箱交付');
      expect(field(pending, 'prompt').querySelector('dd')?.textContent).toBe('修复登录超时');
      expect(within(region('规范化参数')).getByText('预算 200,000 · 本设备封顶 200,000 · 未超出封顶')).toBeTruthy();
      const [first] = h.gateway.requests('orch.start');
      const { auth: _auth, ...rest } = params(first);
      expect(rest).toEqual({
        mode: 'sandbox_write',
        projectId: 'demo-api',
        sessionId: null,
        templateId: null,
        prompt: '修复登录超时',
        refs: ['src/auth/login.ts'],
        maxBudgetTokens: 200_000,
      });

      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(routeStore.get().route).toBe('today'), LAZY);
      expect(toastStore.get().message).toBe('已下发「沙箱交付」，电脑开始处理');
      const second = h.gateway.requests('orch.start')[1];
      expect(params(second).confirm).toEqual({ reason: 'tier_gate', digest: confirmGateDigestOf('tier_gate', 't2', payload) });
      expect(authOf(second).webauthn).toMatchObject({ credId: toBase64Url(CRED_ID) });
    },
    FLOW_TIMEOUT,
  );
});

// ── M10Settings：WebPush 与撤权 ────────────────────────────────────────────────────

const VAPID = `B${'A'.repeat(86)}`;

function stubPush() {
  const subscription = {
    toJSON: () => ({ endpoint: 'https://push.example.com/send/abc', keys: { p256dh: 'BPk-key', auth: 'auth-secret' } }),
    unsubscribe: vi.fn(async () => true),
  };
  let current: typeof subscription | null = null;
  const pushManager = {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async (_options: { userVisibleOnly: boolean; applicationServerKey: ArrayBuffer }) => {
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
  return { pushManager, subscription };
}

/** 撤权前先留下 live 屏级状态：选中事项、决策草稿与 evidence.get 查询结果。 */
async function seedSessionUi(h: Harness): Promise<void> {
  await emit(h.gateway, 'run-1', { ...DECISION, taskCardId: 'card-1' });
  act(() => selectRun('run-1'));
  renderApp('decision');
  await at('decision');
  fireEvent.click(screen.getByRole('radio', { name: /方案 B/ }));
  await waitFor(() => expect(liveDraftStore.get()).toHaveProperty('decision:run-1'));
  await navigate('evidence');
  await waitFor(() => expect(liveQueryStore.get()['evidence.get']).toMatchObject({ status: 'ready' }), LAZY);
}

async function expectWiped(h: Harness): Promise<void> {
  await waitFor(() => expect(routeStore.get().route).toBe('pair'), LAZY);
  expect(liveAuthStore.get()).toMatchObject({ paired: false, revoked: true, deviceId: null, webauthnRegistered: false });
  expect(liveConnectionStore.get().phase).toBe('revoked');
  expect(liveDeviceStore.get()).toBeNull();
  expect(livePushKeyStore.get()).toBeNull();
  expect(liveSignStore.get()).toMatchObject({ phase: 'idle', prepared: null });
  expect(inboxFeedStore.get()).toEqual({ mode: 'live', cards: [], events: [], afterSeq: 0, gap: false });
  expect(liveSelectionStore.get().runId).toBeNull();
  expect(liveDraftStore.get()).toEqual({});
  expect(Object.values(liveQueryStore.get()).filter((query) => query.status === 'ready')).toEqual([]);
  expect(liveRuntime()).toBeNull();
  expect(toastStore.get().message).toBe(REVOKED_MESSAGE);
  await waitFor(async () => expect(await h.keyStore().recordIds()).toEqual([]), LAZY);
  await at('pair');
  expect(screen.getByRole('button', { name: '开始配对' })).toBeTruthy();
}

describe('M10Settings', () => {
  it(
    'enables WebPush with the computer key (push.register) and disables it again',
    async () => {
      const push = stubPush();
      const h = await boot({ respond: script({ 'companion.hello': () => ok({ ...helloResult(), vapidPublicKey: VAPID }) }) });
      expect(livePushKeyStore.get()).toBe(VAPID);
      renderApp('settings');
      await at('settings');
      const session = region('会话与路径');
      expect(within(session).getByText('已注册')).toBeTruthy();
      // 「本机」（hello.device.displayName）与「设备标识」（会话票据 deviceId）在样例中同为 demo-phone-1。
      expect(within(session).getAllByText(DEVICE_ID)).toHaveLength(2);
      expect(session.querySelector('[data-path="tailnet"]')).not.toBeNull();

      const toggle = screen.getByRole('switch', { name: /推送提醒/ });
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      fireEvent.click(toggle);
      await waitFor(() => expect(screen.getByText('推送提醒已开启')).toBeTruthy(), LAZY);
      expect(screen.getByRole('switch', { name: /推送提醒/ }).getAttribute('aria-checked')).toBe('true');
      expect(push.pushManager.subscribe).toHaveBeenCalledTimes(1);
      const [options] = push.pushManager.subscribe.mock.calls[0];
      expect(options.userVisibleOnly).toBe(true);
      expect(new Uint8Array(options.applicationServerKey)).toHaveLength(65);
      expect(new Uint8Array(options.applicationServerKey)[0]).toBe(0x04);
      const [register] = h.gateway.requests('push.register');
      expect(params(register).subscription).toEqual({
        endpoint: 'https://push.example.com/send/abc',
        keys: { p256dh: 'BPk-key', auth: 'auth-secret' },
      });
      expect(authOf(register).sig).toEqual(expect.any(String));

      fireEvent.click(screen.getByRole('switch', { name: /推送提醒/ }));
      await waitFor(() => expect(screen.getByText('推送提醒已关闭')).toBeTruthy(), LAZY);
      expect(params(h.gateway.requests('push.register')[1]).subscription).toBeNull();
      expect(push.subscription.unsubscribe).toHaveBeenCalledTimes(1);
    },
    FLOW_TIMEOUT,
  );

  it(
    'device.self_revoke wipes the keys and every live store, then returns to pairing',
    async () => {
      const h = await boot({ respond: script({ 'evidence.get': () => ok({ evidenceReport: null }) }) });
      await seedSessionUi(h);
      await navigate('settings');
      fireEvent.click(screen.getByRole('button', { name: '本机退出并吊销' }));
      const dialog = screen.getByRole('alertdialog', { name: '确认吊销' });
      fireEvent.click(within(dialog).getByRole('button', { name: '确认吊销' }));
      await expectWiped(h);
      const [revoke] = h.gateway.requests('device.self_revoke');
      const { auth, ...rest } = params(revoke);
      expect(rest).toEqual({});
      expect(auth).toMatchObject({ sig: expect.any(String) });
    },
    FLOW_TIMEOUT,
  );

  it.each([
    [
      'an authenticated session.closing{DEVICE_REVOKED}',
      async (h: Harness) => {
        act(() => h.gateway.notify('session.closing', { reason: 'DEVICE_REVOKED' }));
      },
    ],
    [
      'an RPC DEVICE_REVOKED',
      async (h: Harness) => {
        h.gateway.respond = script({ 'inbox.list': () => rpcError('DEVICE_REVOKED', { revokedAt: NOW }) });
        await navigate('today');
        fireEvent.click(screen.getByRole('button', { name: '刷新收件箱' }));
      },
    ],
  ])(
    'DEVICE_REVOKED via %s wipes the keys and clears every live store at once',
    async (_source, trigger) => {
      const h = await boot({ respond: script({ 'evidence.get': () => ok({ evidenceReport: null }) }) });
      await seedSessionUi(h);
      await trigger(h);
      await expectWiped(h);
      expect(h.gateway.requests('device.self_revoke')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );
});
