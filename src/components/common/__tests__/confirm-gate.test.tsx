/**
 * M0-F02 · ConfirmGate（通用内联二次确认）与服务端确认挑战解析（confirmationCopy）单测：
 * 档位徽标 T1 / T2 / T3、原因、服务端原文短摘要只作悬停提示（不进入中文主视野，且隐藏命令行确认参数）、
 * 摘要预览、风险插槽、T3 核对项、键盘 Esc（输入法组字期间不响应、不冒泡）、初始焦点与关闭后焦点归还、
 * 防重复提交、提交中（busy）按钮 aria-disabled（焦点不掉回 body、Esc 仍被拦截、结束后焦点归还）。
 */

import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmGate, T3_ACKNOWLEDGE, type ConfirmGateProps } from '../ConfirmGate';
import {
  CONFIRM_REASONS,
  CONFIRM_REASON_COPY,
  CONFIRM_TIER_HINT,
  NETWORK_ACCESS_COPY,
  confirmationCopy,
  digestPreview,
  readConfirmChallenge,
  type ConfirmChallenge,
  type ConfirmTier,
} from '../confirmationCopy';

const DIGEST = '0123456789abcdef'.repeat(4);
const OTHER_DIGEST = 'fedcba9876543210'.repeat(4);

/** 后端短摘要通常是英文诊断原文（可能提到命令行确认参数）。 */
const BACKEND_SUMMARY = 'Discard worktree wt-1 --confirm=yes';

function challengeOf(tier: ConfirmTier, digest = DIGEST, summary = BACKEND_SUMMARY): ConfirmChallenge {
  const challenge = readConfirmChallenge({
    code: 'CONFIRMATION_REQUIRED',
    detail: { confirm: { reason: 'discard_worktree', digest }, tier, summary },
  });
  expect(challenge).not.toBeNull();
  return challenge!;
}

function gate(props: Partial<ConfirmGateProps> = {}) {
  const onCancel = vi.fn();
  const onConfirm = vi.fn(() => Promise.resolve());
  const view = render(
    <ConfirmGate
      action="丢弃工作树"
      target="wt-1"
      impact="移除隔离工作树及其中未提交的文件。"
      busy={false}
      onCancel={onCancel}
      onConfirm={onConfirm}
      {...props}
    />,
  );
  const dialog = screen.getByRole('alertdialog', { name: /丢弃工作树.*wt-1/ });
  return { ...view, dialog, onCancel, onConfirm };
}

afterEach(() => {
  cleanup();
});

describe('ConfirmGate · 纯前端二次确认', () => {
  it('展示「动作 · 对象」与影响说明；初始焦点在「取消」；确认按钮防重复提交', () => {
    const { dialog, onConfirm } = gate();
    const describedBy = dialog.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(describedBy)?.textContent).toBe('移除隔离工作树及其中未提交的文件。');
    expect(dialog.getAttribute('data-tier')).toBeNull();
    expect(within(dialog).queryByTestId('confirm-gate-tier')).toBeNull();
    expect(within(dialog).queryByTestId('confirm-gate-facts')).toBeNull();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: '取消' }));
    const confirm = within(dialog).getByRole('button', { name: '确认丢弃工作树' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('Esc 取消且不冒泡到外层对话框；输入法组字期间（isComposing / keyCode 229）不响应', () => {
    const outer = vi.fn();
    const onCancel = vi.fn();
    render(
      <div onKeyDown={outer}>
        <ConfirmGate action="丢弃工作树" target="wt-1" impact="说明" busy={false} onCancel={onCancel} onConfirm={() => Promise.resolve()} />
      </div>,
    );
    const cancel = screen.getByRole('button', { name: '取消' });
    fireEvent.keyDown(cancel, { key: 'Escape', keyCode: 229 });
    fireEvent.keyDown(cancel, { key: 'Escape', isComposing: true });
    expect(onCancel).not.toHaveBeenCalled();
    const bubbled = outer.mock.calls.length;
    fireEvent.keyDown(cancel, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(outer.mock.calls.length).toBe(bubbled);
    fireEvent.keyDown(cancel, { key: 'Enter' });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('busy：按钮 aria-disabled（不用物理 disabled）、显示「提交中…」，点击与 Esc 都不取消；confirmDisabled 时确认不可用', () => {
    const { dialog, onCancel, rerender, onConfirm } = gate({ busy: true });
    expect(dialog.getAttribute('aria-busy')).toBe('true');
    const cancel = within(dialog).getByRole('button', { name: '取消' }) as HTMLButtonElement;
    const submitting = within(dialog).getByRole('button', { name: '提交中…' }) as HTMLButtonElement;
    for (const button of [cancel, submitting]) {
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(button.disabled).toBe(false);
    }
    fireEvent.click(cancel);
    fireEvent.click(submitting);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    rerender(
      <ConfirmGate action="丢弃工作树" target="wt-1" impact="说明" busy={false} confirmDisabled onCancel={onCancel} onConfirm={onConfirm} />,
    );
    const confirm = screen.getByRole('button', { name: '确认丢弃工作树' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(confirm.getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByRole('button', { name: '取消' }).getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('提交中焦点留在确认按钮（不落回 body），Esc 被拦截且不取消；完成后焦点还给触发元素', async () => {
    let finish: () => void = () => undefined;
    const outer = vi.fn();
    const onCancel = vi.fn();
    function Host() {
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(false);
      return (
        <div onKeyDown={outer}>
          <button type="button" onClick={() => setOpen(true)}>
            打开
          </button>
          {open && (
            <ConfirmGate
              action="丢弃工作树"
              target="wt-1"
              impact="说明"
              busy={busy}
              initialFocus="confirm"
              onCancel={() => {
                onCancel();
                setOpen(false);
              }}
              onConfirm={async () => {
                setBusy(true);
                await new Promise<void>((resolve) => {
                  finish = resolve;
                });
                setBusy(false);
                setOpen(false);
              }}
            />
          )}
        </div>
      );
    }
    render(<Host />);
    const trigger = screen.getByRole('button', { name: '打开' });
    trigger.focus();
    fireEvent.click(trigger);
    const confirm = screen.getByRole('button', { name: '确认丢弃工作树' });
    expect(document.activeElement).toBe(confirm);

    fireEvent.click(confirm);
    const submitting = screen.getByRole('button', { name: '提交中…' });
    expect(submitting).toBe(confirm);
    expect(submitting.getAttribute('aria-disabled')).toBe('true');
    expect((submitting as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(submitting);
    expect(document.activeElement).not.toBe(document.body);

    // busy 期间 Esc 仍由确认框拦截：不取消、也不冒泡到外层（外层对话框不会被一并关闭）
    const bubbled = outer.mock.calls.length;
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();
    expect(outer.mock.calls.length).toBe(bubbled);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(document.activeElement).toBe(submitting);

    await act(async () => {
      finish();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('风险插槽以 role="note" 渲染在影响说明之下；危险操作使用危险色按钮', () => {
    const { dialog } = gate({ risk: '旧任务不会被自动取消。', danger: true, confirmLabel: '确认丢弃' });
    const risk = within(dialog).getByTestId('confirm-gate-risk');
    expect(risk.getAttribute('role')).toBe('note');
    expect(risk.textContent).toContain('旧任务不会被自动取消。');
    expect(dialog.className).toContain('is-danger');
    expect(within(dialog).getByRole('button', { name: '确认丢弃' }).className).toContain('btn-danger');
  });

  it('自定义核对项：未勾选前不能确认', () => {
    const { dialog, onConfirm } = gate({ acknowledge: '我已备份' });
    const confirm = within(dialog).getByRole('button', { name: '确认丢弃工作树' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '我已备份' }));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('initialFocus="confirm" 聚焦确认按钮；关闭后焦点还给触发元素', () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            打开
          </button>
          {open && (
            <ConfirmGate
              action="丢弃工作树"
              target="wt-1"
              impact="说明"
              busy={false}
              initialFocus="confirm"
              onCancel={() => setOpen(false)}
              onConfirm={() => Promise.resolve()}
            />
          )}
        </>
      );
    }
    render(<Host />);
    const trigger = screen.getByRole('button', { name: '打开' });
    trigger.focus();
    fireEvent.click(trigger);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '确认丢弃工作树' }));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe('ConfirmGate · 服务端确认挑战（档位 / 原因 / 摘要）', () => {
  it.each(['t1', 't2', 't3'] as const)('%s：档位徽标、中文原因与摘要预览；后端原文只作悬停提示（隐藏命令行参数）', (tier) => {
    const { dialog } = gate({ challenge: challengeOf(tier) });
    expect(dialog.getAttribute('data-tier')).toBe(tier);
    expect(dialog.getAttribute('data-reason')).toBe('discard_worktree');
    expect(dialog.className).toContain('has-challenge');
    const badge = within(dialog).getByTestId('confirm-gate-tier');
    expect(badge.textContent).toBe(tier.toUpperCase());
    expect(badge.getAttribute('aria-label')).toBe(CONFIRM_TIER_HINT[tier]);
    expect(badge.className).toContain(`tier-${tier}`);

    const facts = within(dialog).getByTestId('confirm-gate-facts');
    expect(facts.textContent).toContain(CONFIRM_REASON_COPY.discard_worktree.title);
    expect(facts.textContent).toContain(CONFIRM_REASON_COPY.discard_worktree.detail);
    // m3：后端原文短摘要不进入中文主视野（没有「服务端说明」行），只作为原因的 title 辅助诊断
    expect(within(dialog).queryByTestId('confirm-gate-summary')).toBeNull();
    expect(facts.textContent).not.toContain('服务端说明');
    expect(dialog.textContent).not.toContain('Discard worktree');
    const reasonEl = within(dialog).getByTestId('confirm-gate-reason');
    expect(reasonEl.textContent).toBe(`${CONFIRM_REASON_COPY.discard_worktree.title}${CONFIRM_REASON_COPY.discard_worktree.detail}`);
    expect(reasonEl.getAttribute('title')).toBe('服务端原文：Discard worktree wt-1 [命令行确认参数已隐藏]');
    expect(dialog.textContent).not.toMatch(/--confirm/);
    expect(dialog.outerHTML).not.toMatch(/--confirm/);
    const digest = within(dialog).getByTestId('confirm-gate-digest');
    expect(digest.textContent).toBe('01234567…cdef');
    expect(digest.getAttribute('title')).toBe(DIGEST);
    // 原因同时进入读屏描述
    expect((dialog.getAttribute('aria-describedby') ?? '').split(' ')).toHaveLength(2);

    const ack = within(dialog).queryByRole('checkbox', { name: T3_ACKNOWLEDGE });
    const confirm = within(dialog).getByRole('button', { name: '确认丢弃工作树' }) as HTMLButtonElement;
    if (tier === 't3') {
      expect(ack).not.toBeNull();
      expect(confirm.disabled).toBe(true);
      fireEvent.click(ack!);
      expect(confirm.disabled).toBe(false);
    } else {
      expect(ack).toBeNull();
      expect(confirm.disabled).toBe(false);
    }
  });

  it('T3：服务端换发新摘要后必须重新勾选核对项；acknowledge={null} 可关闭核对项', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn(() => Promise.resolve());
    const props = { action: '丢弃工作树', target: 'wt-1', impact: '说明', busy: false, onCancel, onConfirm };
    const { rerender } = render(<ConfirmGate {...props} challenge={challengeOf('t3')} />);
    fireEvent.click(screen.getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    expect((screen.getByRole('button', { name: '确认丢弃工作树' }) as HTMLButtonElement).disabled).toBe(false);
    rerender(<ConfirmGate {...props} challenge={challengeOf('t3', OTHER_DIGEST)} />);
    expect((screen.getByRole('checkbox', { name: T3_ACKNOWLEDGE }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('button', { name: '确认丢弃工作树' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('confirm-gate-digest').textContent).toBe('fedcba98…3210');
    rerender(<ConfirmGate {...props} challenge={challengeOf('t3')} acknowledge={null} />);
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('没有服务端挑战时可展示已知档位，但不出现原因与摘要', () => {
    const { dialog } = gate({ tier: 't2' });
    expect(within(dialog).getByTestId('confirm-gate-tier').textContent).toBe('T2');
    expect(within(dialog).queryByTestId('confirm-gate-facts')).toBeNull();
  });

  it('挑战没有档位与短摘要时只展示原因与摘要', () => {
    const challenge = readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'sandbox_merge', digest: DIGEST } });
    const { dialog } = gate({ challenge });
    expect(within(dialog).queryByTestId('confirm-gate-tier')).toBeNull();
    expect(within(dialog).queryByTestId('confirm-gate-summary')).toBeNull();
    expect(within(dialog).getByTestId('confirm-gate-reason').getAttribute('title')).toBeNull();
    expect(within(dialog).getByTestId('confirm-gate-facts').textContent).toContain(CONFIRM_REASON_COPY.sandbox_merge.title);
  });
});

describe('confirmationCopy · readConfirmChallenge', () => {
  it('兼容嵌套与扁平两种形状；档位大小写与空白归一，短摘要折叠空白', () => {
    expect(
      readConfirmChallenge({
        code: 'CONFIRMATION_REQUIRED',
        detail: { confirm: { reason: 'policy_change', digest: DIGEST, tier: ' T2 ' }, summary: '  预设\n 变更  ' },
      }),
    ).toEqual({ gate: { reason: 'policy_change', digest: DIGEST }, tier: 't2', summary: '预设 变更' });
    expect(
      readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'remote_redispatch', digest: DIGEST, tier: 't1' } }),
    ).toEqual({ gate: { reason: 'remote_redispatch', digest: DIGEST }, tier: 't1', summary: null });
    expect(
      readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'consent_change', digest: DIGEST, tier: 't9' } })?.tier,
    ).toBeNull();
  });

  it('失败即关闭：错误码、原因、摘要格式或 accept 不符时返回 null', () => {
    const ok = { reason: 'discard_worktree', digest: DIGEST };
    expect(readConfirmChallenge(null)).toBeNull();
    expect(readConfirmChallenge({ code: 'DECISION_STALE', detail: ok })).toBeNull();
    expect(readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED' })).toBeNull();
    expect(readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: [ok] })).toBeNull();
    expect(readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: { ...ok, reason: 'unknown_reason' } })).toBeNull();
    expect(readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: { ...ok, digest: DIGEST.toUpperCase() } })).toBeNull();
    expect(readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: { ...ok, digest: DIGEST.slice(1) } })).toBeNull();
    expect(readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: ok }, 'policy_change')).toBeNull();
    expect(readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: ok }, ['policy_change', 'discard_worktree'])).not.toBeNull();
  });

  it('短摘要超过 240 个码点时截断；摘要预览保留前 8 位与末 4 位', () => {
    const long = '界'.repeat(300);
    const summary = readConfirmChallenge({
      code: 'CONFIRMATION_REQUIRED',
      detail: { reason: 'sandbox_merge', digest: DIGEST, summary: long },
    })?.summary;
    expect(Array.from(summary ?? '')).toHaveLength(241);
    expect(summary?.endsWith('…')).toBe(true);
    expect(digestPreview(DIGEST)).toBe('01234567…cdef');
    expect(digestPreview('abc')).toBe('abc');
  });

  it('19 种确认原因都有自然中文文案；命令行确认参数不会原样回显', () => {
    // 与 bindings/ConfirmReason.ts 中的 19 种确认原因一一对应（V1.2 BE-N5 新增 network_access）。
    const bindings = readFileSync('src/ipc/bindings/ConfirmReason.ts', 'utf8');
    const generated = [...bindings.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
    expect([...CONFIRM_REASONS].sort()).toEqual([...generated].sort());
    expect([...CONFIRM_REASONS].sort()).toEqual([
      'accept_blocking_review', 'accept_unverified', 'budget_override', 'consent_change', 'discard_worktree', 'harvest_findings',
      'legacy_ref_cleanup', 'merge_rollback', 'network_access', 'out_of_scope_merge', 'placement_confirm', 'policy_change',
      'remote_redispatch', 'run_weak_isolation', 'sandbox_merge', 'task_dispatch', 'unsandboxed_write', 'unverified_seat', 'verify_trust',
    ]);
    expect(CONFIRM_REASONS).toHaveLength(19);
    for (const reason of CONFIRM_REASONS) {
      expect(CONFIRM_REASON_COPY[reason].title).not.toBe('');
      expect(CONFIRM_REASON_COPY[reason].detail).not.toMatch(/--confirm|[a-z]+_[a-z]+/);
    }
    expect(confirmationCopy('请补传 --confirm 或 --confirm-new-remote-job=1 后重试')).toBe(
      '请补传 [命令行确认参数已隐藏] 或 [命令行确认参数已隐藏] 后重试',
    );
  });
});

describe('联网授权（network_access · V1.2 BE-N5）文案', () => {
  it('原因文案同时说明 T2 白名单与 T3 完全开放，并点明外发风险与可撤销', () => {
    const copy = CONFIRM_REASON_COPY.network_access;
    expect(copy.title).toBe('授予席位联网权限');
    expect(copy.detail).toContain('T2');
    expect(copy.detail).toContain('T3');
    expect(copy.detail).toMatch(/外部/);
    expect(copy.detail).toMatch(/撤销/);
  });

  it('按档位细分：白名单为 T2（精确主机名），完全开放为 T3（任意公网主机、可能外发凭据）', () => {
    expect(NETWORK_ACCESS_COPY.allowlist.title).toContain('T2');
    expect(NETWORK_ACCESS_COPY.allowlist.detail).toContain('精确主机名');
    expect(NETWORK_ACCESS_COPY.open.title).toContain('T3');
    expect(NETWORK_ACCESS_COPY.open.detail).toContain('任意公网主机');
    expect(NETWORK_ACCESS_COPY.open.detail).toContain('凭据');
    for (const entry of Object.values(NETWORK_ACCESS_COPY)) {
      expect(entry.detail).not.toMatch(/--confirm|[a-z]+_[a-z]+/);
      expect(entry.detail).toMatch(/撤销/);
    }
  });

  it('readConfirmChallenge 接受 network_access 挑战，并可限定只接受该原因', () => {
    const error = { code: 'CONFIRMATION_REQUIRED', detail: { reason: 'network_access', tier: 't3', digest: DIGEST, summary: 'Allow open' } };
    expect(readConfirmChallenge(error, 'network_access')).toEqual({
      gate: { reason: 'network_access', digest: DIGEST }, tier: 't3', summary: 'Allow open',
    });
    expect(readConfirmChallenge(error, 'unverified_seat')).toBeNull();
  });

  it('ConfirmGate 使用档位细分文案；T3 挑战需再勾选核对项才能确认', () => {
    const challenge = readConfirmChallenge(
      { code: 'CONFIRMATION_REQUIRED', detail: { reason: 'network_access', tier: 't3', digest: DIGEST } },
      'network_access',
    );
    const { dialog } = gate({ challenge, reasonCopy: NETWORK_ACCESS_COPY.open });
    expect(within(dialog).getByTestId('confirm-gate-reason').textContent).toContain(NETWORK_ACCESS_COPY.open.title);
    expect(within(dialog).getByTestId('confirm-gate-tier').textContent).toBe('T3');
    const confirmButton = within(dialog).getByRole<HTMLButtonElement>('button', { name: '确认丢弃工作树' });
    expect(confirmButton.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    expect(confirmButton.disabled).toBe(false);
  });
});
