/**
 * smdp · 顶栏模型独立性胶囊（'topbar.capsule'）单测。
 *
 * - 无障碍：外层 role="status" + aria-live="polite"；胶囊可经 Tab 聚焦，Enter 与 Space 均可展开说明，Esc 收起并把焦点
 *   归还胶囊，aria-expanded 随展开状态同步（M1-B15-P2 §9 ① 同 SHA 复用本组断言日志）；
 * - 文案：等级与原因均为自然中文，不出现内部层级编号、模块代号或原始枚举；颜色只来自设计 token；
 * - 「更换审查席位」只经 ctx.openSeatSection 发起（组件不改路由、不写 store）；说明浮层不是模态，不阻断其他操作；
 * - smdp 为空时不渲染。
 */

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SmdpView } from '../../../ipc/types';
import type { TopbarCapsuleContext } from '../../../kernel/slotContexts';
import IndependenceCapsule, { SEAT_SWITCH_LABEL } from '../IndependenceCapsule';
import { describeIndependence, naturalizeSmdpText } from '../independence';

afterEach(() => cleanup());

const SAME_FAMILY: SmdpView = {
  mode: 'auto',
  level: 'L0',
  layers: ['L0', 'L1', 'L2', 'L3', 'L4'],
  familyCount: 1,
  sameFamily: true,
  reason: '评审与执行同属一个模型族',
  warnings: ['L3 需要可运行的检查命令'],
};

function ctxOf(smdp: SmdpView | null, openSeatSection = vi.fn()): TopbarCapsuleContext {
  return { projectId: 'p-1', enabledModules: ['smdp'], activeRunId: 'run-1', smdp, openSeatSection };
}

function renderCapsule(smdp: SmdpView | null = SAME_FAMILY, openSeatSection = vi.fn()) {
  const view = render(
    <div>
      <button type="button">之前的按钮</button>
      <IndependenceCapsule ctx={ctxOf(smdp, openSeatSection)} />
      <button type="button">之后的按钮</button>
    </div>,
  );
  return { ...view, openSeatSection };
}

function pill(): HTMLButtonElement {
  return screen.getByRole('button', { name: /^模型独立性：/ }) as HTMLButtonElement;
}

/** 说明浮层：经胶囊的 aria-controls 定位（收起时带 hidden 属性，不在无障碍树中）。 */
function popover(): HTMLElement {
  const panel = document.getElementById(pill().getAttribute('aria-controls') ?? '');
  if (!panel) throw new Error('胶囊的 aria-controls 未关联到说明浮层');
  expect(panel.getAttribute('role')).toBe('region');
  expect(panel.getAttribute('aria-label')).toBe('模型独立性说明');
  return panel;
}

describe('模型独立性胶囊 · 无障碍', () => {
  it('role="status" + aria-live="polite" 包裹胶囊；胶囊是原生按钮、可经 Tab 聚焦', async () => {
    const user = userEvent.setup();
    renderCapsule();
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(within(status).getByRole('button')).toBe(pill());
    expect(pill().tagName).toBe('BUTTON');

    screen.getByRole('button', { name: '之前的按钮' }).focus();
    await user.tab();
    expect(document.activeElement).toBe(pill());
    expect(pill().getAttribute('aria-expanded')).toBe('false');
    expect(popover().id).not.toBe('');
    expect(popover().hidden).toBe(true);
  });

  it('Enter 展开说明（aria-expanded 同步）；Esc 收起并把焦点归还胶囊', async () => {
    const user = userEvent.setup();
    renderCapsule();
    pill().focus();
    await user.keyboard('{Enter}');
    expect(pill().getAttribute('aria-expanded')).toBe('true');
    expect(popover().hidden).toBe(false);

    // 焦点在说明浮层内（「更换审查席位」）时按 Esc：收起并归还焦点
    within(popover()).getByRole('button', { name: SEAT_SWITCH_LABEL }).focus();
    await user.keyboard('{Escape}');
    expect(pill().getAttribute('aria-expanded')).toBe('false');
    expect(popover().hidden).toBe(true);
    expect(document.activeElement).toBe(pill());
  });

  it('Space 同样展开 / 收起；Esc 在胶囊上收起后焦点仍在胶囊', async () => {
    const user = userEvent.setup();
    renderCapsule();
    pill().focus();
    await user.keyboard(' ');
    expect(pill().getAttribute('aria-expanded')).toBe('true');
    await user.keyboard(' ');
    expect(pill().getAttribute('aria-expanded')).toBe('false');
    await user.keyboard(' ');
    expect(pill().getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{Escape}');
    expect(pill().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(pill());
  });

  it('不阻断：展开时其他按钮仍可聚焦与点击，点击胶囊以外的位置即收起', async () => {
    const user = userEvent.setup();
    const after = vi.fn();
    render(
      <div>
        <IndependenceCapsule ctx={ctxOf(SAME_FAMILY)} />
        <button type="button" onClick={after}>
          之后的按钮
        </button>
      </div>,
    );
    await user.click(pill());
    expect(pill().getAttribute('aria-expanded')).toBe('true');
    const other = screen.getByRole('button', { name: '之后的按钮' }) as HTMLButtonElement;
    expect(other.disabled).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await user.click(other);
    expect(after).toHaveBeenCalledTimes(1);
    expect(pill().getAttribute('aria-expanded')).toBe('false');
  });
});

describe('模型独立性胶囊 · 文案与跳转', () => {
  it('显示自然中文等级与一句原因；不出现内部层级编号、模块代号或原始枚举', async () => {
    const user = userEvent.setup();
    const { container } = renderCapsule();
    await user.click(pill());
    expect(pill().textContent).toBe('模型独立性 · 偏低');
    expect(pill().getAttribute('aria-label')).toBe('模型独立性：偏低。评审与执行同属一个模型族');
    expect(screen.getByTestId('independence-reason').textContent).toBe('评审与执行同属一个模型族');
    const visible = container.textContent ?? '';
    expect(visible).toContain('已启用的补偿措施：盲评、证据核对、复现核验、另含 2 项加强措施。');
    expect(visible).toContain('复现核验需要可运行的检查命令');
    expect(visible).not.toMatch(/\bL[0-4]\b|SMDP|smdp|M1|D4|same_family|family_count|sameFamily|auto\b/);
    // 原始等级只保留在数据属性中供核验
    expect(screen.getByTestId('independence-capsule').getAttribute('data-smdp-level')).toBe('L0');
  });

  it('「更换审查席位」只经 ctx.openSeatSection 发起并收起说明', async () => {
    const user = userEvent.setup();
    const { openSeatSection } = renderCapsule();
    await user.click(pill());
    await user.click(within(popover()).getByRole('button', { name: SEAT_SWITCH_LABEL }));
    expect(openSeatSection).toHaveBeenCalledTimes(1);
    expect(openSeatSection).toHaveBeenCalledWith();
    expect(pill().getAttribute('aria-expanded')).toBe('false');
  });

  it('smdp 为空时不渲染', () => {
    const { container } = renderCapsule(null);
    expect(container.querySelector('[data-testid="independence-capsule"]')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('等级语气：不同模型族 → 良好；同族 / 单一模型族 → 偏低；无模型族信息 → 待评估（原因缺省时给出默认说明）', () => {
    const diverse = describeIndependence({ ...SAME_FAMILY, sameFamily: false, familyCount: 2, reason: '', warnings: [] });
    expect(diverse).toMatchObject({ tone: 'ok', grade: '良好', reason: '评审与执行来自不同模型族' });
    const single = describeIndependence({ ...SAME_FAMILY, sameFamily: false, familyCount: 1, reason: '' });
    expect(single).toMatchObject({ tone: 'warn', grade: '偏低', reason: '评审与执行同属一个模型族' });
    const unknown = describeIndependence({ ...SAME_FAMILY, sameFamily: false, familyCount: 0, layers: [], mode: 'off', reason: '' });
    expect(unknown).toMatchObject({ tone: 'idle', grade: '待评估', measures: '本流程关闭了评审多样性补偿措施。' });
    expect(naturalizeSmdpText('L0 与 L3 已启用，Verifier 将复核')).toBe('盲评与复现核验已启用，验证器将复核');
  });

  it('样式只用设计 token（胶囊样式表零颜色字面量）', async () => {
    const fsSpec = 'node:fs';
    const urlSpec = 'node:url';
    const fs = (await import(/* @vite-ignore */ fsSpec)) as { readFileSync(path: string, encoding: 'utf8'): string };
    const url = (await import(/* @vite-ignore */ urlSpec)) as { fileURLToPath(url: string): string };
    const rel = '../capsule.css';
    const css = fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
    expect(css).toContain('var(--');
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(new RegExp('\\b(?:rg' + 'ba?|hs' + 'la?)\\s*\\(', 'i'));
  });
});
