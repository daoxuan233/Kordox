/**
 * FE-02 壳层状态单测：URL 参数解析与写回、UI store 初始值优先级、DB 设置对齐、持久化订阅、
 * settings_update 防抖、Ctrl/⌘+B 判定、节点状态摘要。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../ipc/errors';
import type { NodeStatus, Settings, SettingsUpdateReq } from '../../ipc/types';
import { disposeTheme, setThemePreference, syncThemeFromSettings } from '../../lib/theme';
import { summarizeNodes } from '../nodes';
import { startUiPersistence } from '../persistence';
import { createSettingsSync, type SettingsSync } from '../settingsSync';
import {
  isComposingEvent,
  isEditableTarget,
  isRichTextTarget,
  isToggleSidebarShortcut,
  modKeyLabel,
  type ShortcutKeyEvent,
} from '../shortcuts';
import {
  DEVELOPER_DRAWER_PANEL,
  DEVELOPER_MODE_STORAGE_KEY,
  SIDEBAR_STORAGE_KEY,
  clampDrawerWidth,
  readInitialUi,
  readStoredDeveloperMode,
  resetUiStore,
  useUiStore,
  writeStoredDeveloperMode,
} from '../ui';
import {
  parseDrawerParam,
  parseSidebarParam,
  replaceSearchParams,
  stageForView,
  syncStageParam,
  viewForStage,
} from '../url';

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

const SETTINGS: Settings = {
  theme: 'dark',
  sidebarCollapsed: true,
  drawerWidth: 420,
  debugDirectTarget: false,
};

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-pref');
  disposeTheme();
  resetUiStore();
});

afterEach(() => {
  vi.useRealTimers();
  disposeTheme();
});

describe('URL 参数（?stage= / ?sidebar= / ?drawer=）', () => {
  it('stage → 视图：board / canvas 各自成视图，其余 mock 舞台与别名 session 都属于对话视图', () => {
    expect(viewForStage('board')).toBe('board');
    expect(viewForStage(' Canvas ')).toBe('canvas');
    for (const stage of ['chat', 'session', 'running', 'failed', 'remote-unknown', 'u01-locked']) {
      expect(viewForStage(stage)).toBe('chat');
    }
    expect(viewForStage('nope')).toBeNull();
    expect(viewForStage('')).toBeNull();
    expect(viewForStage(null)).toBeNull();
  });

  it('sidebar / drawer 的取值词表与 mock 参数解析一致', () => {
    expect(parseSidebarParam('collapsed')).toBe(true);
    expect(parseSidebarParam('closed')).toBe(true);
    expect(parseSidebarParam('0')).toBe(true);
    expect(parseSidebarParam('open')).toBe(false);
    expect(parseSidebarParam('expanded')).toBe(false);
    expect(parseSidebarParam('maybe')).toBeNull();
    expect(parseDrawerParam('artifact')).toBe('artifact');
    expect(parseDrawerParam('open')).toBe('artifact');
    expect(parseDrawerParam('files')).toBe('files');
    expect(parseDrawerParam('none')).toBe('closed');
    expect(parseDrawerParam('x')).toBeNull();
  });

  it('切换视图时保留同属该视图的 mock 舞台，否则写视图名', () => {
    expect(stageForView('chat', 'running')).toBe('running');
    expect(stageForView('board', 'running')).toBe('board');
    expect(stageForView('chat', 'board')).toBe('chat');
    expect(stageForView('canvas', null)).toBe('canvas');

    window.history.replaceState(null, '', '/?stage=running&theme=light&sidebar=open');
    syncStageParam('chat');
    expect(window.location.search).toBe('?stage=running&theme=light&sidebar=open');
    syncStageParam('board');
    expect(new URLSearchParams(window.location.search).get('stage')).toBe('board');
    expect(new URLSearchParams(window.location.search).get('theme')).toBe('light');

    replaceSearchParams({ theme: null });
    expect(new URLSearchParams(window.location.search).has('theme')).toBe(false);
  });
});

describe('UI store 初始值与 DB 对齐', () => {
  it('优先级：URL ?sidebar= > localStorage 镜像 > 缺省展开', () => {
    expect(readInitialUi({ search: '', storage: memoryStorage() })).toMatchObject({
      view: 'chat',
      viewSource: 'default',
      sidebarCollapsed: false,
      sidebarSource: 'default',
      drawer: null,
    });
    const stored = memoryStorage({ [SIDEBAR_STORAGE_KEY]: 'collapsed' });
    expect(readInitialUi({ search: '', storage: stored })).toMatchObject({
      sidebarCollapsed: true,
      sidebarSource: 'storage',
    });
    expect(readInitialUi({ search: '?sidebar=open', storage: stored })).toMatchObject({
      sidebarCollapsed: false,
      sidebarSource: 'url',
    });
    expect(
      readInitialUi({ search: '?stage=canvas&drawer=files', storage: memoryStorage() }),
    ).toMatchObject({ view: 'canvas', viewSource: 'url', drawer: 'files', drawerSource: 'url' });
    expect(readInitialUi({ search: '?drawer=closed', storage: null }).drawer).toBeNull();
  });

  it('hydrateFromSettings：DB 为准；URL 覆盖与用户已操作的侧栏状态不被覆盖；抽屉宽度夹在 300–680（缺省 400）', () => {
    resetUiStore({ search: '', storage: memoryStorage() });
    useUiStore.getState().hydrateFromSettings(SETTINGS);
    expect(useUiStore.getState()).toMatchObject({
      sidebarCollapsed: true,
      sidebarSource: 'settings',
      drawerWidth: 420,
    });

    resetUiStore({ search: '?sidebar=open', storage: memoryStorage() });
    useUiStore.getState().hydrateFromSettings(SETTINGS);
    expect(useUiStore.getState()).toMatchObject({ sidebarCollapsed: false, sidebarSource: 'url' });

    resetUiStore({ search: '', storage: memoryStorage() });
    useUiStore.getState().toggleSidebar();
    useUiStore.getState().hydrateFromSettings({ ...SETTINGS, sidebarCollapsed: false });
    expect(useUiStore.getState()).toMatchObject({ sidebarCollapsed: true, sidebarSource: 'user' });

    // FE-06：安全范围 300–680px，非法值回落缺省 400px（ui.ts DRAWER_WIDTH）
    expect(clampDrawerWidth(10)).toBe(300);
    expect(clampDrawerWidth(9999)).toBe(680);
    expect(clampDrawerWidth(Number.NaN)).toBe(400);
  });

  it('开发态舞台提示可请求打开 NodesModal（u01-locked）', () => {
    useUiStore.getState().applyDevHints({ openModal: 'nodes' });
    expect(useUiStore.getState().modal).toBe('nodes');
    useUiStore.getState().closeModal();
    useUiStore.getState().applyDevHints({ openModal: null });
    expect(useUiStore.getState().modal).toBeNull();
  });
});

describe('持久化订阅（URL / localStorage / settings_update）', () => {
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

  it('用户切换侧栏 → 写镜像 + 防抖 settings_update；DB 对齐只回写镜像，不写 DB', () => {
    const sync = fakeSync();
    const stop = startUiPersistence({ sync });
    useUiStore.getState().toggleSidebar();
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('collapsed');
    expect(sync.patches).toEqual([{ sidebarCollapsed: true }]);

    useUiStore.getState().hydrateFromSettings({ ...SETTINGS, sidebarCollapsed: false });
    // 用户已操作：DB 对齐不覆盖
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);

    resetUiStore({ search: '', storage: memoryStorage() });
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, 'open');
    useUiStore.getState().hydrateFromSettings({ ...SETTINGS, sidebarCollapsed: true });
    expect(useUiStore.getState().sidebarSource).toBe('settings');
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('collapsed');
    expect(sync.patches).toHaveLength(1);
    stop();
  });

  it('视图切换总是同步 ?stage=；?sidebar= / ?drawer= 只在 URL 已带时同步', () => {
    const sync = fakeSync();
    const stop = startUiPersistence({ sync });
    useUiStore.getState().setView('board');
    expect(window.location.search).toBe('?stage=board');
    useUiStore.getState().toggleSidebar();
    expect(new URLSearchParams(window.location.search).has('sidebar')).toBe(false);

    window.history.replaceState(null, '', '/?stage=board&sidebar=collapsed&drawer=closed');
    useUiStore.getState().toggleSidebar();
    useUiStore.getState().openDrawer('files');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('sidebar')).toBe('open');
    expect(params.get('drawer')).toBe('files');

    useUiStore.getState().openDrawer('showcase'); // 样例面板不进 URL
    expect(new URLSearchParams(window.location.search).get('drawer')).toBe('files');
    useUiStore.getState().closeDrawer();
    expect(new URLSearchParams(window.location.search).get('drawer')).toBe('closed');
    stop();
  });

  it('用户切换主题 → settings_update{theme}（与 DB 对齐不触发）；URL 带 ?theme= 时同步改写', () => {
    window.history.replaceState(null, '', '/?theme=dark');
    const sync = fakeSync();
    const stop = startUiPersistence({ sync });
    setThemePreference('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(sync.patches).toEqual([{ theme: 'light' }]);
    expect(new URLSearchParams(window.location.search).get('theme')).toBe('light');

    syncThemeFromSettings('dark');
    expect(sync.patches).toHaveLength(1);
    stop();
  });
});

describe('V1.1 M0 · 开发者模式（developerMode）', () => {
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

  it('缺省关闭；镜像为 on 时开启；镜像不可用 / 非法值一律关闭', () => {
    expect(readInitialUi({ search: '', storage: memoryStorage() }).developerMode).toBe(false);
    expect(readInitialUi({ search: '', storage: null }).developerMode).toBe(false);
    expect(
      readInitialUi({ search: '', storage: memoryStorage({ [DEVELOPER_MODE_STORAGE_KEY]: 'on' }) }).developerMode,
    ).toBe(true);
    expect(readStoredDeveloperMode(memoryStorage({ [DEVELOPER_MODE_STORAGE_KEY]: 'yes' }))).toBe(false);
    const broken = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readStoredDeveloperMode(broken)).toBe(false);
    expect(writeStoredDeveloperMode(true, broken)).toBe(false);
  });

  it('切换写 localStorage 镜像（不进 URL、不写 DB）；关闭时收起开发者抽屉', () => {
    const sync = fakeSync();
    const stop = startUiPersistence({ sync });
    useUiStore.getState().toggleDeveloperMode();
    expect(useUiStore.getState().developerMode).toBe(true);
    expect(window.localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY)).toBe('on');

    useUiStore.getState().openDrawer(DEVELOPER_DRAWER_PANEL);
    expect(useUiStore.getState().drawer).toBe(DEVELOPER_DRAWER_PANEL);
    useUiStore.getState().setDeveloperMode(false);
    expect(useUiStore.getState()).toMatchObject({ developerMode: false, drawer: null });
    expect(window.localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY)).toBe('off');

    // 关闭开发者模式时其他抽屉保持不变
    useUiStore.getState().setDeveloperMode(true);
    useUiStore.getState().openDrawer('files');
    useUiStore.getState().setDeveloperMode(false);
    expect(useUiStore.getState().drawer).toBe('files');

    expect(sync.patches).toEqual([]);
    expect(window.location.search).toBe('');
    stop();
  });
});

describe('settings_update 防抖', () => {
  it('连续修改合并为一次请求（后值覆盖前值），静默期后发出', async () => {
    vi.useFakeTimers();
    const update = vi.fn((req: SettingsUpdateReq) => Promise.resolve({ ...SETTINGS, ...req }));
    const sync = createSettingsSync({ update, delayMs: 400 });
    sync.schedule({ theme: 'light' });
    sync.schedule({ sidebarCollapsed: true });
    await vi.advanceTimersByTimeAsync(300);
    sync.schedule({ theme: 'system' });
    expect(update).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    // 计时器已触发：待发送补丁在触发时同步清空（下面的 flush 只是等待请求完成）
    expect(sync.pending()).toBeNull();
    await sync.flush();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ theme: 'system', sidebarCollapsed: true });
    await sync.dispose();
  });

  it('失败交给 onError；NOT_IMPLEMENTED 静默忽略', async () => {
    const onError = vi.fn();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const failing = createSettingsSync({
      update: () => Promise.reject({ code: 'DB_ERROR', message: 'disk full', retryable: false }),
      onError,
    });
    failing.schedule({ theme: 'light' });
    await failing.flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(AppError);
    expect((onError.mock.calls[0][0] as AppError).code).toBe('DB_ERROR');

    const stub = createSettingsSync({
      update: () => Promise.reject({ code: 'NOT_IMPLEMENTED', message: 'stub', retryable: false }),
      onError,
    });
    stub.schedule({ sidebarCollapsed: true });
    await stub.flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalled();
    await failing.dispose();
    await stub.dispose();
  });
});

describe('Ctrl/⌘+B 判定', () => {
  const base: ShortcutKeyEvent = {
    key: 'b',
    code: 'KeyB',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
  };

  it('Ctrl+B / ⌘+B 命中；带 Shift / Alt、无修饰键、组合输入中都不命中', () => {
    expect(isToggleSidebarShortcut(base)).toBe(true);
    expect(isToggleSidebarShortcut({ ...base, key: 'B' })).toBe(true);
    expect(isToggleSidebarShortcut({ ...base, ctrlKey: false, metaKey: true })).toBe(true);
    expect(isToggleSidebarShortcut({ ...base, shiftKey: true })).toBe(false);
    expect(isToggleSidebarShortcut({ ...base, altKey: true })).toBe(false);
    expect(isToggleSidebarShortcut({ ...base, ctrlKey: false })).toBe(false);
    expect(isToggleSidebarShortcut({ ...base, isComposing: true })).toBe(false);
    expect(isComposingEvent({ keyCode: 229 })).toBe(true);
  });

  it('非拉丁布局退回物理键位 KeyB；拉丁布局以 key 为准（Dvorak 的 KeyB 不是 b）', () => {
    expect(isToggleSidebarShortcut({ ...base, key: 'и', code: 'KeyB' })).toBe(true);
    expect(isToggleSidebarShortcut({ ...base, key: 'x', code: 'KeyB' })).toBe(false);
    expect(isToggleSidebarShortcut({ ...base, key: 'b', code: 'KeyN' })).toBe(true);
  });

  it('可编辑目标判定：contenteditable 属于富文本；input / textarea 可编辑但不是富文本', () => {
    const rich = document.createElement('div');
    rich.setAttribute('contenteditable', 'true');
    const inner = document.createElement('span');
    rich.appendChild(inner);
    const input = document.createElement('input');
    const off = document.createElement('div');
    off.setAttribute('contenteditable', 'false');
    document.body.append(rich, input, off);
    expect(isRichTextTarget(inner)).toBe(true);
    expect(isEditableTarget(inner)).toBe(true);
    expect(isRichTextTarget(input)).toBe(false);
    expect(isEditableTarget(input)).toBe(true);
    expect(isRichTextTarget(off)).toBe(false);
    expect(isEditableTarget(document.body)).toBe(false);
    rich.remove();
    input.remove();
    off.remove();
  });

  it('快捷键文案按平台显示', () => {
    expect(modKeyLabel('b', true)).toBe('⌘B');
    expect(modKeyLabel('b', false)).toBe('Ctrl+B');
  });
});

describe('节点状态摘要', () => {
  const node = (patch: Partial<NodeStatus>): NodeStatus => ({
    id: 'n',
    display: 'n',
    runner: 'local',
    enabled: true,
    online: true,
    agents: [],
    providers: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    ...patch,
  });

  it('只统计 enabled 节点；在线 / 离线 / 运行中决定语气', () => {
    expect(summarizeNodes(null).tone).toBe('idle');
    const ok = summarizeNodes([
      node({ id: 'local', display: 'Local' }),
      node({ id: 'remote-mac-a', display: 'remote-mac-a', runner: 'ssh' }),
      node({ id: 'remote-mac-b', display: 'remote-mac-b', runner: 'ssh', enabled: false, online: null }),
    ]);
    expect(ok).toMatchObject({ tone: 'ok', label: '节点 2/2 在线', total: 2, online: 2 });
    expect(ok.detail).toContain('Local（本机）：在线');
    expect(ok.detail).toContain('remote-mac-b（ssh）：未启用');

    expect(summarizeNodes([node({}), node({ id: 'remote-mac-a', online: false })]).tone).toBe('warn');
    expect(summarizeNodes([node({ online: false })]).tone).toBe('err');
    expect(summarizeNodes([node({ runningSpans: 2 })])).toMatchObject({
      tone: 'run',
      label: '节点 1/1 在线 · 运行 2',
    });
    expect(summarizeNodes([node({ online: null })]).tone).toBe('idle');
    expect(summarizeNodes([], new AppError('NOT_IMPLEMENTED', 'stub'))).toMatchObject({
      tone: 'warn',
      label: '节点状态未知',
    });
  });
});
