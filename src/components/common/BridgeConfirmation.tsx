import { useEffect, useId, useRef, type ReactNode } from 'react';
import { confirmationCopy } from './confirmationCopy';

export function BridgeConfirmation({
  action,
  target,
  impact,
  children,
  busy,
  confirmDisabled = false,
  onCancel,
  onConfirm,
}: {
  action: string;
  target: string;
  impact: string;
  children?: ReactNode;
  busy: boolean;
  confirmDisabled?: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const id = useId();
  const descriptionId = useId();
  const sending = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const trigger = document.activeElement;
    const dialog = cancel.current?.closest('[role="alertdialog"]');
    cancel.current?.focus();
    return () => {
      if (trigger instanceof HTMLElement && dialog?.contains(document.activeElement)) trigger.focus();
    };
  }, []);
  return (
    <div
      className="confirm-box"
      role="alertdialog"
      aria-labelledby={id}
      aria-describedby={descriptionId}
      aria-busy={busy}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          if (!busy) onCancel();
        }
      }}
    >
      <p className="bridge-confirm-text" id={id}>
        <strong>{action}</strong>：<code>{confirmationCopy(target)}</code>
      </p>
      <p className="bridge-confirm-text" id={descriptionId}>{impact}</p>
      {children}
      <div className="remedy-row">
        <button
          ref={cancel}
          type="button"
          className="btn-subtle btn-sm"
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className="btn-solid btn-sm"
          disabled={busy || confirmDisabled}
          onClick={() => {
            if (sending.current) return;
            sending.current = true;
            void onConfirm().finally(() => {
              sending.current = false;
            });
          }}
        >
          {busy ? '提交中…' : `确认${action}`}
        </button>
      </div>
    </div>
  );
}
