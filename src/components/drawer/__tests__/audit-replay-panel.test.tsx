/**
 * 审计复盘子页签（AuditReplayPanel）与只读审批审计（ApprovalAuditSection）组件测试：
 * - 子页签：缺省「通用审计与复盘」（复盘导出 / 工作树 / 审计日志原样可用，审批命令尚未调用）；点击与 ←/→/Home/End
 *   切换（IME 组合键忽略）、roving tabindex 与焦点跟随；`initialTab` 与 `?auditTab=` 直达；两个视图切换后保持存活。
 *   子视图容器是 role="tabpanel"（F06 R1 m1，不再是 region），审批视图顶部注明显示全部项目的记录（F06 R1 m5）。
 * - 哈希链徽章：链完整 / 链断裂（防篡改告警「缺失、被改写或前序链接不符」+ 断点及之后的记录加注，F06 R1 m2）/
 *   校验中 / 失败重试 / 「重新校验链」。
 * - 四维筛选 + beforeSeq 游标分页：满页才可「加载更多」、筛选变化从第一页重读、过期的续读结果被丢弃、续读失败可重试；
 *   「结果」下拉的 rejected 选项注明「含待确认 / 状态已过期」，与徽标改写一致（F06 R1 m3）。
 * - 结果语义：CONFIRMATION_REQUIRED → 待确认、SANDBOX_MERGE_STALE → 状态已过期，其余 outcome 中文映射；动作、档位、
 *   渠道、设备、WebAuthn、哈希摘要与 detail 概要；结论徽标与档位的语义补充不只放在 title 上，另以紧随其后的
 *   `.sr-only` 说明（approval-outcome-hint / approval-tier-hint）经 aria-describedby 关联（F06 R1 m6）。
 * - 零写操作红线：审批区内的按钮只限查询 / 加载更多 / 重新校验链；源码只引用两个只读审批命令。
 * - 防御：命令缺失或返回形状不符时以错误卡呈现，抽屉其余部分照常可用。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ApprovalAuditListReq,
  ApprovalAuditRecord,
  AuditChainReport,
  ProjectWorktreeView,
} from '../../../ipc/types';
import sectionSource from '../ApprovalAuditSection.tsx?raw';
import { APPROVAL_AUDIT_PAGE_SIZE, approvalOutcomeView } from '../ApprovalAuditSection';
import { AUDIT_TAB_PARAM, AuditReplayPanel, parseAuditTabParam, type AuditReplayTab } from '../AuditReplayPanel';

const fake = vi.hoisted(() => ({
  ipc: {
    auditLogsQuery: vi.fn(),
    orchExportBundle: vi.fn(),
    projectWorktreeList: vi.fn(),
    projectWorktreeDiscard: vi.fn(),
    approvalAuditList: vi.fn(),
    approvalAuditVerify: vi.fn(),
  },
  mode: vi.fn(),
  save: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ save: fake.save, open: vi.fn() }));
vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: fake.mode,
  getDevUiHints: () => Promise.resolve(null),
}));

type Entry = ApprovalAuditRecord['entry'];

/** 64 位十六进制哈希（按序号区分）。 */
const HASH = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);

function record(seq: number, entry: Partial<Entry> = {}): ApprovalAuditRecord {
  return {
    seq,
    prev_hash: seq === 1 ? '0'.repeat(64) : HASH(seq - 1),
    entry_hash: HASH(seq),
    entry: {
      action: 'decision.resolve',
      target_id: `decision-${seq}`,
      tier: 't1',
      actor_kind: 'user',
      actor_device_id: null,
      channel: 'desktop',
      webauthn_used: false,
      request_id: null,
      outcome: 'succeeded',
      detail: {},
      occurred_at: 1_700_000_000_000 + seq * 1000,
      ...entry,
    },
  };
}

const INTACT: AuditChainReport = { checked: 45, head_seq: 45, head_hash: HASH(45), first_broken_seq: null };

/** 与后端一致的降序分页：beforeSeq 为开区间上界，四维筛选为精确匹配。 */
function pager(rows: ApprovalAuditRecord[]) {
  return async (req: ApprovalAuditListReq): Promise<ApprovalAuditRecord[]> =>
    rows
      .filter(
        ({ seq, entry }) =>
          (req.beforeSeq === undefined || seq < req.beforeSeq) &&
          (req.outcome === undefined || entry.outcome === req.outcome) &&
          (req.tier === undefined || entry.tier === req.tier) &&
          (req.channel === undefined || entry.channel === req.channel) &&
          (req.deviceId === undefined || entry.actor_device_id === req.deviceId),
      )
      .sort((a, b) => b.seq - a.seq)
      .slice(0, req.limit ?? 50);
}

function renderPanel(props: { initialTab?: AuditReplayTab } = {}) {
  return render(<AuditReplayPanel projectId="p-1" runId="run-1" {...props} />);
}

function approvalsRegion(): HTMLElement {
  return screen.getByRole('region', { name: '审批记录与哈希链' });
}

function rows(): HTMLElement[] {
  return within(screen.getByRole('list', { name: '审批审计记录' })).getAllByRole('listitem');
}

function row(seq: number): HTMLElement {
  const found = rows().find((item) => item.getAttribute('data-seq') === String(seq));
  if (!found) throw new Error(`missing row #${seq}`);
  return found;
}

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/');
  fake.mode.mockReturnValue('mock');
  fake.ipc.auditLogsQuery.mockResolvedValue({ items: [], total: 0 });
  fake.ipc.projectWorktreeList.mockResolvedValue([]);
  fake.ipc.approvalAuditList.mockResolvedValue([]);
  fake.ipc.approvalAuditVerify.mockResolvedValue(INTACT);
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('AuditReplayPanel · 子页签', () => {
  it('缺省停在「通用审计与复盘」：复盘导出、工作树与审计日志查询原样可用，审批命令尚未调用', async () => {
    const tree: ProjectWorktreeView = {
      id: 'wt-1', projectId: 'p-1', runId: 'run-1', path: 'D:\\worktrees\\wt-1', branch: 'arrangement/wt-1',
      baseSha: 'abcdef1234567890', runState: 'completed', createdAt: 1, discardedAt: null,
    };
    fake.ipc.projectWorktreeList.mockResolvedValue([tree]);
    renderPanel();
    const tabs = within(screen.getByRole('tablist', { name: '审计视图' })).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['通用审计与复盘', '审批与哈希链审计']);
    expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['true', 'false']);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1]);

    const general = screen.getByRole('tabpanel', { name: '通用审计与复盘' });
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1); // 隐藏的审批视图不在可访问树中
    expect(screen.queryByRole('region', { name: '通用审计与复盘' })).toBeNull(); // F06 R1 m1：不再退化为 region
    expect(tabs[0].getAttribute('aria-controls')).toBe(general.id);
    expect(general.getAttribute('aria-labelledby')).toBe(tabs[0].id);
    expect(within(general).getByRole('button', { name: '导出当前编排复盘包 (.zip)' })).toBeTruthy();
    expect(within(general).getByText('Run run-1')).toBeTruthy();
    const trees = await within(general).findByRole('list', { name: '工作树列表' });
    expect(within(trees).getByRole('button', { name: '丢弃工作树 arrangement/wt-1' })).toBeTruthy();
    await within(general).findByText('没有符合条件的审计记录。');
    expect(fake.ipc.auditLogsQuery).toHaveBeenCalledExactlyOnceWith({ projectId: 'p-1', limit: 20, offset: 0 });

    // 审批视图尚未激活：容器（同为 tabpanel）隐藏、组件未挂载、审批命令未调用
    expect(screen.queryByRole('tabpanel', { name: '审批与哈希链审计' })).toBeNull();
    const approvalsPanel = document.getElementById(tabs[1].getAttribute('aria-controls') ?? '');
    expect(approvalsPanel?.hidden).toBe(true);
    expect(approvalsPanel?.getAttribute('role')).toBe('tabpanel');
    expect(approvalsPanel?.getAttribute('aria-labelledby')).toBe(tabs[1].id);
    expect(screen.queryByText('审批记录与哈希链')).toBeNull();
    expect(fake.ipc.approvalAuditVerify).not.toHaveBeenCalled();
    expect(fake.ipc.approvalAuditList).not.toHaveBeenCalled();
  });

  it('远端合入使用中立的 remote_job_merge 动作名，并保留范围提示', async () => {
    renderPanel();
    const action = screen.getByRole('combobox', { name: '操作' }) as HTMLSelectElement;
    const values = Array.from(action.options, (option) => option.value);
    expect(values).toContain('remote_job_merge');
    expect(values.filter((value) => value.startsWith('bridge'))).toEqual([]);
    expect((within(action).getByRole('option', { name: '合入远端成果' }) as HTMLOptionElement).value).toBe('remote_job_merge');

    fireEvent.change(action, { target: { value: 'remote_job_merge' } });
    fireEvent.click(screen.getByRole('button', { name: '查询日志' }));
    await waitFor(() =>
      expect(fake.ipc.auditLogsQuery).toHaveBeenLastCalledWith({
        projectId: 'p-1', action: 'remote_job_merge', limit: 20, offset: 0,
      }),
    );
    expect(screen.getByText('远端合入按远端任务记录，不包含在项目或 Run 范围内。')).toBeTruthy();
  });

  it('点击与 ←/→/Home/End 切换（IME 组合键忽略）、焦点跟随；两个视图切换后保持存活', async () => {
    renderPanel();
    const [general, approvals] = within(screen.getByRole('tablist', { name: '审计视图' })).getAllByRole('tab');
    await screen.findByText('没有符合条件的审计记录。');
    // 在通用视图展开导出路径草稿：切换后应原样保留
    fireEvent.click(screen.getByRole('button', { name: '导出当前编排复盘包 (.zip)' }));
    const pathInput = (await screen.findByRole('textbox', { name: '保存路径' })) as HTMLInputElement;
    fireEvent.change(pathInput, { target: { value: 'D:\\replays\\keep.zip' } });

    general.focus();
    fireEvent.keyDown(general, { key: 'ArrowRight', keyCode: 229 });
    expect(general.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(general, { key: 'ArrowRight' });
    expect(approvals.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(approvals);
    expect([general.tabIndex, approvals.tabIndex]).toEqual([-1, 0]);
    expect(await screen.findByText('链完整')).toBeTruthy();
    expect(screen.queryByRole('tabpanel', { name: '通用审计与复盘' })).toBeNull();
    expect(document.getElementById(general.getAttribute('aria-controls') ?? '')?.hidden).toBe(true);
    expect(screen.getByRole('tabpanel', { name: '审批与哈希链审计' }).id).toBe(approvals.getAttribute('aria-controls'));

    fireEvent.keyDown(approvals, { key: 'ArrowRight' }); // 末尾循环回到第一个
    expect(general.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(general);
    fireEvent.keyDown(general, { key: 'End' });
    expect(approvals.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(approvals);
    fireEvent.keyDown(approvals, { key: 'Home' });
    expect(general.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(general, { key: 'ArrowLeft' }); // 开头循环到最后一个
    expect(approvals.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(general);
    expect(general.getAttribute('aria-selected')).toBe('true');

    // 保活：导出路径草稿仍在；通用日志、工作树与审批校验 / 查询都没有因切换而重复调用
    expect((screen.getByRole('textbox', { name: '保存路径' }) as HTMLInputElement).value).toBe('D:\\replays\\keep.zip');
    expect(fake.ipc.auditLogsQuery).toHaveBeenCalledTimes(1);
    expect(fake.ipc.projectWorktreeList).toHaveBeenCalledTimes(1);
    expect(fake.ipc.approvalAuditVerify).toHaveBeenCalledTimes(1);
    expect(fake.ipc.approvalAuditList).toHaveBeenCalledTimes(1);
    expect(fake.ipc.orchExportBundle).not.toHaveBeenCalled();
  });

  it('initialTab 与 `?auditTab=` 直达审批视图；只在 URL 已带该参数时同步切换', async () => {
    expect(parseAuditTabParam(' Approvals ')).toBe('approvals');
    expect(parseAuditTabParam('chain')).toBe('approvals');
    expect(parseAuditTabParam('replay')).toBe('general');
    expect(parseAuditTabParam('unknown')).toBeNull();
    expect(parseAuditTabParam(null)).toBeNull();

    const first = renderPanel({ initialTab: 'approvals' });
    expect(screen.getByRole('tab', { name: '审批与哈希链审计' }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByText('链完整')).toBeTruthy();
    expect(fake.ipc.approvalAuditVerify).toHaveBeenCalledExactlyOnceWith();
    expect(fake.ipc.approvalAuditList).toHaveBeenCalledExactlyOnceWith({ limit: APPROVAL_AUDIT_PAGE_SIZE });
    expect(APPROVAL_AUDIT_PAGE_SIZE).toBe(20);
    fireEvent.click(screen.getByRole('tab', { name: '通用审计与复盘' }));
    expect(window.location.search).toBe(''); // URL 原本不带参数：保持干净
    first.unmount();

    window.history.replaceState(null, '', `/?drawer=audit&${AUDIT_TAB_PARAM}=approvals`);
    renderPanel();
    expect(screen.getByRole('tab', { name: '审批与哈希链审计' }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByText('链完整')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '通用审计与复盘' }));
    const params = new URLSearchParams(window.location.search);
    expect(params.get(AUDIT_TAB_PARAM)).toBe('general');
    expect(params.get('drawer')).toBe('audit');
  });

  it('F06 R1 m5：审批视图顶部注明「显示全部项目的审批与设备操作记录」，与通用视图的「仅当前项目」明确区分', async () => {
    renderPanel();
    const general = screen.getByRole('tabpanel', { name: '通用审计与复盘' });
    expect(within(general).getByRole('checkbox', { name: '仅当前项目' })).toBeTruthy();
    expect(within(general).queryByText(/显示全部项目/)).toBeNull();
    await within(general).findByText('没有符合条件的审计记录。');

    fireEvent.click(screen.getByRole('tab', { name: '审批与哈希链审计' }));
    const approvals = screen.getByRole('tabpanel', { name: '审批与哈希链审计' });
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1); // 通用视图已隐藏（保活但不在可访问树中）
    const scope = within(approvals).getByTestId('approval-scope');
    expect(scope.textContent).toContain('显示全部项目的审批与设备操作记录');
    expect(scope.textContent).toContain('仅当前项目');
    // 范围说明位于顶部：在哈希链徽章与筛选表单之前（querySelectorAll 按文档顺序返回）
    expect(approvals.querySelector('.audit-muted')).toBe(scope);
    const form = within(approvals).getByRole('search', { name: '审批记录筛选' });
    expect(await within(approvals).findByText('链完整')).toBeTruthy();
    const order = Array.from(approvals.querySelectorAll('[data-testid="approval-scope"], .chain-badge, form'));
    expect(order).toHaveLength(3);
    expect(order[0]).toBe(scope);
    expect(order[1].classList.contains('chain-badge')).toBe(true);
    expect(order[2]).toBe(form);
    // 审批视图没有项目范围开关，查询也从不带项目 ID
    expect(within(approvals).queryByRole('checkbox')).toBeNull();
    expect(fake.ipc.approvalAuditList).toHaveBeenCalled();
    for (const [req] of fake.ipc.approvalAuditList.mock.calls) expect(req).not.toHaveProperty('projectId');
  });
});

describe('ApprovalAuditSection · 哈希链完整性徽章', () => {
  it('链完整：显示已校验条数、最新序号与截断的头哈希', async () => {
    renderPanel({ initialTab: 'approvals' });
    const badge = (await screen.findByText('链完整')).closest('.chain-badge') as HTMLElement;
    expect(badge.getAttribute('role')).toBe('status');
    expect(badge.getAttribute('data-chain')).toBe('intact');
    expect(badge.className).toContain('tone-ok');
    expect(badge.textContent).toContain('已校验 45 条 · 最新序号 #45');
    expect(within(badge).getByTitle(HASH(45)).textContent).toBe(`${HASH(45).slice(0, 12)}…`);
  });

  it('链断裂：醒目告警与最后可信记录，断点及之后的记录加注；「重新校验链」只重新读取报告', async () => {
    fake.ipc.approvalAuditList.mockImplementation(pager(Array.from({ length: 10 }, (_, i) => record(i + 1))));
    fake.ipc.approvalAuditVerify
      .mockResolvedValueOnce({ checked: 7, head_seq: 6, head_hash: HASH(6), first_broken_seq: 7 })
      .mockResolvedValueOnce({ checked: 0, head_seq: null, head_hash: null, first_broken_seq: null });
    renderPanel({ initialTab: 'approvals' });

    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-chain')).toBe('broken');
    expect(alert.className).toContain('tone-err');
    expect(within(alert).getByText('链在 seq 7 处断裂')).toBeTruthy();
    expect(alert.textContent).toContain('篡改');
    // F06 R1 m2：断点可能是记录被改写，也可能是序号空洞或尾部截断——说明文案覆盖三种情形
    expect(alert.textContent).toContain('第 7 条记录缺失、被改写或前序链接不符');
    expect(alert.textContent).not.toContain('哈希或前序链接校验失败');
    expect(alert.textContent).toContain('已校验 7 条 · 最后可信记录 #6');
    expect(within(alert).getByTitle(HASH(6)).textContent).toBe(`${HASH(6).slice(0, 12)}…`);

    await waitFor(() => expect(rows()).toHaveLength(10));
    expect(row(7).className).toContain('is-untrusted');
    expect(row(7).textContent).toContain('哈希校验失败');
    expect(row(9).className).toContain('is-untrusted');
    expect(row(9).textContent).toContain('断点之后 · 无法确认');
    expect(row(6).className).not.toContain('is-untrusted');

    const reverify = screen.getByRole('button', { name: '重新校验链' }) as HTMLButtonElement;
    fireEvent.click(reverify);
    expect(screen.getByText('正在校验哈希链…')).toBeTruthy();
    expect(reverify.disabled).toBe(true);
    const intact = (await screen.findByText('链完整')).closest('.chain-badge') as HTMLElement;
    expect(intact.textContent).toContain('已校验 0 条 · 尚无审批记录');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fake.ipc.approvalAuditVerify).toHaveBeenCalledTimes(2);
    expect(fake.ipc.approvalAuditList).toHaveBeenCalledTimes(1); // 重新校验不重新查询记录
    expect(rows().some((item) => item.className.includes('is-untrusted'))).toBe(false);
  });

  it('校验中与校验失败：失败时显示错误卡并可重试', async () => {
    let resolve: ((report: AuditChainReport) => void) | undefined;
    fake.ipc.approvalAuditVerify
      .mockRejectedValueOnce({ code: 'DB_ERROR', message: 'approval_audit table is locked', retryable: true })
      .mockImplementationOnce(() => new Promise<AuditChainReport>((done) => { resolve = done; }));
    renderPanel({ initialTab: 'approvals' });
    expect(screen.getByText('正在校验哈希链…')).toBeTruthy();

    const card = await screen.findByRole('alert');
    expect(card.getAttribute('data-error-code')).toBe('DB_ERROR');
    expect(within(card).getByRole('heading', { name: '无法校验审批哈希链' })).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '重试' }));
    expect(screen.getByText('正在校验哈希链…')).toBeTruthy();
    expect((screen.getByRole('button', { name: '重新校验链' }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(resolve).toBeDefined());
    await act(async () => resolve?.(INTACT));
    expect(await screen.findByText('链完整')).toBeTruthy();
    expect(fake.ipc.approvalAuditVerify).toHaveBeenCalledTimes(2);
  });

  it('审批命令缺失：以错误卡呈现而不崩溃，审批区仍无写控件，通用视图照常可用', async () => {
    const { approvalAuditList, approvalAuditVerify } = fake.ipc;
    Reflect.deleteProperty(fake.ipc, 'approvalAuditList');
    Reflect.deleteProperty(fake.ipc, 'approvalAuditVerify');
    try {
      renderPanel({ initialTab: 'approvals' });
      await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
      expect(screen.getAllByRole('alert').map((card) => card.getAttribute('data-error-code'))).toEqual([
        'CLIENT_UNKNOWN',
        'CLIENT_UNKNOWN',
      ]);
      const names = Array.from(approvalsRegion().querySelectorAll('button'), (button) => button.textContent?.trim());
      expect(new Set(names)).toEqual(new Set(['重新校验链', '重试', '复制诊断', '查询审批记录']));

      fireEvent.click(screen.getByRole('tab', { name: '通用审计与复盘' }));
      expect(screen.getByRole('button', { name: '导出当前编排复盘包 (.zip)' })).toBeTruthy();
      expect(await screen.findByText('没有符合条件的审计记录。')).toBeTruthy();
    } finally {
      Object.assign(fake.ipc, { approvalAuditList, approvalAuditVerify });
    }
  });

  it('返回形状不符：报告协议错误（CLIENT_PROTOCOL），不渲染半截数据', async () => {
    fake.ipc.approvalAuditList.mockResolvedValue({ records: [] });
    fake.ipc.approvalAuditVerify.mockResolvedValue({ ok: true });
    renderPanel({ initialTab: 'approvals' });
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(screen.getAllByRole('alert').map((card) => card.getAttribute('data-error-code'))).toEqual([
      'CLIENT_PROTOCOL',
      'CLIENT_PROTOCOL',
    ]);
    expect(screen.queryByRole('list', { name: '审批审计记录' })).toBeNull();
    expect(screen.queryByText('链完整')).toBeNull();
  });
});

describe('ApprovalAuditSection · 四维筛选与 beforeSeq 分页', () => {
  it('下拉即时生效，设备 ID trim 后经查询或回车生效（空串不传）；每次都从第一页重读', async () => {
    renderPanel({ initialTab: 'approvals' });
    await screen.findByText('没有符合条件的审批记录。');
    const form = screen.getByRole('search', { name: '审批记录筛选' });
    const channel = within(form).getByRole('combobox', { name: '来源渠道' }) as HTMLSelectElement;
    const tier = within(form).getByRole('combobox', { name: '档位' }) as HTMLSelectElement;
    const outcome = within(form).getByRole('combobox', { name: '结果' }) as HTMLSelectElement;
    const device = within(form).getByRole('textbox', { name: '设备 ID' });
    expect(Array.from(channel.options, (option) => option.value)).toEqual([
      '', 'desktop', 'companion_direct', 'companion_relay', 'system',
    ]);
    expect(Array.from(channel.options, (option) => option.textContent)).toEqual([
      '全部', '桌面端', '随行设备（直连）', '随行设备（中继）', '系统',
    ]);
    expect(Array.from(tier.options, (option) => option.value)).toEqual(['', 't0', 't1', 't2', 't3']);
    expect(Array.from(tier.options, (option) => option.textContent)).toEqual(['全部', 'T0', 'T1', 'T2', 'T3']);
    expect(Array.from(outcome.options, (option) => option.value)).toEqual([
      '', 'succeeded', 'replayed', 'stale', 'rejected', 'forbidden',
    ]);
    expect(Array.from(outcome.options, (option) => option.textContent)).toEqual([
      '全部', '已通过', '幂等重放', '已过期', '已拒绝（含待确认 / 状态已过期）', '越权拦截',
    ]);
    // F06 R1 m3：rejected 选项注明的两类记录，正是列表徽标由 rejected 改写出的「待确认」「状态已过期」
    const rejectedOption = within(outcome).getByRole('option', { name: '已拒绝（含待确认 / 状态已过期）' }) as HTMLOptionElement;
    expect(rejectedOption.value).toBe('rejected');
    for (const code of ['CONFIRMATION_REQUIRED', 'SANDBOX_MERGE_STALE']) {
      expect(rejectedOption.textContent).toContain(approvalOutcomeView({ outcome: 'rejected', detail: { code } }).label);
    }
    expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ limit: 20 });

    fireEvent.change(channel, { target: { value: 'companion_relay' } });
    await waitFor(() =>
      expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ channel: 'companion_relay', limit: 20 }),
    );
    fireEvent.change(device, { target: { value: '  phone-7  ' } });
    expect(fake.ipc.approvalAuditList).toHaveBeenCalledTimes(2); // 输入本身不查询
    fireEvent.click(within(form).getByRole('button', { name: '查询审批记录' }));
    await waitFor(() =>
      expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({
        channel: 'companion_relay', deviceId: 'phone-7', limit: 20,
      }),
    );
    fireEvent.change(tier, { target: { value: 't3' } });
    await waitFor(() =>
      expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({
        channel: 'companion_relay', deviceId: 'phone-7', tier: 't3', limit: 20,
      }),
    );
    fireEvent.change(outcome, { target: { value: 'rejected' } });
    await waitFor(() =>
      expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({
        channel: 'companion_relay', deviceId: 'phone-7', tier: 't3', outcome: 'rejected', limit: 20,
      }),
    );
    fireEvent.change(device, { target: { value: '   ' } });
    fireEvent.submit(form); // 回车提交同一表单
    await waitFor(() =>
      expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({
        channel: 'companion_relay', tier: 't3', outcome: 'rejected', limit: 20,
      }),
    );
    fireEvent.change(channel, { target: { value: '' } });
    await waitFor(() =>
      expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ tier: 't3', outcome: 'rejected', limit: 20 }),
    );
    for (const [req] of fake.ipc.approvalAuditList.mock.calls) expect(req).not.toHaveProperty('beforeSeq');
    expect(fake.ipc.approvalAuditVerify).toHaveBeenCalledTimes(1); // 筛选不触发重新校验
  });

  it('满页才提供「加载更多」，以末行 seq 作为 beforeSeq 续读并追加，到最早记录后隐藏；改筛选重置分页', async () => {
    const data = Array.from({ length: 45 }, (_, i) => record(i + 1, { outcome: i % 2 ? 'succeeded' : 'replayed' }));
    fake.ipc.approvalAuditList.mockImplementation(pager(data));
    renderPanel({ initialTab: 'approvals' });
    await waitFor(() => expect(rows()).toHaveLength(20));
    expect(rows()[0].getAttribute('data-seq')).toBe('45');
    expect(rows()[19].getAttribute('data-seq')).toBe('26');
    expect(screen.getByText('已加载 20 条')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(rows()).toHaveLength(40));
    expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ beforeSeq: 26, limit: 20 });
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(rows()).toHaveLength(45));
    expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ beforeSeq: 6, limit: 20 });
    expect(rows().map((item) => Number(item.getAttribute('data-seq')))).toEqual(
      Array.from({ length: 45 }, (_, i) => 45 - i),
    );
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
    expect(screen.getByText('已加载 45 条 · 已到最早的记录')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: '结果' }), { target: { value: 'replayed' } });
    await waitFor(() =>
      expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ outcome: 'replayed', limit: 20 }),
    );
    await waitFor(() => expect(rows()).toHaveLength(20));
    expect(rows()[0].getAttribute('data-seq')).toBe('45');
    expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(rows()).toHaveLength(23));
    expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ outcome: 'replayed', beforeSeq: 7, limit: 20 });
  });

  it('续读进行中改筛选：过期的续读结果被丢弃，不会混入新结果', async () => {
    const data = Array.from({ length: 30 }, (_, i) => record(i + 1, { tier: i < 15 ? 't1' : 't2' }));
    const page = pager(data);
    let release: ((rows: ApprovalAuditRecord[]) => void) | undefined;
    fake.ipc.approvalAuditList.mockImplementation((req: ApprovalAuditListReq) =>
      req.beforeSeq === undefined
        ? page(req)
        : new Promise<ApprovalAuditRecord[]>((done) => {
            release = done;
          }),
    );
    renderPanel({ initialTab: 'approvals' });
    await waitFor(() => expect(rows()).toHaveLength(20));
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(release).toBeDefined());
    expect((screen.getByRole('button', { name: '加载更多' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('已加载 20 条 · 正在加载更多…')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: '档位' }), { target: { value: 't2' } });
    await waitFor(() => expect(rows()).toHaveLength(15));
    await act(async () => release?.(data.slice(0, 10).reverse()));
    expect(rows()).toHaveLength(15);
    expect(rows().every((item) => item.textContent?.includes('档位 T2'))).toBe(true);
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
  });

  it('续读失败只在列表下方报错，可重试且不清空已加载的记录', async () => {
    const page = pager(Array.from({ length: 25 }, (_, i) => record(i + 1)));
    fake.ipc.approvalAuditList
      .mockImplementationOnce(page)
      .mockRejectedValueOnce({ code: 'DB_ERROR', message: 'busy', retryable: true })
      .mockImplementation(page);
    renderPanel({ initialTab: 'approvals' });
    await waitFor(() => expect(rows()).toHaveLength(20));
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    const card = await screen.findByRole('alert');
    expect(card.getAttribute('data-error-code')).toBe('DB_ERROR');
    expect(rows()).toHaveLength(20);
    fireEvent.click(within(card).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(rows()).toHaveLength(25));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ beforeSeq: 6, limit: 20 });
  });

  it('F06 R1 m3：按「已拒绝（含待确认 / 状态已过期）」筛选时，结果正是 rejected 记录，含被改写为待确认 / 状态已过期的徽标', async () => {
    const data = [
      record(1, { outcome: 'succeeded' }),
      record(2, { action: 'merge.apply', tier: 't2', outcome: 'rejected', detail: { code: 'CONFIRMATION_REQUIRED' } }),
      record(3, { action: 'merge.apply', tier: 't2', outcome: 'rejected', detail: { code: 'SANDBOX_MERGE_STALE' } }),
      record(4, { action: 'policy.update', tier: 't2', outcome: 'rejected', detail: { code: 'CONFIRM_DIGEST_MISMATCH' } }),
      record(5, { outcome: 'stale', detail: { code: 'DECISION_STALE' } }),
    ];
    fake.ipc.approvalAuditList.mockImplementation(pager(data));
    renderPanel({ initialTab: 'approvals' });
    await waitFor(() => expect(rows()).toHaveLength(5));

    const outcome = screen.getByRole('combobox', { name: '结果' }) as HTMLSelectElement;
    fireEvent.change(outcome, { target: { value: 'rejected' } });
    await waitFor(() => expect(fake.ipc.approvalAuditList).toHaveBeenLastCalledWith({ outcome: 'rejected', limit: 20 }));
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(outcome.value).toBe('rejected');
    expect(outcome.options[outcome.selectedIndex].textContent).toBe('已拒绝（含待确认 / 状态已过期）');
    expect(rows().map((item) => [item.getAttribute('data-seq'), item.querySelector('.pill-badge')?.textContent])).toEqual([
      ['4', '已拒绝'],
      ['3', '状态已过期'],
      ['2', '待确认'],
    ]);
  });
});

describe('ApprovalAuditSection · 记录语义', () => {
  it('CONFIRMATION_REQUIRED → 待确认、SANDBOX_MERGE_STALE → 状态已过期；动作、档位、渠道、设备、WebAuthn、哈希与 detail 概要', async () => {
    const data = [
      record(1, {
        action: 'audit_chain_initialized', target_id: 'schema:0007', tier: 't0', channel: 'system',
        actor_kind: 'system', detail: { archived_devices: 0 },
      }),
      record(2, {
        action: 'merge.apply', target_id: 'card-1', tier: 't2', outcome: 'rejected', request_id: 'merge-key-0001',
        detail: { code: 'CONFIRMATION_REQUIRED', detail: { reason: 'sandbox_merge' } },
      }),
      record(3, {
        action: 'merge.apply', target_id: 'card-2', tier: 't2', outcome: 'rejected',
        detail: { code: 'SANDBOX_MERGE_STALE', detail: null },
      }),
      record(4, {
        action: 'merge.apply', target_id: 'card-3', tier: 't3', outcome: 'succeeded',
        detail: { mergeId: 'merge-3', targetPath: 'D:\\wt', forcedOutOfScope: ['docs/notes.md'], error: null },
      }),
      record(5, {
        action: 'policy.update', target_id: 'strict', tier: 't2', outcome: 'rejected',
        detail: { code: 'CONFIRM_DIGEST_MISMATCH', detail: null },
      }),
      record(6, {
        action: 'worktree.discard', target_id: 'wt-1', tier: 't2', outcome: 'succeeded',
        detail: { previous_value: null, discardedAt: 5, phase: 'logical_discard' },
      }),
      record(7, {
        action: 'worktree.discard', target_id: 'wt-1', tier: 't2', outcome: 'rejected',
        detail: { code: 'PROCESS_EXIT_NONZERO', phase: 'git_cleanup' },
      }),
      record(8, {
        action: 'decision.resolve', target_id: 'decision-1', outcome: 'replayed', channel: 'companion_relay',
        actor_device_id: 'phone-7', webauthn_used: true, detail: {},
      }),
      record(9, {
        action: 'decision.resolve', target_id: 'decision-2', outcome: 'stale', channel: 'companion_direct',
        actor_device_id: 'tablet-2', detail: { code: 'DECISION_STALE', detail: null },
      }),
      record(10, {
        action: 'consent.decide', target_id: 'remote_dispatch', outcome: 'forbidden',
        detail: { code: 'GUARD_FORBIDDEN', detail: null },
      }),
      record(11, { action: 'placement.confirm', target_id: 'span-1', tier: 't2', detail: null }),
      record(12, { action: 'custom.future_action', target_id: 'x', tier: 't9', outcome: 'archived', channel: 'mystery' }),
    ];
    fake.ipc.approvalAuditList.mockImplementation(pager(data));
    renderPanel({ initialTab: 'approvals' });
    await waitFor(() => expect(rows()).toHaveLength(12));

    const status = (seq: number) => row(seq).querySelector('.pill-badge') as HTMLElement;
    expect(status(2).textContent).toBe('待确认');
    expect(status(2).className).toContain('sig');
    expect(status(2).title).toContain('不是拒绝');
    expect(status(3).textContent).toBe('状态已过期');
    expect(status(3).className).toContain('warn');
    expect(status(4).textContent).toBe('已通过');
    expect(status(8).textContent).toBe('幂等重放');
    expect(status(9).textContent).toBe('已过期');
    expect(status(10).textContent).toBe('越权拦截');
    expect(status(12).textContent).toBe('archived');
    // 只有真实拒绝显示「已拒绝」
    expect(
      rows()
        .filter((item) => item.querySelector('.pill-badge')?.textContent === '已拒绝')
        .map((item) => item.getAttribute('data-seq')),
    ).toEqual(['7', '5']);

    const title = (seq: number) => row(seq).querySelector('.approval-title')?.textContent;
    expect(title(1)).toBe('#1审计链初始化');
    expect(title(2)).toBe('#2合入沙箱产出');
    expect(title(5)).toBe('#5变更安全策略');
    expect(title(6)).toBe('#6丢弃工作树');
    expect(title(8)).toBe('#8处理编排决策');
    expect(title(10)).toBe('#10授权变更');
    expect(title(11)).toBe('#11确认放置规则');
    expect(title(12)).toBe('#12custom.future_action');

    expect(row(1).textContent).toContain('档位 T0');
    expect(row(1).querySelector('.approval-meta')?.textContent).toContain('系统');
    expect(row(8).textContent).toContain('随行设备（中继） · 设备 phone-7');
    expect(row(8).textContent).toContain('已通过 WebAuthn 验证');
    expect(row(9).textContent).toContain('随行设备（直连） · 设备 tablet-2');
    expect(row(9).textContent).not.toContain('WebAuthn');
    expect(row(12).textContent).toContain('档位 t9');
    expect(row(12).textContent).toContain('mystery');
    expect(within(row(2)).getByText('card-1')).toBeTruthy();
    expect(within(row(2)).getByTitle(HASH(2)).textContent).toBe(`${HASH(2).slice(0, 12)}…`);
    expect(within(row(2)).getByTitle('merge-key-0001')).toBeTruthy();
    expect(row(2).querySelector('time')?.getAttribute('dateTime')).toBe(new Date(1_700_000_002_000).toISOString());

    const chips = (seq: number) => Array.from(row(seq).querySelectorAll('.approval-chip'), (chip) => chip.textContent);
    expect(chips(4)).toEqual(['越界强制合入 · T3', '越界文件 1 个', '合入记录 merge-3']);
    expect(chips(2)).toEqual(['常规合入 · T2', '错误码 CONFIRMATION_REQUIRED']);
    expect(chips(3)).toEqual(['常规合入 · T2', '错误码 SANDBOX_MERGE_STALE']);
    expect(chips(6)).toEqual(['阶段一 · 逻辑丢弃', '含变更前后值']);
    expect(chips(7)).toEqual(['阶段二 · Git 清理', '错误码 PROCESS_EXIT_NONZERO']);
    expect(chips(1)).toEqual(['归档设备 0 台']);

    expect(row(11).querySelector('details')).toBeNull();
    expect(row(8).querySelector('details')).toBeNull();
    expect(within(row(2)).getByLabelText('审批记录详情').textContent).toContain('CONFIRMATION_REQUIRED');
  });

  it('approvalOutcomeView：只有 rejected 的特定错误码会改写徽标', () => {
    expect(approvalOutcomeView({ outcome: 'rejected', detail: { code: 'CONFIRMATION_REQUIRED' } }).label).toBe('待确认');
    expect(approvalOutcomeView({ outcome: 'rejected', detail: { code: 'SANDBOX_MERGE_STALE' } }).label).toBe('状态已过期');
    expect(
      approvalOutcomeView({ outcome: 'rejected', detail: { mergeId: 'm-1', error: 'SANDBOX_MERGE_STALE' } }).label,
    ).toBe('状态已过期');
    expect(approvalOutcomeView({ outcome: 'rejected', detail: null }).label).toBe('已拒绝');
    expect(approvalOutcomeView({ outcome: 'rejected', detail: { code: 'MERGE_CONFLICT' } }).hint).toContain('MERGE_CONFLICT');
    expect(approvalOutcomeView({ outcome: 'succeeded', detail: { code: 'CONFIRMATION_REQUIRED' } }).label).toBe('已通过');
    expect(approvalOutcomeView({ outcome: 'stale', detail: { code: 'SANDBOX_MERGE_STALE' } }).label).toBe('已过期');
  });

  it('F06 R1 m6：结论徽标与档位提示不只放在 title 上——紧随其后的 .sr-only 说明（带 id）经 aria-describedby 关联，文案正确', async () => {
    const data = [
      record(1, {
        action: 'audit_chain_initialized', target_id: 'schema:0007', tier: 't0', channel: 'system',
        actor_kind: 'system', detail: { archived_devices: 0 },
      }),
      record(2, { action: 'merge.apply', target_id: 'card-1', tier: 't2', outcome: 'rejected', detail: { code: 'CONFIRMATION_REQUIRED', detail: null } }),
      record(3, { action: 'merge.apply', target_id: 'card-2', tier: 't3', outcome: 'rejected', detail: { code: 'SANDBOX_MERGE_STALE', detail: null } }),
      record(4, { tier: 't1', outcome: 'replayed' }),
      record(5, { action: 'merge.apply', target_id: 'card-3', tier: 't2', outcome: 'rejected', detail: { code: 'MERGE_CONFLICT' } }),
      record(6, { action: 'custom.future_action', target_id: 'x', tier: 't9', outcome: 'archived', channel: 'mystery' }),
    ];
    fake.ipc.approvalAuditList.mockImplementation(pager(data));
    renderPanel({ initialTab: 'approvals' });
    await waitFor(() => expect(rows()).toHaveLength(data.length));

    const OUTCOME_HINTS: Readonly<Record<number, string>> = {
      1: '审批通过并已执行',
      2: '服务端已签发确认挑战，等待核对摘要后确认；这不是拒绝',
      3: '沙箱产出或目标工作树在确认后发生了变化，按状态过期驳回',
      4: '同一请求再次提交，返回首次结果，没有重复执行',
      5: '请求被拒绝（MERGE_CONFLICT）',
      6: '未登记的审计结果',
    };
    const TIER_HINTS: Readonly<Record<number, string | null>> = {
      1: '档位 T0：只读或系统记录',
      2: '档位 T2：敏感操作，请核对服务端摘要后确认',
      3: '档位 T3：高风险操作，需逐项核对并再次勾选确认',
      4: '档位 T1：常规操作，确认后立即生效',
      5: '档位 T2：敏感操作，请核对服务端摘要后确认',
      6: null, // 未登记的档位没有语义补充：不渲染说明，也不挂 aria-describedby / title
    };

    const ids: string[] = [];
    for (const { seq, entry } of data) {
      const item = row(seq);

      // 结论徽标：说明紧随徽标之后，读屏经 aria-describedby 读到；title 仅保留给指针悬停且与说明同文
      const pill = item.querySelector('.pill-badge') as HTMLElement;
      const outcomeHint = within(item).getByTestId('approval-outcome-hint');
      expect(outcomeHint.classList.contains('sr-only')).toBe(true);
      expect(outcomeHint.id).not.toBe('');
      expect(pill.nextElementSibling).toBe(outcomeHint);
      expect(pill.getAttribute('aria-describedby')).toBe(outcomeHint.id);
      expect(document.getElementById(outcomeHint.id)).toBe(outcomeHint);
      expect(outcomeHint.textContent).toBe(OUTCOME_HINTS[seq]);
      expect(outcomeHint.textContent).toBe(approvalOutcomeView(entry).hint);
      expect(pill.title).toBe(OUTCOME_HINTS[seq]);
      ids.push(outcomeHint.id);

      // 档位提示：已登记档位同样以 .sr-only 说明关联
      const tier = item.querySelector('.approval-tier') as HTMLElement;
      const tierHint = within(item).queryByTestId('approval-tier-hint');
      const expected = TIER_HINTS[seq];
      if (expected === null) {
        expect(tier.textContent).toBe('档位 t9');
        expect(tierHint).toBeNull();
        expect(tier.hasAttribute('aria-describedby')).toBe(false);
        expect(tier.hasAttribute('title')).toBe(false);
        continue;
      }
      if (!tierHint) throw new Error(`#${seq} 缺少档位说明`);
      expect(tierHint.classList.contains('sr-only')).toBe(true);
      expect(tierHint.id).not.toBe('');
      expect(tier.nextElementSibling).toBe(tierHint);
      expect(tier.getAttribute('aria-describedby')).toBe(tierHint.id);
      expect(document.getElementById(tierHint.id)).toBe(tierHint);
      expect(tierHint.textContent).toBe(expected);
      expect(tier.title).toBe(expected);
      ids.push(tierHint.id);
    }
    // 结论与档位说明的 id 互不重复：多条记录之间不会串联到别人的说明
    expect(ids).toHaveLength(data.length * 2 - 1);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('ApprovalAuditSection · 零写操作红线', () => {
  const READ_ONLY_BUTTONS = ['重新校验链', '查询审批记录', '加载更多'];
  const WRITE_WORDS = /批准|同意|拒绝|驳回|删除|移除|修改|编辑|清空|回滚|撤销|丢弃|重置|确认|合入|执行|保存/;

  it('审批区内只有只读查询 / 分页 / 校验控件，没有任何批准、拒绝、删除、修改类控件', async () => {
    const data = Array.from({ length: 25 }, (_, i) =>
      record(i + 1, { outcome: i % 3 ? 'rejected' : 'succeeded', detail: { code: 'CONFIRMATION_REQUIRED' } }),
    );
    fake.ipc.approvalAuditList.mockImplementation(pager(data));
    renderPanel({ initialTab: 'approvals' });
    await waitFor(() => expect(rows()).toHaveLength(20));
    await screen.findByText('链完整');
    const region = approvalsRegion();

    const buttons = Array.from(region.querySelectorAll('button'));
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(READ_ONLY_BUTTONS);
    for (const button of buttons) expect(button.textContent).not.toMatch(WRITE_WORDS);
    // 角色为 button 的元素只多出记录详情的折叠摘要
    for (const control of within(region).getAllByRole('button')) {
      expect([...READ_ONLY_BUTTONS, '记录详情']).toContain(control.textContent?.trim());
    }
    expect(Array.from(region.querySelectorAll('summary'), (summary) => summary.textContent)).toEqual(
      Array.from({ length: 20 }, () => '记录详情'),
    );
    expect(within(region).getAllByRole('textbox')).toEqual([within(region).getByRole('textbox', { name: '设备 ID' })]);
    expect(within(region).getAllByRole('combobox')).toHaveLength(3);
    for (const role of ['checkbox', 'radio', 'switch', 'link', 'menuitem', 'slider'] as const) {
      expect(within(region).queryByRole(role)).toBeNull();
    }
    expect(region.querySelectorAll('textarea, [contenteditable], input:not([type]), input[type]')).toHaveLength(1);

    // 逐一操作全部控件：只会调用两个只读命令
    fireEvent.click(within(region).getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(rows()).toHaveLength(25));
    fireEvent.click(within(region).getByRole('button', { name: '查询审批记录' }));
    fireEvent.click(within(region).getByRole('button', { name: '重新校验链' }));
    await waitFor(() => expect(fake.ipc.approvalAuditVerify).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(fake.ipc.approvalAuditList).toHaveBeenCalledTimes(3));
    expect(fake.ipc.projectWorktreeDiscard).not.toHaveBeenCalled();
    expect(fake.ipc.orchExportBundle).not.toHaveBeenCalled();
  });

  it('源码只引用两个只读审批命令，不出现任何写命令', () => {
    const commands = new Set(Array.from(sectionSource.matchAll(/\bipc\.(\w+)/g), (match) => match[1]));
    expect([...commands].sort()).toEqual(['approvalAuditList', 'approvalAuditVerify']);
    expect(sectionSource).not.toMatch(/\bipc\.\w*(?:Discard|Decide|Merge|Update|Delete|Grant|Confirm|Cancel|Interrupt)\b/);
  });
});
