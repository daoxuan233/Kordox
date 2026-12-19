/**
 * FE-07 / V1.2 M0-F04 state 层单测：
 * - 算力池本机 CLI 执行器行（buildLocalExecutorRows / lockedExecutables）：本机锁定由放置规则决定（不写死任何工具），
 *   远端通道（非本机 runner）不进入本机表；
 * - live 探针清单的双重过滤（liveProbeTargets / sanitizeProbeExecutables）；
 * - 远端传输行（describeRemoteTransports / remoteTransportIds / transportKindLabel）：只按配置与节点上报识别，
 *   不注入任何写死的通道（缺省远端传输 DEFAULT_REMOTE_TRANSPORT 只用于请求参数）；
 * - 放置判定接口经 nodes 转出（POLICY_DENIED_REASON / isPolicyLockReason / LocalPlacementResolver /
 *   useLocalPlacementResolver，与 state/policy.ts 为同一实现）；
 * - 探针 store（被动 = cli_probe{live:false}；live 只经 probeLive，规则禁止的工具永不进入）；
 * - 别名快照 store（load / reload / aliases:reloaded 合并）；
 * - 角色 × 别名 × effort 矩阵与指令预览选项（预览节点不做厂商写死过滤，能否运行由放置规则决定）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（state 层只经 client.ts 访问后端；不引用开发态 mock 目录）。
 * 夹具使用中立的设备 / 通道 ID（workstation / box-1 / ssh / lan / ext-channel），不出现内部代号。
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
  PlacementRule,
  RunnerView,
  VerifiedLevel,
} from '../../ipc/types';
import {
  buildRoleMatrix,
  defaultSelection,
  describeRoute,
  formatCommandLine,
  isRemoteRunner,
  isRuntimePlaceholder,
  normalizeSelection,
  previewNodes,
  resetAliasesStore,
  selectionOptions,
  useAliasesStore,
} from '../aliases';
import { resetCliStatusStore, useCliStatusStore } from '../cliStatus';
import {
  POLICY_DENIED_REASON,
  buildLocalExecutorRows,
  describeRemoteTransports,
  isLocallyLocked,
  isPolicyLockReason,
  liveProbeTargets,
  lockedExecutables,
  remoteTransportIds,
  resetProbeStore,
  sanitizeProbeExecutables,
  transportKindLabel,
  useLocalPlacementResolver,
  useProbeStore,
  type LocalPlacementResolver,
} from '../nodes';
import * as policyModule from '../policy';
import { localPlacementResolver, resetPolicyStore } from '../policy';
import { DEFAULT_REMOTE_TRANSPORT } from '../remoteTransport';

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

/** 扩展通道样本（与 ssh 并存：远端传输只按配置与节点上报识别，不按写死的 ID）。 */
const CHANNEL = 'ext-channel';

/** 禁止在本机运行 anthropic 厂商的工具。 */
const DENY_ANTHROPIC_LOCAL: PlacementRule = {
  id: 'deny-anthropic-local',
  enabled: true,
  selector: { provider: 'anthropic', deviceScope: 'local' },
  effect: 'deny',
  origin: 'user',
};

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
    disabledReason: POLICY_DENIED_REASON,
  }),
  cli(CHANNEL, {
    resolvedPath: 'C:\\tools\\node.exe',
    version: 'node v24.18.0',
    detail: 'doctor --json：ok · scriptPath C:\\remote\\agent.mjs',
  }),
  cli('ssh', { resolvedPath: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe', version: 'OpenSSH_9.6' }),
];

function exe(id: string, supportsProviders: string[], patch: Partial<ExecutableView> = {}): ExecutableView {
  return {
    id,
    display: id,
    enabled: true,
    localEnabled: true,
    localDisabledReason: null,
    supportsProviders,
    ...patch,
  };
}

const EXECUTABLES: ExecutableView[] = [
  exe('agy', ['google']),
  exe('codex', ['openai']),
  exe('claude', ['anthropic'], { localEnabled: false, localDisabledReason: POLICY_DENIED_REASON }),
  exe('custom-deepseek', ['custom'], { enabled: false, localEnabled: false }),
];

const RUNNERS: RunnerView[] = [
  { id: 'local', display: 'Local runner', enabled: true },
  { id: CHANNEL, display: 'Remote channel', enabled: true },
  { id: 'ssh', display: 'SSH runner', enabled: true },
];

function node(id: string, runner: string, patch: Partial<NodeStatus> = {}): NodeStatus {
  return {
    id,
    display: id,
    runner,
    enabled: true,
    online: true,
    agents: [],
    providers: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    ...patch,
  };
}

const NODES: NodeStatus[] = [
  node('workstation', 'local', { display: 'Workstation', agents: ['agy', 'codex'], providers: ['google', 'openai'] }),
  node('box-1', 'ssh', { agents: ['claude'], providers: ['anthropic'] }),
  node('box-2', 'ssh', { enabled: false, online: null, providers: ['anthropic'], lastProbeAt: null, detail: '待启用' }),
  node('relay-1', CHANNEL, { agents: ['claude'], providers: ['anthropic'], lastProbeAt: T - 60_000 }),
];

/** 策略：禁止本机 anthropic（与快照中的工具厂商声明一起判定）。 */
const DENY: LocalPlacementResolver = localPlacementResolver(
  { rules: { placementRules: [DENY_ANTHROPIC_LOCAL] } },
  { executables: EXECUTABLES },
);
/** 策略：全部开放。 */
const OPEN: LocalPlacementResolver = localPlacementResolver({ rules: { placementRules: [] } }, { executables: EXECUTABLES });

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
    policies: { envStripPatterns: ['*_API_KEY'], envStripNames: ['ANTHROPIC_AUTH_TOKEN'], placementRules: [DENY_ANTHROPIC_LOCAL] },
    limits: { maxPromptBytes: 131072, defaultTimeoutSec: 1800, historyMaxTurns: 6, historyMaxBytes: 24576 },
    roles: [
      {
        id: 'controller',
        display: '中控 Dispatcher',
        providers: ['google'],
        aliases: ['hydrogen'],
        efforts: ['low', 'medium'],
        nodes: ['workstation'],
        default: { alias: 'hydrogen', effort: 'low', node: 'workstation' },
        available: true,
        unavailableReason: null,
      },
      {
        id: 'claude',
        display: 'Claude 主控',
        providers: ['anthropic'],
        aliases: ['opus', 'fable', 'opus-via-agy'],
        efforts: ['high', 'xhigh', 'max'],
        nodes: ['box-1', 'box-2'],
        default: { alias: 'opus', effort: 'xhigh', node: 'box-1' },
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
        efforts: [ev('high', null, 'live', 'box-1'), ev('xhigh', null, 'live', 'box-1'), ev('max', null, 'pending')],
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
      { id: 'workstation', display: 'Workstation', runner: 'local', enabled: true, providers: ['google'], agents: ['agy', 'codex'] },
      { id: 'box-1', display: 'box-1', runner: 'ssh', enabled: true, providers: ['anthropic'], agents: ['claude'] },
      { id: 'box-2', display: 'box-2', runner: 'ssh', enabled: false, providers: ['anthropic'], agents: [] },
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
    errorCode: ok ? null : 'NODE_UNAVAILABLE',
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
  resetPolicyStore();
  ipcMock.cliProbe.mockImplementation(() => Promise.resolve([]));
  ipcMock.cliStatus.mockImplementation(() => Promise.resolve(CLI));
  ipcMock.nodeStatus.mockImplementation(() => Promise.resolve(NODES));
  ipcMock.aliasesSnapshot.mockImplementation(() => Promise.resolve(snapshot()));
  ipcMock.aliasesReload.mockImplementation(() => Promise.resolve(snapshot()));
});

afterEach(() => {
  vi.clearAllMocks();
});

/* ───────────────────────── 本机 CLI 执行器行 ───────────────────────── */

describe('算力池 · 本机 CLI 执行器行（放置规则驱动）', () => {
  it('cli_status × executables 合并：远端通道不进入本机表；规则禁止的工具锁定「已禁用 · 安全策略」；未启用槽位标「未启用」', () => {
    const rows = buildLocalExecutorRows(CLI, EXECUTABLES, DENY, RUNNERS);
    expect(rows.map((row) => row.id)).toEqual(['agy', 'codex', 'claude', 'custom-deepseek']);
    expect(rows[0]).toMatchObject({ locked: false, policyLocked: false, tone: 'ok', stateLabel: '就绪' });
    expect(rows[2]).toMatchObject({
      locked: true,
      policyLocked: true,
      lockReason: POLICY_DENIED_REASON,
      tone: 'lock',
      stateLabel: '已禁用 · 安全策略',
      config: { supportsProviders: ['anthropic'] },
    });
    expect(rows[3]).toMatchObject({ enabled: false, tone: 'idle', stateLabel: '未启用', status: null });
    expect(lockedExecutables(CLI, EXECUTABLES, DENY, RUNNERS)).toEqual(['claude']);
  });

  it('策略未就绪：以后端报告为准（仍锁定并呈现为安全策略）；策略已开放：旧的策略锁定视为已解除', () => {
    const pending = buildLocalExecutorRows(CLI, EXECUTABLES, null, RUNNERS);
    expect(pending.find((row) => row.id === 'claude')).toMatchObject({
      locked: true,
      policyLocked: true,
      lockReason: POLICY_DENIED_REASON,
      stateLabel: '已禁用 · 安全策略',
    });
    const open = buildLocalExecutorRows(CLI, EXECUTABLES, OPEN, RUNNERS);
    expect(open.find((row) => row.id === 'claude')).toMatchObject({ locked: false, policyLocked: false, tone: 'idle', stateLabel: '未探测' });
    expect(lockedExecutables(CLI, EXECUTABLES, OPEN, RUNNERS)).toEqual([]);
  });

  it('后端因其他原因禁用：即使策略开放也保持锁定，并显示后端原文', () => {
    const [row] = buildLocalExecutorRows([cli('codex', { localEnabled: false, disabledReason: 'Disabled in settings' })], null, OPEN);
    expect(row).toMatchObject({ locked: true, policyLocked: false, lockReason: 'Disabled in settings', stateLabel: '已禁用 · Disabled in settings' });
  });

  it('放置判定接口经 nodes 转出：与 state/policy.ts 同一实现；isPolicyLockReason 只识别策略锁定原文', () => {
    expect(POLICY_DENIED_REASON).toBe('The active policy denies this placement');
    expect(POLICY_DENIED_REASON).toBe(policyModule.POLICY_DENIED_REASON);
    expect(isPolicyLockReason).toBe(policyModule.isPolicyLockReason);
    expect(useLocalPlacementResolver).toBe(policyModule.useLocalPlacementResolver);
    expect(isPolicyLockReason(POLICY_DENIED_REASON)).toBe(true);
    expect(isPolicyLockReason('Disabled in settings')).toBe(false);
    expect(isPolicyLockReason(null)).toBe(false);
    expect(isPolicyLockReason(undefined)).toBe(false);
  });

  it('逐工具放置判定（MAJOR-1 回归）：策略只解除被它允许的工具的旧策略锁定；未就绪的工具保留后端锁定', () => {
    // 后端 / 探针报告：规则禁止 codex 与 claude 在本机运行（PLACEMENT_RULE_DENIED 的原文写入 disabledReason）
    const statuses = [
      cli('agy'),
      cli('codex', { localEnabled: false, disabledReason: POLICY_DENIED_REASON }),
      cli('claude', { state: 'unknown', localEnabled: false, disabledReason: POLICY_DENIED_REASON }),
    ];
    const configs = [
      exe('agy', ['google']),
      exe('codex', ['openai'], { localEnabled: false, localDisabledReason: POLICY_DENIED_REASON }),
      exe('claude', ['anthropic'], { localEnabled: false, localDisabledReason: POLICY_DENIED_REASON }),
    ];
    const byId = (rows: ReturnType<typeof buildLocalExecutorRows>, id: string) => rows.find((row) => row.id === id);

    // 策略只明确允许 claude（其余未就绪）：claude 的旧策略锁定解除；codex 保留后端的放置规则锁定
    const onlyClaude: LocalPlacementResolver = (id) => (id === 'claude' ? true : null);
    const allowed = buildLocalExecutorRows(statuses, configs, onlyClaude);
    expect(byId(allowed, 'codex')).toMatchObject({
      locked: true,
      policyLocked: true,
      lockReason: POLICY_DENIED_REASON,
      tone: 'lock',
      stateLabel: '已禁用 · 安全策略',
    });
    expect(byId(allowed, 'claude')).toMatchObject({ locked: false, policyLocked: false, tone: 'idle', stateLabel: '未探测' });
    expect(byId(allowed, 'agy')).toMatchObject({ locked: false, tone: 'ok' });
    expect(allowed.filter((row) => !row.locked && row.status !== null).map((row) => row.id)).toEqual(['agy', 'claude']);

    // 未就绪 / 策略禁止 claude：claude 与 codex 锁定；未锁定的工具不受影响
    const denyClaude: LocalPlacementResolver = (id) => (id === 'claude' ? false : null);
    for (const access of [denyClaude, null]) {
      const rows = buildLocalExecutorRows(statuses, configs, access);
      expect(byId(rows, 'claude')).toMatchObject({ locked: true, policyLocked: true, lockReason: POLICY_DENIED_REASON });
      expect(byId(rows, 'codex')).toMatchObject({ locked: true, policyLocked: true, lockReason: POLICY_DENIED_REASON });
      expect(byId(rows, 'agy')).toMatchObject({ locked: false });
    }
    // 不写死任何工具：后端未报告锁定时只有策略禁止才锁定
    expect(byId(buildLocalExecutorRows([cli('claude')], null, null), 'claude')).toMatchObject({ locked: false, tone: 'ok' });
    expect(byId(buildLocalExecutorRows([cli('claude')], null, denyClaude), 'claude')).toMatchObject({
      locked: true,
      policyLocked: true,
      lockReason: POLICY_DENIED_REASON,
    });
    expect(byId(buildLocalExecutorRows([cli('codex')], null, () => true), 'codex')).toMatchObject({ locked: false, tone: 'ok' });

    // isLocallyLocked 纯函数：策略禁止优先；策略允许时只解除策略原因的锁定
    expect(isLocallyLocked({ localEnabled: true }, null, false)).toBe(true);
    expect(isLocallyLocked({ localEnabled: false, disabledReason: POLICY_DENIED_REASON }, null, true)).toBe(false);
    expect(isLocallyLocked({ localEnabled: false, disabledReason: 'Disabled in settings' }, null, true)).toBe(true);
    expect(isLocallyLocked(null, null, null)).toBe(false);
  });

  it('运行中 / 缺代理 / 未找到 / 未探测的状态文案', () => {
    const rows = buildLocalExecutorRows(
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

  it('live 清单：local = 本机未锁定的工具；remote = + 已启用的远端通道；规则禁止的工具永不进入', () => {
    expect(liveProbeTargets('local', CLI, EXECUTABLES, RUNNERS, DENY)).toEqual(['agy', 'codex']);
    expect(liveProbeTargets('remote', CLI, EXECUTABLES, RUNNERS, DENY)).toEqual(['agy', 'codex', CHANNEL, 'ssh']);
    expect(
      liveProbeTargets('remote', CLI, EXECUTABLES, [RUNNERS[0], { ...RUNNERS[1], enabled: false }, RUNNERS[2]], DENY),
    ).toEqual(['agy', 'codex', 'ssh']);
    expect(liveProbeTargets('local', null, null)).toEqual([]);
    expect(
      sanitizeProbeExecutables(['claude', 'agy', 'agy', CHANNEL, 'custom-deepseek', ''], CLI, EXECUTABLES, DENY, RUNNERS),
    ).toEqual(['agy', CHANNEL]);
    // 仅由节点上报的远端通道（未在 runners 声明）：排除出 local，但纳入 remote 探针清单
    const relayCli = [cli('codex'), cli('relay')];
    const relayNodes = [node('r-box', 'relay')];
    expect(liveProbeTargets('local', relayCli, null, null, null, relayNodes)).toEqual(['codex']);
    expect(liveProbeTargets('remote', relayCli, null, null, null, relayNodes)).toEqual(['codex', 'relay']);
  });
});

/* ───────────────────────── 远端传输行 ───────────────────────── */

describe('算力池 · 远端传输行（中立的传输方式）', () => {
  it('transportKindLabel / isRemoteRunner：本机 / SSH / 局域网，其余外部传输统称扩展通道', () => {
    expect(['local', 'ssh', 'lan', CHANNEL, 'plugin-x'].map(transportKindLabel)).toEqual(['本机', 'SSH', '局域网', '扩展通道', '扩展通道']);
    expect(isRemoteRunner('ssh')).toBe(true);
    expect(isRemoteRunner('local')).toBe(false);
    expect(isRemoteRunner(null)).toBe(false);
  });

  it('remoteTransportIds：只取配置与节点上报中的非本机 runner；不含本机，也不注入写死的缺省通道', () => {
    const ids = remoteTransportIds(RUNNERS, [...NODES, node('pi-1', 'lan')]);
    expect([...ids].sort()).toEqual([CHANNEL, 'lan', 'ssh'].sort());
    expect(ids.has('local')).toBe(false);
    expect(DEFAULT_REMOTE_TRANSPORT).toBe('ssh');
    expect(remoteTransportIds(null).size).toBe(0);
    expect(remoteTransportIds(null).has(DEFAULT_REMOTE_TRANSPORT)).toBe(false);
    expect([...remoteTransportIds(null, [node('relay-9', CHANNEL)])]).toEqual([CHANNEL]);
  });

  it('describeRemoteTransports：配置中的通道在前，只出现在节点上报中的在后；按通道行或节点在线情况给出状态', () => {
    const rows = describeRemoteTransports(CLI, RUNNERS, [...NODES, node('pi-1', 'lan', { online: true })]);
    expect(rows.map((row) => [row.id, row.kind, row.display])).toEqual([
      [CHANNEL, '扩展通道', 'Remote channel'],
      ['ssh', 'SSH', 'SSH runner'],
      ['lan', '局域网', 'lan'],
    ]);
    expect(rows[1]).toMatchObject({ enabled: true, tone: 'ok', stateLabel: '就绪', version: 'OpenSSH_9.6', nodesEnabled: 1, nodesOnline: 1 });
    expect(rows[1].nodes.map((item) => item.id)).toEqual(['box-1', 'box-2']);
    expect(rows[2]).toMatchObject({ enabled: null, status: null, tone: 'ok', stateLabel: '在线 1/1', lastProbeAt: T });
  });

  it('未启用 / 全部离线 / 尚无节点的状态', () => {
    const disabled = describeRemoteTransports(CLI, [{ ...RUNNERS[2], enabled: false }], NODES);
    expect(disabled.find((row) => row.id === 'ssh')).toMatchObject({ tone: 'idle', stateLabel: '未启用' });
    const offline = describeRemoteTransports(null, null, [node('box-1', 'ssh', { online: false })]);
    expect(offline).toMatchObject([{ id: 'ssh', tone: 'err', stateLabel: '离线' }]);
    const empty = describeRemoteTransports(null, [RUNNERS[2]], []);
    expect(empty).toMatchObject([{ id: 'ssh', tone: 'idle', stateLabel: '未记录', nodesEnabled: 0 }]);
    expect(describeRemoteTransports(null, null, null)).toEqual([]);
  });

  it('扩展通道行：运行程序 / 版本 / doctor 摘要原样呈现，节点在线数按 runner 归属', () => {
    const row = describeRemoteTransports(CLI, RUNNERS, NODES).find((item) => item.id === CHANNEL);
    expect(row).toMatchObject({
      kind: '扩展通道',
      display: 'Remote channel',
      enabled: true,
      tone: 'ok',
      stateLabel: '就绪',
      resolvedPath: 'C:\\tools\\node.exe',
      version: 'node v24.18.0',
      detail: 'doctor --json：ok · scriptPath C:\\remote\\agent.mjs',
      lastProbeAt: T,
      runningSpans: 0,
      nodesEnabled: 1,
      nodesOnline: 1,
    });
    expect(row?.nodes.map((item) => item.id)).toEqual(['relay-1']);
  });

  it('通道未启用 / 无 cli_status 行 / 只出现在节点上报中时如实显示', () => {
    const disabled = describeRemoteTransports(CLI, [{ ...RUNNERS[1], enabled: false }], NODES);
    expect(disabled.find((row) => row.id === CHANNEL)).toMatchObject({ enabled: false, tone: 'idle', stateLabel: '未启用' });
    const noStatus = describeRemoteTransports(null, RUNNERS, null);
    expect(noStatus.find((row) => row.id === CHANNEL)).toMatchObject({
      status: null,
      version: null,
      resolvedPath: null,
      detail: null,
      lastProbeAt: null,
      stateLabel: '未记录',
    });
    const nodesOnly = describeRemoteTransports(null, null, NODES);
    expect(nodesOnly.map((row) => [row.id, row.enabled])).toEqual([
      ['ssh', null],
      [CHANNEL, null],
    ]);
    expect(nodesOnly.find((row) => row.id === CHANNEL)).toMatchObject({
      display: CHANNEL,
      tone: 'ok',
      stateLabel: '在线 1/1',
      lastProbeAt: T - 60_000,
    });
  });
});

/* ───────────────────────── 探针 store ───────────────────────── */

describe('探针 store（被动免确认 · live 只经 probeLive）', () => {
  it('一键复检：严格调用 cli_probe({ live: false })，记录结果与往返耗时，并强制重读 cli_status / node_status', async () => {
    ipcMock.cliProbe.mockImplementation(() => Promise.resolve([probeResult('agy', false), probeResult('ssh', false)]));
    await expect(useProbeStore.getState().probePassive()).resolves.toBe(true);
    expect(ipcMock.cliProbe).toHaveBeenCalledTimes(1);
    expect(ipcMock.cliProbe).toHaveBeenCalledWith({ live: false });
    const { last, running, error } = useProbeStore.getState();
    expect(running).toBeNull();
    expect(error).toBeNull();
    expect(last).toMatchObject({ mode: 'passive', request: { live: false } });
    expect(last?.results.map((result) => result.executable)).toEqual(['agy', 'ssh']);
    expect(last?.elapsedMs).toBeGreaterThanOrEqual(0);
    await vi.waitFor(() => expect(ipcMock.cliStatus).toHaveBeenCalled());
    expect(ipcMock.nodeStatus).toHaveBeenCalled();
  });

  it('probeLive：二次过滤——规则禁止的工具永远剔除，local 范围剔除远端通道；过滤后为空则不发起任何调用', async () => {
    useCliStatusStore.setState({ cli: CLI });
    useAliasesStore.setState({ snapshot: snapshot(), status: 'ready' });

    await expect(useProbeStore.getState().probeLive('remote', ['claude'])).resolves.toBe(false);
    await expect(useProbeStore.getState().probeLive('local', ['ssh', CHANNEL])).resolves.toBe(false);
    expect(ipcMock.cliProbe).not.toHaveBeenCalled();

    await useProbeStore.getState().probeLive('local', ['agy', 'claude', 'ssh', 'codex']);
    expect(ipcMock.cliProbe).toHaveBeenLastCalledWith({ live: true, executables: ['agy', 'codex'] });

    await useProbeStore.getState().probeLive('remote', ['claude', 'agy', 'codex', 'ssh']);
    expect(ipcMock.cliProbe).toHaveBeenLastCalledWith({ live: true, executables: ['agy', 'codex', 'ssh'] });
    for (const [req] of ipcMock.cliProbe.mock.calls) {
      expect((req as { executables?: string[] }).executables ?? []).not.toContain('claude');
    }
    expect(useProbeStore.getState().last?.mode).toBe('live-remote');
  });

  it('失败记录 AppError 与模式；运行中重复触发被忽略', async () => {
    useCliStatusStore.setState({ cli: CLI });
    ipcMock.cliProbe.mockImplementationOnce(() =>
      Promise.reject({ code: 'NODE_UNAVAILABLE', message: 'remote device unreachable', retryable: true }),
    );
    await expect(useProbeStore.getState().probeLive('remote', ['ssh'])).resolves.toBe(false);
    expect(useProbeStore.getState()).toMatchObject({ running: null, errorMode: 'live-remote' });
    expect(useProbeStore.getState().error?.code).toBe('NODE_UNAVAILABLE');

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

    const v19 = { rule: 'V-19', level: 'error' as const, path: 'roles.claude.nodes', message: '节点不在角色允许的范围内' };
    ipcMock.aliasesReload.mockImplementationOnce(() => Promise.resolve(snapshot({ revision: 'rev-2', issues: [v19] })));
    await expect(useAliasesStore.getState().reload()).resolves.toMatchObject({ ok: false, issues: [v19] });

    ipcMock.aliasesReload.mockImplementationOnce(() => Promise.reject({ code: 'CONFIG_NOT_FOUND', message: 'missing', retryable: false }));
    await expect(useAliasesStore.getState().reload()).resolves.toBeNull();
    expect(useAliasesStore.getState().reloadError?.code).toBe('CONFIG_NOT_FOUND');
    expect(useAliasesStore.getState().snapshot?.revision).toBe('rev-2');
  });

  it('aliases:reloaded：ok = false 只替换问题列表；revision 变化才重新读取；形状不符忽略', async () => {
    await useAliasesStore.getState().load();
    const v20 = { rule: 'V-20', level: 'error' as const, path: 'runners.ssh.invoke.createArgs', message: '--confirm' };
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
  it('claude 默认路由 opus · xhigh @ box-1（ssh）；各档 cliModel / verified / verifiedVia；缺档不支持', () => {
    const snap = snapshot();
    const matrix = buildRoleMatrix(snap);
    expect(matrix.map((item) => item.role.id)).toEqual(['controller', 'claude']);
    const claude = matrix[1];
    expect(claude.route).toMatchObject({ label: 'opus · xhigh @ box-1（ssh）', remote: true, runner: 'ssh', nodeEnabled: true });
    expect(claude.efforts).toEqual(['high', 'xhigh', 'max']);
    const opus = claude.rows.find((row) => row.id === 'opus');
    expect(opus).toMatchObject({ isDefault: true, remoteOnly: true });
    expect(opus?.cells.map((cell) => [cell.effort, cell.cliModel, cell.verified, cell.verifiedVia])).toEqual([
      ['high', 'claude-opus-5-5', 'live', 'box-1'],
      ['xhigh', 'claude-opus-5-5', 'live', 'box-1'],
      ['max', 'claude-opus-5-5', 'pending', null],
    ]);
    const fable = claude.rows.find((row) => row.id === 'fable');
    expect(fable?.cells.map((cell) => cell.supported)).toEqual([true, false, false]);
    expect(describeRoute(snap, snap.roles[0])).toMatchObject({ label: 'hydrogen · low @ workstation（local）', remote: false });
  });

  it('remoteOnly：工具允许本机运行或角色没有远端节点时为 false', () => {
    const open = snapshot({ executables: EXECUTABLES.map((item) => ({ ...item, localEnabled: item.enabled, localDisabledReason: null })) });
    expect(buildRoleMatrix(open)[1].rows.find((row) => row.id === 'opus')?.remoteOnly).toBe(false);
    const localOnly = snapshot();
    localOnly.roles[1] = { ...localOnly.roles[1], nodes: ['workstation'] };
    expect(buildRoleMatrix(localOnly)[1].rows.find((row) => row.id === 'opus')?.remoteOnly).toBe(false);
  });

  it('预览节点：角色配置中的全部节点（不做厂商写死过滤，能否运行由放置规则决定）；未启用节点禁用', () => {
    const snap = snapshot();
    snap.roles[1] = { ...snap.roles[1], nodes: ['workstation', 'box-1', 'box-2', 'ghost'] };
    expect(previewNodes(snap, snap.roles[1]).map((item) => item.id)).toEqual(['workstation', 'box-1', 'box-2']);
    const selection = defaultSelection(snap, 'claude');
    expect(selection).toEqual({ role: 'claude', alias: 'opus', effort: 'xhigh', node: 'box-1' });
    const options = selectionOptions(snap, selection!);
    expect(options.nodes.map((option) => [option.value, option.label, option.disabled])).toEqual([
      ['workstation', 'workstation（local）', false],
      ['box-1', 'box-1（ssh）', false],
      ['box-2', 'box-2（ssh · 未启用）', true],
    ]);
    expect(options.aliases.find((option) => option.value === 'opus-via-agy')).toMatchObject({ disabled: true });
    expect(options.efforts.map((option) => option.label)).toEqual(['high · live', 'xhigh · live', 'max · pending']);
    // 可以显式选择本机节点；不在角色范围内的节点回落到默认节点
    expect(normalizeSelection(snap, { ...selection!, node: 'workstation' })?.node).toBe('workstation');
    expect(normalizeSelection(snap, { ...selection!, node: 'ghost' })?.node).toBe('box-1');
  });

  it('切换别名时 effort 夹回别名提供的档位；切换角色回到该角色默认路由', () => {
    const snap = snapshot();
    const claude = defaultSelection(snap, 'claude')!;
    expect(normalizeSelection(snap, { ...claude, alias: 'fable' })).toEqual({
      role: 'claude',
      alias: 'fable',
      effort: 'high',
      node: 'box-1',
    });
    expect(defaultSelection(snap)).toEqual({ role: 'controller', alias: 'hydrogen', effort: 'low', node: 'workstation' });
  });

  it('命令行展示：运行期占位符原样保留，含空白的参数加引号', () => {
    expect(isRuntimePlaceholder('<promptFile>')).toBe(true);
    expect(isRuntimePlaceholder('<not a placeholder>')).toBe(false);
    expect(
      formatCommandLine({
        program: 'node',
        args: ['C:\\Program Files\\remote\\agent.mjs', '--prompt-file', '<promptFile>', ''],
      }),
    ).toBe('node "C:\\Program Files\\remote\\agent.mjs" --prompt-file <promptFile> ""');
  });
});
