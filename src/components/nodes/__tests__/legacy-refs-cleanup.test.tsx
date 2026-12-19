/**
 * M1-F02 · UD-10 历史遗留隔离引用两步清理（IsoRefsTab · LegacyRefsCleanup）。
 *
 * - 纯函数：只有 cleanable 且读到合法当前 SHA 的条目可勾选；targets 只含逐条勾选的 `{ id, expectedSha }`，
 *   勾选键包含 SHA（重新预览后 SHA 变化即失效），最多 128 条；不可清理原因的自然中文。
 * - 交互：打开页面不调用任何遗留引用命令；① 点击预览才调用 legacy_refs_preview({ projectId })；
 *   ② 勾选后「删除所选遗留引用…」先不带 confirm 请求，取得 legacy_ref_cleanup 挑战后由 ConfirmGate 展示原因与摘要，
 *   用户确认后把门票原样作为 confirm 回传；取消 / 非本原因的挑战一律不回传门票；完成后展示结果并重新预览。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录，G0）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegacyRefPreview, Project } from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { IsoRefsTab } from '../IsoRefsTab';
import {
  LEGACY_REFS_MAX_TARGETS,
  LegacyRefsCleanup,
  buildLegacyRefTargets,
  canSelectLegacyRef,
  legacyBlockedLabel,
  legacyRefKey,
} from '../LegacyRefsCleanup';

const { ipc } = vi.hoisted(() => ({
  ipc: {
    legacyRefsPreview: vi.fn(),
    legacyRefsCleanup: vi.fn(),
    remoteIsoGc: vi.fn(),
    remoteJobDiscard: vi.fn(),
    remoteJobCancel: vi.fn(),
  },
}));
vi.mock('../../../ipc/client', () => ({ ipc }));

vi.setConfig({ testTimeout: 15_000 });

/** 运行时数据中的历史命名空间前缀（源码不写死旧命名空间字面量）。 */
const NS = 'refs/heads/legacy-ns/';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const DIGEST = 'd4'.repeat(32);

const project = (id: string): Project => ({
  id,
  remoteProjectId: null,
  name: `项目 ${id}`,
  rootPath: 'D:\\fixture',
  sortOrder: 0,
  createdAt: 1,
  uiCollapsed: false,
});

function row(patch: Partial<LegacyRefPreview> & Pick<LegacyRefPreview, 'id'>): LegacyRefPreview {
  return {
    projectId: 'p1',
    state: 'released',
    origin: 'recorded',
    baseSha: SHA_A,
    currentSha: SHA_A,
    createdAt: 1,
    mergedIntoHead: true,
    cleanable: true,
    blockedReason: null,
    ...patch,
  };
}

const CLEANABLE = row({ id: `${NS}sp-1` });
const UNMERGED = row({ id: `${NS}sp-2`, currentSha: SHA_B, mergedIntoHead: false, origin: 'legacy_inventory', state: null });
const ACTIVE = row({ id: `${NS}sp-3`, cleanable: false, blockedReason: 'span_active' });
const CLEANED = row({ id: `${NS}sp-4`, currentSha: null, cleanable: false, blockedReason: 'already_cleaned', state: 'gc_deleted' });

const challenge = (reason = 'legacy_ref_cleanup') => ({
  code: 'CONFIRMATION_REQUIRED',
  message: 'Confirm deletion of the selected legacy Git refs',
  retryable: false,
  detail: { reason, tier: 't2', summary: 'Confirm deletion of the selected legacy Git refs', digest: DIGEST },
});

beforeEach(() => {
  vi.resetAllMocks();
  resetAliasesStore();
  resetWorkspaceStore();
  useWorkspaceStore.setState({ projects: [project('p1'), project('p2')], activeProjectId: 'p1' });
});

afterEach(() => {
  cleanup();
  resetWorkspaceStore();
});

/* ───────────────────────── 纯函数 ───────────────────────── */

describe('LegacyRefsCleanup · 纯函数', () => {
  it('只有可清理且读到合法 SHA 的条目可勾选', () => {
    expect(canSelectLegacyRef(CLEANABLE)).toBe(true);
    expect(canSelectLegacyRef(UNMERGED)).toBe(true);
    expect(canSelectLegacyRef(ACTIVE)).toBe(false);
    expect(canSelectLegacyRef(CLEANED)).toBe(false);
    expect(canSelectLegacyRef(row({ id: `${NS}x`, currentSha: 'not-a-sha' }))).toBe(false);
    expect(canSelectLegacyRef(row({ id: `${NS}x`, currentSha: 'A'.repeat(40) }))).toBe(false);
  });

  it('targets 只含逐条勾选的可清理条目（按预览顺序、去重、含 SHA 的勾选键、最多 128 条）', () => {
    const rows = [CLEANABLE, UNMERGED, ACTIVE, CLEANED];
    const all = new Set(rows.map(legacyRefKey));
    expect(buildLegacyRefTargets(rows, all)).toEqual([
      { id: CLEANABLE.id, expectedSha: SHA_A },
      { id: UNMERGED.id, expectedSha: SHA_B },
    ]);
    expect(buildLegacyRefTargets(rows, new Set([legacyRefKey(UNMERGED)]))).toEqual([{ id: UNMERGED.id, expectedSha: SHA_B }]);
    expect(buildLegacyRefTargets(rows, new Set())).toEqual([]);
    // SHA 变化后旧勾选失效
    const moved = { ...CLEANABLE, currentSha: SHA_B };
    expect(buildLegacyRefTargets([moved], new Set([legacyRefKey(CLEANABLE)]))).toEqual([]);
    // 上限
    const many = Array.from({ length: LEGACY_REFS_MAX_TARGETS + 5 }, (_, i) => row({ id: `${NS}m-${i}` }));
    expect(buildLegacyRefTargets(many, new Set(many.map(legacyRefKey)))).toHaveLength(LEGACY_REFS_MAX_TARGETS);
  });

  it('不可清理原因：已知原因给出中文，未知原因原样显示，空值为 null', () => {
    expect(legacyBlockedLabel('span_active')).toBe('所属任务仍在运行');
    expect(legacyBlockedLabel('checked_out')).toBe('已被工作区检出');
    expect(legacyBlockedLabel('future_reason')).toBe('future_reason');
    expect(legacyBlockedLabel(null)).toBeNull();
    expect(legacyBlockedLabel(' ')).toBeNull();
  });
});

/* ───────────────────────── 交互 ───────────────────────── */

async function previewRows(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: /预览历史遗留引用/ }));
  return screen.findByRole('table', { name: '历史遗留引用预览' });
}

function deleteButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: /删除所选遗留引用/ }) as HTMLButtonElement;
}

describe('LegacyRefsCleanup · UD-10 两步清理', () => {
  it('打开时不调用遗留引用命令；预览只读；勾选 → 挑战 → ConfirmGate 确认后携带 legacy_ref_cleanup 门票删除', async () => {
    ipc.legacyRefsPreview
      .mockResolvedValueOnce([CLEANABLE, UNMERGED, ACTIVE, CLEANED])
      .mockResolvedValueOnce([{ ...CLEANABLE, currentSha: null, cleanable: false, blockedReason: 'already_cleaned' }, UNMERGED, ACTIVE, CLEANED]);
    ipc.legacyRefsCleanup.mockRejectedValueOnce(challenge()).mockResolvedValueOnce({ deleted: [CLEANABLE.id], skipped: [] });

    render(<LegacyRefsCleanup />);
    expect(ipc.legacyRefsPreview).not.toHaveBeenCalled();
    expect(ipc.legacyRefsCleanup).not.toHaveBeenCalled();

    const table = await previewRows();
    expect(ipc.legacyRefsPreview).toHaveBeenCalledExactlyOnceWith({ projectId: 'p1' });
    const box = (id: string) => within(table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${id}` }) as HTMLInputElement;
    expect(box(CLEANABLE.id).disabled).toBe(false);
    expect(box(UNMERGED.id).disabled).toBe(false);
    expect(box(ACTIVE.id).disabled).toBe(true);
    expect(box(CLEANED.id).disabled).toBe(true);
    expect(table.querySelector(`[data-legacy-ref="${ACTIVE.id}"]`)?.textContent).toContain('所属任务仍在运行');
    expect(table.querySelector(`[data-legacy-ref="${CLEANED.id}"]`)?.textContent).toContain('未读取');
    expect(table.querySelector(`[data-legacy-ref="${UNMERGED.id}"]`)?.textContent).toContain('未并入 HEAD');

    // 未勾选时不能删除；未勾选的条目绝不提交
    expect(deleteButton().disabled).toBe(true);
    fireEvent.click(box(CLEANABLE.id));
    expect(deleteButton().textContent).toContain('（1）');
    fireEvent.click(deleteButton());

    // ① 先不带 confirm 取得服务端挑战
    await waitFor(() => expect(ipc.legacyRefsCleanup).toHaveBeenCalledTimes(1));
    expect(ipc.legacyRefsCleanup.mock.calls[0][0]).toEqual({
      projectId: 'p1',
      targets: [{ id: CLEANABLE.id, expectedSha: SHA_A }],
    });
    const gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    expect(gate.getAttribute('data-reason')).toBe('legacy_ref_cleanup');
    expect(within(gate).getByTestId('confirm-gate-reason').textContent).toContain('清理遗留隔离引用');
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST);
    expect(within(gate).getByRole('list', { name: '将删除的历史遗留引用' }).textContent).toContain(CLEANABLE.id);
    expect(within(gate).getByRole('list', { name: '将删除的历史遗留引用' }).textContent).not.toContain(UNMERGED.id);
    // 确认面板打开期间锁定勾选与再次预览
    expect(box(UNMERGED.id).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /重新预览/ }) as HTMLButtonElement).disabled).toBe(true);

    // ② 用户确认后原样回传门票
    fireEvent.click(within(gate).getByRole('button', { name: '确认删除 1 个遗留引用' }));
    await waitFor(() => expect(ipc.legacyRefsCleanup).toHaveBeenCalledTimes(2));
    expect(ipc.legacyRefsCleanup.mock.calls[1][0]).toEqual({
      projectId: 'p1',
      targets: [{ id: CLEANABLE.id, expectedSha: SHA_A }],
      confirm: { reason: 'legacy_ref_cleanup', digest: DIGEST },
    });
    const result = await screen.findByRole('group', { name: '历史遗留引用清理结果' });
    expect(result.textContent).toContain('已删除 1 个');
    expect(within(result).getByRole('list', { name: '已删除的历史遗留引用' }).textContent).toContain(CLEANABLE.id);
    // 完成后自动重新预览，确认面板关闭
    await waitFor(() => expect(ipc.legacyRefsPreview).toHaveBeenCalledTimes(2));
    expect(ipc.legacyRefsPreview).toHaveBeenLastCalledWith({ projectId: 'p1' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() =>
      expect((within(screen.getByRole('table', { name: '历史遗留引用预览' })).getByRole('checkbox', {
        name: `选择删除历史遗留引用 ${CLEANABLE.id}`,
      }) as HTMLInputElement).disabled).toBe(true),
    );
  });

  it('取消确认：不回传门票、不删除；挑战原因不符时只展示错误，确认按钮保持禁用', async () => {
    ipc.legacyRefsPreview.mockResolvedValue([CLEANABLE]);
    ipc.legacyRefsCleanup.mockRejectedValueOnce(challenge()).mockRejectedValueOnce(challenge('placement_confirm'));

    render(<LegacyRefsCleanup />);
    const table = await previewRows();
    fireEvent.click(within(table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${CLEANABLE.id}` }));
    fireEvent.click(deleteButton());
    let gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gate.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));
    fireEvent.click(within(gate).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(ipc.legacyRefsCleanup).toHaveBeenCalledTimes(1);

    // 再次发起：后端返回其他原因的挑战 → 不接受，不回传
    fireEvent.click(deleteButton());
    gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await within(gate).findByText('CONFIRMATION_REQUIRED');
    expect(gate.getAttribute('data-reason')).toBeNull();
    expect((within(gate).getByRole('button', { name: '确认删除 1 个遗留引用' }) as HTMLButtonElement).disabled).toBe(true);
    expect(ipc.legacyRefsCleanup).toHaveBeenCalledTimes(2);
    for (const [req] of ipc.legacyRefsCleanup.mock.calls) expect(req).not.toHaveProperty('confirm');
  });

  it('预览失败清空旧表并显示错误卡；切换项目清空旧预览，按新项目预览；确认中外部切换项目作废挑战且 DECISION_STALE 禁重提交', async () => {
    ipc.legacyRefsPreview
      .mockResolvedValueOnce([CLEANABLE])
      .mockRejectedValueOnce({ code: 'NOT_FOUND', message: 'Project not found', retryable: false })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row({ id: `${NS}p2`, projectId: 'p2' })]);

    render(<LegacyRefsCleanup />);
    // 先加载旧预览，再重新预览失败 → 不得残留可勾选的旧表格
    await previewRows();
    fireEvent.click(screen.getByRole('button', { name: /重新预览/ }));
    const card = await screen.findByRole('alert');
    expect(card.getAttribute('data-error-code')).toBe('NOT_FOUND');
    expect(screen.queryByRole('table', { name: '历史遗留引用预览' })).toBeNull();

    fireEvent.click(within(card).getByRole('button', { name: /重新预览/ }));
    expect(await screen.findByText('该项目没有历史遗留引用。')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: /项目/ }), { target: { value: 'p2' } });
    expect(screen.queryByText('该项目没有历史遗留引用。')).toBeNull();
    const table = await previewRows();
    expect(ipc.legacyRefsPreview).toHaveBeenLastCalledWith({ projectId: 'p2' });
    expect(within(table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}p2` })).toBeTruthy();
  });

  it('MAJOR-1 回归：外部切换 activeProjectId（含先显式下拉选 P2 后外部切到 P3）立即作废待确认弹窗；DECISION_STALE 后禁止再次提交旧门票', async () => {
    const staleErr = { code: 'DECISION_STALE', message: 'stale ref', retryable: false };
    useWorkspaceStore.setState({ projects: [project('p1'), project('p2'), project('p3')], activeProjectId: 'p1' });
    ipc.legacyRefsPreview.mockResolvedValue([CLEANABLE]);
    ipc.legacyRefsCleanup
      .mockRejectedValueOnce(challenge())
      .mockRejectedValueOnce(challenge())
      .mockRejectedValueOnce(challenge())
      .mockRejectedValueOnce(staleErr);

    render(<LegacyRefsCleanup />);
    const table = await previewRows();
    fireEvent.click(within(table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${CLEANABLE.id}` }));
    fireEvent.click(deleteButton());
    let gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gate.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));

    // ① 外部 store 切换活动项目 → 立即关闭 P1 确认框，绝不向 P2 发送 P1 目标
    useWorkspaceStore.setState({ activeProjectId: 'p2' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(ipc.legacyRefsCleanup).toHaveBeenCalledTimes(1);

    // ② 先显式在下拉框选中 P2 并取得挑战，再由外部 store 把 activeProjectId 切到 P3 → P2 旧表与确认弹窗也必须作废
    fireEvent.change(screen.getByRole('combobox', { name: /项目/ }), { target: { value: 'p2' } });
    ipc.legacyRefsPreview.mockResolvedValueOnce([row({ id: `${NS}p2`, projectId: 'p2' })]);
    const explicitP2Table = await previewRows();
    fireEvent.click(within(explicitP2Table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}p2` }));
    fireEvent.click(deleteButton());
    gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gate.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));
    useWorkspaceStore.setState({ activeProjectId: 'p3' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('table', { name: '历史遗留引用预览' })).toBeNull();
    expect(ipc.legacyRefsCleanup).toHaveBeenCalledTimes(2);

    // ③ 重新预览并取挑战，提交时后端返回 DECISION_STALE → 禁用确认按钮且清掉旧表
    ipc.legacyRefsPreview.mockResolvedValueOnce([row({ id: `${NS}p2`, projectId: 'p2' })]);
    const p2Table = await previewRows();
    fireEvent.click(within(p2Table).getByRole('checkbox', { name: `选择删除历史遗留引用 ${NS}p2` }));
    fireEvent.click(deleteButton());
    gate = await screen.findByRole('alertdialog', { name: /删除历史遗留引用/ });
    await waitFor(() => expect(gate.getAttribute('data-reason')).toBe('legacy_ref_cleanup'));
    fireEvent.click(within(gate).getByRole('button', { name: '确认删除 1 个遗留引用' }));
    await within(gate).findByText('DECISION_STALE');
    expect((within(gate).getByRole('button', { name: '确认删除 1 个遗留引用' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('table', { name: '历史遗留引用预览' })).toBeNull();
    expect(ipc.legacyRefsCleanup).toHaveBeenCalledTimes(4);
  });

  it('没有已登记项目时不提供预览', () => {
    useWorkspaceStore.setState({ projects: [], activeProjectId: null });
    render(<LegacyRefsCleanup />);
    expect(screen.getByText('没有已登记的项目。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /预览历史遗留引用/ })).toBeNull();
  });

  it('IsoRefsTab 页尾接入遗留引用清理区；打开页面只盘点隔离引用，不预览遗留引用', async () => {
    ipc.remoteIsoGc.mockResolvedValue({ scannedProjects: 1, deleted: [], kept: [], legacy: [], errors: [] });
    const { container } = render(<IsoRefsTab />);
    await waitFor(() => expect(ipc.remoteIsoGc).toHaveBeenCalledTimes(1));
    const section = container.querySelector<HTMLElement>('[data-legacy-refs="true"]');
    expect(section).toBeTruthy();
    expect(within(section!).getByRole('heading', { name: /历史遗留引用清理/ })).toBeTruthy();
    expect(ipc.legacyRefsPreview).not.toHaveBeenCalled();
    expect(ipc.legacyRefsCleanup).not.toHaveBeenCalled();
    // 界面文案不出现命令名
    expect(section!.textContent).not.toMatch(/legacy_refs|legacy_ref_cleanup/);
  });
});
