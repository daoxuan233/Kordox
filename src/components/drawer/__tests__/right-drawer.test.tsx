/**
 * FE-06 RightDrawer 组件测试：
 * - 左边框调宽：键盘（← 加宽 / → 收窄 / Shift 大步进 / Home / End / Enter 恢复 400px）、拖拽（pointer 事件，
 *   拖拽中不落盘、松手后写 localStorage 镜像 + 防抖 settings_update）、双击恢复；
 * - Esc 与右上关闭按钮关闭抽屉，重新打开时宽度保留；顶栏面板切换（产物 / 文件 / 样例，←/→ 键盘）；
 * - files 面板：未指定项目时回落到当前会话所属项目；点击文件 → artifact 抽屉预览（artifact_read 省略 maxPreviewBytes）；
 *   「+ @引用」→ 当前会话 Composer 草稿（反馈与去重），project_files 必传 limit；
 * - `?artifact=` 冷启动：当前会话所属项目就绪后自动接管为预览目标。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditLogQueryReq, AuditLogView, FileEntry, Project, ProjectWorktreeView, SessionSummary, SettingsUpdateReq } from '../../../ipc/types';
import { resetArtifactStore, useArtifactStore } from '../../../state/artifacts';
import { resetComposerStore, useComposerStore } from '../../../state/composer';
import { resetChatStore, useChatStore } from '../../../state/chat';
import { startUiPersistence } from '../../../state/persistence';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import type { SettingsSync } from '../../../state/settingsSync';
import { useToastStore } from '../../../state/toast';
import { DRAWER_WIDTH_STORAGE_KEY, resetUiStore, useUiStore } from '../../../state/ui';
import { FILES_PAGE_LIMIT } from '../../sidebar/ProjectFilesPanel';
import { DRAWER_RESIZE_LABEL, keyboardDrawerWidth } from '../DrawerResizeHandle';
import { AuditReplayPanel } from '../AuditReplayPanel';
import { pickExportPath } from '../pickExportPath';
import { DRAWER_BODY_ID, RightDrawer } from '../RightDrawer';

const fake = vi.hoisted(() => ({
  ipc: {
    artifactRead: vi.fn(), projectFiles: vi.fn(), auditLogsQuery: vi.fn(), orchExportBundle: vi.fn(),
    projectWorktreeList: vi.fn(), projectWorktreeDiscard: vi.fn(),
    // 审计复盘的「审批与哈希链审计」子页签（只读）；缺省停在通用视图，这两个桩只兜底
    approvalAuditList: vi.fn(), approvalAuditVerify: vi.fn(),
  },
  mode: vi.fn(),
  save: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ save: fake.save, open: vi.fn() }));
vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: fake.mode,
  getDevUiHints: () => Promise.resolve(null),
}));

const PROJECT: Project = {
  id: 'p-1',
  name: 'arrangement-studio',
  rootPath: 'D:\\work\\arrangement-studio',
  uiCollapsed: false,
  sortOrder: 0,
  createdAt: 0,
  remoteProjectId: 'arr-m1',
};

const SESSION: SessionSummary = {
  id: 's-1',
  projectId: 'p-1',
  title: '梳理 M1 IPC 契约',
  status: 'idle',
  updatedAt: 0,
  lastReplyPreview: null,
  activeSpanCount: 0,
  lastErrorCode: null,
};

const FILES: FileEntry[] = [
  { relPath: 'README.md', name: 'README.md', kind: 'file', bytes: 128, modifiedAt: 0 },
  { relPath: 'src', name: 'src', kind: 'dir', bytes: null, modifiedAt: 0 },
  { relPath: 'src/main.rs', name: 'main.rs', kind: 'file', bytes: 64, modifiedAt: 0 },
];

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

function seedWorkspace(withSession = true): void {
  useWorkspaceStore.setState({
    status: 'ready',
    sessionsStatus: 'ready',
    projects: [PROJECT],
    sessions: [SESSION],
    activeSessionId: withSession ? SESSION.id : null,
    activeProjectId: withSession ? PROJECT.id : null,
  });
}

function separator(): HTMLElement {
  return screen.getByRole('separator', { name: DRAWER_RESIZE_LABEL });
}

/**
 * 抽屉外层 tabpanel（#drawer-body，对应「抽屉面板」tablist）。审计面板内部的子视图也是 tabpanel（F06 R1 m1），
 * 所以不能再用单一 getByRole('tabpanel')：仍按 tabpanel 角色查询（可访问树中可见），再按 DRAWER_BODY_ID 精确取外层。
 */
function drawerTabpanel(): HTMLElement {
  const panel = screen.getAllByRole('tabpanel').find((item) => item.id === DRAWER_BODY_ID);
  if (!panel) throw new Error(`缺少抽屉外层 tabpanel #${DRAWER_BODY_ID}`);
  return panel;
}

beforeAll(() => {
  // jsdom 未必提供 PointerEvent：以 MouseEvent 补齐（React 的 onPointerDown 只依赖事件名与 clientX / button）
  if (typeof window.PointerEvent === 'undefined') {
    class PointerEventPolyfill extends MouseEvent {
      readonly pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    }
    Object.defineProperty(window, 'PointerEvent', { value: PointerEventPolyfill, configurable: true });
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  resetUiStore();
  resetArtifactStore();
  resetWorkspaceStore();
  resetComposerStore();
  resetChatStore();
  useToastStore.getState().clear();
  seedWorkspace();
  fake.mode.mockReturnValue('mock');
  fake.ipc.auditLogsQuery.mockResolvedValue({ items: [], total: 0 });
  fake.ipc.projectWorktreeList.mockResolvedValue([]);
  fake.ipc.approvalAuditList.mockResolvedValue([]);
  fake.ipc.approvalAuditVerify.mockResolvedValue({ checked: 1, head_seq: 1, head_hash: '0'.repeat(64), first_broken_seq: null });
  fake.ipc.projectFiles.mockImplementation(async () => ({ items: FILES, nextCursor: null, truncated: false }));
  fake.ipc.artifactRead.mockImplementation(async (req: { projectId: string; relPath: string }) => ({
    projectId: req.projectId,
    relPath: req.relPath,
    bytes: 4,
    sha256: '0'.repeat(64),
    mime: 'text/markdown',
    kind: 'text',
    encoding: 'utf8',
    content: 'body',
    truncated: false,
    utf8Lossy: false,
  }));
});

afterEach(() => {
  cleanup();
  resetUiStore();
  resetArtifactStore();
  resetWorkspaceStore();
  resetComposerStore();
  resetChatStore();
});

describe('RightDrawer · 宽度调节与持久化', () => {
  it('键盘：← 加宽 / → 收窄（Shift 大步进）、Home / End 到边界、Enter 恢复 400px；每步写镜像 + settings_update', () => {
    const sync = fakeSync();
    const stop = startUiPersistence({ sync });
    act(() => useUiStore.getState().openDrawer('artifact'));
    render(<RightDrawer />);

    const handle = separator();
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.getAttribute('aria-valuenow')).toBe('400');
    expect(handle.getAttribute('aria-valuemin')).toBe('300');
    expect(handle.getAttribute('aria-valuemax')).toBe('680');
    expect(handle.tabIndex).toBe(0);

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(useUiStore.getState().drawerWidth).toBe(416);
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBe('416');
    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
    expect(useUiStore.getState().drawerWidth).toBe(352);
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(useUiStore.getState().drawerWidth).toBe(300);
    fireEvent.keyDown(handle, { key: 'End' });
    expect(useUiStore.getState().drawerWidth).toBe(680);
    expect(separator().getAttribute('aria-valuenow')).toBe('680');
    fireEvent.keyDown(handle, { key: 'Enter' });
    expect(useUiStore.getState().drawerWidth).toBe(400);
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBe('400');
    expect(sync.patches).toEqual([
      { drawerWidth: 416 },
      { drawerWidth: 352 },
      { drawerWidth: 300 },
      { drawerWidth: 680 },
      { drawerWidth: 400 },
    ]);
    stop();
  });

  it('拖拽左边框：实时调宽、拖拽中不落盘；松手后写镜像 + settings_update；双击恢复 400px', () => {
    const sync = fakeSync();
    const stop = startUiPersistence({ sync });
    act(() => useUiStore.getState().openDrawer('files'));
    render(<RightDrawer />);
    const handle = separator();

    fireEvent.pointerDown(handle, { clientX: 1000, button: 0, pointerId: 1 });
    expect(useUiStore.getState().drawerResizing).toBe(true);
    expect(handle.className).toContain('is-active');
    fireEvent.pointerMove(window, { clientX: 950, pointerId: 1 });
    expect(useUiStore.getState().drawerWidth).toBe(450);
    fireEvent.pointerMove(window, { clientX: 880, pointerId: 1 });
    expect(useUiStore.getState().drawerWidth).toBe(520);
    fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    expect(useUiStore.getState().drawerWidth).toBe(680); // 上限
    fireEvent.pointerMove(window, { clientX: 880, pointerId: 1 });
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBeNull();
    expect(sync.patches).toEqual([]);

    fireEvent.pointerUp(window, { clientX: 880, pointerId: 1 });
    expect(useUiStore.getState().drawerResizing).toBe(false);
    expect(window.localStorage.getItem(DRAWER_WIDTH_STORAGE_KEY)).toBe('520');
    expect(sync.patches).toEqual([{ drawerWidth: 520 }]);

    // 松手后不再跟随指针
    fireEvent.pointerMove(window, { clientX: 500, pointerId: 1 });
    expect(useUiStore.getState().drawerWidth).toBe(520);

    fireEvent.doubleClick(handle);
    expect(useUiStore.getState().drawerWidth).toBe(400);
    expect(sync.patches).toEqual([{ drawerWidth: 520 }, { drawerWidth: 400 }]);
    stop();
  });

  it('键盘目标宽度遵守布局上限（1100px + 侧栏时上限约 408px）', () => {
    expect(keyboardDrawerWidth('ArrowLeft', false, 400, 408)).toBe(408);
    expect(keyboardDrawerWidth('End', false, 400, 408)).toBe(408);
    expect(keyboardDrawerWidth('ArrowLeft', false, 680, 408)).toBe(408); // 镜像宽度超出上限时从上限起算
    expect(keyboardDrawerWidth('ArrowRight', true, 320, 680)).toBe(300);
    expect(keyboardDrawerWidth('PageUp', false, 400, 680)).toBeNull();
  });
});

describe('RightDrawer · 关闭与面板切换', () => {
  it('Esc 与右上关闭按钮关闭抽屉；重新打开时宽度保留', () => {
    act(() => {
      useUiStore.getState().setDrawerWidth(520);
      useUiStore.getState().openDrawer('artifact');
    });
    const { container } = render(<RightDrawer />);
    expect(container.querySelector('.right-drawer')?.getAttribute('data-width')).toBe('520');
    expect(screen.getByRole('heading', { name: '产物预览' })).toBeTruthy();
    expect(screen.getByText('只读预览')).toBeTruthy(); // 无目标时的说明性空态

    fireEvent.keyDown(separator(), { key: 'Escape' });
    expect(useUiStore.getState().drawer).toBeNull();
    expect(container.querySelector('.right-drawer')).toBeNull();

    act(() => useUiStore.getState().openDrawer('files'));
    expect(separator().getAttribute('aria-valuenow')).toBe('520');
    fireEvent.click(screen.getByRole('button', { name: '关闭抽屉（Esc）' }));
    expect(useUiStore.getState().drawer).toBeNull();
    expect(useUiStore.getState().drawerWidth).toBe(520);
  });

  it('模态打开时抽屉内的 Esc 让给模态（不关闭抽屉）', () => {
    act(() => {
      useUiStore.getState().openDrawer('showcase');
      useUiStore.getState().openModal('nodes');
    });
    render(<RightDrawer />);
    fireEvent.keyDown(screen.getByRole('button', { name: '关闭抽屉（Esc）' }), { key: 'Escape' });
    expect(useUiStore.getState().drawer).toBe('showcase');
  });

  it('顶栏面板切换：产物 / 文件 / 审计 / 样例（点击、方向键、Home/End 与 IME）', async () => {
    act(() => useUiStore.getState().openDrawer('artifact'));
    render(<RightDrawer />);
    const tablist = screen.getByRole('tablist', { name: '抽屉面板' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.map((tab) => tab.getAttribute('aria-label'))).toEqual(['产物预览', '项目文件', '审计复盘', '壳层组件样例']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs.map((tab) => tab.getAttribute('aria-controls'))).toEqual(tabs.map(() => DRAWER_BODY_ID));
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1); // 产物面板内没有嵌套 tabpanel
    expect(drawerTabpanel().getAttribute('aria-labelledby')).toBe(tabs[0].id);

    fireEvent.click(within(tablist).getByRole('tab', { name: '项目文件' }));
    expect(useUiStore.getState().drawer).toBe('files');
    expect(screen.getByRole('heading', { name: '项目文件' })).toBeTruthy();
    await screen.findByRole('list', { name: 'arrangement-studio 的项目文件' });
    expect(fake.ipc.projectFiles).toHaveBeenCalledWith({ projectId: 'p-1', limit: FILES_PAGE_LIMIT });

    fireEvent.keyDown(tabs[1], { key: 'ArrowRight', keyCode: 229 });
    expect(useUiStore.getState().drawer).toBe('files');
    fireEvent.keyDown(tabs[1], { key: 'ArrowRight' });
    expect(useUiStore.getState().drawer).toBe('audit');
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, -1, 0, -1]);
    expect(drawerTabpanel().getAttribute('aria-labelledby')).toBe(tabs[2].id);
    await waitFor(() => expect(document.activeElement).toBe(tabs[2]));
    await screen.findByText('没有符合条件的审计记录。');
    // 审计面板的子视图也是 tabpanel（由面板内「审计视图」tablist 控制），嵌套在外层抽屉 tabpanel 之内、各自关联自己的 tab
    const outer = drawerTabpanel();
    expect(outer.getAttribute('aria-labelledby')).toBe(tabs[2].id);
    const inner = within(outer).getByRole('tabpanel', { name: '通用审计与复盘' });
    expect(inner).not.toBe(outer);
    expect(inner.getAttribute('aria-labelledby')).toBe(within(outer).getByRole('tab', { name: '通用审计与复盘' }).id);
    expect(screen.getAllByRole('tabpanel')).toHaveLength(2); // 外层抽屉 + 当前审计子视图（隐藏的审批子视图不计入）
    fireEvent.keyDown(tabs[2], { key: 'End' });
    expect(useUiStore.getState().drawer).toBe('showcase');
    expect(await screen.findByRole('heading', { name: 'Toast · 四种语气' })).toBeTruthy();
    expect(drawerTabpanel().getAttribute('aria-labelledby')).toBe(tabs[3].id);
    fireEvent.keyDown(tabs[3], { key: 'ArrowLeft' });
    expect(useUiStore.getState().drawer).toBe('audit');
    fireEvent.keyDown(tabs[2], { key: 'Home' });
    expect(useUiStore.getState().drawer).toBe('artifact');
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' });
    expect(useUiStore.getState().drawer).toBe('showcase');
    fireEvent.keyDown(tabs[3], { key: 'ArrowRight' });
    expect(useUiStore.getState().drawer).toBe('artifact');
  });
});

describe('AuditReplayPanel', () => {
  const entry = (n: number): AuditLogView => ({
    id: `a-${n}`, at: 1_700_000_000_000 + n, actor: 'user', action: 'interrupt_subordinates',
    subjectType: 'run', subjectId: `run-${n}`, payload: { spanCount: 2 },
  });

  it('queries with project scope, pages in sets of 20, then applies action, actor and run filters', async () => {
    fake.ipc.auditLogsQuery.mockImplementation(async ({ offset = 0, runId }: AuditLogQueryReq) => ({
      items: runId ? [entry(22)] : Array.from({ length: offset === 0 ? 20 : 3 }, (_, index) => entry(offset + index),
      ),
      total: runId ? 1 : 23,
    }));
    render(<AuditReplayPanel projectId={PROJECT.id} runId={null} />);
    const firstPage = await screen.findByRole('list', { name: '审计记录' });
    expect(within(firstPage).getAllByRole('listitem')).toHaveLength(20);
    expect(fake.ipc.auditLogsQuery).toHaveBeenCalledExactlyOnceWith({ projectId: PROJECT.id, limit: 20, offset: 0 });
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await screen.findByText('第 2 页 · 共 23 条');
    expect(within(screen.getByRole('list', { name: '审计记录' })).getAllByRole('listitem')).toHaveLength(3);
    expect(fake.ipc.auditLogsQuery).toHaveBeenLastCalledWith({ projectId: PROJECT.id, limit: 20, offset: 20 });
    expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '上一页' }));
    await screen.findByText('第 1 页 · 共 23 条');

    fireEvent.click(screen.getByRole('checkbox', { name: '仅当前项目' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Run ID' }), { target: { value: ' run-22 ' } });
    fireEvent.change(screen.getByRole('textbox', { name: '操作者' }), { target: { value: ' user ' } });
    fireEvent.change(screen.getByRole('combobox', { name: '操作' }), { target: { value: 'interrupt_subordinates' } });
    fireEvent.click(screen.getByRole('button', { name: '查询日志' }));
    await screen.findByText('第 1 页 · 共 1 条');
    expect(fake.ipc.auditLogsQuery).toHaveBeenLastCalledWith({
      runId: 'run-22', actor: 'user', action: 'interrupt_subordinates', limit: 20, offset: 0,
    });
    expect(screen.getByText('run-22')).toBeTruthy();
  });

  it('restores the audit URL, exports the latest session run via fallback, and queries again after the receipt', async () => {
    resetUiStore({ search: '?drawer=audit' });
    useChatStore.setState({
      sessionId: SESSION.id,
      turns: [{ id: 't-1', seq: 1, userPrompt: '', refs: [], createdAt: 1, replyText: null, spans: [],
        orchestration: { runId: 'active-or-latest', state: 'completed', level: null, pendingDecisionId: null } }],
    });
    fake.ipc.orchExportBundle.mockResolvedValue({
      outputPath: 'D:\\replays\\m4.zip', filesCount: 6, bytes: 4096, manifestSha256: 'f'.repeat(64),
    });
    render(<RightDrawer />);
    fireEvent.click(await screen.findByRole('button', { name: '导出当前编排复盘包 (.zip)' }));
    const input = await screen.findByRole('textbox', { name: '保存路径' }) as HTMLInputElement;
    expect(input.value).toBe('replay-active-or-latest.zip');
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(fake.ipc.orchExportBundle).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'D:\\replays\\m4.zip' } });
    fireEvent.click(screen.getByRole('button', { name: '导出 ZIP' }));
    const receipt = await screen.findByText(/复盘包已导出/);
    expect(receipt.textContent).toContain('6 个文件');
    expect(receipt.textContent).toContain('4096 字节');
    expect(receipt.parentElement?.textContent).toContain('f'.repeat(64));
    expect(receipt.parentElement?.textContent).toContain('D:\\replays\\m4.zip');
    expect(fake.ipc.orchExportBundle).toHaveBeenCalledExactlyOnceWith({ runId: 'active-or-latest', outputPath: 'D:\\replays\\m4.zip' });
    expect(fake.ipc.auditLogsQuery).toHaveBeenCalledTimes(2);
    expect(fake.save).not.toHaveBeenCalled();
  });

  it('calls the native ZIP save dialog in Tauri and returns cancellation unchanged', async () => {
    fake.mode.mockReturnValue('tauri');
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
    fake.save.mockResolvedValueOnce(null);
    try {
      await expect(pickExportPath('run-1')).resolves.toBeNull();
      expect(fake.save).toHaveBeenCalledExactlyOnceWith({
        defaultPath: 'replay-run-1.zip',
        filters: [{ name: 'ZIP 归档', extensions: ['zip'] }],
        title: '导出编排复盘离线包',
      });
    } finally {
      Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    }
  });

  it('lists worktree identity and only discards finished worktrees after a second step', async () => {
    const finished: ProjectWorktreeView = {
      id: 'wt-finished', projectId: PROJECT.id, runId: 'run-finished', path: 'D:\\worktrees\\finished',
      branch: 'arrangement/finished', baseSha: 'abcdef1234567890', runState: 'completed', createdAt: 1, discardedAt: null,
    };
    const active: ProjectWorktreeView = {
      ...finished, id: 'wt-active', runId: 'run-active', branch: 'arrangement/active', runState: 'execution',
    };
    fake.ipc.projectWorktreeList.mockResolvedValueOnce([finished, active]).mockResolvedValueOnce([{ ...finished, discardedAt: 2 }, active]);
    const confirm = { reason: 'discard_worktree', digest: 'a'.repeat(64) };
    const challenge = { code: 'CONFIRMATION_REQUIRED', message: '确认丢弃', detail: confirm, retryable: false };
    fake.ipc.projectWorktreeDiscard.mockRejectedValueOnce(challenge).mockRejectedValueOnce(challenge).mockResolvedValueOnce(undefined);
    const { container } = render(<AuditReplayPanel projectId={PROJECT.id} runId={null} />);
    const list = await screen.findByRole('list', { name: '工作树列表' });
    expect(list.textContent).toContain('abcdef12');
    expect(list.textContent).toContain('D:\\worktrees\\finished');
    expect(list.textContent).toContain('使用中');
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    const trigger = within(list).getByRole('button', { name: '丢弃工作树 arrangement/finished' });
    fireEvent.click(trigger);
    let dialog = screen.getByRole('alertdialog', { name: /丢弃工作树.*arrangement\/finished/ });
    expect(dialog.textContent).toContain('未提交的文件');
    await waitFor(() => expect((within(dialog).getByRole('button', { name: '确认丢弃工作树' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(fake.ipc.projectWorktreeDiscard).toHaveBeenCalledExactlyOnceWith({ worktreeId: finished.id });
    fireEvent.click(trigger);
    dialog = screen.getByRole('alertdialog');
    expect(container.innerHTML).not.toMatch(/--confirm/i);
    await waitFor(() => expect((within(dialog).getByRole('button', { name: '确认丢弃工作树' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: '确认丢弃工作树' }));
    await screen.findByText('已丢弃', { exact: true });
    expect(fake.ipc.projectWorktreeDiscard).toHaveBeenLastCalledWith({ worktreeId: finished.id, confirm });
    expect(fake.ipc.projectWorktreeList.mock.calls).toEqual([[{ projectId: PROJECT.id }], [{ projectId: PROJECT.id }]]);
    expect(within(list).queryByRole('button')).toBeNull();
  });
});

describe('RightDrawer · 项目文件联动', () => {
  it('点击文件 → artifact 抽屉只读预览（省略 maxPreviewBytes）；「+ @引用」→ 当前会话 Composer 草稿（反馈 + 去重）', async () => {
    act(() => useUiStore.getState().openDrawer('files'));
    render(<RightDrawer />);
    const list = await screen.findByRole('list', { name: 'arrangement-studio 的项目文件' });
    expect(within(list).getByText('README.md')).toBeTruthy();
    expect(screen.getByTestId('files-ref-hint').textContent).toContain('梳理 M1 IPC 契约');
    // 目录行不可预览 / 引用
    expect(within(list).queryByRole('button', { name: '预览 src' })).toBeNull();

    fireEvent.click(within(list).getByRole('button', { name: '预览 README.md' }));
    expect(useArtifactStore.getState().target).toMatchObject({ projectId: 'p-1', relPath: 'README.md', source: 'file' });
    expect(useUiStore.getState().drawer).toBe('artifact');
    await waitFor(() => expect(fake.ipc.artifactRead).toHaveBeenCalledWith({ projectId: 'p-1', relPath: 'README.md' }));
    expect(await screen.findByRole('region', { name: /README\.md 只读文本/ })).toBeTruthy();

    // 切回文件面板：当前预览的文件高亮
    fireEvent.click(screen.getByRole('tab', { name: '项目文件' }));
    const again = await screen.findByRole('list', { name: 'arrangement-studio 的项目文件' });
    expect(within(again).getByRole('button', { name: '预览 README.md' }).getAttribute('aria-current')).toBe('true');

    fireEvent.click(within(again).getByRole('button', { name: '将 src/main.rs 加入 @引用' }));
    expect(useComposerStore.getState().drafts['s-1']?.refs).toEqual(['src/main.rs']);
    const added = within(again).getByRole('button', { name: 'src/main.rs 已在 @引用 中' });
    expect(added.getAttribute('aria-pressed')).toBe('true');
    expect(added.textContent).toContain('已引用');
    expect(useToastStore.getState().toasts[0]).toMatchObject({ tone: 'success', title: '已加入 @引用' });

    fireEvent.click(added);
    expect(useComposerStore.getState().drafts['s-1']?.refs).toEqual(['src/main.rs']);
    expect(useToastStore.getState().toasts[0]).toMatchObject({ tone: 'info', title: '已在 @引用 中' });
    for (const call of fake.ipc.projectFiles.mock.calls) {
      expect(call[0]).toMatchObject({ projectId: 'p-1', limit: FILES_PAGE_LIMIT });
    }
  });

  it('未选会话：侧栏指定的项目仍可浏览与预览，「+ @引用」置灰并说明原因', async () => {
    seedWorkspace(false);
    act(() => useUiStore.getState().openProjectFiles('p-1'));
    render(<RightDrawer />);
    const list = await screen.findByRole('list', { name: 'arrangement-studio 的项目文件' });
    const ref = within(list).getByRole('button', { name: '将 README.md 加入 @引用' }) as HTMLButtonElement;
    expect(ref.disabled).toBe(true);
    expect(screen.getByTestId('files-ref-hint').className).toContain('is-blocked');
    expect(screen.getByTestId('files-ref-hint').textContent).toContain('尚未选择会话');
    expect((within(list).getByRole('button', { name: '预览 README.md' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('`?drawer=artifact&artifact=` 冷启动：当前会话所属项目就绪后自动接管为预览目标', async () => {
    window.history.replaceState(null, '', '/?stage=chat&drawer=artifact&artifact=docs/notes-bom.md');
    resetUiStore();
    resetArtifactStore();
    seedWorkspace(false);
    render(<RightDrawer />);
    expect(useUiStore.getState().drawer).toBe('artifact');
    expect(fake.ipc.artifactRead).not.toHaveBeenCalled();

    act(() => useWorkspaceStore.setState({ activeSessionId: 's-1', activeProjectId: 'p-1' }));
    await waitFor(() =>
      expect(fake.ipc.artifactRead).toHaveBeenCalledWith({ projectId: 'p-1', relPath: 'docs/notes-bom.md' }),
    );
    expect(useArtifactStore.getState()).toMatchObject({
      pendingRelPath: null,
      target: { projectId: 'p-1', relPath: 'docs/notes-bom.md', source: 'file' },
    });
  });
});
