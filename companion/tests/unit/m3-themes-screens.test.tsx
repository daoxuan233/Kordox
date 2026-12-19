// M3-P01 · 收件箱十类主题与只读兜底的屏内回归（jsdom + @testing-library/preact 真渲染；内存网关，零网络 I/O）：
// - 十类主题：live 收件箱逐张卡片给出主题徽标（形状符号 + 文字）与状态说明；只有主题允许的去向给「处理」，仅供查看的
//   主题给「查看」；换席说明绝不直出账号 / 主机名；device.updated（不属于任何运行、也不指向具体设备）在今天屏只给中性的
//   策略变化说明，本机能否下发以 hello.device 为准；
// - 只读兜底：未识别 event.kind、未知决策类型、摘要异常（非对象 / 数组 / 越界 / type 不一致）、整项指向弱隔离运行、决策
//   字段不完整（选项全是未知标识 / 版本非整数 / 缺选项列表）——收件箱零入口零按钮，五个处理屏零提交控件，运行时的两段式 /
//   签名 / 合入预览入口零调用、网关零写请求；
// - R2 · 没有 inbox.list 卡片的运行的推送（换席 / 预算预警 / 验证结果）：收件箱与今天屏的「实时动态」只读呈现，零入口零控件；
// - R2 · 签署目标复核：所见即所签屏等待确认期间，推送 / 快照刷新使该事项转为只读（已处理、摘要异常、弱隔离、需回电脑、
//   退场）即作废挑战——不弹 Passkey、不发第二段；绕过运行层通知直接改写快照时，approveSigning() 自身在取断言之前与放行
//   第二段之前的复核同样拦下；
// - 弱隔离运行（R-03 / P-06）：选项只作为「仅限电脑」条目展示，点按 / 键盘操作它都不触发任何 decision.resolve
//   （spy 断言 0 次）；绕过界面直接调用 runConfirmable 也在取锁与发出任何请求之前被拒；
// - unlimited_this_run（Z-4）：只有电脑冻结的选项列表包含它、事项允许在手机上提交且本设备具备 T2 能力（已注册 Passkey、
//   档位上限 ≥ T2）时才渲染；熔断屏与决策屏同一判定；提交只带 {runId, decisionId, expectedRev, choice}，不附带超限维度、
//   上限、批注或任何补造字段；
// - 网关投影口径的选项（title 与 id 相同）在决策屏换成自然中文，提交的仍是冻结的选项标识（tests/e2e/ac3.spec.ts 同口径）；
// - R3 · 发送前复核：Passkey 断言已放行第二段、第二段的设备签名（KeyStore.sign）挂起期间事项转为只读（已处理 / 弱隔离 /
//   摘要异常 / 需回电脑 / 退场）→ 签名完成后运行时发送闸拦下第二段，网关零个第二段请求帧，界面以「事项状态已变化」干净结束；
// - R3 · merge.ready：网关口径 {type, runId} → 收件箱「查看」、差异屏只读（零提交控件、零预览、零写请求）；带任务卡 / 工作树 →
//  「处理」（预览、签名合入、丢弃工作树）；
// - R3 · 熔断屏按预算维度呈现：成本维度只给成本 / 成本未知（整屏零 Token 用量、零 Token 百分比），旧版 Token 字段明确标注；
// - R3 · 360px：真实样式表挂进 jsdom，渲染后的收件箱 / 决策 / 熔断屏中凡单行元素都受容器约束，容器可收缩换行。
// - R4 · 作废闩：设备签名（KeyStore.sign）挂起期间事项先转为只读 / 需回电脑 / 弱隔离 / 已处理 / 退场，随后又被推送恢复为
//   可处理——签名完成后第二段仍被拦下（网关零个第二段请求帧），本次签署以「事项状态已变化」干净结束；
// - R4 · 按操作复核：已批准的 merge.apply 在推送去掉 / 换掉任务卡（工作树仍在、主题仍保留合入动作面）后——挑战待确认即作废、
//   设备签名在途则由发送闸拦下，零个第二段帧；worktree.discard 只认自己的工作树（去掉任务卡不影响，换掉工作树即作废）；
// - R4 · 差异屏：推送去掉任务卡（工作树仍在）后旧预览与「签名合入」随缺少任务卡的说明立即消失，丢弃工作树照常。
// - R5 · 签批收尾：会话代次变化（断线重连 / 以会话票据恢复，不经 resetLiveFlow）后，挑战待确认（上下文变化 / 取消 /
//   放行）、Passkey 断言在途或设备签名在途的签署都落到非在途态（submitting / awaiting / approving 全为 false）、释放锁，
//   网关零个第二段帧，随后的签署照常走完；
// - R5 · merge.apply 复核：已批准的请求未带尝试 / 目标工作树，推送带来畸形的 attempt（"2" / 负数）或 targetWorktreeId
//  （数字 / 空串）——挑战待确认即作废、设备签名在途则闩置位并由发送闸拦下，零个第二段 merge.apply 帧；
// - R5 · 查询序号：差异屏 A 的预览慢、用户切到 B 且 B 先返回，A 随后返回也不覆盖 B——B 的预览与「签名合入」完整保留。

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { advanceLiveSession, liveDeviceStore, liveRuntime, resetLiveState } from '../../src/app/live';
import {
  approveSigning as approveLiveSigning,
  cancelSigning,
  liveFlowStore,
  liveItems,
  liveQueryStore,
  resetLiveUi,
  runConfirmable,
  selectRun,
  SIGN_TARGET_CHANGED_MESSAGE,
  signingLocked,
  WEAK_ISOLATION_BLOCKED_MESSAGE,
} from '../../src/app/live-ui';
import { routeStore, type RouteId } from '../../src/app/router';
import {
  DEVICE_UPDATED_NOTICE,
  INCOMPLETE_REASON,
  MALFORMED_REASON,
  UNKNOWN_DECISION_REASON,
  UNKNOWN_KIND_REASON,
  UNLIMITED_THIS_RUN,
  WEAK_ISOLATION,
  WEAK_ISOLATION_REASON,
} from '../../src/app/themes';
import { inboxFeedStore, resetUiState, toastStore } from '../../src/app/ui-state';
import { DESKTOP_ONLY_MESSAGE } from '../../src/ccp/errors';
import { UNLIMITED_T2_MESSAGE } from '../../src/components/ui/LiveBits';
import { isSecondStage } from './support/live-gateway';
import {
  ALT_CONFIRM,
  at,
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
  type Harness,
} from './support/live-harness';

/** 电脑下发的选项（网关投影口径：title 与 id 相同，只有类型化字段）。 */
const typed = (id: string, recommended = false) => ({ id, title: id, recommended });

/** 摘要（带与事件一致的 type / runId，网关 bounded() 同口径）。 */
const summaryOf = (kind: string, runId: string, fields: Record<string, unknown>) => ({ type: kind, runId, ...fields });

/** 网关的全部写方法（签名 / 两段式）。 */
const WRITE_METHODS = ['decision.resolve', 'merge.apply', 'merge.rollback', 'worktree.discard', 'run.stop'] as const;
/** 收件箱事项可能打开的五个处理屏。 */
const HANDLING_SCREENS: readonly RouteId[] = ['decision', 'budget', 'diff', 'boundary', 'evidence'];

function row(runId: string): HTMLElement {
  const el = document.querySelector(`li.inbox-card[data-run="${runId}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing inbox card ${runId}`);
  return el;
}

function screenOf(route: RouteId): HTMLElement {
  const el = document.querySelector(`[data-screen="${route}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing screen ${route}`);
  return el;
}

/** 屏内一切可提交 / 可选择的控件（按钮——含滑动确认的替代按钮、单选、滑块、勾选与输入）。 */
function controls(root: HTMLElement): Element[] {
  return [...root.querySelectorAll('button, [role="radio"], [role="slider"], [role="switch"], input, textarea, select')];
}

function writes(h: Harness): number {
  return WRITE_METHODS.reduce((sum, method) => sum + h.gateway.requests(method).length, 0);
}

/** 运行时的两段式 / 签名 / 合入预览入口（界面层发出的一切写请求与预览都经过这里）。 */
function spyRuntime() {
  const runtime = liveRuntime();
  if (!runtime) throw new Error('live runtime is not running');
  return {
    confirmable: vi.spyOn(runtime, 'callWithConfirmation'),
    signed: vi.spyOn(runtime, 'callSigned'),
    preview: vi.spyOn(runtime, 'previewMerge'),
  };
}

/** 网关推送一条不属于任何运行的 device.updated，并等到游标推进、集合类重拉落定。 */
async function emitDeviceUpdated(h: Harness, seq: number, allowTaskDispatch: boolean): Promise<void> {
  const lists = h.gateway.requests('inbox.list').length;
  const cards = inboxFeedStore.get().cards;
  act(() => {
    h.gateway.notify('inbox.event', {
      seq,
      kind: 'device.updated',
      projectId: 'demo-api',
      summary: { type: 'device.updated', allowTaskDispatch },
    });
  });
  await waitFor(() => expect(inboxFeedStore.get().afterSeq).toBe(seq), LAZY);
  await waitFor(() => {
    expect(h.gateway.requests('inbox.list').length).toBeGreaterThan(lists);
    expect(inboxFeedStore.get().cards).not.toBe(cards);
  }, LAZY);
}

/**
 * 断言已取得、approveSigning() 已放行第二段（pending 已清空，挑战已不可作废），把第二段鉴权信封的设备签名挂起在
 * KeyStore.sign 上；返回放行函数与签名 spy（method = 本次两段式的方法，网关此时只收到它的第一段）。
 */
async function holdSecondStageSignature(h: Harness, method = 'decision.resolve') {
  const store = h.keyStore();
  const sign = store.sign.bind(store);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const signer = vi.spyOn(store, 'sign').mockImplementation(async (message) => {
    await held;
    return sign(message);
  });
  fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
  await waitFor(() => expect(signer).toHaveBeenCalledTimes(1), LAZY);
  // 系统弹窗已完成、仍持锁、尚无结果；网关只收到第一段。
  expect(h.credentials.gets).toHaveLength(1);
  expect(signingLocked()).toBe(true);
  expect(liveFlowStore.get().outcome).toBe('none');
  expect(h.gateway.requests(method)).toHaveLength(1);
  const finish = async (): Promise<void> => {
    await act(async () => {
      release();
      await held;
    });
  };
  return { signer, finish };
}

/** 该运行此刻在收件箱中的处理入口（已不在最新快照中即 null）。 */
function entryNow(runId: string): string | null {
  const { cards, events } = inboxFeedStore.get();
  return liveItems(cards, events).find((item) => item.card.runId === runId)?.entry ?? null;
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
});

// ── 十类主题 ──────────────────────────────────────────────────────────────────────

interface ThemeCase {
  readonly runId: string;
  readonly segment: 'decide' | 'merge';
  readonly kind: string;
  readonly fields: Record<string, unknown>;
  readonly label: string;
  readonly glyph: string;
  readonly notice: string | null;
  readonly entry: 'handle' | 'view';
  readonly title: string;
}

const THEME_CASES: readonly ThemeCase[] = [
  {
    runId: 'run-seat',
    segment: 'decide',
    kind: 'run.state',
    fields: {
      reason: 'seat_switched',
      fromProvider: 'anthropic',
      toProvider: 'openai',
      accountId: 'acct-7f3c9e',
      deviceHost: 'build-box-03.corp.example',
      title: 'CANARY-SEAT-TITLE',
      detail: 'CANARY-SEAT-DETAIL',
    },
    label: '运行状态',
    glyph: '⇄',
    notice: '模型已切换：Anthropic → OpenAI',
    entry: 'view',
    title: '已自动切换模型',
  },
  {
    // 不附带决策字段的运行状态只是状态说明：只读「查看」。
    runId: 'run-state',
    segment: 'decide',
    kind: 'run.state',
    fields: { state: 'execution', interrupted: 1 },
    label: '运行状态',
    glyph: '●',
    notice: '正在执行，1 个步骤中断',
    entry: 'view',
    title: '运行状态有更新',
  },
  {
    runId: 'run-pending',
    segment: 'decide',
    kind: 'decision.pending',
    fields: { decisionId: 'dec-p', kind: 'step_failure', state: 'pending', rev: 1, options: [typed('retry_step', true), typed('stop')] },
    label: '待拍板',
    glyph: '◆',
    notice: '决策类型：步骤失败',
    entry: 'handle',
    title: '有一项决策等你拍板',
  },
  {
    runId: 'run-resolved',
    segment: 'decide',
    kind: 'decision.resolved',
    fields: { decisionId: 'dec-r', kind: 'step_failure', state: 'resolved', rev: 2 },
    label: '已拍板',
    glyph: '✓',
    notice: '该决策已处理',
    entry: 'view',
    title: '决策已处理',
  },
  {
    runId: 'run-ready',
    segment: 'merge',
    kind: 'merge.ready',
    fields: { taskCardId: 'card-ready', attempt: 1 },
    label: '待合入',
    glyph: '⇥',
    notice: null,
    entry: 'handle',
    title: '产出待合入',
  },
  {
    runId: 'run-applied',
    segment: 'merge',
    kind: 'merge.applied',
    fields: { mergeId: 'merge-a', postMergeState: 'applied' },
    label: '已合入',
    glyph: '✓',
    notice: null,
    entry: 'handle',
    title: '产出已合入',
  },
  {
    runId: 'run-rolled',
    segment: 'merge',
    kind: 'merge.rolled_back',
    fields: { mergeId: 'merge-b' },
    label: '已回滚',
    glyph: '↺',
    notice: '此次合入已回滚',
    entry: 'view',
    title: '合入已回滚',
  },
  {
    runId: 'run-verify',
    segment: 'decide',
    kind: 'verify.result',
    fields: { status: 'failed', level: 'unit', attempt: 2, round: 1 },
    label: '验证未通过',
    glyph: '✕',
    notice: '单元测试 · 第 2 次尝试 · 第 1 轮',
    entry: 'view',
    title: '验证结果已更新',
  },
  {
    runId: 'run-warn',
    segment: 'decide',
    kind: 'budget.warn',
    fields: { opens: 'budget', consumed: 80_000, consumedTokens: 80_000, maxTokens: 100_000 },
    label: '预算预警',
    glyph: '▲',
    notice: 'Token 用量：已用 80,000 / 100,000（80%）',
    entry: 'view',
    title: '预算即将用尽',
  },
  {
    runId: 'run-exceeded',
    segment: 'decide',
    kind: 'budget.exceeded',
    fields: {
      opens: 'budget',
      tier: 't2',
      consumed: 100_000,
      consumedTokens: 100_000,
      maxTokens: 100_000,
      decisionId: 'dec-x',
      kind: 'budget_exceeded',
      state: 'pending',
      rev: 0,
      options: [typed('raise_budget'), typed(UNLIMITED_THIS_RUN), typed('stop')],
    },
    label: '超出预算',
    glyph: '■',
    notice: 'Token 用量：已用 100,000 / 100,000（100%）',
    entry: 'handle',
    title: '已超出预算，等你决定',
  },
];

describe('the ten M3 themes in the live inbox', () => {
  it(
    'each theme renders a shaped, labelled badge with its notice and only the entry the theme allows',
    async () => {
      const h = await boot({
        respond: script({ 'inbox.list': listing(...THEME_CASES.map((theme) => card(theme.runId, theme.segment))) }),
      });
      let last = 0;
      for (const theme of THEME_CASES) last = await emit(h.gateway, theme.runId, summaryOf(theme.kind, theme.runId, theme.fields), theme.kind);
      const { container } = renderApp('inbox');
      await at('inbox');

      for (const theme of THEME_CASES) {
        const li = row(theme.runId);
        const badge = li.querySelector(`.theme[data-theme="${theme.kind}"]`);
        expect(badge, theme.runId).not.toBeNull();
        expect(badge?.querySelector('.theme-glyph')?.textContent).toBe(theme.glyph);
        expect(badge?.textContent).toBe(`${theme.glyph}${theme.label}`);
        if (theme.notice !== null) expect(within(li).getByText(theme.notice)).toBeTruthy();
        expect(li.dataset.entry, theme.runId).toBe(theme.entry);
        const links = within(li).getAllByRole('link');
        expect(links).toHaveLength(1);
        expect(links[0].getAttribute('aria-label')).toBe(`${theme.entry === 'handle' ? '处理' : '查看'}：${theme.title}`);
        expect(within(li).queryAllByRole('button')).toHaveLength(0);
      }
      // 换席说明只给白名单厂商名：账号、主机名与摘要里的标题 / 说明原文绝不上屏。
      for (const secret of ['acct-7f3c9e', 'build-box-03', 'CANARY-SEAT-TITLE', 'CANARY-SEAT-DETAIL']) {
        expect(container.textContent).not.toContain(secret);
      }

      // 第十类 device.updated：按项目广播、不指向本设备——今天屏只给中性的策略变化说明（无任何入口）；本机能否下发以
      // hello.device 为准（此处为允许），绝不采信广播里的 allowTaskDispatch = false。
      await emitDeviceUpdated(h, last + 1, false);
      const today = await navigate('today');
      const device = region('设备授权');
      expect(within(device).getByText(DEVICE_UPDATED_NOTICE)).toBeTruthy();
      expect(within(device).getByText('本机当前权限：可以从手机下发任务')).toBeTruthy();
      expect(device.textContent).not.toMatch(/电脑已关闭本设备|电脑已允许本设备/);
      expect(device.querySelector('.theme[data-theme="device.updated"] .theme-glyph')?.textContent).toBe('◎');
      expect(within(device).queryAllByRole('link')).toHaveLength(0);
      expect(within(device).queryAllByRole('button')).toHaveLength(0);
      expect(today.textContent).not.toContain('allowTaskDispatch');
    },
    FLOW_TIMEOUT,
  );

  it(
    'a view-only theme opens its screen without any submit control',
    async () => {
      const h = await boot({ respond: script({ 'inbox.list': listing(card('run-warn', 'decide'), card('run-verify', 'decide')) }) });
      const warn = THEME_CASES.find((theme) => theme.runId === 'run-warn') as ThemeCase;
      const verify = THEME_CASES.find((theme) => theme.runId === 'run-verify') as ThemeCase;
      await emit(h.gateway, 'run-warn', summaryOf(warn.kind, 'run-warn', { ...warn.fields, decisionId: 'dec-w', rev: 1, options: [typed(UNLIMITED_THIS_RUN)] }), warn.kind);
      await emit(h.gateway, 'run-verify', summaryOf(verify.kind, 'run-verify', verify.fields), verify.kind);
      renderApp('inbox');
      await at('inbox');
      const spies = spyRuntime();

      fireEvent.click(within(row('run-warn')).getByRole('link', { name: '查看：预算即将用尽' }));
      const budget = await at('budget');
      expect(within(budget).getByText('该事项仅供查看，手机上无需处理。')).toBeTruthy();
      expect(controls(budget)).toHaveLength(0);

      await navigate('inbox');
      fireEvent.click(within(row('run-verify')).getByRole('link', { name: '查看：验证结果已更新' }));
      const decision = await at('decision');
      expect(within(decision).getByText('单元测试 · 第 2 次尝试 · 第 1 轮')).toBeTruthy();
      expect(controls(decision)).toHaveLength(0);

      expect(spies.confirmable).not.toHaveBeenCalled();
      expect(spies.signed).not.toHaveBeenCalled();
      expect(writes(h)).toBe(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── R2：没有 inbox.list 卡片的运行 ─────────────────────────────────────────────────────

describe('R2: pushed run events without an inbox.list card render as read-only live updates', () => {
  it(
    'a cardless seat switch, budget warning and verify result render on the inbox and today screens with no entry or control',
    async () => {
      const h = await boot();
      await emit(
        h.gateway,
        'run-free-seat',
        summaryOf('run.state', 'run-free-seat', { reason: 'seat_switched', fromProvider: 'anthropic', toProvider: 'google', title: 'LEAK-TITLE', detail: 'LEAK-DETAIL' }),
        'run.state',
      );
      await emit(
        h.gateway,
        'run-free-warn',
        summaryOf('budget.warn', 'run-free-warn', { opens: 'budget', consumed: 70_000, consumedTokens: 70_000, maxTokens: 100_000 }),
        'budget.warn',
      );
      await emit(h.gateway, 'run-free-verify', summaryOf('verify.result', 'run-free-verify', { status: 'failed', level: 'lint', attempt: 3 }), 'verify.result');
      const { container } = renderApp('inbox');
      await at('inbox');
      const spies = spyRuntime();

      const updates = region('实时动态');
      const rows = [...updates.querySelectorAll('li[data-update]')];
      expect(rows.map((li) => li.getAttribute('data-update'))).toEqual(['run-free-verify', 'run-free-warn', 'run-free-seat']);
      for (const li of rows) expect(li.getAttribute('data-entry')).toBe('none');
      expect(within(updates).getByText('模型已切换：Anthropic → Google')).toBeTruthy();
      expect(within(updates).getByText('Token 用量：已用 70,000 / 100,000（70%）')).toBeTruthy();
      expect(within(updates).getByText('静态检查 · 第 3 次尝试')).toBeTruthy();
      expect(within(updates).queryAllByRole('link')).toHaveLength(0);
      expect(controls(updates)).toHaveLength(0);
      expect(container.textContent).not.toContain('LEAK-');
      // 有卡片的事项照常呈现，动态不占用卡片位。
      expect(document.querySelectorAll('li.inbox-card[data-run]')).toHaveLength(3);

      const today = await navigate('today');
      const glance = region('实时动态');
      expect(glance.querySelectorAll('li[data-update]')).toHaveLength(3);
      expect(within(glance).queryAllByRole('link')).toHaveLength(0);
      expect(controls(glance)).toHaveLength(0);
      expect(today.textContent).toContain('模型已切换：Anthropic → Google');

      expect(spies.confirmable).not.toHaveBeenCalled();
      expect(spies.signed).not.toHaveBeenCalled();
      expect(writes(h)).toBe(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── 只读兜底 ──────────────────────────────────────────────────────────────────────

/** 若兜底失效，这些字段足以让各处理屏渲染全部提交动作。 */
const ACTIONABLE = {
  title: '看起来可以处理的事项',
  tier: 't1',
  decisionId: 'dec-ro',
  rev: 1,
  state: 'running',
  taskCardId: 'card-ro',
  attempt: 1,
  worktreeId: 'wt-ro',
  mergeId: 'merge-ro',
  postMergeState: 'applied',
  remoteJobId: 'job-ro',
  priorSummaryDigest: 'ab'.repeat(32),
  priorJob: { title: '旧任务', node: 'node-1', state: 'failed', lastStep: 'link' },
  consumedTokens: 100,
  maxTokens: 100,
  options: [typed('stop', true), typed('retry_step')],
};

const READ_ONLY: [name: string, runId: string, kind: string, summary: unknown, reason: string][] = [
  ['an unknown event.kind', 'run-ro-kind', 'decision.escalated', ACTIONABLE, UNKNOWN_KIND_REASON],
  ['an unknown decisionKind', 'run-ro-dkind', 'decision.pending', { ...ACTIONABLE, kind: 'quantum_override' }, UNKNOWN_DECISION_REASON],
  ['a non-object summary', 'run-ro-text', 'decision.pending', 'decisionId=dec-ro;rev=1;choice=stop', MALFORMED_REASON],
  ['an array summary', 'run-ro-array', 'merge.ready', [ACTIONABLE], MALFORMED_REASON],
  ['an oversized summary', 'run-ro-big', 'budget.exceeded', { ...ACTIONABLE, detail: '长'.repeat(3000) }, MALFORMED_REASON],
  ['a summary whose type disagrees with the event', 'run-ro-type', 'decision.pending', { ...ACTIONABLE, type: 'merge.applied' }, MALFORMED_REASON],
  ['a decision that would run with weak isolation', 'run-ro-weak', 'decision.pending', { ...ACTIONABLE, choice: WEAK_ISOLATION }, WEAK_ISOLATION_REASON],
  ['a decision whose options are all unknown ids', 'run-ro-opts', 'decision.pending', { ...ACTIONABLE, options: [typed('approve', true), typed('opt-a')] }, INCOMPLETE_REASON],
  ['a decision with a fractional rev', 'run-ro-rev', 'decision.pending', { ...ACTIONABLE, rev: 1.5 }, INCOMPLETE_REASON],
  ['a budget decision without an options list', 'run-ro-noopts', 'budget.exceeded', { ...ACTIONABLE, kind: 'budget_exceeded', options: undefined }, INCOMPLETE_REASON],
];

describe('safe read-only fallbacks never render or submit an action', () => {
  it.each(READ_ONLY)(
    '%s: no inbox entry, no submit control on any handling screen, zero runtime calls and zero writes',
    async (_name, runId, kind, summary, reason) => {
      const h = await boot({ respond: script({ 'inbox.list': listing(card(runId, 'decide')) }) });
      await emit(h.gateway, runId, summary, kind);
      renderApp('inbox');
      await at('inbox');
      const spies = spyRuntime();

      const li = row(runId);
      expect(li.dataset.entry).toBe('none');
      expect(li.dataset.readOnly).toBe('true');
      expect(within(li).queryAllByRole('link')).toHaveLength(0);
      expect(within(li).queryAllByRole('button')).toHaveLength(0);
      expect(within(li).getByText(reason)).toBeTruthy();
      expect(within(li).getByText('T0 只读')).toBeTruthy();
      fireEvent.click(li);
      fireEvent.click(within(li).getByText(reason));

      act(() => selectRun(runId));
      for (const route of HANDLING_SCREENS) {
        const el = await navigate(route);
        expect(controls(el), `${route} must not render a submit control`).toHaveLength(0);
        for (const note of el.querySelectorAll('.desk-note')) fireEvent.click(note);
      }
      await navigate('decision');
      expect(within(screenOf('decision')).getByText(reason)).toBeTruthy();

      expect(spies.confirmable).not.toHaveBeenCalled();
      expect(spies.signed).not.toHaveBeenCalled();
      expect(spies.preview).not.toHaveBeenCalled();
      expect(writes(h)).toBe(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── R2：签署目标转为只读即作废在途签署 ───────────────────────────────────────────────────

describe('R2: an open signing flow is invalidated as soon as its item falls back to read-only', () => {
  const RUN = 'run-sig';
  const PENDING = summaryOf('decision.pending', RUN, {
    tier: 't2',
    decisionId: 'dec-sig',
    kind: 'step_failure',
    state: 'pending',
    rev: 5,
    options: [typed('retry_step', true), typed('stop')],
  });
  const SIGN_PAYLOAD = { title: '重试该步骤', choice: 'retry_step' };

  /** 决策屏滑动确认 → 第一段要求确认 → 所见即所签屏等待本机确认。 */
  async function awaitingSignature(): Promise<Harness> {
    const h = await boot({ respond: script({ 'inbox.list': listing(card(RUN, 'decide')), 'decision.resolve': twoStage(SIGN_PAYLOAD) }) });
    await emit(h.gateway, RUN, PENDING, 'decision.pending');
    act(() => selectRun(RUN));
    renderApp('decision');
    const el = await at('decision');
    fireEvent.click(within(el).getByRole('button', { name: ALT_CONFIRM }));
    await signView();
    expect(signingLocked()).toBe(true);
    expect(liveFlowStore.get()).toMatchObject({ awaiting: true, method: 'decision.resolve' });
    return h;
  }

  async function expectInvalidated(h: Harness, assertions: number): Promise<void> {
    await waitFor(() => expect(liveFlowStore.get()).toMatchObject({ outcome: 'failed', message: SIGN_TARGET_CHANGED_MESSAGE, awaiting: false }), LAZY);
    expect(signingLocked()).toBe(false);
    const requests = h.gateway.requests('decision.resolve');
    expect(requests).toHaveLength(1);
    expect(requests.some(isSecondStage)).toBe(false);
    expect(h.credentials.gets).toHaveLength(assertions);
  }

  const withdraw = (cards: ReturnType<typeof card>[]) => (h: Harness): void => {
    h.gateway.respond = script({ 'inbox.list': listing(...cards), 'decision.resolve': twoStage(SIGN_PAYLOAD) });
  };

  const CASES: [name: string, prepare: (h: Harness) => void, summary: unknown, kind: string][] = [
    ['the desktop resolves it (decision.resolved push)', () => undefined, summaryOf('decision.resolved', RUN, { decisionId: 'dec-sig', kind: 'step_failure', state: 'resolved', rev: 6 }), 'decision.resolved'],
    ['a push turns it malformed (only unknown option ids)', () => undefined, { ...PENDING, options: [typed('approve', true)] }, 'decision.pending'],
    ['a push points it at weak isolation', () => undefined, { ...PENDING, choice: WEAK_ISOLATION }, 'decision.pending'],
    ['an inbox.list refresh makes it desktop-only', withdraw([card(RUN, 'pc_only', true)]), PENDING, 'decision.pending'],
    ['an inbox.list refresh retires it', withdraw([]), PENDING, 'decision.pending'],
  ];

  it.each(CASES)(
    '%s: the pending challenge is aborted, no passkey prompt and no second stage, and approving later is a no-op',
    async (_name, prepare, summary, kind) => {
      const h = await awaitingSignature();
      prepare(h);
      await emit(h.gateway, RUN, summary, kind);
      await expectInvalidated(h, 0);

      // 所见即所签屏只剩失败说明：没有任何确认入口。
      const status = region('签名状态');
      expect(within(status).getByRole('alert').textContent).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      expect(screen.queryByRole('button', { name: ALT_CONFIRM })).toBeNull();
      expect(screen.queryByRole('button', { name: '重新发起并核对' })).toBeNull();

      await act(async () => {
        await approveLiveSigning();
      });
      expect(h.credentials.gets).toHaveLength(0);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a benign update (another run, same item still actionable) keeps the challenge and the flow completes',
    async () => {
      const h = await awaitingSignature();
      await emit(h.gateway, 'run-elsewhere', summaryOf('verify.result', 'run-elsewhere', { status: 'passed' }), 'verify.result');
      expect(liveFlowStore.get()).toMatchObject({ awaiting: true, outcome: 'none' });
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(liveFlowStore.get().outcome).toBe('done'), LAZY);
      const requests = h.gateway.requests('decision.resolve');
      expect(requests).toHaveLength(2);
      expect(isSecondStage(requests[1])).toBe(true);
      expect(params(requests[1]).choice).toBe('retry_step');
    },
    FLOW_TIMEOUT,
  );

  it(
    'approveSigning() re-checks the target itself: a snapshot rewritten without a runtime notification still blocks the passkey prompt',
    async () => {
      const h = await awaitingSignature();
      // 绕过运行层通知直接改写快照（事项退场）：所见即所签屏立即停用确认并说明原因。
      act(() => inboxFeedStore.update((state) => ({ ...state, cards: state.cards.filter((entry) => entry.runId !== RUN) })));
      await waitFor(() => expect(within(region('签名')).getByText(SIGN_TARGET_CHANGED_MESSAGE)).toBeTruthy(), LAZY);
      expect((screen.getByRole('button', { name: ALT_CONFIRM }) as HTMLButtonElement).disabled).toBe(true);

      // 即使仍调用 approveSigning()，也在取断言之前作废：不弹 Passkey、不发第二段。
      await act(async () => {
        await approveLiveSigning();
      });
      await expectInvalidated(h, 0);
    },
    FLOW_TIMEOUT,
  );

  it(
    'a target that turns read-only while the passkey assertion is in flight never releases the second stage',
    async () => {
      const h = await awaitingSignature();
      const runtime = liveRuntime();
      if (!runtime) throw new Error('live runtime is not running');
      const original = runtime.passkeyFactors.bind(runtime);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const passkey = vi.spyOn(runtime, 'passkeyFactors').mockImplementation(async (prepared, code, signal) => {
        await gate;
        return original(prepared, code, signal);
      });

      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1), LAZY);
      // 断言在途：快照被直接改写（不经运行层通知），事项转为需回电脑。
      act(() =>
        inboxFeedStore.update((state) => ({
          ...state,
          cards: state.cards.map((entry) =>
            entry.runId === RUN ? { ...entry, segment: 'pc_only' as const, externalApprovalOnly: true } : entry,
          ),
        })),
      );
      await act(async () => {
        release();
        await gate;
      });
      // 断言已取得（系统弹窗完成），但放行第二段之前的复核作废了挑战：第二段从未发出。
      await expectInvalidated(h, 1);
    },
    FLOW_TIMEOUT,
  );

  // ── R3：第二段已放行、设备签名（signer.sign）仍在途时转为只读 → 运行时发送闸拦下 ──

  const DURING_DEVICE_SIGNING: [name: string, prepare: (h: Harness) => void, summary: unknown, kind: string][] = [
    ['the desktop resolves it (decision.resolved push)', () => undefined, summaryOf('decision.resolved', RUN, { decisionId: 'dec-sig', kind: 'step_failure', state: 'resolved', rev: 6 }), 'decision.resolved'],
    ['a push points it at run_weak_isolation', () => undefined, { ...PENDING, choice: WEAK_ISOLATION }, 'decision.pending'],
    ['a push turns it malformed (only unknown option ids)', () => undefined, { ...PENDING, options: [typed('approve', true)] }, 'decision.pending'],
    ['an inbox.list refresh makes it desktop-only', withdraw([card(RUN, 'pc_only', true)]), PENDING, 'decision.pending'],
    ['an inbox.list refresh retires it', withdraw([]), PENDING, 'decision.pending'],
  ];

  it.each(DURING_DEVICE_SIGNING)(
    'R3 · %s while the second-stage device signature is pending: the pre-send gate blocks it — zero second-stage frames',
    async (_name, prepare, summary, kind) => {
      const h = await awaitingSignature();
      const { signer, finish } = await holdSecondStageSignature(h);

      // 设备签名在途：推送 / 快照刷新使该事项转为只读（pending 已清空，界面层的挑战复核此时已无从作废）。
      prepare(h);
      await emit(h.gateway, RUN, summary, kind);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);

      // 设备签名随后完成：发送闸在第二段请求帧写入通道之前同步复核目标并拒发。
      await finish();
      await expectInvalidated(h, 1);
      expect(signer).toHaveBeenCalledTimes(1);
      // 网关全程零个第二段请求帧（任何方法）。
      expect(h.gateway.requests().filter(isSecondStage)).toHaveLength(0);

      // 干净的失败态：所见即所签屏只剩失败说明，没有任何确认入口；之后再调用 approveSigning() 也是空操作。
      const status = region('签名状态');
      expect(within(status).getByRole('alert').textContent).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      expect(screen.queryByRole('button', { name: ALT_CONFIRM })).toBeNull();
      await act(async () => {
        await approveLiveSigning();
      });
      expect(h.credentials.gets).toHaveLength(1);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R3 · control: a benign push while the second-stage device signature is pending lets the second stage through',
    async () => {
      const h = await awaitingSignature();
      const { finish } = await holdSecondStageSignature(h);
      await emit(h.gateway, 'run-elsewhere', summaryOf('verify.result', 'run-elsewhere', { status: 'passed' }), 'verify.result');
      await finish();
      await waitFor(() => expect(liveFlowStore.get().outcome).toBe('done'), LAZY);
      const requests = h.gateway.requests('decision.resolve');
      expect(requests).toHaveLength(2);
      expect(isSecondStage(requests[1])).toBe(true);
      expect(params(requests[1]).choice).toBe('retry_step');
      expect(signingLocked()).toBe(false);
    },
    FLOW_TIMEOUT,
  );

  // ── R4：作废闩——设备签名在途期间事项先转为只读、随后又被推送恢复为可处理，第二段仍被拦下 ──

  /** 电脑随后把事项恢复原状：快照里的卡片回到 decide、最新推送回到同一决策（同一标识、同一版本、同一选项）。 */
  const restore = (h: Harness): void => {
    h.gateway.respond = script({ 'inbox.list': listing(card(RUN, 'decide')), 'decision.resolve': twoStage(SIGN_PAYLOAD) });
  };

  it.each(DURING_DEVICE_SIGNING)(
    'R4 · %s, then a later push restores it before the device signature completes: the latch still blocks the second stage — zero frames',
    async (_name, prepare, summary, kind) => {
      const h = await awaitingSignature();
      const { signer, finish } = await holdSecondStageSignature(h);

      // 设备签名在途（pending 已清空）：事项先转为只读 / 需回电脑 / 弱隔离 / 已处理 / 退场……
      prepare(h);
      await emit(h.gateway, RUN, summary, kind);
      expect(entryNow(RUN)).not.toBe('handle');
      // ……随后又被推送恢复为可处理：此刻的无状态复核会放行，只有本次尝试的作废闩还记得它曾失效。
      restore(h);
      await emit(h.gateway, RUN, PENDING, 'decision.pending');
      expect(entryNow(RUN)).toBe('handle');
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);

      // 设备签名完成：闩已永久置位，发送闸在第二段请求帧写入通道之前拒发。
      await finish();
      await expectInvalidated(h, 1);
      expect(signer).toHaveBeenCalledTimes(1);
      expect(h.gateway.requests('decision.resolve').filter(isSecondStage)).toHaveLength(0);
      expect(h.gateway.requests().filter(isSecondStage)).toHaveLength(0);

      // 干净的失败态：所见即所签屏只剩失败说明，没有任何确认入口；之后再调用 approveSigning() 也是空操作。
      expect(within(region('签名状态')).getByRole('alert').textContent).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      expect(screen.queryByRole('button', { name: ALT_CONFIRM })).toBeNull();
      await act(async () => {
        await approveLiveSigning();
      });
      expect(h.credentials.gets).toHaveLength(1);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(1);
    },
    FLOW_TIMEOUT,
  );

  // ── R5：会话代次变化（断线重连 / 以会话票据恢复，不经 resetLiveFlow）后签批状态绝不卡在在途 ──

  /** 断线重连 / 以会话票据恢复：会话代次递增，但不经 resetLiveFlow()（运行时 paired 回调同口径）。 */
  const reconnect = (): void => {
    act(() => advanceLiveSession());
  };

  /** 签批状态已落到非在途态（submitting / awaiting / approving 全为 false）、锁已释放，网关零个第二段帧。 */
  async function expectReleased(h: Harness, outcome: 'failed' | 'cancelled', assertions: number): Promise<void> {
    await waitFor(
      () => expect(liveFlowStore.get()).toMatchObject({ submitting: false, awaiting: false, approving: false, outcome }),
      LAZY,
    );
    expect(signingLocked()).toBe(false);
    expect(h.gateway.requests('decision.resolve')).toHaveLength(1);
    expect(h.gateway.requests().filter(isSecondStage)).toHaveLength(0);
    expect(h.credentials.gets).toHaveLength(assertions);
  }

  /** 释放之后的下一次签署照常走完：决策屏的确认可用 → 新的第一段与挑战 → 本机确认 → 第二段。 */
  async function nextSigningCompletes(h: Harness): Promise<void> {
    const el = await navigate('decision');
    const confirm = within(el).getByRole('button', { name: ALT_CONFIRM }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await signView();
    expect(signingLocked()).toBe(true);
    expect(liveFlowStore.get()).toMatchObject({ awaiting: true, outcome: 'none' });
    fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
    await waitFor(
      () => expect(liveFlowStore.get()).toMatchObject({ outcome: 'done', submitting: false, awaiting: false, approving: false }),
      LAZY,
    );
    const requests = h.gateway.requests('decision.resolve');
    expect(requests).toHaveLength(3);
    expect(isSecondStage(requests[1])).toBe(false);
    expect(isSecondStage(requests[2])).toBe(true);
    expect(params(requests[2]).choice).toBe('retry_step');
    expect(signingLocked()).toBe(false);
  }

  it(
    'R5 · a reconnect while the challenge is open, then a context change: the flow settles (nothing stuck submitting / awaiting) and the next signing completes',
    async () => {
      const h = await awaitingSignature();
      reconnect();
      expect(liveFlowStore.get()).toMatchObject({ awaiting: true });
      // 上下文变化（另一运行的推送 + 快照重拉）：复核见会话代次已变即置闩、作废挑战，本流仍持锁即由本流收尾。
      await emit(h.gateway, 'run-elsewhere', summaryOf('verify.result', 'run-elsewhere', { status: 'passed' }), 'verify.result');
      await expectReleased(h, 'failed', 0);
      expect(liveFlowStore.get().message).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      expect(within(region('签名状态')).getByRole('alert').textContent).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      expect(screen.queryByRole('button', { name: ALT_CONFIRM })).toBeNull();
      await act(async () => {
        await approveLiveSigning();
      });
      expect(h.credentials.gets).toHaveLength(0);
      await nextSigningCompletes(h);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R5 · a reconnect while the challenge is open, then the user cancels: the flow settles as cancelled and the next signing completes',
    async () => {
      const h = await awaitingSignature();
      reconnect();
      act(() => cancelSigning());
      await expectReleased(h, 'cancelled', 0);
      await nextSigningCompletes(h);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R5 · a reconnect while the challenge is open, then approveSigning(): the challenge is abandoned before any passkey prompt and the flow settles',
    async () => {
      const h = await awaitingSignature();
      reconnect();
      await act(async () => {
        await approveLiveSigning();
      });
      await expectReleased(h, 'failed', 0);
      expect(liveFlowStore.get().message).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      await nextSigningCompletes(h);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R5 · a reconnect while the passkey assertion is in flight: the second stage is never released and approving / awaiting do not stay true',
    async () => {
      const h = await awaitingSignature();
      const runtime = liveRuntime();
      if (!runtime) throw new Error('live runtime is not running');
      const original = runtime.passkeyFactors.bind(runtime);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const passkey = vi.spyOn(runtime, 'passkeyFactors').mockImplementation(async (prepared, code, signal) => {
        await gate;
        return original(prepared, code, signal);
      });
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(passkey).toHaveBeenCalledTimes(1), LAZY);
      expect(liveFlowStore.get()).toMatchObject({ awaiting: true, approving: true });

      reconnect();
      await act(async () => {
        release();
        await gate;
      });
      await expectReleased(h, 'failed', 1);
      expect(liveFlowStore.get().message).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      await nextSigningCompletes(h);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R5 · a reconnect while the second-stage device signature is pending: the pre-send gate blocks it and the flow settles — zero stage-2 frames',
    async () => {
      const h = await awaitingSignature();
      const { signer, finish } = await holdSecondStageSignature(h);
      reconnect();
      await finish();
      await expectReleased(h, 'failed', 1);
      expect(liveFlowStore.get().message).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      expect(signer).toHaveBeenCalledTimes(1);
      await nextSigningCompletes(h);
    },
    FLOW_TIMEOUT,
  );
});

// ── 弱隔离运行：只能在电脑上确认（R-03 / P-06） ─────────────────────────────────────────

describe('run_weak_isolation is a desktop-only T3 confirmation (R-03 / P-06)', () => {
  const SANDBOX = summaryOf('decision.pending', 'run-sbx', {
    decisionId: 'dec-sbx',
    kind: 'sandbox_unavailable',
    state: 'pending',
    rev: 4,
    options: [typed('wait_and_resume', true), typed(WEAK_ISOLATION), typed('stop')],
  });

  it(
    'renders the weak-isolation option as a blocked desktop-only row; interacting with it sends nothing',
    async () => {
      const h = await boot({ respond: script({ 'inbox.list': listing(card('run-sbx', 'decide')) }) });
      await emit(h.gateway, 'run-sbx', SANDBOX, 'decision.pending');
      act(() => selectRun('run-sbx'));
      renderApp('decision');
      const el = await at('decision');
      const spies = spyRuntime();

      const group = within(el).getByRole('radiogroup', { name: '决策选项' });
      const radios = within(group).getAllByRole('radio');
      expect(radios.map((radio) => radio.textContent)).toEqual([
        expect.stringContaining('等待额度恢复后续跑'),
        expect.stringContaining('停止编排'),
      ]);
      for (const radio of radios) expect(radio.textContent).not.toContain('弱隔离');

      const blocked = within(el).getByRole('list', { name: '须在电脑上确认的选项' });
      const weak = blocked.querySelector(`li[data-choice="${WEAK_ISOLATION}"]`);
      if (!(weak instanceof HTMLElement)) throw new Error('missing blocked weak-isolation row');
      expect(weak.getAttribute('aria-disabled')).toBe('true');
      expect(within(weak).getByText('本次以弱隔离运行')).toBeTruthy();
      expect(within(weak).getByText('仅限电脑')).toBeTruthy();
      expect(controls(blocked)).toHaveLength(0);

      // 点按 / 回车 / 空格都不会选中它，更不会提交。
      fireEvent.click(weak);
      fireEvent.keyDown(weak, { key: 'Enter' });
      fireEvent.keyDown(weak, { key: ' ' });
      for (const child of weak.querySelectorAll('*')) fireEvent.click(child);
      await act(async () => {
        await Promise.resolve();
      });
      expect(spies.confirmable).not.toHaveBeenCalled();
      expect(spies.signed).not.toHaveBeenCalled();
      expect(h.gateway.requests('decision.resolve')).toHaveLength(0);
      expect(within(group).getByRole('radio', { name: /等待额度恢复后续跑/ }).getAttribute('aria-checked')).toBe('true');

      // spy 有效：其余选项照常提交，且记录到的只有这一次（选项不是弱隔离）。
      fireEvent.click(within(el).getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(h.gateway.requests('decision.resolve')).toHaveLength(1), LAZY);
      expect(spies.confirmable).toHaveBeenCalledTimes(1);
      expect(spies.confirmable.mock.calls[0]?.[1]).toMatchObject({ runId: 'run-sbx', decisionId: 'dec-sbx', choice: 'wait_and_resume' });
      expect(h.gateway.requests('decision.resolve').map((request) => params(request).choice)).toEqual(['wait_and_resume']);
    },
    FLOW_TIMEOUT,
  );

  it(
    'runConfirmable refuses a weak-isolation choice before touching the runtime, the signing lock or the network',
    async () => {
      const h = await boot();
      const spies = spyRuntime();
      let result: unknown = 'unsettled';
      await act(async () => {
        result = await runConfirmable(
          'decision.resolve',
          { runId: 'run-1', decisionId: 'dec-1', expectedRev: 3, choice: WEAK_ISOLATION },
          { title: '本次以弱隔离运行', returnTo: 'decision' },
        );
      });
      expect(result).toBeNull();
      expect(toastStore.get().message).toBe(WEAK_ISOLATION_BLOCKED_MESSAGE);
      expect(spies.confirmable).not.toHaveBeenCalled();
      expect(spies.signed).not.toHaveBeenCalled();
      expect(signingLocked()).toBe(false);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── 本次运行不限预算（Z-4） ───────────────────────────────────────────────────────────

const UNLIMITED_BUTTON = '本次不限预算并签名';
const UNLIMITED_OPTIONS = [typed('raise_budget'), typed(UNLIMITED_THIS_RUN), typed('stop')];

function exceeded(runId: string, options: readonly unknown[], kind = 'budget.exceeded') {
  return summaryOf(kind, runId, {
    opens: 'budget',
    tier: 't2',
    consumed: 100_000,
    consumedTokens: 100_000,
    maxTokens: 100_000,
    decisionId: `dec-${runId}`,
    kind: 'budget_exceeded',
    state: 'pending',
    rev: 0,
    options,
  });
}

describe('unlimited_this_run comes only from the frozen options and submits only the option (Z-4)', () => {
  it(
    'renders when listed and allowed, and submits exactly {runId, decisionId, expectedRev, choice}',
    async () => {
      const h = await boot({ respond: script({ 'inbox.list': listing(card('run-ul', 'decide')) }) });
      await emit(h.gateway, 'run-ul', exceeded('run-ul', UNLIMITED_OPTIONS), 'budget.exceeded');
      renderApp('inbox');
      await at('inbox');
      fireEvent.click(within(row('run-ul')).getByRole('link', { name: '处理：已超出预算，等你决定' }));
      const el = await at('budget');
      expect(within(el).getByText('本次运行不限预算')).toBeTruthy();
      expect(within(el).getByText('Token 用量：已用 100,000 / 100,000（100%）')).toBeTruthy();
      expect(within(el).getByText('其他选项（停止编排）请在电脑上处理。')).toBeTruthy();
      const spies = spyRuntime();

      fireEvent.click(within(el).getByRole('button', { name: UNLIMITED_BUTTON }));
      await waitFor(() => expect(within(screenOf('budget')).getByText('已选择本次运行不限预算')).toBeTruthy(), LAZY);
      const requests = h.gateway.requests('decision.resolve');
      expect(requests).toHaveLength(1);
      const { auth, ...rest } = params(requests[0]);
      expect(rest).toEqual({ runId: 'run-ul', decisionId: 'dec-run-ul', expectedRev: 0, choice: UNLIMITED_THIS_RUN });
      expect(auth).toMatchObject({ sig: expect.any(String) });
      expect(spies.confirmable).toHaveBeenCalledTimes(1);
      expect(spies.confirmable.mock.calls[0]?.[1]).toEqual({
        runId: 'run-ul',
        decisionId: 'dec-run-ul',
        expectedRev: 0,
        choice: UNLIMITED_THIS_RUN,
      });
    },
    FLOW_TIMEOUT,
  );

  const HIDDEN: [name: string, segment: 'decide' | 'pc_only', external: boolean, kind: string, options: readonly unknown[]][] = [
    ['the frozen options do not list it', 'decide', false, 'budget.exceeded', [typed('raise_budget'), typed('stop')]],
    ['the frozen options are empty', 'decide', false, 'budget.exceeded', []],
    ['the card is desktop-only (pc_only / external approval)', 'pc_only', true, 'budget.exceeded', [typed('raise_budget'), typed(UNLIMITED_THIS_RUN)]],
    ['the theme does not allow a decision (budget.warn)', 'decide', false, 'budget.warn', [typed(UNLIMITED_THIS_RUN)]],
  ];

  it.each(HIDDEN)(
    'is not rendered when %s',
    async (_name, segment, external, kind, options) => {
      const runId = 'run-nl';
      const h = await boot({ respond: script({ 'inbox.list': listing(card(runId, segment, external)) }) });
      await emit(h.gateway, runId, exceeded(runId, options, kind), kind);
      act(() => selectRun(runId));
      renderApp('budget');
      const el = await at('budget');
      expect(within(el).queryByRole('button', { name: UNLIMITED_BUTTON })).toBeNull();
      expect(within(el).queryByText('本次运行不限预算')).toBeNull();
      expect(el.querySelector(`[data-choice="${UNLIMITED_THIS_RUN}"]`)).toBeNull();
      if (external) {
        expect(within(el).getByText(DESKTOP_ONLY_MESSAGE)).toBeTruthy();
        expect(controls(el)).toHaveLength(0);
      }
      expect(h.gateway.requests('decision.resolve')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );

  it.each([
    ['a T1 device', { tierMax: 't1' as const }],
    ['a T0 device', { tierMax: 't0' as const }],
    ['a T2 device without a registered passkey', { webauthnRegistered: false }],
  ])(
    'is neither rendered nor submittable on %s — on the budget screen and on the decision screen alike',
    async (_name, patch) => {
      const runId = 'run-t1';
      const h = await boot({ respond: script({ 'inbox.list': listing(card(runId, 'decide')) }) });
      await emit(h.gateway, runId, exceeded(runId, UNLIMITED_OPTIONS), 'budget.exceeded');
      act(() => liveDeviceStore.update((device) => (device ? { ...device, ...patch } : device)));
      act(() => selectRun(runId));
      renderApp('budget');
      const budget = await at('budget');
      expect(within(budget).queryByRole('button', { name: UNLIMITED_BUTTON })).toBeNull();
      expect(budget.querySelector(`[data-choice="${UNLIMITED_THIS_RUN}"]`)).toBeNull();
      expect(within(budget).getByText(UNLIMITED_T2_MESSAGE)).toBeTruthy();
      expect(within(budget).getByText('其他选项（停止编排）请在电脑上处理。')).toBeTruthy();

      const decision = await navigate('decision');
      const radios = within(decision).getAllByRole('radio');
      expect(radios.map((radio) => radio.textContent)).toEqual([expect.stringContaining('提高预算'), expect.stringContaining('停止编排')]);
      expect(within(decision).queryByRole('radio', { name: /本次运行不限预算/ })).toBeNull();
      expect(within(decision).getByText(UNLIMITED_T2_MESSAGE)).toBeTruthy();

      // 绕过界面直接调用也被目标复核拦下：零请求。
      let result: unknown = 'unsettled';
      await act(async () => {
        result = await runConfirmable(
          'decision.resolve',
          { runId, decisionId: `dec-${runId}`, expectedRev: 0, choice: UNLIMITED_THIS_RUN },
          { title: '本次运行不限预算', returnTo: 'decision', target: { runId, action: 'decision' } },
        );
      });
      expect(result).toBeNull();
      expect(toastStore.get().message).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      expect(signingLocked()).toBe(false);
      expect(h.gateway.requests('decision.resolve')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );

  it(
    'on a T2 device the decision screen offers it and submits exactly {runId, decisionId, expectedRev, choice} — never the typed note',
    async () => {
      const runId = 'run-t2';
      const h = await boot({ respond: script({ 'inbox.list': listing(card(runId, 'decide')) }) });
      await emit(h.gateway, runId, exceeded(runId, UNLIMITED_OPTIONS), 'budget.exceeded');
      act(() => selectRun(runId));
      renderApp('decision');
      const el = await at('decision');
      const spies = spyRuntime();

      fireEvent.input(within(el).getByRole('textbox', { name: /批注/ }), { target: { value: '请勿附带这段批注' } });
      fireEvent.click(within(el).getByRole('radio', { name: /本次运行不限预算/ }));
      await waitFor(() => expect((within(screenOf('decision')).getByRole('textbox', { name: /批注/ }) as HTMLTextAreaElement).disabled).toBe(true));
      fireEvent.click(within(screenOf('decision')).getByRole('button', { name: ALT_CONFIRM }));

      await waitFor(() => expect(h.gateway.requests('decision.resolve')).toHaveLength(1), LAZY);
      const { auth, ...rest } = params(h.gateway.requests('decision.resolve')[0]);
      expect(rest).toEqual({ runId, decisionId: `dec-${runId}`, expectedRev: 0, choice: UNLIMITED_THIS_RUN });
      expect(auth).toMatchObject({ sig: expect.any(String) });
      expect(spies.confirmable.mock.calls[0]?.[1]).toEqual({ runId, decisionId: `dec-${runId}`, expectedRev: 0, choice: UNLIMITED_THIS_RUN });
      await waitFor(() => expect(within(screenOf('decision')).getByText('已提交：本次运行不限预算')).toBeTruthy(), LAZY);
      expect(screenOf('decision').textContent).not.toMatch(/批注 \d+ 字/);
    },
    FLOW_TIMEOUT,
  );
});

// ── 网关投影口径的选项（tests/e2e/ac3.spec.ts 同口径） ─────────────────────────────────────

describe('gateway-projected options read as natural Chinese on the decision screen', () => {
  it(
    'maps typed option ids to natural labels, keeps the recommended one preselected and still submits the frozen id',
    async () => {
      const h = await boot({ respond: script({ 'inbox.list': listing(card('run-ac3', 'decide')) }) });
      await emit(
        h.gateway,
        'run-ac3',
        summaryOf('decision.pending', 'run-ac3', {
          decisionId: 'dec-ac3',
          kind: 'app_restarted',
          state: 'pending',
          rev: 0,
          options: [typed('resume'), typed('stop', true)],
        }),
        'decision.pending',
      );
      renderApp('inbox');
      await at('inbox');
      fireEvent.click(within(row('run-ac3')).getByRole('link', { name: /^处理：/ }));
      const el = await at('decision');
      expect(within(el).getByText('版本 0')).toBeTruthy();
      expect(within(el).getByRole('radio', { name: /^停止编排/ }).getAttribute('aria-checked')).toBe('true');
      expect(within(el).getByRole('radio', { name: /^恢复中断的步骤/ }).getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByText(/该事项缺少可在手机上处理的决策信息/)).toBeNull();

      fireEvent.click(within(el).getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(h.gateway.requests('decision.resolve')).toHaveLength(1), LAZY);
      expect(params(h.gateway.requests('decision.resolve')[0]).choice).toBe('stop');
    },
    FLOW_TIMEOUT,
  );
});

// ── R3：merge.ready 缺目标标识时不隐藏差异屏入口（只读查看） ─────────────────────────────────

describe('R3: merge.ready keeps its diff entry — read-only 查看 without target ids, 处理 with them', () => {
  it(
    'gateway-realistic {type, runId}: 查看 opens the diff screen read-only — zero submit controls, zero preview and zero writes',
    async () => {
      const runId = 'run-mr-view';
      const h = await boot({ respond: script({ 'inbox.list': listing(card(runId, 'merge')) }) });
      await emit(h.gateway, runId, { type: 'merge.ready', runId }, 'merge.ready');
      renderApp('inbox');
      await at('inbox');
      const spies = spyRuntime();

      const li = row(runId);
      expect(li.dataset.entry).toBe('view');
      expect(li.querySelector('.theme[data-theme="merge.ready"]')?.textContent).toBe('⇥待合入');
      expect(within(li).queryAllByRole('button')).toHaveLength(0);
      fireEvent.click(within(li).getByRole('link', { name: '查看：产出待合入' }));
      const diff = await at('diff');
      expect(within(diff).getByText(`缺少任务卡信息，无法读取合入预览。${DESKTOP_ONLY_MESSAGE}`)).toBeTruthy();
      expect(within(diff).getByText(`当前状态下手机不提供合入。${DESKTOP_ONLY_MESSAGE}`)).toBeTruthy();
      expect(controls(diff)).toHaveLength(0);
      expect(within(diff).queryByRole('button', { name: '签名合入' })).toBeNull();
      expect(within(diff).queryByRole('region', { name: '丢弃工作树' })).toBeNull();

      expect(spies.preview).not.toHaveBeenCalled();
      expect(spies.confirmable).not.toHaveBeenCalled();
      expect(spies.signed).not.toHaveBeenCalled();
      expect(h.gateway.requests('merge.preview')).toHaveLength(0);
      expect(writes(h)).toBe(0);
    },
    FLOW_TIMEOUT,
  );

  it(
    'enriched {type, runId, taskCardId, worktreeId}: 处理 opens the diff screen with the preview, merge and discard controls',
    async () => {
      const runId = 'run-mr-handle';
      const preview = () =>
        ok({
          outputsDigest: 'a'.repeat(64),
          targetHead: 'b'.repeat(40),
          targetState: 'clean',
          files: [{ path: 'src/merge-ready.ts', inScope: true }],
          nextCursor: null,
        });
      const h = await boot({ respond: script({ 'inbox.list': listing(card(runId, 'merge')), 'merge.preview': preview }) });
      await emit(h.gateway, runId, { type: 'merge.ready', runId, taskCardId: 'card-mr', worktreeId: 'wt-mr' }, 'merge.ready');
      renderApp('inbox');
      await at('inbox');

      const li = row(runId);
      expect(li.dataset.entry).toBe('handle');
      fireEvent.click(within(li).getByRole('link', { name: '处理：产出待合入' }));
      await at('diff');
      await waitFor(() => expect(within(screenOf('diff')).getByRole('button', { name: '签名合入' })).toBeTruthy(), LAZY);
      const diff = screenOf('diff');
      expect(within(diff).getByText('共 1 个文件，全部在写入范围内')).toBeTruthy();
      expect(within(diff).getByRole('button', { name: '丢弃工作树（先建快照）' })).toBeTruthy();
      expect(within(diff).queryByText(/缺少任务卡信息/)).toBeNull();
      expect(h.gateway.requests('merge.preview').map((request) => params(request))).toEqual([{ runId, taskCardId: 'card-mr' }]);
      expect(writes(h)).toBe(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── R4：合入 / 丢弃各按自己的标识复核，不再共用主题的「合入」动作面 ─────────────────────────────

describe('R4: merge.apply and worktree.discard re-validate their own target ids, not the shared merge action', () => {
  const RUN = 'run-r4-merge';
  const READY = { type: 'merge.ready', runId: RUN, taskCardId: 'card-r4', worktreeId: 'wt-r4' };
  /** 去掉任务卡、保留工作树：主题仍保留合入动作面（丢弃工作树仍可处理），但已批准的 merge.apply 失去了它的任务卡。 */
  const NO_CARD = { type: 'merge.ready', runId: RUN, worktreeId: 'wt-r4' };
  const OTHER_CARD = { ...READY, taskCardId: 'card-r4-other' };
  const OTHER_WORKTREE = { ...READY, worktreeId: 'wt-r4-other' };
  const FILE = 'src/r4-merge.ts';
  const MERGE_PAYLOAD = { mode: 'merge', paths: [FILE], resolvedAttempt: 1, shadowRef: 'refs/kordox/shadow/run-r4-merge' };
  const DISCARD_PAYLOAD = { worktree: { runId: RUN }, snapshot: true };
  const preview = () =>
    ok({ outputsDigest: 'c'.repeat(64), targetHead: 'd'.repeat(40), targetState: 'clean', files: [{ path: FILE, inScope: true }], nextCursor: null });
  const respond = () =>
    script({
      'inbox.list': listing(card(RUN, 'merge')),
      'merge.preview': preview,
      'merge.apply': twoStage(MERGE_PAYLOAD, { mergeId: 'merge-r4' }, { reason: 'merge_apply' }),
      'worktree.discard': twoStage(DISCARD_PAYLOAD, {}, { confirmCode: true }),
    });

  /** 差异屏：带任务卡与工作树的 merge.ready → 预览就绪，签名合入与丢弃工作树都在。 */
  async function diffReady(): Promise<Harness> {
    const h = await boot({ respond: respond() });
    await emit(h.gateway, RUN, READY, 'merge.ready');
    act(() => selectRun(RUN));
    renderApp('diff');
    await at('diff');
    await waitFor(() => expect(within(screenOf('diff')).getByRole('button', { name: '签名合入' })).toBeTruthy(), LAZY);
    return h;
  }

  /** 签名合入 → 第一段要求确认 → 所见即所签屏等待本机确认。 */
  async function awaitingMerge(): Promise<Harness> {
    const h = await diffReady();
    fireEvent.click(within(screenOf('diff')).getByRole('button', { name: '签名合入' }));
    await signView();
    expect(signingLocked()).toBe(true);
    expect(liveFlowStore.get()).toMatchObject({ awaiting: true, method: 'merge.apply' });
    expect(h.gateway.requests('merge.apply')).toHaveLength(1);
    return h;
  }

  /** 丢弃工作树（部分 T3）→ 第一段要求确认 → 所见即所签屏输入 4 位确认码，等待本机确认。 */
  async function awaitingDiscard(): Promise<Harness> {
    const h = await diffReady();
    fireEvent.click(within(screenOf('diff')).getByRole('button', { name: '丢弃工作树（先建快照）' }));
    await signView();
    expect(liveFlowStore.get()).toMatchObject({ awaiting: true, method: 'worktree.discard' });
    fireEvent.input(screen.getByRole('textbox', { name: '请输入电脑屏幕上显示的 4 位确认码' }), { target: { value: '1234' } });
    await waitFor(() => expect((screen.getByRole('button', { name: ALT_CONFIRM }) as HTMLButtonElement).disabled).toBe(false), LAZY);
    return h;
  }

  async function expectAbandoned(h: Harness, method: string, assertions: number): Promise<void> {
    await waitFor(() => expect(liveFlowStore.get()).toMatchObject({ outcome: 'failed', message: SIGN_TARGET_CHANGED_MESSAGE, awaiting: false }), LAZY);
    expect(signingLocked()).toBe(false);
    const requests = h.gateway.requests(method);
    expect(requests).toHaveLength(1);
    expect(requests.some(isSecondStage)).toBe(false);
    expect(h.gateway.requests().filter(isSecondStage)).toHaveLength(0);
    expect(h.credentials.gets).toHaveLength(assertions);
  }

  it(
    'R4 · a push that drops taskCardId (worktreeId kept) hides the stale preview and 签名合入 at once; discard stays and nothing is sent',
    async () => {
      const h = await diffReady();
      expect(within(screenOf('diff')).getByText('共 1 个文件，全部在写入范围内')).toBeTruthy();
      expect(within(region('合入预览')).getByText('c'.repeat(12))).toBeTruthy();
      const spies = spyRuntime();

      await emit(h.gateway, RUN, NO_CARD, 'merge.ready');
      expect(entryNow(RUN)).toBe('handle');
      await waitFor(() => expect(within(screenOf('diff')).queryByRole('button', { name: '签名合入' })).toBeNull(), LAZY);
      const diff = screenOf('diff');
      expect(within(diff).getByText(`缺少任务卡信息，无法读取合入预览。${DESKTOP_ONLY_MESSAGE}`)).toBeTruthy();
      expect(within(diff).queryByText('共 1 个文件，全部在写入范围内')).toBeNull();
      expect(within(diff).queryByRole('list', { name: '改动文件' })).toBeNull();
      expect(within(region('合入预览')).queryByText('c'.repeat(12))).toBeNull();
      expect(within(diff).queryByText('正在读取合入预览…')).toBeNull();
      // 丢弃工作树只认工作树：照常可用。
      const discard = within(diff).getByRole('button', { name: '丢弃工作树（先建快照）' }) as HTMLButtonElement;
      expect(discard.disabled).toBe(false);

      expect(spies.preview).not.toHaveBeenCalled();
      expect(spies.confirmable).not.toHaveBeenCalled();
      expect(writes(h)).toBe(0);
    },
    FLOW_TIMEOUT,
  );

  const MERGE_CASES: [name: string, summary: Record<string, unknown>][] = [
    ['a merge.ready push drops taskCardId but keeps worktreeId', NO_CARD],
    ['a merge.ready push swaps in another taskCardId', OTHER_CARD],
  ];

  it.each(MERGE_CASES)(
    'R4 · %s while the merge challenge is open: it is aborted — no passkey prompt and zero stage-2 merge.apply frames',
    async (_name, summary) => {
      const h = await awaitingMerge();
      await emit(h.gateway, RUN, summary, 'merge.ready');
      // 事项本身仍可「处理」（主题保留合入动作面）：只有该次合入的目标失效。
      expect(entryNow(RUN)).toBe('handle');
      await expectAbandoned(h, 'merge.apply', 0);
      expect(within(region('签名状态')).getByRole('alert').textContent).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      expect(screen.queryByRole('button', { name: ALT_CONFIRM })).toBeNull();

      await act(async () => {
        await approveLiveSigning();
      });
      expect(h.credentials.gets).toHaveLength(0);
      expect(h.gateway.requests('merge.apply')).toHaveLength(1);
    },
    FLOW_TIMEOUT,
  );

  it.each(MERGE_CASES)(
    'R4 · %s while the stage-2 device signature is pending: the pre-send gate blocks it — zero stage-2 merge.apply frames',
    async (_name, summary) => {
      const h = await awaitingMerge();
      const { signer, finish } = await holdSecondStageSignature(h, 'merge.apply');
      await emit(h.gateway, RUN, summary, 'merge.ready');
      expect(entryNow(RUN)).toBe('handle');
      expect(h.gateway.requests('merge.apply')).toHaveLength(1);

      await finish();
      await expectAbandoned(h, 'merge.apply', 1);
      expect(signer).toHaveBeenCalledTimes(1);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R4 · latch: taskCardId dropped and then restored while the device signature is pending still yields zero stage-2 merge.apply frames',
    async () => {
      const h = await awaitingMerge();
      const { finish } = await holdSecondStageSignature(h, 'merge.apply');
      await emit(h.gateway, RUN, NO_CARD, 'merge.ready');
      await emit(h.gateway, RUN, READY, 'merge.ready');
      await finish();
      await expectAbandoned(h, 'merge.apply', 1);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R4 · control: re-pushing the identical merge.ready while the device signature is pending lets merge.apply through',
    async () => {
      const h = await awaitingMerge();
      const { finish } = await holdSecondStageSignature(h, 'merge.apply');
      await emit(h.gateway, RUN, READY, 'merge.ready');
      await finish();
      await waitFor(() => expect(liveFlowStore.get().outcome).toBe('done'), LAZY);
      const requests = h.gateway.requests('merge.apply');
      expect(requests).toHaveLength(2);
      expect(isSecondStage(requests[1])).toBe(true);
      expect(params(requests[1])).toMatchObject({ runId: RUN, taskCardId: 'card-r4' });
      expect(signingLocked()).toBe(false);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R4 · worktree.discard checks only its own worktree: dropping taskCardId keeps the open discard challenge and it completes',
    async () => {
      const h = await awaitingDiscard();
      await emit(h.gateway, RUN, NO_CARD, 'merge.ready');
      expect(liveFlowStore.get()).toMatchObject({ awaiting: true, outcome: 'none' });
      fireEvent.click(screen.getByRole('button', { name: ALT_CONFIRM }));
      await waitFor(() => expect(liveFlowStore.get().outcome).toBe('done'), LAZY);
      const requests = h.gateway.requests('worktree.discard');
      expect(requests).toHaveLength(2);
      expect(isSecondStage(requests[1])).toBe(true);
      expect(params(requests[1])).toMatchObject({ worktreeId: 'wt-r4', snapshot: true });
      expect(h.gateway.requests('merge.apply')).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );

  it(
    'R4 · worktree.discard is abandoned when a push swaps in another worktree — no passkey prompt and zero stage-2 frames',
    async () => {
      const h = await awaitingDiscard();
      await emit(h.gateway, RUN, OTHER_WORKTREE, 'merge.ready');
      await expectAbandoned(h, 'worktree.discard', 0);
    },
    FLOW_TIMEOUT,
  );

  // ── R5：已批准的 merge.apply 未带尝试 / 目标工作树，推送带来畸形值——绝不因「都未携带」放行 ──

  const MALFORMED: [name: string, summary: Record<string, unknown>][] = [
    ['attempt: "2" (a string)', { ...READY, attempt: '2' }],
    ['attempt: -1 (negative)', { ...READY, attempt: -1 }],
    ['targetWorktreeId: 123 (a number)', { ...READY, targetWorktreeId: 123 }],
    ['targetWorktreeId: "" (empty)', { ...READY, targetWorktreeId: '' }],
  ];

  /** 已批准（第一段已发出）的 merge.apply 未带 attempt / targetWorktreeId。 */
  function expectNoAttemptOrTarget(h: Harness): void {
    const [first] = h.gateway.requests('merge.apply');
    expect(params(first)).not.toHaveProperty('attempt');
    expect(params(first)).not.toHaveProperty('targetWorktreeId');
  }

  it.each(MALFORMED)(
    'R5 · a merge.ready push with malformed %s while the merge challenge is open: it is aborted — no passkey prompt and zero stage-2 merge.apply frames',
    async (_name, summary) => {
      const h = await awaitingMerge();
      expectNoAttemptOrTarget(h);
      await emit(h.gateway, RUN, summary, 'merge.ready');
      // 事项本身仍可「处理」（畸形的尝试 / 目标工作树不影响主题）：只有该次合入的目标失效。
      expect(entryNow(RUN)).toBe('handle');
      await expectAbandoned(h, 'merge.apply', 0);
      expect(within(region('签名状态')).getByRole('alert').textContent).toBe(SIGN_TARGET_CHANGED_MESSAGE);
      await act(async () => {
        await approveLiveSigning();
      });
      expect(h.credentials.gets).toHaveLength(0);
      expect(h.gateway.requests('merge.apply')).toHaveLength(1);
    },
    FLOW_TIMEOUT,
  );

  it.each(MALFORMED)(
    'R5 · a merge.ready push with malformed %s while the stage-2 device signature is pending (then restored): the latch trips — zero stage-2 merge.apply frames',
    async (_name, summary) => {
      const h = await awaitingMerge();
      expectNoAttemptOrTarget(h);
      const { signer, finish } = await holdSecondStageSignature(h, 'merge.apply');
      await emit(h.gateway, RUN, summary, 'merge.ready');
      expect(entryNow(RUN)).toBe('handle');
      // 随后推送恢复原状：闩已永久置位，发送闸仍拦下第二段。
      await emit(h.gateway, RUN, READY, 'merge.ready');
      expect(h.gateway.requests('merge.apply')).toHaveLength(1);
      await finish();
      await expectAbandoned(h, 'merge.apply', 1);
      expect(signer).toHaveBeenCalledTimes(1);
      expect(h.gateway.requests('merge.apply').filter(isSecondStage)).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── R5：差异屏快速切换卡片——先发后至的旧预览绝不覆盖当前卡片 ─────────────────────────────────

describe('R5: a slow merge preview for an earlier card never overwrites the card now on the diff screen', () => {
  const SLOW = 'run-r5-slow';
  const FAST = 'run-r5-fast';
  const previewOf = (runId: string) =>
    ok({
      outputsDigest: (runId === SLOW ? 'e' : 'f').repeat(64),
      targetHead: '0'.repeat(40),
      targetState: 'clean',
      files: [{ path: `src/${runId}.ts`, inScope: true }],
      nextCursor: null,
    });

  it(
    'slow preview A → switch to B → B resolves → A resolves later: B stays displayed with its preview and 签名合入',
    async () => {
      const h = await boot({
        respond: script({
          'inbox.list': listing(card(SLOW, 'merge'), card(FAST, 'merge')),
          'merge.preview': (request) => previewOf(String(params(request).runId)),
        }),
      });
      await emit(h.gateway, SLOW, { type: 'merge.ready', runId: SLOW, taskCardId: 'card-slow', worktreeId: 'wt-slow' }, 'merge.ready');
      await emit(h.gateway, FAST, { type: 'merge.ready', runId: FAST, taskCardId: 'card-fast', worktreeId: 'wt-fast' }, 'merge.ready');

      const runtime = liveRuntime();
      if (!runtime) throw new Error('live runtime is not running');
      const original = runtime.previewMerge.bind(runtime);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let settleSlow: (value: unknown) => void = () => undefined;
      const slowSettled = new Promise<unknown>((resolve) => {
        settleSlow = resolve;
      });
      // A 的预览挂起到 gate 放行；B 的预览照常经网关返回。
      const preview = vi.spyOn(runtime, 'previewMerge').mockImplementation(async (request) => {
        if (request.runId !== SLOW) return original(request);
        await gate;
        const result = await original(request);
        settleSlow(result);
        return result;
      });

      act(() => selectRun(SLOW));
      renderApp('diff');
      await at('diff');
      await waitFor(() => expect(preview).toHaveBeenCalledTimes(1), LAZY);
      expect(within(screenOf('diff')).getByText('正在读取合入预览…')).toBeTruthy();

      // 用户切到 B：B 的预览先返回并上屏。
      act(() => selectRun(FAST));
      await waitFor(() => expect(within(screenOf('diff')).getByRole('button', { name: '签名合入' })).toBeTruthy(), LAZY);
      expect(preview).toHaveBeenCalledTimes(2);
      expect(preview.mock.calls.map(([request]) => request.runId)).toEqual([SLOW, FAST]);
      expect(within(region('合入预览')).getByText('f'.repeat(12))).toBeTruthy();

      // A 的预览随后才返回：序号已不是该键最新一次的查询，结果被丢弃，B 仍完整上屏。
      await act(async () => {
        release();
        await slowSettled;
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(await slowSettled).toMatchObject({ outputsDigest: 'e'.repeat(64) });
      expect(liveQueryStore.get()['diff.preview']).toMatchObject({ status: 'ready', data: { runId: FAST, taskCardId: 'card-fast' } });
      const diff = screenOf('diff');
      expect(region('合入预览').getAttribute('data-run')).toBe(FAST);
      expect(within(region('合入预览')).getByText('f'.repeat(12))).toBeTruthy();
      expect(within(region('合入预览')).queryByText('e'.repeat(12))).toBeNull();
      expect(within(diff).getByText(`src/${FAST}.ts`)).toBeTruthy();
      expect(within(diff).queryByText(`src/${SLOW}.ts`)).toBeNull();
      expect(within(diff).queryByText('正在读取合入预览…')).toBeNull();
      expect(within(diff).getByRole('button', { name: '签名合入' })).toBeTruthy();
      expect(preview).toHaveBeenCalledTimes(2);
      expect(writes(h)).toBe(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── R3：熔断屏的预算维度 ──────────────────────────────────────────────────────────────

describe('R3: the fuse screen (M4Fuse) keeps budget dimensions explicit', () => {
  const TOKENS = { consumed: 90_000, consumedTokens: 90_000, maxTokens: 100_000 };
  const CASES: [name: string, kind: string, fields: Record<string, unknown>, notice: string, ring: string | null, text: string | null][] = [
    [
      'dims [cost] with totals',
      'budget.exceeded',
      { ...TOKENS, dims: ['cost'], consumedCostMicroUsd: 1_200_000, maxCostMicroUsd: 5_000_000 },
      '维度：成本 · 成本：已用 $1.20 / $5.00（24%）',
      '成本预算已用 24%',
      '成本：已用 $1.20 / $5.00',
    ],
    ['exceededDims [cost] with an unknown cost', 'budget.exceeded', { ...TOKENS, exceededDims: ['cost'], costUnknown: true }, '维度：成本 · 成本未知', null, null],
    ['a cost-only warning with an unknown cost', 'budget.warn', { ...TOKENS, dims: ['cost'], costUnknown: true }, '维度：成本 · 成本未知', null, null],
    [
      'legacy bare {consumedTokens, maxTokens}',
      'budget.exceeded',
      { consumedTokens: 90_000, maxTokens: 100_000 },
      'Token 用量：已用 90,000 / 100,000（90%）',
      'Token 预算已用 90%',
      'Token 用量：已用 90,000 / 100,000',
    ],
  ];

  it.each(CASES)(
    '%s: the notice, ring gauge and usage line name the right dimension',
    async (_name, kind, fields, notice, ring, text) => {
      const runId = 'run-fuse-dim';
      const h = await boot({ respond: script({ 'inbox.list': listing(card(runId, 'decide')) }) });
      await emit(h.gateway, runId, summaryOf(kind, runId, { opens: 'budget', ...fields }), kind);
      act(() => selectRun(runId));
      renderApp('budget');
      const el = await at('budget');
      const head = el.querySelector(`section.card[data-run="${runId}"]`);
      if (!(head instanceof HTMLElement)) throw new Error('missing fuse card');
      expect(within(head).getByText(notice)).toBeTruthy();
      const gauge = head.querySelector('figure.ring');
      if (ring === null) {
        // 成本未知：不画环形仪，也绝不拿 Token 用量顶替。
        expect(gauge).toBeNull();
      } else {
        expect(gauge?.getAttribute('aria-label')).toBe(ring);
        expect(within(head).getByText(text ?? '')).toBeTruthy();
      }
      if (notice.startsWith('维度：成本')) {
        // 成本维度：整屏绝不出现 Token 用量、Token 百分比或 Token 数，也不提供追加 Token 上限的控件。
        expect(el.textContent).not.toMatch(/Token|90%|90,000|100,000/);
        expect(el.querySelector('input[type="range"]')).toBeNull();
      } else {
        // 旧版只有 Token 字段：明确标注 Token，绝不冒充成本、也不声称维度。
        expect(head.textContent).not.toMatch(/成本|\$|维度/);
      }
      expect(writes(h)).toBe(0);
    },
    FLOW_TIMEOUT,
  );
});

// ── R3：360px 版式（渲染后的 DOM + 真实样式表，computed style） ───────────────────────────

const COMPANION = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STYLES = ['tokens.css', 'base.css', 'screens.css']
  .map((name) => readFileSync(join(COMPANION, 'src', 'styles', name), 'utf8'))
  .join('\n');

/** 把真实样式表挂进 jsdom 文档（getComputedStyle 据此按规则计算）；返回卸载函数。 */
function mountStyles(): () => void {
  const style = document.createElement('style');
  style.textContent = STYLES;
  document.head.append(style);
  return () => style.remove();
}

/**
 * 渲染后的 DOM 中，选项列表 / 主题说明 / 卡片 / 收件箱卡片 / 徽标及其子孙里凡单行（nowrap / pre）的元素都受容器约束
 * （至多与容器同宽、超出裁切并以省略号收尾）；容器本身可收缩换行。返回单行元素个数（> 0 证明样式表确已生效）。
 */
function expectNarrowSafe(root: HTMLElement): number {
  const scope = '.option-list, .option-list *, .theme-notice, .card, .card *, .inbox-card, .inbox-card *, .pill, .tier';
  let single = 0;
  for (const el of new Set(root.querySelectorAll<HTMLElement>(scope))) {
    const style = getComputedStyle(el);
    const whiteSpace = style.getPropertyValue('white-space');
    if (whiteSpace !== 'nowrap' && whiteSpace !== 'pre') continue;
    single += 1;
    expect({
      element: el.className,
      maxWidth: style.getPropertyValue('max-width'),
      overflow: style.getPropertyValue('overflow'),
      textOverflow: style.getPropertyValue('text-overflow'),
    }).toEqual({ element: el.className, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' });
  }
  for (const el of root.querySelectorAll<HTMLElement>('.option-list, .theme-notice, .card, .inbox-card, .option')) {
    const style = getComputedStyle(el);
    expect(style.getPropertyValue('overflow-wrap'), el.className).toBe('anywhere');
    expect(style.getPropertyValue('min-width'), el.className).toMatch(/^0(px)?$/);
  }
  return single;
}

describe('R3: 360 px layout — no unbounded single-line element in the rendered inbox, decision and fuse screens', () => {
  it(
    'pills / tiers are bounded and option lists, notices and cards wrap (computed style over the real stylesheets)',
    async () => {
      const unmount = mountStyles();
      try {
        const h = await boot({ respond: script({ 'inbox.list': listing(card('run-lay-dec', 'decide'), card('run-lay-fuse', 'decide')) }) });
        await emit(
          h.gateway,
          'run-lay-dec',
          summaryOf('decision.pending', 'run-lay-dec', {
            decisionId: 'dec-lay',
            kind: 'sandbox_unavailable',
            state: 'pending',
            rev: 1,
            options: [typed('wait_and_resume', true), typed(WEAK_ISOLATION), { id: 'stop', title: '停止编排并保留全部现场，稍后在电脑上逐项复核每一个中断的步骤与产出' }],
          }),
          'decision.pending',
        );
        await emit(
          h.gateway,
          'run-lay-fuse',
          summaryOf('budget.exceeded', 'run-lay-fuse', { opens: 'budget', exceededDims: ['tokens', 'cost'], costUnknown: true, consumedTokens: 123_456_789, maxTokens: 987_654_321 }),
          'budget.exceeded',
        );
        renderApp('inbox');
        const inbox = await at('inbox');
        expect(inbox.querySelectorAll('.inbox-card').length).toBeGreaterThan(0);
        expect(expectNarrowSafe(inbox)).toBeGreaterThan(0);

        act(() => selectRun('run-lay-dec'));
        const decision = await navigate('decision');
        expect(decision.querySelectorAll('.option-list')).toHaveLength(2);
        expect(within(decision).getByText('仅限电脑')).toBeTruthy();
        expect(expectNarrowSafe(decision)).toBeGreaterThan(0);

        act(() => selectRun('run-lay-fuse'));
        const fuse = await navigate('budget');
        expect(within(fuse).getByText('维度：Token、成本 · 成本未知 · Token 用量：已用 123,456,789 / 987,654,321（12%）')).toBeTruthy();
        expect(expectNarrowSafe(fuse)).toBeGreaterThan(0);
      } finally {
        unmount();
      }
    },
    FLOW_TIMEOUT,
  );
});
