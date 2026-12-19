/**
 * mock 隔离与 mock 后端行为单测（FE-00）。
 *
 * - 后端选择：只有 DEV 且 VITE_IPC_MOCK=1 才会加载 mock；否则走 Tauri 适配器，缺少运行时报 CLIENT_IPC_UNAVAILABLE，
 *   绝不静默回落到 mock（生产产物侧由 vite.config.ts 构建护栏 + scripts/fe-assert-no-mock.mjs 断言，FA-12）。
 * - mock 的失败以后端序列化形状 reject，经 client.ts 统一转换为 AppError。
 * - 审批审计演示夹具（F06 R1 m4）：缺省不播种；`?audit=demo` 播种示例链；`?audit=broken` 返回断链样本。
 * 注：FE-00 写入白名单只允许在 src/ipc/mock/** 下新建文件，因此单测暂放于此。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBackend, getIpcMode, ipc, resetIpcBackend } from '../../client';
import { AppError } from '../../errors';
import { eventHubStats, resetEventHub, subscribe, unwrapEnvelope } from '../../events';
import { COMMANDS, IPC_VERSION, type ApprovalAuditRecord, type SpanView } from '../../types';
import { MOCK_LOCAL_NODE, MOCK_REMOTE_NODE_A, MOCK_REMOTE_TRANSPORT } from '../fixtures';
import { createMockBackend, parseAuditParam, parseMockParams, type MockBackend } from '../index';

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
  it('passes primitive trace arguments directly to Tauri, not inside req', async () => {
    vi.stubEnv('VITE_IPC_MOCK', '');
    const invoke = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce('trace');
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
    try {
      expect(await ipc.traceRecordEnabledGet('a')).toBe(false);
      expect(await ipc.traceRecordEnabledSet('a', true)).toBe(true);
      expect(await ipc.traceInspect('a', 'run')).toBe('trace');
      expect(invoke.mock.calls.map((args) => args.slice(0, 2))).toEqual([
        ['trace_record_enabled_get', { projectId: 'a' }],
        ['trace_record_enabled_set', { projectId: 'a', enabled: true }],
        ['trace_inspect', { projectId: 'a', runId: 'run' }],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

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

  it('mock 的放置规则错误经 client 转换为 AppError，并保留规则 ID', async () => {
    vi.stubEnv('VITE_IPC_MOCK', '1');
    window.history.replaceState(null, '', '/?stage=u01-locked');
    expect((await getBackend()).devHints?.stage).toBe('u01-locked');

    const error: unknown = await ipc
      .runStart({
        sessionId: 's-mock-2',
        prompt: 'hi',
        refs: [],
        target: { role: 'claude', node: MOCK_LOCAL_NODE },
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('PLACEMENT_RULE_DENIED');
    expect((error as AppError).detail).toEqual({ ruleId: 'migrated-local-anthropic' });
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
  it('实现全部 123 个原生命令', () => {
    const backend = mockBackend();
    expect(COMMANDS).toHaveLength(123);
    expect([...backend.handledCommands].sort()).toEqual([...COMMANDS].sort());
  });

  it('reads a typed local eval comparison and distinguishes missing and invalid ids', async () => {
    vi.stubEnv('VITE_IPC_MOCK', '1');
    const view = await ipc.evalReportRead({});
    expect(view.a.passRate).toBe(0.75);
    expect(view.b?.totalTokens).toBe(5000);
    await expect(ipc.evalReportRead({ reportId: 'missing' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(ipc.evalReportRead({ reportId: '../test' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('records only terminal updates with project opt-in and preserves traces on opt-out', async () => {
    vi.stubEnv('VITE_IPC_MOCK', '1');
    const [a, b] = await ipc.projectList();
    expect(await ipc.traceRecordEnabledGet(a.id)).toBe(false);
    expect(await ipc.traceRecordEnabledSet(a.id, true)).toBe(true);
    expect(await ipc.traceRecordEnabledGet(b.id)).toBe(false);
    const { runId } = await ipc.orchStart({
      sessionId: 's-mock-2', prompt: 'fixture', refs: [], mode: 'auto', pins: {}, execution: 'plan_only',
    });
    await expect(ipc.traceInspect(a.id, runId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await ipc.orchCancel({ runId });
    const text = await ipc.traceInspect(a.id, runId);
    expect(text).toContain('kordox-rollout/v1');
    expect(text).toContain('run.finished');
    await ipc.traceRecordEnabledSet(b.id, true);
    await expect(ipc.traceInspect(b.id, runId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await ipc.traceRecordEnabledSet(a.id, false)).toBe(false);
    await expect(ipc.traceInspect(a.id, runId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await ipc.traceRecordEnabledSet(a.id, true);
    expect(await ipc.traceInspect(a.id, runId)).toBe(text);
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
      execNode: 'local',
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

  it('放置规则：本机 Claude 不可解析；Claude 默认经 remote-mac-a 远端；被动探针永不探测本机 claude', async () => {
    const backend = mockBackend('?stage=chat');
    await expect(
      backend.invoke('run_start', {
        sessionId: 's-mock-2',
        prompt: 'hi',
        refs: [],
        target: { role: 'claude', node: MOCK_LOCAL_NODE },
      }),
    ).rejects.toMatchObject({ code: 'NODE_UNAVAILABLE' });
    await expect(
      backend.invoke('aliases_preview', { role: 'claude', alias: 'opus-via-agy' }),
    ).rejects.toMatchObject({ code: 'ALIAS_DISABLED' });

    const preview = await backend.invoke('aliases_preview', { role: 'claude' });
    expect(preview.program).toBe('node');
    expect(preview.args).toEqual(
      expect.arrayContaining(['--agent', 'claude', '--node', 'remote-mac-a', '<promptFile>', '<remoteProject>']),
    );
    expect(MOCK_REMOTE_NODE_A).toBe('remote-mac-a');
    expect(preview.args).not.toContain('--confirm');

    const probes = await backend.invoke('cli_probe', {
      live: false,
      executables: ['agy', 'codex', 'claude', MOCK_REMOTE_TRANSPORT],
    });
    expect(probes.map((p) => p.executable)).toEqual(['agy', 'codex', 'ssh']);
  });

  it('remote-unknown：remote_job_cancel 只允许 remoteJobId 非空且 remoteState 可取消的远端 span', async () => {
    const backend = mockBackend('?stage=remote-unknown');
    const transportId = backend.state.aliases.runners.find(({ id, enabled }) => enabled && id !== 'local')!.id;
    const cancel = (spanId: string) => backend.invoke('remote_job_cancel', { transportId, req: { spanId } });
    await expect(cancel('sp-mock-1')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    const spans = await collectSpans(backend);
    await cancel('sp-mock-5');
    await vi.waitFor(() => expect(spans[spans.length - 1]?.remoteState).toBe('cancelled'));
    expect(spans[spans.length - 1]).toMatchObject({ state: 'failed', errorCode: 'PROCESS_TIMEOUT' });

    await expect(cancel('sp-mock-5')).rejects.toMatchObject({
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

describe('审批审计演示夹具（F06 R1 m4 · ?audit=demo / ?audit=broken）', () => {
  /** 一次取回全部审批记录（mock 单页上限 500 条；按 seq 倒序）。 */
  const listAll = (backend: MockBackend): Promise<ApprovalAuditRecord[]> =>
    backend.invoke('approval_audit_list', { limit: 500 });
  const detailOf = (row: ApprovalAuditRecord): Record<string, unknown> =>
    typeof row.entry.detail === 'object' && row.entry.detail !== null ? (row.entry.detail as Record<string, unknown>) : {};

  it('parseAuditParam：只识别 demo / broken（忽略大小写与首尾空白），缺省或无法识别 → null', () => {
    expect(parseAuditParam('')).toBeNull();
    expect(parseAuditParam('?stage=chat')).toBeNull();
    expect(parseAuditParam('?audit=demo')).toBe('demo');
    expect(parseAuditParam('?audit=%20Broken%20')).toBe('broken');
    expect(parseAuditParam('?audit=nope')).toBeNull();
  });

  it('缺省（不带 ?audit=demo）：不播种审批记录，只有创世记录，链完整', async () => {
    for (const search of ['', '?stage=chat', '?stage=chat&audit=nope']) {
      const backend = mockBackend(search);
      const rows = await listAll(backend);
      expect(rows.map((row) => [row.seq, row.entry.action])).toEqual([[1, 'audit_chain_initialized']]);
      expect(await backend.invoke('approval_audit_verify', undefined)).toEqual({
        checked: 1,
        head_seq: 1,
        head_hash: rows[0].entry_hash,
        first_broken_seq: null,
      });
    }
  });

  it('?audit=demo：播种覆盖各动作 / 结果的示例链（连同创世记录共 24 条，多于一页 20 条），哈希链完整', async () => {
    const backend = mockBackend('?stage=chat&audit=demo');
    const rows = await listAll(backend);
    expect(rows).toHaveLength(24);
    expect(rows.map((row) => row.seq)).toEqual(Array.from({ length: 24 }, (_, i) => 24 - i));
    for (let i = 0; i < rows.length - 1; i += 1) expect(rows[i].prev_hash).toBe(rows[i + 1].entry_hash);
    expect(rows.map((row) => row.entry.action)).toEqual(
      expect.arrayContaining([
        'audit_chain_initialized',
        'consent.decide',
        'policy.update',
        'placement.confirm',
        'decision.resolve',
        'merge.apply',
        'worktree.discard',
      ]),
    );
    expect(new Set(rows.map((row) => row.entry.outcome))).toEqual(
      new Set(['succeeded', 'rejected', 'replayed', 'stale', 'forbidden']),
    );
    expect(rows.some((row) => 'tampered' in detailOf(row))).toBe(false);

    // 分页：第一页 20 条，以最后一条的 seq 作 beforeSeq 取到剩余 4 条
    const firstPage = await backend.invoke('approval_audit_list', { limit: 20 });
    expect(firstPage).toHaveLength(20);
    const rest = await backend.invoke('approval_audit_list', { beforeSeq: firstPage[19].seq, limit: 20 });
    expect(rest.map((row) => row.seq)).toEqual([4, 3, 2, 1]);

    expect(await backend.invoke('approval_audit_verify', undefined)).toEqual({
      checked: 24,
      head_seq: 24,
      head_hash: rows[0].entry_hash,
      first_broken_seq: null,
    });
  });

  it('?audit=broken：同一示例链中一条记录落链后被改写（哈希未重算），verify 在该序号报告断链', async () => {
    const backend = mockBackend('?stage=chat&audit=broken');
    const rows = await listAll(backend);
    expect(rows).toHaveLength(24);
    const tampered = rows.filter((row) => 'tampered' in detailOf(row));
    expect(tampered).toHaveLength(1);
    const [broken] = tampered;
    expect(broken.entry).toMatchObject({ action: 'merge.apply', outcome: 'rejected' });
    expect(detailOf(broken)).toMatchObject({ code: 'SANDBOX_MERGE_STALE' });

    const previous = rows.find((row) => row.seq === broken.seq - 1);
    expect(previous).toBeDefined();
    expect(await backend.invoke('approval_audit_verify', undefined)).toEqual({
      checked: broken.seq,
      head_seq: broken.seq - 1,
      head_hash: previous!.entry_hash,
      first_broken_seq: broken.seq,
    });

    // 只改写断链记录的内容：其余记录与 demo 示例链逐条对应
    const demo = await listAll(mockBackend('?stage=chat&audit=demo'));
    expect(rows.filter((row) => row.seq !== broken.seq).map((row) => [row.seq, row.entry.action, row.entry.outcome]))
      .toEqual(demo.filter((row) => row.seq !== broken.seq).map((row) => [row.seq, row.entry.action, row.entry.outcome]));
  });
});
