/**
 * ConfirmGate：通用的内联二次确认（role="alertdialog"）。
 *
 * - 纯前端二次确认：动作 · 对象 · 影响说明 + 「取消 / 确认<动作>」。
 * - 服务端两段式确认：传入 `challenge`（`CONFIRMATION_REQUIRED.detail` 经 readConfirmChallenge 解析）后，
 *   额外展示档位徽标（T1 / T2 / T3）、原因（ConfirmReason 自然中文标题 + 说明）与摘要哈希前缀；
 *   确认后由使用方把 `challenge.gate` 原样回传给后端。T3 档位默认要求再勾选一次核对项。
 *   后端短摘要（`challenge.summary`，通常为英文诊断）不进入中文主视野，只作为原因的悬停提示（title）辅助诊断，
 *   且同样隐藏命令行确认参数。
 * - 确认已失效（`invalidated`）：服务端判定旧票过期或内容已变化时，原挑战摘要标注「已失效」并提示旧确认已作废，
 *   不透出服务端字段名或英文诊断码；是否重新提交完全由用户决定。
 * - `risk` 风险说明插槽渲染在影响说明之下；`children` 用于表单字段（理由、目标选择等）。
 * - 键盘：初始焦点默认落在「取消」（安全默认），可改为确认按钮；Esc 取消（输入法组字期间不响应），
 *   卸载时若焦点仍在本组件内则还给触发元素。
 * - 提交中（busy）：「取消 / 确认」改用 `aria-disabled` + 点击守卫，而不是物理 `disabled`——焦点留在按钮上
 *   （不会掉回 document.body），Esc 仍由本组件拦截（不冒泡关闭外层对话框，busy 期间也不取消），
 *   结束后卸载时焦点可以可靠地还给触发元素。
 */

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Icon } from '../Icon';
import {
  CONFIRM_REASON_COPY,
  CONFIRM_TIER_HINT,
  CONFIRM_TIER_LABEL,
  confirmationCopy,
  digestPreview,
  type ConfirmChallenge,
  type ConfirmTier,
} from './confirmationCopy';

export const T3_ACKNOWLEDGE = '我已逐项核对以上内容，并了解此操作的影响';

export interface ConfirmGateProps {
  /** 动作名（如「丢弃工作树」）；同时组成默认确认按钮文案「确认<动作>」。 */
  action: string;
  /** 操作对象（分支名、任务 ID 等），以等宽字体显示。 */
  target: string;
  /** 影响说明（一句自然中文）。 */
  impact: string;
  /** 服务端签发的确认挑战；缺省表示纯前端二次确认。 */
  challenge?: ConfirmChallenge | null;
  /** 同一服务端原因用于不同行为时，可提供准确的操作说明。 */
  reasonCopy?: { title: string; detail: string };
  /** 没有服务端挑战时展示的已知档位。 */
  tier?: ConfirmTier | null;
  /** 风险说明插槽。 */
  risk?: ReactNode;
  /** 额外核对项文案：提供后必须勾选才能确认（T3 挑战默认启用）。 */
  acknowledge?: string | null;
  /** 危险操作：确认按钮使用危险色。 */
  danger?: boolean;
  children?: ReactNode;
  busy: boolean;
  confirmDisabled?: boolean;
  /** 确认按钮文案（缺省「确认<动作>」）。 */
  confirmLabel?: string;
  /** 取消按钮文案（缺省「取消」）。 */
  cancelLabel?: string;
  /** 打开时的初始焦点（缺省落在取消按钮）。 */
  initialFocus?: 'cancel' | 'confirm';
  /** 额外的类名（布局微调）。 */
  className?: string;
  /**
   * 确认已失效（服务端判定旧票过期或内容已变化）：传入状态标题（如「确认已过期」）。原挑战摘要标注「已失效」，
   * 并提示旧确认已作废；确认按钮的文案与旁注由使用方经 confirmLabel / children 提供。
   */
  invalidated?: string | null;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}

function isImeKey(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export function ConfirmGate({
  action,
  target,
  impact,
  challenge = null,
  reasonCopy,
  tier = null,
  risk,
  acknowledge,
  danger = false,
  children,
  busy,
  confirmDisabled = false,
  confirmLabel,
  cancelLabel = '取消',
  initialFocus = 'cancel',
  className,
  invalidated = null,
  onCancel,
  onConfirm,
}: ConfirmGateProps) {
  const titleId = useId();
  const impactId = useId();
  const reasonId = useId();
  const sending = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const shownTier = challenge?.tier ?? tier;
  const digest = challenge?.gate.digest ?? null;
  const reason = challenge ? (reasonCopy ?? CONFIRM_REASON_COPY[challenge.gate.reason]) : null;
  const ackText = acknowledge === undefined ? (shownTier === 't3' ? T3_ACKNOWLEDGE : null) : acknowledge;
  const [acked, setAcked] = useState(false);

  // 新的服务端挑战（摘要变化）必须重新勾选核对项
  useEffect(() => {
    setAcked(false);
  }, [digest]);

  // 布局阶段执行：卸载清理发生在 DOM 移除之前，此时焦点仍在本组件内，才能可靠地还给触发元素
  useLayoutEffect(() => {
    const trigger = document.activeElement;
    const root = cancelRef.current?.closest('[role="alertdialog"]');
    (initialFocus === 'confirm' && confirmRef.current && !confirmRef.current.disabled ? confirmRef : cancelRef).current?.focus();
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected && root?.contains(document.activeElement)) trigger.focus();
    };
    // 只在打开时决定一次初始焦点
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const blocked = busy || confirmDisabled || (ackText !== null && !acked);

  const confirm = (): void => {
    if (blocked || sending.current) return;
    sending.current = true;
    void onConfirm().finally(() => {
      sending.current = false;
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || isImeKey(event)) return;
    event.preventDefault();
    // 嵌套在对话框中时只关闭本确认，不让外层对话框一并关闭
    event.stopPropagation();
    if (!busy) onCancel();
  };

  const describedBy = reason ? `${impactId} ${reasonId}` : impactId;

  return (
    <div
      className={`confirm-gate${danger ? ' is-danger' : ''}${challenge ? ' has-challenge' : ''}${invalidated ? ' is-invalidated' : ''}${className ? ` ${className}` : ''}`}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={describedBy}
      aria-busy={busy}
      data-tier={shownTier ?? undefined}
      data-reason={challenge?.gate.reason}
      data-invalidated={invalidated ? 'true' : undefined}
      onKeyDown={onKeyDown}
    >
      <div className="confirm-gate-head">
        <span className="confirm-gate-icon" aria-hidden="true">
          <Icon icon={ShieldAlert} size="xs" />
        </span>
        <p className="confirm-gate-title" id={titleId}>
          <strong>{action}</strong>
          <span className="confirm-gate-sep" aria-hidden="true">
            ·
          </span>
          <code className="confirm-gate-target">{confirmationCopy(target)}</code>
        </p>
        {shownTier && (
          <span
            className={`confirm-gate-tier tier-${shownTier}`}
            title={CONFIRM_TIER_HINT[shownTier]}
            aria-label={CONFIRM_TIER_HINT[shownTier]}
            data-testid="confirm-gate-tier"
          >
            {CONFIRM_TIER_LABEL[shownTier]}
          </span>
        )}
      </div>
      <p className="confirm-gate-impact" id={impactId}>
        {impact}
      </p>
      {invalidated && (
        <p className="confirm-gate-invalidated" role="status" data-testid="confirm-gate-invalidated">
          <strong>{invalidated}</strong>
          之前的确认已作废，不会再被使用。
        </p>
      )}
      {challenge && reason && (
        <dl className="confirm-gate-facts" aria-label="服务端确认摘要" data-testid="confirm-gate-facts">
          <div>
            <dt>原因</dt>
            <dd
              id={reasonId}
              title={challenge.summary ? `服务端原文：${confirmationCopy(challenge.summary)}` : undefined}
              data-testid="confirm-gate-reason"
            >
              <span className="confirm-gate-reason">{reason.title}</span>
              {reason.detail}
            </dd>
          </div>
          <div>
            <dt>摘要</dt>
            <dd>
              <code className="confirm-gate-digest" title={challenge.gate.digest} data-testid="confirm-gate-digest">
                {digestPreview(challenge.gate.digest)}
              </code>
              {invalidated && (
                <span className="confirm-gate-void" data-testid="confirm-gate-void">
                  （已失效）
                </span>
              )}
            </dd>
          </div>
        </dl>
      )}
      {risk && (
        <div className="confirm-gate-risk" role="note" data-testid="confirm-gate-risk">
          <Icon icon={ShieldAlert} size="xs" />
          <div className="confirm-gate-risk-body">{risk}</div>
        </div>
      )}
      {children}
      {ackText !== null && (
        <label className="confirm-gate-ack">
          <input type="checkbox" checked={acked} disabled={busy} onChange={(event) => setAcked(event.target.checked)} />
          {ackText}
        </label>
      )}
      <div className="confirm-gate-actions">
        {/* busy 期间用 aria-disabled + 点击守卫（不用物理 disabled）：焦点留在按钮上，Esc 仍被本组件拦截 */}
        <button
          ref={cancelRef}
          type="button"
          className="btn-subtle btn-sm"
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) onCancel();
          }}
        >
          {cancelLabel}
        </button>
        <button
          ref={confirmRef}
          type="button"
          className={`${danger ? 'btn-danger' : 'btn-solid'} btn-sm`}
          disabled={blocked && !busy}
          aria-disabled={busy || undefined}
          onClick={confirm}
        >
          {busy ? '提交中…' : (confirmLabel ?? `确认${action}`)}
        </button>
      </div>
    </div>
  );
}
