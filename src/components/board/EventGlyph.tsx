/**
 * 6 种几何事件形状（M2-FE-04 · m2-plan §2.4.3 · prototype EVENT_SHAPES）：
 *   ■ file（圆角方块）· ▲ mcp（三角）· ✦ skill（四角星）· ● tool（圆）· ◆ approval（实心菱形）· ◇ subtask（空心菱形）
 *
 * FA-01：SVG 不带任何颜色属性——填充 / 描边由 board.css 的 `.ev-glyph .ev-shape` 按 currentColor 着色，
 * 颜色来自外层 `.ev-<shape>` 的 `--ev-*` token（缺省回落到既有 --st-* / --r-* / --text-*）。装饰性，读屏名称由锚点提供。
 */

import type { ShapeType } from '../../ipc/types';

function ShapePath({ shape }: { shape: ShapeType }) {
  switch (shape) {
    case 'file':
      return <rect className="ev-shape" x="2" y="2" width="10" height="10" rx="2" />;
    case 'mcp':
      return <path className="ev-shape" d="M7 1.5 13 12.2H1Z" />;
    case 'skill':
      return <path className="ev-shape" d="M7 1l1.8 4.2L13 7l-4.2 1.8L7 13l-1.8-4.2L1 7l4.2-1.8Z" />;
    case 'tool':
      return <circle className="ev-shape" cx="7" cy="7" r="4.6" />;
    case 'approval':
      return <path className="ev-shape" d="M7 1 13 7 7 13 1 7Z" />;
    case 'subtask':
    default:
      return <path className="ev-shape" d="M7 1.8 12.2 7 7 12.2 1.8 7Z" />;
  }
}

export function EventGlyph({ shape, className }: { shape: ShapeType; className?: string }) {
  return (
    <svg
      className={className ? `ev-glyph ${className}` : 'ev-glyph'}
      width="13"
      height="13"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      data-glyph={shape}
    >
      <ShapePath shape={shape} />
    </svg>
  );
}
