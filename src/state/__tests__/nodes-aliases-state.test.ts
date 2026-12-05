/**
 * FE-07 state 层单测：算力池执行器行与 U-01 锁（buildExecutorRows / isLocallyLocked）、live 探针清单的双重过滤
 * （liveProbeTargets / sanitizeProbeExecutables）、mac-bridge 传输行解析（describeBridge）、探针 store
 * （被动 = cli_probe{live:false}；live 只经 probeLive 且永不包含本机 claude）、别名快照 store（load / reload /
 * aliases:reloaded 合并）、角色 × 别名 × effort 矩阵与指令预览选项（U-01：anthropic 不出现本机节点）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（state 层只经 client.ts 访问后端；不引用开发态 mock 目录）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AliasEffortView,
  AliasSnapshot,
  CliProbeResult,
  CliStatus,
  Effort,
  ExecutableView,
  NodeStatus,
  RunnerView,
  VerifiedLevel,
} from '../../ipc/types';
import {
  buildRoleMatrix,
  defaultSelection,
  describeRoute,
  formatCommandLine,
  isRuntimePlaceholder,
  normalizeSelection,
  resetAliasesStore,
  selectionOptions,
  useAliasesStore,
} from '../aliases';
import { resetCliStatusStore, useCliStatusStore } from '../cliStatus';
import {
  buildExecutorRows,
  describeBridge,
  liveProbeTargets,
  lockedExecutables,
  parseBridgeDetail,
  resetProbeStore,
  sanitizeProbeExecutables,
  useProbeStore,
} from '../nodes';

const ipcMock = vi.hoisted(() => ({
  cliProbe: vi.fn(),
  cliStatus: vi.fn(),
  nodeStatus: vi.fn(),
  aliasesSnapshot: vi.fn(),
  aliasesReload: vi.fn(),
  aliasesPreview: vi.fn(),
}));

vi.mock('../../ipc/client', () => ({ ipc: ipcMock }));

/* ───────────────────────── fixtures ───────────────────────── */

const T = Date.UTC(2026, 10, 25, 3, 0, 0);

function cli(executable: string, patch: Partial<CliStatus> = {}): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: `C:\\tools\\${executable}.exe`,
    programKind: 'exe',
    version: `${executable} 1.0`,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...patch,
  };
}

const CLI: CliStatus[] = [
  cli('agy', { proxyEnv: 'present', apiKeyEnvMasked: ['GEMINI_API_KEY'] }),
  cli('codex', { resolvedPath: 'C:\\npm\\codex.cmd', programKind: 'cmd', apiKeyEnvMasked: ['OPENAI_API_KEY'] }),
  cli('claude', {
    resolvedPath: null,
    programKind: null,
    version: null,
    state: 'unknown',
    lastProbeAt: null,
    localEnabled: false,
    disabledReason: 'U-01',
  }),
  cli('mac-bridge', {
    resolvedPath: 'C:\\tools\\node.exe',
    version: 'node v24.18.0',
    detail: 'doctor --json：ok · scriptPath C:\\sync-console\\bridge.mjs',
  }),
];

function exe(id: string, patch: Partial<ExecutableView> = {}): ExecutableView {
  return {
    id,
    display: id,
    enabled: true,
    localEnabled: true,
    localDisabledReason: null,
    bridgeAgent: null,
    supportsProviders: [],
    ...patch,
  };
}

const EXECUTABLES: ExecutableView[] = [
  exe('agy'),
  exe('codex'),
  exe('claude', { localEnabled: false, localDisabledReason: 'U-01', bridgeAgent: 'claude' }),
  exe('custom-deepseek', { enabled: false, localEnabled: false }),
];

const RUNNERS: RunnerView[] = [
  { id: 'local', display: 'LocalCliRunner', enabled: true },
  { id: 'mac-bridge', display: 'MacBridgeCliRunner-lite', enabled: true },
];

const NODES: NodeStatus[] = [
  {
    id: 'local-win',
    display: 'Local Win',
    runner: 'local',
    enabled: true,
    online: true,
    agents: ['agy', 'codex'],
    providers: ['google', 'openai'],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
  },
  {
    id: 'mac-1',
    display: 'mac-1',
    runner: 'mac-bridge',
    enabled: true,
    online: true,
    agents: ['claude'],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
  },
  {
    id: 'mac-2',
    display: 'mac-2',
    runner: 'mac-bridge',
    enabled: false,
    online: null,
    agents: [],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: null,
    detail: 'M3 启用',
  },
];

function ev(effort: Effort, cliModel: string | null, verified: VerifiedLevel, via: string | null = null): AliasEffortView {
  return { effort, cliModel, verified, verifiedAt: verified === 'live' ? '2026-11-25T03:00:00Z' : null, verifiedVia: via };
}

function snapshot(patch: Partial<AliasSnapshot> = {}): AliasSnapshot {
  return {
    schemaVersion: '2.0',
    revision: 'rev-1',
    sourcePath: 'C:\\cfg\\model-aliases.json',
    sourceSha256: 'a'.repeat(64),
    loadedAt: T,
    issues: [],
    policies: { allowLocalAnthropic: false, envStripPatterns: ['*_API_KEY'], envStripNames: ['ANTHROPIC_AUTH_TOKEN'] },
    limits: { maxPromptBytes: 131072, defaultTimeoutSec: 1800, historyMaxTurns: 6, historyMaxBytes: 24576 },
    roles: [
      {
        id: 'controller',
        display: '中控 Dispatcher',
        providers: ['google'],
        aliases: ['hydrogen'],
        efforts: ['low', 'medium'],
        nodes: ['local-win'],
        default: { alias: 'hydrogen', effort: 'low', node: 'local-win' },
        available: true,
        unavailableReason: null,
      },
      {
        id: 'claude',
        display: 'Claude 主控',
        providers: ['anthropic'],
        aliases: ['opus', 'fable', 'opus-via-agy'],
        efforts: ['high', 'xhigh', 'max'],
        nodes: ['mac-1', 'mac-2'],
        default: { alias: 'opus', effort: 'xhigh', node: 'mac-1' },
        available: true,
        unavailableReason: null,
      },
    ],
    aliases: [
      {
        id: 'hydrogen',
        display: 'Gemini 4 Hydrogen',
        provider: 'google',
        executable: 'agy',
        enabled: true,
        cliModel: null,
        efforts: [ev('low', 'gemini-4-hydrogen-low', 'live', 'local'), ev('medium', 'gemini-4-hydrogen-medium', 'listed')],
        notes: null,
      },
      {
        id: 'opus',
        display: 'Claude Opus 5.5',
        provider: 'anthropic',
        executable: 'claude',
        enabled: true,
        cliModel: 'claude-opus-5-5',
        efforts: [
          ev('high', null, 'live', 'mac-bridge@mac-1'),
          ev('xhigh', null, 'live', 'mac-bridge@mac-1'),
          ev('max', null, 'pending'),
        ],
        notes: null,
      },
      {
        id: 'fable',
        display: 'Claude Fable 5.2',
        provider: 'anthropic',
        executable: 'claude',
        enabled: true,
        cliModel: 'claude-fable-5-2',
        efforts: [ev('high', null, 'pending')],
        notes: null,
      },
      {
        id: 'opus-via-agy',
        display: 'Claude Opus 5.5（经 agy）',
        provider: 'anthropic',
        executable: 'agy',
        enabled: false,
        cliModel: null,
        efforts: [ev('high', 'claude-opus-5-5-high', 'listed')],
        notes: null,
      },
    ],
    executables: EXECUTABLES,
    runners: RUNNERS,
    nodes: [
      { id: 'local-win', display: 'Local Win', runner: 'local', enabled: true, providers: ['google'], agents: [], bridgeNode: null },
      { id: 'mac-1', display: 'mac-1', runner: 'mac-bridge', enabled: true, providers: ['anthropic'], agents: ['claude'], bridgeNode: 'mac-1' },
      { id: 'mac-2', display: 'mac-2', runner: 'mac-bridge', enabled: false, providers: ['anthropic'], agents: [], bridgeNode: 'mac-2' },
    ],
    ...patch,
  };
}

function probeResult(executable: string, live: boolean, ok = true): CliProbeResult {
  return {
    executable,
    ok,
    live,
    version: `${executable} 1.0`,
    resolvedPath: `C:\\tools\\${executable}.exe`,
    programKind: 'exe',
    errorCode: ok ? null : 'BRIDGE_UNAVAILABLE',
    detail: ok ? null : 'doctor 失败',
    durationMs: live ? 4200 : 180,
    probedAt: T,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  resetProbeStore();
  resetCliStatusStore();
  resetAliasesStore();
  ipcMock.cliProbe.mockImplementation(() => Promise.resolve([]));
  ipcMock.cliStatus.mockImplementation(() => Promise.resolve(CLI));
  ipcMock.nodeStatus.mockImplementation(() => Promise.resolve(NODES));
  ipcMock.aliasesSnapshot.mockImplementation(() => Promise.resolve(snapshot()));
  ipcMock.aliasesReload.mockImplementation(() => Promise.resolve(snapshot()));
});

afterEach(() => {
  vi.clearAllMocks();
});

/* ───────────────────────── 执行器行与 U-01 ───────────────────────── */

describe('算力池 · 本机 CLI 执行器行（U-01）', () => {
  it('cli_status × executables 合并：mac-bridge 单列为传输行；claude 锁定「已禁用 · U-01」；未启用槽位标「未启用」', () => {
    const rows = buildExecutorRows(CLI, EXECUTABLES);
    expect(rows.map((row) => row.id)).toEqual(['agy', 'codex', 'claude', 'custom-deepseek']);
    expect(rows[0]).toMatchObject({ locked: false, tone: 'ok', stateLabel: '就绪' });
    expect(rows[2]).toMatchObject({
      locked: true,
      lockReason: 'U-01',
      tone: 'lock',
      stateLabel: '已禁用 · U-01',
      bridgeAgent: 'claude',
    });
    expect(rows[3]).toMatchObject({ enabled: false, tone: 'idle', stateLabel: '未启用', status: null });
  });

  it('纵深防御：即使 cli_status 被篡改为 localEnabled = true 且快照缺失，claude 仍锁定', () => {
    const [row] = buildExecutorRows([cli('claude', { localEnabled: true, disabledReason: null })], null);
    expect(row).toMatchObject({ locked: true, lockReason: 'U-01', stateLabel: '已禁用 · U-01' });
    expect(lockedExecutables(CLI, EXECUTABLES)).toEqual(['claude']);
  });

  it('运行中 / 缺代理 / 未找到 / 未探测的状态文案', () => {
    const rows = buildExecutorRows(
      [
        cli('agy', { runningSpans: 2 }),
        cli('codex', { state: 'error', proxyEnv: 'missing' }),
        cli('x1', { state: 'missing' }),
        cli('x2', { state: 'unknown' }),
      ],
      null,
    );
    expect(rows.map((row) => [row.tone, row.stateLabel])).toEqual([
      ['run', '运行 2'],
      ['err', '缺代理'],
      ['err', '未找到'],
      ['idle', '未探测'],
    ]);
  });

  it('live 清单：local = agy / codex；remote = + mac-bridge；runners.mac-bridge 未启用时不含 mac-bridge；永不含 claude', () => {
    expect(liveProbeTargets('local', CLI, EXECUTABLES, RUNNERS)).toEqual(['agy', 'codex']);
    expect(liveProbeTargets('remote', CLI, EXECUTABLES, RUNNERS)).toEqual(['agy', 'codex', 'mac-bridge']);
    expect(
      liveProbeTargets('remote', CLI, EXECUTABLES, [RUNNERS[0], { ...RUNNERS[1], enabled: false }]),
    ).toEqual(['agy', 'codex']);
    expect(liveProbeTargets('local', null, null)).toEqual([]);
    expect(
      sanitizeProbeExecutables(['claude', 'agy', 'agy', 'mac-bridge', 'custom-deepseek', ''], CLI, EXECUTABLES),
    ).toEqual(['agy', 'mac-bridge']);
  });
});

/* ───────────────────────── mac-bridge 传输行 ───────────────────────── */

describe('算力池 · mac-bridge 传输行', () => {
  it('node 解析路径 / 版本 / scriptPath（detail 标注）/ doctor / 远端节点在线数', () => {
    const bridge = describeBridge(CLI, RUNNERS, NODES);
    expect(bridge).toMatchObject({
      runnerEnabled: true,
      tone: 'ok',
      stateLabel: '就绪',
      nodePath: 'C:\\tools\\node.exe',
      nodeVersion: 'node v24.18.0',
      scriptPath: 'C:\\sync-console\\bridge.mjs',
      doctor: 'doctor --json：ok',
      lastProbeAt: T,
      remoteEnabled: 1,
      remoteOnline: 1,
    });
    expect(bridge.remoteNodes.map((node) => node.id)).toEqual(['mac-1', 'mac-2']);
  });

  it('resolvedPath 本身是脚本时作为 scriptPath；runner 未启用 / 无 cli_status 行时如实显示', () => {
    const scriptLike = describeBridge([cli('mac-bridge', { resolvedPath: 'D:\\x\\bridge.mjs', detail: 'doctor ok' })], null, null);
    expect(scriptLike).toMatchObject({ scriptPath: 'D:\\x\\bridge.mjs', nodePath: null, doctor: 'doctor ok', runnerEnabled: null });
    expect(describeBridge(CLI, [{ ...RUNNERS[1], enabled: false }], NODES).stateLabel).toBe('未启用');
    expect(describeBridge(null, RUNNERS, null)).toMatchObject({ stateLabel: '未记录', nodePath: null, scriptPath: null });
    expect(parseBridgeDetail(null)).toEqual({ scriptPath: null, doctor: null });
    expect(parseBridgeDetail('scriptPath D:\\a\\b.mjs')).toEqual({ scriptPath: 'D:\\a\\b.mjs', doctor: null });
  });
});

/* ───────────────────────── 探针 store ───────────────────────── */

describe('探针 store（被动免确认 · live 只经 probeLive）', () => {
  it('一键复检：严格调用 cli_probe({ live: false })，记录结果与往返耗时，并强制重读 cli_status / node_status', async () => {
    ipcMock.cliProbe.mockImplementation(() => Promise.resolve([probeResult('agy', false), probeResult('mac-bridge', false)]));
    await expect(useProbeStore.getState().probePassive()).resolves.toBe(true);
    expect(ipcMock.cliProbe).toHaveBeenCalledTimes(1);
    expect(ipcMock.cliProbe).toHaveBeenCalledWith({ live: false });
    const { last, running, error } = useProbeStore.getState();
    expect(running).toBeNull();
    expect(error).toBeNull();
    expect(last).toMatchObject({ mode: 'passive', request: { live: false } });
    expect(last?.results.map((result) => result.executable)).toEqual(['agy', 'mac-bridge']);
    expect(last?.elapsedMs).toBeGreaterThanOrEqual(0);
    await vi.waitFor(() => expect(ipcMock.cliStatus).toHaveBeenCalled());
    expect(ipcMock.nodeStatus).toHaveBeenCalled();
  });

  it('probeLive：二次过滤——claude 永远剔除，local 范围剔除 mac-bridge；过滤后为空则不发起任何调用', async () => {
    useCliStatusStore.setState({ cli: CLI });
    useAliasesStore.setState({ snapshot: snapshot(), status: 'ready' });

    await expect(useProbeStore.getState().probeLive('remote', ['claude'])).resolves.toBe(false);
    await expect(useProbeStore.getState().probeLive('local', ['mac-bridge'])).resolves.toBe(false);
    expect(ipcMock.cliProbe).not.toHaveBeenCalled();

    await useProbeStore.getState().probeLive('local', ['agy', 'claude', 'mac-bridge', 'codex']);
    expect(ipcMock.cliProbe).toHaveBeenLastCalledWith({ live: true, executables: ['agy', 'codex'] });

    await useProbeStore.getState().probeLive('remote', ['claude', 'agy', 'codex', 'mac-bridge']);
    expect(ipcMock.cliProbe).toHaveBeenLastCalledWith({ live: true, executables: ['agy', 'codex', 'mac-bridge'] });
    for (const [req] of ipcMock.cliProbe.mock.calls) {
      expect((req as { executables?: string[] }).executables ?? []).not.toContain('claude');
    }
    expect(useProbeStore.getState().last?.mode).toBe('live-remote');
  });

  it('失败记录 AppError 与模式；运行中重复触发被忽略', async () => {
    useCliStatusStore.setState({ cli: CLI });
    ipcMock.cliProbe.mockImplementationOnce(() =>
      Promise.reject({ code: 'BRIDGE_UNAVAILABLE', message: 'sync-console 不可达', retryable: true }),
    );
    await expect(useProbeStore.getState().probeLive('remote', ['mac-bridge'])).resolves.toBe(false);
    expect(useProbeStore.getState()).toMatchObject({ running: null, errorMode: 'live-remote' });
    expect(useProbeStore.getState().error?.code).toBe('BRIDGE_UNAVAILABLE');

    const pending = deferred<CliProbeResult[]>();
    ipcMock.cliProbe.mockImplementationOnce(() => pending.promise);
    const first = useProbeStore.getState().probePassive();
    expect(useProbeStore.getState().running).toBe('passive');
    await expect(useProbeStore.getState().probePassive()).resolves.toBe(false);
    pending.resolve([probeResult('agy', false)]);
    await expect(first).resolves.toBe(true);
    expect(ipcMock.cliProbe).toHaveBeenCalledTimes(2);
    expect(useProbeStore.getState().error).toBeNull();
  });
});

/* ───────────────────────── 别名快照 store ───────────────────────── */

describe('别名快照 store（aliases_snapshot / aliases_reload / aliases:reloaded）', () => {
  it('load 读取快照；reload 返回 error 级问题时 ok = false（后端保留上一版快照）', async () => {
    await useAliasesStore.getState().load();
    expect(useAliasesStore.getState()).toMatchObject({ status: 'ready', snapshot: { revision: 'rev-1' } });
    await useAliasesStore.getState().load(); // 已就绪：不重复读取
    expect(ipcMock.aliasesSnapshot).toHaveBeenCalledTimes(1);

    ipcMock.aliasesReload.mockImplementationOnce(() => Promise.resolve(snapshot({ revision: 'rev-2' })));
    await expect(useAliasesStore.getState().reload()).resolves.toMatchObject({ ok: true, revision: 'rev-2', source: 'command' });
    expect(useAliasesStore.getState().snapshot?.revision).toBe('rev-2');

    const v19 = { rule: 'V-19', level: 'error' as const, path: 'roles.claude.nodes', message: '违反 U-01' };
    ipcMock.aliasesReload.mockImplementationOnce(() => Promise.resolve(snapshot({ revision: 'rev-2', issues: [v19] })));
    await expect(useAliasesStore.getState().reload()).resolves.toMatchObject({ ok: false, issues: [v19] });

    ipcMock.aliasesReload.mockImplementationOnce(() => Promise.reject({ code: 'CONFIG_NOT_FOUND', message: 'missing', retryable: false }));
    await expect(useAliasesStore.getState().reload()).resolves.toBeNull();
    expect(useAliasesStore.getState().reloadError?.code).toBe('CONFIG_NOT_FOUND');
    expect(useAliasesStore.getState().snapshot?.revision).toBe('rev-2');
  });

  it('aliases:reloaded：ok = false 只替换问题列表；revision 变化才重新读取；形状不符忽略', async () => {
    await useAliasesStore.getState().load();
    const v20 = { rule: 'V-20', level: 'error' as const, path: 'runners.mac-bridge.invoke.createArgs', message: '--confirm' };
    useAliasesStore.getState().applyReloaded({ ok: false, revision: 'rev-1', issues: [v20] });
    expect(useAliasesStore.getState().snapshot).toMatchObject({ revision: 'rev-1', issues: [v20] });
    expect(useAliasesStore.getState().lastReload).toMatchObject({ ok: false, source: 'event' });
    expect(ipcMock.aliasesSnapshot).toHaveBeenCalledTimes(1);

    useAliasesStore.getState().applyReloaded({ nope: true });
    useAliasesStore.getState().applyReloaded(null);
    expect(ipcMock.aliasesSnapshot).toHaveBeenCalledTimes(1);

    ipcMock.aliasesSnapshot.mockImplementationOnce(() => Promise.resolve(snapshot({ revision: 'rev-9' })));
    useAliasesStore.getState().applyReloaded({ ok: true, revision: 'rev-9', issues: [] });
    await vi.waitFor(() => expect(useAliasesStore.getState().snapshot?.revision).toBe('rev-9'));
    expect(ipcMock.aliasesSnapshot).toHaveBeenCalledTimes(2);
  });

  it('读取失败：status = error、保留 AppError；形状不符视为协议错误', async () => {
    ipcMock.aliasesSnapshot.mockImplementationOnce(() => Promise.resolve({ revision: 'x' }));
    await useAliasesStore.getState().load();
    expect(useAliasesStore.getState()).toMatchObject({ status: 'error', snapshot: null });
    expect(useAliasesStore.getState().error?.code).toBe('CLIENT_PROTOCOL');
  });
});

/* ───────────────────────── 矩阵与预览选项 ───────────────────────── */

describe('角色 × 别名 × effort 矩阵与指令预览选项', () => {
  it('claude 默认路由 opus · xhigh @ mac-1（mac-bridge）；各档 cliModel / verified / verifiedVia；缺档不支持', () => {
    const snap = snapshot();
    const matrix = buildRoleMatrix(snap);
    expect(matrix.map((item) => item.role.id)).toEqual(['controller', 'claude']);
    const claude = matrix[1];
    expect(claude.route).toMatchObject({ label: 'opus · xhigh @ mac-1（mac-bridge）', remote: true, runner: 'mac-bridge' });
    expect(claude.efforts).toEqual(['high', 'xhigh', 'max']);
    const opus = claude.rows.find((row) => row.id === 'opus');
    expect(opus).toMatchObject({ isDefault: true, remoteOnly: true });
    expect(opus?.cells.map((cell) => [cell.effort, cell.cliModel, cell.verified, cell.verifiedVia])).toEqual([
      ['high', 'claude-opus-5-5', 'live', 'mac-bridge@mac-1'],
      ['xhigh', 'claude-opus-5-5', 'live', 'mac-bridge@mac-1'],
      ['max', 'claude-opus-5-5', 'pending', null],
    ]);
    const fable = claude.rows.find((row) => row.id === 'fable');
    expect(fable?.cells.map((cell) => cell.supported)).toEqual([true, false, false]);
    expect(describeRoute(snap, snap.roles[0]).label).toBe('hydrogen · low @ local-win（local）');
  });

  it('U-01：即使快照把 local-win 加回 roles.claude.nodes，预览节点也不出现本机节点；未启用节点禁用', () => {
    const snap = snapshot();
    snap.roles[1] = { ...snap.roles[1], nodes: ['local-win', 'mac-1', 'mac-2'] };
    const selection = defaultSelection(snap, 'claude');
    expect(selection).toEqual({ role: 'claude', alias: 'opus', effort: 'xhigh', node: 'mac-1' });
    const options = selectionOptions(snap, selection!);
    expect(options.nodes.map((option) => [option.value, option.disabled])).toEqual([
      ['mac-1', false],
      ['mac-2', true],
    ]);
    expect(options.aliases.find((option) => option.value === 'opus-via-agy')).toMatchObject({ disabled: true });
    expect(options.efforts.map((option) => option.label)).toEqual(['high · live', 'xhigh · live', 'max · pending']);
    // 强行选择本机节点 → 归一化回默认 mac-1
    expect(normalizeSelection(snap, { ...selection!, node: 'local-win' })?.node).toBe('mac-1');
  });

  it('切换别名时 effort 夹回别名提供的档位；切换角色回到该角色默认路由', () => {
    const snap = snapshot();
    const claude = defaultSelection(snap, 'claude')!;
    expect(normalizeSelection(snap, { ...claude, alias: 'fable' })).toEqual({
      role: 'claude',
      alias: 'fable',
      effort: 'high',
      node: 'mac-1',
    });
    expect(defaultSelection(snap)).toEqual({ role: 'controller', alias: 'hydrogen', effort: 'low', node: 'local-win' });
  });

  it('命令行展示：运行期占位符原样保留，含空白的参数加引号', () => {
    expect(isRuntimePlaceholder('<promptFile>')).toBe(true);
    expect(isRuntimePlaceholder('<bridgeProject>')).toBe(true);
    expect(isRuntimePlaceholder('<not a placeholder>')).toBe(false);
    expect(
      formatCommandLine({
        program: 'node',
        args: ['C:\\Program Files\\sc\\bridge.mjs', '--project', '<bridgeProject>', '--prompt-file', '<promptFile>', ''],
      }),
    ).toBe('node "C:\\Program Files\\sc\\bridge.mjs" --project <bridgeProject> --prompt-file <promptFile> ""');
  });
});
