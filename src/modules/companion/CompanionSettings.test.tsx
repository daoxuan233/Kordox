/**
 * M2-F01 · 设置区段「手机远程」：写操作只经 ./api（companionSettingsSet）；推送只读展示 VAPID 公钥；
 * 中继首次开启引导到页签；知情确认绑定端点（开启中换地址须重新确认）；宿主 readOnly 时只展示；失败按错误目录展示。
 * 夹具只用 pwa-preview.example.com 与随机生成的公钥形状串。
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeError } from '../../components/common/errorCatalog';
import { AppError } from '../../ipc/errors';
import type { SettingsSectionContext } from '../../kernel/slotContexts';
import type { CompanionStatus } from './api';
import CompanionSettings from './CompanionSettings';

const fake = vi.hoisted(() => ({
  status: null as unknown,
  listeners: new Set<(status: unknown) => void>(),
  settingsSet: vi.fn(() => Promise.resolve()),
}));

vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  companionStatus: vi.fn(() => Promise.resolve(fake.status)),
  companionSettingsSet: fake.settingsSet,
  subscribeCompanionStatus: vi.fn((listener: (status: unknown) => void) => {
    fake.listeners.add(listener);
    return () => fake.listeners.delete(listener);
  }),
}));

/** 形状与 VAPID 公钥（base64url，87 字符）一致的占位串：测试时生成，不入库任何密钥材料。 */
const VAPID_SHAPED = `B${'A'.repeat(86)}`;

function status(settings: Partial<CompanionStatus['settings']> = {}): CompanionStatus {
  return {
    gatewayEnabled: true,
    paths: {
      lan: { available: true, address: null },
      tailnet: { available: false, address: null },
      relay: { available: false, address: null },
    },
    activePath: null,
    keepAwake: { held: false, reason: null },
    sessions: 0,
    devices: 0,
    pending: 0,
    gatewayVersion: null,
    gatewayCommit: null,
    pairing: null,
    settings: {
      gatewayEnabled: true,
      relayEnabled: true,
      relayKind: 'self_hosted',
      relayUrl: 'wss://pwa-preview.example.com/relay',
      relayConsentedAt: 1_700_000_000_000,
      tailnetWssEnabled: false,
      keepAwakePinned: false,
      vapidPublicKey: VAPID_SHAPED,
      ...settings,
    },
  };
}

function ctx(readOnly = false): SettingsSectionContext {
  return { projectId: 'p-1', enabledModules: ['companion'], readOnly };
}

async function renderSettings(initial: CompanionStatus, readOnly = false) {
  fake.status = initial;
  const view = render(<CompanionSettings ctx={ctx(readOnly)} />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return view;
}

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.listeners.clear();
});

afterEach(() => {
  cleanup();
});

describe('CompanionSettings · 写操作只经 api', () => {
  it('源码只从 ./api 取写入口，不直接引用 IPC 客户端或 Tauri', async () => {
    const source = await readSource('./CompanionSettings.tsx');
    expect(source).toMatch(/from '\.\/api';/);
    expect(source).not.toMatch(/ipc\/client|@tauri-apps|invokeCommand|location\.search/);
  });

  it('Tailnet WSS 与常驻防休眠开关经 companionSettingsSet 写入', async () => {
    await renderSettings(status());
    fireEvent.click(document.querySelector('input[name="tailnetWssEnabled"]') as HTMLInputElement);
    fireEvent.click(document.querySelector('input[name="keepAwakePinned"]') as HTMLInputElement);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fake.settingsSet).toHaveBeenCalledWith({ tailnetWssEnabled: true });
    expect(fake.settingsSet).toHaveBeenCalledWith({ keepAwakePinned: true });
  });

  it('中继开启中更换地址：只接受 wss://，须重新勾选元数据知情确认，保存经 companionSettingsSet 并带 relayConsent', async () => {
    await renderSettings(status());
    const input = document.querySelector('input[name="relayUrl"]') as HTMLInputElement;
    const save = screen.getByRole('button', { name: '保存中继地址' }) as HTMLButtonElement;
    expect(input.value).toBe('wss://pwa-preview.example.com/relay');
    expect(save.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'http://pwa-preview.example.com/relay' } });
    expect(save.disabled).toBe(true);
    expect(screen.queryByTestId('companion-relay-reconsent')).toBeNull();
    fireEvent.change(input, { target: { value: 'wss://pwa-preview.example.com/relay-2' } });
    // 知情确认绑定端点：换端点须重新确认，未勾选不能保存
    expect(screen.getByTestId('companion-relay-reconsent').textContent).toContain('网络地址（IP）');
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(fake.settingsSet).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector('input[name="relayAck"]') as HTMLInputElement);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(fake.settingsSet).toHaveBeenCalledWith({
      relayKind: 'self_hosted',
      relayUrl: 'wss://pwa-preview.example.com/relay-2',
      relayConsent: true,
    });
  });

  it('中继已关闭时更换地址：无需在此确认（下次开启时重新确认），不上送 relayConsent', async () => {
    await renderSettings(status({ relayEnabled: false }));
    const input = document.querySelector('input[name="relayUrl"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'wss://pwa-preview.example.com/relay-3' } });
    expect(screen.queryByTestId('companion-relay-reconsent')).toBeNull();
    expect(screen.getByTestId('companion-settings').textContent).toContain('下次开启中继时需在「手机远程」页签中重新确认');
    fireEvent.click(screen.getByRole('button', { name: '保存中继地址' }));
    expect(fake.settingsSet).toHaveBeenCalledWith({ relayKind: 'self_hosted', relayUrl: 'wss://pwa-preview.example.com/relay-3' });
  });

  it('写入失败：按错误目录展示标题并附网关原始说明', async () => {
    fake.settingsSet.mockRejectedValueOnce(new AppError('INVALID_ARGUMENT', 'Enabling the relay requires informed consent'));
    await renderSettings(status());
    fireEvent.click(document.querySelector('input[name="keepAwakePinned"]') as HTMLInputElement);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const title = describeError({ code: 'INVALID_ARGUMENT', message: '', detail: undefined }).title;
    expect(screen.getByRole('alert').textContent).toBe(`${title}：Enabling the relay requires informed consent`);
  });

  it('中继尚未知情确认：不提供地址输入，引导到「手机远程」页签完成首次开启', async () => {
    await renderSettings(status({ relayEnabled: false, relayKind: null, relayUrl: null, relayConsentedAt: null }));
    expect(document.querySelector('input[name="relayUrl"]')).toBeNull();
    expect(screen.getByTestId('companion-settings').textContent).toContain('首次开启请在「设备与模型 · 手机远程」页签中');
  });

  it('宿主 readOnly：全部控件只读', async () => {
    await renderSettings(status(), true);
    for (const input of document.querySelectorAll('input')) expect((input as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByTestId('companion-settings').getAttribute('data-readonly')).toBe('true');
  });
});

describe('CompanionSettings · 推送只读展示 VAPID 公钥', () => {
  it('VAPID 公钥以只读文本展示，不提供任何可编辑控件', async () => {
    await renderSettings(status());
    const key = screen.getByTestId('companion-vapid');
    expect(key.tagName).toBe('CODE');
    expect(key.textContent).toBe(VAPID_SHAPED);
    for (const input of document.querySelectorAll('input, textarea')) {
      expect((input as HTMLInputElement).value).not.toBe(VAPID_SHAPED);
    }
  });

  it('尚未生成公钥时给出说明', async () => {
    await renderSettings(status({ vapidPublicKey: null }));
    expect(screen.queryByTestId('companion-vapid')).toBeNull();
    expect(screen.getByTestId('companion-settings').textContent).toContain('尚未生成');
  });
});
