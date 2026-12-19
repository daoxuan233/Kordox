// 驱动真实 PWA 界面（live 模式）的页面级操作：配对、路径胶囊、续传统计、滑动确认、签署屏。
// 选择器只用无障碍名称、可见中文文案与界面既有 data-* 属性；不读取任何应用内部状态。

import { expect, type Page } from '@playwright/test';
import type { HarnessClient } from './browser';
import type { TestGateway } from './gateway';

/** SlideConfirm 的按钮替代入口（无障碍兜底，同一 onConfirm）。 */
export const ALT_CONFIRM = '无法滑动？改用按钮确认';
export const REVOKED_MESSAGE = '本设备已被移除，请重新扫码配对';
export const UNREACHABLE_TEXT = '需与电脑同网或开启中继';

export type PathKind = 'lan' | 'tailnet' | 'relay' | 'offline';

export async function gotoRoute(page: Page, origin: string, route: string): Promise<void> {
  await page.goto(`${origin}/#/${route}`);
}

/** hash 路由内跳转（不重新加载页面，内存中的选中项与签署流保持不变）。 */
export async function hashRoute(page: Page, route: string): Promise<void> {
  await page.evaluate((target) => {
    window.location.hash = `#/${target}`;
  }, route);
}

/** 头部连接胶囊（live 模式下 aria-label 以「点按查看路径链路」结尾）显示为给定路径。 */
export async function waitPath(page: Page, kind: PathKind, timeout = 30_000): Promise<void> {
  await expect(page.getByRole('button', { name: /点按查看路径链路$/ })).toBeVisible({ timeout });
  await expect(page.locator(`button.conn-chip.path-${kind}`)).toBeVisible({ timeout });
}

export type PasskeyStep = 'skip' | 'register';

export interface PairOutcome {
  readonly deviceId: string;
  /** 'register' 时：Passkey 注册是否成功（失败时附界面提示文案）。'skip' 时恒为 null。 */
  readonly passkey: { readonly registered: boolean; readonly message: string | null } | null;
}

/**
 * 扫码配对（粘贴配对码）→ 手机核对码与网关 stderr 核对码逐位相等 → 电脑确认（stdin）→ Passkey 一步：
 * 'skip' 点「暂不注册」（本设备最高 T1）；'register' 以 CDP 虚拟认证器注册 ES256 Passkey 并如实返回结果（不在此断言）。
 * 之后整页重载一次，使 companion.hello 带上电脑侧刚下发的设备授权。
 */
export async function pairDevice(
  page: Page,
  origin: string,
  gateway: TestGateway,
  harness: HarnessClient,
  passkey: PasskeyStep = 'skip',
  reload = true,
): Promise<PairOutcome> {
  await gotoRoute(page, origin, 'pair');
  const code = page.getByLabel('或粘贴电脑上显示的配对码');
  await expect(code).toBeVisible({ timeout: 30_000 });
  await code.fill(JSON.stringify(gateway.ready.pairingOffer));
  await page.getByRole('button', { name: '开始配对' }).click();
  const sasNode = page.getByLabel('配对核对码');
  await expect(sasNode).toHaveText(/\d{3}/, { timeout: 30_000 });
  const phoneSas = ((await sasNode.textContent()) ?? '').replace(/\D/g, '');
  const desktopSas = await gateway.pairingSas();
  expect(phoneSas, 'phone and computer derive the same SAS').toBe(desktopSas);
  gateway.confirmPairing(desktopSas);
  await page.getByRole('button', { name: '两边一致，继续' }).click();
  const register = page.getByRole('button', { name: '注册 Passkey' });
  await expect(register).toBeEnabled({ timeout: 30_000 });
  let outcome: PairOutcome['passkey'] = null;
  if (passkey === 'register') {
    await register.click();
    const done = page.getByText('已注册 Passkey，本设备最高可审批 T3（部分）。');
    const failed = page.locator('section.card p.hint.risk[role="alert"]');
    await expect(done.or(failed)).toBeVisible({ timeout: 30_000 });
    outcome = (await done.isVisible())
      ? { registered: true, message: null }
      : { registered: false, message: ((await failed.textContent()) ?? '').trim() };
    if (!outcome.registered) await page.getByRole('button', { name: '暂不注册' }).click();
  } else {
    await page.getByRole('button', { name: '暂不注册' }).click();
    await expect(page.getByText('尚未注册 Passkey：本设备最高 T1。')).toBeVisible();
  }
  const ticket = await harness.invoke('ticket');
  if (!ticket) throw new Error('pairing finished without a session ticket');
  if (reload) {
    await page.reload();
    await gotoRoute(page, origin, 'today');
  }
  await waitPath(page, 'tailnet');
  return { deviceId: ticket.deviceId, passkey: outcome };
}

export interface ResumeStats {
  readonly resumedFrom: number;
  readonly replayed: number;
  readonly switches: number;
  readonly afterSeq: number;
  readonly path: string;
  readonly listed: readonly number[];
}

/** 抢批与续传屏的「断线续传」「切换网络」两段（需当前位于 #/resume 且已连接）。 */
export async function resumeStats(page: Page): Promise<ResumeStats> {
  return page.evaluate(() => {
    const text = (label: string): string => document.querySelector(`section[aria-label="${label}"]`)?.textContent ?? '';
    const resume = text('断线续传');
    const network = text('切换网络');
    const resumed = /从第\s*(\d+)\s*条之后续传，已补齐\s*(\d+)\s*条/.exec(resume);
    const moved = /当前路径：(.+?)\s*·\s*已切换\s*(\d+)\s*次\s*·\s*事件序号\s*(\d+)/.exec(network);
    const listed = [...document.querySelectorAll('section[aria-label="断线续传"] li .mono')].map((node) =>
      Number((node.textContent ?? '').replace(/\D/g, '')),
    );
    return {
      resumedFrom: resumed ? Number(resumed[1]) : -1,
      replayed: resumed ? Number(resumed[2]) : -1,
      path: moved ? moved[1] : '',
      switches: moved ? Number(moved[2]) : -1,
      afterSeq: moved ? Number(moved[3]) : -1,
      listed,
    };
  });
}

/** 已连接且事件序号 ≥ target（续传屏）。 */
export async function waitSeq(page: Page, target: number, kind: PathKind, timeout = 30_000): Promise<void> {
  await page.waitForFunction(
    ([seq, path]) => {
      const chip = document.querySelector('button.conn-chip');
      if (!chip || !chip.classList.contains(`path-${path}`)) return false;
      const network = document.querySelector('section[aria-label="切换网络"]')?.textContent ?? '';
      const match = /事件序号\s*(\d+)/.exec(network);
      return match !== null && Number(match[1]) >= seq;
    },
    [target, kind] as const,
    { polling: 10, timeout },
  );
}

/** 滑动确认：经同一 onConfirm 的按钮替代入口（与单测口径一致）。 */
export async function slideConfirm(page: Page, scope?: string): Promise<void> {
  const root = scope ? page.locator(`section[aria-label="${scope}"]`) : page;
  await root.getByRole('button', { name: ALT_CONFIRM }).click();
}

/** 所见即所签屏：等待待签事项就绪（第一段已返回 CONFIRMATION_REQUIRED 且本机核对通过）。 */
export async function waitSignScreen(page: Page, method: string, timeout = 30_000): Promise<void> {
  await expect(page.locator(`section[aria-label="待签事项"][data-live-sign="${method}"]`)).toBeVisible({ timeout });
}

/** 所见即所签：可选 4 位确认码 → 滑动确认（Passkey 断言）→ 等待「签名已提交」或失败横幅。 */
export async function approveOnSign(page: Page, confirmCode?: string): Promise<void> {
  if (confirmCode !== undefined) {
    await page.getByRole('textbox', { name: '请输入电脑屏幕上显示的 4 位确认码' }).fill(confirmCode);
  }
  await slideConfirm(page, '签名');
}
