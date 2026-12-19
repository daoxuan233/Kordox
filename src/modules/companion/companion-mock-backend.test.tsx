/**
 * M2-F01 · 去桩后的端到端：组件 → ./api → src/ipc/client → 开发态 IPC mock 后端（经 client 的 mock 分支加载，
 * 不直接引用 mock 目录）→ `companion:status` 推送 → src/ipc/events → ./api 订阅扇出。
 *
 * - `?companion=online`：顶栏胶囊为 L2「手机 · LAN」+ 待处理 1；关闭网关后经推送降为 L1（已配对手机仍计入
 *   pairedDeviceCount，显示离线）；一键吊销全部（`companion_revoke{all:true}`）后回到 L0（可见性标记消失）；
 * - 缺省（网关关闭、无会话）：L0 不渲染；
 * - 配对 begin / 中止、中继首次开启（整体替换 + 知情确认）走真实命令形状；
 * - requireWebauthnT2：经 ./api 写入恒为 true（mock 后端与网关一样拒绝 false）。
 */

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBackend, getIpcMode, ipc, resetIpcBackend } from '../../ipc/client';
import { resetEventHub } from '../../ipc/events';
import type { TopbarCapsuleContext } from '../../kernel/slotContexts';
import * as api from './api';
import CompanionCapsule from './CompanionCapsule';

const WAIT = { timeout: 4_000 };

let backend: { dispose?: () => void } | null = null;

async function boot(search: string): Promise<void> {
  vi.stubEnv('VITE_IPC_MOCK', '1');
  window.history.replaceState(null, '', `/${search}`);
  resetEventHub();
  resetIpcBackend();
  expect(getIpcMode()).toBe('mock');
  backend = (await getBackend()) as unknown as { dispose?: () => void };
}

function ctx(): TopbarCapsuleContext {
  return {
    projectId: 'p-1',
    enabledModules: ['companion'],
    activeRunId: null,
    smdp: null,
    openSeatSection: () => undefined,
  } as TopbarCapsuleContext;
}

function capsule(): HTMLElement | null {
  return document.querySelector('[data-companion-capsule]');
}

afterEach(() => {
  cleanup();
  backend?.dispose?.();
  backend = null;
  resetEventHub();
  resetIpcBackend();
  window.history.replaceState(null, '', '/');
});

describe('companion · 开发态 mock 后端（真实 IPC 形状）', () => {
  it('?companion=online：状态推导为 LAN 在线 + 1 项待处理；胶囊 L2「手机 · LAN」带计数', async () => {
    await boot('?companion=online');
    await expect(api.companionStatus()).resolves.toMatchObject({
      gatewayEnabled: true,
      activePath: 'lan',
      sessions: 1,
      devices: 1,
      pending: 1,
      paths: { lan: { available: true } },
      keepAwake: { held: true, reason: '手机在线' },
    });
    await expect(api.companionDevicesList()).resolves.toMatchObject([
      { deviceId: 'demo-phone-1', online: true, lastPath: 'lan', policyKnown: false, requireWebauthnT2: true },
    ]);

    render(<CompanionCapsule ctx={ctx()} />);
    await waitFor(() => expect(capsule()?.getAttribute('data-level')).toBe('L2'), WAIT);
    expect(capsule()?.getAttribute('data-companion-capsule')).toBe('visible');
    expect(capsule()?.textContent).toContain('手机 · LAN');
    expect(capsule()?.querySelector('[data-companion-pending]')?.textContent).toBe('1');
    expect(capsule()?.getAttribute('title')).toContain('防休眠中：手机在线');
  });

  it('关闭网关：推送降为 L1（已配对手机离线仍计数）；一键吊销全部（companion_revoke{all:true}）后回到 L0（标记消失）', async () => {
    await boot('?companion=online');
    render(<CompanionCapsule ctx={ctx()} />);
    await waitFor(() => expect(capsule()?.getAttribute('data-level')).toBe('L2'), WAIT);
    await act(async () => {
      await api.companionGatewaySet({ enabled: false });
    });
    await waitFor(() => expect(capsule()?.getAttribute('data-level')).toBe('L1'), WAIT);
    expect(capsule()?.textContent).toContain('手机 · 离线');
    await expect(api.companionStatus()).resolves.toMatchObject({ gatewayEnabled: false, sessions: 0, devices: 1, activePath: null });

    await act(async () => {
      await api.companionDevicesRevokeAll();
    });
    await waitFor(() => expect(capsule()).toBeNull(), WAIT);
    await expect(api.companionStatus()).resolves.toMatchObject({ gatewayEnabled: false, sessions: 0, devices: 0, activePath: null });
  });

  it('缺省：网关关闭且无设备 → 胶囊 L0 不渲染', async () => {
    await boot('');
    render(<CompanionCapsule ctx={ctx()} />);
    await act(async () => {
      await api.companionStatus();
    });
    expect(capsule()).toBeNull();
  });

  it('配对：开始后状态出现握手 SAS；SAS 不一致中止后配对清空', async () => {
    await boot('?companion=online');
    const begin = await api.companionPairStart();
    expect(begin.qrPayload).toContain(begin.pairingId);
    await expect(api.companionStatus()).resolves.toMatchObject({
      pairing: { pairingId: begin.pairingId, state: 'handshaken', sas: '012345' },
    });
    await api.companionPairAbort(begin.pairingId);
    await expect(api.companionStatus()).resolves.toMatchObject({ pairing: null });
  });

  it('中继首次开启：整体替换 + 知情确认后开启；官方中继缺地址时不发起写入', async () => {
    await boot('?companion=online');
    await api.companionSettingsSet({
      relayEnabled: true,
      relayKind: 'self_hosted',
      relayUrl: 'wss://pwa-preview.example.com/relay',
      relayConsent: true,
    });
    const after = await api.companionStatus();
    expect(after.settings).toMatchObject({ relayEnabled: true, relayKind: 'self_hosted', relayUrl: 'wss://pwa-preview.example.com/relay' });
    expect(after.settings.relayConsentedAt).toEqual(expect.any(Number));
    expect(after.paths.relay).toEqual({ available: true, address: 'wss://pwa-preview.example.com/relay' });

    await expect(api.companionSettingsSet({ relayKind: 'official', relayUrl: null, relayConsent: true })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect((await api.companionStatus()).settings.relayKind).toBe('self_hosted');
  });

  it('requireWebauthnT2 只读锁定：经 ./api 写入恒为 true 并成功；直接上送 false 会被拒绝', async () => {
    await boot('?companion=online');
    await expect(api.companionDeviceUpdate({ deviceId: 'demo-phone-1', ...api.DEFAULT_DEVICE_GRANTS })).resolves.toBeUndefined();
    await expect(
      ipc.companionDeviceUpdate({
        deviceId: 'demo-phone-1',
        scopes: [],
        tierMax: 't1',
        grants: [],
        allowTaskDispatch: false,
        maxTaskBudgetTokens: 0,
        requireWebauthnT2: false,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
