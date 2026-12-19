// M3-P01 · 收件箱十类主题与只读兜底（纯函数 + 小部件渲染；jsdom，零网络 I/O）：
// - companion_outbox.kind 十类逐一映射：徽标（形状符号 + 文字）、缺省标题 / 去向 / 档位、状态说明、手机上允许的动作与入口；
// - run.state 两种形态：标准 {state, interrupted} 与换席投影 {reason: seat_switched, fromProvider, toProvider}——厂商名只经
//   白名单展示，绝不直出账号、设备主机名或项目文本（摘要里的 title / detail 原文同样不读）；
// - verify.result（status / level / attempt / round）、budget.warn / budget.exceeded（consumed / consumedTokens / maxTokens /
//   dims / exceededDims / costUnknown / 成本金额 / opens = budget）的安全投影；device.updated 只给中性的策略变化说明；
// - 未识别 event.kind、未知决策类型、摘要异常（非对象 / 数组 / 越界 / 无法序列化 / type 或 runId 不一致）→ 只读兜底：
//   不抛错、不交出任何决策 / 合入 / 停止字段、收件箱不给处理入口；
// - R2 失败即关闭：决策字段不完整（缺 decisionId / rev 非整数 / options 非数组 / 过滤后无可选项）、merge.ready 携带的任务卡 /
//   工作树标识不合法、merge.applied 缺合入记录 → 只读；未知选项标识一律丢弃；
// - R3 · merge.ready：网关现口径 {type, runId}（不带任务卡 / 工作树）→ 只读「查看」差异屏（无合入动作）；带权威标识 →「处理」；
// - R3 · 预算维度：后端给出 dims / exceededDims / costUnknown / 成本金额时 budgetOf / budgetNotice 只说成本维度（绝不借 Token
//   百分比）；旧版只有 {consumedTokens, maxTokens} 时明确标注「Token 用量」；
// - R3 · 360px：样式表中任何单行（white-space: nowrap）规则都受容器约束（至多同宽、超出裁切），pre 只出现在横向滚动容器内；
// - 弱隔离运行（run_weak_isolation）：整项指向时只读，单个选项（含选项元数据）指向时只展示、不进入可选列表；
// - unlimited_this_run：只在电脑冻结的选项列表中出现时才可选，绝不补造；可提交与否由唯一的 unlimitedEligible() 判定
//   （非需回电脑 + T2 能力：已注册 Passkey 且档位上限 ≥ T2）；
// - 没有收件箱卡片的运行的最新推送：liveUpdates() 只读动态（entry = none），渲染零链接零按钮；
// - RELIST_KINDS：会改变卡片集合的主题到达即重拉（事件驱动），进度类主题不重拉；
// - 样式：主题徽标与说明只引用 tokens.css 的颜色变量、不新增字号字面量，并带 360px 窄屏换行约束（零横向溢出）。

import { cleanup, render } from '@testing-library/preact';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { inboxEventSummary } from '../../src/app/inbox';
import { RELIST_KINDS } from '../../src/app/live-runtime';
import { liveDetailOf, liveItems, liveUpdates, unlimitedEligible, type LiveDetail, type LiveItem } from '../../src/app/live-ui';
import {
  budgetGauge,
  budgetNotice,
  budgetOf,
  CHOICE_LABEL,
  DEVICE_UPDATED_NOTICE,
  INCOMPLETE_REASON,
  inboxEventTheme,
  MALFORMED_REASON,
  MAX_SUMMARY_BYTES,
  parseOptions,
  THEME_KINDS,
  UNKNOWN_DECISION_REASON,
  UNKNOWN_KIND_REASON,
  UNLIMITED_THIS_RUN,
  WEAK_ISOLATION,
  WEAK_ISOLATION_REASON,
  type InboxTheme,
} from '../../src/app/themes';
import type { CompanionDevice } from '../../src/ccp/bindings/CompanionDevice';
import type { InboxCard } from '../../src/ccp/bindings/InboxCard';
import type { InboxEvent } from '../../src/ccp/bindings/InboxEvent';
import { LiveUpdates } from '../../src/components/ui/LiveBits';
import { ThemeBadge, ThemeLine } from '../../src/components/ui/ThemeBadge';

const COMPANION = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCREENS_CSS = readFileSync(join(COMPANION, 'src', 'styles', 'screens.css'), 'utf8');
const BASE_CSS = readFileSync(join(COMPANION, 'src', 'styles', 'base.css'), 'utf8');
const TOKENS_CSS = readFileSync(join(COMPANION, 'src', 'styles', 'tokens.css'), 'utf8');

const RUN = 'run-m3';
const CARD: InboxCard = { runId: RUN, segment: 'decide', queuedBehind: 0, externalApprovalOnly: false };
const PC_ONLY: InboxCard = { runId: RUN, segment: 'pc_only', queuedBehind: 0, externalApprovalOnly: true };

function event(kind: string, summary: unknown, extra: Partial<InboxEvent> = {}): InboxEvent {
  return { seq: 1, kind, projectId: 'demo-api', runId: RUN, summary, ...extra };
}

function itemOf(input: InboxEvent, card: InboxCard = CARD): LiveItem {
  const [item] = liveItems([card], [input]);
  return item;
}

/** 处理屏可用来渲染提交动作的全部字段一律为空。 */
function expectNoActionFields(detail: LiveDetail): void {
  expect(detail).toMatchObject({
    decisionId: null,
    rev: null,
    options: [],
    blockedOptions: [],
    optionsListed: false,
    worktreeId: null,
    runState: null,
    remoteJobId: null,
    priorSummaryDigest: null,
    priorJob: null,
    canMerge: false,
    canRollback: false,
  });
}

/** 电脑下发的选项（网关投影口径：title 与 id 相同，只有类型化字段）。 */
const typed = (id: string, recommended = false) => ({ id, title: id, recommended });

/** 有效的待拍板决策字段（网关 decision_fields 同口径）。 */
const PENDING = { decisionId: 'dec-v', kind: 'step_failure', state: 'pending', rev: 1, options: [typed('retry_step', true), typed('stop')] };

function device(patch: Partial<CompanionDevice> = {}): CompanionDevice {
  return {
    displayName: 'demo-phone',
    tierMax: 't2',
    scopes: ['demo-api'],
    allowTaskDispatch: true,
    maxTaskBudgetTokens: 200_000,
    grants: [],
    webauthnRegistered: true,
    requireWebauthnT2: true,
    ...patch,
  };
}

afterEach(() => {
  cleanup();
});

// ── 十类主题 ──────────────────────────────────────────────────────────────────────

describe('M3 themes: every companion_outbox.kind maps to a labelled, shaped theme', () => {
  it('covers exactly the ten outbox kinds', () => {
    expect([...THEME_KINDS].sort()).toEqual(
      [
        'budget.exceeded',
        'budget.warn',
        'decision.pending',
        'decision.resolved',
        'device.updated',
        'merge.applied',
        'merge.ready',
        'merge.rolled_back',
        'run.state',
        'verify.result',
      ].sort(),
    );
  });

  it('1a · run.state {state, interrupted}: natural status notice, run control only, read-only view entry', () => {
    const input = event('run.state', { type: 'run.state', runId: RUN, state: 'execution', interrupted: 2 });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'run.state', label: '运行状态', glyph: '●', readOnlyReason: null });
    expect(theme.notice).toBe('正在执行，2 个步骤中断');
    // 不附带决策字段的运行状态只是状态说明：不给拍板，收件箱给只读「查看」。
    expect(theme.actions.has('decision')).toBe(false);
    expect(theme.actions.has('run')).toBe(true);
    expect(itemOf(input).entry).toBe('view');
    expect(inboxEventSummary(input)).toEqual({ title: '运行状态有更新', detail: '', tier: 't1', opens: 'decision' });
    const detail = liveDetailOf(input);
    expect(detail.runState).toBe('execution');
    expect(detail.decisionId).toBeNull();
    expect(detail.seatSwitch).toBeNull();
  });

  it('1b · run.state seat_switched: shows the provider transition and never the account, host, device or project text', () => {
    const CANARIES = ['CANARY-TITLE-7f3c', 'CANARY-DETAIL-91ab', 'acct-7f3c9e', 'build-box-03.corp.example', 'iphone-of-alice', '支付重构草案'];
    const input = event('run.state', {
      type: 'run.state',
      runId: RUN,
      reason: 'seat_switched',
      fromProvider: 'anthropic',
      toProvider: 'openai',
      // 即使电脑侧多给了字段，界面也只认白名单厂商名：标题 / 说明 / 账号 / 设备 / 主机 / 项目原文一律不读。
      title: CANARIES[0],
      detail: CANARIES[1],
      accountId: CANARIES[2],
      deviceHost: CANARIES[3],
      device: CANARIES[4],
      projectText: `内部项目：${CANARIES[5]}`,
      note: CANARIES[1],
      remaining: CANARIES[0],
    });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'run.state', glyph: '⇄', title: '已自动切换模型', readOnlyReason: null });
    expect(theme.notice).toBe('模型已切换：Anthropic → OpenAI');
    expect(liveDetailOf(input).seatSwitch).toEqual({ from: 'Anthropic', to: 'OpenAI' });
    expect(inboxEventSummary(input)).toEqual({ title: '已自动切换模型', detail: '', tier: 't1', opens: 'decision' });
    // 只是状态说明：收件箱给只读「查看」，不交出任何决策字段。
    expect(theme.actions.has('decision')).toBe(false);
    expect(itemOf(input).entry).toBe('view');
    expect(liveDetailOf(input)).toMatchObject({ decisionId: null, options: [], canMerge: false, canRollback: false, note: null, remaining: null });

    const projected = JSON.stringify([theme.notice, theme.title, inboxEventSummary(input), liveDetailOf(input), itemOf(input).summary]);
    for (const canary of CANARIES) expect(projected).not.toContain(canary);

    const line = render(<ThemeLine theme={theme} />);
    const updates = render(<LiveUpdates updates={liveUpdates([], [input])} />);
    for (const container of [line.container, updates.container]) {
      const text = container.textContent ?? '';
      expect(text).toContain('Anthropic → OpenAI');
      for (const canary of CANARIES) expect(text).not.toContain(canary);
    }
  });

  it('1c · run.state seat_switched with a provider outside the whitelist renders a neutral family name', () => {
    const theme = inboxEventTheme(
      event('run.state', { reason: 'seat_switched', fromProvider: 'acct-9@internal-gw', toProvider: 42 }),
    );
    expect(theme.notice).toBe('模型已切换：其他模型 → 其他模型');
    expect(theme.notice).not.toContain('internal-gw');
  });

  it('1d · run.state carrying the typed fields of a pending decision is handled like the decision', () => {
    const input = event('run.state', { type: 'run.state', runId: RUN, ...PENDING });
    expect(inboxEventTheme(input).actions.has('decision')).toBe(true);
    expect(itemOf(input).entry).toBe('handle');
    expect(liveDetailOf(input)).toMatchObject({ decisionId: 'dec-v', rev: 1, optionsListed: true });
  });

  it('2 · decision.pending: typed decision kind, natural option labels, handled on the phone', () => {
    const input = event('decision.pending', {
      type: 'decision.pending',
      runId: RUN,
      decisionId: 'dec-1',
      kind: 'step_failure',
      state: 'pending',
      rev: 2,
      options: [typed('retry_step', true), typed('stop')],
    });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'decision.pending', label: '待拍板', glyph: '◆', decisionKind: 'step_failure' });
    expect(theme.notice).toBe('决策类型：步骤失败');
    const detail = liveDetailOf(input);
    expect(detail).toMatchObject({ decisionId: 'dec-1', rev: 2, optionsListed: true, runState: null });
    expect(detail.options.map((option) => [option.id, option.title, option.recommended])).toEqual([
      ['retry_step', '重试该步骤', true],
      ['stop', '停止编排', false],
    ]);
    const item = itemOf(input);
    expect(item.entry).toBe('handle');
    expect(item.summary).toMatchObject({ title: '有一项决策等你拍板', tier: 't1', opens: 'decision' });
  });

  it('3 · decision.resolved: receipt only — no decision fields, read-only view entry', () => {
    const input = event('decision.resolved', {
      type: 'decision.resolved',
      runId: RUN,
      decisionId: 'dec-1',
      kind: 'step_failure',
      state: 'resolved',
      rev: 3,
      options: [typed('retry_step', true)],
    });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'decision.resolved', label: '已拍板', glyph: '✓', notice: '该决策已处理' });
    expect(theme.actions.has('decision')).toBe(false);
    const detail = liveDetailOf(input);
    expect(detail).toMatchObject({ decisionId: null, rev: null, options: [], optionsListed: false });
    expect(itemOf(input).entry).toBe('view');
    expect(inboxEventSummary(input).tier).toBe('t0');
  });

  it('4 · merge.ready: opens the diff screen and allows merge / discard only', () => {
    const input = event('merge.ready', { type: 'merge.ready', runId: RUN, taskCardId: 'card-2', attempt: 1, worktreeId: 'wt-2' });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'merge.ready', label: '待合入', glyph: '⇥' });
    expect(inboxEventSummary(input)).toMatchObject({ title: '产出待合入', tier: 't2', opens: 'diff' });
    const detail = liveDetailOf(input);
    expect(detail).toMatchObject({ canMerge: true, canRollback: false, worktreeId: 'wt-2', taskCardId: 'card-2', decisionId: null });
    expect(itemOf(input).entry).toBe('handle');
  });

  it('5 · merge.applied: rollback only (never a second merge)', () => {
    const input = event('merge.applied', {
      type: 'merge.applied',
      runId: RUN,
      mergeId: 'merge-1',
      postMergeState: 'applied',
      worktreeId: 'wt-2',
    });
    expect(inboxEventTheme(input)).toMatchObject({ kind: 'merge.applied', label: '已合入', glyph: '✓' });
    const detail = liveDetailOf(input);
    expect(detail).toMatchObject({ canMerge: false, canRollback: true, mergeId: 'merge-1', postMergeState: 'applied', worktreeId: null });
    expect(itemOf(input).entry).toBe('handle');
  });

  it('6 · merge.rolled_back: receipt only, neither merge nor rollback', () => {
    const input = event('merge.rolled_back', { type: 'merge.rolled_back', runId: RUN, mergeId: 'merge-1', postMergeState: 'applied' });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'merge.rolled_back', label: '已回滚', glyph: '↺', notice: '此次合入已回滚' });
    const detail = liveDetailOf(input);
    expect(detail).toMatchObject({ canMerge: false, canRollback: false, rolledBack: true });
    expect(itemOf(input).entry).toBe('view');
    expect(inboxEventSummary(input).tier).toBe('t0');
  });

  it('7a · verify.result: status / level / attempt / round become a shaped badge and a natural notice', () => {
    const input = event('verify.result', { type: 'verify.result', runId: RUN, status: 'failed', level: 'unit', attempt: 2, round: 1 });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'verify.result', label: '验证未通过', glyph: '✕', tone: 'risk' });
    expect(theme.notice).toBe('单元测试 · 第 2 次尝试 · 第 1 轮');
    expect(liveDetailOf(input).verify).toEqual({ status: 'failed', level: 'unit', attempt: 2, round: 1 });
    expect(itemOf(input).entry).toBe('view');
    for (const [status, label, glyph] of [
      ['passed', '验证通过', '✓'],
      ['running', '验证进行中', '…'],
      ['timed_out', '验证超时', '✕'],
      ['skipped', '验证已跳过', '–'],
      ['errored', '验证出错', '✕'],
    ] as const) {
      expect(inboxEventTheme(event('verify.result', { status }))).toMatchObject({ label, glyph });
    }
  });

  it('7b · verify.result with out-of-enum or unsafe values projects nothing raw', () => {
    const input = event('verify.result', { status: '<img src=x>', level: 'rm -rf /', attempt: -1, round: 1.5 });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ label: '验证结果', glyph: '▲', tone: 'info', notice: null, readOnlyReason: null });
    expect(liveDetailOf(input).verify).toEqual({ status: null, level: null, attempt: null, round: null });
  });

  it('8 · budget.warn: token-only usage is explicitly labelled as tokens, opens the budget screen read-only', () => {
    const input = event('budget.warn', {
      type: 'budget.warn',
      runId: RUN,
      opens: 'budget',
      consumed: 80_000,
      consumedTokens: 80_000,
      maxTokens: 100_000,
    });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'budget.warn', label: '预算预警', glyph: '▲', tone: 'warn' });
    expect(theme.notice).toBe('Token 用量：已用 80,000 / 100,000（80%）');
    expect(inboxEventSummary(input)).toMatchObject({ title: '预算即将用尽', opens: 'budget', tier: 't0' });
    const detail = liveDetailOf(input);
    expect(detail).toMatchObject({ consumedTokens: 80_000, maxTokens: 100_000, decisionId: null, options: [] });
    expect(itemOf(input).entry).toBe('view');
    // 只有 consumed（旧版投影）时同样给出用量。
    expect(liveDetailOf(event('budget.warn', { consumed: 5, maxTokens: 10 })).consumedTokens).toBe(5);
  });

  it('9 · budget.exceeded: frozen decision options, including unlimited_this_run, are handled on the budget screen', () => {
    const input = event('budget.exceeded', {
      type: 'budget.exceeded',
      runId: RUN,
      opens: 'budget',
      tier: 't2',
      consumed: 100_000,
      consumedTokens: 100_000,
      maxTokens: 100_000,
      decisionId: 'dec-9',
      kind: 'budget_exceeded',
      state: 'pending',
      rev: 0,
      options: [typed('raise_budget'), typed(UNLIMITED_THIS_RUN), typed('stop')],
    });
    const theme = inboxEventTheme(input);
    expect(theme).toMatchObject({ kind: 'budget.exceeded', label: '超出预算', glyph: '■', tone: 'risk', decisionKind: 'budget_exceeded' });
    expect(theme.notice).toBe('Token 用量：已用 100,000 / 100,000（100%）');
    const detail = liveDetailOf(input);
    expect(detail).toMatchObject({ decisionId: 'dec-9', rev: 0, optionsListed: true, consumedTokens: 100_000, maxTokens: 100_000 });
    expect(detail.options.map((option) => option.id)).toEqual(['raise_budget', UNLIMITED_THIS_RUN, 'stop']);
    expect(detail.options.find((option) => option.id === UNLIMITED_THIS_RUN)?.title).toBe('本次运行不限预算');
    expect(itemOf(input)).toMatchObject({ entry: 'handle', summary: { opens: 'budget', tier: 't2' } });
    // 尚无待拍板决策的超出预算（网关只给用量）：只是状态说明，只读「查看」。
    const notice = event('budget.exceeded', { opens: 'budget', consumed: 10, consumedTokens: 10, maxTokens: 10 });
    expect(inboxEventTheme(notice)).toMatchObject({ readOnlyReason: null, notice: 'Token 用量：已用 10 / 10（100%）' });
    expect(itemOf(notice).entry).toBe('view');
  });

  it('10 · device.updated: a neutral, project-wide policy notice that never claims what this device may do', () => {
    for (const allowTaskDispatch of [true, false, undefined]) {
      const input = { seq: 4, kind: 'device.updated', projectId: 'demo-api', summary: { type: 'device.updated', allowTaskDispatch } };
      const theme = inboxEventTheme(input);
      expect(theme).toMatchObject({ kind: 'device.updated', label: '设备授权', glyph: '◎', readOnlyReason: null });
      expect(theme.notice).toBe(DEVICE_UPDATED_NOTICE);
      expect(theme.title).not.toContain('本设备');
      expect(`${theme.notice}`).not.toMatch(/允许本设备|关闭本设备/);
      expect(theme.actions.size).toBe(0);
      // 不属于任何运行：不改写任何卡片，也不进只读动态；界面层不从该事件推断本机的下发开关（以 hello.device 为准）。
      expect(liveItems([CARD], [input])[0]).toMatchObject({ event: null, entry: 'handle' });
      expect(liveUpdates([], [input])).toEqual([]);
      expect('allowTaskDispatch' in liveDetailOf(input)).toBe(false);
    }
  });

  it('every theme badge pairs a shape glyph with a natural-language label (never colour alone)', () => {
    const samples: InboxTheme[] = [
      ...THEME_KINDS.map((kind) => inboxEventTheme(event(kind, {}))),
      inboxEventTheme(event('run.state', { reason: 'seat_switched', fromProvider: 'google', toProvider: 'xai' })),
      inboxEventTheme(event('totally.new.kind', {})),
      inboxEventTheme(event('decision.pending', 'not an object')),
    ];
    for (const theme of samples) {
      const { container, unmount } = render(<ThemeBadge theme={theme} />);
      const glyph = container.querySelector('.theme-glyph');
      expect(glyph?.textContent?.trim()).not.toBe('');
      expect(glyph?.getAttribute('aria-hidden')).toBe('true');
      const label = (container.textContent ?? '').replace(glyph?.textContent ?? '', '').trim();
      expect(label).toBe(theme.label);
      expect(label).toMatch(/[一-鿿]/);
      unmount();
    }
  });

  it('copy stays natural: no snake_case identifiers leak into labels, notices or reasons', () => {
    const inputs = [
      event('run.state', { state: 'awaiting_decision', interrupted: 1 }),
      event('decision.pending', { kind: 'sandbox_unavailable', state: 'pending' }),
      event('verify.result', { status: 'timed_out', level: 'integration', attempt: 1 }),
      event('budget.exceeded', { consumedTokens: 1, maxTokens: 2 }),
      event('budget.exceeded', { exceededDims: ['cost'], costUnknown: true }),
      event('decision.pending', { kind: 'brand_new_kind' }),
      event('decision.pending', { choice: WEAK_ISOLATION }),
      event('merge.applied', {}),
    ];
    for (const input of inputs) {
      const theme = inboxEventTheme(input);
      for (const text of [theme.label, theme.title, theme.notice ?? '', theme.readOnlyReason ?? '']) {
        expect(text).not.toMatch(/[a-z]+_[a-z_]+/);
      }
    }
    for (const label of CHOICE_LABEL.values()) expect(label).toMatch(/[一-鿿]/);
  });
});

// ── 只读兜底 ──────────────────────────────────────────────────────────────────────

describe('safe fallbacks: unknown kinds, unknown decision kinds and malformed summaries are read-only', () => {
  const ACTIONABLE = {
    title: '看起来可以拍板的事项',
    tier: 't1',
    opens: 'decision',
    decisionId: 'dec-x',
    rev: 1,
    state: 'running',
    worktreeId: 'wt-x',
    mergeId: 'merge-x',
    postMergeState: 'applied',
    options: [typed('stop', true)],
  };

  it.each(['run.update', 'decision.escalated', 'merge.exploded', '', 'RUN.STATE'])(
    'unknown event.kind %j never crashes and exposes no action',
    (kind) => {
      const input = event(kind, ACTIONABLE);
      const theme = inboxEventTheme(input);
      expect(theme).toMatchObject({ kind: null, label: '未识别事项', glyph: '?', readOnlyReason: UNKNOWN_KIND_REASON });
      expect(theme.actions.size).toBe(0);
      expectNoActionFields(liveDetailOf(input));
      expect(liveDetailOf(input).mergeId).toBeNull();
      expect(itemOf(input).entry).toBe('none');
      expect(() => inboxEventSummary(input)).not.toThrow();
    },
  );

  it.each([
    ['an unknown string', 'quantum_override'],
    ['a number', 42],
    ['an object', { nested: true }],
  ])('an unknown decisionKind (%s) is read-only with the desktop hint', (_name, kind) => {
    for (const field of ['kind', 'decisionKind']) {
      const input = event('decision.pending', { ...ACTIONABLE, [field]: kind });
      const theme = inboxEventTheme(input);
      expect(theme).toMatchObject({ kind: 'decision.pending', readOnlyReason: UNKNOWN_DECISION_REASON, tier: 't0' });
      expectNoActionFields(liveDetailOf(input));
      expect(itemOf(input).entry).toBe('none');
    }
  });

  const circular: Record<string, unknown> = { title: '循环引用' };
  circular.self = circular;

  it.each([
    ['null', null],
    ['a string', '{"decisionId":"dec-x"}'],
    ['a number', 7],
    ['a boolean', true],
    ['an array', [ACTIONABLE]],
    ['an oversized object', { ...ACTIONABLE, title: '长'.repeat(MAX_SUMMARY_BYTES) }],
    ['an object that cannot be serialised (bigint)', { ...ACTIONABLE, rev: 10n }],
    ['a circular object', circular],
    ['a type that disagrees with the event kind', { ...ACTIONABLE, type: 'device.updated' }],
    ['a runId that disagrees with the event', { ...ACTIONABLE, runId: 'run-someone-else' }],
  ])('a malformed summary (%s) never crashes and exposes no action', (_name, summary) => {
    for (const kind of ['decision.pending', 'budget.exceeded', 'merge.ready', 'run.state']) {
      const input = event(kind, summary);
      const theme = inboxEventTheme(input);
      expect(theme).toMatchObject({ kind, label: '摘要异常', glyph: '!', readOnlyReason: MALFORMED_REASON, tier: 't0' });
      expect(theme.actions.size).toBe(0);
      expectNoActionFields(liveDetailOf(input));
      expect(itemOf(input).entry).toBe('none');
      const shown = inboxEventSummary(input);
      // 不采信异常摘要里的任何字段：标题 / 档位取主题缺省。
      expect(shown.title).not.toBe(ACTIONABLE.title);
      expect(shown.title).not.toContain('长长长');
      expect(shown.tier).toBe('t0');
    }
  });

  it('desktop-only cards never get an entry even for actionable themes', () => {
    const input = event('decision.pending', { decisionId: 'dec-1', rev: 1, options: [typed('stop')] });
    expect(itemOf(input, PC_ONLY)).toMatchObject({ desktopOnly: true, entry: 'none' });
  });
});

// ── R2：决策 / 合入字段不完整即失败关闭 ─────────────────────────────────────────────────

describe('R2: incomplete decision or merge fields fail closed', () => {
  it.each([
    ['no decisionId', { ...PENDING, decisionId: undefined }],
    ['an empty decisionId', { ...PENDING, decisionId: '' }],
    ['a numeric decisionId', { ...PENDING, decisionId: 7 }],
    ['no rev', { ...PENDING, rev: undefined }],
    ['a fractional rev', { ...PENDING, rev: 1.5 }],
    ['a negative rev', { ...PENDING, rev: -1 }],
    ['a string rev', { ...PENDING, rev: '1' }],
    ['no options', { ...PENDING, options: undefined }],
    ['options that are an object', { ...PENDING, options: { 0: typed('stop') } }],
    ['options that are a string', { ...PENDING, options: 'stop' }],
    ['an empty options list', { ...PENDING, options: [] }],
    ['only unknown option ids', { ...PENDING, options: [typed('approve'), typed('opt-a'), typed('<script>'), { title: '无标识' }] }],
  ])('decision.pending with %s is read-only: no handle entry and no decision fields', (_name, summary) => {
    for (const kind of ['decision.pending', 'budget.exceeded', 'run.state']) {
      const input = event(kind, { ...summary, kind: kind === 'budget.exceeded' ? 'budget_exceeded' : 'step_failure' });
      const theme = inboxEventTheme(input);
      expect(theme.readOnlyReason, kind).toBe(INCOMPLETE_REASON);
      expect(theme.actions.size).toBe(0);
      expect(theme.tier).toBe('t0');
      expectNoActionFields(liveDetailOf(input));
      expect(itemOf(input).entry).toBe('none');
    }
  });

  it('a decision whose only listed options are weak isolation is read-only for weak isolation', () => {
    const input = event('decision.pending', { ...PENDING, options: [typed(WEAK_ISOLATION)] });
    expect(inboxEventTheme(input).readOnlyReason).toBe(WEAK_ISOLATION_REASON);
    expectNoActionFields(liveDetailOf(input));
    expect(itemOf(input).entry).toBe('none');
  });

  it('unknown option ids are discarded: never listed, never selectable, never blocked', () => {
    const input = event('decision.pending', {
      ...PENDING,
      options: [typed('approve', true), typed('opt-a'), typed('retry_remote'), { id: 42 }, typed('<img src=x>'), typed('stop'), typed('stop')],
    });
    const detail = liveDetailOf(input);
    expect(detail.options.map((option) => option.id)).toEqual(['stop']);
    expect(detail.blockedOptions).toEqual([]);
    expect(itemOf(input).entry).toBe('handle');
    expect(parseOptions([typed('approve'), typed(UNLIMITED_THIS_RUN)]).selectable.map((option) => option.id)).toEqual([UNLIMITED_THIS_RUN]);
    expect(parseOptions('stop')).toEqual({ selectable: [], blocked: [] });
  });

  it('R3 · gateway-realistic merge.ready {type, runId} (no target ids) stays a read-only 查看 entry to the diff screen', () => {
    // companion-test-gateway 现口径只带 runId：不隐藏差异屏入口，但只读——无合入动作、无工作树、零提交字段。
    for (const summary of [{ type: 'merge.ready', runId: RUN }, { attempt: 1 }, { type: 'merge.ready', runId: RUN, taskCardId: null, worktreeId: null }]) {
      const input = event('merge.ready', summary);
      const theme = inboxEventTheme(input);
      expect(theme).toMatchObject({ kind: 'merge.ready', label: '待合入', glyph: '⇥', readOnlyReason: null });
      expect([...theme.actions]).toEqual(['run']);
      const detail = liveDetailOf(input);
      expectNoActionFields(detail);
      expect(detail).toMatchObject({ canMerge: false, canRollback: false, taskCardId: null, worktreeId: null, mergeId: null });
      const item = itemOf(input);
      expect(item.entry).toBe('view');
      expect(item.summary).toMatchObject({ title: '产出待合入', opens: 'diff' });
    }
  });

  it('R3 · enriched merge.ready {type, runId, taskCardId, worktreeId} opens the diff screen as 处理 (merge / discard)', () => {
    const enriched = event('merge.ready', { type: 'merge.ready', runId: RUN, taskCardId: 'card-1', worktreeId: 'wt-1' });
    expect([...inboxEventTheme(enriched).actions].sort()).toEqual(['merge', 'run']);
    expect(liveDetailOf(enriched)).toMatchObject({ canMerge: true, taskCardId: 'card-1', worktreeId: 'wt-1' });
    expect(itemOf(enriched).entry).toBe('handle');
    // 只带其中一个权威标识同样可处理（合入要任务卡、丢弃要工作树，处理屏按缺失字段自行不渲染对应动作）。
    expect(itemOf(event('merge.ready', { worktreeId: 'wt-1' })).entry).toBe('handle');
    expect(itemOf(event('merge.ready', { taskCardId: 'card-1' })).entry).toBe('handle');
    expect(itemOf(event('merge.ready', { taskCardId: 'card-1', worktreeId: null })).entry).toBe('handle');
    // 需回电脑的卡片仍不给任何入口。
    expect(itemOf(enriched, PC_ONLY).entry).toBe('none');
  });

  it('merge.ready carrying malformed target ids and merge.applied without its merge record still fail closed', () => {
    for (const input of [
      event('merge.ready', { taskCardId: '' }),
      event('merge.ready', { taskCardId: 42 }),
      event('merge.ready', { taskCardId: { id: 'card-1' } }),
      event('merge.ready', { taskCardId: ['card-1'] }),
      event('merge.ready', { taskCardId: true }),
      event('merge.ready', { worktreeId: 'w'.repeat(257) }),
      // 一个合法、另一个不合法：同样失败即关闭（绝不挑能用的那个）。
      event('merge.ready', { taskCardId: 'card-1', worktreeId: 7 }),
      event('merge.ready', { taskCardId: 7, worktreeId: 'wt-1' }),
      event('merge.applied', { postMergeState: 'applied' }),
      event('merge.applied', { type: 'merge.applied', runId: RUN }),
    ]) {
      const theme = inboxEventTheme(input);
      expect(theme.readOnlyReason, JSON.stringify(input.summary)).toBe(INCOMPLETE_REASON);
      expect(theme.actions.size).toBe(0);
      expectNoActionFields(liveDetailOf(input));
      expect(itemOf(input).entry).toBe('none');
    }
  });
});

// ── 弱隔离运行与本次不限预算 ─────────────────────────────────────────────────────────────

describe('run_weak_isolation (T3, desktop only) and unlimited_this_run (frozen options only)', () => {
  it.each([
    ['choice', { choice: WEAK_ISOLATION }],
    ['decisionKind', { decisionKind: WEAK_ISOLATION }],
    ['kind', { kind: WEAK_ISOLATION }],
    ['reason', { reason: WEAK_ISOLATION }],
    ['confirmReason', { confirmReason: WEAK_ISOLATION }],
  ])('a decision pointing at weak isolation via %s is blocked as a whole', (_field, marker) => {
    const input = event('decision.pending', { decisionId: 'dec-w', rev: 1, options: [typed('stop')], ...marker });
    const theme = inboxEventTheme(input);
    expect(theme.readOnlyReason).toBe(WEAK_ISOLATION_REASON);
    expect(theme.actions.size).toBe(0);
    expectNoActionFields(liveDetailOf(input));
    expect(itemOf(input).entry).toBe('none');
  });

  it('a weak-isolation option (by id or option metadata) is only shown as blocked, never selectable', () => {
    const input = event('decision.pending', {
      decisionId: 'dec-s',
      kind: 'sandbox_unavailable',
      state: 'pending',
      rev: 4,
      options: [
        typed('wait_and_resume', true),
        typed(WEAK_ISOLATION),
        { id: 'resume', title: '换一种方式运行', confirm: { reason: WEAK_ISOLATION } },
        { id: 'retry_step', title: '轻量隔离', confirmReason: WEAK_ISOLATION },
        // 未知标识即使带弱隔离元数据也一律丢弃（不展示）。
        { id: 'isolate-lite', title: '换一种方式运行', confirm: { reason: WEAK_ISOLATION } },
        typed('stop'),
      ],
    });
    const detail = liveDetailOf(input);
    expect(detail.options.map((option) => option.id)).toEqual(['wait_and_resume', 'stop']);
    expect(detail.blockedOptions.map((option) => option.id)).toEqual([WEAK_ISOLATION, 'resume', 'retry_step']);
    expect(detail.blockedOptions[0].title).toBe('本次以弱隔离运行');
    expect(itemOf(input).entry).toBe('handle');
  });

  it('unlimited_this_run is selectable only when the frozen options list it', () => {
    const base = { decisionId: 'dec-b', kind: 'budget_exceeded', state: 'pending', rev: 0, consumedTokens: 10, maxTokens: 10 };
    const listed = liveDetailOf(event('budget.exceeded', { ...base, options: [typed('raise_budget'), typed(UNLIMITED_THIS_RUN)] }));
    expect(listed.options.some((option) => option.id === UNLIMITED_THIS_RUN)).toBe(true);

    const absent = liveDetailOf(event('budget.exceeded', { ...base, options: [typed('raise_budget'), typed('stop')] }));
    expect(absent.optionsListed).toBe(true);
    expect(absent.options.some((option) => option.id === UNLIMITED_THIS_RUN)).toBe(false);

    // 空列表：没有可选项 → 整项只读，不交出任何字段（绝不补造缺省选项）。
    const empty = event('budget.exceeded', { ...base, options: [] });
    expect(inboxEventTheme(empty).readOnlyReason).toBe(INCOMPLETE_REASON);
    expectNoActionFields(liveDetailOf(empty));

    // 不允许拍板的主题（预算预警）即使摘要里带了选项也一律不交出。
    const warn = liveDetailOf(event('budget.warn', { ...base, options: [typed(UNLIMITED_THIS_RUN)] }));
    expect(warn).toMatchObject({ decisionId: null, options: [], optionsListed: false });
  });

  it('unlimitedEligible: desktop-only, T0 / T1, an unregistered passkey or an unlisted option all refuse', () => {
    const listed = parseOptions([typed('raise_budget'), typed(UNLIMITED_THIS_RUN)]).selectable;
    const unlisted = parseOptions([typed('raise_budget')]).selectable;
    const item = { desktopOnly: false };
    expect(unlimitedEligible(item, device(), listed)).toBe(true);
    expect(unlimitedEligible(item, device({ tierMax: 't3_guarded' }), listed)).toBe(true);
    expect(unlimitedEligible(item, device({ tierMax: 't3_full' }), listed)).toBe(true);
    expect(unlimitedEligible(item, device({ tierMax: 't1' }), listed)).toBe(false);
    expect(unlimitedEligible(item, device({ tierMax: 't0' }), listed)).toBe(false);
    expect(unlimitedEligible(item, device({ webauthnRegistered: false }), listed)).toBe(false);
    expect(unlimitedEligible(item, null, listed)).toBe(false);
    expect(unlimitedEligible({ desktopOnly: true }, device(), listed)).toBe(false);
    expect(unlimitedEligible(item, device(), unlisted)).toBe(false);
  });
});

// ── R2：预算维度 ──────────────────────────────────────────────────────────────────

describe('R2: cost-driven budget events keep their dimension and never borrow the token percentage', () => {
  const TOKENS = { consumed: 90_000, consumedTokens: 90_000, maxTokens: 100_000 };

  it.each([
    ['costUnknown', { ...TOKENS, costUnknown: true }],
    ['used.costUnknown', { ...TOKENS, used: { costUnknown: true } }],
    ['dims [cost] without totals', { ...TOKENS, dims: ['cost'] }],
    ['exceededDims [cost] without totals', { ...TOKENS, exceededDims: ['cost'] }],
    ['exceededDims [cost] with an unknown cost', { ...TOKENS, exceededDims: ['cost'], costUnknown: true, consumedCostMicroUsd: 1, maxCostMicroUsd: 2 }],
  ])('%s → 维度：成本 · 成本未知, with no token percentage and no gauge', (_name, fields) => {
    for (const kind of ['budget.warn', 'budget.exceeded']) {
      const theme = inboxEventTheme(event(kind, fields));
      expect(theme.notice).toBe('维度：成本 · 成本未知');
      expect(theme.notice).not.toContain('%');
      expect(theme.notice).not.toContain('Token');
      expect(budgetGauge(liveDetailOf(event(kind, fields)).budget)).toBeNull();
    }
  });

  it('dims [cost] with valid totals renders the cost amount, cap and cost percentage', () => {
    const fields = { ...TOKENS, dims: ['cost'], consumedCostMicroUsd: 1_200_000, maxCostMicroUsd: 5_000_000 };
    const theme = inboxEventTheme(event('budget.exceeded', fields));
    expect(theme.notice).toBe('维度：成本 · 成本：已用 $1.20 / $5.00（24%）');
    expect(theme.notice).not.toContain('90%');
    expect(budgetGauge(liveDetailOf(event('budget.exceeded', fields)).budget)).toEqual({
      value: 1_200_000,
      max: 5_000_000,
      label: '成本预算已用',
      text: '成本：已用 $1.20 / $5.00',
    });
    // used / limits 形态同样识别。
    const nested = budgetOf({ exceededDims: ['cost'], used: { costMicroUsd: 3 }, limits: { maxCostMicroUsd: 4 } });
    expect(nested).toMatchObject({ dims: ['cost'], consumedCostMicroUsd: 3, maxCostMicroUsd: 4, costUnknown: false });
  });

  it('both dimensions are named; unknown dimension names are ignored', () => {
    const theme = inboxEventTheme(event('budget.exceeded', { ...TOKENS, exceededDims: ['tokens', 'cost', 'gpu'], costUnknown: true }));
    expect(theme.notice).toBe('维度：Token、成本 · 成本未知 · Token 用量：已用 90,000 / 100,000（90%）');
    expect(budgetOf({ dims: ['gpu', 7, 'tokens'] }).dims).toEqual(['tokens']);
  });

  it('token-only events (current gateway) are labelled Token 用量 and drive a token gauge', () => {
    expect(inboxEventTheme(event('budget.warn', TOKENS)).notice).toBe('Token 用量：已用 90,000 / 100,000（90%）');
    expect(inboxEventTheme(event('budget.warn', { consumedTokens: 7 })).notice).toBe('Token 用量：已用 7');
    expect(budgetGauge(liveDetailOf(event('budget.warn', TOKENS)).budget)).toEqual({
      value: 90_000,
      max: 100_000,
      label: 'Token 预算已用',
      text: 'Token 用量：已用 90,000 / 100,000',
    });
  });

  it('R3 · backend dimension fields: budgetOf / budgetNotice keep cost explicit and never borrow the token percentage', () => {
    const COST: [fields: Record<string, unknown>, notice: string][] = [
      [{ ...TOKENS, dims: ['cost'], consumedCostMicroUsd: 2_500_000, maxCostMicroUsd: 10_000_000 }, '维度：成本 · 成本：已用 $2.50 / $10.00（25%）'],
      [{ ...TOKENS, exceededDims: ['cost'], consumedCostMicroUsd: 2_500_000 }, '维度：成本 · 成本：已用 $2.50'],
      [{ ...TOKENS, exceededDims: ['cost'], costUnknown: true }, '维度：成本 · 成本未知'],
      [{ ...TOKENS, costUnknown: true, consumedCostMicroUsd: 2_500_000, maxCostMicroUsd: 10_000_000 }, '维度：成本 · 成本未知'],
      [{ ...TOKENS, consumedCostMicroUsd: 2_500_000, maxCostMicroUsd: 10_000_000 }, '维度：成本 · 成本：已用 $2.50 / $10.00（25%）'],
      [
        { ...TOKENS, exceededDims: ['cost'], used: { costMicroUsd: 2_500_000, costUnknown: false }, limits: { maxCostMicroUsd: 10_000_000 } },
        '维度：成本 · 成本：已用 $2.50 / $10.00（25%）',
      ],
    ];
    for (const [fields, notice] of COST) {
      const usage = budgetOf(fields);
      expect(usage.dims).not.toContain('tokens');
      expect(budgetNotice(usage), JSON.stringify(fields)).toBe(notice);
      // 成本维度的说明里绝不出现 Token 用量、Token 百分比或 Token 数。
      expect(budgetNotice(usage)).not.toMatch(/Token|90%|90,000/);
      for (const kind of ['budget.warn', 'budget.exceeded']) expect(inboxEventTheme(event(kind, fields)).notice).toBe(notice);
    }

    // 旧版 / 现网关只有 Token 字段：明确标注「Token 用量」，绝不冒充成本、也不声称维度。
    for (const fields of [{ consumedTokens: 90_000, maxTokens: 100_000 }, { consumed: 90_000, maxTokens: 100_000 }]) {
      const usage = budgetOf(fields);
      expect(usage).toMatchObject({ dims: [], costUnknown: false, consumedCostMicroUsd: null, maxCostMicroUsd: null });
      expect(budgetNotice(usage)).toBe('Token 用量：已用 90,000 / 100,000（90%）');
      expect(budgetNotice(usage)).not.toMatch(/成本|\$|维度/);
      expect(budgetGauge(usage)).toMatchObject({ label: 'Token 预算已用', text: 'Token 用量：已用 90,000 / 100,000' });
    }
  });
});

// ── R2：没有收件箱卡片的运行的只读动态 ──────────────────────────────────────────────────────

describe('R2: pushed run events without an inbox.list card surface as read-only live updates', () => {
  const pushes: InboxEvent[] = [
    { seq: 11, kind: 'run.state', projectId: 'demo-api', runId: 'run-seat', summary: { reason: 'seat_switched', fromProvider: 'google', toProvider: 'openai' } },
    { seq: 12, kind: 'budget.warn', projectId: 'demo-api', runId: 'run-warn', summary: { consumedTokens: 8, maxTokens: 10 } },
    { seq: 13, kind: 'verify.result', projectId: 'demo-web', runId: 'run-verify', summary: { status: 'failed', level: 'unit', attempt: 1 } },
    { seq: 14, kind: 'decision.pending', projectId: 'demo-api', runId: RUN, summary: PENDING },
    { seq: 15, kind: 'device.updated', projectId: 'demo-api', summary: { allowTaskDispatch: false } },
    { seq: 9, kind: 'verify.result', projectId: 'demo-web', runId: 'run-verify', summary: { status: 'passed' } },
  ];

  it('lists the latest event of every cardless run (newest first), never runs with a card nor device.updated', () => {
    const updates = liveUpdates([CARD], pushes);
    expect(updates.map((update) => [update.runId, update.event.kind, update.entry])).toEqual([
      ['run-verify', 'verify.result', 'none'],
      ['run-warn', 'budget.warn', 'none'],
      ['run-seat', 'run.state', 'none'],
    ]);
    expect(updates[0].theme).toMatchObject({ label: '验证未通过', notice: '单元测试 · 第 1 次尝试' });
    expect(updates[1].theme.notice).toBe('Token 用量：已用 8 / 10（80%）');
    expect(updates[2].theme.notice).toBe('模型已切换：Google → OpenAI');
    // 有卡片的运行仍按 liveItems 呈现。
    expect(liveItems([CARD], pushes).map((item) => item.card.runId)).toEqual([RUN]);
  });

  it('renders each update visibly with its theme and zero links, buttons or form controls', () => {
    const { container } = render(<LiveUpdates updates={liveUpdates([CARD], pushes)} />);
    const section = container.querySelector('section[aria-label="实时动态"]');
    expect(section).not.toBeNull();
    expect(container.querySelectorAll('li[data-update]')).toHaveLength(3);
    for (const li of container.querySelectorAll('li[data-update]')) expect(li.getAttribute('data-entry')).toBe('none');
    expect(container.textContent).toContain('模型已切换：Google → OpenAI');
    expect(container.textContent).toContain('Token 用量：已用 8 / 10（80%）');
    expect(container.textContent).toContain('验证未通过');
    expect(container.querySelectorAll('a, button, input, textarea, select, [role="radio"], [role="slider"]')).toHaveLength(0);
    // 没有动态时不渲染任何东西。
    expect(render(<LiveUpdates updates={[]} />).container.innerHTML).toBe('');
  });
});

// ── 重拉触发 ──────────────────────────────────────────────────────────────────────

describe('RELIST_KINDS: event-driven snapshot refresh', () => {
  it('relists exactly the kinds that change the card set, all of them M3 themes', () => {
    expect([...RELIST_KINDS].sort()).toEqual(
      [
        'budget.exceeded',
        'decision.pending',
        'decision.resolved',
        'device.updated',
        'merge.applied',
        'merge.ready',
        'merge.rolled_back',
        'run.state',
      ].sort(),
    );
    for (const kind of RELIST_KINDS) expect(THEME_KINDS).toContain(kind);
    expect(RELIST_KINDS.has('verify.result')).toBe(false);
    expect(RELIST_KINDS.has('budget.warn')).toBe(false);
  });

  it('the theme modules schedule nothing: no timers and no polling', () => {
    for (const file of [
      join('src', 'app', 'themes.ts'),
      join('src', 'components', 'ui', 'ThemeBadge.tsx'),
      join('src', 'components', 'ui', 'LiveBits.tsx'),
      join('src', 'app', 'inbox.ts'),
    ]) {
      const source = readFileSync(join(COMPANION, file), 'utf8');
      expect(source).not.toMatch(/\b(setInterval|setTimeout|requestAnimationFrame)\s*\(/);
    }
    // live-ui.ts 只有自吊销时浏览器推送退订的单次限时（既有），签署目标复核不引入任何定时器或轮询。
    const liveUi = readFileSync(join(COMPANION, 'src', 'app', 'live-ui.ts'), 'utf8');
    expect(liveUi.match(/\bset(?:Timeout|Interval)\s*\(/g) ?? []).toHaveLength(1);
    expect(liveUi).not.toMatch(/\bsetInterval\s*\(/);
  });
});

// ── 样式：tokens.css 变量 + 360px 换行 ─────────────────────────────────────────────────

/** 平铺规则解析（screens.css 不含 @media 等嵌套块）：选择器 → 声明表。 */
function cssRule(selector: string): Record<string, string> {
  const source = SCREENS_CSS.replace(/\/\*[\s\S]*?\*\//g, '');
  const declarations: Record<string, string> = {};
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map((part) => part.trim());
    if (!selectors.includes(selector)) continue;
    for (const line of match[2].split(';')) {
      const [name, ...rest] = line.split(':');
      if (name.trim() && rest.length > 0) declarations[name.trim()] = rest.join(':').trim();
    }
  }
  return declarations;
}

interface CssRule {
  readonly selectors: readonly string[];
  readonly declarations: Readonly<Record<string, string>>;
}

/** 平铺解析任意样式表（@media 等块内的规则按其内层规则计入）：每条规则 → 选择器列表 + 声明表。 */
function rulesOf(css: string): CssRule[] {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => {
    const declarations: Record<string, string> = {};
    for (const line of match[2].split(';')) {
      const [name, ...rest] = line.split(':');
      if (name.trim() && rest.length > 0) declarations[name.trim()] = rest.join(':').trim();
    }
    return { selectors: match[1].split(',').map((part) => part.trim()), declarations };
  });
}

describe('theme styles use tokens only and wrap at 360 px', () => {
  it('theme tones only reference tokens.css colour variables', () => {
    for (const tone of ['info', 'ok', 'warn', 'risk', 'neutral']) {
      const rule = cssRule(`.theme-${tone}`);
      expect(Object.keys(rule).length).toBeGreaterThan(0);
      for (const [name, value] of Object.entries(rule)) {
        if (name.includes('color')) expect(value).toMatch(/^var\(--color-[a-z0-9-]+\)$/);
      }
    }
    for (const selector of ['.theme-line', '.theme-notice', '.theme-glyph', '.option', '.option.is-blocked', '.option-title']) {
      for (const value of Object.values(cssRule(selector))) {
        expect(value).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
      }
    }
  });

  it('theme lines, notices, inbox cards and options shrink and wrap instead of overflowing a 360 px viewport', () => {
    expect(cssRule('.theme-line')).toMatchObject({ display: 'flex', 'flex-wrap': 'wrap', 'min-width': '0' });
    expect(cssRule('.theme-notice')).toMatchObject({ 'min-width': '0', 'overflow-wrap': 'anywhere' });
    // 说明文字沿用 .small 的字号，不新增字号字面量。
    expect(cssRule('.theme-notice')['font-size']).toBeUndefined();
    expect(cssRule('.inbox-card')).toMatchObject({ 'min-width': '0', 'overflow-wrap': 'anywhere' });
    expect(cssRule('.option')).toMatchObject({ 'min-width': '0', 'max-width': '100%', 'overflow-wrap': 'anywhere' });
    expect(cssRule('.option-title')).toMatchObject({ 'flex-wrap': 'wrap', 'min-width': '0' });

    const { container } = render(
      <ThemeLine theme={inboxEventTheme(event('budget.exceeded', { consumedTokens: 123_456_789, maxTokens: 987_654_321 }))} />,
    );
    expect(container.querySelector('.theme-line')).not.toBeNull();
    expect(container.querySelector('.theme-notice')?.classList.contains('small')).toBe(true);
  });

  it('R3 · 360 px: every single-line (nowrap) rule is bounded, pre only lives inside a horizontal scroller, containers wrap', () => {
    const rules = [...rulesOf(TOKENS_CSS), ...rulesOf(BASE_CSS), ...rulesOf(SCREENS_CSS)];
    // 全部样式表中的 nowrap 只有徽标 / 档位这一条，且受容器约束：至多与容器同宽、超出裁切并以省略号收尾。
    const nowrap = rules.filter((rule) => rule.declarations['white-space'] === 'nowrap');
    expect(nowrap.map((rule) => rule.selectors)).toEqual([['.pill', '.tier']]);
    for (const rule of nowrap) {
      expect(rule.declarations).toMatchObject({ 'max-width': '100%', 'min-width': '0', overflow: 'hidden', 'text-overflow': 'ellipsis' });
    }
    // 保留空白（pre）只用于差异行，且其列表容器自带横向滚动：不会撑宽页面。
    const pre = rules.filter((rule) => rule.declarations['white-space'] === 'pre');
    expect(pre.map((rule) => rule.selectors)).toEqual([['.diff-line']]);
    expect(cssRule('.diff-lines')['overflow-x']).toBe('auto');

    // 选项列表、主题说明、卡片（含收件箱卡片）与选项收缩换行。
    const base = (selector: string): Record<string, string> =>
      Object.assign({}, ...rulesOf(BASE_CSS).filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.declarations));
    expect(cssRule('.option-list')).toMatchObject({ 'min-width': '0', 'overflow-wrap': 'anywhere' });
    expect(cssRule('.theme-notice')).toMatchObject({ 'min-width': '0', 'overflow-wrap': 'anywhere' });
    expect(base('.card')).toMatchObject({ 'min-width': '0', 'overflow-wrap': 'anywhere' });
    expect(cssRule('.inbox-card')).toMatchObject({ 'min-width': '0', 'overflow-wrap': 'anywhere' });
    expect(cssRule('.option')).toMatchObject({ 'min-width': '0', 'max-width': '100%', 'overflow-wrap': 'anywhere' });

    // 组件源码不以内联样式绕开上述约束（不写 nowrap / white-space）。
    for (const dir of [join('src', 'components', 'ui'), join('src', 'components', 'screens')]) {
      for (const name of readdirSync(join(COMPANION, dir)).filter((file) => file.endsWith('.tsx'))) {
        const source = readFileSync(join(COMPANION, dir, name), 'utf8');
        expect(source, name).not.toMatch(/nowrap|white-?space/i);
      }
    }
  });
});
