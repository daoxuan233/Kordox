/**
 * FE-04 ChatWorkbench 组件测试：
 * - 用户轮（prompt / 时间 / @引用产物芯片 → 右侧抽屉 artifact 联动）；
 * - Agent 轮本地 vs 远端头部（远端夹具使用通用传输 `linux-ssh`：`Claude · Opus · xhigh · linux-1 · via linux-ssh`）、
 *   remoteJobId 复制、§9.3 阶段文案；
 * - ErrorCard 约束：remoteState=unknown 取消需二次确认、远端外部审批（CONFIRMATION_REQUIRED · remote_redispatch）无补传 / 重试按钮、
 *   REMOTE_RESULT_UNKNOWN 无重试 create（「前往远端核对」）、PLACEMENT_RULE_DENIED 指向设备设置、
 *   REMOTE_UNAVAILABLE 一键复检远端传输（探针只针对 span.runner）；
 * - 传输中立（M0-F02 R2 · MAJOR-1）：远端 AgentSpanCard / SpanRemedies 的 DOM 与提示不出现具体传输插件或其管理端名称；
 * - 工具事件产物芯片、空态、标题内联重命名、携带上文 N 轮。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, SessionSummary, SpanView, TurnView } from '../../../ipc/types';
import { resetArtifactStore, useArtifactStore } from '../../../state/artifacts';
import { resetChatStore, useChatStore } from '../../../state/chat';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { ChatWorkbench } from '../ChatWorkbench';
import { LinkRemoteProject } from '../SpanRemedies';
import { isRemoteSpan, remotePhaseText, spanIdentity } from '../spanMeta';

/**
 * 传输中立：远端卡片与处置入口不得出现具体传输插件或其管理端名称（M0-F02 R2 · MAJOR-1）。
 * 禁止词拆开拼接，避免本文件自身命中 OSS 卫生扫描（与 review-risk-ui 的源码约束写法一致）。
 */
const TRANSPORT_SPECIFIC = new RegExp(['sync' + '-console', 'mac' + '-bridge', '远端管理端'].join('|'), 'i');

function toastText(): string {
  return JSON.stringify(useToastStore.getState().toasts);
}

const fake = vi.hoisted(() => ({
  ipc: {
    sessionDetail: vi.fn(),
    sessionUpdate: vi.fn(),
    transcriptPage: vi.fn(),
    // V1.2：远端取消只有中立的 remote_job_cancel（{ transportId, req }）
    remoteJobCancel: vi.fn(),
    cliProbe: vi.fn(),
    artifactRead: vi.fn(),
    projectUpdate: vi.fn(),
  },
  writeText: vi.fn(),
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
  updatedAt: Date.UTC(2026, 10, 25, 3, 0, 0),
  lastReplyPreview: null,
  activeSpanCount: 0,
  lastErrorCode: null,
};

const T0 = Date.UTC(2026, 10, 25, 2, 58, 0);

function span(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'sp-local',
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
    state: 'done',
    queuedAt: T0,
    startedAt: T0 + 400,
    endedAt: T0 + 8800,
    exitCode: 0,
    errorCode: null,
    errorMessage: null,
    finalText: '**M1 IPC 契约梳理**\n\n- 命令 24 个',
    transcriptLines: 3,
    transcriptSha256: 'a'.repeat(64),
    parserCaps: { file: false, mcp: false, skill: false, usage: false, duration: false },
    remoteJobId: null,
    remoteState: null,
    rev: 3,
    ...overrides,
  };
}

function remoteSpan(overrides: Partial<SpanView> = {}): SpanView {
  return span({
    id: 'sp-remote',
    role: 'claude',
    provider: 'anthropic',
    executable: 'claude',
    modelAlias: 'opus',
    cliModel: 'claude-opus-5-5',
    effort: 'xhigh',
    execNode: 'linux-1',
    // 通用远端传输（V1.2：runner 是任意非本机的传输 ID），不写死任何具体传输插件
    runner: 'linux-ssh',
    state: 'running',
    endedAt: null,
    exitCode: null,
    finalText: null,
    transcriptSha256: null,
    remoteJobId: 'task-7f3a9c',
    remoteState: 'running',
    rev: 2,
    ...overrides,
  });
}

function turn(spans: SpanView[], overrides: Partial<TurnView> = {}): TurnView {
  return {
    id: 't-1',
    seq: 1,
    userPrompt: '帮我梳理 M1 的 IPC 契约要点',
    refs: ['docs/architecture.md'],
    createdAt: T0,
    replyText: spans[0]?.state === 'done' ? spans[0].finalText : null,
    spans,
    ...overrides,
  };
}

function seedWorkspace(session: SessionSummary = SESSION): void {
  useWorkspaceStore.setState({
    status: 'ready',
    sessionsStatus: 'ready',
    projects: [PROJECT],
    sessions: [session],
    activeSessionId: session.id,
    activeProjectId: session.projectId,
  });
}

async function renderWith(turns: TurnView[], session: SessionSummary = SESSION) {
  fake.ipc.sessionDetail.mockImplementation(async () => ({ session, turns }));
  seedWorkspace(session);
  const utils = render(<ChatWorkbench />);
  await waitFor(() => expect(document.querySelector('[data-chat-state="turns"], [data-chat-state="fresh"]')).toBeTruthy());
  return utils;
}

function card(spanId: string): HTMLElement {
  const el = document.querySelector(`[data-span-id="${spanId}"]`);
  if (!el) throw new Error(`span 卡片未渲染：${spanId}`);
  return el as HTMLElement;
}

beforeEach(() => {
  // 调用计数逐测试隔离（与 app-shell / boot 测试一致；不依赖 restoreMocks 对 vi.fn 的处理语义）
  vi.clearAllMocks();
  // 先复位 URL，再按「干净的 URL」重置各 store（ui / projects 的初始值读取 ?drawer= / ?session=）
  window.history.replaceState(null, '', '/');
  resetChatStore();
  resetWorkspaceStore();
  resetUiStore();
  resetArtifactStore();
  useToastStore.setState({ toasts: [] });
  fake.writeText.mockImplementation(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: fake.writeText }, configurable: true });
  fake.ipc.transcriptPage.mockImplementation(async () => ({ lines: [], lastSeq: -1, eof: true }));
  fake.ipc.remoteJobCancel.mockImplementation(async () => undefined);
  fake.ipc.cliProbe.mockImplementation(async () => [
    {
      executable: 'linux-ssh',
      ok: true,
      live: false,
      version: 'OpenSSH_9.9',
      resolvedPath: null,
      programKind: 'exe',
      errorCode: null,
      detail: '握手：ok',
      durationMs: 180,
      probedAt: 0,
    },
  ]);
  fake.ipc.sessionUpdate.mockImplementation(async (req: { id: string; title: string }) => ({ ...SESSION, title: req.title }));
  fake.ipc.artifactRead.mockImplementation(async (req: { projectId: string; relPath: string }) => ({
    projectId: req.projectId,
    relPath: req.relPath,
    bytes: 10,
    sha256: 'b'.repeat(64),
    mime: 'text/markdown',
    kind: 'text',
    encoding: 'utf8',
    content: '# 架构',
    truncated: false,
    utf8Lossy: false,
  }));
});

afterEach(() => {
  cleanup();
  resetChatStore();
  resetWorkspaceStore();
  resetArtifactStore();
});

describe('ChatWorkbench · 会话栏与空态', () => {
  it('未选会话：idle 空态（内联 SVG）+ 注入的引导内容；不读取会话详情', () => {
    render(<ChatWorkbench idle={<p>引导内容</p>} />);
    expect(document.querySelector('[data-chat-state="idle"]')).toBeTruthy();
    expect(document.querySelector('.chat-empty svg.empty-art')).toBeTruthy();
    expect(screen.getByText('引导内容')).toBeTruthy();
    expect(screen.getByText('未选择项目')).toBeTruthy();
    expect(fake.ipc.sessionDetail).not.toHaveBeenCalled();
  });

  it('新会话没有轮次：fresh 空态', async () => {
    await renderWith([], { ...SESSION, title: '新会话', status: 'idle' });
    expect(screen.getByRole('heading', { name: '新会话 · 还没有轮次' })).toBeTruthy();
    expect(screen.getByTestId('history-carry').textContent).toContain('携带上文 0 轮 · 最多 6 轮 / 24 KiB');
  });

  it('会话栏：项目名、标题内联重命名（session_update）、携带上文 N 轮', async () => {
    await renderWith([turn([span()])]);
    expect(screen.getByText('arrangement-studio')).toBeTruthy();
    expect(screen.getByTestId('history-carry').textContent).toContain('携带上文 1 轮 · 最多 6 轮 / 24 KiB');

    fireEvent.click(screen.getByRole('button', { name: /重命名会话/ }));
    const input = screen.getByRole('textbox', { name: '会话标题' });
    fireEvent.change(input, { target: { value: '  M1 契约复盘  ' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await waitFor(() => expect(fake.ipc.sessionUpdate).toHaveBeenCalledWith({ id: 's-1', title: 'M1 契约复盘' }));
    await waitFor(() => expect(useWorkspaceStore.getState().sessions[0].title).toBe('M1 契约复盘'));
  });
});

describe('ChatWorkbench · 用户轮与产物芯片', () => {
  it('显示 prompt 与提交时间；@引用芯片点击 → 抽屉切到 artifact 并写入目标路径', async () => {
    await renderWith([turn([span()])]);
    const user = document.querySelector('.turn-user') as HTMLElement;
    expect(within(user).getByText('帮我梳理 M1 的 IPC 契约要点')).toBeTruthy();
    expect(user.querySelector('time')?.getAttribute('dateTime')).toBe(new Date(T0).toISOString());

    const chip = within(user).getByRole('button', { name: '在右侧预览 docs/architecture.md' });
    expect(useUiStore.getState().drawer).toBeNull();
    fireEvent.click(chip);
    expect(useUiStore.getState().drawer).toBe('artifact');
    expect(useArtifactStore.getState().target).toMatchObject({
      projectId: 'p-1',
      relPath: 'docs/architecture.md',
      source: 'ref',
    });
  });

  it('工具事件中的文件目标生成「工具产物」芯片（run:agent-event → chat store）', async () => {
    await renderWith([turn([span()])]);
    act(() => {
      useChatStore.getState().applyAgentEvent({
        spanId: 'sp-local',
        sourceSeq: 1,
        event: { kind: 'toolCall', shape: 'file', name: 'read_file', target: 'src/main.rs', callId: 'c1' },
      });
      useChatStore.getState().applyAgentEvent({
        spanId: 'sp-local',
        sourceSeq: 2,
        event: { kind: 'toolCall', shape: 'tool', name: 'shell', target: 'rg --files', callId: 'c2' },
      });
    });
    const tools = within(card('sp-local')).getByRole('list', { name: '工具产物' });
    const chips = within(tools).getAllByRole('button');
    expect(chips).toHaveLength(1); // 「rg --files」不是文件路径，不生成芯片
    fireEvent.click(chips[0]);
    expect(useArtifactStore.getState().target).toMatchObject({ relPath: 'src/main.rs', source: 'tool' });
  });
});

describe('ChatWorkbench · Agent 轮本地 vs 远端', () => {
  it('本地：角色 · 别名 · effort · 节点 · executable；Markdown 正文', async () => {
    await renderWith([turn([span()])]);
    const local = card('sp-local');
    const ident = within(local).getByTestId('span-identity');
    expect(Array.from(ident.children).map((el) => el.textContent)).toEqual(['中控', 'Hydrogen', 'low', 'local', 'agy']);
    expect(within(local).getByTestId('span-state').textContent).toBe('已完成');
    expect(local.querySelector('.md strong')?.textContent).toBe('M1 IPC 契约梳理');
    expect(local.querySelector('.remote-bar')).toBeNull();
    expect(within(local).getByText('8.4s')).toBeTruthy();
    expect(within(local).getByText('Token 未记录')).toBeTruthy();
  });

  it('远端：规划 · Opus · xhigh · linux-1 · via linux-ssh；taskId 一键复制；§9.3 阶段文案', async () => {
    await renderWith([turn([remoteSpan()], { replyText: null })]);
    const remote = card('sp-remote');
    // Q5 = A：角色码 claude 展示为中立槽位名「规划」
    expect(spanIdentity(remoteSpan()).join(' · ')).toBe('规划 · Opus · xhigh · linux-1 · via linux-ssh');
    expect(within(remote).getByTestId('span-identity').textContent).toContain('via linux-ssh');
    expect(remote.className).toContain('is-remote');
    expect(remote.querySelector('[data-remote-phase]')?.getAttribute('data-remote-phase')).toBe('远端执行中 · linux-1');
    expect(within(remote).getByTestId('remote-limit-hint').textContent).toContain('远端正文上限 8,000 字符');
    expect(remote.outerHTML).not.toMatch(TRANSPORT_SPECIFIC);

    fireEvent.click(within(remote).getByRole('button', { name: '复制 taskId task-7f3a9c' }));
    await waitFor(() => expect(fake.writeText).toHaveBeenCalledWith('task-7f3a9c'));
    await waitFor(() => expect(within(remote).getByRole('button', { name: 'taskId 已复制' })).toBeTruthy());
  });

  it('远端判定只看 runner 是否为本机（与 orchMeta.needsRemoteCheck / RemoteStatusBar / DecisionCard 一致）', () => {
    expect(isRemoteSpan({ runner: 'local' })).toBe(false);
    expect(isRemoteSpan({ runner: '' })).toBe(false);
    expect(isRemoteSpan({ runner: 'linux-ssh' })).toBe(true);
    // 缺省远端通道（ssh）与任意自定义传输 ID 同样按通用规则识别，身份段按 runner 原样中性展示
    expect(isRemoteSpan({ runner: 'ssh' })).toBe(true);
    expect(spanIdentity(remoteSpan({ runner: 'gpu-farm' }))[4]).toBe('via gpu-farm');
    expect(spanIdentity(span())[4]).toBe('agy');
  });

  it('§9.3 阶段文案：排队 / 提交到 linux-1… / 远端执行中 · linux-1 / 终态', () => {
    expect(remotePhaseText(remoteSpan({ state: 'queued', remoteJobId: null }))).toBe('排队');
    expect(remotePhaseText(remoteSpan({ state: 'running', remoteJobId: null }))).toBe('提交到 linux-1…');
    expect(remotePhaseText(remoteSpan({ state: 'running' }))).toBe('远端执行中 · linux-1');
    expect(remotePhaseText(remoteSpan({ state: 'done' }))).toBe('已完成');
    expect(remotePhaseText(remoteSpan({ state: 'failed' }))).toBe('失败');
    expect(remotePhaseText(remoteSpan({ state: 'interrupted' }))).toBe('已中断');
  });

  it('远端完成：显示远端回复与 8,000 字符上限计数', async () => {
    const text = '远端综合已完成（回复）';
    await renderWith([turn([remoteSpan({ state: 'done', finalText: text, remoteState: 'succeeded', endedAt: T0 + 60_000 })])]);
    const remote = card('sp-remote');
    expect(remote.querySelector('[data-remote-phase]')?.getAttribute('data-remote-phase')).toBe('已完成');
    expect(within(remote).getByTestId('remote-limit-hint').textContent).toContain(`当前 ${Array.from(text).length}`);
  });
});

describe('ChatWorkbench · ErrorCard 与 §9.3 处置', () => {
  it('remoteState = unknown：「取消远端任务」需二次确认后才调用中立 remote_job_cancel（transportId = span.runner）', async () => {
    await renderWith([
      turn([
        remoteSpan({
          state: 'failed',
          errorCode: 'PROCESS_TIMEOUT',
          errorMessage: '本机等待超时',
          remoteState: 'unknown',
          endedAt: T0 + 1_920_000,
        }),
      ]),
    ]);
    const remote = card('sp-remote');
    fireEvent.click(within(remote).getByRole('button', { name: '取消远端任务' }));
    expect(fake.ipc.remoteJobCancel).not.toHaveBeenCalled();
    expect(within(remote).getByText(/将通知远端设备 linux-1 终止该任务/)).toBeTruthy();
    // 界面不暴露任何 `*_task_cancel` 形式的 IPC 命令名
    expect(remote.textContent).not.toMatch(/[a-z]+_task_cancel/);
    expect(remote.outerHTML).not.toMatch(TRANSPORT_SPECIFIC);

    // 「保留任务」退出确认，不调用
    fireEvent.click(within(remote).getByRole('button', { name: '保留任务' }));
    expect(fake.ipc.remoteJobCancel).not.toHaveBeenCalled();

    fireEvent.click(within(remote).getByRole('button', { name: '取消远端任务' }));
    fireEvent.click(within(remote).getByRole('button', { name: '确认取消远端任务' }));
    await waitFor(() => expect(fake.ipc.remoteJobCancel).toHaveBeenCalledTimes(1));
    expect(fake.ipc.remoteJobCancel).toHaveBeenCalledWith({ transportId: 'linux-ssh', req: { spanId: 'sp-remote' } });
    // V1.2：取消只走中立的 remote_job_cancel，不连带触发其它 IPC 写命令
    expect(fake.ipc.projectUpdate).not.toHaveBeenCalled();
    expect(fake.ipc.cliProbe).not.toHaveBeenCalled();
  });

  it('远端外部审批（远端 span · CONFIRMATION_REQUIRED）：只显示说明，没有补传 --confirm / 重试按钮', async () => {
    await renderWith([
      turn([remoteSpan({ state: 'failed', errorCode: 'CONFIRMATION_REQUIRED', errorMessage: 'exit 3', remoteState: 'blocked', endedAt: T0 + 5000 })]),
    ]);
    const remote = card('sp-remote');
    const errorCard = remote.querySelector<HTMLElement>('[data-error-code="CONFIRMATION_REQUIRED"]');
    expect(errorCard).toBeTruthy();
    // span 只持久化错误码：远端 span 的 CONFIRMATION_REQUIRED 一律按 remote_redispatch 外部审批文案展示
    expect(errorCard?.textContent).toContain('远端任务需要人工确认');
    expect(errorCard?.textContent).toContain('不会代替你确认');
    const note = within(remote).getByTestId('confirm-required-note').textContent ?? '';
    expect(note).toContain('评审与重试是独立操作');
    expect(note).toContain('Kordox 不会自动提交');
    expect(note).not.toMatch(/Arrangement/);
    expect(remote.outerHTML).not.toMatch(TRANSPORT_SPECIFIC);
    const labels = within(remote)
      .getAllByRole('button')
      .map((b) => `${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''}`);
    for (const label of labels) {
      expect(label).not.toMatch(/--confirm|确认执行|重试|重新发送|补传/);
    }
  });

  it('REMOTE_RESULT_UNKNOWN：显示回读状态与「前往远端核对」，不提供重试 create', async () => {
    await renderWith([
      turn([
        remoteSpan({
          state: 'failed',
          errorCode: 'REMOTE_RESULT_UNKNOWN',
          errorMessage: '写请求超时（exit 4）',
          remoteJobId: null,
          remoteState: null,
          endedAt: T0 + 5000,
        }),
      ]),
    ]);
    const remote = card('sp-remote');
    expect(within(remote).getByText('回读状态')).toBeTruthy();
    expect(within(remote).getByText('回读未定位到任务')).toBeTruthy();
    expect(within(remote).getByText('远端项目 ID')).toBeTruthy();
    // 与 errorCatalog（「先在远端核对」）/ DecisionCard（「我已核对远端旧任务」）口径一致
    expect(within(remote).getByText(/请先在远端核对。/)).toBeTruthy();
    expect(remote.outerHTML).not.toMatch(TRANSPORT_SPECIFIC);
    const check = within(remote).getByRole('button', { name: '前往远端核对' });
    fireEvent.click(check);
    await waitFor(() => expect(fake.writeText).toHaveBeenCalled());
    const checklist = String(fake.writeText.mock.lastCall?.[0] ?? '');
    expect(checklist).toContain('请先在远端核对');
    expect(checklist).toContain('远端项目 ID：arr-m1');
    expect(checklist).toContain('linux-ssh · linux-1');
    expect(checklist).toContain('sp-remote');
    expect(checklist).toContain('不会自动重放 tasks create');
    expect(checklist).not.toMatch(TRANSPORT_SPECIFIC);
    await waitFor(() => expect(within(remote).getByRole('button', { name: '核对信息已复制' })).toBeTruthy());
    expect(within(remote).queryByRole('button', { name: /重试|重新发送|create/ })).toBeNull();
    expect(within(remote).queryByRole('button', { name: '取消远端任务' })).toBeNull(); // 没有 taskId 无法取消
  });

  it('PLACEMENT_RULE_DENIED：提示放置限制并打开设备设置', async () => {
    await renderWith([
      turn([
        span({
          id: 'sp-denied',
          role: 'claude',
          provider: 'anthropic',
          executable: 'claude',
          modelAlias: 'opus',
          effort: 'xhigh',
          execNode: 'local',
          state: 'failed',
          finalText: null,
          errorCode: 'PLACEMENT_RULE_DENIED',
          errorMessage: 'The active policy denies this placement',
        }),
      ]),
    ]);
    const locked = card('sp-denied');
    expect(locked.querySelector('[data-error-code="PLACEMENT_RULE_DENIED"]')).toBeTruthy();
    expect(within(locked).getByText('安全策略')).toBeTruthy();
    expect(within(locked).queryByRole('button', { name: /重试/ })).toBeNull();
    fireEvent.click(within(locked).getByRole('button', { name: '查看设备与模型' }));
    expect(useUiStore.getState().modal).toBe('nodes');
  });

  it('REMOTE_UNAVAILABLE：一键复检远端传输 = cli_probe([span.runner])（被动探针）', async () => {
    await renderWith([
      turn([remoteSpan({ state: 'failed', errorCode: 'REMOTE_UNAVAILABLE', errorMessage: '远端传输插件未响应', remoteJobId: null, remoteState: null, endedAt: T0 + 100 })]),
    ]);
    fireEvent.click(within(card('sp-remote')).getByRole('button', { name: '一键复检远端传输' }));
    await waitFor(() => expect(fake.ipc.cliProbe).toHaveBeenCalledWith({ live: false, executables: ['linux-ssh'] }));
    await waitFor(() => expect(within(card('sp-remote')).getByText(/复检通过 · 握手：ok/)).toBeTruthy());
    expect(toastText()).toContain('远端传输复检通过');
    expect(card('sp-remote').outerHTML).not.toMatch(TRANSPORT_SPECIFIC);
    expect(toastText()).not.toMatch(TRANSPORT_SPECIFIC);
  });

  it('REMOTE_AUTH_FAILED：复检只认该 span 传输的探针结果；未返回时提示「未返回该远端传输的探针结果」', async () => {
    // 探针只返回了另一条传输的结果：不得误判为本 span 的传输已恢复
    fake.ipc.cliProbe.mockImplementationOnce(async () => [
      { executable: 'other-transport', ok: true, live: false, version: null, resolvedPath: null, programKind: 'exe', errorCode: null, detail: 'ok', durationMs: 1, probedAt: 0 },
    ]);
    await renderWith([
      turn([remoteSpan({ state: 'failed', errorCode: 'REMOTE_AUTH_FAILED', errorMessage: 'HTTP 401', remoteJobId: null, remoteState: null, endedAt: T0 + 100 })]),
    ]);
    fireEvent.click(within(card('sp-remote')).getByRole('button', { name: '一键复检远端传输' }));
    await waitFor(() => expect(within(card('sp-remote')).getByText(/复检未通过 · 未返回该远端传输的探针结果/)).toBeTruthy());
    expect(fake.ipc.cliProbe).toHaveBeenCalledExactlyOnceWith({ live: false, executables: ['linux-ssh'] });
    expect(toastText()).toContain('远端传输仍不可用');
    expect(toastText()).not.toMatch(TRANSPORT_SPECIFIC);
    expect(card('sp-remote').outerHTML).not.toMatch(TRANSPORT_SPECIFIC);
  });

  it('LEGACY：保留历史错误消息，不提供项目关联', async () => {
    await renderWith([
      turn([remoteSpan({ state: 'failed', errorCode: 'LEGACY', errorMessage: '历史项目未映射', remoteJobId: null, remoteState: null, endedAt: T0 + 100 })]),
    ]);
    const remote = card('sp-remote');
    expect(remote.querySelector('[data-error-code="LEGACY"]')).toBeTruthy();
    expect(within(remote).getByText('历史项目未映射')).toBeTruthy();
    expect(within(remote).queryByRole('button', { name: '保存关联' })).toBeNull();
    expect(fake.ipc.projectUpdate).not.toHaveBeenCalled();
  });
});

describe('ChatWorkbench · 传输中立（M0-F02 R2 · MAJOR-1）', () => {
  function remoteTurn(n: number, overrides: Partial<SpanView>): TurnView {
    const id = `sp-r${n}`;
    return turn([remoteSpan({ id, turnId: `t-${n}`, ...overrides })], { id: `t-${n}`, seq: n, replyText: null });
  }

  it('远端 AgentSpanCard / SpanRemedies 各处置态的 DOM 不含具体传输插件或其管理端名称', async () => {
    const failed = { state: 'failed', remoteJobId: null, remoteState: null, endedAt: T0 + 5000 } as const;
    await renderWith([
      remoteTurn(1, { state: 'running', remoteJobId: null, remoteState: null }),
      remoteTurn(2, { ...failed, errorCode: 'REMOTE_UNAVAILABLE', errorMessage: '远端传输插件未响应' }),
      remoteTurn(3, { ...failed, errorCode: 'REMOTE_AUTH_FAILED', errorMessage: 'HTTP 401' }),
      remoteTurn(4, { ...failed, errorCode: 'REMOTE_RESULT_UNKNOWN', errorMessage: '写请求超时' }),
      remoteTurn(5, { ...failed, errorCode: 'CONFIRMATION_REQUIRED', errorMessage: 'exit 3', remoteJobId: 'task-5', remoteState: 'blocked' }),
      remoteTurn(6, { ...failed, errorCode: 'PROCESS_TIMEOUT', errorMessage: '本机等待超时', remoteJobId: 'task-6', remoteState: 'unknown' }),
      remoteTurn(7, { state: 'done', finalText: '远端回复', remoteJobId: 'task-7', remoteState: 'succeeded', endedAt: T0 + 9000 }),
    ]);
    const cards = Array.from(document.querySelectorAll<HTMLElement>('[data-span-id^="sp-r"]'));
    expect(cards).toHaveLength(7);
    for (const el of cards) {
      expect(el.getAttribute('data-runner')).toBe('linux-ssh');
      expect(within(el).getByTestId('span-identity').textContent).toContain('via linux-ssh');
      expect(el.outerHTML).not.toMatch(TRANSPORT_SPECIFIC);
    }
    expect(within(card('sp-r1')).getByText('linux-1 远端执行中：远端传输不推送增量正文，完成后一次性返回远端回复。')).toBeTruthy();
    expect(card('sp-r1').textContent).not.toMatch(/--wait/);
    expect(within(card('sp-r2')).getByRole('button', { name: '一键复检远端传输' })).toBeTruthy();
    expect(within(card('sp-r3')).getByRole('button', { name: '一键复检远端传输' })).toBeTruthy();
    expect(within(card('sp-r4')).getByRole('button', { name: '前往远端核对' })).toBeTruthy();

    // 展开交互态（取消远端任务的二次确认 / 复检结果）后同样保持中立
    fireEvent.click(within(card('sp-r6')).getByRole('button', { name: '取消远端任务' }));
    fireEvent.click(within(card('sp-r2')).getByRole('button', { name: '一键复检远端传输' }));
    await waitFor(() => expect(within(card('sp-r2')).getByText(/复检通过/)).toBeTruthy());
    for (const id of ['sp-r2', 'sp-r6']) expect(card(id).outerHTML).not.toMatch(TRANSPORT_SPECIFIC);
    expect(toastText()).not.toMatch(TRANSPORT_SPECIFIC);
  });

  it('LinkRemoteProject：中性文案「关联远端项目 ID」，保存仍兼容调用 project_update.remoteProjectId', async () => {
    seedWorkspace();
    fake.ipc.projectUpdate.mockImplementation(async (req: { id: string; remoteProjectId: string | null }) => ({
      ...PROJECT,
      remoteProjectId: req.remoteProjectId,
    }));
    const { container } = render(<LinkRemoteProject project={PROJECT} />);
    expect(container.textContent).toContain('关联远端项目 ID');
    const input = screen.getByRole('textbox', { name: /关联远端项目 ID/ });
    fireEvent.change(input, { target: { value: ' arr-m2 ' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await waitFor(() => expect(fake.ipc.projectUpdate).toHaveBeenCalledWith({ id: 'p-1', remoteProjectId: 'arr-m2' }));
    await waitFor(() => expect(screen.getByText('已关联远端项目「arr-m2」，可重新发送。')).toBeTruthy());
    expect(toastText()).toContain('已关联远端项目');
    expect(container.innerHTML).not.toMatch(TRANSPORT_SPECIFIC);
    expect(toastText()).not.toMatch(TRANSPORT_SPECIFIC);
    cleanup();

    const orphan = render(<LinkRemoteProject project={null} />);
    expect(orphan.container.textContent).toBe('会话所属项目不存在或已移除，无法关联远端项目。');
  });
});

describe('ChatWorkbench · 过程事件 + 原始 stream-json', () => {
  it('默认折叠；展开后才读取原始流（transcript_page 必传 limit）', async () => {
    await renderWith([turn([span()])]);
    const local = card('sp-local');
    const toggle = within(local).getByRole('button', { name: /过程事件 \+ 原始 stream-json/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(fake.ipc.transcriptPage).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(fake.ipc.transcriptPage).toHaveBeenCalledTimes(1));
    expect(fake.ipc.transcriptPage.mock.calls[0][0]).toMatchObject({ spanId: 'sp-local', limit: 500 });
    expect(within(local).getByRole('region', { name: '过程事件' })).toBeTruthy();
  });
});
