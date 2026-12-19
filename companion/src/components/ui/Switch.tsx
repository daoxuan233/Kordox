// 开关（role="switch"）：整行按钮即触控区（≥ 44px），状态同时以 aria-checked 与「开 / 关」文字表达。

export interface SwitchProps {
  readonly label: string;
  readonly checked: boolean;
  readonly onToggle: (next: boolean) => void;
  readonly hint?: string;
  readonly disabled?: boolean;
}

export function Switch({ label, checked, onToggle, hint, disabled = false }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      class="switch-row"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onToggle(!checked)}
    >
      <span class="switch-text">
        <span>{label}</span>
        {hint && <span class="muted small">{hint}</span>}
      </span>
      <span class={`switch${checked ? ' is-on' : ''}`} aria-hidden="true">
        {checked ? '开' : '关'}
      </span>
    </button>
  );
}
