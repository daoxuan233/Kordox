/**
 * M2-F02 · DecisionCompanionSection 组件夹具测试（UI-5 / F-10；宿主链用例见 DecisionCompanionSection.stale.test.tsx）。
 *
 * - 选项档位徽标只来自服务端选项描述符（夹具无档位 → 不渲染徽标，证明无前端推断），文字 + 颜色双编码；
 * - 预算条 79% / 80% / 99% / 100% 四点分档（中性 / 琥珀 / 琥珀 / 红，颜色只用设计令牌）；budget_json 缺失或非法不渲染；
 *   budget_exceeded 卡形（「提高预算」须服务端再次确认）；
 * - K1 证据字段为空不渲染（F-10）；
 * - 跨端成功回执的纯函数口径（只作补充，不替代宿主链用例）。
 * 夹具只用 demo-phone-<n>。
 */

import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CONFIRM_REASON_COPY } from '../../components/common/confirmationCopy';
import type { DecisionStaleDetail } from '../../ipc/bindings/DecisionStaleDetail';
import type { DecisionOption, DecisionView } from '../../ipc/types';
import type { DecisionCardSectionContext } from '../../kernel/slotContexts';
import DecisionCompanionSection, { budgetLevel, readBudget, receiptClock, staleReceipt } from './DecisionCompanionSection';

/** 本地时间 2026-12-14 09:05（回执按本地 HH:mm 显示）。 */
const RESOLVED_AT = new Date(2026, 11, 14, 9, 5, 30).getTime();

function option(choice: DecisionOption['choice'], label: string, extra: Record<string, unknown> = {}): DecisionOption {
  return { choice, label, recommended: false, requiresConfirm: false, disabledReason: null, ...extra } as DecisionOption;
}

function decision(patch: Partial<DecisionView> & Record<string, unknown> = {}): DecisionView {
  return {
    id: 'dec-1',
    kind: 'd4_taskcard_dispute',
    state: 'pending',
    taskCardId: 'card-1',
    stepId: null,
    anchorSpanId: null,
    title: '确认下一步',
    context: '',
    options: [option('revise_once', '修订一次'), option('stop', '停止')],
    choice: null,
    note: null,
    createdAt: RESOLVED_AT - 60_000,
    resolvedAt: null,
    rev: 1,
    ...patch,
  } as DecisionView;
}

function ctx(target: DecisionView, stale: DecisionStaleDetail | null = null): DecisionCardSectionContext {
  return { projectId: 'p-1', enabledModules: ['companion'], runId: 'run-1', decision: target, taskCardId: 'card-1', stale };
}

const RESOLVED: DecisionStaleDetail = {
  state: 'resolved',
  currentRev: 2,
  actorChannel: 'companion_relay',
  actorDeviceId: 'demo-phone-1-id',
  actorDeviceName: 'demo-phone-1',
  actorDeviceRevoked: false,
  actorPath: 'relay',
  resolvedAt: RESOLVED_AT,
  choice: 'stop',
};

afterEach(() => cleanup());

describe('选项档位徽标：只来自服务端选项描述符（UI-5）', () => {
  it('描述符带档位 → 逐项渲染「T 档位 · 含义」文字徽标，颜色按档位区分（双编码）', () => {
    const target = decision({
      options: [option('revise_once', '修订一次', { tier: 't1' }), option('stop', '停止', { tier: 't3' }), option('replan', '重新规划')],
    });
    render(<DecisionCompanionSection ctx={ctx(target)} />);
    const items = within(screen.getByRole('list', { name: '选项档位' })).getAllByRole('listitem');
    expect(items.map((item) => [item.dataset.choice, item.dataset.tier])).toEqual([
      ['revise_once', 't1'],
      ['stop', 't3'],
    ]);
    const [low, high] = items.map((item) => item.querySelector('.pill-badge') as HTMLElement);
    expect(low.textContent).toBe('T1 · 常规');
    expect(low.className).toBe('pill-badge ok');
    expect(high.textContent).toBe('T3 · 高风险');
    expect(high.className).toBe('pill-badge err');
    expect(high.title).toContain('高风险操作');
    expect(items[0].textContent).toContain('修订一次');
  });

  it('夹具无档位（即使选项需要确认 / 为危险操作）→ 不渲染徽标，整个区段为空（证明无前端推断）', () => {
    const target = decision({
      options: [option('stop', '停止', { requiresConfirm: true, recommended: true }), option('accept_current', '采纳当前产出')],
    });
    const { container } = render(<DecisionCompanionSection ctx={ctx(target)} />);
    expect(screen.queryByRole('list', { name: '选项档位' })).toBeNull();
    expect(container.innerHTML).toBe('');
  });

  it.each<[string, unknown]>([
    ['大写', 'T2'],
    ['未知档位', 't4'],
    ['设备档位名', 't3_full'],
    ['数字', 2],
    ['null', null],
  ])('描述符档位非法（%s）→ 不渲染该徽标', (_label, tier) => {
    const { container } = render(<DecisionCompanionSection ctx={ctx(decision({ options: [option('stop', '停止', { tier })] }))} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('预算条（budget_json 投影；颜色只用设计令牌）', () => {
  it.each<[number, string, string, string]>([
    [79, 'normal', '预算正常', 'var(--text-muted)'],
    [80, 'warn', '已达 80% 提醒线', 'var(--st-warn)'],
    [99, 'warn', '已达 80% 提醒线', 'var(--st-warn)'],
    [100, 'over', '已超出预算', 'var(--st-err)'],
  ])('已用 %i%% → %s', (consumed, level, word, fill) => {
    render(<DecisionCompanionSection ctx={ctx(decision({ budget: { consumed, maxTokens: 100 } }))} />);
    const block = screen.getByTestId('dc-companion-budget');
    expect(block.dataset.level).toBe(level);
    expect(block.textContent).toContain(word);
    expect(block.textContent).toContain(`已用 ${consumed} / 100（${consumed}%）`);
    const bar = screen.getByRole('progressbar', { name: '运行预算用量' });
    expect(bar.getAttribute('aria-valuenow')).toBe(String(consumed));
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect((bar.firstElementChild as HTMLElement).style.background).toBe(fill);
    expect((bar.firstElementChild as HTMLElement).style.width).toBe(`${consumed}%`);
  });

  it('分档纯函数：整数比较，无浮点误差', () => {
    expect(budgetLevel({ consumed: 3_999, maxTokens: 5_000 })).toBe('normal');
    expect(budgetLevel({ consumed: 4_000, maxTokens: 5_000 })).toBe('warn');
    expect(budgetLevel({ consumed: 4_999, maxTokens: 5_000 })).toBe('warn');
    expect(budgetLevel({ consumed: 5_000, maxTokens: 5_000 })).toBe('over');
    expect(budgetLevel({ consumed: 9_000, maxTokens: 5_000 })).toBe('over');
  });

  it.each<[string, unknown]>([
    ['缺失', undefined],
    ['null', null],
    ['缺 consumed', { maxTokens: 100 }],
    ['maxTokens 为 0（未设预算）', { consumed: 0, maxTokens: 0 }],
    ['负数', { consumed: -1, maxTokens: 100 }],
    ['小数', { consumed: 1.5, maxTokens: 100 }],
    ['字符串', { consumed: '80', maxTokens: 100 }],
    ['数组', [80, 100]],
  ])('budget_json 投影%s → 不渲染预算条', (_label, budget) => {
    expect(readBudget(budget)).toBeNull();
    const { container } = render(<DecisionCompanionSection ctx={ctx(decision({ budget }))} />);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(container.innerHTML).toBe('');
  });

  it('budget_exceeded 卡形：标题「超出预算」，卡内红色预算条，「提高预算」须服务端再次确认（文案取自既有键）', () => {
    const target = decision({
      kind: 'budget_exceeded',
      options: [option('raise_budget', 'Raise budget'), option('stop', 'Stop')],
      budget: { consumed: 1_200, maxTokens: 1_000 },
    });
    render(<DecisionCompanionSection ctx={ctx(target)} />);
    const card = screen.getByTestId('dc-companion-budget-exceeded');
    expect(card.getAttribute('role')).toBe('note');
    expect(within(card).getByText('超出预算')).toBeTruthy();
    expect(within(card).getByTestId('dc-companion-budget').dataset.level).toBe('over');
    expect(within(card).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1000');
    expect(card.textContent).toContain('「提高预算」需服务端再次确认');
    expect(card.textContent).toContain(CONFIRM_REASON_COPY.budget_override.detail);
    // 卡外不再重复渲染预算条
    expect(screen.getAllByTestId('dc-companion-budget')).toHaveLength(1);
  });

  it('budget_exceeded 但没有预算投影 → 卡形照常，不渲染预算条、不编造用量', () => {
    render(<DecisionCompanionSection ctx={ctx(decision({ kind: 'budget_exceeded', options: [option('raise_budget', '提高预算')] }))} />);
    const card = screen.getByTestId('dc-companion-budget-exceeded');
    expect(within(card).queryByRole('progressbar')).toBeNull();
    expect(card.textContent).not.toMatch(/已用/);
  });
});

describe('K1 证据徽章（F-10：字段为空不渲染，不展示示意数据）', () => {
  it.each<[string, unknown]>([
    ['缺失', undefined],
    ['null', null],
    ['空对象', {}],
    ['空数组', []],
  ])('evidenceReport %s → 不渲染', (_label, evidenceReport) => {
    const { container } = render(<DecisionCompanionSection ctx={ctx(decision({ evidenceReport }))} />);
    expect(container.innerHTML).toBe('');
  });

  it('evidenceReport 非空 → 渲染证据徽章', () => {
    render(<DecisionCompanionSection ctx={ctx(decision({ evidenceReport: { verified: true } }))} />);
    expect(screen.getByTestId('dc-companion-evidence').textContent).toBe('已附验证证据');
  });
});

describe('跨端成功回执（纯函数口径，补充宿主链用例）', () => {
  const target = decision({ options: [option('revise_once', '修订一次'), option('stop', '停止编排')] });

  it('真实胜者（resolved + actorChannel / resolvedAt / choice 非空）→ 回执文案逐字一致', () => {
    expect(receiptClock(RESOLVED_AT)).toBe('09:05');
    expect(staleReceipt(RESOLVED, target)).toEqual({
      text: '已在 demo-phone-1（中继）于 09:05 处理',
      iso: new Date(RESOLVED_AT).toISOString(),
      revoked: false,
      choice: '停止编排',
    });
    expect(staleReceipt({ ...RESOLVED, actorPath: 'lan', actorDeviceRevoked: true }, target)).toMatchObject({
      text: '已在 demo-phone-1（LAN）于 09:05 处理',
      revoked: true,
    });
    expect(staleReceipt({ ...RESOLVED, actorPath: 'tailnet' }, target)?.text).toBe('已在 demo-phone-1（Tailnet）于 09:05 处理');
  });

  it('桌面胜出：设备名取渠道名、无路径括注', () => {
    const desktop: DecisionStaleDetail = {
      ...RESOLVED,
      actorChannel: 'desktop',
      actorDeviceId: null,
      actorDeviceName: null,
      actorPath: 'desktop',
    };
    expect(staleReceipt(desktop, target)?.text).toBe('已在 桌面端 于 09:05 处理');
  });

  it('可空字段为 null 时降级：设备名缺失回落设备 ID，再回落渠道名；路径缺失不括注；不抛错', () => {
    expect(staleReceipt({ ...RESOLVED, actorDeviceName: null, actorDeviceId: 'demo-phone-2' }, target)?.text).toBe(
      '已在 设备 demo-phone-2（中继）于 09:05 处理',
    );
    expect(
      staleReceipt({ ...RESOLVED, actorChannel: 'companion_direct', actorDeviceName: null, actorDeviceId: null, actorPath: null }, target)?.text,
    ).toBe('已在 随行设备（直连） 于 09:05 处理');
    // 选择不在当前选项中：回落固定文案或服务端原值
    expect(staleReceipt({ ...RESOLVED, choice: 'raise_budget' }, target)?.choice).toBe('提高预算');
    expect(staleReceipt({ ...RESOLVED, choice: 'future_choice' }, target)?.choice).toBe('future_choice');
  });

  it.each<[string, DecisionStaleDetail | null]>([
    ['null', null],
    ['superseded', { ...RESOLVED, state: 'superseded' }],
    ['pending', { ...RESOLVED, state: 'pending' }],
    ['missing', { ...RESOLVED, state: 'missing' }],
    ['resolved 但 actorChannel 为 null', { ...RESOLVED, actorChannel: null }],
    ['resolved 但 resolvedAt 为 null', { ...RESOLVED, resolvedAt: null }],
    ['resolved 但 choice 为 null', { ...RESOLVED, choice: null }],
    ['resolved 但 choice 为空串', { ...RESOLVED, choice: ' ' }],
    ['resolved 但时间超出日期范围', { ...RESOLVED, resolvedAt: 9_000_000_000_000_000 }],
  ])('%s → 不渲染成功回执', (_label, stale) => {
    expect(staleReceipt(stale, target)).toBeNull();
    const { container } = render(<DecisionCompanionSection ctx={ctx(target, stale)} />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(container.innerHTML).toBe('');
  });

  it('组件：回执为 role="status" 成功样式（无错误类名），吊销设备附「已吊销」', () => {
    render(<DecisionCompanionSection ctx={ctx(target, { ...RESOLVED, actorDeviceRevoked: true })} />);
    const receipt = screen.getByRole('status');
    expect(receipt.dataset.testid).toBe('dc-companion-receipt');
    expect(receipt.className).toBe('verify-badge tone-ok');
    expect(receipt.className).not.toMatch(/err|error|alert/);
    expect(screen.getByTestId('dc-companion-receipt-text').textContent).toBe('已在 demo-phone-1（中继）于 09:05 处理');
    expect(receipt.textContent).toContain('处理结果：停止编排');
    expect(within(receipt).getByTestId('dc-companion-revoked').textContent).toBe('已吊销');
  });
});
