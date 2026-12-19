// 单选按钮组（分段控件）：每个选项是独立按钮（≥ 44px），当前项以 aria-pressed 标出并配文字，不只靠颜色区分。

export interface ChoiceOption<T extends string> {
  readonly id: T;
  readonly label: string;
}

export interface ChoiceGroupProps<T extends string> {
  readonly label: string;
  readonly options: readonly ChoiceOption<T>[];
  readonly value: T;
  readonly onSelect: (id: T) => void;
}

export function ChoiceGroup<T extends string>({ label, options, value, onSelect }: ChoiceGroupProps<T>) {
  return (
    <div class="choice-group" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          class="choice"
          aria-pressed={option.id === value}
          onClick={() => onSelect(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
