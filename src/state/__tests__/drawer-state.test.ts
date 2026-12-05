/**
 * FE-06 抽屉状态单测：宽度安全范围与上限（drawerWidthCap / draggedDrawerWidth）、localStorage 镜像读写、
 * 初始值优先级与 DB 对齐、持久化订阅（拖拽中不落盘，松手 / 键盘 / 恢复缺省后写镜像 + 防抖 settings_update），
 * 以及产物预览目标（`?artifact=` 解析、open 切到 artifact 抽屉、adoptPending）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SettingsUpdateReq } from '../../ipc/types';
import { parseArtifactParam, resetArtifactStore, useArtifactStore } from '../artifacts';
import { startUiPersistence } from '../persistence';
import type { SettingsSync } from '../settingsSync';
import {
  DRAWER_MAIN_MIN,
  DRAWER_WIDTH,
  DRAWER_WIDTH_STORAGE_KEY,
  draggedDrawerWidth,
  drawerWidthCap,
  readInitialUi,
  readStoredDrawerWidth,
  resetUiStore,
  useUiStore,
  writeStoredDrawerWidth,
} from '../ui';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    data,
  };
}

function fakeSync(): SettingsSync & { patches: SettingsUpdateReq[] } {
  const patches: SettingsUpdateReq[] = [];
  return {
    patches,
    schedule: (patch) => {
      patches.push(patch);
    },
    flush: () => Promise.resolve(),
    cancel: () => undefined,
    pending: () => null,
    dispose: () => Promise.resolve(),
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  resetUiStore();
  resetArtifactStore();
});

afterEach(() => {
  resetUiStore();
  resetArtifactStore();
});

describe('抽屉宽度：安全范围与上限', () => {
  it('缺省 400px，范围 300–680px；上限保证主工作区至少 DRAWER_MAIN_MIN（1100px + 侧栏时约 408px）', () => {
    expect(DRAWER_WIDTH).toEqual({ min: 300, max: 680, fallback: 400 });
    expect(DRAWER_MAIN_MIN).toBe(420);
    expect(drawerWidthCap(1100, 272)).toBe(408);
    expect(drawerWidthCap(1100, 0)).toBe(680);
    expect(drawerWidthCap(1440, 272)).toBe(680);
    expect(drawerWidthCap(900, 272)).toBe(300); // 再窄也不低于最小值
    expect(drawerWidthCap(0, 272)).toBe(680); // 宽度未知（jsdom）
    expect(drawerWidthCap(Number.NaN, 272)).toBe(680);
  });

  it('拖拽目标宽度：左边框向左拖加宽，结果夹在 [300, cap]', () => {
    expect(draggedDrawerWidth(400, 1000, 900, 680)).toBe(500);
    expect(draggedDrawerWidth(400, 1000, 1080, 680)).toBe(320);
    expect(draggedDrawerWidth(400, 1000, 1500, 680)).toBe(300);
    expect(draggedDrawerWidth(400, 1000, 0, 680)).toBe(680);
    expect(draggedDrawerWidth(400, 1000, 900, 408)).toBe(408);
    expect(draggedDrawerWidth(400, 1000, 999.4, 680)).toBe(401);
  });

  it('localStorage 镜像：整数像素、夹到范围；非法值或不可用时返回 null，写入失败不抛错', () => {
    expect(readStoredDrawerWidth(memoryStorage({ [DRAWER_WIDTH_STORAGE_KEY]: '520' }))).toBe(520);
    expect(readStoredDrawerWidth(memoryStorage({ [DRAWER_WIDTH_STORAGE_KEY]: '9999' }))).toBe(680);
    expect(readStoredDrawerWidth(memoryStorage({ [DRAWER_WIDTH_STORAGE_KEY]: 'wide' }))).toBeNull();
    expect(readStoredDrawerWidth(memoryStorage())).toBeNull();
    expect(readStoredDrawerWidth(null)).toBeNull();

    const storage = memoryStorage();
    expect(writeStoredDrawerWidth(10, storage)).toBe(true);
    expect(storage.data.get(DRAWER_WIDTH_STORAGE_KEY)).toBe('300');
    const broken = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(writeStoredDrawerWidth(500, broken)).toBe(false);
    expect(writeStoredDrawerWidth(500, null)).toBe(false);
  });

  it('初始值：镜像 → 缺省（首帧即正确，无闪烁）；DB 对齐不覆盖本次会话中用户调过的宽度', () => {
    expect(readInitialUi({ search: '', storage: memoryStorage() })).toMatchObject({
      drawerWidth: 400,
      drawerWidthSource: 'default',
      drawerResizing: false,
    });
    expect(
      readInitialUi({ search: '', storage: memoryStorage({ [DRAWER_WIDTH_STORAGE_KEY]: '520' }) }),
    ).toMatchObject({ drawerWidth: 520, drawerWidthSource: 'storage' });

    resetUiStore({ search: '', storage: memoryStorage() });
    useUiStore.getState().hydrateFromSettings({ sidebarCollapsed: false, drawerWidth: 1200 });
    expect(useUiStore.getState()).toMatchObject({ drawerWidth: 680, drawerWidthSource: 'settings' });

    useUiStore.getState().setDrawerWidth(456);
    useUiStore.getState().hydrateFromSettings({ sidebarCollapsed: false, drawerWidth: 420 });
    expect(useUiStore.getState()).toMatchObject({ drawerWidth: 456, drawerWidthSource: 'user' });

    useUiStore.getState().resetDrawerWidth();
    expect(useUiStore.getState().drawerWidth).toBe(400);
  });
});

describe('抽屉宽度：持久化订阅', () => {
  it('拖拽中只更新界面；松手后写镜像 + settings_update{drawerWidth}；键盘 / 恢复缺省立即落盘；与上次相同则跳过', () => {
    const sync = fakeSync();
    const stop = startUiPersistence({ sync });
    const ui = useUiStore.getState();

    ui.setDrawerResizing(true);
    ui.setDrawerWidth(450);
    ui.setDrawerWidth(470);
    expect(useUiStore.getState().drawerWidth).toBe(470);
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBeNull();
    expect(sync.patches).toEqual([]);

    ui.setDrawerResizing(false);
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBe('470');
    expect(sync.patches).toEqual([{ drawerWidth: 470 }]);

    // 拖拽后回到原值：不重复写
    ui.setDrawerResizing(true);
    ui.setDrawerWidth(520);
    ui.setDrawerWidth(470);
    ui.setDrawerResizing(false);
    expect(sync.patches).toHaveLength(1);

    ui.setDrawerWidth(486); // 键盘步进
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBe('486');
    ui.resetDrawerWidth(); // Enter / 双击
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBe('400');
    expect(sync.patches).toEqual([{ drawerWidth: 470 }, { drawerWidth: 486 }, { drawerWidth: 400 }]);

    // 关闭抽屉结束拖拽态；切换面板 / 重新打开时宽度保留
    ui.setDrawerWidth(512);
    ui.openDrawer('artifact');
    ui.setDrawerResizing(true);
    ui.closeDrawer();
    expect(useUiStore.getState()).toMatchObject({ drawer: null, drawerResizing: false, drawerWidth: 512 });
    ui.openDrawer('files');
    expect(useUiStore.getState().drawerWidth).toBe(512);
    stop();
  });

  it('与 DB 对齐只回写镜像，不触发 settings_update', () => {
    const sync = fakeSync();
    const stop = startUiPersistence({ sync });
    useUiStore.getState().hydrateFromSettings({ sidebarCollapsed: false, drawerWidth: 432 });
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBe('432');
    expect(sync.patches).toEqual([]);
    stop();
  });
});

describe('产物预览目标（state/artifacts）', () => {
  it('`?artifact=` 只接受项目内相对路径', () => {
    expect(parseArtifactParam('docs/notes-bom.md')).toBe('docs/notes-bom.md');
    expect(parseArtifactParam(' .\\assets\\brand\\app-icon.svg ')).toBe('assets/brand/app-icon.svg');
    for (const bad of ['', '   ', '../secret.txt', 'a/../../b', 'C:\\Windows\\win.ini', '/etc/passwd', 'https://x.test/a', 'a\nb', null]) {
      expect(parseArtifactParam(bad)).toBeNull();
    }
  });

  it('open：写入目标并切到 artifact 抽屉，nonce 递增；adoptPending 消费 URL 中的待预览路径（不改变抽屉开合）', () => {
    useArtifactStore.getState().open('p-1', 'README.md', 'file');
    const first = useArtifactStore.getState().target;
    expect(first).toMatchObject({ projectId: 'p-1', relPath: 'README.md', source: 'file' });
    expect(useUiStore.getState().drawer).toBe('artifact');
    useArtifactStore.getState().open('p-1', 'README.md', 'file');
    expect(useArtifactStore.getState().target?.nonce).toBeGreaterThan(first?.nonce ?? 0);

    window.history.replaceState(null, '', '/?drawer=artifact&artifact=logs/build-full.log');
    resetUiStore();
    resetArtifactStore();
    expect(useArtifactStore.getState().pendingRelPath).toBe('logs/build-full.log');
    useUiStore.getState().closeDrawer();
    useArtifactStore.getState().adoptPending('p-2');
    expect(useArtifactStore.getState()).toMatchObject({
      pendingRelPath: null,
      target: { projectId: 'p-2', relPath: 'logs/build-full.log', source: 'file' },
    });
    expect(useUiStore.getState().drawer).toBeNull();
  });
});
