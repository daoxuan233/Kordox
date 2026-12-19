/**
 * FE-N3 ·「能力实测」页签（ExeCapsTab）单测：
 * - 每张卡片新增「载体」「联网执行方式」两列；能力标签与席位徽标统一（免交互编辑 / 隔离沙箱 / 工具扩展），旧用词不再出现；
 * - enforcement = none 如实显示「未强制执行（不受控）」，徽章为「不受控」，并给出风险提示；绝不显示为代理受控；
 * - 席位联网授权：模型别名选择 → 4 档下拉 → 白名单主机编辑（前端校验 1–128 个精确主机名）→ 应用；
 *   T2 / T3 首次提交得到确认挑战后展开 ConfirmGate（T3 需勾选核对项），确认后以同一 requestId 携带门票重试；取消即丢弃；
 *   off / api 直接生效；后端拒绝时按统一错误卡说明；
 * - 「重新实测」流程不变。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasView, ExeCaps, ExeCapsEntry, SandboxCap, SeatNetworkSetReq, SeatNetworkView, SeatRef } from '../../../ipc/types';
import type { NodesModalTabContext } from '../../../kernel/slotContexts';
import { T3_ACKNOWLEDGE } from '../../../components/common/ConfirmGate';
import { resetAliasesStore } from '../../../state/aliases';
import { resetSeatNetworkStore } from '../../../state/seatNetwork';
import ExeCapsTab, { CARRIER_COLUMN, EXE_CAPS_TAB_LABEL, NETWORK_COLUMN, REPROBE_LABEL } from '../ExeCapsTab';

const fake = vi.hoisted(() => ({
  ipc: {
    exeCapsList: vi.fn(),
    exeCapsProbe: vi.fn(),
    aliasesSnapshot: vi.fn(),
    seatNetworkGet: vi.fn(),
    seatNetworkSet: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({ ipc: fake.ipc }));

const STAMP = { via: 'probe:local', at: 1_760_000_000_000, probeVersion: 1 };
const DIGEST = '0123456789abcdef'.repeat(4);

function caps(sandbox: SandboxCap | null, sandboxVerified: boolean): ExeCaps {
  const v = <T,>(declared: T | null, ok: boolean) => ({ declared, declaredBy: 'spec', verified: ok ? STAMP : null });
  return {
    headlessEdit: v(true, true),
    sandbox: v(sandbox, sandboxVerified),
    supportsFreshSession: v(true, true),
    supportsJsonSchema: v(false, false),
    supportsMcp: v(true, false),
    readsAgentsMd: v(true, false),
    deliveries: [],
    launch: 'direct',
  };
}

const ENTRIES: ExeCapsEntry[] = [
  { executableId: 'claude', deviceId: 'local', caps: caps({ kind: 'native', name: 'workspace-write', flags: [] }, true) },
  { executableId: 'codex', deviceId: 'local', caps: caps({ kind: 'wrappable' }, false) },
  { executableId: 'gemini', deviceId: 'local', caps: caps({ kind: 'none' }, true) },
];

function alias(id: string, executable: string, enabled = true): AliasView {
  return { id, display: id, provider: 'p', executable, enabled, cliModel: null, efforts: [], notes: null };
}

const SNAPSHOT = {
  schemaVersion: '3', revision: 'rev-1', sourcePath: 'model-aliases.json', sourceSha256: '', loadedAt: 0,
  issues: [], policies: {}, limits: {}, roles: [], executables: [], runners: [], nodes: [],
  aliases: [alias('sonnet', 'claude'), alias('opus', 'claude'), alias('gpt-codex', 'codex')],
};

const VIEWS: Record<string, SeatNetworkView> = {
  claude: { level: 'api', hosts: [], enforcement: 'proxy' },
  codex: { level: 'api', hosts: [], enforcement: 'none' },
};

function ctx(): NodesModalTabContext {
  return { part: 'panel', projectId: '', enabledModules: ['drivers'], selectedDeviceId: null, selectDevice: vi.fn() } as unknown as NodesModalTabContext;
}

function challenge(tier: 't2' | 't3') {
  return { code: 'CONFIRMATION_REQUIRED', message: 'confirm', detail: { reason: 'network_access', tier, digest: DIGEST }, retryable: false };
}

const setCalls = () => fake.ipc.seatNetworkSet.mock.calls.map(([req]) => req as SeatNetworkSetReq);

async function renderPanel() {
  const view = render(<ExeCapsTab ctx={ctx()} />);
  await screen.findByRole('list', { name: '可执行程序能力列表' });
  const card = (id: string) => {
    const element = view.container.querySelector<HTMLElement>(`li[data-executable="${id}"]`);
    if (!element) throw new Error(`missing card ${id}`);
    return element;
  };
  return { ...view, card };
}

function column(card: HTMLElement, col: 'carrier' | 'network'): HTMLElement {
  const dd = card.querySelector<HTMLElement>(`[data-col="${col}"] dd`);
  if (!dd) throw new Error(`missing column ${col}`);
  return dd;
}

beforeEach(() => {
  vi.resetAllMocks();
  resetAliasesStore();
  resetSeatNetworkStore();
  fake.ipc.exeCapsList.mockResolvedValue({ entries: ENTRIES, enabledModules: ['drivers'] });
  fake.ipc.aliasesSnapshot.mockResolvedValue(SNAPSHOT);
  fake.ipc.seatNetworkGet.mockImplementation(async (seat: SeatRef) => ({ ...VIEWS[seat.executableId] }));
});

afterEach(() => {
  cleanup();
  resetAliasesStore();
  resetSeatNetworkStore();
});

describe('能力实测页签 · 载体与联网执行方式两列', () => {
  it('页签标题', () => {
    render(<ExeCapsTab ctx={{ ...ctx(), part: 'label' } as NodesModalTabContext} />);
    expect(screen.getByText(EXE_CAPS_TAB_LABEL)).toBeTruthy();
  });

  it('新增「载体」「联网执行方式」两列；能力标签与席位徽标统一', async () => {
    const { card } = await renderPanel();
    const claude = card('claude');
    const terms = [...claude.querySelectorAll('dt')].map((dt) => dt.textContent);
    expect(terms.slice(0, 2)).toEqual([CARRIER_COLUMN, NETWORK_COLUMN]);
    expect(terms).toEqual(expect.arrayContaining(['隔离沙箱', '免交互编辑', '全新会话', '结构化输出', '工具扩展', '读取项目说明文件']));
    expect(claude.textContent).not.toMatch(/无界面编辑|上下文检索服务|可包装隔离/);
    expect(column(claude, 'carrier').textContent).toBe('原生沙箱 · 直接启动');
    expect(column(card('codex'), 'carrier').textContent).toBe('包装沙箱（未实测） · 直接启动');
    expect(column(card('gemini'), 'carrier').textContent).toBe('弱隔离 · 直接启动');
    await waitFor(() => expect(column(claude, 'network').textContent).toBe('代理受控 · 仅模型接口'));
    expect(fake.ipc.seatNetworkGet).toHaveBeenCalledWith({ executableId: 'claude', aliasId: 'opus', deviceId: 'local' });
  });

  it('enforcement = none 如实显示「未强制执行（不受控）」，徽章为「不受控」并提示风险', async () => {
    const { card } = await renderPanel();
    const codex = card('codex');
    await waitFor(() => expect(column(codex, 'network').textContent).toBe('未强制执行（不受控） · 仅模型接口'));
    expect(column(codex, 'network').dataset.enforcement).toBe('none');
    expect(codex.textContent).not.toContain('代理受控');
    const chips = within(codex).getByRole('list', { name: 'codex（本机）的隔离能力' });
    const network = within(chips).getAllByRole('listitem').find((item) => item.dataset.cap === 'network');
    expect(network?.textContent).toBe('联网：不受控');
    expect(within(codex).getByTestId('network-uncontrolled').textContent).toContain('无法强制执行网络限制');
    expect(within(card('claude')).queryByTestId('network-uncontrolled')).toBeNull();
  });

  it('没有模型别名的程序不能设置联网档位，也不读取联网策略', async () => {
    const { card } = await renderPanel();
    const gemini = card('gemini');
    await waitFor(() => expect(within(gemini).getByText(/没有属于该程序的模型别名/)).toBeTruthy());
    expect(column(gemini, 'network').textContent).toBe('未配置模型别名');
    expect(within(gemini).queryByLabelText('联网档位')).toBeNull();
    expect(fake.ipc.seatNetworkGet.mock.calls.some(([seat]) => (seat as SeatRef).executableId === 'gemini')).toBe(false);
  });

  it('切换模型别名即切换席位并读取该席位的联网策略', async () => {
    const { card } = await renderPanel();
    const claude = card('claude');
    const aliasSelect = await within(claude).findByLabelText<HTMLSelectElement>('模型别名（席位）');
    expect([...aliasSelect.options].map((option) => option.value)).toEqual(['opus', 'sonnet']);
    fireEvent.change(aliasSelect, { target: { value: 'sonnet' } });
    await waitFor(() =>
      expect(fake.ipc.seatNetworkGet).toHaveBeenCalledWith({ executableId: 'claude', aliasId: 'sonnet', deviceId: 'local' }),
    );
  });
});

describe('席位联网授权 · ConfirmGate 两段确认', () => {
  it('完全开放（T3）：首次提交得到挑战 → 勾选核对项后确认 → 同一 requestId 携带门票重试', async () => {
    const { card } = await renderPanel();
    const codex = card('codex');
    const level = await within(codex).findByLabelText<HTMLSelectElement>('联网档位');
    await waitFor(() => expect(level.disabled).toBe(false));
    fireEvent.change(level, { target: { value: 'open' } });
    expect(within(codex).getByText(/T3 高风险操作/)).toBeTruthy();
    fake.ipc.seatNetworkSet
      .mockRejectedValueOnce(challenge('t3'))
      .mockResolvedValueOnce({ level: 'open', hosts: [], enforcement: 'none', grantAuditSeq: 3 });
    fireEvent.click(within(codex).getByRole('button', { name: '应用联网档位 codex · gpt-codex @ 本机' }));

    const dialog = await within(codex).findByRole('alertdialog');
    expect(setCalls()[0]).toEqual({
      requestId: expect.any(String), seat: { executableId: 'codex', aliasId: 'gpt-codex', deviceId: 'local' }, level: 'open', hosts: [],
    });
    expect(within(dialog).getByTestId('confirm-gate-tier').textContent).toBe('T3');
    expect(within(dialog).getByTestId('confirm-gate-reason').textContent).toContain('完全开放联网（T3）');
    expect(within(dialog).getByTestId('confirm-gate-risk').textContent).toContain('不受控');
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: '确认变更联网档位' });
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    await act(async () => {
      fireEvent.click(confirm);
    });

    await waitFor(() => expect(within(codex).queryByRole('alertdialog')).toBeNull());
    const [first, second] = setCalls();
    expect(second).toEqual({ ...first, confirm: { reason: 'network_access', digest: DIGEST } });
    expect(within(codex).getByRole('status').textContent).toBe('联网档位已设为「完全开放」。');
    expect(column(codex, 'network').textContent).toBe('未强制执行（不受控） · 完全开放');
  });

  it('白名单主机（T2）：前端校验精确主机名；确认面板列出主机；取消即丢弃门票', async () => {
    const { card } = await renderPanel();
    const claude = card('claude');
    const level = await within(claude).findByLabelText<HTMLSelectElement>('联网档位');
    await waitFor(() => expect(level.disabled).toBe(false));
    fireEvent.change(level, { target: { value: 'allowlist' } });
    const apply = within(claude).getByRole<HTMLButtonElement>('button', { name: /应用联网档位 claude/ });
    expect(apply.disabled).toBe(true);
    const hosts = within(claude).getByLabelText<HTMLTextAreaElement>(/白名单主机/);
    fireEvent.change(hosts, { target: { value: 'https://registry.npmjs.org' } });
    expect(within(claude).getByRole('alert').textContent).toContain('不是精确的主机名');
    expect(hosts.getAttribute('aria-invalid')).toBe('true');
    expect(apply.disabled).toBe(true);
    fireEvent.change(hosts, { target: { value: 'Registry.npmjs.org\napi.github.com' } });
    expect(within(claude).queryByRole('alert')).toBeNull();
    expect(apply.disabled).toBe(false);

    fake.ipc.seatNetworkSet.mockRejectedValueOnce(challenge('t2'));
    fireEvent.click(apply);
    const dialog = await within(claude).findByRole('alertdialog');
    expect(setCalls()[0]).toMatchObject({ level: 'allowlist', hosts: ['registry.npmjs.org', 'api.github.com'] });
    expect(within(dialog).getByTestId('confirm-gate-reason').textContent).toContain('联网白名单授权（T2）');
    expect(within(within(dialog).getByRole('list', { name: '将放行的主机' })).getAllByRole('listitem').map((li) => li.textContent))
      .toEqual(['registry.npmjs.org', 'api.github.com']);
    expect(within(dialog).queryByTestId('confirm-gate-risk')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(within(claude).queryByRole('alertdialog')).toBeNull());
    expect(fake.ipc.seatNetworkSet).toHaveBeenCalledTimes(1);
    expect(within(claude).getByRole('status').textContent).toBe('已取消，联网档位保持不变。');
    expect(column(claude, 'network').textContent).toBe('代理受控 · 仅模型接口');
  });

  it('禁止联网直接生效（不带确认）；后端拒绝时显示统一错误卡', async () => {
    const { card } = await renderPanel();
    const claude = card('claude');
    const level = await within(claude).findByLabelText<HTMLSelectElement>('联网档位');
    await waitFor(() => expect(level.disabled).toBe(false));
    fireEvent.change(level, { target: { value: 'off' } });
    fake.ipc.seatNetworkSet.mockResolvedValueOnce({ level: 'off', hosts: [], enforcement: 'proxy' });
    fireEvent.click(within(claude).getByRole('button', { name: /应用联网档位 claude/ }));
    await waitFor(() => expect(column(claude, 'network').textContent).toBe('代理受控 · 禁止联网'));
    expect(setCalls()[0]).not.toHaveProperty('confirm');
    expect(within(claude).queryByRole('alertdialog')).toBeNull();

    fireEvent.change(level, { target: { value: 'api' } });
    fake.ipc.seatNetworkSet.mockRejectedValueOnce({ code: 'GUARD_FORBIDDEN', message: 'Approval is not permitted', retryable: false });
    fireEvent.click(within(claude).getByRole('button', { name: /应用联网档位 claude/ }));
    expect((await within(claude).findByRole('alert')).textContent).toContain('操作未获授权');
    expect(column(claude, 'network').textContent).toBe('代理受控 · 禁止联网');
  });
});

describe('重新实测（行为不变）', () => {
  it('实测一次并更新该卡片', async () => {
    const { card } = await renderPanel();
    const updated = { ...ENTRIES[1], caps: caps({ kind: 'wrappable' }, true) };
    fake.ipc.exeCapsProbe.mockResolvedValueOnce(updated);
    fireEvent.click(within(card('codex')).getByRole('button', { name: `${REPROBE_LABEL} codex（本机）` }));
    await waitFor(() => expect(column(card('codex'), 'carrier').textContent).toBe('包装沙箱 · 直接启动'));
    expect(fake.ipc.exeCapsProbe).toHaveBeenCalledWith(expect.objectContaining({ executableId: 'codex', deviceId: 'local', aliasId: null }));
    expect(screen.getByText('已重新实测 codex（本机）')).toBeTruthy();
  });
});
