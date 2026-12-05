/**
 * mock 隔离与 mock 后端行为单测（FE-00）。
 *
 * - 后端选择：只有 DEV 且 VITE_IPC_MOCK=1 才会加载 mock；否则走 Tauri 适配器，缺少运行时报 CLIENT_IPC_UNAVAILABLE，
 *   绝不静默回落到 mock（生产产物侧由 vite.config.ts 构建护栏 + scripts/fe-assert-no-mock.mjs 断言，FA-12）。
 * - mock 的失败以后端序列化形状 reject，经 client.ts 统一转换为 AppError。
 * 注：FE-00 写入白名单只允许在 src/ipc/mock/** 下新建文件，因此单测暂放于此。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBackend, getIpcMode, ipc, resetIpcBackend } from '../../client';
import { AppError } from '../../errors';
import { eventHubStats, resetEventHub, subscribe, unwrapEnvelope } from '../../events';
import { COMMANDS, IPC_VERSION, type SpanView } from '../../types';
import { createMockBackend, parseMockParams, type MockBackend } from '../index';

const created: MockBackend[] = [];

/** 直接构造 mock 后端（latencyScale = 0：所有延迟归零，时间线仍按顺序推进）。 */
function mockBackend(search = ''): MockBackend {
  const backend = createMockBackend({ search, latencyScale: 0 });
  created.push(backend);
  return backend;
}

function collectSpans(backend: MockBackend): Promise<SpanView[]> {
  const spans: SpanView[] = [];
  return backend
    .listen('run:span', (raw) => {
      const envelope = unwrapEnvelope(raw);
      if (envelope) spans.push(envelope.data as SpanView);
    })
    .then(() => spans);
}

afterEach(() => {
  resetEventHub();
  resetIpcBackend();
  for (const backend of created.splice(0)) backend.dispose();
  window.history.replaceState(null, '', '/');
});

describe('IPC 后端选择与 mock 隔离', () => {
  it('未启用 VITE_IPC_MOCK：走 Tauri 适配器，缺少运行时报 CLIENT_IPC_UNAVAILABLE，不回落到 mock', async () => {
    vi.stubEnv('VITE_IPC_MOCK', '');
    expect(getIpcMode()).toBe('tauri');
    const backend = await getBackend();
    expect(backend.kind).toBe('tauri');
    expect(backend.devHints).toBeNull();

    const error: unknown = await ipc.appInfo().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('CLIENT_IPC_UNAVAILABLE');
  });

  it('VITE_IPC_MOCK=1：app_info / app_mark_ready 由 mock 直接返回', async () => {
    vi.stubEnv('VITE_IPC_MOCK', '1');
    expect(getIpcMode()).toBe('mock');
    const backend = await getBackend();
    expect(backend.kind).toBe('mock');
    expect(backend.devHints?.stage).toBe('chat');

    const info = await ipc.appInfo();
    expect(info.ipcVersion).toBe(IPC_VERSION);
    await expect(ipc.appMarkReady({ firstPaintMs: 120 })).resolves.toBeUndefined();
    expect((backend as MockBackend).state.readyMarks).toEqual([120]);
  });

  it('mock 的错误负载经 client 统一转换为 AppError（u01-locked：伪造快照下由 L5 拒绝本机 Claude）', async () => {
    vi.stubEnv('VITE_IPC_MOCK', '1');
    window.history.replaceState(null, '', '/?stage=u01-locked');
    expect((await getBackend()).devHints?.stage).toBe('u01-locked');

    const error: unknown = await ipc
      .runStart({
        sessionId: 's-mock-2',
        prompt: 'hi',
        refs: [],
        target: { role: 'claude', node: 'local-win' },
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('LOCAL_ANTHROPIC_FORBIDDEN');
    expect((error as AppError).origin).toBe('backend');
  });

  it('事件订阅幂等：StrictMode 的挂载 → 卸载 → 再挂载只建立一个底层监听、只投递一次', async () => {
    vi.stubEnv('VITE_IPC_MOCK', '1');
    const backend = await getBackend();
    const listenSpy = vi.spyOn(backend, 'listen');
    const handler = vi.fn();

    const first = subscribe('node:status', handler);
    first();
    first(); // 重复退订为空操作
    const second = subscribe('node:status', handler);
    await vi.waitFor(() => expect(eventHubStats('node:status').attached).toBe(true));
    expect(listenSpy).toHaveBeenCalledTimes(1);

    await ipc.cliProbe({ live: false });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0][0]).toHaveLength(3);

    second();
    expect(eventHubStats('node:status')).toMatchObject({ handlers: 0, attached: false });
  });
});

describe('mock 后端', () => {
  it('实现全部 77 个命令', () => {
    const backend = mockBackend();
    expect(COMMANDS).toHaveLength(77);
    expect([...backend.handledCommands].sort()).toEqual([...COMMANDS].sort());
  });

  it('URL 参数解析：新增的三个舞台与容错回落', () => {
    for (const stage of ['remote-running', 'remote-unknown', 'u01-locked'] as const) {
      expect(parseMockParams(`?stage=${stage}`).stage).toBe(stage);
    }
    expect(
      parseMockParams('?theme=light&stage=remote-unknown&sidebar=collapsed&drawer=files'),
    ).toEqual({
      theme: 'light',
      stage: 'remote-unknown',
      sidebarCollapsed: true,
      drawer: 'files',
      warnings: [],
    });
    const fallback = parseMockParams('?theme=neon&stage=nope&sidebar=maybe&drawer=x');
    expect(fallback).toMatchObject({
      theme: 'dark',
      stage: 'chat',
      sidebarCollapsed: false,
      drawer: 'closed',
    });
    expect(fallback.warnings).toHaveLength(4);
    expect(mockBackend('?stage=u01-locked').devHints?.openModal).toBe('nodes');
  });

  it('run_start 主路径：queued → running → done，rev 单调递增，原始流可分页', async () => {
    const backend = mockBackend('?stage=chat');
    const spans = await collectSpans(backend);
    const { spanId } = await backend.invoke('run_start', {
      sessionId: 's-mock-2',
      prompt: '你好，介绍一下 M1',
      refs: ['README.md'],
      target: { role: 'controller' },
    });
    await vi.waitFor(() => expect(spans[spans.length - 1]?.state).toBe('done'));

    const mine = spans.filter((s) => s.id === spanId);
    expect(mine[0].state).toBe('queued');
    expect(mine.map((s) => s.state)).toContain('running');
    for (let i = 1; i < mine.length; i += 1) expect(mine[i].rev).toBeGreaterThan(mine[i - 1].rev);

    const done = mine[mine.length - 1];
    expect(done).toMatchObject({
      runner: 'local',
      execNode: 'local-win',
      executable: 'agy',
      modelAlias: 'hydrogen',
      cliModel: 'gemini-4-hydrogen-low',
      exitCode: 0,
    });
    expect(done.transcriptSha256).toMatch(/^[0-9a-f]{64}$/);

    const page = await backend.invoke('transcript_page', { spanId, limit: 2000 });
    expect(page.eof).toBe(true);
    expect(page.lines).toHaveLength(done.transcriptLines);
    expect(page.lines[0].stream).toBe('meta');

    const detail = await backend.invoke('session_detail', { sessionId: 's-mock-2' });
    expect(detail.session.title).toBe('你好，介绍一下 M1');
    expect(detail.session.status).toBe('done');
    expect(detail.turns[0].replyText).toBe(done.finalText);
  });

  it('U-01：本机 Claude 不可解析；Claude 默认经 mac-1 远端；被动探针永不探测本机 claude', async () => {
    const backend = mockBackend('?stage=chat');
    await expect(
      backend.invoke('run_start', {
        sessionId: 's-mock-2',
        prompt: 'hi',
        refs: [],
        target: { role: 'claude', node: 'local-win' },
      }),
    ).rejects.toMatchObject({ code: 'NODE_UNAVAILABLE' });
    await expect(
      backend.invoke('aliases_preview', { role: 'claude', alias: 'opus-via-agy' }),
    ).rejects.toMatchObject({ code: 'ALIAS_DISABLED' });

    const preview = await backend.invoke('aliases_preview', { role: 'claude' });
    expect(preview.program).toBe('node');
    expect(preview.args).toEqual(
      expect.arrayContaining(['--agent', 'claude', '--node', 'mac-1', '<promptFile>', '<bridgeProject>']),
    );
    expect(preview.args).not.toContain('--confirm');

    const probes = await backend.invoke('cli_probe', {
      live: false,
      executables: ['agy', 'codex', 'claude', 'mac-bridge'],
    });
    expect(probes.map((p) => p.executable)).toEqual(['agy', 'codex', 'mac-bridge']);
  });

  it('remote-unknown：bridge_task_cancel 只允许 remoteTaskId 非空且 remoteState 可取消的远端 span', async () => {
    const backend = mockBackend('?stage=remote-unknown');
    await expect(backend.invoke('bridge_task_cancel', { spanId: 'sp-mock-1' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    const spans = await collectSpans(backend);
    await backend.invoke('bridge_task_cancel', { spanId: 'sp-mock-5' });
    await vi.waitFor(() => expect(spans[spans.length - 1]?.remoteState).toBe('cancelled'));
    expect(spans[spans.length - 1]).toMatchObject({ state: 'failed', errorCode: 'PROCESS_TIMEOUT' });

    await expect(backend.invoke('bridge_task_cancel', { spanId: 'sp-mock-5' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('remote-running：run_cancel 进入 interrupted + CANCELLED_BY_USER，并标记远端已取消', async () => {
    const backend = mockBackend('?stage=remote-running');
    await backend.invoke('run_cancel', { spanId: 'sp-mock-5' });
    const detail = await backend.invoke('session_detail', { sessionId: 's-mock-5' });
    expect(detail.turns[0].spans[0]).toMatchObject({
      state: 'interrupted',
      errorCode: 'CANCELLED_BY_USER',
      remoteState: 'cancelled',
    });
    await expect(backend.invoke('run_cancel', { spanId: 'sp-mock-5' })).rejects.toMatchObject({
      code: 'RUN_NOT_ACTIVE',
    });
  });
});
