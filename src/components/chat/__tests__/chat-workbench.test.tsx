/**
 * FE-04 ChatWorkbench 组件测试：
 * - 用户轮（prompt / 时间 / @引用产物芯片 → 右侧抽屉 artifact 联动）；
 * - Agent 轮本地 vs 远端头部（`Claude · Opus · xhigh · mac-1 · via mac-bridge`）、remoteTaskId 复制、§9.3 阶段文案；
 * - ErrorCard 约束：remoteState=unknown 取消需二次确认、BRIDGE_CONFIRM_REQUIRED 无补传 / 重试按钮、
 *   BRIDGE_RESULT_UNKNOWN 无重试 create、LOCAL_ANTHROPIC_FORBIDDEN 指向 Claude@mac-1、BRIDGE_UNAVAILABLE 一键复检；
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
import { resetUiStore, useUiStore } from '../../../state/ui';
import { ChatWorkbench } from '../ChatWorkbench';
import { remotePhaseText, spanIdentity } from '../spanMeta';

const fake = vi.hoisted(() => ({
  ipc: {
    sessionDetail: vi.fn(),
    sessionUpdate: vi.fn(),
    transcriptPage: vi.fn(),
    bridgeTaskCancel: vi.fn(),
    remoteTaskCancel: vi.fn(),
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
  bridgeProjectId: 'arr-m1',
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
    execNode: 'local-win',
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
    remoteTaskId: null,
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
    execNode: 'mac-1',
    runner: 'mac-bridge',
    state: 'running',
    endedAt: null,
    exitCode: null,
    finalText: null,
    transcriptSha256: null,
    remoteTaskId: 'task-7f3a9c',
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
  fake.writeText.mockImplementation(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: fake.writeText }, configurable: true });
  fake.ipc.transcriptPage.mockImplementation(async () => ({ lines: [], lastSeq: -1, eof: true }));
  fake.ipc.bridgeTaskCancel.mockImplementation(async () => undefined);
  fake.ipc.remoteTaskCancel.mockImplementation(async () => undefined);
  fake.ipc.cliProbe.mockImplementation(async () => [
    {
      executable: 'mac-bridge',
      ok: true,
      live: false,
      version: 'node v24.18.0',
      resolvedPath: null,
      programKind: 'exe',
      errorCode: null,
      detail: 'doctor --json：ok',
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
    expect(Array.from(ident.children).map((el) => el.textContent)).toEqual(['中控', 'Hydrogen', 'low', 'local-win', 'agy']);
    expect(within(local).getByTestId('span-state').textContent).toBe('已完成');
    expect(local.querySelector('.md strong')?.textContent).toBe('M1 IPC 契约梳理');
    expect(local.querySelector('.remote-bar')).toBeNull();
    expect(within(local).getByText('8.4s')).toBeTruthy();
    expect(within(local).getByText('Token 未记录')).toBeTruthy();
  });

  it('远端：Claude · Opus · xhigh · mac-1 · via mac-bridge；taskId 一键复制；§9.3 阶段文案', async () => {
    await renderWith([turn([remoteSpan()], { replyText: null })]);
    const remote = card('sp-remote');
    expect(spanIdentity(remoteSpan()).join(' · ')).toBe('Claude · Opus · xhigh · mac-1 · via mac-bridge');
    expect(within(remote).getByTestId('span-identity').textContent).toContain('via mac-bridge');
    expect(remote.querySelector('[data-remote-phase]')?.getAttribute('data-remote-phase')).toBe('远端执行中 · mac-1');
    expect(within(remote).getByTestId('remote-limit-hint').textContent).toContain('远端正文上限 8,000 字符');

    fireEvent.click(within(remote).getByRole('button', { name: '复制 taskId task-7f3a9c' }));
    await waitFor(() => expect(fake.writeText).toHaveBeenCalledWith('task-7f3a9c'));
    await waitFor(() => expect(within(remote).getByRole('button', { name: 'taskId 已复制' })).toBeTruthy());
  });

  it('§9.3 阶段文案：排队 / 提交到 mac-1… / 远端执行中 · mac-1 / 终态', () => {
    expect(remotePhaseText(remoteSpan({ state: 'queued', remoteTaskId: null }))).toBe('排队');
    expect(remotePhaseText(remoteSpan({ state: 'running', remoteTaskId: null }))).toBe('提交到 mac-1…');
    expect(remotePhaseText(remoteSpan({ state: 'running' }))).toBe('远端执行中 · mac-1');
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
  it('remoteState = unknown：「取消远端任务」需二次确认后才调用中立 remote_task_cancel（transportId = span.runner）', async () => {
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
    expect(fake.ipc.remoteTaskCancel).not.toHaveBeenCalled();
    expect(within(remote).getByText(/将通知远端设备 mac-1 终止该任务/)).toBeTruthy();
    expect(remote.textContent).not.toMatch(/bridge_task_cancel|remote_task_cancel/);

    // 「保留任务」退出确认，不调用
    fireEvent.click(within(remote).getByRole('button', { name: '保留任务' }));
    expect(fake.ipc.remoteTaskCancel).not.toHaveBeenCalled();

    fireEvent.click(within(remote).getByRole('button', { name: '取消远端任务' }));
    fireEvent.click(within(remote).getByRole('button', { name: '确认取消远端任务' }));
    await waitFor(() => expect(fake.ipc.remoteTaskCancel).toHaveBeenCalledTimes(1));
    expect(fake.ipc.remoteTaskCancel).toHaveBeenCalledWith({ transportId: 'mac-bridge', req: { spanId: 'sp-remote' } });
    // V1.2：不再直接调用 bridge_* 迁移命令
    expect(fake.ipc.bridgeTaskCancel).not.toHaveBeenCalled();
  });

  it('BRIDGE_CONFIRM_REQUIRED：只显示说明，没有补传 --confirm / 重试按钮', async () => {
    await renderWith([
      turn([remoteSpan({ state: 'failed', errorCode: 'BRIDGE_CONFIRM_REQUIRED', errorMessage: 'exit 3', remoteState: 'blocked', endedAt: T0 + 5000 })]),
    ]);
    const remote = card('sp-remote');
    expect(remote.querySelector('[data-error-code="BRIDGE_CONFIRM_REQUIRED"]')).toBeTruthy();
    expect(within(remote).getByTestId('confirm-required-note').textContent).toContain('评审与重试是独立操作');
    const labels = within(remote)
      .getAllByRole('button')
      .map((b) => `${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''}`);
    for (const label of labels) {
      expect(label).not.toMatch(/--confirm|确认执行|重试|重新发送|补传/);
    }
  });

  it('BRIDGE_RESULT_UNKNOWN：显示回读状态与「到 sync-console 核对」，不提供重试 create', async () => {
    await renderWith([
      turn([
        remoteSpan({
          state: 'failed',
          errorCode: 'BRIDGE_RESULT_UNKNOWN',
          errorMessage: '写请求超时（exit 4）',
          remoteTaskId: null,
          remoteState: null,
          endedAt: T0 + 5000,
        }),
      ]),
    ]);
    const remote = card('sp-remote');
    expect(within(remote).getByText('回读状态')).toBeTruthy();
    expect(within(remote).getByText('回读未定位到任务')).toBeTruthy();
    const check = within(remote).getByRole('button', { name: /到 sync-console 核对/ });
    fireEvent.click(check);
    await waitFor(() => expect(fake.writeText).toHaveBeenCalled());
    const checklist = String(fake.writeText.mock.lastCall?.[0] ?? '');
    expect(checklist).toContain('arr-m1');
    expect(checklist).toContain('sp-remote');
    expect(checklist).toContain('不会自动重放 tasks create');
    expect(within(remote).queryByRole('button', { name: /重试|重新发送|create/ })).toBeNull();
    expect(within(remote).queryByRole('button', { name: '取消远端任务' })).toBeNull(); // 没有 taskId 无法取消
  });

  it('LOCAL_ANTHROPIC_FORBIDDEN：U-01 锁定提示指向 Claude@mac-1', async () => {
    await renderWith([
      turn([
        span({
          id: 'sp-u01',
          role: 'claude',
          provider: 'anthropic',
          executable: 'claude',
          modelAlias: 'opus',
          effort: 'xhigh',
          execNode: 'local-win',
          state: 'failed',
          finalText: null,
          errorCode: 'LOCAL_ANTHROPIC_FORBIDDEN',
          errorMessage: 'U-01：Claude（anthropic）模型禁止在本机运行',
        }),
      ]),
    ]);
    const locked = card('sp-u01');
    expect(locked.querySelector('[data-error-code="LOCAL_ANTHROPIC_FORBIDDEN"]')).toBeTruthy();
    expect(within(locked).getByText('mac-bridge（mac-1 / mac-2）')).toBeTruthy();
    expect(within(locked).queryByRole('button', { name: /重试/ })).toBeNull();
    fireEvent.click(within(locked).getByRole('button', { name: '查看远端 Claude' }));
    expect(useUiStore.getState().modal).toBe('nodes');
  });

  it('BRIDGE_UNAVAILABLE：一键复检 = cli_probe(["mac-bridge"])（被动探针）', async () => {
    await renderWith([
      turn([remoteSpan({ state: 'failed', errorCode: 'BRIDGE_UNAVAILABLE', errorMessage: 'bridge.mjs 不存在', remoteTaskId: null, remoteState: null, endedAt: T0 + 100 })]),
    ]);
    fireEvent.click(within(card('sp-remote')).getByRole('button', { name: /一键复检 mac-bridge/ }));
    await waitFor(() => expect(fake.ipc.cliProbe).toHaveBeenCalledWith({ live: false, executables: ['mac-bridge'] }));
    await waitFor(() => expect(within(card('sp-remote')).getByText(/复检通过/)).toBeTruthy());
  });

  it('BRIDGE_PROJECT_UNMAPPED：内联关联 sync-console 项目 ID（格式校验后 project_update）', async () => {
    fake.ipc.projectUpdate.mockImplementation(async (req: { id: string; bridgeProjectId: string | null }) => ({
      ...PROJECT,
      bridgeProjectId: req.bridgeProjectId,
    }));
    await renderWith([
      turn([remoteSpan({ state: 'failed', errorCode: 'BRIDGE_PROJECT_UNMAPPED', errorMessage: '未关联', remoteTaskId: null, remoteState: null, endedAt: T0 + 100 })]),
    ]);
    const remote = card('sp-remote');
    const input = within(remote).getByLabelText(/关联 sync-console 项目 ID/);
    fireEvent.change(input, { target: { value: 'bad id!' } });
    fireEvent.click(within(remote).getByRole('button', { name: '保存关联' }));
    expect(fake.ipc.projectUpdate).not.toHaveBeenCalled();
    expect(within(remote).getByText(/格式不正确/)).toBeTruthy();
    fireEvent.change(input, { target: { value: 'arr-m2' } });
    fireEvent.click(within(remote).getByRole('button', { name: '保存关联' }));
    await waitFor(() => expect(fake.ipc.projectUpdate).toHaveBeenCalledWith({ id: 'p-1', bridgeProjectId: 'arr-m2' }));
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
