// M3 收件箱主题徽标与状态说明：形状符号 + 文字成对出现（不只靠颜色区分），色调只引用 tokens.css 的颜色变量；
// 尚未收到事件的卡片（只有 inbox.list 快照）不显示主题徽标。

import type { InboxTheme } from '../../app/themes';

function hidden(theme: InboxTheme): boolean {
  return theme.kind === null && theme.readOnlyReason === null;
}

export function ThemeBadge({ theme }: { readonly theme: InboxTheme }) {
  if (hidden(theme)) return null;
  return (
    <span class={`pill theme theme-${theme.tone}`} data-theme={theme.kind ?? 'unknown'}>
      <span class="theme-glyph" aria-hidden="true">
        {theme.glyph}
      </span>
      {theme.label}
    </span>
  );
}

/** 主题徽标 + 状态说明（模型切换、验证结果、预算用量、设备授权……），窄屏下自动换行。 */
export function ThemeLine({ theme }: { readonly theme: InboxTheme }) {
  if (hidden(theme)) return null;
  return (
    <p class="theme-line" data-theme-line={theme.kind ?? 'unknown'}>
      <ThemeBadge theme={theme} />
      {theme.notice !== null && <span class="theme-notice small">{theme.notice}</span>}
    </p>
  );
}
