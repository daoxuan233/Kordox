/**
 * 壳层状态持久化（FE-02 · FE-06）：订阅 UI store 与主题控制器，把变化同步到 URL / localStorage 镜像 / DB 设置。
 *
 *   | 变化                 | URL                         | localStorage 镜像 | settings_update（防抖） |
 *   |----------------------|-----------------------------|-------------------|-------------------------|
 *   | 视图（用户切换）     | `?stage=` 总是同步          | —                 | —（Settings 无该字段）   |
 *   | 侧栏（用户操作）     | `?sidebar=` 仅当 URL 已带   | 写                | `{ sidebarCollapsed }`  |
 *   | 侧栏（与 DB 对齐）   | `?sidebar=` 仅当 URL 已带   | 写（回写镜像）    | —                       |
 *   | 抽屉开合             | `?drawer=` 仅当 URL 已带    | —                 | —                       |
 *   | 抽屉宽度（用户调宽） | —                           | 写（松手后）      | `{ drawerWidth }`       |
 *   | 抽屉宽度（与 DB 对齐）| —                          | 写（回写镜像）    | —                       |
 *   | 主题（用户切换）     | `?theme=` 仅当 URL 已带     | theme.ts 已写     | `{ theme }`             |
 *
 * 只有用户的显式操作会写 DB；URL 覆盖、缺省值与 DB 对齐本身都不会触发 settings_update（避免回环）。
 * 抽屉宽度在拖拽过程中（drawerResizing = true）只更新界面，松手后才落盘一次；与上次落盘值相同则跳过。
 */

import { getThemeState, subscribeTheme } from '../lib/theme';
import type { SettingsSync } from './settingsSync';
import {
  useUiStore,
  writeStoredDeveloperMode,
  writeStoredDrawerWidth,
  writeStoredSidebar,
  type UiSnapshot,
} from './ui';
import {
  DRAWER_PARAM,
  SIDEBAR_PARAM,
  THEME_PARAM,
  syncPresentSearchParam,
  syncStageParam,
} from './url';

export interface PersistenceDeps {
  sync: SettingsSync;
  /** 缺省使用 window.localStorage。 */
  storage?: Parameters<typeof writeStoredSidebar>[1];
}

function drawerParamValue(drawer: UiSnapshot['drawer']): string | null {
  if (drawer === null) return 'closed';
  return drawer === 'artifact' || drawer === 'files' || drawer === 'audit' ? drawer : null;
}

/** 开始同步；返回停止函数（不会 flush，调用方按需 sync.dispose()）。 */
export function startUiPersistence(deps: PersistenceDeps): () => void {
  const { sync } = deps;
  /** 最近一次已落盘（镜像 / DB）或启动时既有的抽屉宽度。 */
  let persistedWidth = useUiStore.getState().drawerWidth;

  const stopUi = useUiStore.subscribe((state, prev) => {
    if (state.view !== prev.view) syncStageParam(state.view);

    if (state.sidebarCollapsed !== prev.sidebarCollapsed) {
      syncPresentSearchParam(SIDEBAR_PARAM, state.sidebarCollapsed ? 'collapsed' : 'open');
      if (state.sidebarSource === 'user' || state.sidebarSource === 'settings') {
        writeStoredSidebar(state.sidebarCollapsed, deps.storage);
      }
      if (state.sidebarSource === 'user') {
        sync.schedule({ sidebarCollapsed: state.sidebarCollapsed });
      }
    }

    // V1.1 M0：开发者模式只写本地镜像（不进 URL、不写 DB）
    if (state.developerMode !== prev.developerMode) {
      writeStoredDeveloperMode(state.developerMode, deps.storage);
    }

    if (state.drawer !== prev.drawer) {
      const value = drawerParamValue(state.drawer);
      if (value !== null) syncPresentSearchParam(DRAWER_PARAM, value);
    }

    // FE-06：抽屉宽度——拖拽中不落盘；松手（或键盘 / 双击 / DB 对齐）后与上次落盘值不同才写
    const widthSettled =
      !state.drawerResizing && (state.drawerWidth !== prev.drawerWidth || prev.drawerResizing);
    if (widthSettled && state.drawerWidth !== persistedWidth) {
      const source = state.drawerWidthSource;
      if (source === 'user' || source === 'settings') {
        writeStoredDrawerWidth(state.drawerWidth, deps.storage);
        persistedWidth = state.drawerWidth;
      }
      if (source === 'user') sync.schedule({ drawerWidth: state.drawerWidth });
    }
  });

  let lastPreference = getThemeState().preference;
  const stopTheme = subscribeTheme(() => {
    const theme = getThemeState();
    if (theme.preference === lastPreference) return;
    lastPreference = theme.preference;
    if (theme.source !== 'user') return;
    syncPresentSearchParam(THEME_PARAM, theme.preference);
    sync.schedule({ theme: theme.preference });
  });

  return () => {
    stopUi();
    stopTheme();
  };
}
