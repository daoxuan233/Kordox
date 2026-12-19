/**
 * M2-F02 · 审批审计抽屉的手机远程增补（C-48；RQ-9 = A）。
 *
 * - 「动作」筛选下发 ApprovalAuditListReq.action，翻页（beforeSeq）保持同一 action；结果只来自服务端（返回什么就显示什么，
 *   不对已加载记录做前端二次筛选，也没有「仅筛选已加载记录」之类的提示）。
 * - 设备名与「已吊销」只读外层投影 actor_device_name / actor_device_revoked；缺省时回落只显示 entry 中的设备 ID；
 *   投影字段变化不影响基于 entry 的链校验（校验只调用 approval_audit_verify，entry 原样、不被改写）。
 * - detail.path 经 sanitizeValue 展示为 LAN / Tailnet / 中继；webauthn_used 沿用既有展示。
 * - 可交互元素清单不含任何写操作控件；Companion 动作有自然中文标签（审批审计与通用审计）。
 * IPC 经 vi.mock 替换 src/ipc/client。夹具只用 demo-phone-<n>。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalAuditListReq, ApprovalAuditRecord, AuditChainReport } from '../../../ipc/types';
import {
  APPROVAL_ACTION_FILTERS,
  APPROVAL_AUDIT_PAGE_SIZE,
  ApprovalAuditSection,
  approvalActionLabel,
  approvalPath,
} from '../ApprovalAuditSection';
import { AuditReplayPanel } from '../AuditReplayPanel';

const fake = vi.hoisted(() => ({
  ipc: {
    auditLogsQuery: vi.fn(),
    orchExportBundle: vi.fn(),
    projectWorktreeList: vi.fn(),
    projectWorktreeDiscard: vi.fn(),
    approvalAuditList: vi.fn(),
    approvalAuditVerify: vi.fn(),
  },
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn(), open: vi.fn() }));
vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

type Entry = ApprovalAuditRecord['entry'];

const HASH = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
const INTACT: AuditChainReport = { checked: 60, head_seq: 60, head_hash: HASH(60), first_broken_seq: null };

function record(seq: number, entry: Partial<Entry> = {}, outer: Partial<ApprovalAuditRecord> = {}): ApprovalAuditRecord {
  return {
    seq,
    prev_hash: HASH(seq - 1),
    entry_hash: HASH(seq),
    entry: {
      action: 'merge.rollback',
      target_id: `merge-${seq}`,
      tier: 't2',
      actor_kind: 'companion',
      actor_device_id: 'demo-phone-1-id',
      channel: 'companion_relay',
      webauthn_used: true,
      request_id: null,
      outcome: 'succeeded',
      detail: { path: 'relay' },
      occurred_at: 1_700_000_000_000 + seq * 1000,
      ...entry,
    },
    ...outer,
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function region(): HTMLElement {
  return screen.getByRole('region', { name: '审批记录与哈希链' });
}

function rows(): HTMLElement[] {
  return within(screen.getByRole('list', { name: '审批审计记录' })).getAllByRole('listitem');
}

function row(seq: number): HTMLElement {
  const found = rows().find((item) => item.getAttribute('data-seq') === String(seq));
  if (!found) throw new Error(`缺少记录 #${seq}`);
  return found;
}

function requests(): ApprovalAuditListReq[] {
  return fake.ipc.approvalAuditList.mock.calls.map(([req]) => req as ApprovalAuditListReq);
}

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/');
  fake.ipc.auditLogsQuery.mockResolvedValue({ items: [], total: 0 });
  fake.ipc.projectWorktreeList.mockResolvedValue([]);
  fake.ipc.approvalAuditList.mockResolvedValue([]);
  fake.ipc.approvalAuditVerify.mockResolvedValue(INTACT);
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('「动作」筛选：服务端分页前过滤（RQ-9 = A）', () => {
  it('选择动作即下发 action；加载更多（beforeSeq）保持同一 action；结果原样来自服务端，不做前端二次筛选', async () => {
    // 服务端返回什么就显示什么：夹具故意混入一条其它动作的记录，证明前端没有按 action 再筛一遍
    const firstPage = Array.from({ length: APPROVAL_AUDIT_PAGE_SIZE }, (_, i) =>
      record(60 - i, i === 5 ? { action: 'decision.resolve' } : {}),
    );
    const secondPage = [record(30), record(29)];
    fake.ipc.approvalAuditList.mockImplementation(async (req: ApprovalAuditListReq) =>
      req.action === undefined ? [record(99, { action: 'orch.start' })] : req.beforeSeq === undefined ? firstPage : secondPage,
    );
    render(<ApprovalAuditSection />);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(requests()[0]).toEqual({ limit: APPROVAL_AUDIT_PAGE_SIZE });

    const actionFilter = within(region()).getByRole('listbox', { name: '动作' }) as HTMLSelectElement;
    expect(Array.from(actionFilter.options, (option) => option.value)).toEqual(['', ...APPROVAL_ACTION_FILTERS]);
    fireEvent.change(actionFilter, { target: { value: 'merge.rollback' } });
    await waitFor(() => expect(rows()).toHaveLength(APPROVAL_AUDIT_PAGE_SIZE));
    expect(requests().at(-1)).toEqual({ action: 'merge.rollback', limit: APPROVAL_AUDIT_PAGE_SIZE });
    expect(rows().map((item) => item.getAttribute('data-seq'))).toEqual(firstPage.map(({ seq }) => String(seq)));
    expect(within(row(55)).getByText('处理编排决策')).toBeTruthy();

    fireEvent.click(within(region()).getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(rows()).toHaveLength(APPROVAL_AUDIT_PAGE_SIZE + 2));
    expect(requests().at(-1)).toEqual({ action: 'merge.rollback', beforeSeq: 41, limit: APPROVAL_AUDIT_PAGE_SIZE });
    expect(region().textContent).not.toMatch(/仅筛选已加载|已加载记录中筛选/);

    // 与其它筛选叠加：同时下发，分页前由服务端过滤
    fireEvent.change(within(region()).getByRole('combobox', { name: '结果' }), { target: { value: 'rejected' } });
    await waitFor(() =>
      expect(requests().at(-1)).toEqual({ outcome: 'rejected', action: 'merge.rollback', limit: APPROVAL_AUDIT_PAGE_SIZE }),
    );
    fireEvent.change(actionFilter, { target: { value: '' } });
    await waitFor(() => expect(requests().at(-1)).toEqual({ outcome: 'rejected', limit: APPROVAL_AUDIT_PAGE_SIZE }));
  });

  it('Companion 动作有自然中文标签（审批审计）；未登记的动作原样兜底', () => {
    expect(approvalActionLabel('merge.rollback')).toBe('回滚合入');
    expect(approvalActionLabel('budget.override')).toBe('允许超出预算上限');
    expect(approvalActionLabel('companion.admin.pair')).toBe('配对手机');
    expect(approvalActionLabel('companion.admin.revoke_all')).toBe('吊销全部手机');
    expect(approvalActionLabel('companion.self.webauthn_register')).toBe('手机登记通行密钥');
    expect(approvalActionLabel('companion.security.counter_regressed')).toBe('签名计数回退（已自动吊销）');
    for (const action of APPROVAL_ACTION_FILTERS) expect(approvalActionLabel(action)).toMatch(/\p{Script=Han}/u);
    expect(approvalActionLabel('future.action')).toBe('future.action');
  });

  it('通用审计中出现的 Companion 动作（回滚合入）显示中文标签', async () => {
    fake.ipc.auditLogsQuery.mockResolvedValue({
      items: [
        { id: 'a-1', at: 1_700_000_000_000, actor: 'companion', action: 'merge.rollback', subjectType: 'sandbox_merge', subjectId: 'merge-1', payload: null },
      ],
      total: 1,
    });
    render(<AuditReplayPanel projectId="p-1" runId="run-1" />);
    expect(await screen.findByText('回滚合入')).toBeTruthy();
    expect(screen.queryByText('merge.rollback')).toBeNull();
  });
});

describe('设备名与「已吊销」：外层展示投影（不参与哈希链）', () => {
  it('有投影 → 显示设备名并附「已吊销」；无投影 → 回落只显示设备 ID；entry 原样不被改写', async () => {
    const data = deepFreeze([
      record(3, {}, { actor_device_name: 'demo-phone-1', actor_device_revoked: true }),
      record(2, { actor_device_id: 'demo-phone-2-id' }, { actor_device_name: 'demo-phone-2', actor_device_revoked: false }),
      record(1, { actor_device_id: 'demo-phone-3-id' }),
    ]);
    fake.ipc.approvalAuditList.mockResolvedValue(data);
    render(<ApprovalAuditSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));

    const revoked = row(3);
    expect(revoked.textContent).toContain('随行设备（中继） · 设备 demo-phone-1');
    expect(revoked.textContent).not.toContain('demo-phone-1-id');
    expect(within(revoked).getByTestId('approval-device-revoked').textContent).toBe('已吊销');
    expect(within(revoked).getByTitle('设备 ID demo-phone-1-id')).toBeTruthy();

    expect(row(2).textContent).toContain('设备 demo-phone-2');
    expect(within(row(2)).queryByTestId('approval-device-revoked')).toBeNull();

    // 缺省投影：只显示 entry 中的设备 ID
    expect(row(1).textContent).toContain('设备 demo-phone-3-id');
    expect(within(row(1)).queryByTestId('approval-device-revoked')).toBeNull();
    // 记录哈希只取 entry_hash，entry 与投影字段都原样保留（夹具已深度冻结，任何改写都会抛错）
    expect(row(1).textContent).toContain(`记录哈希 ${HASH(1).slice(0, 12)}…`);
    expect(data[0].entry.actor_device_id).toBe('demo-phone-1-id');
  });

  it('投影字段变化不影响链校验：校验只调用 approval_audit_verify（不传记录），结果徽章一致', async () => {
    const base = record(7);
    for (const outer of [{}, { actor_device_name: 'demo-phone-1', actor_device_revoked: true }, { actor_device_name: 'demo-phone-9' }]) {
      fake.ipc.approvalAuditVerify.mockClear();
      fake.ipc.approvalAuditList.mockResolvedValue([deepFreeze({ ...base, ...outer })]);
      const { unmount } = render(<ApprovalAuditSection />);
      expect(await screen.findByText('链完整')).toBeTruthy();
      expect(fake.ipc.approvalAuditVerify).toHaveBeenCalledTimes(1);
      expect(fake.ipc.approvalAuditVerify).toHaveBeenCalledWith();
      await waitFor(() => expect(rows()).toHaveLength(1));
      expect(row(7).textContent).toContain(`记录哈希 ${HASH(7).slice(0, 12)}…`);
      unmount();
    }
  });
});

describe('连接路径与 WebAuthn', () => {
  it('detail.path 经 sanitizeValue 展示为 LAN / Tailnet / 中继；webauthn_used 沿用既有展示', async () => {
    fake.ipc.approvalAuditList.mockResolvedValue([
      record(3, { detail: { path: 'relay' } }),
      record(2, { detail: { path: 'lan' }, webauthn_used: false }),
      record(1, { detail: { path: 'tailnet' }, channel: 'companion_direct' }),
    ]);
    render(<ApprovalAuditSection />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(row(3).textContent).toContain('· 经 中继');
    expect(row(3).textContent).toContain('已通过 WebAuthn 验证');
    expect(row(2).textContent).toContain('· 经 LAN');
    expect(row(2).textContent).not.toContain('已通过 WebAuthn 验证');
    expect(row(1).textContent).toContain('随行设备（直连） · 设备 demo-phone-1-id · 经 Tailnet');
  });

  it('approvalPath：没有 path 或非字符串时为 null；未登记的值经 sanitizeValue 原样展示', () => {
    expect(approvalPath({ detail: {} })).toBeNull();
    expect(approvalPath({ detail: { path: 7 } })).toBeNull();
    expect(approvalPath({ detail: null })).toBeNull();
    expect(approvalPath({ detail: { path: 'relay' } })).toBe('中继');
    expect(approvalPath({ detail: { path: 'satellite' } })).toBe('satellite');
  });
});

describe('零写操作红线（含新增的动作筛选）', () => {
  it('审批区可交互元素只有查询 / 分页 / 校验与五个筛选控件，没有任何写操作控件', async () => {
    fake.ipc.approvalAuditList.mockResolvedValue(Array.from({ length: APPROVAL_AUDIT_PAGE_SIZE }, (_, i) => record(40 - i)));
    render(<ApprovalAuditSection />);
    await waitFor(() => expect(rows()).toHaveLength(APPROVAL_AUDIT_PAGE_SIZE));
    await screen.findByText('链完整');
    const scope = region();
    expect(Array.from(scope.querySelectorAll('button'), (button) => button.textContent?.trim())).toEqual(['重新校验链', '查询审批记录', '加载更多']);
    expect(within(scope).getAllByRole('combobox').map((control) => control.closest('label')?.firstChild?.textContent?.trim())).toEqual([
      '来源渠道',
      '档位',
      '结果',
    ]);
    expect(within(scope).getAllByRole('listbox')).toEqual([within(scope).getByRole('listbox', { name: '动作' })]);
    expect(within(scope).getAllByRole('textbox')).toEqual([within(scope).getByRole('textbox', { name: '设备 ID' })]);
    for (const role of ['checkbox', 'radio', 'switch', 'link', 'menuitem', 'slider'] as const) {
      expect(within(scope).queryByRole(role)).toBeNull();
    }
    // 「已吊销」等展示徽章都不是可交互元素
    expect(scope.querySelectorAll('[data-testid="approval-device-revoked"] button, [data-testid="approval-device-revoked"][tabindex]')).toHaveLength(0);
    expect(fake.ipc.projectWorktreeDiscard).not.toHaveBeenCalled();
  });
});
