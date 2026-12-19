/**
 * FE-02 App Shell 组件测试：TopBar 三栏与诊断属性、三态导航（点击 / 键盘 / URL 同步）、Ctrl/⌘+B 侧栏折叠
 * （含输入规范）、主题切换（<html data-theme> / localStorage / settings_update 防抖）、NodesModal 状态位、
 * Esc 关闭顺序、boot 失败的可重试 ErrorCard。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（业务代码只经 client.ts 访问后端；测试不直接引用开发态 mock 目录）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../ipc/errors';
import { disposeTheme } from '../../../lib/theme';
import { useToastStore } from '../../../state/toast';
import { resetStageReady } from '../../../state/stageReady';
import {
  DEVELOPER_DRAWER_PANEL,
  DEVELOPER_MODE_STORAGE_KEY,
  SIDEBAR_STORAGE_KEY,
  resetUiStore,
} from '../../../state/ui';
import { AppShell, type AppShellProps } from '../AppShell';
import { resetStageChunks } from '../MainStage';

const ipcMock = vi.hoisted(() => {
  const nodes = [
    {
      id: 'local',
      display: 'Local',
      runner: 'local',
      enabled: true,
      online: true,
      agents: ['agy', 'codex'],
      providers: ['google', 'openai'],
      runningSpans: 0,
      lastProbeAt: null,
      detail: null,
    },
    {
      id: 'remote-mac-a',
      display: 'remote-mac-a',
      runner: 'ssh',
      enabled: true,
      online: true,
      agents: ['claude'],
      providers: ['anthropic'],
      runningSpans: 0,
      lastProbeAt: null,
      detail: null,
    },
    {
      id: 'remote-mac-b',
      display: 'remote-mac-b',
      runner: 'ssh',
      enabled: false,
      online: null,
      agents: [],
      providers: [],
      runningSpans: 0,
      lastProbeAt: null,
      detail: 'M3 启用',
    },
  ];
  const projects = [
    {
      id: 'p-test-1',
      name: 'arrangement-studio',
      rootPath: 'D:\\work\\arrangement-studio',
      uiCollapsed: false,
      sortOrder: 0,
      createdAt: 0,
      remoteProjectId: 'arr-m1',
    },
  ];
  return {
    auditLogsQuery: vi.fn(async () => ({ items: [], total: 0 })),
    nodeStatus: vi.fn(() => Promise.resolve(nodes)),
    projectList: vi.fn(() => Promise.resolve(projects)),
    settingsUpdate: vi.fn((req: Record<string, unknown>) =>
      Promise.resolve({
        theme: 'dark',
        sidebarCollapsed: false,
        drawerWidth: 396,
        debugDirectTarget: false,
        ...req,
      }),
    ),
  };
});

vi.mock('../../../ipc/client', () => ({
  ipc: ipcMock,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('../../../ipc/events', () => ({
  useIpcEvent: () => undefined,
}));

// FE-09 · FA-13：看板 / 画布为独立 chunk，冷启动时首次 dynamic import 需要即时编译（VER-FE-08 首轮记录过
// AppShell 用例 5 s 缺省超时），本文件放宽用例超时，等待 chunk 渲染统一用 CHUNK_WAIT
vi.setConfig({ testTimeout: 15_000 });
/** 等待懒加载视图 chunk 渲染的上限（RTL 缺省 1 s）。 */
const CHUNK_WAIT = { timeout: 5000 } as const;

const READY: AppShellProps = {
  boot: {
    phase: 'ready',
    info: {
      version: '1.0.0',
      ipcVersion: 1,
      dataDir: '',
      dbPath: '',
      aliasesPath: '',
      platform: 'windows-x86_64 (test)',
    },
    hints: null,
    settings: { theme: 'dark', sidebarCollapsed: false, drawerWidth: 396, debugDirectTarget: false },
    settingsError: null,
  },
  firstPaint: { ms: 120, via: 'raf' },
  readyError: null,
  fonts: 'loaded',
  screenReady: true,
  retry: () => undefined,
};

function appRoot(): HTMLElement {
  const root = document.getElementById('app-root');
  if (!root) throw new Error('#app-root 未渲染');
  return root;
}

function stageParam(): string | null {
  return new URLSearchParams(window.location.search).get('stage');
}

/** V1.1 M0：打开顶栏「开发者模式」开关，再打开「开发者面板」抽屉（面板本体为懒加载 chunk）。 */
async function openDeveloperPanel(): Promise<HTMLElement> {
  const toggle = screen.getByRole('switch', { name: '开发者模式' });
  if (toggle.getAttribute('aria-checked') !== 'true') fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: '开发者面板' }));
  return screen.findByTestId('developer-panel', undefined, CHUNK_WAIT);
}

beforeEach(() => {
  // 调用计数逐测试隔离（上一测试卸载时 settings_update 的 flush 不会串入本测试的断言）
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-pref');
  disposeTheme();
  resetUiStore();
  resetStageReady();
  useToastStore.getState().clear();
});

afterEach(() => {
  cleanup();
  disposeTheme();
});

describe('AppShell · TopBar 与诊断属性', () => {
  it('48px 顶栏三栏（品牌 / 导航 / 节点与主题）+ #app-root 截图就绪诊断属性', async () => {
    render(<AppShell {...READY} />);
    const root = appRoot();
    expect(root.getAttribute('data-app-state')).toBe('ready');
    expect(root.getAttribute('data-screen-ready')).toBe('true');
    expect(root.getAttribute('data-first-paint')).toBe('reported');
    expect(root.getAttribute('data-first-paint-via')).toBe('raf');
    expect(root.getAttribute('data-fonts')).toBe('loaded');
    expect(root.getAttribute('data-view')).toBe('chat');

    const topbar = screen.getByTestId('topbar');
    const left = topbar.querySelector('.tb-left');
    const center = topbar.querySelector('.tb-center');
    const right = topbar.querySelector('.tb-right');
    expect(left && center && right).toBeTruthy();
    expect(within(left as HTMLElement).getByText('Kordox')).toBeTruthy();
    // V1.1 M0：只读盾牌徽标（文字只给读屏）+ 人话悬停提示；版本号不再常驻顶栏，只在悬停提示 / 开发者模式中
    expect(within(left as HTMLElement).getByText('直答只读')).toBeTruthy();
    const mode = (left as HTMLElement).querySelector('.tb-mode') as HTMLElement;
    expect(mode.getAttribute('title')).toBe('快速直答只读：直答只回答问题，不会修改你的项目文件。');
    // 旧代号 / 旧设备名由 scripts/check-oss-hygiene.mjs 在全部源码中拦截（生产代码命中为 0），这里只防内部决策编号外露
    expect(mode.getAttribute('title')).not.toMatch(/D-04|FE-0\d/);
    expect(within(left as HTMLElement).queryByText('V1.0.0')).toBeNull();
    expect((left as HTMLElement).querySelector('.app-mark')?.getAttribute('title')).toContain('1.0.0');
    expect(within(center as HTMLElement).getAllByRole('tab')).toHaveLength(3);
    expect((center as HTMLElement).querySelector('.nav-tag')).toBeNull(); // 「M2 预览」标签已移除
    for (const tab of within(center as HTMLElement).getAllByRole('tab')) {
      expect(tab.getAttribute('title')).not.toMatch(/M1|M2|CLI 状态矩阵|span/);
    }
    expect(within(right as HTMLElement).getByText('DEV MOCK')).toBeTruthy();
    expect(within(right as HTMLElement).getByRole('group', { name: '主题' })).toBeTruthy();
    expect(within(right as HTMLElement).getByRole('switch', { name: '开发者模式' }).getAttribute('aria-checked')).toBe('false');

    await waitFor(() => expect(within(right as HTMLElement).getByText('节点 2/2 在线')).toBeTruthy());
    expect(within(right as HTMLElement).getByText('2/2')).toBeTruthy();
    const nodesButton = within(right as HTMLElement).getByRole('button', { name: /设备与模型：节点 2\/2 在线/ });
    expect(nodesButton.getAttribute('title')).not.toContain('FE-07');
    expect(nodesButton.getAttribute('title')).toContain('Local（本机）：在线');
    expect(nodesButton.getAttribute('title')).toContain('remote-mac-b（ssh）：未启用');
    await waitFor(() => expect(screen.getByText('arrangement-studio')).toBeTruthy());
    expect(ipcMock.nodeStatus).toHaveBeenCalled();
    expect(ipcMock.projectList).toHaveBeenCalledTimes(1);
  });

  it('opens audit replay directly from the top bar and closes it on Escape', async () => {
    render(<AppShell {...READY} />);
    const audit = screen.getByRole('button', { name: '审计复盘' });
    fireEvent.click(audit);
    expect(appRoot().getAttribute('data-drawer')).toBe('audit');
    expect(audit.getAttribute('aria-expanded')).toBe('true');
    // 审计复盘面板是 RightDrawer 的 React.lazy chunk：与本文件其他 chunk 等待同口径
    await screen.findByText('没有符合条件的审计记录。', undefined, CHUNK_WAIT);
    fireEvent.keyDown(screen.getByRole('tab', { name: '审计复盘' }), { key: 'Escape' });
    expect(appRoot().getAttribute('data-drawer')).toBe('closed');
    expect(audit.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('AppShell · 三态导航', () => {
  it('点击切换：aria-selected、tabpanel 与 URL ?stage= 同步（看板为独立 chunk，内容经 findBy 等待）', async () => {
    render(<AppShell {...READY} />);
    const chat = screen.getByRole('tab', { name: /对话工作台/ });
    const board = screen.getByRole('tab', { name: /工作看板/ });
    expect(chat.getAttribute('aria-selected')).toBe('true');
    expect(board.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('stage-tab-chat');

    fireEvent.click(board);
    expect(board.getAttribute('aria-selected')).toBe('true');
    expect(chat.getAttribute('aria-selected')).toBe('false');
    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('data-view')).toBe('board');
    expect(panel.id).toBe('stage-panel-board');
    expect(board.getAttribute('aria-controls')).toBe('stage-panel-board');
    expect(await within(panel).findByRole('heading', { name: '工作看板' }, CHUNK_WAIT)).toBeTruthy();
    expect(stageParam()).toBe('board');
    expect(appRoot().getAttribute('data-view')).toBe('board');
    await waitFor(() => expect(appRoot().getAttribute('data-screen-ready')).toBe('true'), CHUNK_WAIT);
  });

  it('键盘：←/→ 循环切换并移动焦点，Home / End 跳到首尾；roving tabindex', async () => {
    render(<AppShell {...READY} />);
    const chat = screen.getByRole('tab', { name: /对话工作台/ });
    const board = screen.getByRole('tab', { name: /工作看板/ });
    const canvas = screen.getByRole('tab', { name: /编排画布/ });
    expect([chat.tabIndex, board.tabIndex, canvas.tabIndex]).toEqual([0, -1, -1]);

    chat.focus();
    fireEvent.keyDown(chat, { key: 'ArrowRight' });
    expect(board.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(board);
    expect([chat.tabIndex, board.tabIndex, canvas.tabIndex]).toEqual([-1, 0, -1]);

    fireEvent.keyDown(board, { key: 'ArrowRight' });
    expect(canvas.getAttribute('aria-selected')).toBe('true');
    expect(stageParam()).toBe('canvas');

    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    expect(chat.getAttribute('aria-selected')).toBe('true');
    expect(stageParam()).toBe('chat');

    fireEvent.keyDown(chat, { key: 'ArrowLeft' });
    expect(canvas.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(canvas, { key: 'Home' });
    expect(chat.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(chat, { key: 'End' });
    expect(canvas.getAttribute('aria-selected')).toBe('true');

    // 画布空态的「返回对话工作台」（画布为独立 chunk：等待 chunk 渲染）
    fireEvent.click(await screen.findByRole('button', { name: /返回对话工作台/ }, CHUNK_WAIT));
    expect(chat.getAttribute('aria-selected')).toBe('true');
  });

  it('URL ?stage= 决定初始视图（mock 舞台 running 属于对话视图，切回时不被改写）', () => {
    window.history.replaceState(null, '', '/?stage=running');
    resetUiStore();
    render(<AppShell {...READY} />);
    expect(screen.getByRole('tab', { name: /对话工作台/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: /编排画布/ }));
    expect(stageParam()).toBe('canvas');
    fireEvent.click(screen.getByRole('tab', { name: /对话工作台/ }));
    expect(stageParam()).toBe('chat');

    cleanup();
    window.history.replaceState(null, '', '/?stage=board');
    resetUiStore();
    render(<AppShell {...READY} />);
    expect(screen.getByRole('tab', { name: /工作看板/ }).getAttribute('aria-selected')).toBe('true');
  });
});

describe('AppShell · Ctrl/⌘+B 侧栏折叠', () => {
  it('切换侧栏并持久化：localStorage 镜像 + settings_update（防抖合并为一次）', async () => {
    render(<AppShell {...READY} />);
    const root = appRoot();
    const sidebar = document.getElementById('app-sidebar') as HTMLElement;
    expect(root.getAttribute('data-sidebar')).toBe('open');
    expect(screen.getByRole('button', { name: /收起左侧项目栏/ }).getAttribute('aria-expanded')).toBe(
      'true',
    );

    fireEvent.keyDown(document.body, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(root.getAttribute('data-sidebar')).toBe('collapsed');
    expect(sidebar.hasAttribute('inert')).toBe(true);
    expect(sidebar.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('button', { name: /展开左侧项目栏/ }).getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('collapsed');

    fireEvent.keyDown(document.body, { key: 'B', code: 'KeyB', metaKey: true });
    expect(root.getAttribute('data-sidebar')).toBe('open');
    expect(sidebar.hasAttribute('inert')).toBe(false);
    expect(window.localStorage.getItem(SIDEBAR_STORAGE_KEY)).toBe('open');

    await waitFor(() => expect(ipcMock.settingsUpdate).toHaveBeenCalled(), { timeout: 2000 });
    expect(ipcMock.settingsUpdate).toHaveBeenCalledTimes(1);
    expect(ipcMock.settingsUpdate).toHaveBeenLastCalledWith({ sidebarCollapsed: false });
  });

  it('侧栏开关按钮同样可切换；?sidebar= 覆盖初始状态并随操作同步', () => {
    window.history.replaceState(null, '', '/?stage=chat&sidebar=collapsed');
    resetUiStore();
    render(<AppShell {...READY} />);
    expect(appRoot().getAttribute('data-sidebar')).toBe('collapsed');
    fireEvent.click(screen.getByRole('button', { name: /展开左侧项目栏/ }));
    expect(appRoot().getAttribute('data-sidebar')).toBe('open');
    expect(new URLSearchParams(window.location.search).get('sidebar')).toBe('open');
  });

  it('输入规范：普通输入框照常切换；富文本、组合输入、Shift 组合、按住重复、组件已处理时不切换', () => {
    render(<AppShell {...READY} />);
    const root = appRoot();
    const area = document.createElement('textarea');
    const rich = document.createElement('div');
    rich.setAttribute('contenteditable', 'true');
    document.body.append(area, rich);

    area.focus();
    expect(fireEvent.keyDown(area, { key: 'b', code: 'KeyB', ctrlKey: true })).toBe(false); // preventDefault
    expect(root.getAttribute('data-sidebar')).toBe('collapsed');

    fireEvent.keyDown(rich, { key: 'b', code: 'KeyB', ctrlKey: true }); // 富文本：加粗
    fireEvent.keyDown(area, { key: 'b', code: 'KeyB', ctrlKey: true, isComposing: true }); // IME
    fireEvent.keyDown(document.body, { key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true });
    expect(root.getAttribute('data-sidebar')).toBe('collapsed');

    const repeated = fireEvent.keyDown(document.body, { key: 'b', code: 'KeyB', ctrlKey: true, repeat: true });
    expect(repeated).toBe(false); // 拦截浏览器同名快捷键，但不重复切换
    expect(root.getAttribute('data-sidebar')).toBe('collapsed');

    area.addEventListener('keydown', (event) => event.preventDefault()); // 组件自行处理
    fireEvent.keyDown(area, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(root.getAttribute('data-sidebar')).toBe('collapsed');

    fireEvent.keyDown(document.body, { key: 'b', code: 'KeyB', ctrlKey: true });
    expect(root.getAttribute('data-sidebar')).toBe('open');
    area.remove();
    rich.remove();
  });
});

describe('AppShell · 主题切换', () => {
  it('实时更新 <html data-theme>、localStorage 镜像，并以防抖 settings_update 写入 DB', async () => {
    render(<AppShell {...READY} />);
    const light = screen.getByRole('button', { name: '主题：亮色 · Archival Cotton' });
    const dark = screen.getByRole('button', { name: '主题：暗色 · Warm Charcoal' });
    const system = screen.getByRole('button', { name: '主题：跟随系统' });
    expect(dark.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(light);
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.getAttribute('data-theme-pref')).toBe('light');
    expect(light.getAttribute('aria-pressed')).toBe('true');
    expect(dark.getAttribute('aria-pressed')).toBe('false');
    expect(window.localStorage.getItem('arrangement-studio:theme')).toBe('light');

    fireEvent.click(system);
    expect(document.documentElement.getAttribute('data-theme-pref')).toBe('system');
    // jsdom 无 matchMedia：system 解析为暗色
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(system.getAttribute('aria-pressed')).toBe('true');

    await waitFor(() => expect(ipcMock.settingsUpdate).toHaveBeenCalled(), { timeout: 2000 });
    expect(ipcMock.settingsUpdate).toHaveBeenCalledTimes(1);
    expect(ipcMock.settingsUpdate).toHaveBeenLastCalledWith({ theme: 'system' });
  });

  it('boot 后与 DB 设置对齐：设置为亮色时切换显示并回写镜像，不回写 DB', async () => {
    render(
      <AppShell
        {...READY}
        boot={{
          ...READY.boot,
          phase: 'ready',
          settings: { theme: 'light', sidebarCollapsed: true, drawerWidth: 396, debugDirectTarget: false },
        } as AppShellProps['boot']}
      />,
    );
    await waitFor(() => expect(document.documentElement.getAttribute('data-theme')).toBe('light'));
    expect(window.localStorage.getItem('arrangement-studio:theme')).toBe('light');
    expect(appRoot().getAttribute('data-sidebar')).toBe('collapsed');
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(ipcMock.settingsUpdate).not.toHaveBeenCalled();
  });
});

describe('AppShell · NodesModal 状态位、抽屉与 Esc', () => {
  it('节点按钮打开模态；Esc 先关模态再关抽屉', async () => {
    render(<AppShell {...READY} />);
    const root = appRoot();

    // 壳层组件样例入口已收纳到开发者面板（需先开启开发者模式）
    expect(screen.queryByRole('button', { name: '壳层组件样例' })).toBeNull();
    await openDeveloperPanel();
    fireEvent.click(await screen.findByRole('button', { name: '壳层组件样例' }, CHUNK_WAIT));
    expect(root.getAttribute('data-drawer')).toBe('showcase');
    expect(screen.getByRole('button', { name: '关闭抽屉（Esc）' })).toBeTruthy();

    const nodesButton = await screen.findByRole('button', { name: /设备与模型：节点 2\/2 在线/ });
    fireEvent.click(nodesButton);
    // M1-F01：NodesModal 拆为 React.lazy 独立 chunk，首次打开需等 chunk 就绪
    const dialog = await screen.findByRole('dialog', { name: '设备与模型' }, CHUNK_WAIT);
    expect(nodesButton.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(within(dialog).getByText('Local')).toBeTruthy());
    expect(within(dialog).getByRole('button', { name: '添加放置规则' })).toBeTruthy();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(root.getAttribute('data-drawer')).toBe('showcase');

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(root.getAttribute('data-drawer')).toBe('closed');
  });

  it('?drawer=artifact 打开抽屉空态（FE-06 容器）；Esc 关闭后同步 URL，焦点从抽屉回到主工作区', () => {
    window.history.replaceState(null, '', '/?stage=chat&drawer=artifact');
    resetUiStore();
    render(<AppShell {...READY} />);
    const root = appRoot();
    expect(root.getAttribute('data-drawer')).toBe('artifact');
    const drawer = screen.getByRole('complementary', { name: '详情抽屉' });
    expect(drawer.hasAttribute('inert')).toBe(false);
    expect(within(drawer).getByRole('heading', { name: '产物预览' })).toBeTruthy();
    expect(within(drawer).getByText('只读预览')).toBeTruthy();

    const close = within(drawer).getByRole('button', { name: '关闭抽屉（Esc）' });
    close.focus();
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(root.getAttribute('data-drawer')).toBe('closed');
    expect(new URLSearchParams(window.location.search).get('drawer')).toBe('closed');
    expect(drawer.hasAttribute('inert')).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('app-main'));
  });

  it('Toast 示例（开发者面板）：四种语气进入常驻 status 区域，error 带 role="alert"', async () => {
    render(<AppShell {...READY} />);
    expect(screen.queryByRole('button', { name: /Toast 示例/ })).toBeNull();
    await openDeveloperPanel();
    fireEvent.click(await screen.findByRole('button', { name: /Toast 示例/ }, CHUNK_WAIT));
    const region = screen.getByRole('region', { name: '通知' });
    const live = within(region).getByRole('status');
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(within(live).getByText('Toast 示例 · 提示')).toBeTruthy();
    expect(within(live).getByText('设置已保存')).toBeTruthy();
    expect(within(live).getByRole('alert').textContent).toContain('放置规则拒绝执行');
  });
});

describe('AppShell · V1.1 M0 开发者模式与降噪', () => {
  it('缺省关闭：对话引导不含运行状态卡 / Toast 示例 / FE-0x 标签；开关持久化到 localStorage，关闭时收起开发者抽屉', async () => {
    render(<AppShell {...READY} />);
    const panel = screen.getByRole('tabpanel');
    expect(within(panel).queryByText('运行状态')).toBeNull();
    expect(within(panel).queryByRole('button', { name: /Toast 示例/ })).toBeNull();
    expect(panel.querySelector('.guide-eyebrow, .guide-step-tag, .diag-card')).toBeNull();
    const guide = panel.querySelector('.chat-guide');
    expect(guide).not.toBeNull();
    // 旧代号由全仓 hygiene 扫描拦截，这里只防内部编号与底层字节阈值外露
    expect(guide?.textContent ?? '').not.toMatch(/FE-0\d|24 KiB/);
    expect(screen.queryByRole('button', { name: '开发者面板' })).toBeNull();
    expect(window.localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY)).toBeNull();

    const developer = await openDeveloperPanel();
    expect(window.localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY)).toBe('on');
    expect(appRoot().getAttribute('data-drawer')).toBe(DEVELOPER_DRAWER_PANEL);
    // 原 MainStage 的运行状态（版本 / IPC / 首帧 / 字体）收纳在开发者面板
    const diagnostics = within(developer).getByTestId('developer-diagnostics');
    expect(diagnostics.textContent).toContain('1.0.0');
    expect(diagnostics.textContent).toContain('v1 · mock');
    expect(diagnostics.textContent).toContain('120 ms');
    expect(within(screen.getByTestId('topbar')).getByText('V1.0.0')).toBeTruthy();

    fireEvent.click(screen.getByRole('switch', { name: '开发者模式' }));
    expect(window.localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY)).toBe('off');
    expect(appRoot().getAttribute('data-drawer')).toBe('closed');
    expect(screen.queryByRole('button', { name: '开发者面板' })).toBeNull();
  });

  it('localStorage 镜像为 on 时启动即处于开发者模式', () => {
    window.localStorage.setItem(DEVELOPER_MODE_STORAGE_KEY, 'on');
    resetUiStore();
    render(<AppShell {...READY} />);
    expect(screen.getByRole('switch', { name: '开发者模式' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: '开发者面板' })).toBeTruthy();
  });
});

describe('AppShell · boot 失败', () => {
  it('主工作区显示可重试的 ErrorCard（重新连接），且不发起其余 IPC 请求', () => {
    const retry = vi.fn();
    render(
      <AppShell
        {...READY}
        boot={{
          phase: 'failed',
          error: new AppError('CLIENT_IPC_UNAVAILABLE', '未检测到 Tauri 运行时'),
        }}
        firstPaint={null}
        retry={retry}
      />,
    );
    const root = appRoot();
    expect(root.getAttribute('data-app-state')).toBe('failed');
    expect(root.getAttribute('data-first-paint')).toBe('pending');
    const card = screen.getByRole('alert');
    expect(within(card).getByText('未连接到桌面后端')).toBeTruthy();
    expect(within(card).getByText('CLIENT_IPC_UNAVAILABLE')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: /重新连接/ }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ipcMock.nodeStatus).not.toHaveBeenCalled();
    expect(ipcMock.projectList).not.toHaveBeenCalled();
  });
});

describe('AppShell · FA-13 看板 / 画布独立 chunk 与截图就绪', () => {
  it('?stage=board 冷启动：chunk 首帧提交前 data-screen-ready=false（加载态），视图渲染完成后才置 true', async () => {
    resetStageChunks(); // 丢弃预取缓存：强制走 React.lazy + Suspense 冷路径
    window.history.replaceState(null, '', '/?stage=board');
    resetUiStore();
    render(<AppShell {...READY} />);
    const root = appRoot();
    expect(root.getAttribute('data-view')).toBe('board');
    expect(root.getAttribute('data-stage-chunk')).toBe('loading');
    expect(root.getAttribute('data-screen-ready')).toBe('false');
    expect(screen.getByText('正在加载工作看板…')).toBeTruthy();

    const panel = screen.getByRole('tabpanel');
    expect(await within(panel).findByRole('heading', { name: '工作看板' }, CHUNK_WAIT)).toBeTruthy();
    await waitFor(() => expect(root.getAttribute('data-screen-ready')).toBe('true'), CHUNK_WAIT);
    expect(root.getAttribute('data-stage-chunk')).toBe('ready');
    expect(screen.queryByText('正在加载工作看板…')).toBeNull();
  });

  it('?stage=canvas 冷启动同理；切回对话视图立即就绪（对话视图不拆包）', async () => {
    resetStageChunks();
    window.history.replaceState(null, '', '/?stage=canvas');
    resetUiStore();
    render(<AppShell {...READY} />);
    expect(appRoot().getAttribute('data-screen-ready')).toBe('false');
    const back = await screen.findByRole('button', { name: /返回对话工作台/ }, CHUNK_WAIT);
    await waitFor(() => expect(appRoot().getAttribute('data-screen-ready')).toBe('true'), CHUNK_WAIT);

    fireEvent.click(back);
    expect(appRoot().getAttribute('data-view')).toBe('chat');
    expect(appRoot().getAttribute('data-screen-ready')).toBe('true');
    expect(appRoot().getAttribute('data-stage-chunk')).toBe('ready');

    // 再次进入画布：chunk 已缓存，同步渲染（无加载态、无闪烁）
    fireEvent.click(screen.getByRole('tab', { name: /编排画布/ }));
    expect(screen.queryByText('正在加载编排拓扑画布…')).toBeNull();
    expect(screen.getByRole('button', { name: /返回对话工作台/ })).toBeTruthy();
    expect(appRoot().getAttribute('data-screen-ready')).toBe('true');
  });
});
