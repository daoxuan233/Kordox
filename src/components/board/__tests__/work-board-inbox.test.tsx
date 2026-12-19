/**
 * M2-F02 · 工作看板「等你处理」统一收件箱（C-49；Codex R1 #4 / R2 #4）。
 *
 * - 4 组分组与计数来自 inbox_list 夹具：待决策 / 待合入 / 需回本机（含 externalApprovalOnly）/ 通用确认；来源徽章取服务端
 *   origin 投影；「另有 N 项排队」取 queuedBehind。区段位于头部与 CLI 状态矩阵之间。
 * - 运行期在位：enabledModules 不含 companion（含空数组）→ 区段不渲染、两个 IPC 均不调用（即使静态命令表含 inbox_list）。
 * - 在位 + 停网关：companion_status 的 pairedDeviceCount = 0 隐藏、= 1 渲染（两例会话数与待处理数均为 0）。
 * - 计数缺失 / 非法不按 0 降级 → 紧凑错误卡；明确「未启用」（NOT_IMPLEMENTED：未编译手机远程模块）→ 降级不渲染；
 *   其余错误 → 紧凑错误卡（可只读重试）。
 * - 「等你 N 件」读数（board_snapshot.waitingCount）不受影响；既有事件失效刷新至少间隔 1 s。
 * IPC 经 vi.mock 替换 src/ipc/client 与 src/ipc/events（不引用开发态 mock 目录）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMANDS, type CompanionStatus, type InboxListResult, type WorkBoardSnapshot } from '../../../ipc/types';
import { resetBoardStore } from '../../../state/board';
import { resetChatStore } from '../../../state/chat';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { resetKernelModulesStore, useKernelModulesStore } from '../../../state/kernelModules';
import { resetPolicyStore } from '../../../state/policy';
import { readInitialWorkspace, useWorkspaceStore } from '../../../state/projects';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { resetUiStore } from '../../../state/ui';
import { WorkBoard } from '../WorkBoard';
import { readInbox, readPresence } from '../inboxApi';

const hub = vi.hoisted(() => ({
  ipc: {
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    cliProbe: vi.fn(),
    boardSnapshot: vi.fn(),
  },
  invoke: vi.fn(),
  listeners: new Map<string, Set<() => void>>(),
}));

vi.mock('../../../ipc/client', () => ({
  ipc: hub.ipc,
  invokeCommand: hub.invoke,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('../../../ipc/events', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    /** 与真实 useIpcEvent 同语义的最小替身：组件生命周期内订阅，测试经 emit() 投递事件。 */
    useIpcEvent(event: string, handler: (data: unknown) => void, enabled = true) {
      const ref = useRef(handler);
      useEffect(() => {
        ref.current = handler;
      });
      useEffect(() => {
        if (!enabled) return undefined;
        const listener = () => ref.current(undefined);
        const set = hub.listeners.get(event) ?? new Set<() => void>();
        hub.listeners.set(event, set);
        set.add(listener);
        return () => {
          set.delete(listener);
        };
      }, [event, enabled]);
    },
  };
});

/* ───────────────────────── 夹具 ───────────────────────── */

const READY_SHELL = {
  boot: {
    phase: 'ready',
    info: { version: 't', ipcVersion: 1, dataDir: '', dbPath: '', aliasesPath: '', platform: 'test' },
    hints: null,
    settings: null,
    settingsError: null,
  },
  mode: 'mock',
  firstPaint: null,
  readyError: null,
  fonts: 'loaded',
  retryBoot: () => undefined,
} as unknown as ShellContextValue;

const SNAPSHOT: WorkBoardSnapshot = {
  generatedAt: Date.UTC(2026, 11, 14, 3, 0, 0),
  groups: [],
  sessionConcurrency: { points: [], peak: 0, serialMs: 0, parallelMs: 0, excludedUnrecorded: 0 },
  waitingCount: 3,
  runningSessions: 0,
  truncatedGroups: 0,
};

function status(patch: Partial<CompanionStatus> = {}): CompanionStatus {
  return {
    gatewayEnabled: true,
    tailnetWssEnabled: false,
    keepAwakePinned: false,
    listenPort: null,
    relayEnabled: false,
    relayKind: null,
    relayUrl: null,
    relayConsentedAt: null,
    vapidPublicKey: null,
    lanAvailable: true,
    tailnetAvailable: false,
    relayConnected: false,
    keepAwakeReason: null,
    sessionCount: 0,
    pendingCount: 0,
    pairing: null,
    pairedDeviceCount: 1,
    ...patch,
  };
}

type Card = InboxListResult['cards'][number];

const PAGE: InboxListResult = {
  cards: [
    { runId: 'run-d1', segment: 'decide', queuedBehind: 2, externalApprovalOnly: false, origin: { channel: 'companion_relay' } } as Card,
    { runId: 'run-d2', segment: 'decide', queuedBehind: 0, externalApprovalOnly: false },
    { runId: 'run-m1', segment: 'merge', queuedBehind: 0, externalApprovalOnly: false, origin: { channel: 'desktop' } } as Card,
    { runId: 'run-p1', segment: 'pc_only', queuedBehind: 0, externalApprovalOnly: true },
    // 服务端新增、桌面尚未登记的分段：归入「通用确认」，不丢弃
    { runId: 'run-x1', segment: 'review' as Card['segment'], queuedBehind: 0, externalApprovalOnly: false },
  ],
  nextCursor: null,
};

interface Backend {
  status?: unknown;
  page?: unknown;
  statusError?: unknown;
  inboxError?: unknown;
}

function backend({ status: wire = status(), page = PAGE, statusError, inboxError }: Backend = {}): void {
  hub.invoke.mockImplementation((cmd: string) => {
    if (cmd === 'companion_status') return statusError ? Promise.reject(statusError) : Promise.resolve(wire);
    if (cmd === 'inbox_list') return inboxError ? Promise.reject(inboxError) : Promise.resolve(page);
    return Promise.reject(new Error(`未预期的命令 ${cmd}`));
  });
}

function calls(cmd: string): unknown[][] {
  return hub.invoke.mock.calls.filter(([name]) => name === cmd);
}

function setModules(enabledModules: readonly string[]): void {
  useKernelModulesStore.setState({ status: 'ready', enabledModules });
}

function renderBoard() {
  return render(
    <ShellContext.Provider value={READY_SHELL}>
      <WorkBoard />
    </ShellContext.Provider>,
  );
}

const inboxSection = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-section="inbox"]');
const sleep = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

function emit(event: string): void {
  act(() => {
    for (const listener of hub.listeners.get(event) ?? []) listener();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  hub.listeners.clear();
  hub.ipc.cliStatus.mockResolvedValue([]);
  hub.ipc.nodeStatus.mockResolvedValue([]);
  hub.ipc.cliProbe.mockRejectedValue(new Error('看板不得调用 cli_probe'));
  hub.ipc.boardSnapshot.mockResolvedValue(SNAPSHOT);
  window.history.replaceState(null, '', '/');
  resetUiStore({ search: '', storage: null });
  resetBoardStore('');
  resetCliStatusStore();
  resetPolicyStore();
  resetChatStore();
  resetKernelModulesStore();
  useWorkspaceStore.setState(readInitialWorkspace({ search: '', storage: null }));
  backend();
});

afterEach(() => {
  cleanup();
  resetKernelModulesStore();
  resetPolicyStore();
});

/* ───────────────────────── 运行期在位 ───────────────────────── */

describe('运行期在位（只看 enabledModules，不看静态命令表）', () => {
  it.each<[string, readonly string[]]>([
    ['不含 companion', ['gates', 'isolation']],
    ['空数组（无默认特性构建 / 读取失败）', []],
  ])('enabledModules %s → 区段不渲染，companion_status 与 inbox_list 都不调用', async (_label, modules) => {
    expect(COMMANDS).toContain('inbox_list');
    expect(COMMANDS).toContain('companion_status');
    setModules(modules);
    renderBoard();
    await screen.findByRole('heading', { level: 1, name: '工作看板' });
    await sleep(30);
    expect(inboxSection()).toBeNull();
    expect(hub.invoke).not.toHaveBeenCalled();
  });

  it('boot 未就绪时即使模块在位也不发起请求', async () => {
    setModules(['companion']);
    render(<WorkBoard />);
    await sleep(30);
    expect(inboxSection()).toBeNull();
    expect(hub.invoke).not.toHaveBeenCalled();
  });
});

/* ───────────────────────── 分组与读数 ───────────────────────── */

describe('「等你处理」4 组', () => {
  it('4 组分组与计数来自 inbox_list；来源徽章、「另有 N 项排队」、需回本机含须在电脑上审批的事项；区段位于头部与 CLI 矩阵之间', async () => {
    setModules(['companion']);
    renderBoard();
    const section = await waitFor(() => {
      const found = inboxSection();
      if (!found) throw new Error('等你处理区段未渲染');
      return found;
    });
    expect(calls('companion_status')).toEqual([['companion_status', undefined]]);
    expect(calls('inbox_list')).toEqual([['inbox_list', { segment: 'all' }]]);
    expect(within(section).getByRole('heading', { level: 2 }).textContent).toContain('等你处理');

    const counts = Object.fromEntries(
      Array.from(section.querySelectorAll<HTMLElement>('[data-inbox-count]'), (pill) => [
        pill.dataset.inboxCount,
        pill.querySelector('.wb-stat-num')?.textContent,
      ]),
    );
    expect(counts).toEqual({ decide: '2', merge: '1', pc_only: '1', other: '1' });
    const groups = Array.from(section.querySelectorAll<HTMLElement>('[data-inbox-group]'));
    expect(groups.map((group) => [group.dataset.inboxGroup, group.getAttribute('aria-label')])).toEqual([
      ['decide', '待决策'],
      ['merge', '待合入'],
      ['pc_only', '需回本机'],
      ['other', '通用确认'],
    ]);
    const runs = (key: string) =>
      Array.from(section.querySelectorAll<HTMLElement>(`[data-inbox-group="${key}"] li[data-run]`), (item) => item.dataset.run);
    expect(runs('decide')).toEqual(['run-d1', 'run-d2']);
    expect(runs('merge')).toEqual(['run-m1']);
    expect(runs('pc_only')).toEqual(['run-p1']);
    expect(runs('other')).toEqual(['run-x1']);

    const d1 = section.querySelector<HTMLElement>('li[data-run="run-d1"]') as HTMLElement;
    expect(d1.querySelector('[data-inbox-source]')?.textContent).toBe('来自随行设备（中继）');
    expect(d1.querySelector('[data-inbox-queued]')?.textContent).toBe('另有 2 项排队');
    const d2 = section.querySelector<HTMLElement>('li[data-run="run-d2"]') as HTMLElement;
    expect(d2.querySelector('[data-inbox-source]')).toBeNull(); // 没有来源投影：不渲染徽章
    expect(d2.querySelector('[data-inbox-queued]')).toBeNull();
    expect(section.querySelector('li[data-run="run-m1"] [data-inbox-source]')?.textContent).toBe('来自桌面端');
    expect(section.querySelector('li[data-run="run-p1"]')?.textContent).toContain('须在电脑上审批');

    // 位置：头部之后、CLI 状态矩阵之前
    expect(section.previousElementSibling?.classList.contains('board-head')).toBe(true);
    expect(section.nextElementSibling?.textContent).toContain('CLI 状态矩阵');
  });

  it('空收件箱 → 4 组都显示「暂无」，计数为真实 0', async () => {
    backend({ page: { cards: [], nextCursor: null } });
    setModules(['companion']);
    renderBoard();
    await waitFor(() => expect(inboxSection()).not.toBeNull());
    const section = inboxSection() as HTMLElement;
    expect(Array.from(section.querySelectorAll('.wb-stat-num'), (num) => num.textContent)).toEqual(['0', '0', '0', '0']);
    expect(within(section).getAllByText('暂无')).toHaveLength(4);
  });

  it('「等你 N 件」读数（看板快照 waitingCount）不受收件箱影响', async () => {
    setModules(['companion']);
    renderBoard();
    await waitFor(() => expect(inboxSection()).not.toBeNull());
    await waitFor(() => expect(document.querySelector('[data-stat="waiting"] .wb-stat-num')?.textContent).toBe('3'));
    expect(document.querySelector('[data-stat="waiting"]')?.textContent).toBe('等你3件');
  });
});

/* ───────────────────────── 网关与设备数 ───────────────────────── */

describe('在位 + 停网关：按 pairedDeviceCount 判定（会话数 / 待处理数不能替代）', () => {
  it.each<[number, boolean]>([
    [0, false],
    [1, true],
  ])('网关停止、pairedDeviceCount = %i、会话数与待处理数均为 0 → 区段渲染：%s', async (paired, shown) => {
    backend({ status: status({ gatewayEnabled: false, lanAvailable: false, sessionCount: 0, pendingCount: 0, pairedDeviceCount: paired }) });
    setModules(['companion']);
    renderBoard();
    await waitFor(() => expect(calls('companion_status')).toHaveLength(1));
    if (shown) {
      await waitFor(() => expect(inboxSection()).not.toBeNull());
      expect(calls('inbox_list')).toHaveLength(1);
    } else {
      await sleep(30);
      expect(inboxSection()).toBeNull();
      expect(calls('inbox_list')).toHaveLength(0);
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['缺 pairedDeviceCount', (() => {
      const { pairedDeviceCount: _count, ...rest } = status({ gatewayEnabled: false });
      return rest;
    })()],
    ['pairedDeviceCount 为负数', { ...status({ gatewayEnabled: false }), pairedDeviceCount: -1 }],
    ['pairedDeviceCount 为小数', { ...status({ gatewayEnabled: false }), pairedDeviceCount: 1.5 }],
    ['pairedDeviceCount 为字符串', { ...status({ gatewayEnabled: false }), pairedDeviceCount: '0' }],
    ['pairedDeviceCount 为 null', { ...status({ gatewayEnabled: false }), pairedDeviceCount: null }],
    ['缺网关状态', (() => {
      const { gatewayEnabled: _gateway, ...rest } = status();
      return rest;
    })()],
  ])('%s → 不按 0 降级，显示紧凑错误卡（不调用 inbox_list）', async (_label, wire) => {
    backend({ status: wire });
    setModules(['companion']);
    renderBoard();
    await waitFor(() => expect(inboxSection()).not.toBeNull());
    const card = within(inboxSection() as HTMLElement).getByRole('alert');
    expect(card.getAttribute('data-error-code')).toBe('CLIENT_PROTOCOL');
    expect(card.classList.contains('is-compact')).toBe(true);
    expect(calls('inbox_list')).toHaveLength(0);
  });

  it('明确「功能未启用」（NOT_IMPLEMENTED：未编译手机远程模块）→ 降级不渲染', async () => {
    backend({
      statusError: {
        code: 'NOT_IMPLEMENTED',
        message: 'Companion gateway is not implemented',
        retryable: false,
        detail: { feature: 'mod-companion', reason: 'not_compiled' },
      },
    });
    setModules(['companion']);
    renderBoard();
    await waitFor(() => expect(calls('companion_status')).toHaveLength(1));
    await sleep(30);
    expect(inboxSection()).toBeNull();
    expect(calls('inbox_list')).toHaveLength(0);
  });

  it.each<[string, Backend, string]>([
    ['网关状态读取失败', { statusError: { code: 'REMOTE_UNAVAILABLE', message: 'Companion gateway is unavailable', retryable: true } }, 'REMOTE_UNAVAILABLE'],
    ['收件箱读取失败', { inboxError: { code: 'DB_ERROR', message: 'Could not read the Companion inbox', retryable: true } }, 'DB_ERROR'],
    ['收件箱形状不符', { page: { cards: [{ runId: 'run-1' }], nextCursor: null } }, 'CLIENT_PROTOCOL'],
  ])('%s → 紧凑错误卡，可只读重试', async (_label, setup, code) => {
    backend(setup);
    setModules(['companion']);
    renderBoard();
    await waitFor(() => expect(inboxSection()).not.toBeNull());
    const card = within(inboxSection() as HTMLElement).getByRole('alert');
    expect(card.getAttribute('data-error-code')).toBe(code);
    expect(card.classList.contains('is-compact')).toBe(true);

    backend();
    const before = calls('companion_status').length;
    fireEvent.click(within(card).getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(inboxSection()?.querySelector('[data-inbox-group="decide"]')).not.toBeNull());
    expect(calls('companion_status').length).toBe(before + 1);
  });
});

/* ───────────────────────── 失效刷新 ───────────────────────── */

describe('事件失效刷新（与看板快照同口径：至少间隔 1 s）', () => {
  it('orch:run / companion:status 连发只合并为一次读取，且距上次读取不少于 1 s', async () => {
    setModules(['companion']);
    renderBoard();
    await waitFor(() => expect(inboxSection()).not.toBeNull());
    expect(calls('companion_status')).toHaveLength(1);

    backend({ page: { cards: [{ runId: 'run-new', segment: 'merge', queuedBehind: 0, externalApprovalOnly: false }], nextCursor: null } });
    emit('orch:run');
    emit('orch:run');
    emit('companion:status');
    await sleep(400);
    expect(calls('companion_status')).toHaveLength(1);
    await waitFor(() => expect(calls('companion_status')).toHaveLength(2), { timeout: 3000 });
    await waitFor(() => expect(inboxSection()?.querySelector('li[data-run="run-new"]')).not.toBeNull());
    await sleep(300);
    expect(calls('companion_status')).toHaveLength(2);
    expect(calls('inbox_list')).toHaveLength(2);
  });
});

/* ───────────────────────── 包装层校验 ───────────────────────── */

describe('inboxApi 形状校验（补充）', () => {
  it('readPresence：只收布尔网关状态与非负安全整数设备数', () => {
    expect(readPresence(status({ gatewayEnabled: false, pairedDeviceCount: 0 }))).toEqual({ gatewayEnabled: false, pairedDeviceCount: 0 });
    for (const bad of [null, {}, { gatewayEnabled: true }, { gatewayEnabled: 'yes', pairedDeviceCount: 1 }, { gatewayEnabled: true, pairedDeviceCount: Number.NaN }]) {
      expect(() => readPresence(bad)).toThrow();
    }
  });

  it('readInbox：cards 逐项校验、游标为字符串或 null', () => {
    expect(readInbox(PAGE)).toEqual(PAGE);
    expect(readInbox({ cards: [], nextCursor: '100' })).toEqual({ cards: [], nextCursor: '100' });
    for (const bad of [null, { cards: null, nextCursor: null }, { cards: [], nextCursor: 1 }, { cards: [{ ...PAGE.cards[0], queuedBehind: -1 }], nextCursor: null }]) {
      expect(() => readInbox(bad)).toThrow();
    }
  });
});
