/**
 * 主题切换（FE-02 · TopBar 右区）：跟随系统 / 暗色 / 亮色三个图标按钮。
 *
 * 点击 → setThemePreference()：同一帧写 <html data-theme / data-theme-pref> 并写 localStorage 镜像
 * （下一次冷启动首帧即为该主题，FA-04）；persistence.ts 订阅主题变化后以防抖 settings_update 写入 DB。
 * 当前偏好以 aria-pressed 标示；system 偏好下 title 额外说明当前实际生效的主题。
 */

import { Monitor, Moon, Sun, type LucideIcon } from 'lucide-react';
import { Icon } from '../Icon';
import type { ThemePreference } from '../../ipc/types';
import { setThemePreference, useThemeState } from '../../lib/theme';

export const THEME_OPTIONS: ReadonlyArray<{
  value: ThemePreference;
  label: string;
  icon: LucideIcon;
}> = [
  { value: 'system', label: '跟随系统', icon: Monitor },
  { value: 'dark', label: '暗色 · Warm Charcoal', icon: Moon },
  { value: 'light', label: '亮色 · Archival Cotton', icon: Sun },
];

export function ThemeSwitch() {
  const theme = useThemeState();
  return (
    <div className="theme-seg" role="group" aria-label="主题">
      {THEME_OPTIONS.map((option) => {
        const pressed = theme.preference === option.value;
        const title =
          option.value === 'system'
            ? `跟随系统（当前系统为${theme.systemPrefersLight ? '亮色' : '暗色'}）`
            : option.label;
        return (
          <button
            key={option.value}
            type="button"
            className="theme-btn"
            aria-pressed={pressed}
            aria-label={`主题：${option.label}`}
            title={title}
            data-theme-option={option.value}
            onClick={() => setThemePreference(option.value)}
          >
            <Icon icon={option.icon} size="sm" />
          </button>
        );
      })}
    </div>
  );
}
