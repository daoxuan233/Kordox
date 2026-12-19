/**
 * M2-F01 · 顶栏「手机」胶囊：L0 / L1 / L2 三态、data-companion-capsule 标记、待处理计数点击、防休眠提示；
 * 胶囊只经 ./status 读取（不在运行时引用 ./api，懒块不携带写路径）。
 * 状态全部经 ./status 注入（vi.mock）；夹具只用 demo-phone-<n> 与 192.0.2.0/24。
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TopbarCapsuleContext } from '../../kernel/slotContexts';
import type { CompanionStatus } from './api';
import CompanionCapsule, { capsuleLevel } from './CompanionCapsule';

const fake = vi.hoisted(() => ({
  status: null as unknown,
  listeners: new Set<(status: unknown) => void>(),
}));

vi.mock('./status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./status')>()),
  companionStatus: vi.fn(() => Promise.resolve(fake.status)),
  subscribeCompanionStatus: vi.fn((listener: (status: unknown) => void) => {
    fake.listeners.add(listener);
    return () => fake.listeners.delete(listener);
  }),
}));

function status(patch: Partial<CompanionStatus> = {}): CompanionStatus {
  return {
    gatewayEnabled: false,
    paths: {
      lan: { available: false, address: null },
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
      gatewayEnabled: false,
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

const ONLINE = status({
  gatewayEnabled: true,
  paths: {
    lan: { available: true, address: '192.0.2.10:7443' },
    tailnet: { available: false, address: null },
    relay: { available: false, address: null },
  },
  activePath: 'lan',
  sessions: 1,
  devices: 1,
  pending: 3,
});

function ctx(patch: Record<string, unknown> = {}): TopbarCapsuleContext {
  return {
    projectId: 'p-1',
    enabledModules: ['companion'],
    activeRunId: null,
    smdp: null,
    openSeatSection: () => undefined,
    ...patch,
  } as TopbarCapsuleContext;
}

async function renderCapsule(initial: CompanionStatus, context: TopbarCapsuleContext = ctx()) {
  fake.status = initial;
  const view = render(<CompanionCapsule ctx={context} />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return view;
}

function push(next: CompanionStatus): void {
  act(() => {
    for (const listener of fake.listeners) listener(next);
  });
}

beforeEach(() => {
  fake.listeners.clear();
});

afterEach(() => {
  cleanup();
});

describe('CompanionCapsule · L0 / L1 / L2', () => {
  it('L0：网关关闭且无设备 → 不渲染，不输出 data-companion-capsule 标记', async () => {
    const { container } = await renderCapsule(status());
    expect(container.innerHTML).toBe('');
    expect(document.querySelector('[data-companion-capsule]')).toBeNull();
    expect(capsuleLevel(null)).toBe('L0');
  });

  it('L1：网关开启但无在线会话 →「手机 · 离线」，带可见性标记；离线不显示待处理计数', async () => {
    await renderCapsule(status({ gatewayEnabled: true, devices: 1, pending: 2 }));
    const capsule = document.querySelector('[data-companion-capsule]') as HTMLElement;
    expect(capsule.getAttribute('data-companion-capsule')).toBe('visible');
    expect(capsule.getAttribute('data-level')).toBe('L1');
    expect(capsule.textContent).toContain('手机 · 离线');
    expect(capsule.querySelector('[data-companion-pending]')).toBeNull();
  });

  it('L1：网关关闭但仍有已配对设备 → 仍显示离线胶囊', async () => {
    await renderCapsule(status({ devices: 2 }));
    expect(screen.getByRole('status').getAttribute('data-companion-capsule')).toBe('visible');
    expect(screen.getByRole('status').textContent).toContain('手机 · 离线');
  });

  it('L2：在线 →「手机 · LAN」+ 待处理计数；路径变化随状态推送更新为 Tailnet / 中继；回到 L0 时标记消失', async () => {
    await renderCapsule(ONLINE);
    const capsule = document.querySelector('[data-companion-capsule="visible"]') as HTMLElement;
    expect(capsule.getAttribute('data-level')).toBe('L2');
    expect(capsule.textContent).toContain('手机 · LAN');
    expect(capsule.querySelector('[data-companion-pending]')?.textContent).toBe('3');

    push({ ...ONLINE, activePath: 'tailnet' });
    expect(document.querySelector('[data-companion-capsule]')?.textContent).toContain('手机 · Tailnet');
    push({ ...ONLINE, activePath: 'relay', pending: 0 });
    const relay = document.querySelector('[data-companion-capsule]') as HTMLElement;
    expect(relay.textContent).toContain('手机 · 中继');
    expect(relay.querySelector('[data-companion-pending]')).toBeNull();

    push(status());
    expect(document.querySelector('[data-companion-capsule]')).toBeNull();
  });
});

describe('CompanionCapsule · 懒块边界', () => {
  it('只在运行时引用 ./status；对 ./api 只有纯类型引用（胶囊懒块不携带写路径与表单文案）', async () => {
    const source = (await import('./CompanionCapsule.tsx?raw')).default;
    const fromApi = [...source.matchAll(/^import\s+(type\s+)?[^;]*from\s+'\.\/api';/gm)];
    expect(fromApi.length).toBe(1);
    expect(fromApi.every((match) => Boolean(match[1]))).toBe(true);
    expect(source).toMatch(/^import \{ companionStatus, subscribeCompanionStatus \} from '\.\/status';\r?$/m);
    expect(source).not.toMatch(/ipc\/client|@tauri-apps|invokeCommand/);
  });
});

describe('CompanionCapsule · 交互与提示', () => {
  it('宿主提供 openWaiting 时，点击带待处理计数的胶囊请求打开「工作看板 · 等你」', async () => {
    const openWaiting = vi.fn();
    await renderCapsule(ONLINE, ctx({ openWaiting }));
    const button = screen.getByRole('button', { name: /3 项待处理/ });
    expect(button.getAttribute('data-companion-capsule')).toBe('visible');
    fireEvent.click(button);
    expect(openWaiting).toHaveBeenCalledTimes(1);
  });

  it('宿主未提供 openWaiting 时计数只作展示（不渲染按钮）', async () => {
    await renderCapsule(ONLINE);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('status').getAttribute('aria-label')).toContain('3 项待处理');
  });

  it('持有防休眠时悬停提示原因，并提醒合盖仍会睡眠', async () => {
    await renderCapsule({ ...ONLINE, keepAwake: { held: true, reason: '手机网关在线（demo-phone-1）' } });
    const title = document.querySelector('[data-companion-capsule]')?.getAttribute('title') ?? '';
    expect(title).toContain('防休眠中：手机网关在线（demo-phone-1）');
    expect(title).toContain('合盖仍会睡眠');
  });

  it('未持有防休眠时不出现防休眠提示', async () => {
    await renderCapsule(ONLINE);
    expect(document.querySelector('[data-companion-capsule]')?.getAttribute('title')).not.toContain('防休眠');
  });
});
