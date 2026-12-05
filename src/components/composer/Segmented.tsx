/**
 * 分段开关（M2-FE-03）：`role="radiogroup"` + `role="radio"`（FA-15）。
 *
 * - 单选语义：aria-checked 标示当前值；只有一个选项在 Tab 序列中（roving tabindex），←/→/↑/↓ 在可用选项间
 *   移动并立即选中（WAI-ARIA radio group 模式）；输入法组字期间不处理按键（FA-07）。
 * - 置灰：整组 disabled 或单项 disabled 时使用原生 disabled（不可聚焦、不可点击），原因由调用方经
 *   aria-describedby 指向可见说明文字，禁止只靠颜色表达（FA-03）。
 * - 颜色只来自 composer.css 的 token 变量（FA-01）。
 */

import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
  title?: string;
  /** 指向置灰原因等说明文字的元素 id。 */
  describedBy?: string;
  testId?: string;
}

export interface SegmentedProps<T extends string> {
  /** radiogroup 的可访问名称（如「发送方式」）。 */
  label: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
  testId?: string;
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  className,
  testId,
}: SegmentedProps<T>) {
  const groupRef = useRef<HTMLDivElement | null>(null);
  const enabled = disabled ? [] : options.filter((option) => option.disabled !== true);
  const focusValue = enabled.some((option) => option.value === value) ? value : enabled[0]?.value;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
    if ((!forward && !backward) || enabled.length === 0) return;
    event.preventDefault();
    const index = enabled.findIndex((option) => option.value === value);
    const base = index === -1 ? (forward ? -1 : 0) : index;
    const next = enabled[(base + (forward ? 1 : -1) + enabled.length) % enabled.length];
    if (next.value !== value) onChange(next.value);
    const target = Array.from(groupRef.current?.querySelectorAll<HTMLElement>('[role="radio"]') ?? []).find(
      (element) => element.dataset.value === next.value,
    );
    target?.focus();
  };

  return (
    <div
      ref={groupRef}
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      className={['cmp-seg', disabled ? 'is-disabled' : '', className ?? ''].filter(Boolean).join(' ')}
      data-testid={testId}
      onKeyDown={onKeyDown}
    >
      {options.map((option) => {
        const checked = option.value === value;
        const off = disabled || option.disabled === true;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-describedby={option.describedBy}
            disabled={off}
            tabIndex={option.value === focusValue ? 0 : -1}
            title={option.title}
            className={`cmp-seg-opt${checked ? ' is-on' : ''}${off ? ' is-off' : ''}`}
            data-value={option.value}
            data-testid={option.testId}
            onClick={() => {
              if (!off && !checked) onChange(option.value);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
