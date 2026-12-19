/**
 * FE-03 ProjectSidebar 组件测试：ARIA tree（role / aria-level / aria-expanded / aria-selected、roving tabindex、
 * ↑↓←→ / Home / End / Enter / Space / Shift+F10 键盘导航）、关键字筛选与「仅在跑 / 待处理」、行内 + 新建会话、
 * 「+ 登记项目」（系统目录对话框优先，dev:mock / 浏览器降级为内联浮层，PROJECT_ALREADY_REGISTERED /
 * PROJECT_PATH_INVALID）、项目 `⋯` 菜单（打开项目文件抽屉 · 复制路径 · 关联远端项目 ID · 软移除）、
 * 底部 CLI 胶囊（本机 agy · codex + 远端算力池 `<工具>@remote` → NodesModal；summarizeCliPills / workflowCliPills）
 * 与 `cli:status` / `node:status` / `session:changed` 事件、URL `?session=` 恢复、读取失败与 boot 未就绪。
 *
 * 设备样本为中立占位：本机节点 local，远端节点 remote-mac-a / remote-mac-b 经 ssh 传输接入。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（ipc 命令 + getBackend 的事件监听桩）；事件走真实的 src/ipc/events.ts 订阅器。
 * 测试不直接引用开发态 mock 目录（G0）；系统目录对话框经 vi.mock 替换 ../pickDirectory。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../../ipc/errors';
import { resetEventHub } from '../../../ipc/events';
import {
  LIMITS,
  type CliStatus,
  type NodeStatus,
  type Project,
  type SessionSummary,
  type WorkflowTemplateSpec,
} from '../../../ipc/types';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { useGlobalEventBridge } from '../../../state/eventBridge';
import { POLICY_DENIED_REASON } from '../../../state/policy';
import {
  SIDEBAR_FILTER_STORAGE_KEY,
  pendingCollapseSync,
  resetWorkspaceStore,
  useWorkspaceStore,
} from '../../../state/projects';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { DrawerSlot } from '../../layout/DrawerSlot';
import { fixedPillExecutables, workflowCliPills } from '../CliStatusBar';
import { FILES_PAGE_LIMIT } from '../ProjectFilesPanel';
import { ProjectSidebar, REGISTER_FALLBACK_REASON } from '../ProjectSidebar';
import { canUseSystemDirectoryDialog, pickProjectDirectory } from '../pickDirectory';

const fake = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  type Listener = (raw: unknown) => void;
  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const state = {
    projects: [] as unknown[],
    sessions: [] as unknown[],
    cli: [] as unknown[],
    nodes: [] as unknown[],
    serial: 0,
  };
  const listeners = new Map<string, Set<Listener>>();
  /** 以后端 AppError 的序列化形状 reject（与 Tauri invoke 的失败形状一致）。 */
  const reject = (code: string, message: string): never => {
    throw { code, message, retryable: false };
  };
  const isAbsolute = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
  const rootKey = (path: string): string => path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

  const ipc = {
    projectList: vi.fn(async () => clone(state.projects)),
    sessionList: vi.fn(async (_req?: unknown) => clone(state.sessions)),
    cliStatus: vi.fn(async () => clone(state.cli)),
    nodeStatus: vi.fn(async () => clone(state.nodes)),
    projectUpdate: vi.fn(async (req: Row) => {
      const project = (state.projects as Row[]).find((p) => p.id === req.id);
      if (!project) return reject('NOT_FOUND', `项目不存在：${String(req.id)}`);
      for (const [key, value] of Object.entries(req)) {
        if (key !== 'id' && value !== undefined) project[key] = value;
      }
      return clone(project);
    }),
    projectRegister: vi.fn(async (req: { path: string; name?: string }) => {
      const path = req.path.trim();
      if (!isAbsolute(path)) return reject('PROJECT_PATH_INVALID', `项目路径必须是绝对路径：${path || '（空）'}`);
      if ((state.projects as Row[]).some((p) => rootKey(String(p.rootPath)) === rootKey(path))) {
        return reject('PROJECT_ALREADY_REGISTERED', `项目已登记：${path}`);
      }
      state.serial += 1;
      const project = {
        id: `p-new-${state.serial}`,
        name: req.name?.trim() || path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path,
        rootPath: path,
        uiCollapsed: false,
        sortOrder: 10 + state.serial,
        createdAt: Date.now(),
        remoteProjectId: null,
      };
      state.projects.push(project);
      return clone(project);
    }),
    projectUnregister: vi.fn(async (req: { id: string }) => {
      state.projects = (state.projects as Row[]).filter((p) => p.id !== req.id);
      state.sessions = (state.sessions as Row[]).filter((s) => s.projectId !== req.id);
    }),
    projectFiles: vi.fn(async (req: { projectId: string; limit: number; cursor?: string }) => {
      if (!Number.isInteger(req.limit) || req.limit < 1 || req.limit > 200) {
        return reject('INVALID_ARGUMENT', 'limit 为必填项，且必须是 1..200 的整数');
      }
      return {
        items: [
          { relPath: 'README.md', name: 'README.md', kind: 'file', bytes: 128, modifiedAt: null },
          { relPath: 'src', name: 'src', kind: 'dir', bytes: null, modifiedAt: null },
        ],
        nextCursor: null,
        truncated: false,
      };
    }),
    sessionCreate: vi.fn(async (req: { projectId: string; title?: string }) => {
      state.serial += 1;
      const summary = {
        id: `s-new-${state.serial}`,
        projectId: req.projectId,
        title: req.title ?? '新会话',
        status: 'idle',
        updatedAt: Date.now(),
        lastReplyPreview: null,
        activeSpanCount: 0,
        lastErrorCode: null,
      };
      state.sessions.push(summary);
      return clone(summary);
    }),
  };

  /** getBackend() 的桩：只提供事件监听（命令一律经上面的 ipc 对象）。 */
  const backend = {
    kind: 'mock' as const,
    devHints: null,
    invoke: () => Promise.reject({ code: 'NOT_IMPLEMENTED', message: 'test backend', retryable: false }),
    listen: (event: string, handler: Listener) => {
      const set = listeners.get(event) ?? new Set<Listener>();
      listeners.set(event, set);
      set.add(handler);
      return Promise.resolve(() => {
        set.delete(handler);
      });
    },
  };

  /** 推送一个后端事件（信封 `{ v: 1, ts, data }`，由 events.ts 统一解包）。 */
  const emit = (event: string, data: unknown): void => {
    for (const handler of [...(listeners.get(event) ?? [])]) handler({ v: 1, ts: Date.now(), data: clone(data) });
  };

  return { state, ipc, backend, listeners, emit };
});

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
  getBackend: () => Promise.resolve(fake.backend),
}));

vi.mock('../pickDirectory', () => ({
  canUseSystemDirectoryDialog: vi.fn(() => false),
  pickProjectDirectory: vi.fn(async () => null),
}));

/* ───────────────────────── fixture ───────────────────────── */

const MIN = 60_000;

function seedProjects(): Project[] {
  const row = (id: string, name: string, sortOrder: number, patch: Partial<Project> = {}): Project => ({
    id,
    name,
    rootPath: `D:\\work\\${name}`,
    uiCollapsed: false,
    sortOrder,
    createdAt: sortOrder,
    remoteProjectId: null,
    ...patch,
  });
  return [
    row('p1', 'arrangement-studio', 0, { remoteProjectId: 'arr-m1' }),
    row('p2', 'order-service', 1),
    row('p3', 'legacy-tools', 2, { uiCollapsed: true }),
  ];
}

/** 时间相对「当前」生成（每个测试重新生成），相对时间文案稳定。 */
function seedSessions(): SessionSummary[] {
  const now = Date.now();
  const row = (
    id: string,
    projectId: string,
    title: string,
    status: SessionSummary['status'],
    minutesAgo: number,
    patch: Partial<SessionSummary> = {},
  ): SessionSummary => ({
    id,
    projectId,
    title,
    status,
    updatedAt: now - minutesAgo * MIN,
    lastReplyPreview: null,
    activeSpanCount: status === 'running' ? 1 : 0,
    lastErrorCode: null,
    ...patch,
  });
  return [
    row('s1', 'p1', '梳理 M1 IPC 契约', 'done', 40),
    row('s2', 'p1', 'Claude 远端综合', 'running', 3),
    row('s6', 'p1', '事件订阅排查', 'interrupted', 20, { lastErrorCode: 'CANCELLED_BY_USER' }),
    row('s3', 'p2', '订单导出接口评估', 'done', 90),
    row('s4', 'p2', 'Gemini 审查草案', 'failed', 5, { lastErrorCode: 'AGY_PROXY_PRECONDITION' }),
    row('s5', 'p3', '旧脚本迁移', 'waiting_user', 2 * 24 * 60),
  ];
}

function seedCli(): CliStatus[] {
  const row = (executable: string, patch: Partial<CliStatus> = {}): CliStatus => ({
    executable,
    display: executable,
    resolvedPath: `D:\\bin\\${executable}.exe`,
    programKind: 'exe',
    version: '1.0 (test)',
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...patch,
  });
  return [
    row('agy', { proxyEnv: 'present' }),
    row('codex'),
    // 安全策略的放置规则禁止本机运行 claude：cli_status 即使带回本机 claude 行，也永远不成为胶囊
    row('claude', {
      state: 'unknown',
      resolvedPath: null,
      programKind: null,
      version: null,
      localEnabled: false,
      disabledReason: POLICY_DENIED_REASON,
    }),
    // 远端传输的通道行（executable = 传输 ID）：状态并入远端算力池胶囊的悬停说明，本身不成为胶囊
    row('ssh'),
  ];
}

/** 中立节点样本：local 为本机节点，其余经 ssh 传输接入；只有 remote-mac-a 声明可承载 claude。 */
function seedNodes(): NodeStatus[] {
  const row = (id: string, patch: Partial<NodeStatus> = {}): NodeStatus => ({
    id,
    display: id,
    runner: 'ssh',
    enabled: true,
    online: true,
    agents: [],
    providers: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    ...patch,
  });
  return [
    row('local', { display: 'Local', runner: 'local', agents: ['agy', 'codex'] }),
    row('remote-mac-a', { agents: ['claude'], providers: ['anthropic'] }),
    row('remote-mac-b', { enabled: false, online: null }),
  ];
}

/** 远端算力池胶囊（claude@remote）在默认样本下的名称：可承载 claude 的远端节点只有 remote-mac-a。 */
const REMOTE_CLAUDE_PILL = 'Claude@remote-mac-a';

const READY_CONTEXT: ShellContextValue = {
  boot: {
    phase: 'ready',
    info: {
      version: '1.0.0+test',
      ipcVersion: 1,
      dataDir: '',
      dbPath: '',
      aliasesPath: '',
      platform: 'windows-x86_64 (test)',
    },
    hints: null,
    settings: null,
    settingsError: null,
  },
  mode: 'mock',
  firstPaint: null,
  readyError: null,
  fonts: 'loaded',
  retryBoot: () => undefined,
};

/**
 * FE-09：`cli:status` / `node:status` / `session:changed` 由壳层全局事件桥只订阅一次（AppShell 挂载
 * useGlobalEventBridge），侧栏组件本身不再订阅；测试按生产结构同时挂载事件桥。
 */
function GlobalEvents({ enabled }: { enabled: boolean }) {
  useGlobalEventBridge(enabled);
  return null;
}

function renderSidebar(context: ShellContextValue = READY_CONTEXT) {
  return render(
    <ShellContext.Provider value={context}>
      <GlobalEvents enabled={context.boot.phase === 'ready'} />
      <ProjectSidebar />
      <DrawerSlot />
    </ShellContext.Provider>,
  );
}

function treeKeys(): (string | undefined)[] {
  return within(screen.getByRole('tree')).getAllByRole('treeitem').map((el) => el.dataset.treeKey);
}

function itemByKey(key: string): HTMLElement {
  const element = screen.getByRole('tree').querySelector<HTMLElement>(`[data-tree-key="${key}"]`);
  if (!element) throw new Error(`treeitem ${key} 未渲染`);
  return element;
}

function press(key: string, init: { shiftKey?: boolean } = {}): void {
  const target = document.activeElement;
  if (!target) throw new Error('没有聚焦的元素');
  fireEvent.keyDown(target, { key, ...init });
}

function openMenu(projectName: string): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: `项目菜单：${projectName}` }));
  return screen.getByRole('menu', { name: `项目菜单：${projectName}` });
}

function toastTitles(): string[] {
  return useToastStore.getState().toasts.map((t) => t.title);
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  fake.state.projects = seedProjects();
  fake.state.sessions = seedSessions();
  fake.state.cli = seedCli();
  fake.state.nodes = seedNodes();
  fake.state.serial = 0;
  fake.listeners.clear();
  vi.mocked(canUseSystemDirectoryDialog).mockReset().mockReturnValue(false);
  vi.mocked(pickProjectDirectory).mockReset().mockResolvedValue(null);
  resetWorkspaceStore();
  resetCliStatusStore();
  resetUiStore();
  useToastStore.getState().clear();
});

afterEach(() => {
  cleanup();
  resetEventHub();
  resetWorkspaceStore();
  Reflect.deleteProperty(window.navigator, 'clipboard');
});

/* ───────────────────────── 分组树与 ARIA ───────────────────────── */

describe('ProjectSidebar · 项目分组与会话树（ARIA tree）', () => {
  it('按项目分组：role=tree / treeitem（aria-level / aria-expanded / aria-selected）、状态点 role=img、相对时间；roving tabindex 只有一个入口', async () => {
    renderSidebar();
    const tree = await screen.findByRole('tree', { name: '项目与会话' });
    expect(treeKeys()).toEqual(['p:p1', 's:s2', 's:s6', 's:s1', 'p:p2', 's:s4', 's:s3', 'p:p3']);

    const p1 = within(tree).getByRole('treeitem', { name: 'arrangement-studio' });
    const p2 = within(tree).getByRole('treeitem', { name: 'order-service' });
    const p3 = within(tree).getByRole('treeitem', { name: 'legacy-tools' });
    expect([p1, p2, p3].map((el) => el.getAttribute('aria-level'))).toEqual(['1', '1', '1']);
    expect([p1, p2, p3].map((el) => el.getAttribute('aria-expanded'))).toEqual(['true', 'true', 'false']);
    expect(p1.querySelector('.proj-cnt')?.textContent).toBe('3');
    expect(within(p2).getByRole('img', { name: '有失败或中断的会话' })).toBeTruthy();
    expect(within(p3).getByRole('img', { name: '有等你回答的会话' })).toBeTruthy();
    const p1Description = document.getElementById(p1.getAttribute('aria-describedby') ?? '')?.textContent ?? '';
    expect(p1Description).toContain('3 个会话');
    expect(p1Description).toContain('1 个在跑');
    expect(p1Description).toContain('已关联远端项目 arr-m1');

    // 会话行：状态点（running 脉冲 / interrupted 空心环 / failed 带错误码 / done）+ 标题 + 相对时间
    const s2 = within(tree).getByRole('treeitem', { name: 'Claude 远端综合，在跑，3 分钟前' });
    expect(s2.getAttribute('aria-level')).toBe('2');
    expect(s2.getAttribute('aria-selected')).toBe('false');
    expect(within(s2).getByRole('img', { name: '在跑' }).getAttribute('class')).toContain('pulse');
    const s6 = within(tree).getByRole('treeitem', { name: '事件订阅排查，已中断（CANCELLED_BY_USER），20 分钟前' });
    expect(within(s6).getByRole('img', { name: '已中断（CANCELLED_BY_USER）' }).getAttribute('class')).toContain('ring');
    const s4 = within(tree).getByRole('treeitem', { name: 'Gemini 审查草案，失败（AGY_PROXY_PRECONDITION），5 分钟前' });
    expect(s4.getAttribute('data-status')).toBe('failed');
    const s1 = within(tree).getByRole('treeitem', { name: '梳理 M1 IPC 契约，已完成，40 分钟前' });
    expect(within(s1).getByText('40 分钟前').tagName).toBe('TIME');
    expect(within(s1).getByRole('img', { name: '已完成' })).toBeTruthy();

    const tabbable = within(tree)
      .getAllByRole('treeitem')
      .filter((el) => el.tabIndex === 0);
    expect(tabbable).toEqual([p1]);
    expect(screen.getByText('3', { selector: '.side-count' })).toBeTruthy();
    expect(fake.ipc.projectList).toHaveBeenCalledTimes(1);
    expect(fake.ipc.sessionList).toHaveBeenCalledTimes(1);
  });

  it('键盘：↑/↓ 移动（不循环）、Home / End 首尾；→ 展开 / 进入首个会话，← 折叠 / 回到父项目；roving tabindex 跟随焦点；折叠经防抖 project_update{ uiCollapsed } 写库', async () => {
    renderSidebar();
    await screen.findByRole('tree');

    act(() => itemByKey('p:p1').focus());
    press('ArrowUp'); // 顶端不循环
    expect(document.activeElement).toBe(itemByKey('p:p1'));
    press('ArrowDown');
    expect(document.activeElement).toBe(itemByKey('s:s2'));
    expect(itemByKey('s:s2').tabIndex).toBe(0);
    expect(itemByKey('p:p1').tabIndex).toBe(-1);
    press('ArrowDown');
    expect(document.activeElement).toBe(itemByKey('s:s6'));
    press('ArrowUp');
    expect(document.activeElement).toBe(itemByKey('s:s2'));
    press('ArrowLeft'); // 会话 → 所属项目
    expect(document.activeElement).toBe(itemByKey('p:p1'));

    press('End');
    expect(document.activeElement).toBe(itemByKey('p:p3'));
    press('ArrowDown'); // 末端不循环
    expect(document.activeElement).toBe(itemByKey('p:p3'));
    press('ArrowRight'); // 折叠的项目 → 展开，焦点不动
    expect(itemByKey('p:p3').getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(itemByKey('p:p3'));
    press('ArrowRight'); // 已展开 → 第一个会话
    expect(document.activeElement).toBe(itemByKey('s:s5'));

    press('Home');
    expect(document.activeElement).toBe(itemByKey('p:p1'));
    press('ArrowLeft'); // 已展开 → 折叠
    expect(itemByKey('p:p1').getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('tree').querySelector('[data-tree-key="s:s2"]')).toBeNull();
    press('ArrowDown'); // 折叠后跳过其会话
    expect(document.activeElement).toBe(itemByKey('p:p2'));
    const tabbable = within(screen.getByRole('tree'))
      .getAllByRole('treeitem')
      .filter((el) => el.tabIndex === 0);
    expect(tabbable).toEqual([itemByKey('p:p2')]);

    await waitFor(() => expect(fake.ipc.projectUpdate).toHaveBeenCalledWith({ id: 'p1', uiCollapsed: true }));
    expect(fake.ipc.projectUpdate).toHaveBeenCalledWith({ id: 'p3', uiCollapsed: false });
  });

  it('Enter 打开会话（aria-selected、URL ?session=、切到对话视图）；点击会话同样选中；Enter / Space / 点击项目头切换折叠', async () => {
    act(() => useUiStore.getState().setView('board'));
    renderSidebar();
    const tree = await screen.findByRole('tree');

    const s4 = within(tree).getByRole('treeitem', { name: /^Gemini 审查草案，/ });
    act(() => s4.focus());
    press('Enter');
    expect(s4.getAttribute('aria-selected')).toBe('true');
    expect(s4.className).toContain('active');
    expect(useWorkspaceStore.getState()).toMatchObject({ activeSessionId: 's4', activeProjectId: 'p2' });
    expect(new URLSearchParams(window.location.search).get('session')).toBe('s4');
    expect(useUiStore.getState().view).toBe('chat');
    expect(
      within(tree)
        .getAllByRole('treeitem')
        .filter((el) => el.getAttribute('aria-selected') === 'true'),
    ).toEqual([s4]);

    fireEvent.click(within(tree).getByRole('treeitem', { name: /^梳理 M1 IPC 契约，/ }));
    expect(useWorkspaceStore.getState().activeSessionId).toBe('s1');
    expect(s4.getAttribute('aria-selected')).toBe('false');
    expect(new URLSearchParams(window.location.search).get('session')).toBe('s1');

    const p3 = within(tree).getByRole('treeitem', { name: 'legacy-tools' });
    act(() => p3.focus());
    press('Enter');
    expect(p3.getAttribute('aria-expanded')).toBe('true');
    const s5 = within(p3).getByRole('treeitem', { name: /^旧脚本迁移，等你回答，/ });
    expect(within(s5).getByRole('img', { name: '等你回答' }).getAttribute('class')).toContain('breathe');
    press(' ');
    expect(p3.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(p3.querySelector('.proj-header') as HTMLElement);
    expect(p3.getAttribute('aria-expanded')).toBe('true');
  });

  it('Shift+F10 打开所属项目的 ⋯ 菜单（菜单内 ↑/↓/End 循环移动）；Esc 关闭并把焦点还给 treeitem', async () => {
    renderSidebar();
    const tree = await screen.findByRole('tree');
    // CLI 快照就绪后才能判断条件菜单项（存在任一启用的远端节点）
    await screen.findByRole('button', { name: `${REMOTE_CLAUDE_PILL}：在线。打开算力池` });

    const s4 = within(tree).getByRole('treeitem', { name: /^Gemini 审查草案，/ });
    act(() => s4.focus());
    press('F10', { shiftKey: true });
    const menu = screen.getByRole('menu', { name: '项目菜单：order-service' });
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((el) => el.querySelector('.proj-menu-label')?.textContent)).toEqual([
      '新建会话',
      '打开项目文件',
      '复制路径',
      '关联远端项目 ID',
      '移除项目…',
    ]);
    expect(document.activeElement).toBe(items[0]);
    press('ArrowDown');
    expect(document.activeElement).toBe(items[1]);
    press('End');
    expect(document.activeElement).toBe(items[4]);
    press('ArrowDown'); // 菜单循环
    expect(document.activeElement).toBe(items[0]);
    press('Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(s4);
  });
});

/* ───────────────────────── 筛选 ───────────────────────── */

describe('ProjectSidebar · 关键字筛选与「仅在跑 / 待处理」', () => {
  it('关键字实时过滤（会话标题命中只留命中行 / 项目名命中保留整组并展开），一键清空、Esc 清空、↓ 进入树；无匹配空态与「清除筛选」', async () => {
    renderSidebar();
    await screen.findByRole('tree');
    const search = screen.getByRole('searchbox', { name: '搜索项目或会话' }) as HTMLInputElement;

    fireEvent.change(search, { target: { value: 'IPC' } });
    expect(treeKeys()).toEqual(['p:p1', 's:s1']);
    expect(screen.getByText('显示 1 / 6')).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'arrangement-studio' }).querySelector('.proj-cnt')?.textContent).toBe('1/3');

    fireEvent.change(search, { target: { value: 'legacy' } });
    expect(treeKeys()).toEqual(['p:p3', 's:s5']); // uiCollapsed=true 的项目在筛选期间展开

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(search.value).toBe('');
    expect(document.activeElement).toBe(search);
    expect(treeKeys()).toHaveLength(8);

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByText('没有匹配「zzz」的项目或会话')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(search.value).toBe('');
    expect(treeKeys()).toHaveLength(8);

    fireEvent.change(search, { target: { value: 'order' } });
    expect(treeKeys()).toEqual(['p:p2', 's:s4', 's:s3']);
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search.value).toBe('');
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(itemByKey('p:p1'));
  });

  it('「仅在跑 / 待处理」开关：计数提示、只保留在跑 / 等你回答 / 失败 / 中断（折叠项目随之展开）、可与关键字叠加；镜像写入 localStorage；收起筛选面板同时清除条件', async () => {
    renderSidebar();
    await screen.findByRole('tree');
    const toggle = screen.getByRole('switch', { name: /仅在跑 \/ 待处理/ });
    const count = toggle.querySelector('.filter-count') as HTMLElement;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(count.textContent).toBe('4');
    expect(count.className).toContain('lit');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(treeKeys()).toEqual(['p:p1', 's:s2', 's:s6', 'p:p2', 's:s4', 'p:p3', 's:s5']);
    expect(screen.getByText('显示 4 / 6')).toBeTruthy();
    expect(JSON.parse(window.localStorage.getItem(SIDEBAR_FILTER_STORAGE_KEY) ?? 'null')).toEqual({
      open: true,
      onlyActive: true,
    });

    const search = screen.getByRole('searchbox', { name: '搜索项目或会话' }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'order' } });
    expect(treeKeys()).toEqual(['p:p2', 's:s4']);
    fireEvent.change(search, { target: { value: 'IPC' } });
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByText('没有匹配「IPC」的项目或会话')).toBeTruthy();
    expect(screen.getByText('已同时启用「仅在跑 / 待处理」，可放宽条件后重试。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '清除' })); // 摘要里的「清除」一次清掉关键字与开关
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(search.value).toBe('');
    expect(treeKeys()).toHaveLength(8);

    fireEvent.click(toggle);
    const filterButton = screen.getByRole('button', { name: '筛选项目或会话' });
    expect(filterButton.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(filterButton);
    expect(filterButton.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(useWorkspaceStore.getState().onlyActive).toBe(false);
    expect(treeKeys()).toHaveLength(8);
    expect(JSON.parse(window.localStorage.getItem(SIDEBAR_FILTER_STORAGE_KEY) ?? 'null')).toEqual({
      open: false,
      onlyActive: false,
    });
  });

  it('没有任何在跑或待处理的会话时：计数为 0 不点亮，开启后显示专属空态', async () => {
    fake.state.sessions = seedSessions().filter((s) => s.status === 'done');
    renderSidebar();
    await screen.findByRole('tree');
    const toggle = screen.getByRole('switch', { name: /仅在跑 \/ 待处理/ });
    const count = toggle.querySelector('.filter-count') as HTMLElement;
    expect(count.textContent).toBe('0');
    expect(count.className).not.toContain('lit');

    fireEvent.click(toggle);
    expect(screen.queryByRole('tree')).toBeNull();
    expect(screen.getByText('当前没有在跑或待处理的会话')).toBeTruthy();
    expect(screen.getByText('在跑、等你回答、失败或中断的会话会出现在这里。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(screen.getByRole('tree')).toBeTruthy();
  });
});

/* ───────────────────────── 新建会话 ───────────────────────── */

describe('ProjectSidebar · 行内 + 新建会话', () => {
  it('调 session_create{ title: 新会话 }：乐观占位（创建中、不可选、按钮防重复）→ 选中并聚焦新会话，同步 URL ?session=', async () => {
    renderSidebar();
    const tree = await screen.findByRole('tree');
    const add = screen.getByRole('button', { name: '在 order-service 下新建会话' }) as HTMLButtonElement;

    fireEvent.click(add);
    const placeholder = within(tree).getByRole('treeitem', { name: '新会话，创建中…，创建中' });
    expect(placeholder.getAttribute('aria-disabled')).toBe('true');
    expect(placeholder.closest('[data-tree-key="p:p2"]')).toBeTruthy();
    expect(add.disabled).toBe(true);

    const created = await within(tree).findByRole('treeitem', { name: '新会话，未开始，刚刚' });
    expect(within(tree).queryByRole('treeitem', { name: /创建中/ })).toBeNull();
    expect(fake.ipc.sessionCreate).toHaveBeenCalledTimes(1);
    expect(fake.ipc.sessionCreate).toHaveBeenCalledWith({ projectId: 'p2', title: '新会话' });
    expect(created.getAttribute('aria-selected')).toBe('true');
    expect(created.closest('[data-tree-key="p:p2"]')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(created));
    expect(useWorkspaceStore.getState()).toMatchObject({ activeSessionId: 's-new-1', activeProjectId: 'p2' });
    expect(new URLSearchParams(window.location.search).get('session')).toBe('s-new-1');
    expect(add.disabled).toBe(false);
  });

  it('「仅在跑 / 待处理」打开时新建：自动清除筛选以显示并选中新会话；session_create 失败时移除占位并 Toast 提示', async () => {
    renderSidebar();
    await screen.findByRole('tree');
    const toggle = screen.getByRole('switch', { name: /仅在跑 \/ 待处理/ });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: '在 order-service 下新建会话' }));
    const created = await screen.findByRole('treeitem', { name: '新会话，未开始，刚刚' });
    expect(created.getAttribute('aria-selected')).toBe('true');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fake.ipc.sessionCreate.mockRejectedValueOnce({ code: 'NOT_FOUND', message: '项目不存在', retryable: false });
    fireEvent.click(screen.getByRole('button', { name: '在 legacy-tools 下新建会话' }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts[0]).toMatchObject({ title: '新建会话失败', code: 'NOT_FOUND' }),
    );
    expect(screen.queryByRole('treeitem', { name: /创建中/ })).toBeNull();
    expect(useWorkspaceStore.getState().activeSessionId).toBe(created.dataset.treeKey?.slice(2));
  });
});

/* ───────────────────────── ⋯ 菜单 ───────────────────────── */

describe('ProjectSidebar · 项目 ⋯ 菜单', () => {
  it('「打开项目文件」联动 DrawerSlot（files + projectId），project_files 必传 limit（1..=200）；切换项目重新读取；「复制路径」写剪贴板', async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderSidebar();
    await screen.findByRole('tree');

    const trigger = screen.getByRole('button', { name: '项目菜单：order-service' });
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    const menu = openMenu('order-service');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(within(menu).getByRole('menuitem', { name: /^打开项目文件/ }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: 'order-service' }));
    expect(useUiStore.getState()).toMatchObject({ drawer: 'files', drawerProjectId: 'p2' });

    const list = await screen.findByRole('list', { name: 'order-service 的项目文件' });
    expect(within(list).getByText('README.md')).toBeTruthy();
    expect(fake.ipc.projectFiles).toHaveBeenCalledWith({ projectId: 'p2', limit: FILES_PAGE_LIMIT });
    const { limit } = fake.ipc.projectFiles.mock.calls[0][0];
    expect(limit).toBeGreaterThanOrEqual(1);
    expect(limit).toBeLessThanOrEqual(LIMITS.projectFilesPageMax);

    fireEvent.click(within(openMenu('arrangement-studio')).getByRole('menuitem', { name: /^打开项目文件/ }));
    expect(useUiStore.getState()).toMatchObject({ drawer: 'files', drawerProjectId: 'p1' });
    await screen.findByRole('list', { name: 'arrangement-studio 的项目文件' });
    expect(fake.ipc.projectFiles).toHaveBeenLastCalledWith({ projectId: 'p1', limit: FILES_PAGE_LIMIT });

    fireEvent.click(within(openMenu('order-service')).getByRole('menuitem', { name: /^复制路径/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('D:\\work\\order-service'));
    await waitFor(() => expect(toastTitles()).toContain('已复制项目路径'));
  });

  it('「关联远端项目 ID」：仅在有任一启用的远端节点（任意非本机传输）或已关联时出现；输入校验提示；保存调 project_update{ remoteProjectId }，解除关联传 null', async () => {
    renderSidebar();
    await screen.findByRole('tree');
    await screen.findByRole('button', { name: `${REMOTE_CLAUDE_PILL}：在线。打开算力池` });
    await waitFor(() => expect(fake.listeners.get('node:status')?.size ?? 0).toBe(1));

    // 没有启用的远端节点：未关联的项目不出现该项；已关联的项目仍可修改
    act(() => fake.emit('node:status', seedNodes().map((n) => (n.runner === 'local' ? n : { ...n, enabled: false }))));
    expect(within(openMenu('order-service')).queryByRole('menuitem', { name: /远端项目/ })).toBeNull();
    press('Escape');
    expect(within(openMenu('arrangement-studio')).getByRole('menuitem', { name: /^修改远端项目关联/ })).toBeTruthy();
    press('Escape');

    act(() => fake.emit('node:status', seedNodes()));
    fireEvent.click(within(openMenu('order-service')).getByRole('menuitem', { name: /^关联远端项目 ID/ }));
    const dialog = screen.getByRole('dialog', { name: '关联远端项目 ID' });
    const input = within(dialog).getByRole('textbox', { name: '远端项目 ID' });
    expect(document.activeElement).toBe(input);
    const save = within(dialog).getByRole('button', { name: '保存关联' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'bad id!' } });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(within(dialog).getByText('格式不正确：只允许字母、数字与 . _ : -，长度 1–128。')).toBeTruthy();
    expect(save.disabled).toBe(true);

    fireEvent.change(input, { target: { value: ' order-svc ' } });
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.ipc.projectUpdate).toHaveBeenCalledWith({ id: 'p2', remoteProjectId: 'order-svc' });
    expect(useWorkspaceStore.getState().projects.find((p) => p.id === 'p2')?.remoteProjectId).toBe('order-svc');
    expect(useToastStore.getState().toasts[0]).toMatchObject({
      title: '已关联远端项目',
      message: 'order-service → order-svc',
    });

    fireEvent.click(within(openMenu('arrangement-studio')).getByRole('menuitem', { name: /^修改远端项目关联/ }));
    const unlink = screen.getByRole('dialog', { name: '关联远端项目 ID' });
    expect((within(unlink).getByRole('textbox', { name: '远端项目 ID' }) as HTMLInputElement).value).toBe('arr-m1');
    fireEvent.click(within(unlink).getByRole('button', { name: '解除关联' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.ipc.projectUpdate).toHaveBeenLastCalledWith({ id: 'p1', remoteProjectId: null });
    expect(useWorkspaceStore.getState().projects.find((p) => p.id === 'p1')?.remoteProjectId).toBeNull();
    expect(toastTitles()).toContain('已解除远端项目关联');
  });

  it('「移除项目…」：安全浮层提示永不删盘（在跑会话给出警告）；Esc / 取消不调用；确认后 project_unregister、从树中移除并关闭该项目的文件抽屉', async () => {
    renderSidebar();
    await screen.findByRole('tree');

    fireEvent.click(within(openMenu('arrangement-studio')).getByRole('menuitem', { name: /^移除项目…/ }));
    const busy = screen.getByRole('dialog', { name: '移除项目登记' });
    expect(within(busy).getByText('该项目仍有 1 个会话在运行，后端会拒绝移除，请先取消运行。')).toBeTruthy();
    fireEvent.click(within(busy).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => useUiStore.getState().openProjectFiles('p2'));
    const p2 = screen.getByRole('treeitem', { name: 'order-service' });
    fireEvent.click(within(openMenu('order-service')).getByRole('menuitem', { name: /^移除项目…/ }));
    let dialog = screen.getByRole('dialog', { name: '移除项目登记' });
    expect(within(dialog).getByText(/永不删除磁盘文件/)).toBeTruthy();
    expect(within(dialog).getByText('D:\\work\\order-service')).toBeTruthy();
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(cancel, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(p2);
    expect(fake.ipc.projectUnregister).not.toHaveBeenCalled();

    fireEvent.click(within(openMenu('order-service')).getByRole('menuitem', { name: /^移除项目…/ }));
    dialog = screen.getByRole('dialog', { name: '移除项目登记' });
    fireEvent.click(within(dialog).getByRole('button', { name: '移除登记' }));
    await waitFor(() => expect(screen.queryByRole('treeitem', { name: 'order-service' })).toBeNull());
    expect(fake.ipc.projectUnregister).toHaveBeenCalledWith({ id: 'p2' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useUiStore.getState().drawer).toBeNull();
    expect(toastTitles()).toContain('已移除项目登记');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: 'arrangement-studio' })));
  });
});

/* ───────────────────────── 登记项目 ───────────────────────── */

describe('ProjectSidebar · 「+ 登记项目」', () => {
  it('dev:mock / 浏览器降级为内联路径浮层：PROJECT_PATH_INVALID 提示、PROJECT_ALREADY_REGISTERED 可定位已登记项目；成功后插入并聚焦新项目', async () => {
    renderSidebar();
    await screen.findByRole('tree');
    const registerButton = screen.getByRole('button', { name: '登记项目目录' });

    fireEvent.click(registerButton);
    expect(pickProjectDirectory).not.toHaveBeenCalled();
    let dialog = screen.getByRole('dialog', { name: '登记项目目录' });
    expect(within(dialog).getByText(REGISTER_FALLBACK_REASON)).toBeTruthy();
    const pathInput = within(dialog).getByRole('textbox', { name: '项目目录（绝对路径）' });
    expect(document.activeElement).toBe(pathInput);
    const submit = within(dialog).getByRole('button', { name: '登记项目' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(pathInput, { target: { value: 'relative\\repo' } });
    fireEvent.click(submit);
    expect(await within(dialog).findByText('PROJECT_PATH_INVALID')).toBeTruthy();
    expect(pathInput.getAttribute('aria-invalid')).toBe('true');
    expect(within(dialog).getByText('请填写本机已存在目录的绝对路径，例如 D:\\work\\my-repo。')).toBeTruthy();

    fireEvent.change(pathInput, { target: { value: 'd:/WORK/order-service/' } });
    fireEvent.click(submit);
    expect(await within(dialog).findByText('PROJECT_ALREADY_REGISTERED')).toBeTruthy();
    expect(within(dialog).getByText(/该目录已经登记过了/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '定位到「order-service」' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: 'order-service' })));

    fireEvent.click(registerButton);
    dialog = screen.getByRole('dialog', { name: '登记项目目录' });
    fireEvent.change(within(dialog).getByRole('textbox', { name: '项目目录（绝对路径）' }), {
      target: { value: 'D:\\work\\new-repo' },
    });
    fireEvent.change(within(dialog).getByRole('textbox', { name: '显示名称（可选）' }), { target: { value: '新仓库' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '登记项目' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(fake.ipc.projectRegister).toHaveBeenLastCalledWith({ path: 'D:\\work\\new-repo', name: '新仓库' });
    const created = screen.getByRole('treeitem', { name: '新仓库' });
    await waitFor(() => expect(document.activeElement).toBe(created));
    expect(toastTitles()).toContain('已登记项目');
    expect(screen.getByText('4', { selector: '.side-count' })).toBeTruthy();
  });

  it('桌面壳优先系统目录对话框：选中即 project_register；取消不登记；所选目录登记失败时带路径与错误打开浮层；对话框调用失败时说明原因并降级', async () => {
    vi.mocked(canUseSystemDirectoryDialog).mockReturnValue(true);
    renderSidebar();
    await screen.findByRole('tree');
    const registerButton = screen.getByRole('button', { name: '登记项目目录' }) as HTMLButtonElement;

    vi.mocked(pickProjectDirectory).mockResolvedValueOnce('D:\\work\\picked-repo');
    fireEvent.click(registerButton);
    expect(await screen.findByRole('treeitem', { name: 'picked-repo' })).toBeTruthy();
    expect(fake.ipc.projectRegister).toHaveBeenCalledWith({ path: 'D:\\work\\picked-repo' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(registerButton.disabled).toBe(false));

    vi.mocked(pickProjectDirectory).mockResolvedValueOnce(null); // 用户取消
    fireEvent.click(registerButton);
    await waitFor(() => expect(pickProjectDirectory).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(registerButton.disabled).toBe(false));
    expect(fake.ipc.projectRegister).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();

    vi.mocked(pickProjectDirectory).mockResolvedValueOnce('D:\\work\\order-service'); // 已登记
    fireEvent.click(registerButton);
    const dialog = await screen.findByRole('dialog', { name: '登记项目目录' });
    expect(within(dialog).getByText('系统对话框所选目录未能登记，可修改路径后重试。')).toBeTruthy();
    expect((within(dialog).getByRole('textbox', { name: '项目目录（绝对路径）' }) as HTMLInputElement).value).toBe(
      'D:\\work\\order-service',
    );
    expect(within(dialog).getByText('PROJECT_ALREADY_REGISTERED')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    await waitFor(() => expect(registerButton.disabled).toBe(false));
    vi.mocked(pickProjectDirectory).mockRejectedValueOnce(new Error('dialog.open not allowed'));
    fireEvent.click(registerButton);
    const fallback = await screen.findByRole('dialog', { name: '登记项目目录' });
    expect(within(fallback).getByText(/系统目录对话框调用失败（dialog\.open not allowed）/)).toBeTruthy();
  });
});

/* ───────────────────────── CLI 胶囊 ───────────────────────── */

describe('ProjectSidebar · 底部 CLI 状态胶囊', () => {
  it('本机 agy / codex + 远端算力池 claude@remote（本机 claude 与传输通道行都不成为胶囊）；点击任一胶囊打开 NodesModal（ui.modal = nodes）', async () => {
    renderSidebar();
    const group = screen.getByRole('group', { name: 'CLI 与远端节点状态' });
    await within(group).findByRole('button', { name: `${REMOTE_CLAUDE_PILL}：在线。打开算力池` });
    const pills = within(group).getAllByRole('button');
    expect(pills.map((el) => el.getAttribute('data-pill'))).toEqual(['agy', 'codex', 'claude@remote']);
    expect(pills.map((el) => el.querySelector('.cli-p-name')?.textContent)).toEqual(['agy', 'codex', REMOTE_CLAUDE_PILL]);
    expect(pills.map((el) => el.getAttribute('aria-label'))).toEqual([
      'agy：就绪。打开算力池',
      'codex：就绪。打开算力池',
      `${REMOTE_CLAUDE_PILL}：在线。打开算力池`,
    ]);
    // 远端胶囊悬停：逐节点状态 + 传输通道行状态；不夹带本机 claude 的策略锁定原因
    const remoteTitle = pills[2].getAttribute('title') ?? '';
    expect(remoteTitle).toContain('remote-mac-a：在线');
    expect(remoteTitle).toContain('远端传输 ssh：ready');
    expect(remoteTitle).not.toContain(POLICY_DENIED_REASON);
    expect(fake.ipc.cliStatus).toHaveBeenCalledTimes(1);
    expect(fake.ipc.nodeStatus).toHaveBeenCalledTimes(1);

    expect(useUiStore.getState().modal).toBeNull();
    fireEvent.click(pills[2]);
    expect(useUiStore.getState().modal).toBe('nodes');
    act(() => useUiStore.getState().closeModal());
    fireEvent.click(pills[0]);
    expect(useUiStore.getState().modal).toBe('nodes');
  });

  it('workflowCliPills：固定胶囊已覆盖的工具与远端传输通道不生成动态胶囊；只为自定义流程引用、本机已启用的其他 CLI 生成', () => {
    const nodes = seedNodes();
    const cli = [...seedCli(), { ...seedCli()[1], executable: 'gemini', display: 'Gemini CLI' }];
    expect([...fixedPillExecutables(nodes)].sort()).toEqual(['agy', 'claude', 'codex', 'ssh']);

    const workflow = {
      builtin: false,
      nodes: ['ssh', 'claude', 'agy', 'gemini'].map((driverId) => ({ binding: { driverId, deviceId: null } })),
    } as unknown as WorkflowTemplateSpec;
    const pills = workflowCliPills(cli, [workflow], nodes);
    expect(pills.map((pill) => pill.id)).toEqual(['workflow:gemini']);
    expect(pills[0]).toMatchObject({ label: 'Gemini CLI', tone: 'ok', stateLabel: '就绪', running: 0 });
    expect(pills[0].detail).toContain('设备：自动匹配设备');
    // 内置模板不生成动态胶囊；cli_status 未就绪时同样没有
    expect(workflowCliPills(cli, [{ ...workflow, builtin: true }], nodes)).toEqual([]);
    expect(workflowCliPills(null, [workflow], nodes)).toEqual([]);
  });

  it('cli:status / node:status 事件整表替换：运行数（脉冲）、远端离线、CLI 缺失实时反映到胶囊', async () => {
    renderSidebar();
    await screen.findByRole('button', { name: `${REMOTE_CLAUDE_PILL}：在线。打开算力池` });
    await waitFor(() => {
      expect(fake.listeners.get('cli:status')?.size ?? 0).toBe(1);
      expect(fake.listeners.get('node:status')?.size ?? 0).toBe(1);
    });

    act(() => fake.emit('node:status', seedNodes().map((n) => (n.id === 'remote-mac-a' ? { ...n, online: false } : n))));
    expect(screen.getByRole('button', { name: `${REMOTE_CLAUDE_PILL}：离线。打开算力池` }).getAttribute('data-tone')).toBe('err');

    act(() =>
      fake.emit(
        'cli:status',
        seedCli().map((c) =>
          c.executable === 'agy' ? { ...c, runningSpans: 2 } : c.executable === 'codex' ? { ...c, state: 'missing' } : c,
        ),
      ),
    );
    const agy = screen.getByRole('button', { name: 'agy：运行 2。打开算力池' });
    expect(agy.querySelector('.cli-p-count')?.textContent).toBe('2');
    expect(agy.querySelector('.dot')?.getAttribute('class')).toContain('pulse');
    expect(screen.getByRole('button', { name: 'codex：未找到。打开算力池' }).getAttribute('data-tone')).toBe('err');
  });
});

/* ───────────────────────── 事件 / URL / 失败态 ───────────────────────── */

describe('ProjectSidebar · 会话事件、URL 恢复与失败态', () => {
  it('冷启动 ?session= 在会话列表就绪后恢复选中并临时展开所在项目（不写库）；session:changed 增量更新 / 新增会话行', async () => {
    window.history.replaceState(null, '', '/?stage=chat&session=s5');
    resetWorkspaceStore();
    renderSidebar();
    const s5 = await screen.findByRole('treeitem', { name: /^旧脚本迁移，等你回答，/ });
    expect(s5.getAttribute('aria-selected')).toBe('true');
    expect(s5.tabIndex).toBe(0);
    expect(screen.getByRole('treeitem', { name: 'legacy-tools' }).getAttribute('aria-expanded')).toBe('true');
    expect(useWorkspaceStore.getState().activeProjectId).toBe('p3');
    expect(pendingCollapseSync()).toEqual({});

    await waitFor(() => expect(fake.listeners.get('session:changed')?.size ?? 0).toBe(1));
    const s3 = seedSessions().find((s) => s.id === 's3') as SessionSummary;
    act(() => fake.emit('session:changed', { ...s3, status: 'running', activeSpanCount: 1, updatedAt: Date.now() }));
    expect(screen.getByRole('treeitem', { name: '订单导出接口评估，在跑，刚刚' })).toBeTruthy();

    act(() =>
      fake.emit('session:changed', {
        ...s3,
        id: 's9',
        title: '事件新增的会话',
        status: 'idle',
        activeSpanCount: 0,
        updatedAt: Date.now(),
      }),
    );
    const s9 = screen.getByRole('treeitem', { name: '事件新增的会话，未开始，刚刚' });
    expect(s9.closest('[data-tree-key="p:p2"]')).toBeTruthy();
    expect(fake.ipc.projectUpdate).not.toHaveBeenCalled();
  });

  it('project_list 失败显示可重试 ErrorCard；session_list 失败时项目分组照常显示并可单独重试', async () => {
    const dbError = { code: 'DB_ERROR', message: 'database is locked', retryable: true };
    fake.ipc.projectList.mockRejectedValueOnce(dbError);
    fake.ipc.sessionList.mockRejectedValueOnce(dbError).mockRejectedValueOnce(dbError);
    renderSidebar();

    const card = await screen.findByRole('alert');
    expect(within(card).getByText('DB_ERROR')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '重试' }));
    await screen.findByRole('tree');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/会话列表读取失败/)).toBeTruthy();
    expect(treeKeys()).toEqual(['p:p1', 'p:p2', 'p:p3']);

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(treeKeys()).toHaveLength(8));
    expect(screen.queryByText(/会话列表读取失败/)).toBeNull();
    expect(fake.ipc.sessionList).toHaveBeenCalledTimes(3);
  });

  it('boot 未就绪：骨架行且不发起任何 IPC；boot 失败：显示未连接，CLI 胶囊为「未连接」', () => {
    const { rerender } = renderSidebar({ ...READY_CONTEXT, boot: { phase: 'booting' } });
    expect(document.querySelector('.proj-skeleton')).toBeTruthy();
    expect(screen.getByText('CONNECTING')).toBeTruthy();

    rerender(
      <ShellContext.Provider
        value={{
          ...READY_CONTEXT,
          boot: { phase: 'failed', error: new AppError('CLIENT_IPC_UNAVAILABLE', '未检测到 Tauri 运行时') },
        }}
      >
        <ProjectSidebar />
        <DrawerSlot />
      </ShellContext.Provider>,
    );
    expect(screen.getByText('未连接到桌面后端')).toBeTruthy();
    expect(screen.getByText('OFFLINE')).toBeTruthy();
    // M0·F07 R1 m3：未连接时没有节点快照与配置可推导——不以固定厂商名占远端胶囊位，只保留本机固定胶囊
    expect(document.querySelector('[data-pill$="@remote"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'agy：未连接。打开算力池' })).toBeTruthy();
    expect(fake.ipc.projectList).not.toHaveBeenCalled();
    expect(fake.ipc.sessionList).not.toHaveBeenCalled();
    expect(fake.ipc.cliStatus).not.toHaveBeenCalled();
    expect(fake.ipc.nodeStatus).not.toHaveBeenCalled();
  });
});
