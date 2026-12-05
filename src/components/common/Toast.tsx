/**
 * Toast 视口（FE-02）：渲染 src/state/toast.ts 的全局队列。
 *
 * - 固定在右下角（prototype `.toast`：实体反色卡 + 语气色条）；最新一条最靠近底边。
 * - 无障碍：视口内是常驻的 role="status" / aria-live="polite" 区域（挂载即存在，新增通知可被可靠播报）；
 *   error 语气的条目额外带 role="alert"（立即播报）。关闭按钮带 aria-label。
 * - 计时：每条独立计时；悬停或键盘聚焦时暂停，离开后重新计时；durationMs = 0 为常驻。
 */

import { useCallback, useEffect, useState, type FocusEvent } from 'react';
import { CircleCheck, Info, OctagonAlert, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import { Icon } from '../Icon';
import { useToastStore, type ToastItem, type ToastTone } from '../../state/toast';
import { confirmationCopy } from './confirmationCopy';

const TONE_ICON: Readonly<Record<ToastTone, LucideIcon>> = {
  info: Info,
  success: CircleCheck,
  warn: TriangleAlert,
  error: OctagonAlert,
};

const TONE_LABEL: Readonly<Record<ToastTone, string>> = {
  info: '提示',
  success: '成功',
  warn: '警告',
  error: '错误',
};

interface ToastCardProps {
  item: ToastItem;
  onDismiss: (id: string) => void;
}

function ToastCard({ item, onDismiss }: ToastCardProps) {
  const [paused, setPaused] = useState(false);
  const { id, durationMs, stamp } = item;

  useEffect(() => {
    if (durationMs <= 0 || paused) return undefined;
    const timer = setTimeout(() => onDismiss(id), durationMs);
    return () => clearTimeout(timer);
  }, [id, durationMs, stamp, paused, onDismiss]);

  const handleBlur = (event: FocusEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) setPaused(false);
  };

  const action = item.action;

  return (
    <div
      className={`toast toast-${item.tone}`}
      role={item.tone === 'error' ? 'alert' : undefined}
      data-toast-id={id}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={handleBlur}
    >
      <Icon icon={TONE_ICON[item.tone]} size="sm" className="toast-icon" label={TONE_LABEL[item.tone]} />
      <div className="toast-content">
        <div className="toast-title">
          <span>{item.title}</span>
          {item.code && <code className="toast-code">{item.code}</code>}
        </div>
        {item.message && <div className="toast-msg">{confirmationCopy(item.message)}</div>}
        {action && (
          <button
            type="button"
            className="toast-action"
            onClick={() => {
              action.onClick();
              onDismiss(id);
            }}
          >
            {action.label}
          </button>
        )}
      </div>
      <button
        type="button"
        className="toast-close"
        aria-label={`关闭通知：${item.title}`}
        onClick={() => onDismiss(id)}
      >
        <Icon icon={X} size="sm" />
      </button>
    </div>
  );
}

export function ToastViewport() {
  const toasts = useToastStore((state) => state.toasts);
  const dismissFromStore = useToastStore((state) => state.dismiss);
  const dismiss = useCallback((id: string) => dismissFromStore(id), [dismissFromStore]);

  return (
    <section className="toast-viewport" aria-label="通知">
      <div className="toast-stack" role="status" aria-live="polite" aria-relevant="additions text">
        {toasts.map((item) => (
          <ToastCard key={item.id} item={item} onDismiss={dismiss} />
        ))}
      </div>
    </section>
  );
}
