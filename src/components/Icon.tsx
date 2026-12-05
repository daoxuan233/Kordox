/**
 * Icon：Lucide 图标的唯一封装（FE-01 · CP §8.3）。
 *
 * - 尺寸固定三档，与 prototype 的 `svg.ico` / `.ico.sm` / `.ico.xs` 一致：md = 15、sm = 13.5、xs = 11.5（px）。
 *   不接受任意数值尺寸，避免各处图标大小漂移。
 * - 描边默认 1.65（prototype `stroke-width`）；圆角端点与 `fill: none` 由 Lucide 默认提供。
 * - 颜色只继承 currentColor（由外层文字色 token 决定），因此不开放 color / stroke 属性（FA-01）。
 * - 无障碍（FA-15）：传 label → role="img" + aria-label；否则 aria-hidden（装饰性图标；图标按钮须自带 aria-label）。
 */

import type { LucideIcon, LucideProps } from 'lucide-react';

export const ICON_SIZES = { md: 15, sm: 13.5, xs: 11.5 } as const;
export type IconSize = keyof typeof ICON_SIZES;
export const ICON_STROKE_WIDTH = 1.65;

type ManagedProps = 'size' | 'width' | 'height' | 'color' | 'stroke' | 'absoluteStrokeWidth' | 'ref';

export interface IconProps extends Omit<LucideProps, ManagedProps> {
  /** lucide-react 导出的图标组件，如 `Sun`。 */
  icon: LucideIcon;
  /** md = 15px（默认）、sm = 13.5px、xs = 11.5px。 */
  size?: IconSize;
  /** 有语义的独立图标才传：渲染为 role="img" + aria-label。 */
  label?: string;
}

export function Icon({
  icon: Glyph,
  size = 'md',
  strokeWidth = ICON_STROKE_WIDTH,
  label,
  className,
  ...rest
}: IconProps) {
  const classes = className ? `ico ico-${size} ${className}` : `ico ico-${size}`;
  const a11y = label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true };
  return (
    <Glyph
      {...rest}
      {...a11y}
      size={ICON_SIZES[size]}
      strokeWidth={strokeWidth}
      className={classes}
    />
  );
}
