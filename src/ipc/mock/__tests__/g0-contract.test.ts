/**
 * G0 R3 契约对齐的 mock 单测（FE-01 跟进；与 src/ipc/bindings/ 对齐）。
 *
 * - ProjectFilesReq.limit / TranscriptPageReq.limit 为必填：缺省、非整数或越界 → INVALID_ARGUMENT（不再静默回落默认页大小）。
 * - artifact_read 预览上限：文本 2 MiB、图片 8 MiB；显式 n 取 min(n, 上限)；n = 0 → INVALID_ARGUMENT；
 *   图片不做部分预览（超过上限 content = null、truncated = true）；sha256 恒为全文件哈希。
 * - FA-01 回归：fixture 样本 SVG 只用 SVG 具名颜色，不含颜色字面量，且仍可作为图片预览解码。
 */

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { IPC_EVENT } from '../../events';
import {
  BINDINGS_MIRROR_CHECK, COMMANDS, EXE_CAPS_COMMANDS, HARNESS_COMMANDS, DEVICE_COMMANDS, ERROR_CODES, EVENTS, LEGACY_REFS_COMMANDS, LIMITS, M2_COMMANDS,
  POLICY_CLI_COMMANDS,
  REMOTE_PLUGIN_COMMANDS, SEAT_COMMANDS, SEAT_NETWORK_COMMANDS, WORKFLOW_COMMANDS, type NodeStatus,
  type ArtifactReadReq, type ProjectFilesReq, type TranscriptPageReq,
} from '../../types';
import type { MockFile } from '../fixtures';
import { createMockBackend, type MockBackend } from '../index';
import { createRaceReportMock } from '../m4RaceReport';

const P1 = 'p-arr-mock-fixture-1';
const ICON = 'assets/brand/app-icon.svg';
const MiB = 1024 * 1024;
const created: MockBackend[] = [];

/** latencyScale = 0：命令延迟归零（与 mock-isolation.test.ts 相同的构造方式）。 */
function mockBackend(): MockBackend {
  const backend = createMockBackend({ search: '?stage=chat', latencyScale: 0 });
  created.push(backend);
  return backend;
}

/** 向 fixture 项目注入额外文件（state 仅供单测直接改写）。 */
function addFile(backend: MockBackend, file: MockFile): void {
  const files = backend.state.files.get(P1);
  if (!files) throw new Error(`fixture 项目缺失：${P1}`);
  files.push(file);
}

afterEach(() => {
  for (const backend of created.splice(0)) backend.dispose();
});

describe('G0-M2: frozen wire catalog', () => {
  it('applies a reviewed batch once per mock backend', async () => {
    const backend = mockBackend();
    const selection = { projectId: 'project' };
    const { queueId, readyBatch } = await backend.invoke('merge_queue_get', selection);
    if (!queueId || !readyBatch) throw new Error('Expected a ready batch');
    const req = {
      queueId, batchId: readyBatch.batchId, expectedBatchDigest: readyBatch.batchDigest,
      expectedTargetHead: readyBatch.targetHead, expectedTargetState: readyBatch.targetState,
      idempotencyKey: 'queue-apply-key-001',
    };
    await expect(backend.invoke('merge_queue_apply', req)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    const approved = { ...req, confirm: readyBatch.confirm };
    const receipt = await backend.invoke('merge_queue_apply', approved);
    expect(receipt.applied).toHaveLength(1);
    expect(await backend.invoke('merge_queue_apply', approved)).toEqual(receipt);
    expect((await backend.invoke('merge_queue_get', selection)).readyBatch).toBeNull();
    expect((await mockBackend().invoke('merge_queue_get', selection)).readyBatch).toEqual(readyBatch);
  });

  it.each(['dir', 'repo', 'none'] as const)('resolves a pending memory candidate once (%s)', async (scope) => {
    const backend = mockBackend();
    const list = () => backend.invoke('memory_candidates_list', { projectId: P1 });
    const page = await list();
    expect(page).toMatchObject({ available: true, failedCaptures: [], nextCursor: null });
    expect(page.items).toHaveLength(2);
    expect((await backend.invoke('memory_candidates_list', { projectId: 'other' })).items).toEqual([]);
    const candidateId = page.items[0].candidateId;
    const req = { candidateId, scope, requestId: 'memory-request-1' };
    const receipt = await backend.invoke('memory_candidate_resolve', req);
    expect(receipt).toEqual({
      candidateId, resolution: scope, itemId: scope === 'none' ? null : expect.any(String),
      syncState: scope === 'none' ? null : 'pending_sync',
    });
    expect(await backend.invoke('memory_candidate_resolve', req)).toEqual(receipt);
    await expect(backend.invoke('memory_candidate_resolve', { ...req, candidateId: page.items[1].candidateId }))
      .rejects.toMatchObject({ code: 'REQUEST_REPLAYED' });
    await expect(backend.invoke('memory_candidate_resolve', { ...req, requestId: 'memory-request-2' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect((await list()).items).toEqual(page.items.slice(1));
    expect(await mockBackend().invoke('memory_candidates_list', { projectId: P1 })).toEqual(page);
  });

  it('keeps sync and explicit retirement scoped to the desktop mock instance', async () => {
    const backend = mockBackend();
    const project = { projectId: P1 };
    const { items, blocks } = await backend.invoke('memory_items_list', project);
    expect(blocks.map(({ file }) => file)).toEqual(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);
    const test = items.find((item) => item.kind === 'regression_test')!;
    const synced = await backend.invoke('memory_item_sync', { itemId: test.itemId });
    expect(synced.syncState).toBe('synced');
    expect(await backend.invoke('memory_item_sync', { itemId: test.itemId })).toEqual(synced);
    await expect(backend.invoke('memory_item_retire', { itemId: test.itemId }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const suggestions = await backend.invoke('memory_retire_suggestions', project);
    expect(suggestions).toHaveLength(1);
    const { itemId } = suggestions[0];
    expect(await backend.invoke('memory_item_retire', { itemId })).toEqual({ itemId, fileKept: false });
    expect(await backend.invoke('memory_retire_suggestions', project)).toEqual([]);
    const history = await backend.invoke('memory_items_list', { ...project, state: 'retired' });
    expect(history.items.map((item) => item.itemId)).toEqual([itemId]);
    expect((await mockBackend().invoke('memory_retire_suggestions', project))).toHaveLength(1);
    const candidate = (await backend.invoke('memory_candidates_list', project)).items[0];
    const req = { candidateId: candidate.candidateId, scope: 'dir' as const, requestId: 'memory-request-3' };
    const receipt = await backend.invoke('memory_candidate_resolve', req);
    const active = await backend.invoke('memory_items_list', { ...project, state: 'active' });
    expect(active.items).toContainEqual(expect.objectContaining({ itemId: receipt.itemId, scopePrefix: candidate.pathPrefix }));
  });

  it('reports an unavailable sidecar without selecting an external tool', async () => {
    const backend = mockBackend();
    const before = await backend.invoke('settings_get', undefined);
    expect(await backend.invoke('ast_grep_probe', undefined)).toEqual({
      bundled: { version: '0.51.4', sha256: '', ok: false }, external: [],
    });
    expect(await backend.invoke('settings_get', undefined)).toEqual(before);
  });

  it('matches all 123 Rust registrations, 10 event constants, and 69 generated error codes in order', () => {
    const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');
    const table = lib.split('generate_handler![')[1].split(']')[0];
    const rustCommands = [...table.matchAll(/commands::\w+::(\w+),/g)].map((match) => match[1]);
    const rustEvents = readFileSync('crates/arr-kernel/src/ipc/events.rs', 'utf8');
    const eventNames = [...rustEvents.matchAll(/pub const \w+: &str = "([^"]+)";/g)].map((match) => match[1]);
    const errors = readFileSync('src/ipc/bindings/ErrorCode.ts', 'utf8');
    const errorNames = [...errors.matchAll(/"([A-Z_]+)"/g)].map((match) => match[1]);

    expect(COMMANDS).toHaveLength(123);
    expect(COMMANDS[96]).toBe('cli_state_import');
    expect(COMMANDS.slice(97)).toEqual([
      'trace_record_enabled_get', 'trace_record_enabled_set', 'trace_inspect', 'orch_wait_and_resume', 'run_events_page', 'eval_report_read',
      'feature_setting_set', 'merge_queue_get', 'merge_queue_apply',
      'evidence_report_get',
      'race_start', 'race_schedule_list', 'race_schedule_upsert', 'race_schedule_consent',
      'race_schedule_set_state', 'race_schedule_fires',
      'routing_suggestion_accept',
      'race_report_get', 'race_weekly_get',
      'memory_candidates_list', 'memory_candidate_resolve',
      'ast_grep_probe',
      'memory_items_list', 'memory_item_sync', 'memory_retire_suggestions', 'memory_item_retire',
    ]);
    expect(EVENTS).toHaveLength(10);
    expect(ERROR_CODES).toHaveLength(69);
    // V1.1：9 个策略 / 授权 / 自定义 CLI / 预检命令紧随 cli_probe 注册，5 个 workflow_* 紧随 preflight_check；
    // V1.2：plugin_list + 8 个中立 remote_* 紧随 workflow_delete；M1-B05 的 2 个 legacy_refs_* 紧随 remote_iso_gc；
    // 设备命令位于 legacy_refs_cleanup 与 node_status 之间；BE-N2 / BE-N5 的 4 个席位命令紧随 exe_caps_probe。
    expect([...COMMANDS.slice(22, 30), COMMANDS[36]]).toEqual(POLICY_CLI_COMMANDS);
    expect(COMMANDS.slice(30, 32)).toEqual(EXE_CAPS_COMMANDS);
    expect(COMMANDS.slice(32, 36)).toEqual(SEAT_COMMANDS);
    expect(COMMANDS.slice(34, 36)).toEqual(SEAT_NETWORK_COMMANDS);
    expect(COMMANDS.slice(37, 42)).toEqual(WORKFLOW_COMMANDS);
    expect(COMMANDS.slice(42, 49)).toEqual(HARNESS_COMMANDS);
    expect(COMMANDS.slice(49, 58)).toEqual(REMOTE_PLUGIN_COMMANDS);
    expect(COMMANDS.slice(58, 60)).toEqual(LEGACY_REFS_COMMANDS);
    expect(COMMANDS.slice(60, 66)).toEqual(DEVICE_COMMANDS);
    expect(COMMANDS[66]).toBe('node_status');
    expect(COMMANDS.slice(67, 75)).toEqual(M2_COMMANDS);
    const seatNetworkAt = rustCommands.indexOf('seat_network_get');
    expect(rustCommands.slice(seatNetworkAt, seatNetworkAt + 2)).toEqual([...SEAT_NETWORK_COMMANDS]);
    expect(seatNetworkAt).toBeGreaterThan(rustCommands.indexOf('exe_caps_probe'));
    expect(rustCommands.indexOf('preflight_check')).toBe(seatNetworkAt + 2);
    expect(EVENTS).toEqual(eventNames);
    expect(Object.values(IPC_EVENT)).toEqual(eventNames);
    expect(ERROR_CODES).toEqual(errorNames);
    expect(Object.values(BINDINGS_MIRROR_CHECK).every(Boolean)).toBe(true);
    // 逐项全表比对放在最后：其余断言不受尚未镜像的 Rust 命令影响
    expect(COMMANDS).toEqual(rustCommands);
    expect(mockBackend().handledCommands).toEqual(rustCommands);
  });
});

describe('V1.2 BE-N5: seat network policy (seat_network_get / seat_network_set)', () => {
  const seat = { executableId: 'claude', aliasId: 'opus', deviceId: 'local' };

  it('defaults to api and reports enforcement honestly per carrier (unknown carriers are none)', async () => {
    const backend = mockBackend();
    expect(await backend.invoke('seat_network_get', { seat })).toEqual({ level: 'api', hosts: [], enforcement: 'proxy' });
    expect((await backend.invoke('seat_network_get', { seat: { ...seat, executableId: 'codex' } })).enforcement).toBe('native-flag');
    expect((await backend.invoke('seat_network_get', { seat: { ...seat, executableId: 'gemini' } })).enforcement).toBe('none');
    expect((await backend.invoke('seat_network_get', { seat: { ...seat, deviceId: 'node-a' } })).enforcement).toBe('none');
    await expect(backend.invoke('seat_network_get', { seat: { ...seat, aliasId: '' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('seat_network_get', { seat: { ...seat, executableId: 'a/b' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('gates allowlist (T2) behind a server challenge and applies only the same request with the issued ticket', async () => {
    const backend = mockBackend();
    const req = { requestId: 'net-req-0001', seat, level: 'allowlist' as const, hosts: ['Registry.NPMJS.org.', 'api.github.com'] };
    const challenge = await backend.invoke('seat_network_set', req).catch((error: unknown) => error);
    expect(challenge).toMatchObject({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'network_access', tier: 't2' } });
    const gate = { reason: 'network_access' as const, digest: (challenge as { detail: { digest: string } }).detail.digest };
    expect(gate.digest).toMatch(/^[0-9a-f]{64}$/);
    await expect(backend.invoke('seat_network_set', { ...req, hosts: ['api.github.com'], confirm: gate }))
      .rejects.toMatchObject({ code: 'CONFIRM_DIGEST_MISMATCH' });
    const view = await backend.invoke('seat_network_set', { ...req, confirm: gate });
    expect(view).toMatchObject({ level: 'allowlist', hosts: ['api.github.com', 'registry.npmjs.org'], enforcement: 'proxy' });
    expect(view.grantAuditSeq).toEqual(expect.any(Number));
    expect(await backend.invoke('seat_network_get', { seat })).toEqual(view);
    await expect(backend.invoke('seat_network_set', { ...req, confirm: gate })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const audit = await backend.invoke('approval_audit_list', { limit: 10, action: 'seat.network_access' });
    expect(audit.map(({ entry }) => [entry.tier, entry.outcome, entry.request_id])).toEqual([['t2', 'succeeded', 'net-req-0001']]);
  });

  it('requires T3 for open, rejects confirmations on ungated levels, and validates exact DNS hosts', async () => {
    const backend = mockBackend();
    await expect(backend.invoke('seat_network_set', { requestId: 'net-open-1', seat, level: 'open', hosts: [] }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', detail: { reason: 'network_access', tier: 't3' } });
    await expect(backend.invoke('seat_network_set', {
      requestId: 'net-off-1', seat, level: 'off', hosts: [], confirm: { reason: 'network_access', digest: 'a'.repeat(64) },
    })).rejects.toMatchObject({ code: 'CONFIRM_DIGEST_MISMATCH' });
    for (const hosts of [[], ['*.example.com'], ['10.0.0.1'], ['example.com:443'], ['https://example.com'], Array(129).fill('a.example.com')]) {
      await expect(backend.invoke('seat_network_set', { requestId: `net-bad-${hosts.length}`, seat, level: 'allowlist', hosts }))
        .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(backend.invoke('seat_network_set', { requestId: 'net-api-hosts', seat, level: 'api', hosts: ['example.com'] }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const off = await backend.invoke('seat_network_set', { requestId: 'net-off-2', seat, level: 'off', hosts: [] });
    expect(off).toEqual({ level: 'off', hosts: [], enforcement: 'proxy' });
    expect(await mockBackend().invoke('seat_network_get', { seat })).toMatchObject({ level: 'api' });
  });
});

describe('M4-B22: desktop route suggestions', () => {
  it('requires matching suggested evidence and records a pin only once', async () => {
    const backend = mockBackend();
    const { runId } = await backend.invoke('orch_start', {
      sessionId: 's-mock-1', prompt: 'Check routing', refs: [], mode: 'auto', pins: {}, execution: 'plan_only',
    });
    const route = backend.state.orchestrationRuns.get(runId)?.route.find((r) => r.role === 'codex');
    if (!route) throw new Error('Expected an executor');
    const seat = { executableId: 'tool', aliasId: 'next', deviceId: 'local' };
    const req = { runId, slot: 'executor', seat } as const;
    route.slot = req.slot;
    const from = { ...seat, aliasId: route.alias };
    const item = { kind: 'data_driven', slot: req.slot, from, to: seat, prefix: '', lowerBoundPermille: 700, samples: 10 } as const;
    route.adjustments = [{ ...item, mode: 'applied' }];
    await expect(backend.invoke('routing_suggestion_accept', req)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    route.adjustments = [{ ...item, mode: 'suggested' }];
    const result = await backend.invoke('routing_suggestion_accept', req);
    expect(result).toMatchObject({ ...req, appliesToSteps: [] });
    expect(await backend.invoke('routing_suggestion_accept', req)).toEqual(result);
    const audit = await backend.invoke('approval_audit_list', { limit: 10 });
    expect(audit.filter(({ entry }) => entry.action === 'routing.suggestion_accepted')).toHaveLength(1);
  });
});

describe('M4-B20: desktop races', () => {
  it('binds consent to the current schedule and isolates mock instances', async () => {
    const backend = mockBackend();
    const budget = { v: 2, maxTokens: 20, maxCostMicros: 0, warnRatio: 0.8 };
    const spec = {
      projectId: 'p', prompt: 'change', refs: [], budget,
      seats: [{ seatId: 'a', model: 'sol' }, { seatId: 'b', model: 'sol' }],
      adversarial: { enabled: false, testsDir: '.kordox/race/tests' },
    };
    expect((await backend.invoke('race_start', { spec })).workflowId)
      .toBe('a86cf87dfb7fbc153621d8e3ee119333093302471be90e72c6dbbfdb8e4fa5f3');
    const req = { projectId: 'p', spec, daysMask: 127, windowStartMin: 1320, windowEndMin: 120, timeZone: 'UTC', refresh: [], budget };
    const { id, scheduleDigest } = await backend.invoke('race_schedule_upsert', req);
    const consent = { id, expectedDigest: scheduleDigest };
    await expect(backend.invoke('race_schedule_consent', consent)).resolves.toMatchObject({ state: 'active' });
    await expect(backend.invoke('race_schedule_set_state', { id, state: 'paused' })).resolves.toMatchObject({ state: 'paused' });
    await expect(backend.invoke('race_schedule_upsert', { ...req, id, daysMask: 1 })).resolves.toMatchObject({ state: 'draft' });
    await expect(backend.invoke('race_schedule_consent', consent)).rejects.toMatchObject({ code: 'CONFIRM_DIGEST_MISMATCH' });
    await expect(backend.invoke('race_schedule_fires', { scheduleId: id })).resolves.toEqual({ items: [], nextCursor: null });
    await expect(mockBackend().invoke('race_schedule_list', { projectId: 'p' })).resolves.toEqual([]);
  });
});

describe('M4-B23: race reports', () => {
  it('retains the card but never reads its share text while disabled', () => {
    let enabled = false;
    let reads = 0;
    const stored = {
      report: {
        schema: 'kordox.race-report/1', date: '2026-01-05', window: null, windowEnded: false,
        outcome: 'stopped' as const, seats: [], tests: { valid: 0, flaky: 0, invalid: 0 },
        adversarialInsufficient: false, winner: null, evidence: null, truncated: false, mutationScorePermille: null,
      },
      get shareText() { reads += 1; return '2026-01-05'; },
    };
    const reports = createRaceReportMock(() => enabled, () => { throw new Error('invalid'); }, new Map([['r', stored]]));
    const read = () => reports.race_report_get({ runId: 'r' });
    expect(read()).toEqual({ report: stored.report, reportState: 'disabled', shareText: null });
    expect(reads).toBe(0);
    enabled = true;
    expect(read()).toEqual({ report: stored.report, reportState: 'enabled', shareText: '2026-01-05' });
    expect(reads).toBe(1);
  });

  it('honors the local report switch without inventing results or observations', async () => {
    const backend = mockBackend();
    const read = () => backend.invoke('race_report_get', { runId: 'not-scored' });
    expect(await read()).toEqual({ report: null, reportState: 'enabled', shareText: null });
    await backend.invoke('feature_setting_set', { key: 'evidence.report', value: { v: 1, enabled: false } });
    expect(await read()).toEqual({ report: null, reportState: 'disabled', shareText: null });
    expect(await backend.invoke('race_weekly_get', { projectId: 'p', endMs: 604800001 }))
      .toEqual({ from: 1, to: 604800001, races: 0, families: [], suggestions: [] });
    expect((await mockBackend().invoke('race_report_get', { runId: 'not-scored' })).reportState).toBe('enabled');
  });
});

describe('M4-B15: evidence reports', () => {
  it('does not synthesize a view for an unsealed batch in either switch state', async () => {
    const backend = mockBackend();
    const read = () => backend.invoke('evidence_report_get', { batchId: 'unsealed' });
    expect(await read()).toEqual({ view: null });
    await backend.invoke('feature_setting_set', { key: 'evidence.report', value: { v: 1, enabled: false } });
    expect(await read()).toEqual({ view: null });
  });
});

describe('M4-B27: feature settings', () => {
  it('reads defaults, writes the three keys, and keeps features on ordinary updates', async () => {
    const backend = mockBackend();
    expect((await backend.invoke('settings_get', undefined)).features).toEqual({
      evidenceReport: { enabled: true },
      routingLearning: { suggest: true, auto: false, mode: 'suggest' },
      astGrep: { source: 'bundled' },
    });
    const set = (key: string, value: unknown) => backend.invoke('feature_setting_set', { key, value });
    await set('evidence.report', { v: 1, enabled: false });
    for (const [suggest, auto, mode] of [[false, false, 'off'], [true, false, 'suggest'], [true, true, 'auto']] as const) {
      expect((await set('routing.learning', { v: 1, suggest, auto })).routingLearning.mode).toBe(mode);
    }
    const windows = navigator.platform.startsWith('Win') || /\bWindows\b/.test(navigator.userAgent);
    const astGrep = {
      source: 'external', path: windows ? 'C:\\tools\\ast-grep.exe' : '/tools/ast-grep',
      sha256: 'a'.repeat(64), version: '1.2.3-rc.1+build', confirmedAt: 123,
    };
    const features = await set('memory.astGrep', { v: 1, ...astGrep });
    expect(features).toEqual({
      evidenceReport: { enabled: false },
      routingLearning: { suggest: true, auto: true, mode: 'auto' },
      astGrep,
    });
    expect((await backend.invoke('settings_update', { drawerWidth: 450 })).features).toEqual(features);
    expect((await backend.invoke('settings_get', undefined)).features).toEqual(features);
    expect((await set('memory.astGrep', { v: 1, source: 'bundled' })).astGrep).toEqual({ source: 'bundled' });
  });

  it('rejects malformed values and all three reserved patch keys without changing state', async () => {
    const backend = mockBackend();
    const before = await backend.invoke('settings_get', undefined);
    const external = {
      v: 1, source: 'external', path: '/tools/ast-grep', sha256: 'a'.repeat(64), version: '1.2.3', confirmedAt: 123,
    };
    for (const [key, value, field] of [
      ['other', {}, 'key'],
      ['evidence.report', { v: 2, enabled: true }, 'value.v'],
      ['evidence.report', { v: 1, enabled: 'private' }, 'value.enabled'],
      ['evidence.report', { v: 1, enabled: true, private: true }, 'value.*'],
      ['routing.learning', { v: 1, suggest: false, auto: true }, 'value.auto'],
      ['memory.astGrep', { v: 1, source: 'bundled', private: true }, 'value.*'],
      ...['relative', 'C:relative', '\\\\server\\share', '//server/share', '\\\\?\\C:\\private', '\\\\.\\C:\\private']
        .map((path) => ['memory.astGrep', { ...external, path }, 'value.path'] as const),
      ...[ ['sha256', 'A'.repeat(64)], ['version', '1.2.3-01'], ['confirmedAt', 0.5] ].map(([field, bad]) => [
        'memory.astGrep', { ...external, path: windowsPath(), [field]: bad }, 'value.' + field,
      ] as const),
    ] as const) {
      await expect(backend.invoke('feature_setting_set', { key, value })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT', message: expect.stringContaining(field),
      });
    }
    for (const key of ['evidence.report', 'routing.learning', 'memory.astGrep']) {
      await expect(backend.invoke('settings_update', { drawerWidth: 450, [key]: null })).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT', message: expect.stringContaining(key),
      });
    }
    expect(await backend.invoke('settings_get', undefined)).toEqual(before);
  });
});

function windowsPath(): string {
  return navigator.platform.startsWith('Win') || /\bWindows\b/.test(navigator.userAgent)
    ? 'C:\\tools\\ast-grep.exe' : '/tools/ast-grep';
}

describe('V1.2：plugin_list 与中立 remote_* 命令', () => {
  it('默认舞台：远端插件已加载；remote_* 按 transportId 驱动远端任务状态机，未知 / 本机传输被拒绝', async () => {
    const backend = mockBackend();
    const plugins = await backend.invoke('plugin_list', undefined);
    expect(plugins.map(({ id, state, transports }) => ({ id, state, transports }))).toEqual([
      { id: 'ssh', state: 'loaded', transports: ['ssh'] },
    ]);
    const projectId = backend.state.projects[0].remoteProjectId!;
    const neutral = await backend.invoke('remote_route_preview', { transportId: 'ssh', req: { projectId } });
    expect(neutral.candidates.length).toBeGreaterThan(0);
    expect(neutral.selectedNodeId).toBe(neutral.candidates.find(({ eligible }) => eligible)?.nodeId ?? null);
    await expect(backend.invoke('remote_iso_gc', { transportId: 'local', req: { dryRun: true } }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('remote_iso_gc', { transportId: 'linux-ssh', req: { dryRun: true } }))
      .rejects.toMatchObject({ code: 'REMOTE_UNAVAILABLE' });
    expect((await backend.invoke('remote_iso_gc', { transportId: 'ssh', req: { dryRun: true } })).scannedProjects)
      .toBe(backend.state.projects.length);
  });

  it('?stage=no-plugins：插件全部未安装，remote_* 以 REMOTE_UNAVAILABLE 拒绝（可重试），本机命令不受影响', async () => {
    const backend = createMockBackend({ search: '?stage=no-plugins', latencyScale: 0 });
    created.push(backend);
    const plugins = await backend.invoke('plugin_list', undefined);
    expect(plugins.length).toBeGreaterThan(0);
    expect(plugins.every(({ state }) => state === 'not-installed')).toBe(true);
    await expect(backend.invoke('remote_job_inspect', { transportId: 'ssh', req: { taskId: 'task-1' } }))
      .rejects.toMatchObject({ code: 'REMOTE_UNAVAILABLE', retryable: true });
    expect((await backend.invoke('cli_status', undefined)).length).toBeGreaterThan(0);
  });
});

describe('V1.2：跨端算力设备（device_*）与本机算力共享（local_share_*）', () => {
  it('device_list：内置本机设备在首位（执行器取自本机就绪的 CLI）+ 示例 SSH 远端；初始 node_status 不变', async () => {
    const backend = mockBackend();
    const nodesBefore = (await backend.invoke('node_status', undefined)).map(({ id }) => id);
    const devices = await backend.invoke('device_list', undefined);
    expect(devices[0]).toMatchObject({ id: 'local', transportKind: 'local', endpoint: { kind: 'local' }, enabled: true });
    expect(devices[0].executors.map(({ driverId }) => driverId)).not.toContain('ssh');
    expect(devices.slice(1).map(({ transportKind }) => transportKind)).toEqual(['ssh']);
    expect(nodesBefore).not.toContain(devices[1].id);
  });

  it('device_add_ssh：校验 target / 端口；按目标模拟探测 CLI；skipProbe 不探测；新设备同步到 node_status', async () => {
    const backend = mockBackend();
    const pushed: NodeStatus[][] = [];
    await backend.listen('node:status', (raw) => pushed.push((raw as { data: NodeStatus[] }).data));
    await expect(backend.invoke('device_add_ssh', { target: '   ' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_add_ssh', { target: 'dev@box; rm -rf' })).rejects.toMatchObject({ code: 'UNSAFE_ARGUMENT' });
    await expect(backend.invoke('device_add_ssh', { target: 'dev@box', port: 70000 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_add_ssh', { target: 'dev@offline-box' }))
      .rejects.toMatchObject({ code: 'NODE_UNAVAILABLE', retryable: true });

    const mac = await backend.invoke('device_add_ssh', { target: 'dev@mbp-14.local', mode: 'direct', displayName: '笔记本' });
    expect(mac).toMatchObject({
      transportKind: 'ssh', os: 'macos', displayName: '笔记本',
      endpoint: { kind: 'ssh', target: 'dev@mbp-14.local', port: null, mode: 'direct' },
    });
    expect(mac.executors.map(({ driverId }) => driverId)).toEqual(['claude', 'codex']);
    expect(mac.executors[0].models.length).toBeGreaterThan(0);
    const linux = await backend.invoke('device_add_ssh', { target: 'gpu-01', port: 2222, skipProbe: true });
    expect(linux).toMatchObject({ os: 'linux', executors: [], lastSeenAt: null, endpoint: { port: 2222, mode: 'asnode' } });
    await expect(backend.invoke('device_add_ssh', { target: 'gpu-01', port: 2222 }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const nodes = await backend.invoke('node_status', undefined);
    expect(nodes.find(({ id }) => id === mac.id)).toMatchObject({ runner: 'ssh', online: true, agents: ['claude', 'codex'] });
    expect(nodes.find(({ id }) => id === linux.id)).toMatchObject({ runner: 'ssh', online: null, agents: [] });
    await Promise.resolve();
    expect(pushed.at(-1)?.some(({ id }) => id === linux.id)).toBe(true);
  });

  it('device_pair_lan：地址 / 6 位配对码 / 指纹校验，000000 按鉴权失败拒绝；成功后加入局域网设备', async () => {
    const backend = mockBackend();
    const ok = { address: '192.168.1.88:49210', pairCode: '482915' };
    await expect(backend.invoke('device_pair_lan', { ...ok, address: '192.168.1.88' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_pair_lan', { ...ok, pairCode: '12a456' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_pair_lan', { ...ok, pairCode: '12345' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_pair_lan', { ...ok, pairCode: '000000' })).rejects.toMatchObject({ code: 'REMOTE_AUTH_FAILED' });
    await expect(backend.invoke('device_pair_lan', { ...ok, fingerprint: 'xyz' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const device = await backend.invoke('device_pair_lan', { ...ok, fingerprint: 'AB'.repeat(32) });
    expect(device).toMatchObject({
      transportKind: 'lan', endpoint: { kind: 'lan', address: ok.address }, pubkey: 'ab'.repeat(32), enabled: true,
    });
    expect(device.executors.length).toBeGreaterThan(0);
    expect((await backend.invoke('device_list', undefined)).map(({ id }) => id)).toContain(device.id);
    await expect(backend.invoke('device_pair_lan', ok)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('device_remove：本机设备不可移除；未知 ID → NOT_FOUND；移除后同时从 node_status 撤下', async () => {
    const backend = mockBackend();
    await expect(backend.invoke('device_remove', { id: 'local' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_remove', { id: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const added = await backend.invoke('device_add_ssh', { target: 'dev@linux-box' });
    expect((await backend.invoke('node_status', undefined)).some(({ id }) => id === added.id)).toBe(true);
    await backend.invoke('device_remove', { id: added.id });
    expect((await backend.invoke('device_list', undefined)).some(({ id }) => id === added.id)).toBe(false);
    expect((await backend.invoke('node_status', undefined)).some(({ id }) => id === added.id)).toBe(false);
    const demo = (await backend.invoke('device_list', undefined))[1];
    await backend.invoke('device_remove', { id: demo.id });
    expect((await backend.invoke('device_list', undefined)).map(({ id }) => id)).toEqual(['local']);
  });

  it('local_share_toggle：开启生成地址 / 6 位配对码 / 64 位指纹；重复开启保持不变；关闭清空', async () => {
    const backend = mockBackend();
    expect(await backend.invoke('local_share_status', undefined)).toEqual({
      enabled: false, address: null, fingerprint: null, pairCode: null, pairedControllers: 0,
    });
    const on = await backend.invoke('local_share_toggle', { enabled: true });
    expect(on).toMatchObject({ enabled: true, address: '192.168.1.42:49210', pairedControllers: 0 });
    expect(on.pairCode).toMatch(/^\d{6}$/);
    expect(on.pairCode).not.toBe('000000');
    expect(on.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await backend.invoke('local_share_toggle', { enabled: true })).toEqual(on);
    expect(await backend.invoke('local_share_status', undefined)).toEqual(on);
    const off = await backend.invoke('local_share_toggle', { enabled: false });
    expect(off).toEqual({ enabled: false, address: null, fingerprint: null, pairCode: null, pairedControllers: 0 });
    const custom = await backend.invoke('local_share_toggle', { enabled: true, address: '0.0.0.0:50001' });
    expect(custom.address).toBe('0.0.0.0:50001');
    await expect(backend.invoke('local_share_toggle', { enabled: true, address: 'bad address' }))
      .resolves.toEqual(custom);
    await backend.invoke('local_share_toggle', { enabled: false });
    await expect(backend.invoke('local_share_toggle', { enabled: true, address: 'bad address' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('分页 limit 必填（bindings 对齐）', () => {
  it('project_files：缺省 / 0 / 超上限 / 非整数 → INVALID_ARGUMENT；合法 limit 正常分页', async () => {
    const backend = mockBackend();
    const invalid: unknown[] = [undefined, 0, LIMITS.projectFilesPageMax + 1, 1.5];
    for (const limit of invalid) {
      await expect(
        backend.invoke('project_files', { projectId: P1, limit } as ProjectFilesReq),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(
      backend.invoke('project_files', { projectId: P1 } as ProjectFilesReq),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const page = await backend.invoke('project_files', { projectId: P1, limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe('2');
    const all = await backend.invoke('project_files', {
      projectId: P1,
      limit: LIMITS.projectFilesPageMax,
    });
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((entry) => entry.relPath)).toContain(ICON);
  });

  it('transcript_page：缺省 / 0 / 超上限 → INVALID_ARGUMENT；合法 limit 按页返回', async () => {
    const backend = mockBackend();
    const invalid: unknown[] = [undefined, 0, LIMITS.transcriptPageMax + 1];
    for (const limit of invalid) {
      await expect(
        backend.invoke('transcript_page', { spanId: 'sp-mock-1', limit } as TranscriptPageReq),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }

    // sp-mock-1：已完成的中控 span，原始流 = meta + init + message 共 3 行
    const first = await backend.invoke('transcript_page', { spanId: 'sp-mock-1', limit: 1 });
    expect(first.lines).toHaveLength(1);
    expect(first.lastSeq).toBe(0);
    expect(first.eof).toBe(false);
    const rest = await backend.invoke('transcript_page', {
      spanId: 'sp-mock-1',
      afterSeq: 0,
      limit: LIMITS.transcriptPageMax,
    });
    expect(rest.lines[0].seq).toBe(1);
    expect(rest.eof).toBe(true);
  });
});

describe('artifact_read 预览上限（文本 2 MiB / 图片 8 MiB / min(n, 上限)）', () => {
  it('maxPreviewBytes = 0、负数或非整数 → INVALID_ARGUMENT', async () => {
    const backend = mockBackend();
    for (const n of [0, -1, 1.5]) {
      await expect(
        backend.invoke('artifact_read', { projectId: P1, relPath: 'README.md', maxPreviewBytes: n }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('文本：省略 n 返回全文；显式 n 截断且不留半个多字节字符；sha256 恒为全文件哈希', async () => {
    const backend = mockBackend();
    const full = await backend.invoke('artifact_read', { projectId: P1, relPath: 'README.md' });
    expect(full).toMatchObject({ kind: 'text', encoding: 'utf8', truncated: false });

    // 开头 22 字节为 ASCII 标题行 + 两个换行，其后是 3 字节的「开」：截在 24 字节处只剩半个字符，应被去掉
    const cut = await backend.invoke('artifact_read', {
      projectId: P1,
      relPath: 'README.md',
      maxPreviewBytes: 24,
    });
    expect(cut).toMatchObject({ truncated: true, content: '# arrangement-studio\n\n' });
    expect(cut.bytes).toBe(full.bytes);
    expect(cut.sha256).toBe(full.sha256);
  });

  it('文本上限 2 MiB：省略 n 或 n 大于上限都只返回 2 MiB', async () => {
    const backend = mockBackend();
    addFile(backend, {
      relPath: 'big.txt',
      mime: 'text/plain',
      kind: 'text',
      text: 'a'.repeat(3 * MiB),
      modifiedAt: 0,
    });
    const requests = [
      { projectId: P1, relPath: 'big.txt' },
      { projectId: P1, relPath: 'big.txt', maxPreviewBytes: 5 * MiB },
    ] satisfies ArtifactReadReq[];
    for (const req of requests) {
      const res = await backend.invoke('artifact_read', req);
      expect(res.bytes).toBe(3 * MiB);
      expect(res.truncated).toBe(true);
      expect(res.content).toHaveLength(LIMITS.artifactTextPreviewMaxBytes);
    }
  }, 20_000);

  it('图片：不超过 min(n, 8 MiB) 整图 base64；超过则 content = null、truncated = true', async () => {
    const backend = mockBackend();
    const icon = await backend.invoke('artifact_read', { projectId: P1, relPath: ICON });
    expect(icon).toMatchObject({ kind: 'image', encoding: 'base64', truncated: false });
    expect(icon.content).not.toBeNull();

    const small = await backend.invoke('artifact_read', {
      projectId: P1,
      relPath: ICON,
      maxPreviewBytes: 16,
    });
    expect(small).toMatchObject({ kind: 'image', encoding: null, content: null, truncated: true });
    expect(small.sha256).toBe(icon.sha256);

    const clamped = await backend.invoke('artifact_read', {
      projectId: P1,
      relPath: ICON,
      maxPreviewBytes: 64 * MiB,
    });
    expect(clamped.content).toBe(icon.content);
  });

  it('图片上限 8 MiB：超过上限时即使 n 更大也不返回内容', async () => {
    const backend = mockBackend();
    const size = LIMITS.artifactImagePreviewMaxBytes + 1;
    addFile(backend, {
      relPath: 'huge.png',
      mime: 'image/png',
      kind: 'image',
      text: 'a'.repeat(size),
      modifiedAt: 0,
    });
    const res = await backend.invoke('artifact_read', {
      projectId: P1,
      relPath: 'huge.png',
      maxPreviewBytes: 16 * MiB,
    });
    expect(res).toMatchObject({
      kind: 'image',
      bytes: size,
      encoding: null,
      content: null,
      truncated: true,
    });
  }, 20_000);

  it('binary：永不返回内容，也不标记截断', async () => {
    const res = await mockBackend().invoke('artifact_read', {
      projectId: P1,
      relPath: 'assets/fixture.bin',
    });
    expect(res).toMatchObject({ kind: 'binary', encoding: null, content: null, truncated: false });
  });
});

describe('FA-01 回归：fixture 样本 SVG', () => {
  it('只用 SVG 具名颜色（不含十六进制颜色），仍可作为图片预览解码', async () => {
    const res = await mockBackend().invoke('artifact_read', { projectId: P1, relPath: ICON });
    const svg = atob(res.content ?? '');
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).not.toContain('#');
    expect(svg).toContain('fill="orangered"');
  });
});
