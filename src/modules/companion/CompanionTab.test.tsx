/**
 * M2-F01 ·「手机远程」页签（D1）：默认最小权限四值；require_webauthn_t2 置灰且不可切换并标注「M2 强制开启」；
 * 中继首次开启的知情确认（M2-UD-06；未配备官方中继地址时官方选项置灰并引导自托管）；四项危险能力逐项风险知情勾选；
 * 演示模式掩码；页脚版本与短哈希；设备列表（计数器回退标红、吊销 / 一键吊销全部复用 CONFIRM_REASON_COPY，后者按
 * 已配对设备数（含离线）展示）；网关未下发授权（policyKnown=false）时显示「未知」并明示整体覆盖；新设备授权写入失败
 * 立即吊销；网关未回传新设备 ID 时不写授权（提交前明示，非默认授权完成后告警）；写操作失败按错误目录展示。
 * 写操作与状态全部经 ./api 注入（vi.mock）；夹具只用 demo-phone-<n>、192.0.2.0/24、pwa-preview.example.com。
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONFIRM_REASON_COPY } from '../../components/common/confirmationCopy';
import { describeError } from '../../components/common/errorCatalog';
import { AppError } from '../../ipc/errors';
import type { Project } from '../../ipc/types';
import type { NodesModalTabContext } from '../../kernel/slotContexts';
import { useWorkspaceStore } from '../../state/projects';
import type { CompanionDeviceView, CompanionStatus } from './api';
import CompanionTab, {
  OFFICIAL_RELAY_UNAVAILABLE_NOTE,
  PAIRED_DEFAULT_POLICY_NOTE,
  PAIRED_GRANTS_DEFERRED_NOTE,
  PAIR_GRANTS_FAILED_NOT_REVOKED,
  PAIR_GRANTS_FAILED_REVOKED,
  PAIR_GRANTS_PENDING_HINT,
  WEBAUTHN_FORCED_LABEL,
  maskText,
} from './CompanionTab';

const fake = vi.hoisted(() => ({
  status: null as unknown,
  devices: [] as unknown[],
  listeners: new Set<(status: unknown) => void>(),
}));

const api = vi.hoisted(() => ({
  companionGatewaySet: vi.fn((): Promise<void> => Promise.resolve()),
  companionSettingsSet: vi.fn((): Promise<void> => Promise.resolve()),
  companionPairStart: vi.fn(() =>
    Promise.resolve({ pairingId: 'pair-demo-1', qrPayload: 'kordox-pair:v1:pair-demo-1', expiresAt: Date.now() + 120_000 }),
  ),
  companionPairConfirm: vi.fn((): Promise<{ deviceId: string | null }> => Promise.resolve({ deviceId: 'demo-phone-1' })),
  companionPairAbort: vi.fn((): Promise<void> => Promise.resolve()),
  companionDeviceUpdate: vi.fn((): Promise<void> => Promise.resolve()),
  companionDeviceRevoke: vi.fn((): Promise<void> => Promise.resolve()),
  companionDevicesRevokeAll: vi.fn((): Promise<void> => Promise.resolve()),
}));

vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  ...api,
  companionStatus: vi.fn(() => Promise.resolve(fake.status)),
  companionDevicesList: vi.fn(() => Promise.resolve(fake.devices)),
  subscribeCompanionStatus: vi.fn((listener: (status: unknown) => void) => {
    fake.listeners.add(listener);
    return () => fake.listeners.delete(listener);
  }),
}));

function status(patch: Partial<CompanionStatus> = {}): CompanionStatus {
  return {
    gatewayEnabled: true,
    paths: {
      lan: { available: true, address: '192.0.2.10:7443' },
      tailnet: { available: false, address: null },
      relay: { available: false, address: null },
    },
    activePath: null,
    keepAwake: { held: true, reason: '手机网关在线' },
    sessions: 0,
    devices: 0,
    pending: 0,
    gatewayVersion: '0.2.0',
    gatewayCommit: '1a2b3c4d5e6',
    pairing: null,
    settings: {
      gatewayEnabled: true,
      relayEnabled: false,
      relayKind: null,
      relayUrl: null,
      relayConsentedAt: null,
      tailnetWssEnabled: false,
      keepAwakePinned: false,
      vapidPublicKey: null,
    },
    ...patch,
  };
}

function device(patch: Partial<CompanionDeviceView> = {}): CompanionDeviceView {
  return {
    deviceId: 'demo-phone-1',
    displayName: 'demo-phone-1',
    online: true,
    lastPath: 'lan',
    lastSeenAt: 1_700_000_000_000,
    webauthnRegistered: true,
    revokedAt: null,
    revokeReason: null,
    requireWebauthnT2: true,
    scopes: ['p-1'],
    tierMax: 't1',
    grants: ['command_approval'],
    allowTaskDispatch: false,
    maxTaskBudgetTokens: 200_000,
    ...patch,
  };
}

function ctx(part: 'label' | 'panel' = 'panel'): NodesModalTabContext {
  return {
    projectId: 'p-1',
    enabledModules: ['companion'],
    part,
    activeTabId: 'companion.tab',
    selectTab: () => undefined,
    selectedDeviceId: null,
    selectDevice: () => undefined,
  };
}

/** 让挂起的微任务（api 返回、状态写入）全部落定。 */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderTab(initial: CompanionStatus, devices: CompanionDeviceView[] = []) {
  fake.status = initial;
  fake.devices = devices;
  const view = render(<CompanionTab ctx={ctx()} />);
  await flush();
  return view;
}

function push(next: CompanionStatus): void {
  act(() => {
    for (const listener of fake.listeners) listener(next);
  });
}

/** 走完「添加手机 → 二维码 → SAS 一致」，停在授权表单。 */
async function openGrantsForm(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: '添加手机' }));
  await flush();
  expect(screen.getByRole('img', { name: '配对二维码' })).toBeTruthy();
  push(status({ pairing: { pairingId: 'pair-demo-1', state: 'handshaken', sas: '123456', expiresAt: Date.now() + 60_000 } }));
  expect(screen.getByTestId('companion-sas').textContent).toBe('123 456');
  fireEvent.click(screen.getByRole('button', { name: '一致，继续授权' }));
  return screen.getByTestId('companion-grants-form');
}

function field(form: HTMLElement, name: string): HTMLInputElement {
  return form.querySelector(`input[name="${name}"]`) as HTMLInputElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.listeners.clear();
  useWorkspaceStore.setState({
    projects: [
      { id: 'p-1', name: 'demo-api' },
      { id: 'p-2', name: 'demo-web' },
    ] as unknown as Project[],
  });
});

afterEach(() => {
  cleanup();
});

describe('CompanionTab · 页签标题与网关', () => {
  it('label 部位只渲染页签标题「手机远程」', () => {
    render(<CompanionTab ctx={ctx('label')} />);
    expect(document.body.textContent).toBe('手机远程');
  });

  it('网关开关经 api 写入；防休眠状态明示「合盖仍会睡眠」', async () => {
    await renderTab(status());
    expect(screen.getByTestId('companion-keepawake').textContent).toContain('已持有（手机网关在线）');
    expect(screen.getByTestId('companion-keepawake').textContent).toContain('合盖仍会睡眠');
    fireEvent.click(screen.getByTestId('companion-gateway'));
    await flush();
    expect(api.companionGatewaySet).toHaveBeenCalledWith({ enabled: false });
  });

  it('页脚显示网关版本与提交短哈希', async () => {
    await renderTab(status());
    expect(screen.getByTestId('companion-footer').textContent).toBe('网关版本 0.2.0 · 提交 1a2b3c4d5e6');
  });
});

describe('CompanionTab · 添加手机与授权表单', () => {
  it('默认最小权限四值：tier_max=t1、不允许下发任务、仅 command_approval、单任务预算 200,000；提交原样写入', async () => {
    await renderTab(status());
    const form = await openGrantsForm();
    expect((form.querySelector('input[type="radio"][value="t1"]') as HTMLInputElement).checked).toBe(true);
    expect(field(form, 'allowTaskDispatch').checked).toBe(false);
    expect(field(form, 'command_approval').checked).toBe(true);
    for (const risky of ['direct_write_dispatch', 'discard_without_snapshot', 'force_out_of_scope_merge', 'budget_override']) {
      expect(field(form, risky).checked).toBe(false);
    }
    expect(field(form, 'maxTaskBudgetTokens').value).toBe('200000');
    // t3_full 收在「高级」折叠区内
    const full = form.querySelector('input[type="radio"][value="t3_full"]') as HTMLInputElement;
    expect(full.closest('details')?.querySelector('summary')?.textContent).toBe('高级');
    // 提交前即明示：网关未回传设备 ID 时先按默认最小权限接入
    expect(screen.getByTestId('companion-pair-grants-hint').textContent).toBe(PAIR_GRANTS_PENDING_HINT);
    expect(PAIR_GRANTS_PENDING_HINT).toContain('确认后将先按默认最小权限接入，自定义授权在设备首次上线后于列表点击编辑写入');

    fireEvent.click(within(form).getByRole('button', { name: '完成配对' }));
    await flush();
    expect(api.companionPairConfirm).toHaveBeenCalledWith({ pairingId: 'pair-demo-1', sasMatches: true });
    expect(api.companionDeviceUpdate).toHaveBeenCalledWith({
      deviceId: 'demo-phone-1',
      scopes: ['p-1'],
      tierMax: 't1',
      grants: ['command_approval'],
      allowTaskDispatch: false,
      maxTaskBudgetTokens: 200_000,
    });
    expect(api.companionDeviceRevoke).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toBe('已添加手机');
    expect(screen.queryByTestId('companion-pair-grants-hint')).toBeNull();
  });

  it('网关回传设备 ID 但授权写入失败：立即吊销刚配对的手机再报错，不报「已添加手机」', async () => {
    api.companionDeviceUpdate.mockRejectedValueOnce(new AppError('DB_ERROR', 'disk full'));
    await renderTab(status());
    const form = await openGrantsForm();
    fireEvent.click(form.querySelector('input[type="radio"][value="t0"]') as HTMLInputElement);
    fireEvent.click(within(form).getByRole('button', { name: '完成配对' }));
    await flush();
    expect(api.companionDeviceUpdate).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'demo-phone-1', tierMax: 't0' }));
    expect(api.companionDeviceRevoke).toHaveBeenCalledWith('demo-phone-1');
    expect(api.companionDeviceUpdate.mock.invocationCallOrder[0]).toBeLessThan(api.companionDeviceRevoke.mock.invocationCallOrder[0]);
    const title = describeError({ code: 'DB_ERROR', message: '', detail: undefined }).title;
    expect(screen.getByRole('alert').textContent).toBe(`${title}：${PAIR_GRANTS_FAILED_REVOKED}（disk full）`);
    expect(screen.queryByRole('status')).toBeNull();
    // 配对已确认（配对 ID 失效）：回到初始态，可重新添加
    expect(screen.queryByTestId('companion-grants-form')).toBeNull();
    expect(screen.getByRole('button', { name: '添加手机' })).toBeTruthy();
  });

  it('授权写入失败且吊销也失败：明示该手机仍按默认授权接入、须立即手动吊销', async () => {
    api.companionDeviceUpdate.mockRejectedValueOnce(new AppError('DB_ERROR', 'disk full'));
    api.companionDeviceRevoke.mockRejectedValueOnce(new AppError('REMOTE_UNAVAILABLE', 'Companion gateway is unavailable'));
    await renderTab(status());
    const form = await openGrantsForm();
    fireEvent.click(within(form).getByRole('button', { name: '完成配对' }));
    await flush();
    expect(api.companionDeviceRevoke).toHaveBeenCalledWith('demo-phone-1');
    const title = describeError({ code: 'DB_ERROR', message: '', detail: undefined }).title;
    expect(screen.getByRole('alert').textContent).toBe(`${title}：${PAIR_GRANTS_FAILED_NOT_REVOKED}（disk full）`);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('require_webauthn_t2 置灰且不可切换，并标注「M2 强制开启」', async () => {
    await renderTab(status());
    const form = await openGrantsForm();
    const lock = field(form, 'require_webauthn_t2');
    expect(lock.checked).toBe(true);
    expect(lock.disabled).toBe(true);
    fireEvent.click(lock);
    expect(lock.checked).toBe(true);
    expect(lock.closest('label')?.textContent).toContain(WEBAUTHN_FORCED_LABEL);
    expect(WEBAUTHN_FORCED_LABEL).toBe('M2 强制开启');
  });

  it('四项危险能力逐项风险明示；授予后须逐项勾选知情确认才能提交', async () => {
    await renderTab(status());
    const form = await openGrantsForm();
    const submit = within(form).getByRole('button', { name: '完成配对' }) as HTMLButtonElement;
    expect(form.textContent).toContain(CONFIRM_REASON_COPY.unsandboxed_write.detail);
    expect(form.textContent).toContain(CONFIRM_REASON_COPY.discard_worktree.detail);
    expect(form.textContent).toContain(CONFIRM_REASON_COPY.out_of_scope_merge.detail);
    expect(form.querySelectorAll('.cmp-risk .cmp-warn')).toHaveLength(4);

    fireEvent.click(field(form, 'direct_write_dispatch'));
    fireEvent.click(field(form, 'budget_override'));
    expect(submit.disabled).toBe(true);
    fireEvent.click(field(form, 'direct_write_dispatch-ack'));
    expect(submit.disabled).toBe(true);
    fireEvent.click(field(form, 'budget_override-ack'));
    expect(submit.disabled).toBe(false);
    // 取消授予会同时撤销知情确认；再次授予须重新勾选
    fireEvent.click(field(form, 'budget_override'));
    fireEvent.click(field(form, 'budget_override'));
    expect(field(form, 'budget_override-ack').checked).toBe(false);
    expect(submit.disabled).toBe(true);
  });

  it('单任务预算填 0 = 不限并给出风险提示；非法值禁止提交', async () => {
    await renderTab(status());
    const form = await openGrantsForm();
    fireEvent.change(field(form, 'maxTaskBudgetTokens'), { target: { value: '0' } });
    expect(within(form).getByRole('note').textContent).toContain('不限预算');
    fireEvent.change(field(form, 'maxTaskBudgetTokens'), { target: { value: '-1' } });
    expect((within(form).getByRole('button', { name: '完成配对' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('SAS 不一致 → 取消配对（经 api 中止）', async () => {
    await renderTab(status());
    fireEvent.click(screen.getByRole('button', { name: '添加手机' }));
    await flush();
    push(status({ pairing: { pairingId: 'pair-demo-1', state: 'handshaken', sas: '654321', expiresAt: Date.now() + 60_000 } }));
    fireEvent.click(screen.getByRole('button', { name: '不一致，取消配对' }));
    await flush();
    expect(api.companionPairAbort).toHaveBeenCalledWith('pair-demo-1');
    expect(screen.getByRole('button', { name: '添加手机' })).toBeTruthy();
  });
});

describe('CompanionTab · 中继首次开启（M2-UD-06）', () => {
  it('首次开启须二选一并勾选元数据知情确认；自托管须填合法 wss:// 地址', async () => {
    await renderTab(status());
    fireEvent.click(screen.getByTestId('companion-relay'));
    expect(api.companionSettingsSet).not.toHaveBeenCalled();
    const panel = screen.getByTestId('companion-relay-consent');
    const enable = within(panel).getByRole('button', { name: '开启中继' }) as HTMLButtonElement;
    expect(panel.textContent).toContain('网络地址（IP）');
    expect(enable.disabled).toBe(true);

    fireEvent.click(within(panel).getByRole('radio', { name: /自托管中继/ }));
    fireEvent.change(panel.querySelector('input[name="relayUrl"]') as HTMLInputElement, { target: { value: 'https://pwa-preview.example.com' } });
    fireEvent.click(panel.querySelector('input[name="relayAck"]') as HTMLInputElement);
    expect(enable.disabled).toBe(true);
    fireEvent.change(panel.querySelector('input[name="relayUrl"]') as HTMLInputElement, {
      target: { value: 'wss://pwa-preview.example.com/relay' },
    });
    expect(enable.disabled).toBe(false);
    fireEvent.click(enable);
    await flush();
    expect(api.companionSettingsSet).toHaveBeenCalledWith({
      relayEnabled: true,
      relayKind: 'self_hosted',
      relayUrl: 'wss://pwa-preview.example.com/relay',
      relayConsent: true,
    });
  });

  it('当前构建未配备官方中继地址：两个选项仍展示，官方中继置灰并明示改用自托管，无法以官方中继开启', async () => {
    await renderTab(status());
    fireEvent.click(screen.getByTestId('companion-relay'));
    const panel = screen.getByTestId('companion-relay-consent');
    const official = within(panel).getByRole('radio', { name: '官方中继' }) as HTMLInputElement;
    const selfHosted = within(panel).getByRole('radio', { name: /自托管中继/ }) as HTMLInputElement;
    expect(official.disabled).toBe(true);
    expect(selfHosted.disabled).toBe(false);
    expect(within(panel).getByTestId('companion-relay-official-unavailable').textContent).toBe(OFFICIAL_RELAY_UNAVAILABLE_NOTE);
    expect(OFFICIAL_RELAY_UNAVAILABLE_NOTE).toContain('当前构建未配备官方中继服务地址，请选用自托管中继（wss://）');
    fireEvent.click(panel.querySelector('input[name="relayAck"]') as HTMLInputElement);
    const enable = within(panel).getByRole('button', { name: '开启中继' }) as HTMLButtonElement;
    expect(official.checked).toBe(false);
    expect(enable.disabled).toBe(true);
    fireEvent.click(enable);
    await flush();
    expect(api.companionSettingsSet).not.toHaveBeenCalled();
  });

  it('网关已下发官方中继地址：官方中继可选，仍须勾选知情确认，提交时带上网关下发的地址', async () => {
    const base = status();
    await renderTab({ ...base, settings: { ...base.settings, relayKind: 'official', relayUrl: 'wss://pwa-preview.example.com/official' } });
    fireEvent.click(screen.getByTestId('companion-relay'));
    const panel = screen.getByTestId('companion-relay-consent');
    expect(within(panel).queryByTestId('companion-relay-official-unavailable')).toBeNull();
    const official = within(panel).getByRole('radio', { name: '官方中继' }) as HTMLInputElement;
    expect(official.disabled).toBe(false);
    fireEvent.click(official);
    const enable = within(panel).getByRole('button', { name: '开启中继' }) as HTMLButtonElement;
    expect(enable.disabled).toBe(true);
    fireEvent.click(panel.querySelector('input[name="relayAck"]') as HTMLInputElement);
    expect(enable.disabled).toBe(false);
    fireEvent.click(enable);
    await flush();
    expect(api.companionSettingsSet).toHaveBeenCalledWith({
      relayEnabled: true,
      relayKind: 'official',
      relayUrl: 'wss://pwa-preview.example.com/official',
      relayConsent: true,
    });
  });

  it('已确认过中继：开关直接写入，不再弹出知情确认', async () => {
    const consented = status();
    await renderTab({ ...consented, settings: { ...consented.settings, relayKind: 'official', relayConsentedAt: 1_700_000_000_000 } });
    fireEvent.click(screen.getByTestId('companion-relay'));
    await flush();
    expect(screen.queryByTestId('companion-relay-consent')).toBeNull();
    expect(api.companionSettingsSet).toHaveBeenCalledWith({ relayEnabled: true });
  });
});

describe('CompanionTab · 设备列表与演示模式', () => {
  it('设备列表：最近路径、在线、通行密钥、档位来自服务端；计数器回退标红', async () => {
    await renderTab(status({ devices: 1 }), [
      device(),
      device({
        deviceId: 'demo-phone-2',
        displayName: 'demo-phone-2',
        online: false,
        lastPath: 'relay',
        webauthnRegistered: false,
        revokedAt: 1_700_000_100_000,
        revokeReason: 'counter_regressed',
        tierMax: 't3_full',
      }),
    ]);
    const list = screen.getByRole('list', { name: '手机列表' });
    const first = list.querySelector('[data-device-id="demo-phone-1"]') as HTMLElement;
    expect(first.textContent).toContain('在线');
    expect(first.textContent).toContain('LAN');
    expect(first.textContent).toContain('已注册');
    expect(first.querySelector('[data-tier]')?.getAttribute('data-tier')).toBe('t1');
    const second = list.querySelector('[data-device-id="demo-phone-2"]') as HTMLElement;
    expect(second.getAttribute('data-regressed')).toBe('true');
    expect(within(second).getByRole('alert').textContent).toContain('签名计数器回退');
    expect(second.textContent).toContain('已吊销');
    expect(second.textContent).toContain('中继');
    expect(second.querySelector('[data-tier]')?.getAttribute('data-tier')).toBe('t3_full');
    expect(within(second).queryByRole('button', { name: '吊销' })).toBeNull();
  });

  it('吊销与一键吊销全部：确认文案复用 CONFIRM_REASON_COPY，确认后经 api 写入', async () => {
    await renderTab(status({ devices: 2 }), [device(), device({ deviceId: 'demo-phone-2', displayName: 'demo-phone-2' })]);
    const first = screen.getByRole('list', { name: '手机列表' }).querySelector('[data-device-id="demo-phone-1"]') as HTMLElement;
    fireEvent.click(within(first).getByRole('button', { name: '吊销' }));
    const confirm = screen.getByTestId('companion-revoke-confirm');
    expect(confirm.textContent).toContain(CONFIRM_REASON_COPY.consent_change.title);
    expect(confirm.textContent).toContain(CONFIRM_REASON_COPY.consent_change.detail);
    fireEvent.click(within(confirm).getByRole('button', { name: '确认吊销' }));
    await flush();
    expect(api.companionDeviceRevoke).toHaveBeenCalledWith('demo-phone-1');

    fireEvent.click(screen.getByRole('button', { name: '一键吊销全部' }));
    expect(screen.getByTestId('companion-revoke-confirm').textContent).toContain('吊销全部 2 台手机');
    fireEvent.click(within(screen.getByTestId('companion-revoke-confirm')).getByRole('button', { name: '确认吊销' }));
    await flush();
    expect(api.companionDevicesRevokeAll).toHaveBeenCalledTimes(1);
  });

  it('只有离线已配对手机（在线 0 台、已配对 2 台）：仍展示一键吊销全部并显示 2 台，确认后吊销全部（companion_revoke{all:true}）', async () => {
    await renderTab(status({ sessions: 0, devices: 2 }), []);
    expect(screen.queryByRole('list', { name: '手机列表' })).toBeNull();
    expect(screen.queryByText('还没有配对的手机。')).toBeNull();
    expect(screen.getByTestId('companion-unlisted').textContent).toContain('2 台已配对的手机当前离线');
    fireEvent.click(screen.getByRole('button', { name: '一键吊销全部' }));
    const confirm = screen.getByTestId('companion-revoke-confirm');
    expect(confirm.textContent).toContain('吊销全部 2 台手机');
    fireEvent.click(within(confirm).getByRole('button', { name: '确认吊销' }));
    await flush();
    expect(api.companionDevicesRevokeAll).toHaveBeenCalledTimes(1);
    expect(api.companionDeviceRevoke).not.toHaveBeenCalled();
  });

  it('没有已配对手机：不展示一键吊销全部', async () => {
    await renderTab(status({ devices: 0 }), []);
    expect(screen.queryByRole('button', { name: '一键吊销全部' })).toBeNull();
    expect(screen.getByText('还没有配对的手机。')).toBeTruthy();
    expect(screen.queryByTestId('companion-unlisted')).toBeNull();
  });

  it('编辑设备授权：以服务端当前授权为初值，保存经 api 写入', async () => {
    await renderTab(status({ devices: 1 }), [device({ tierMax: 't2', allowTaskDispatch: true, maxTaskBudgetTokens: 50_000 })]);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const form = screen.getByTestId('companion-grants-form');
    expect(screen.queryByTestId('companion-pair-grants-hint')).toBeNull();
    expect((form.querySelector('input[type="radio"][value="t2"]') as HTMLInputElement).checked).toBe(true);
    expect(field(form, 'allowTaskDispatch').checked).toBe(true);
    expect(field(form, 'maxTaskBudgetTokens').value).toBe('50000');
    fireEvent.click(within(form).getByRole('button', { name: '保存授权' }));
    await flush();
    expect(api.companionDeviceUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'demo-phone-1', tierMax: 't2', allowTaskDispatch: true, maxTaskBudgetTokens: 50_000 }),
    );
  });

  it('演示模式：地址与设备 ID 掩码显示', async () => {
    await renderTab(status({ devices: 1 }), [device()]);
    expect(screen.getByTestId('companion-device-id').textContent).toBe('demo-phone-1');
    expect(document.body.textContent).toContain('192.0.2.10:7443');
    fireEvent.click(screen.getByTestId('companion-demo'));
    expect(screen.getByTestId('companion-device-id').textContent).toBe(maskText('demo-phone-1', true));
    expect(screen.getByTestId('companion-device-id').textContent).not.toContain('phone-1');
    expect(document.body.textContent).not.toContain('192.0.2.10:7443');
    expect(maskText('192.0.2.10:7443', true)).toBe('192••••••••');
  });
});

describe('CompanionTab · 真实网关语义（M2-B08）', () => {
  it('网关未回传新设备 ID 且所选授权与默认不同（降级到 T0）：不猜测设备、不写授权，完成后给出告警而非仅「已添加手机」', async () => {
    api.companionPairConfirm.mockResolvedValueOnce({ deviceId: null });
    await renderTab(status());
    const form = await openGrantsForm();
    expect(screen.getByTestId('companion-pair-grants-hint').textContent).toBe(PAIR_GRANTS_PENDING_HINT);
    fireEvent.click(form.querySelector('input[type="radio"][value="t0"]') as HTMLInputElement);
    fireEvent.click(within(form).getByRole('button', { name: '完成配对' }));
    await flush();
    expect(api.companionPairConfirm).toHaveBeenCalledWith({ pairingId: 'pair-demo-1', sasMatches: true });
    expect(api.companionDeviceUpdate).not.toHaveBeenCalled();
    expect(api.companionDeviceRevoke).not.toHaveBeenCalled();
    const notice = screen.getByTestId('companion-notice');
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.getAttribute('data-tone')).toBe('warn');
    expect(notice.textContent).toBe(PAIRED_GRANTS_DEFERRED_NOTE);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByTestId('companion-grants-form')).toBeNull();
  });

  it('网关未回传新设备 ID：放开下发任务同样视为与默认不同，给出告警', async () => {
    api.companionPairConfirm.mockResolvedValueOnce({ deviceId: null });
    await renderTab(status());
    const form = await openGrantsForm();
    fireEvent.click(field(form, 'allowTaskDispatch'));
    fireEvent.click(within(form).getByRole('button', { name: '完成配对' }));
    await flush();
    expect(api.companionDeviceUpdate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(PAIRED_GRANTS_DEFERRED_NOTE);
  });

  it('网关未回传新设备 ID 且所选授权即默认最小权限：不写授权，以普通状态提示按默认最小权限接入', async () => {
    api.companionPairConfirm.mockResolvedValueOnce({ deviceId: null });
    await renderTab(status());
    const form = await openGrantsForm();
    // 默认最小权限不含任何项目：取消页签预选的当前项目，使所选授权与默认完全一致
    fireEvent.click(within(form).getByRole('checkbox', { name: 'demo-api' }));
    fireEvent.click(within(form).getByRole('button', { name: '完成配对' }));
    await flush();
    expect(api.companionDeviceUpdate).not.toHaveBeenCalled();
    const notice = screen.getByRole('status');
    expect(notice.textContent).toBe(PAIRED_DEFAULT_POLICY_NOTE);
    expect(notice.getAttribute('data-tone')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('授权未由网关下发（policyKnown=false）：通行密钥与档位显示「未知」；编辑时明示整体覆盖，保存仍经 api 写入', async () => {
    await renderTab(status({ sessions: 1, devices: 1, activePath: 'tailnet' }), [
      device({ lastPath: 'tailnet', webauthnRegistered: false, policyKnown: false }),
    ]);
    const item = screen.getByRole('list', { name: '手机列表' }).querySelector('[data-device-id="demo-phone-1"]') as HTMLElement;
    expect(item.textContent).toContain('Tailnet');
    expect(item.textContent).not.toContain('未注册');
    expect(item.querySelector('[data-tier]')).toBeNull();
    expect([...item.querySelectorAll('dd')].filter((dd) => dd.textContent === '未知')).toHaveLength(2);

    fireEvent.click(within(item).getByRole('button', { name: '编辑' }));
    expect(screen.getByTestId('companion-policy-unknown').textContent).toContain('整体覆盖');
    const form = screen.getByTestId('companion-grants-form');
    expect(field(form, 'require_webauthn_t2').disabled).toBe(true);
    fireEvent.click(within(form).getByRole('button', { name: '保存授权' }));
    await flush();
    expect(api.companionDeviceUpdate).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'demo-phone-1', tierMax: 't1' }));
  });

  it('写操作失败：按错误目录展示标题并附网关原始说明', async () => {
    api.companionGatewaySet.mockRejectedValueOnce(new AppError('REMOTE_UNAVAILABLE', 'Companion gateway is unavailable'));
    await renderTab(status());
    fireEvent.click(screen.getByTestId('companion-gateway'));
    await flush();
    const title = describeError({ code: 'REMOTE_UNAVAILABLE', message: '', detail: undefined }).title;
    expect(screen.getByRole('alert').textContent).toBe(`${title}：Companion gateway is unavailable`);
    expect((screen.getByTestId('companion-gateway') as HTMLInputElement).disabled).toBe(false);
  });

  it('设备列表随在线会话数与当前路径变化刷新', async () => {
    const { companionDevicesList } = await import('./api');
    await renderTab(status({ sessions: 1, devices: 1, activePath: 'lan' }), [device()]);
    const calls = vi.mocked(companionDevicesList).mock.calls.length;
    push(status({ sessions: 1, devices: 1, activePath: 'relay' }));
    await flush();
    expect(vi.mocked(companionDevicesList).mock.calls.length).toBe(calls + 1);
    push(status({ sessions: 2, devices: 1, activePath: 'relay' }));
    await flush();
    expect(vi.mocked(companionDevicesList).mock.calls.length).toBe(calls + 2);
  });
});
