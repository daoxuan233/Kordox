// 十二个交互屏（@testing-library/preact 真渲染，jsdom）：
// - 逐屏挂载（今天 / 下发 / 配对 / 收件箱 / 决策 / 熔断 / 红线 / 差异 / 签名 / 证据 / 续传 / 设置）与关键交互：
//   分段（ChoiceGroup）、开关（Switch）、决策单选与批注、确认码输入、赛马席位与 @ 引用、预算滑块、T1 滑块确认；
// - 应用壳：经路由表 lazy() 懒加载全部十二屏、hash 路由（startRouter）与底部导航切换、连接胶囊与诊断叠层；
// - 触控尺寸：解析 src/styles/screens.css 的触控目标规则（min-height / min-width: var(--touch-target)），
//   逐屏断言每个可交互元素（含展开后才出现的控件）都被覆盖；勾选框由外层 .check 标签承担触控区；
// - 无障碍语义：可交互元素都有可读名称、状态以 aria-pressed / aria-checked / aria-expanded 表达、
//   滑块带取值范围、装饰性 SVG 对读屏隐藏、灰态卡内零数字；表单标签统一为 .form-field（不再出现 .field）。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEMO_FILE_SEARCH,
  DEMO_INBOX,
  DEMO_PAIRING,
  DEMO_RACE_SEATS,
  DEMO_SEAT_OUTCOMES,
  DEMO_STALE,
} from '../../src/app/demo';
import { actionableCount, segmentCounts } from '../../src/app/inbox';
import { go, hrefFor, routeStore, ROUTES, startRouter, type RouteId } from '../../src/app/router';
import {
  boundaryStore,
  composeStore,
  decisionStore,
  diffStore,
  fuseStore,
  inboxStore,
  pairStore,
  prepareSign,
  resetUiState,
  sessionStore,
  settingsStore,
  signStore,
  toastStore,
} from '../../src/app/ui-state';
import type { SignCaseId } from '../../src/app/view';
import { DESKTOP_ONLY_MESSAGE } from '../../src/ccp/errors';
import { AppShell } from '../../src/components/AppShell';
import { M0Today } from '../../src/components/screens/M0Today';
import { M10Settings, PUSH_PREVIEW } from '../../src/components/screens/M10Settings';
import { M11Race } from '../../src/components/screens/M11Race';
import { M12Memory } from '../../src/components/screens/M12Memory';
import { M1Pair, PAIRING_SAS } from '../../src/components/screens/M1Pair';
import { M2Inbox } from '../../src/components/screens/M2Inbox';
import { M3Decision } from '../../src/components/screens/M3Decision';
import { M4Fuse } from '../../src/components/screens/M4Fuse';
import { M5RedLine } from '../../src/components/screens/M5RedLine';
import { M6Diff } from '../../src/components/screens/M6Diff';
import { localChallengeHex, M7Sign, PAGE_SIZE, SIGN_CASES } from '../../src/components/screens/M7Sign';
import { M8Evidence } from '../../src/components/screens/M8Evidence';
import { M9Resume, staleReceipt } from '../../src/components/screens/M9Resume';
import { MCComposer } from '../../src/components/screens/MCComposer';
import { seatLabel } from '../../src/components/ui/labels';
import { formatSas } from '../../src/crypto/sas';
import type { FunctionComponent } from '../../src/ui/runtime';

const COMPANION = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCREENS_CSS = readFileSync(join(COMPANION, 'src', 'styles', 'screens.css'), 'utf8');

// ── screens.css 触控目标规则 ──

interface CssRule {
  readonly selectors: readonly string[];
  readonly body: string;
}

/** 平铺规则解析（screens.css 不含 @media 等嵌套块）：去注释后逐条取「选择器列表 { 声明 }」。 */
function cssRules(css: string): CssRule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: match[1]
      .split(',')
      .map((selector) => selector.trim())
      .filter((selector) => selector.length > 0),
    body: match[2],
  }));
}

const RULES = cssRules(SCREENS_CSS);
const selectorsWith = (declaration: RegExp): string[] =>
  RULES.filter((rule) => declaration.test(rule.body)).flatMap((rule) => rule.selectors);
const TOUCH_HEIGHT_SELECTORS = selectorsWith(/(?:^|;)\s*min-height:\s*var\(--touch-target\)/);
const TOUCH_WIDTH_SELECTORS = selectorsWith(/(?:^|;)\s*min-width:\s*var\(--touch-target\)/);
const TOUCH_HEIGHT = TOUCH_HEIGHT_SELECTORS.join(', ');
const TOUCH_WIDTH = TOUCH_WIDTH_SELECTORS.join(', ');

/** 读屏与触控意义上的可交互元素。 */
const INTERACTIVE =
  'button, a[href], input, select, textarea, summary, [role="slider"], [role="switch"], [role="radio"], [tabindex]:not([tabindex="-1"])';
/** 除最小高度外还须保证最小宽度的控件（图标按钮、滑块把手、开关）。 */
const NEEDS_MIN_WIDTH = 'button, [role="slider"], [role="switch"]';

function describeEl(el: Element): string {
  const cls = el.getAttribute('class');
  const text = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 24);
  return `<${el.tagName.toLowerCase()}${cls ? ` class="${cls}"` : ''}> ${text}`;
}

function isToggleInput(el: Element): boolean {
  return el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio');
}

/** 未被触控目标规则覆盖的可交互元素（勾选框 / 单选框以外层 label 为触控区）。 */
function touchViolations(root: ParentNode): string[] {
  const out: string[] = [];
  for (const el of root.querySelectorAll(INTERACTIVE)) {
    const target = isToggleInput(el) ? el.closest('label') : el;
    if (!target || !target.matches(TOUCH_HEIGHT)) out.push(`min-height ${describeEl(el)}`);
    if (el.matches(NEEDS_MIN_WIDTH) && !el.matches(TOUCH_WIDTH)) out.push(`min-width ${describeEl(el)}`);
  }
  return out;
}

function accessibleName(el: Element): string {
  const aria = el.getAttribute('aria-label')?.trim();
  if (aria) return aria;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    return (el.closest('label')?.textContent ?? '').trim();
  }
  return (el.textContent ?? '').trim();
}

const BOOLEAN_STATE = ['true', 'false'];

function a11yViolations(root: ParentNode): string[] {
  const out: string[] = [];
  for (const el of root.querySelectorAll(INTERACTIVE)) {
    if (accessibleName(el) === '') out.push(`unnamed ${describeEl(el)}`);
    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && Number(tabindex) > 0) out.push(`positive tabindex ${describeEl(el)}`);
  }
  for (const el of root.querySelectorAll('[role="switch"], [role="radio"]')) {
    if (!BOOLEAN_STATE.includes(el.getAttribute('aria-checked') ?? '')) out.push(`aria-checked ${describeEl(el)}`);
  }
  for (const el of root.querySelectorAll('[role="radio"]')) {
    if (!el.closest('[role="radiogroup"]')) out.push(`radio outside radiogroup ${describeEl(el)}`);
  }
  for (const el of root.querySelectorAll('.choice')) {
    if (!BOOLEAN_STATE.includes(el.getAttribute('aria-pressed') ?? '')) out.push(`aria-pressed ${describeEl(el)}`);
  }
  for (const el of root.querySelectorAll('[aria-expanded]')) {
    if (!BOOLEAN_STATE.includes(el.getAttribute('aria-expanded') ?? '')) out.push(`aria-expanded ${describeEl(el)}`);
  }
  for (const el of root.querySelectorAll('[role="slider"]')) {
    for (const attr of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow']) {
      if (el.tagName !== 'INPUT' && !el.hasAttribute(attr)) out.push(`${attr} ${describeEl(el)}`);
    }
  }
  for (const el of root.querySelectorAll('svg')) {
    if (!el.closest('[aria-hidden="true"]')) out.push(`svg exposed to assistive tech ${describeEl(el)}`);
  }
  for (const el of root.querySelectorAll('[data-grey="true"]')) {
    if (/\d/.test(el.textContent ?? '')) out.push(`digits in grey card ${describeEl(el)}`);
  }
  return out;
}

function expectAccessible(root: ParentNode): void {
  expect(touchViolations(root)).toEqual([]);
  expect(a11yViolations(root)).toEqual([]);
  expect(root.querySelectorAll('.field')).toHaveLength(0);
}

function region(name: string): HTMLElement {
  return screen.getByRole('region', { name });
}

function byLabel(root: ParentNode, label: string): HTMLElement {
  const el = root.querySelector(`[aria-label="${label}"]`);
  if (!(el instanceof HTMLElement)) throw new Error(`missing element labelled ${label}`);
  return el;
}

function stubBuildInfo(hash: string | null): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      hash === null ? { ok: false, json: async () => null } : { ok: true, json: async () => ({ buildHash: hash }) },
    ),
  );
}

const SCREEN_COMPONENTS: [RouteId, FunctionComponent][] = [
  ['today', M0Today],
  ['compose', MCComposer],
  ['pair', M1Pair],
  ['inbox', M2Inbox],
  ['decision', M3Decision],
  ['budget', M4Fuse],
  ['boundary', M5RedLine],
  ['diff', M6Diff],
  ['sign', M7Sign],
  ['evidence', M8Evidence],
  ['resume', M9Resume],
  ['settings', M10Settings],
  // M4-M01：赛马战绩与记忆沉淀两屏（未配对时为不含任何数据与控件的说明卡）。
  ['race', M11Race],
  ['memory', M12Memory],
];

const LAZY_TIMEOUT = { timeout: 5000 };

beforeEach(() => {
  resetUiState();
  routeStore.set({ route: 'today' });
  window.location.hash = '';
  document.documentElement.removeAttribute('data-theme');
  stubBuildInfo(null);
});

afterEach(() => cleanup());

describe('touch-target rule in screens.css', () => {
  it('declares a 44px minimum for every interactive element type', () => {
    for (const selector of ['button', 'a[href]', 'select', 'summary', 'textarea', "[role='slider']", "[role='switch']", '.check']) {
      expect(TOUCH_HEIGHT_SELECTORS).toContain(selector);
    }
    expect(TOUCH_HEIGHT_SELECTORS.some((selector) => selector.startsWith('input'))).toBe(true);
    expect(TOUCH_WIDTH_SELECTORS).toEqual(expect.arrayContaining(['button', "[role='slider']", "[role='switch']"]));
    expect(/--touch-target/.test(SCREENS_CSS)).toBe(true);
  });

  it('styles form labels as .form-field and no longer ships a bare .field selector', () => {
    const selectors = RULES.flatMap((rule) => rule.selectors);
    expect(selectors).toContain('.form-field');
    expect(selectors.filter((selector) => /(?:^|[\s>+~])\.field(?![\w-])/.test(selector))).toEqual([]);
  });

  it('the detectors flag uncovered or unnamed controls', () => {
    const { container } = render(
      <div>
        <input type="checkbox" aria-label="未包在触控标签内" />
        <span role="switch" aria-checked="mixed" tabIndex={2} />
        <span role="radio" aria-checked="true">
          孤立单选
        </span>
      </div>,
    );
    // 勾选框没有外层 .check 标签、role="radio" 的 span 不在触控规则内；role="switch" 已被规则覆盖。
    expect(touchViolations(container).map((hit) => hit.split(' ')[0])).toEqual(['min-height', 'min-height']);
    expect(a11yViolations(container).map((hit) => hit.split(' ')[0])).toEqual([
      'unnamed',
      'positive',
      'aria-checked',
      'radio',
    ]);
  });
});

describe('every screen mounts', () => {
  it('registers exactly the twelve routes', () => {
    expect(SCREEN_COMPONENTS.map(([id]) => id).sort()).toEqual(ROUTES.map((route) => route.id).sort());
  });

  it.each(SCREEN_COMPONENTS)('%s renders its data-screen root with touch targets and accessible names', (id, Component) => {
    const { container } = render(<Component />);
    expect(container.querySelectorAll(`[data-screen="${id}"]`)).toHaveLength(1);
    expect(container.querySelectorAll('[data-screen]')).toHaveLength(1);
    expectAccessible(container);
  });
});

describe('app shell and routing', () => {
  it('lazily loads all twelve screens through the route table', async () => {
    const { container } = render(<AppShell />);
    for (const { id, title } of ROUTES) {
      act(() => go(id));
      await waitFor(() => expect(container.querySelector(`[data-screen="${id}"]`)).not.toBeNull(), LAZY_TIMEOUT);
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(title);
      expect(window.location.hash).toBe(hrefFor(id));
      expectAccessible(container);
    }
  }, 30_000);

  it('follows hashchange through startRouter and marks the active nav item', async () => {
    window.location.hash = '#/evidence';
    const stop = startRouter(window);
    try {
      const { container } = render(<AppShell />);
      await waitFor(() => expect(container.querySelector('[data-screen="evidence"]')).not.toBeNull(), LAZY_TIMEOUT);
      window.location.hash = '#/settings';
      await waitFor(() => expect(container.querySelector('[data-screen="settings"]')).not.toBeNull(), LAZY_TIMEOUT);
      const nav = screen.getByRole('navigation', { name: '主导航' });
      const current = within(nav)
        .getAllByRole('link')
        .filter((link) => link.getAttribute('aria-current') === 'page');
      expect(current.map((link) => link.getAttribute('href'))).toEqual(['#/settings']);
    } finally {
      stop();
    }
  });

  it('navigates with the bottom bar, badges the inbox and switches paths from the status chip', async () => {
    const { container } = render(<AppShell />);
    await waitFor(() => expect(container.querySelector('[data-screen="today"]')).not.toBeNull(), LAZY_TIMEOUT);
    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(within(nav).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '#/today',
      '#/inbox',
      '#/compose',
      '#/settings',
    ]);
    const inboxLink = within(nav).getByRole('link', { name: /收件箱/ });
    expect(inboxLink.querySelector('.badge')?.textContent).toBe(String(actionableCount(DEMO_INBOX.cards)));
    fireEvent.click(inboxLink);
    await waitFor(() => expect(container.querySelector('[data-screen="inbox"]')).not.toBeNull(), LAZY_TIMEOUT);
    await waitFor(() => expect(inboxLink.getAttribute('aria-current')).toBe('page'));

    const chip = screen.getByRole('button', { name: /当前连接：局域网直连/ });
    fireEvent.click(chip);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已切换到加密中继'));
    expect(chip.getAttribute('aria-label')).toContain('加密中继');
    fireEvent.click(within(screen.getByRole('status')).getByRole('button', { name: '知道了' }));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('floats the diagnostics overlay once enabled in settings', () => {
    settingsStore.update((state) => ({ ...state, diagnostics: true }));
    const { container } = render(<AppShell />);
    const overlay = container.querySelector('aside.diag');
    expect(overlay?.getAttribute('aria-label')).toBe('诊断叠层');
    expect(overlay?.textContent).toContain('往返 18 ms');
    expect(overlay?.textContent).toContain('序号 482');
  });
});

describe('today', () => {
  it('shows the connection, the focus card and counts that open the matching inbox segment', () => {
    const { container } = render(<M0Today />);
    const connection = region('连接状态');
    expect(connection.textContent).toContain('已连接 demo-host');
    expect(connection.textContent).toContain('局域网直连');
    expect(connection.textContent).toContain('往返时延 18 ms');
    const focus = region('焦点待拍板');
    expect(focus.textContent).toContain('架构方案分歧');
    expect(within(focus).getByRole('link', { name: '去拍板' }).getAttribute('href')).toBe('#/decision');
    expect(screen.getByRole('link', { name: '下发任务' }).getAttribute('href')).toBe('#/compose');
    expect(container.querySelector('[data-grey="true"]')?.textContent).toContain('后续版本启用');

    const counts = segmentCounts(DEMO_INBOX.cards);
    expect(counts).toEqual({ all: 7, decide: 3, merge: 2, pc_only: 2 });
    fireEvent.click(screen.getByRole('link', { name: `待拍板 ${counts.decide} 项` }));
    expect(inboxStore.get().segment).toBe('decide');
    expect(routeStore.get().route).toBe('inbox');
    fireEvent.click(screen.getByRole('link', { name: `全部 ${counts.all} 项` }));
    expect(inboxStore.get().segment).toBe('all');
  });

  it('reports reconnecting without a stale round-trip time', () => {
    sessionStore.update((state) => ({ ...state, connection: { ...state.connection, path: 'offline', rttMs: null } }));
    render(<M0Today />);
    const connection = region('连接状态');
    expect(connection.textContent).toContain('正在重连电脑');
    expect(connection.textContent).toContain('往返时延：重连后恢复');
  });
});

describe('compose', () => {
  it('lists authorised projects and execution modes with tier badges', () => {
    const { container } = render(<MCComposer />);
    const projects = within(region('已授权项目')).getAllByRole('button');
    expect(projects.map((button) => button.textContent)).toEqual(['demo-api', 'demo-web', 'demo-cli']);
    expect(projects.map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
    fireEvent.click(projects[1]);
    expect(composeStore.get().projectId).toBe('demo-web');
    expect(projects[1].getAttribute('aria-pressed')).toBe('true');

    const modes = region('执行形态');
    expect(modes.querySelectorAll('.mode-tile')).toHaveLength(4);
    expect(within(modes).getByRole('button', { name: /沙箱交付/ }).getAttribute('aria-pressed')).toBe('true');
    expect(modes.querySelector('.tier')?.textContent).toBe('T2 生物识别');
    fireEvent.click(within(modes).getByRole('button', { name: /只读快问/ }));
    expect(modes.querySelector('.tier')?.textContent).toBe('T1 滑动确认');
    expect(screen.getByRole('slider', { name: '滑动下发只读快问' }).getAttribute('aria-valuenow')).toBe('0');
    expectAccessible(container);
  });

  it('picks two to four race seats with readable seat labels and warns about low independence', () => {
    const { container } = render(<MCComposer />);
    fireEvent.click(screen.getByRole('button', { name: /并行赛马/ }));
    const race = byLabel(container, '赛马席位');
    const seats = within(race).getAllByRole('button');
    expect(seats.map((button) => button.textContent)).toEqual(
      DEMO_RACE_SEATS.map((seat) => `${seatLabel(seat.seatId)} · ${seat.model}`),
    );
    expect(seats[0].textContent).toBe('席位 1 · demo-model-a');
    const pressed = (): string[] => seats.filter((button) => button.getAttribute('aria-pressed') === 'true').map((b) => b.textContent ?? '');
    expect(pressed()).toHaveLength(2);
    expect(race.textContent).toContain('已选 2 个席位');
    expect(within(race).queryByRole('note')).toBeNull();

    fireEvent.click(seats[2]); // 与席位 1 同模型
    expect(composeStore.get().seats).toEqual(['seat-1', 'seat-2', 'seat-3']);
    expect(within(race).getByRole('note').textContent).toContain('独立性：低');
    fireEvent.click(seats[3]);
    expect(pressed()).toHaveLength(4);
    expect(race.textContent).toContain('已选 4 个席位');
    expectAccessible(container);

    fireEvent.click(seats[2]);
    fireEvent.click(seats[3]);
    expect(composeStore.get().seats).toEqual(['seat-1', 'seat-2']);
    fireEvent.click(seats[0]); // 不少于两席：取消无效
    expect(composeStore.get().seats).toEqual(['seat-1', 'seat-2']);
    expect(within(race).queryByRole('note')).toBeNull();
  });

  it('adds @ references only from file search results and removes them again', () => {
    const { container } = render(<MCComposer />);
    const brief = region('任务说明');
    const existing = within(brief).getByRole('button', { name: '移除引用 guard.ts' });
    expect(existing.textContent).toBe('@guard.ts ✕');
    const add = within(brief).getByRole('button', { name: '＋ @ 引用文件' });
    expect(add.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(add);
    expect(add.getAttribute('aria-expanded')).toBe('true');

    const results = (): string[] => [...brief.querySelectorAll('.results button')].map((button) => button.textContent ?? '');
    expect(results()).toEqual(DEMO_FILE_SEARCH.paths.filter((path) => path !== 'demo-api/src/budget/guard.ts'));
    expectAccessible(container);
    fireEvent.input(within(brief).getByRole('searchbox', { name: '搜索项目文件' }), { target: { value: 'SESSION' } });
    expect(results()).toEqual(['demo-api/src/gateway/session.ts']);
    fireEvent.click(within(brief).getByRole('button', { name: 'demo-api/src/gateway/session.ts' }));
    expect(composeStore.get().refs).toEqual(['demo-api/src/budget/guard.ts', 'demo-api/src/gateway/session.ts']);
    expect(within(brief).queryByRole('searchbox')).toBeNull();
    expect(within(brief).getByRole('button', { name: '移除引用 session.ts' })).toBeTruthy();

    fireEvent.click(add);
    fireEvent.input(within(brief).getByRole('searchbox'), { target: { value: 'no-such-file' } });
    expect(results()).toEqual([]);
    expect(brief.textContent).toContain('没有匹配的文件');
    fireEvent.click(within(brief).getByRole('button', { name: '移除引用 guard.ts' }));
    expect(composeStore.get().refs).toEqual(['demo-api/src/gateway/session.ts']);

    const prompt = within(brief).getByRole('textbox', { name: '任务说明' });
    expect(prompt.closest('label')?.className).toBe('form-field');
    fireEvent.input(prompt, { target: { value: '补齐预算守卫的边界用例' } });
    expect(composeStore.get().prompt).toBe('补齐预算守卫的边界用例');
  });

  it('caps the budget slider at the device ceiling', () => {
    render(<MCComposer />);
    const slider = screen.getByRole('slider', { name: '单次预算' }) as HTMLInputElement;
    expect(slider.closest('label')?.className).toBe('form-field');
    expect(slider.getAttribute('max')).toBe('200000');
    expect(slider.value).toBe('150000');
    expect(screen.getByText('150,000 / 封顶 200,000')).toBeTruthy();
    fireEvent.input(slider, { target: { value: '50000' } });
    expect(composeStore.get().budget).toBe(50000);
    expect(screen.getByText('50,000 / 封顶 200,000')).toBeTruthy();
  });

  it('offers direct write only under the advanced toggle with a risk note, and signs write modes', () => {
    const { container } = render(<MCComposer />);
    const advanced = screen.getByRole('button', { name: '高级选项' });
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: /直接写入/ })).toBeNull();
    fireEvent.click(advanced);
    expect(advanced.getAttribute('aria-expanded')).toBe('true');
    expectAccessible(container);
    const direct = screen.getByRole('button', { name: /直接写入/ });
    fireEvent.click(direct);
    expect(composeStore.get().mode).toBe('direct');
    // 直接写入与网关同档（T3：确认码 + 生物识别），不得降为沙箱写入的 T2。
    expect(direct.getAttribute('aria-pressed')).toBe('true');
    expect(direct.textContent).toContain('直接写入');
    const directBadge = region('执行形态').querySelector('.tier');
    expect(directBadge?.classList.contains('tier-t3')).toBe(true);
    expect(directBadge?.textContent).toBe('T3 确认码 + 生物识别');
    expect(directBadge?.textContent).toMatch(/^T3 /);
    const notes = screen.getAllByRole('note').map((note) => note.textContent ?? '');
    expect(notes.some((text) => text.startsWith('风险提示'))).toBe(true);
    expect(notes).toContain('直接写入的手机端签名后续版本启用，请在电脑上发起。');
    expect(screen.queryByRole('button', { name: '生物识别签名并下发' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /沙箱交付/ }));
    expect(region('执行形态').querySelector('.tier')?.textContent).toBe('T2 生物识别');
    fireEvent.click(screen.getByRole('button', { name: '生物识别签名并下发' }));
    expect(signStore.get().caseId).toBe('dispatch');
    expect(routeStore.get().route).toBe('sign');
  });

  it('sends read-only modes with the T1 slide and returns to today', () => {
    render(<MCComposer />);
    fireEvent.click(screen.getByRole('button', { name: /仅出规划卡/ }));
    fireEvent.click(screen.getByRole('button', { name: '无法滑动？改用按钮确认' }));
    expect(composeStore.get().sent).toBe(true);
    expect(toastStore.get().message).toBe('已下发「仅出规划卡」，电脑开始处理');
    expect(routeStore.get().route).toBe('today');
  });

  it('hides direct write without the grant and greys out the whole screen when dispatch is off', () => {
    sessionStore.update((state) => ({ ...state, device: { ...state.device, grants: [], allowTaskDispatch: false } }));
    const { container } = render(<MCComposer />);
    expect(screen.queryByRole('button', { name: '高级选项' })).toBeNull();
    expect(container.querySelector('.card-danger')?.textContent).toContain('下发开关已关闭');
    const fieldset = container.querySelector('fieldset');
    expect(fieldset?.disabled).toBe(true);
    expect(fieldset?.classList.contains('greyed')).toBe(true);
  });
});

describe('pair', () => {
  it('walks scan → SAS → permissions → passkey → done and recomputes the SAS locally', () => {
    const { container } = render(<M1Pair />);
    const current = (): string | null | undefined => container.querySelector('[aria-current="step"]')?.textContent;
    expect(current()).toBe('扫码');
    fireEvent.click(screen.getByRole('button', { name: '模拟扫到二维码' }));
    expect(current()).toBe('核对');
    expect(PAIRING_SAS).toBe(DEMO_PAIRING.expectedSas);
    expect(byLabel(container, '配对核对码').textContent).toBe(formatSas(DEMO_PAIRING.expectedSas));
    expectAccessible(container);

    fireEvent.click(screen.getByRole('button', { name: '电脑已确认，继续' }));
    expect(current()).toBe('权限');
    fireEvent.click(screen.getByRole('button', { name: '同意并继续' }));
    expect(current()).toBe('通行密钥');
    expect(screen.getByRole('note').textContent).toContain('本设备最高 T1');
    fireEvent.click(screen.getByRole('button', { name: '注册 Passkey（演示）' }));
    expect(current()).toBe('完成');
    expect(pairStore.get().passkey).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('已注册 Passkey');
    expect(screen.getByRole('link', { name: '进入今天' }).getAttribute('href')).toBe('#/today');
  });

  it('states the T1 ceiling when Passkey registration is skipped', () => {
    pairStore.set({ step: 'passkey', failure: null, passkey: false });
    render(<M1Pair />);
    fireEvent.click(screen.getByRole('button', { name: '暂不注册' }));
    expect(screen.getByRole('status').textContent).toContain('尚未注册 Passkey：本设备最高 T1。');
  });

  it.each([
    ['演示：二维码过期', '二维码已过期'],
    ['演示：核对码不一致', '核对码不一致，配对已中止'],
    ['演示：电脑拒绝', '电脑拒绝了本次配对'],
  ])('%s shows a failure state that restarts scanning', (action, title) => {
    const { container } = render(<M1Pair />);
    fireEvent.click(screen.getByRole('button', { name: '模拟扫到二维码' }));
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(within(screen.getByRole('alert')).getByRole('heading').textContent).toBe(title);
    expectAccessible(container);
    fireEvent.click(screen.getByRole('button', { name: '重新扫码' }));
    expect(pairStore.get()).toEqual({ step: 'scan', failure: null, passkey: false });
  });
});

describe('inbox', () => {
  it('segments cards with a ChoiceGroup and never renders actions on desktop-only cards', () => {
    const { container } = render(<M2Inbox />);
    const choices = within(screen.getByRole('group', { name: '收件箱分段' })).getAllByRole('button');
    expect(choices.map((button) => button.textContent)).toEqual(['全部 7', '待拍板 3', '待合入 2', '需回电脑 2']);
    expect(choices.map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false', 'false']);

    const cards = (): HTMLElement[] => [...container.querySelectorAll<HTMLElement>('.inbox-card')];
    expect(cards()).toHaveLength(DEMO_INBOX.cards.length);
    for (const card of cards()) expect(card.querySelector('.tier')?.textContent).toMatch(/^T[0-3] /);
    const desktopOnly = cards().filter((card) => card.dataset.desktopOnly === 'true');
    expect(desktopOnly.map((card) => card.dataset.run).sort()).toEqual(['run-desk-1', 'run-guard-1']);
    for (const card of desktopOnly) {
      expect(card.querySelectorAll('button, a, input')).toHaveLength(0);
      expect(card.textContent).toContain(DESKTOP_ONLY_MESSAGE);
    }
    expect(container.querySelector('[data-run="run-fuse-1"]')?.textContent).toContain('另有 2 项排队');

    fireEvent.click(choices[3]);
    expect(choices[3].getAttribute('aria-pressed')).toBe('true');
    expect(cards().map((card) => card.dataset.segment)).toEqual(['pc_only', 'pc_only']);
    fireEvent.click(choices[2]);
    expect(cards().map((card) => card.dataset.run)).toEqual(['run-merge-1', 'run-merge-2']);
    expectAccessible(container);
    const merge2 = container.querySelector('[data-run="run-merge-2"]') as HTMLElement;
    fireEvent.click(within(merge2).getByRole('link', { name: '处理：产出含越界文件' }));
    expect(diffStore.get().runId).toBe('run-merge-2');
    expect(routeStore.get().route).toBe('diff');
  });
});

describe('decision', () => {
  it('selects an option, annotates it and confirms with the keyboard-operable slider', () => {
    const { container } = render(<M3Decision />);
    const radios = within(screen.getByRole('radiogroup', { name: '决策选项' })).getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(radios[0].textContent).toContain('推荐');
    fireEvent.click(radios[1]);
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);

    const note = screen.getByRole('textbox', { name: /批注/ });
    expect(note.getAttribute('maxlength')).toBe('2000');
    expect(note.closest('label')?.className).toBe('form-field');
    fireEvent.input(note, { target: { value: '先隔离再补网络策略' } });
    expect(decisionStore.get().note).toBe('先隔离再补网络策略');
    expectAccessible(container);

    const slider = screen.getByRole('slider', { name: '滑动确认：先落地完整工作树隔离' });
    expect(['aria-valuemin', 'aria-valuemax', 'aria-valuenow'].map((attr) => slider.getAttribute(attr))).toEqual([
      '0',
      '100',
      '0',
    ]);
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider.getAttribute('aria-valuenow')).toBe('50');
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    expect(slider.getAttribute('aria-valuenow')).toBe('40');
    expect(decisionStore.get().submitted).toBe(false);
    fireEvent.keyDown(slider, { key: 'End' });

    expect(decisionStore.get().submitted).toBe(true);
    const receipt = screen.getByRole('status');
    expect(receipt.textContent).toContain('已提交：先落地完整工作树隔离');
    expect(receipt.textContent).toContain('批注 9 字');
    expect(radios.every((radio) => (radio as HTMLButtonElement).disabled)).toBe(true);
    expect(toastStore.get().message).toBe('已提交决策：先落地完整工作树隔离');
  });
});

describe('budget fuse', () => {
  it('shows the ring gauge and accepts the current output with the T1 slide', () => {
    const { container } = render(<M4Fuse />);
    expect(container.querySelector('figure.ring')?.getAttribute('aria-label')).toBe('预算已用 18%');
    expect(within(screen.getByRole('list', { name: '验证结果' })).getAllByRole('listitem')).toHaveLength(3);
    expect([...container.querySelectorAll('.tier')].map((badge) => badge.textContent)).toEqual([
      'T1 滑动确认',
      'T2 生物识别',
    ]);
    expectAccessible(container);
    fireEvent.keyDown(screen.getByRole('slider', { name: '滑动采纳当前产出' }), { key: 'Enter' });
    expect(fuseStore.get().accepted).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('已采纳当前产出');
    expect(screen.getByRole('link', { name: '去看差异' }).getAttribute('href')).toBe('#/diff');
  });

  it('routes the budget extension to signing', () => {
    render(<M4Fuse />);
    fireEvent.click(screen.getByRole('link', { name: '追加预算' }));
    expect(signStore.get().caseId).toBe('budget');
    expect(routeStore.get().route).toBe('sign');
  });
});

describe('red-line boundary', () => {
  it('renders no action on external-approval items and gates the remote retry behind review', () => {
    const { container } = render(<M5RedLine />);
    const external = container.querySelector('[data-external-approval="true"]') as HTMLElement;
    expect(external.querySelectorAll('button, a, input')).toHaveLength(0);
    expect(external.textContent).toContain(DESKTOP_ONLY_MESSAGE);

    const toggle = screen.getByRole('button', { name: '展开旧任务摘要' });
    const ack = screen.getByRole('checkbox', { name: /我已核对旧任务状态/ }) as HTMLInputElement;
    const confirm = screen.getByRole('button', { name: '确认重试并签名' }) as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(ack.disabled).toBe(true);
    expect(confirm.disabled).toBe(true);
    expectAccessible(container);

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector(`#${toggle.getAttribute('aria-controls') ?? ''}`)?.textContent).toContain('demo-node-1');
    expect(ack.disabled).toBe(false);
    expect(confirm.disabled).toBe(true);
    fireEvent.click(ack);
    expect(boundaryStore.get().acknowledged).toBe(true);
    expect(confirm.disabled).toBe(false);
    expectAccessible(container);
    fireEvent.click(confirm);
    expect(signStore.get().caseId).toBe('remote');
    expect(routeStore.get().route).toBe('sign');
  });
});

describe('diff and merge', () => {
  it('offers a merge for the clean run and withholds it while out-of-scope files are not granted', () => {
    const { container } = render(<M6Diff />);
    const choices = within(screen.getByRole('group', { name: '选择待合入产出' })).getAllByRole('button');
    expect(choices.map((button) => button.textContent)).toEqual(['认证模块', '构建脚本']);
    expect(container.querySelectorAll('section.diff')).toHaveLength(3);
    expect(container.querySelector('.diff-no')?.getAttribute('aria-hidden')).toBe('true');
    expect(region('合入预览').textContent).toContain('0a1b2c3d4e5f');
    expect(screen.getByRole('button', { name: '签名合入' })).toBeTruthy();
    expectAccessible(container);

    fireEvent.click(choices[1]);
    expect(choices[1].getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('section.diff.is-out')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '签名合入' })).toBeNull();
    expect(screen.getByRole('note').textContent).toBe('含 1 个越界文件，须回电脑授予后才能合入。');

    fireEvent.click(choices[0]);
    fireEvent.click(screen.getByRole('button', { name: '签名合入' }));
    expect(signStore.get().caseId).toBe('merge');
    expect(routeStore.get().route).toBe('sign');
  });
});

describe('what you see is what you sign', () => {
  it.each(Object.keys(SIGN_CASES) as SignCaseId[])('%s: the local challenge matches the gateway', (caseId) => {
    expect(localChallengeHex(SIGN_CASES[caseId])).toBe(SIGN_CASES[caseId].expectedChallengeHex);
    prepareSign(caseId);
    const { container } = render(<M7Sign />);
    expect(container.textContent).toContain('本机重算与网关一致');
    expectAccessible(container);
  });

  it('renders every field, folds unknown ones as raw JSON and pages long path lists', () => {
    prepareSign('merge');
    const { container } = render(<M7Sign />);
    const unknown = container.querySelector('[data-field="policyEcho"]') as HTMLElement;
    expect(unknown.dataset.known).toBe('false');
    expect(unknown.querySelector('details summary')?.textContent).toBe('policyEcho（原文）');
    expect(unknown.querySelector('pre')?.textContent).toContain('demo-reviewer');
    expect(container.querySelector('[data-field="approvedOutOfScopePaths"] dd')?.textContent).toBe('无');

    const paths = container.querySelector('[data-field="paths"]') as HTMLElement;
    expect(paths.querySelectorAll('li')).toHaveLength(PAGE_SIZE);
    expect(paths.textContent).toContain('第 1 / 2 页（共 60 条）');
    fireEvent.click(within(paths).getByRole('button', { name: '下一页' }));
    expect(paths.querySelectorAll('li')).toHaveLength(60 - PAGE_SIZE);
    expect(paths.querySelector('ol')?.getAttribute('start')).toBe(String(PAGE_SIZE + 1));
    expect((within(paths).getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(paths).getByRole('button', { name: '上一页' }));
    expect(signStore.get().page).toBe(0);
    expectAccessible(container);
  });

  it('signs a T2 merge without a confirmation code', () => {
    prepareSign('merge');
    render(<M7Sign />);
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '使用 Passkey 签名' }));
    expect(signStore.get().signed).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('签名已提交');
    expect(screen.getByRole('link', { name: '查看证据与席位' }).getAttribute('href')).toBe('#/evidence');
  });

  it('requires the 4-digit confirmation code for partial T3 and strips non-digits', () => {
    prepareSign('remote');
    const { container } = render(<M7Sign />);
    const code = screen.getByRole('textbox', { name: /4 位确认码/ }) as HTMLInputElement;
    expect(code.closest('label')?.className).toBe('form-field');
    expect(code.getAttribute('inputmode')).toBe('numeric');
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    expect(code.maxLength).toBe(4);
    const sign = screen.getByRole('button', { name: '使用 Passkey 签名' }) as HTMLButtonElement;
    expect(sign.disabled).toBe(true);
    expectAccessible(container);

    fireEvent.input(code, { target: { value: '1a2b3' } });
    expect(code.value).toBe('123');
    expect(signStore.get().code).toBe('123');
    expect(sign.disabled).toBe(true);
    fireEvent.input(code, { target: { value: '1234' } });
    expect(sign.disabled).toBe(false);
    fireEvent.click(sign);
    expect(signStore.get().signed).toBe(true);
    expect(toastStore.get().message).toBe('签名已提交，等待电脑执行');
  });

  it('refuses to sign once the summary digest has been tampered with', () => {
    prepareSign('dispatch');
    render(<M7Sign />);
    fireEvent.click(screen.getByRole('button', { name: '演示：模拟摘要被篡改' }));
    expect(screen.getByRole('alert').textContent).toContain('摘要不一致');
    expect(screen.queryByRole('button', { name: '使用 Passkey 签名' })).toBeNull();
  });

  it('refuses budgets above the device ceiling', () => {
    sessionStore.update((state) => ({ ...state, device: { ...state.device, maxTaskBudgetTokens: 100000 } }));
    prepareSign('dispatch');
    render(<M7Sign />);
    expect(screen.getByRole('alert').textContent).toContain('超出封顶，拒绝签名');
    expect((screen.getByRole('button', { name: '使用 Passkey 签名' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('evidence and seats', () => {
  it('tabulates seat outcomes with the shared seat labels and greys out unsupported cards', () => {
    const { container } = render(<M8Evidence />);
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((th) => th.getAttribute('scope'))).toEqual([
      'col',
      'col',
      'col',
      'col',
    ]);
    const rows = [...table.querySelectorAll('tbody tr')];
    expect(rows.map((row) => row.querySelector('td')?.textContent)).toEqual(
      DEMO_SEAT_OUTCOMES.map((seat) => seatLabel(seat.seatId)),
    );
    expect(rows[0].querySelector('td')?.textContent).toBe('席位 1');
    expect(screen.getByText('全部通过')).toBeTruthy();
    const grey = [...container.querySelectorAll('[data-grey="true"]')];
    expect(grey).toHaveLength(2);
    for (const card of grey) expect(card.getAttribute('aria-disabled')).toBe('true');
    expectAccessible(container);
  });
});

describe('resume', () => {
  it('shows the stale receipt, refreshes on a cursor gap and switches paths', () => {
    const { container } = render(<M9Resume />);
    expect(staleReceipt(DEMO_STALE)).toMatch(/^已在 电脑 于 \d{2}:\d{2} 处理$/);
    expect(staleReceipt({ ...DEMO_STALE, resolvedAt: null })).toBe('已在 电脑 处理');
    expect(region('抢批回执').textContent).toContain(staleReceipt(DEMO_STALE));

    const resume = region('断线续传');
    expect(resume.textContent).toContain('已补齐 2 条');
    expect(resume.textContent).toContain('游标连续，无需全量刷新。');
    expectAccessible(container);
    fireEvent.click(within(resume).getByRole('button', { name: '演示：游标出现断档' }));
    expect(within(resume).getByRole('status').textContent).toContain(`已全量刷新收件箱（${DEMO_INBOX.cards.length} 项）`);
    expect(within(resume).queryByRole('button')).toBeNull();

    const network = region('切换网络');
    fireEvent.click(within(network).getByRole('button', { name: '演示：切换网络' }));
    expect(network.textContent).toContain('当前路径：加密中继 · 已切换 1 次');
    expect(toastStore.get().message).toBe('已切换到加密中继');
  });
});

describe('settings', () => {
  it('toggles the push and diagnostics switches and applies the theme choice', () => {
    const { container } = render(<M10Settings />);
    const push = screen.getByRole('switch', { name: /推送提醒/ });
    expect(push.getAttribute('aria-checked')).toBe('true');
    expect(push.textContent).toContain(PUSH_PREVIEW);
    expect(push.querySelector('.switch')?.textContent).toBe('开');
    fireEvent.click(push);
    expect(push.getAttribute('aria-checked')).toBe('false');
    expect(push.querySelector('.switch')?.textContent).toBe('关');
    expect(settingsStore.get().push).toBe(false);

    fireEvent.click(screen.getByRole('switch', { name: /诊断叠层/ }));
    expect(settingsStore.get().diagnostics).toBe(true);

    const theme = screen.getByRole('group', { name: '主题' });
    fireEvent.click(within(theme).getByRole('button', { name: '深色' }));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(within(theme).getByRole('button', { name: '深色' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(theme).getByRole('button', { name: '跟随系统' }));
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
    expect(region('会话与路径').textContent).toContain('默认关闭');
    expectAccessible(container);
  });

  it('reads the build hash from build-info.json at runtime', async () => {
    const hash = 'ab'.repeat(32);
    stubBuildInfo(hash);
    render(<M10Settings />);
    await waitFor(() => expect(screen.getByText(hash)).toBeTruthy());
    expect(settingsStore.get().buildHashState).toBe('ready');
  });

  it('falls back gracefully when build-info.json is unavailable', async () => {
    render(<M10Settings />);
    await waitFor(() => expect(screen.getByText('无法读取构建哈希（开发模式或离线）')).toBeTruthy());
    expect(settingsStore.get().buildHashState).toBe('unavailable');
  });

  it('asks for confirmation before revoking and offers re-pairing afterwards', () => {
    const { container } = render(<M10Settings />);
    fireEvent.click(screen.getByRole('button', { name: '本机退出并吊销' }));
    const dialog = screen.getByRole('alertdialog', { name: '确认吊销' });
    expectAccessible(container);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(settingsStore.get().revoke).toBe('idle');

    fireEvent.click(screen.getByRole('button', { name: '本机退出并吊销' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认吊销' }));
    expect(settingsStore.get()).toMatchObject({ revoke: 'revoked', push: false, diagnostics: false });
    expect(toastStore.get().message).toBe('本机已退出并吊销');
    fireEvent.click(screen.getByRole('link', { name: '重新扫码配对' }));
    expect(settingsStore.get().revoke).toBe('idle');
    expect(routeStore.get().route).toBe('pair');
  });
});
