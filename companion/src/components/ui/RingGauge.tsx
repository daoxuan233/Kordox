// 环形仪：SVG 描边比例；颜色只经 CSS 类引用 tokens 变量（属性中不写颜色）。

const RADIUS = 24;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function RingGauge({ value, max, label }: { readonly value: number; readonly max: number; readonly label: string }) {
  const ratio = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const percent = Math.round(ratio * 100);
  return (
    <figure class="ring" aria-label={`${label} ${percent}%`}>
      <svg viewBox="0 0 60 60" width="72" height="72" aria-hidden="true">
        <circle class="ring-track" cx="30" cy="30" r={RADIUS} />
        <circle
          class="ring-value"
          cx="30"
          cy="30"
          r={RADIUS}
          stroke-dasharray={CIRCUMFERENCE.toFixed(2)}
          stroke-dashoffset={(CIRCUMFERENCE * (1 - ratio)).toFixed(2)}
          transform="rotate(-90 30 30)"
        />
      </svg>
      <figcaption class="ring-text">{percent}%</figcaption>
    </figure>
  );
}
