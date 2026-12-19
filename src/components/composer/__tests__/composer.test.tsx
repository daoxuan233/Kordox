/**
 * FE-05 Composer 组件测试：
 * - IME：组字态（isComposing / keyCode 229 / compositionstart~end）按 Enter 不发送；
 * - Enter 发送、Shift+Enter 换行、Ctrl/⌘+B 不被拦截；空内容不发送；发送后草稿清空并切换为「停止」；
 * - 超过 maxPromptBytes（按 UTF-8 计）前端拦截：高亮报错、不调用 run_start；agy 目标 24 KiB 温和提示；
 * - `@` 触发 project_files（显式 limit = 50）+ ↑/↓/Enter/Tab/Esc 键盘选择 + 芯片去重 / 预览（右侧抽屉）/ 移除；
 * - D-07：debugDirectTarget = false 只显示中控目标胶囊；= true 显示 4 个受控选项（远端 Claude 目标 claude@remote
 *   在项目未关联远端项目 ID 时置灰与说明，就地关联后可选；放置规则未允许时没有本机 Claude）；选择后 run_start 的 target 随之变化；
 * - 运行中切换为「停止运行」并调用 run_cancel（防连击）；远端 span 需二次确认；
 * - 无选中会话时禁发并提供「新建会话」引导。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LIMITS,
  type CliStatus,
  type FileEntry,
  type NodeStatus,
  type Project,
  type ProjectFilesReq,
  type SessionSummary,
  type SpanView,
  type TurnView,
} from '../../../ipc/types';
import { resetArtifactStore, useArtifactStore } from '../../../state/artifacts';
import { resetAliasesStore } from '../../../state/aliases';
import { resetChatStore, useChatStore } from '../../../state/chat';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { REMOTE_CLAUDE_TARGET_ID, resetComposerStore, useComposerStore } from '../../../state/composer';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { Composer } from '../Composer';
import { atFilesRequest } from '../useAtFileSearch';

const fake = vi.hoisted(() => ({
  ipc: {
    runStart: vi.fn(),
    runCancel: vi.fn(),
    projectFiles: vi.fn(),
    projectUpdate: vi.fn(),
    aliasesSnapshot: vi.fn(),
    sessionDetail: vi.fn(),
    sessionCreate: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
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
  status: 'done',
  updatedAt: 0,
  lastReplyPreview: null,
  activeSpanCount: 0,
  lastErrorCode: null,
};

const FILES: FileEntry[] = [
  { relPath: 'docs', name: 'docs', kind: 'dir', bytes: null, modifiedAt: 0 },
  { relPath: 'docs/architecture.md', name: 'architecture.md', kind: 'file', bytes: 2048, modifiedAt: 0 },
  { relPath: 'docs/guide.md', name: 'guide.md', kind: 'file', bytes: 512, modifiedAt: 0 },
  { relPath: 'src/main.rs', name: 'main.rs', kind: 'file', bytes: 64, modifiedAt: 0 },
];

function cliEntry(executable: string, overrides: Partial<CliStatus> = {}): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: null,
    programKind: 'exe',
    version: null,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...overrides,
  };
}

/** 中立的远端节点样本（经缺省远端传输 ssh 接入，承载 claude）。 */
function nodeStatus(overrides: Partial<NodeStatus> = {}): NodeStatus {
  return {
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
    ...overrides,
  };
}

const LOCAL_NODE = nodeStatus({ id: 'local', display: 'Local', runner: 'local', agents: ['agy', 'codex'] });

function span(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'sp-run',
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'controller',
    provider: 'google',
    executable: 'agy',
    modelAlias: 'hydrogen',
    cliModel: 'gemini-4-hydrogen-low',
    effort: 'low',
    execNode: 'local',
    runner: 'local',
    state: 'running',
    queuedAt: 1000,
    startedAt: 1200,
    endedAt: null,
    exitCode: null,
    errorCode: null,
    errorMessage: null,
    finalText: null,
    transcriptLines: 1,
    transcriptSha256: null,
    parserCaps: { file: false, mcp: false, skill: false, usage: false, duration: false },
    remoteJobId: null,
    remoteState: null,
    rev: 2,
    ...overrides,
  };
}

function turnOf(spans: SpanView[]): TurnView {
  return { id: 't-1', seq: 1, userPrompt: 'hi', refs: [], createdAt: 1000, replyText: null, spans };
}

function shell(debugDirectTarget: boolean): ShellContextValue {
  return {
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
      settings: { theme: 'dark', sidebarCollapsed: false, drawerWidth: 396, debugDirectTarget },
      settingsError: null,
    },
    mode: 'mock',
    firstPaint: null,
    readyError: null,
    fonts: 'loaded',
    retryBoot: () => undefined,
  };
}

interface RenderOptions {
  debug?: boolean;
  project?: Project;
  turns?: TurnView[];
  nodes?: NodeStatus[];
  cli?: CliStatus[];
  session?: SessionSummary | null;
}

function renderComposer({
  debug = false,
  project = PROJECT,
  turns = [],
  nodes = [LOCAL_NODE, nodeStatus()],
  cli = [cliEntry('agy'), cliEntry('codex'), cliEntry('ssh')],
  session = SESSION,
}: RenderOptions = {}) {
  useWorkspaceStore.setState({
    status: 'ready',
    sessionsStatus: 'ready',
    projects: [project],
    sessions: session ? [session] : [],
    activeSessionId: session?.id ?? null,
    activeProjectId: session ? project.id : null,
  });
  useChatStore.setState({ sessionId: session?.id ?? null, status: session ? 'ready' : 'idle', turns, latestSpans: {} });
  useCliStatusStore.setState({ status: 'ready', cli, nodes, cliError: null, nodesError: null });
  return render(
    <ShellContext.Provider value={shell(debug)}>
      <Composer />
    </ShellContext.Provider>,
  );
}

function textbox(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: '消息输入' }) as HTMLTextAreaElement;
}

/**
 * 聚焦并输入：jsdom 中程序化设置 textarea.value 后光标位置不一定落在末尾，这里显式把光标移到末尾并触发
 * select（React 的 onSelect 由 SelectEventPlugin 合成），与真实输入时「光标随输入前进」一致。
 */
function type(value: string): HTMLTextAreaElement {
  const box = textbox();
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value } });
  box.setSelectionRange(value.length, value.length);
  fireEvent.select(box);
  return box;
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetComposerStore();
  resetChatStore();
  resetWorkspaceStore();
  resetUiStore();
  resetArtifactStore();
  resetCliStatusStore();
  resetAliasesStore();
  useToastStore.getState().clear();
  fake.ipc.runStart.mockImplementation(async () => ({ turnId: 't-new', spanId: 'sp-new' }));
  fake.ipc.runCancel.mockImplementation(async () => undefined);
  fake.ipc.sessionDetail.mockImplementation(async () => ({ session: SESSION, turns: [] }));
  fake.ipc.aliasesSnapshot.mockImplementation(async () => {
    throw { code: 'NOT_IMPLEMENTED', message: 'aliases_snapshot 尚未实现', retryable: false };
  });
  fake.ipc.projectFiles.mockImplementation(async (req: ProjectFilesReq) => ({
    items: FILES.filter((entry) => !req.query || entry.relPath.includes(req.query)).slice(0, req.limit),
    nextCursor: null,
    truncated: false,
  }));
  fake.ipc.projectUpdate.mockImplementation(async (req: { id: string; remoteProjectId: string | null }) => ({
    ...PROJECT,
    remoteProjectId: req.remoteProjectId,
  }));
  fake.ipc.sessionCreate.mockImplementation(async () => ({ ...SESSION, id: 's-new', title: '新会话', status: 'idle' }));
});

afterEach(() => {
  cleanup();
  resetComposerStore();
  resetChatStore();
  resetWorkspaceStore();
  resetArtifactStore();
});

describe('Composer · IME 安全发送（FA-07 / FA-08）', () => {
  it('输入法组字时按 Enter 不发送（isComposing / keyCode 229 / compositionstart~end）', async () => {
    renderComposer();
    const box = type('你好');
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 });
    fireEvent.compositionStart(box);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    expect(box.value).toBe('你好');

    fireEvent.compositionEnd(box);
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: '你好',
      refs: [],
      target: { role: 'controller' },
    });
  });

  it('Enter 发送、Shift+Enter 换行、Ctrl+B 不拦截；空内容不发送；发送后清空草稿并切换为「停止运行」', async () => {
    renderComposer();
    const box = textbox();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(fake.ipc.runStart).not.toHaveBeenCalled(); // 空内容

    type('第一行');
    expect(fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })).toBe(true); // 交给浏览器默认换行
    expect(fireEvent.keyDown(box, { key: 'b', code: 'KeyB', ctrlKey: true })).toBe(true); // 交给全局快捷键
    expect(fake.ipc.runStart).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false); // preventDefault：不插入换行
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(box.value).toBe(''));
    // run_start 已成功但 run:span 尚未到达：乐观切换为停止
    const stop = await screen.findByRole('button', { name: '停止运行' });
    expect(stop).toBeTruthy();
    expect(screen.getByTestId('composer').getAttribute('data-composer-state')).toBe('running');
  });
});

describe('Composer · maxPromptBytes 前端拦截（V-13）', () => {
  it('按 UTF-8 计超过 128 KiB：高亮报错、发送按钮禁用、Enter 不调用 run_start', async () => {
    renderComposer();
    const box = type('汉'.repeat(Math.ceil(LIMITS.maxPromptBytes / 3))); // 字符数 < 上限，字节数 > 上限
    const meter = screen.getByTestId('composer-meter');
    expect(meter.getAttribute('data-level')).toBe('over');
    expect(meter.textContent).toContain('/ 128 KiB');
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('超出单轮上限');
    expect(alert.textContent).toContain('128 KiB');
    const send = screen.getByRole('button', { name: '发送（Enter）' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(screen.getByTestId('composer').getAttribute('data-composer-state')).toBe('over');
    expect(document.querySelector('.composer-island.is-over')).toBeTruthy();

    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.click(send);
    await act(async () => {
      await Promise.resolve();
    });
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    expect(box.value.length).toBe(Math.ceil(LIMITS.maxPromptBytes / 3)); // 草稿保留
  });

  it('中控（agy）目标超过 24 KiB 时温和提示（不拦截）；Codex 目标不提示', async () => {
    useComposerStore.setState({ target: 'codex' });
    const { unmount } = renderComposer();
    type('a'.repeat(25 * 1024));
    expect(screen.getByTestId('composer-meter').getAttribute('data-level')).toBe('arg-over');
    const notice = document.querySelector('[data-notice="arg"]');
    expect(notice?.textContent).toContain('24 KiB');
    expect(notice?.getAttribute('role')).toBe('status');
    expect((screen.getByRole('button', { name: '发送（Enter）' }) as HTMLButtonElement).disabled).toBe(false);
    unmount();

    renderComposer({ debug: true }); // 调试开关打开后 store 中的 codex 选择生效
    // V1.1 M0：用量未超过上限的 70% 且未接近 / 超限时不显示字节计量
    expect(screen.queryByTestId('composer-meter')).toBeNull();
    expect(document.querySelector('[data-notice="arg"]')).toBeNull();
  });

  it('字节计量 L1 披露：低于上限 70% 隐藏，超过 70% 才显示（提示文案不含内部代号）', () => {
    useComposerStore.setState({ target: 'codex' });
    renderComposer({ debug: true });
    type('a'.repeat(1024));
    expect(screen.queryByTestId('composer-meter')).toBeNull();
    type('a'.repeat(Math.ceil(LIMITS.maxPromptBytes * 0.75)));
    const meter = screen.getByTestId('composer-meter');
    expect(meter.textContent).toContain('/ 128 KiB');
    expect(meter.getAttribute('title')).not.toMatch(/P-08/);
  });
});

describe('Composer · @文件 弹层与上下文芯片', () => {
  it('project_files 请求恒显式带 limit（关键字为空时不带 query）', () => {
    expect(atFilesRequest('p-1', '')).toEqual({ projectId: 'p-1', limit: 50 });
    expect(atFilesRequest('p-1', ' arch ')).toEqual({ projectId: 'p-1', query: 'arch', limit: 50 });
  });

  it('输入 @ 触发查询（limit 50）；↑/↓ + Enter / Tab 选择；去重；点击芯片预览；× 移除；Esc 关闭', async () => {
    renderComposer();
    const box = type('请看 @do');
    const popup = await screen.findByTestId('at-file-popup');
    await waitFor(() =>
      expect(fake.ipc.projectFiles).toHaveBeenCalledWith({ projectId: 'p-1', query: 'do', limit: 50 }),
    );
    await waitFor(() => expect(within(popup).getAllByRole('option')).toHaveLength(2)); // 只列文件，不列目录
    let options = within(popup).getAllByRole('option');
    expect(options.map((o) => o.getAttribute('data-path'))).toEqual(['docs/architecture.md', 'docs/guide.md']);
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(box.getAttribute('aria-activedescendant')).toBe(options[0].id);

    fireEvent.keyDown(box, { key: 'ArrowDown' });
    options = within(screen.getByTestId('at-file-popup')).getAllByRole('option');
    expect(options[1].getAttribute('aria-selected')).toBe('true');
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false); // Enter 用于选中，不发送
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    expect(screen.queryByTestId('at-file-popup')).toBeNull();
    expect(box.value).toBe('请看 ');
    const chips = screen.getByTestId('composer-refs');
    expect(within(chips).getByRole('button', { name: '预览引用 docs/guide.md' })).toBeTruthy();

    // 再次引用同一文件：去重并提示
    type('请看 @guide');
    await waitFor(() => expect(within(screen.getByTestId('at-file-popup')).getAllByRole('option')).toHaveLength(1));
    fireEvent.keyDown(box, { key: 'Tab' });
    expect(within(screen.getByTestId('composer-refs')).getAllByRole('button', { name: /预览引用/ })).toHaveLength(1);
    expect(useToastStore.getState().toasts[0]?.title).toBe('该文件已在引用列表中');

    // Tab 选中另一个文件
    type('请看 @arch');
    await waitFor(() => expect(within(screen.getByTestId('at-file-popup')).getAllByRole('option')).toHaveLength(1));
    fireEvent.keyDown(box, { key: 'Tab' });
    const refs = within(screen.getByTestId('composer-refs'));
    expect(refs.getAllByRole('button', { name: /预览引用/ })).toHaveLength(2);

    // Esc 关闭弹层（preventDefault：不连带关闭抽屉），不选中
    type('请看 @');
    expect(await screen.findByTestId('at-file-popup')).toBeTruthy();
    expect(fireEvent.keyDown(box, { key: 'Escape' })).toBe(false);
    expect(screen.queryByTestId('at-file-popup')).toBeNull();

    // 点击芯片：右侧抽屉切到 artifact 预览该文件（不内联内容）
    fireEvent.click(refs.getByRole('button', { name: '预览引用 docs/architecture.md' }));
    expect(useUiStore.getState().drawer).toBe('artifact');
    expect(useArtifactStore.getState().target).toMatchObject({ projectId: 'p-1', relPath: 'docs/architecture.md', source: 'ref' });

    // × 移除
    fireEvent.click(refs.getByRole('button', { name: '移除引用 docs/guide.md' }));
    expect(screen.getByTestId('composer-refs').querySelectorAll('.ctx-chip')).toHaveLength(1);

    // 发送：只传相对路径
    fireEvent.change(box, { target: { value: '请看' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart.mock.calls[0][0]).toMatchObject({ prompt: '请看', refs: ['docs/architecture.md'] });
  });

  it('空项目：弹层提示没有可引用的文件；「文件」按钮插入 @', async () => {
    fake.ipc.projectFiles.mockImplementation(async () => ({ items: [], nextCursor: null, truncated: false }));
    renderComposer();
    const box = textbox();
    fireEvent.focus(box);
    fireEvent.click(screen.getByRole('button', { name: '插入 @ 引用项目文件' }));
    expect(box.value).toBe('@');
    const popup = await screen.findByTestId('at-file-popup');
    await waitFor(() => expect(within(popup).getByText('该项目没有可引用的文件。')).toBeTruthy());
    expect(fake.ipc.projectFiles).toHaveBeenCalledWith({ projectId: 'p-1', limit: 50 });
    // 无可选项时 Enter 只收起弹层，不发送
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.queryByTestId('at-file-popup')).toBeNull();
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
  });
});

describe('Composer · D-07 目标指示与调试直连选择器', () => {
  it('debugDirectTarget = false：只有中控目标胶囊（hydrogen · low · 本机节点 local · 就绪），没有直连选择器', async () => {
    useComposerStore.setState({ target: 'codex' }); // 残留选择在开关关闭时不生效
    renderComposer({ debug: false });
    const chip = screen.getByTestId('composer-target');
    expect(chip.tagName).toBe('SPAN');
    expect(chip.getAttribute('data-target')).toBe('controller');
    expect(chip.textContent).toContain('中控');
    expect(chip.textContent).toContain('hydrogen · low');
    // 别名快照不可用：节点回落本机节点 local（FALLBACK_LOCAL_NODE）
    expect(chip.querySelector('.tc-node')?.textContent).toBe('local');
    expect(chip.textContent).toContain('就绪');
    expect(screen.queryByRole('button', { name: /调试直连目标/ })).toBeNull();
    expect(screen.queryByRole('listbox', { name: '调试直连目标' })).toBeNull();

    type('hi');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart.mock.calls[0][0].target).toEqual({ role: 'controller' });
  });

  it('debugDirectTarget = true：4 个受控选项；远端 Claude 未关联远端项目 ID 时置灰并说明，就地关联后可选；没有本机 Claude', async () => {
    renderComposer({ debug: true, project: { ...PROJECT, remoteProjectId: null } });
    fireEvent.click(screen.getByRole('button', { name: /调试直连目标/ }));
    const list = screen.getByRole('listbox', { name: '调试直连目标' });
    const options = within(list).getAllByRole('option');
    expect(options.map((o) => o.getAttribute('data-target'))).toEqual(['controller', 'gemini', 'codex', REMOTE_CLAUDE_TARGET_ID]);
    expect(REMOTE_CLAUDE_TARGET_ID).toBe('claude@remote');
    expect(options[0].textContent).toContain('中控 · 默认');
    expect(options[1].textContent).toContain('本机 · agy');
    expect(options[2].textContent).toContain('本机 · codex');
    const claude = options[3];
    // Q5 = A：选项名为中立槽位名；工具身份由 scope / route（「远端 · claude」）呈现
    expect(claude.querySelector('.ctp-opt-name')?.textContent).toBe('规划（远端）');
    expect(claude.querySelector('.ctp-opt-scope')?.textContent).toBe('远端设备 · 按可用性选择节点 · 首包较慢');
    expect(claude.querySelector('.ctp-opt-route')?.textContent).toContain('远端 · claude');
    // 中立口径：远端目标只呈现「远端 · 工具」，不暴露传输 ID
    expect(claude.textContent).not.toContain('ssh');
    expect(claude.getAttribute('aria-disabled')).toBe('true');
    expect(claude.textContent).toContain('当前项目未关联远端项目 ID');
    // 放置规则未明确允许本机运行 claude：唯一的 Claude 选项是远端目标，列表底部注明策略锁定
    expect(options.filter((o) => /claude/i.test(o.textContent ?? '')).map((o) => o.getAttribute('data-target'))).toEqual([
      REMOTE_CLAUDE_TARGET_ID,
    ]);
    expect(document.querySelector('[data-local-tool="claude"]')?.getAttribute('data-local-access')).toBe('locked');

    fireEvent.click(claude); // 置灰项不可选
    expect(useComposerStore.getState().target).toBe('controller');
    expect(screen.getByRole('listbox', { name: '调试直连目标' })).toBeTruthy();

    const input = screen.getByLabelText('关联远端项目 ID');
    fireEvent.change(input, { target: { value: 'arr-m2' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await waitFor(() => expect(fake.ipc.projectUpdate).toHaveBeenCalledWith({ id: 'p-1', remoteProjectId: 'arr-m2' }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('listbox', { name: '调试直连目标' }))
          .getAllByRole('option')[3]
          .getAttribute('aria-disabled'),
      ).toBe('false'),
    );

    fireEvent.click(within(screen.getByRole('listbox', { name: '调试直连目标' })).getAllByRole('option')[3]);
    expect(screen.queryByRole('listbox', { name: '调试直连目标' })).toBeNull();
    expect(screen.getByTestId('composer-target').getAttribute('data-target')).toBe(REMOTE_CLAUDE_TARGET_ID);
    type('综合两份提案');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart.mock.calls[0][0].target).toEqual({ role: 'claude', node: 'remote-mac-a' });
  });

  it('remote-mac-a 离线：远端 Claude 置灰并写明原因；选择 Codex 后 run_start 走 codex', async () => {
    renderComposer({ debug: true, nodes: [LOCAL_NODE, nodeStatus({ online: false })] });
    fireEvent.click(screen.getByRole('button', { name: /调试直连目标/ }));
    const options = within(screen.getByRole('listbox', { name: '调试直连目标' })).getAllByRole('option');
    expect(options[3].getAttribute('aria-disabled')).toBe('true');
    expect(options[3].textContent).toContain('remote-mac-a 离线或未启用，且没有可用的同厂商备选节点');
    expect(screen.queryByLabelText('关联远端项目 ID')).toBeNull(); // 已关联：无需就地关联

    fireEvent.click(options[2]);
    expect(screen.getByTestId('composer-target').textContent).toContain('直连执行');
    type('评估导出接口');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart.mock.calls[0][0].target).toEqual({ role: 'codex' });
  });

  it('remote-mac-a 离线而 remote-mac-b 可用时，远端 Claude 保持可选并提交同厂商远端节点', async () => {
    fake.ipc.aliasesSnapshot.mockResolvedValue({
      remoteFallbackAuto: true, revision: 'm3', roles: [], aliases: [], nodes: [], runners: [], executables: [], issues: [], policies: {},
    });
    renderComposer({
      debug: true,
      nodes: [LOCAL_NODE, nodeStatus({ online: false }), nodeStatus({ id: 'remote-mac-b', display: 'remote-mac-b' })],
    });
    fireEvent.click(screen.getByRole('button', { name: /调试直连目标/ }));
    const claude = screen.getAllByRole('option')[3];
    await waitFor(() => expect(claude.getAttribute('aria-disabled')).not.toBe('true'));
    expect(claude.getAttribute('data-target')).toBe(REMOTE_CLAUDE_TARGET_ID);
    expect(claude.getAttribute('aria-disabled')).not.toBe('true');
    expect(claude.textContent).toContain('remote-mac-b 可用');
    expect(claude.textContent).toContain('remote-mac-a 不可用，使用同厂商 remote-mac-b');
    fireEvent.click(claude);
    expect(screen.getByTestId('composer-target').querySelector('.tc-node')?.textContent).toContain('remote-mac-b');
    type('评估项目');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runStart.mock.calls[0][0].target).toEqual({ role: 'claude', node: 'remote-mac-b' });
  });
});

describe('Composer · 运行中切换为停止（run_cancel）', () => {
  it('本机 span 运行中：主按钮为「停止运行」，连点只调用一次 run_cancel；运行中 Enter 不发送；终态后恢复发送', async () => {
    const running = span();
    renderComposer({ turns: [turnOf([running])] });
    expect(screen.queryByRole('button', { name: '发送（Enter）' })).toBeNull();
    const stop = screen.getByRole('button', { name: '停止运行' });
    fireEvent.click(stop);
    fireEvent.click(stop);
    await waitFor(() => expect(fake.ipc.runCancel).toHaveBeenCalledTimes(1));
    expect(fake.ipc.runCancel).toHaveBeenCalledWith({ spanId: 'sp-run', reason: 'user' });
    expect(screen.getByRole('button', { name: '正在停止运行' })).toBeTruthy();

    type('补充一句');
    fireEvent.keyDown(textbox(), { key: 'Enter' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(fake.ipc.runStart).not.toHaveBeenCalled();

    act(() => {
      useChatStore.setState({
        turns: [turnOf([{ ...running, state: 'interrupted', errorCode: 'CANCELLED_BY_USER', rev: 3 }])],
      });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '发送（Enter）' })).toBeTruthy());
    expect(useComposerStore.getState().cancelling).toEqual({});
  });

  it('远端 span（有 remoteJobId）：停止需在确认框中显式确认，连点停止按钮不会绕过', async () => {
    const remote = span({
      id: 'sp-remote',
      role: 'claude',
      provider: 'anthropic',
      executable: 'claude',
      modelAlias: 'opus',
      effort: 'xhigh',
      execNode: 'remote-mac-a',
      runner: 'ssh',
      remoteJobId: 'task-7f3a9c',
      remoteState: 'running',
    });
    renderComposer({ turns: [turnOf([remote])] });
    const stop = screen.getByRole('button', { name: '停止运行' });
    fireEvent.click(stop);
    fireEvent.click(stop);
    expect(fake.ipc.runCancel).not.toHaveBeenCalled();
    const confirm = screen.getByRole('group', { name: '确认停止远端运行' });
    expect(confirm.textContent).toContain('taskId task-7f3a9c');
    expect(confirm.textContent).toContain('remote-mac-a');

    fireEvent.click(within(confirm).getByRole('button', { name: '继续运行' }));
    expect(screen.queryByRole('group', { name: '确认停止远端运行' })).toBeNull();
    expect(fake.ipc.runCancel).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '停止运行' }));
    fireEvent.click(within(screen.getByRole('group', { name: '确认停止远端运行' })).getByRole('button', { name: '确认停止' }));
    await waitFor(() => expect(fake.ipc.runCancel).toHaveBeenCalledWith({ spanId: 'sp-remote', reason: 'user' }));
  });
});

describe('Composer · 无会话引导与发送失败', () => {
  it('无选中会话：输入框禁用、发送禁用，提供「新建会话」引导（session_create 后自动选中）', async () => {
    renderComposer({ session: null });
    expect(textbox().disabled).toBe(true);
    expect(screen.getByTestId('composer').getAttribute('data-composer-state')).toBe('no-session');
    expect((screen.getByRole('button', { name: '发送（Enter）' }) as HTMLButtonElement).disabled).toBe(true);
    // D-07 目标指示在无会话时同样可见
    expect(screen.getByTestId('composer-target').textContent).toContain('中控');

    fireEvent.click(screen.getByRole('button', { name: `新建会话 · ${PROJECT.name}` }));
    await waitFor(() => expect(fake.ipc.sessionCreate).toHaveBeenCalledWith({ projectId: 'p-1', title: '新会话' }));
    await waitFor(() => expect(useWorkspaceStore.getState().activeSessionId).toBe('s-new'));
    await waitFor(() => expect(textbox().disabled).toBe(false));
  });

  it('run_start 失败：提示行显示错误码，草稿保留，可关闭提示', async () => {
    fake.ipc.runStart.mockImplementation(async () => {
      throw { code: 'REMOTE_NODE_OFFLINE', message: 'remote-mac-a 当前离线（nodes list）', retryable: true };
    });
    renderComposer();
    const box = type('hi');
    fireEvent.keyDown(box, { key: 'Enter' });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('发送失败');
    expect(alert.textContent).toContain('REMOTE_NODE_OFFLINE');
    expect(box.value).toBe('hi');
    fireEvent.click(screen.getByRole('button', { name: '关闭发送失败提示' }));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
