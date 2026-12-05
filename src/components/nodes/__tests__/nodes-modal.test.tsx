/**
 * FE-07 NodesModal 组件测试（CP §8.3 FE-07 · 定稿 §9.1 FE-07 · FA-07）。
 *
 * 覆盖：
 * - 对话框无障碍：role="dialog" + aria-modal、打开聚焦关闭按钮、Tab / Shift+Tab 循环、Esc 关闭并还焦到触发按钮；
 *   双页签 role="tablist" / "tab" / "tabpanel"，←/→ 循环、Home / End、roving tabindex，对话框标题随页签变化。
 * - 算力池：U-01 锁状态条（policies.allowLocalAnthropic = false 只读开关）、本机 CLI 执行器表（claude 行锁标 +
 *   「已禁用 · U-01」、无任何启用入口；已屏蔽 Key 只列变量名）、mac-bridge 传输行（node 路径 / scriptPath / doctor）、
 *   节点表（online = null →「未记录」）。
 * - 探针：一键复检 = cli_probe({ live: false })（免确认）；live 探针未经二次确认绝不调用 cli_probe({ live: true })，
 *   取消 / Esc 只收起确认面板；确认后传入 executables（仅本机 = agy / codex；含远端 = + mac-bridge），永不含 claude；
 *   每条 CliProbeResult 的成功 / 失败、errorCode、detail、durationMs。`?nodesConfirm=` 只展开确认面板、不发起探测。
 * - 模型映射：元数据（schemaVersion / revision / sourcePath / sourceSha256）、issues（V-19 error → 整体拒绝提示）、
 *   aliases_reload、`aliases:reloaded` 事件合并、角色 × 别名 × effort 矩阵（claude 默认 opus · xhigh @ mac-1（mac-bridge））、
 *   aliases_preview 指令预览（args 占位符、envRemoved 仅变量名、warnings；U-01：claude 的节点选项不含本机；pending → MODEL_UNVERIFIED）。
 * - M2-FE-06 · 第 3 个页签「隔离引用」（React.lazy 独立 chunk；`?nodesTab=iso|isolation|gc`）：打开即 bridge_iso_gc({ dryRun: true })
 *   只读盘点，按 deleted / kept / legacy 分组展示 IsoRefState 与 IsoRefOrigin；执行清理需「我已核对」+ 二次确认（Esc 只收起面板）；
 *   N4：M1 遗留（legacy_inventory）引用只有逐条勾选、且盘点时读到 currentSha 的条目才写入 confirmLegacy，未勾选绝不提交，
 *   重新盘点清空全部确认；bridge_task_discard / bridge_task_cancel 同样只在二次确认后调用。
 * - M2-FE-06 · IMG-01：mac-bridge 不可用（missing / error / unknown / 未报告 / runner 未启用 / 远端 0 在线）时算力池页显示
 *   bridge-offline 插画（只渲染 alt="" role="presentation" 的 img），就绪时不显示。
 *
 * IPC 经 vi.mock 替换 src/ipc/client 与 src/ipc/events（组件只经 state 层 → client.ts 访问后端；不引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AliasEffortView,
  AliasIssue,
  AliasSnapshot,
  AliasesPreviewReq,
  BridgeIsoGcReport,
  BridgeIsoGcReq,
  BridgeTaskDiscardReport,
  CliProbeReq,
  CliProbeResult,
  CliStatus,
  CommandPreview,
  Effort,
  IsoRefView,
  NodeStatus,
  VerifiedLevel,
} from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { resetCustomDriversStore } from '../../../state/customDrivers';
import { describeBridge, resetProbeStore } from '../../../state/nodes';
import { resetNodesNavStore } from '../../../state/nodesNav';
import { resetPolicyStore } from '../../../state/policy';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { ILLUSTRATIONS } from '../../common/Illustration';
import { NodesModalSlot } from '../../layout/NodesModalSlot';
import { bridgeAvailability } from '../ComputePoolTab';
import {
  ISO_EXECUTE_WARNING,
  ISO_ORIGIN_LABEL,
  ISO_STATE_LABEL,
  buildDiscardTargets,
  buildLegacyConfirmations,
  canConfirmLegacy,
  discardCandidates,
  discardEligibility,
  discardKey,
  legacyConfirmKey,
} from '../IsoRefsTab';
import { LIVE_PROBE_WARNING } from '../LiveProbeConfirm';
import { NODES_TABS, parseNodesTab } from '../NodesModal';

const hub = vi.hoisted(() => ({
  ipc: {
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    cliProbe: vi.fn(),
    aliasesSnapshot: vi.fn(),
    aliasesReload: vi.fn(),
    aliasesPreview: vi.fn(),
    // M2-FE-06 ·「隔离引用」页（N4）；V1.2 起只调用中立 remote_*（{ transportId, req }），bridge_* 仅用于断言未被调用
    remoteIsoGc: vi.fn(),
    remoteTaskDiscard: vi.fn(),
    remoteTaskCancel: vi.fn(),
    bridgeIsoGc: vi.fn(),
    bridgeTaskDiscard: vi.fn(),
    bridgeTaskCancel: vi.fn(),
    // V1.1 ·「安全策略」页与自定义 CLI 列表
    policyGet: vi.fn(),
    policyUpdate: vi.fn(),
    driverList: vi.fn(),
  },
  /** useIpcEvent 的最近一次订阅（事件名 → handler），测试中直接投递事件负载。 */
  handlers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock('../../../ipc/client', () => ({ ipc: hub.ipc }));

vi.mock('../../../ipc/events', () => ({
  useIpcEvent: (event: string, handler: (payload: unknown) => void, enabled = true) => {
    if (enabled) hub.handlers.set(event, handler);
  },
}));

// M2-FE-06：「隔离引用」页是 React.lazy 独立 chunk（首个用例可能需要即时编译），放宽用例超时
vi.setConfig({ testTimeout: 15_000 });

/* ───────────────────────── fixtures ───────────────────────── */

const T = Date.UTC(2026, 10, 25, 3, 0, 0);
const SHA = 'ab'.repeat(32);

const CLI: CliStatus[] = [
  {
    executable: 'agy',
    display: 'Antigravity CLI',
    resolvedPath: 'D:\\bin\\agy.exe',
    programKind: 'exe',
    version: 'agy 1.2.3',
    state: 'ready',
    proxyEnv: 'present',
    apiKeyEnvMasked: ['GEMINI_API_KEY'],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    localEnabled: true,
    disabledReason: null,
  },
  {
    executable: 'codex',
    display: 'OpenAI Codex CLI',
    resolvedPath: 'D:\\npm\\codex.cmd',
    programKind: 'cmd',
    version: 'codex-cli 0.171.0',
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: ['OPENAI_API_KEY'],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    localEnabled: true,
    disabledReason: null,
  },
  {
    executable: 'claude',
    display: 'Claude Code CLI',
    resolvedPath: null,
    programKind: null,
    version: null,
    state: 'unknown',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: 'U-01：本机禁用，不探测、不调用（包括 --version）',
    localEnabled: false,
    disabledReason: 'U-01',
  },
  {
    executable: 'mac-bridge',
    display: 'sync-console mac-bridge',
    resolvedPath: 'D:\\bin\\node.exe',
    programKind: 'exe',
    version: 'node v24.18.0',
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: 'doctor --json：ok · scriptPath D:\\sync-console\\bridge.mjs',
    localEnabled: true,
    disabledReason: null,
  },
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
    detail: 'nodes list --json：mac-1 在线',
  },
  {
    id: 'mac-2',
    display: 'mac-2',
    runner: 'mac-bridge',
    enabled: false,
    online: null,
    agents: [],
    providers: ['anthropic', 'google', 'openai'],
    runningSpans: 0,
    lastProbeAt: null,
    detail: 'M3 启用',
  },
];

const V19: AliasIssue = {
  rule: 'V-19',
  level: 'error',
  path: 'roles.claude.nodes',
  message: '把 local-win 加回 roles.claude.nodes 违反 U-01：配置被整体拒绝，已保留上一版快照。',
};
const V10: AliasIssue = {
  rule: 'V-10',
  level: 'warning',
  path: 'routing.tiers.L1.claude',
  message: 'fable·high 仍为 pending',
};
const V20: AliasIssue = {
  rule: 'V-20',
  level: 'error',
  path: 'runners.mac-bridge.invoke.createArgs',
  message: 'createArgs 不得包含 --confirm',
};

function ev(effort: Effort, verified: VerifiedLevel, via: string | null = null, cliModel: string | null = null): AliasEffortView {
  return { effort, cliModel, verified, verifiedAt: verified === 'live' ? '2026-11-25T03:00:00Z' : null, verifiedVia: via };
}

/** u01-locked 语义：V-19 error（最近一次加载被拒绝）+ 伪造的 roles.claude.nodes（含 local-win）。 */
function snapshot(patch: Partial<AliasSnapshot> = {}): AliasSnapshot {
  return {
    schemaVersion: '2.0',
    revision: 'rev-1',
    sourcePath: 'D:\\cfg\\model-aliases.json',
    sourceSha256: SHA,
    loadedAt: T,
    issues: [V19],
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
        aliases: ['opus', 'fable'],
        efforts: ['high', 'xhigh', 'max'],
        nodes: ['local-win', 'mac-1', 'mac-2'],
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
        efforts: [ev('low', 'live', 'local', 'gemini-4-hydrogen-low'), ev('medium', 'listed', null, 'gemini-4-hydrogen-medium')],
        notes: null,
      },
      {
        id: 'opus',
        display: 'Claude Opus 5.5',
        provider: 'anthropic',
        executable: 'claude',
        enabled: true,
        cliModel: 'claude-opus-5-5',
        efforts: [ev('high', 'live', 'mac-bridge@mac-1'), ev('xhigh', 'live', 'mac-bridge@mac-1'), ev('max', 'pending')],
        notes: null,
      },
      {
        id: 'fable',
        display: 'Claude Fable 5.2',
        provider: 'anthropic',
        executable: 'claude',
        enabled: true,
        cliModel: 'claude-fable-5-2',
        efforts: [ev('high', 'pending')],
        notes: null,
      },
    ],
    executables: [
      { id: 'agy', display: 'Antigravity CLI', enabled: true, localEnabled: true, localDisabledReason: null, bridgeAgent: null, supportsProviders: ['google'] },
      { id: 'codex', display: 'OpenAI Codex CLI', enabled: true, localEnabled: true, localDisabledReason: null, bridgeAgent: null, supportsProviders: ['openai'] },
      { id: 'claude', display: 'Claude Code CLI', enabled: true, localEnabled: false, localDisabledReason: 'U-01', bridgeAgent: 'claude', supportsProviders: ['anthropic'] },
    ],
    runners: [
      { id: 'local', display: 'LocalCliRunner（本机直调）', enabled: true },
      { id: 'mac-bridge', display: 'MacBridgeCliRunner-lite', enabled: true },
    ],
    nodes: [
      { id: 'local-win', display: 'Local Win', runner: 'local', enabled: true, providers: ['google', 'openai'], agents: [], bridgeNode: null },
      { id: 'mac-1', display: 'mac-1', runner: 'mac-bridge', enabled: true, providers: ['anthropic'], agents: ['claude'], bridgeNode: 'mac-1' },
      { id: 'mac-2', display: 'mac-2', runner: 'mac-bridge', enabled: false, providers: ['anthropic'], agents: [], bridgeNode: 'mac-2' },
    ],
    ...patch,
  };
}

/** 被动：全部成功（180 ms）；live：mac-bridge 失败（BRIDGE_UNAVAILABLE · 9,800 ms），本机 4,200 ms。 */
function probeResults(req: CliProbeReq): CliProbeResult[] {
  const ids = req.executables ?? ['agy', 'codex', 'mac-bridge'];
  return ids.map((id): CliProbeResult => {
    const failed = req.live && id === 'mac-bridge';
    return {
      executable: id,
      ok: !failed,
      live: req.live,
      version: `${id} 1.0`,
      resolvedPath: `D:\\bin\\${id}.exe`,
      programKind: 'exe',
      errorCode: failed ? 'BRIDGE_UNAVAILABLE' : null,
      detail: failed ? 'tasks create 超时（mock）' : '--version ok',
      durationMs: req.live ? (id === 'mac-bridge' ? 9800 : 4200) : 180,
      probedAt: T,
    };
  });
}

const ENV_REMOVED = ['ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'OPENAI_API_KEY'];

const BRIDGE_ARGS = [
  'D:\\sync-console\\bridge.mjs',
  'tasks',
  'create',
  '--project',
  '<bridgeProject>',
  '--agent',
  'claude',
  '--node',
  'mac-1',
  '--model',
  'claude-opus-5-5',
  '--effort',
  'xhigh',
  '--prompt-file',
  '<promptFile>',
  '--wait',
  '--json',
];

function previewFor(req: AliasesPreviewReq): Promise<CommandPreview> {
  if (req.effort === 'max') {
    return Promise.reject({ code: 'MODEL_UNVERIFIED', message: `${req.alias ?? ''}·max 尚未实测（pending），不可选`, retryable: false });
  }
  if (req.node === 'mac-1') {
    return Promise.resolve({
      program: 'node',
      resolvedPath: 'D:\\bin\\node.exe',
      args: BRIDGE_ARGS,
      promptDelivery: 'file-ref（--prompt-file）',
      envRemoved: ENV_REMOVED,
      envSetKeys: [],
      warnings: ['远端执行：消耗 mac-1 额度，首包较慢'],
    });
  }
  return Promise.resolve({
    program: 'agy',
    resolvedPath: 'D:\\bin\\agy.exe',
    args: ['--print', '--output-format', 'stream-json', '--model', 'gemini-4-hydrogen-low'],
    promptDelivery: 'stdin',
    envRemoved: ENV_REMOVED,
    envSetKeys: ['HTTPS_PROXY'],
    warnings: [],
  });
}

/* ── M2-FE-06 ·「隔离引用」（bridge_iso_gc / bridge_task_discard）夹具：字段形状 = src/ipc/bindings/IsoRefView.ts ── */

const ISO_PROJECT = 'p-iso';

function isoRef(patch: Partial<IsoRefView> & Pick<IsoRefView, 'refName'>): IsoRefView {
  return {
    projectId: ISO_PROJECT,
    spanId: null,
    baseSha: 'b'.repeat(40),
    currentSha: 'b'.repeat(40),
    state: 'released',
    origin: 'recorded',
    remoteTaskId: null,
    remoteState: null,
    reason: '',
    ...patch,
  };
}

/** 可安全回收：recorded + 已释放 + 远端终态（同时是唯一可 bridge_task_discard 的条目）。 */
const REF_DONE = isoRef({
  refName: 'refs/heads/bridge-iso/sp-done',
  spanId: 'sp-done',
  remoteTaskId: 'task-done',
  remoteState: 'succeeded',
  reason: 'span 终态 · 远端终态 · sha 未移动',
});
/** 保留：sha 被移动（永不删除）。 */
const REF_MOVED = isoRef({
  refName: 'refs/heads/bridge-iso/sp-moved',
  spanId: 'sp-moved',
  currentSha: 'c'.repeat(40),
  state: 'kept_moved',
  reason: '当前 sha 与 base sha 不一致',
});
/** 保留：远端结果不确定（远端仍在运行，可取消）。 */
const REF_UNSURE = isoRef({
  refName: 'refs/heads/bridge-iso/sp-unsure',
  spanId: 'sp-unsure',
  state: 'kept_uncertain',
  remoteTaskId: 'task-unsure',
  remoteState: 'running',
  reason: '远端任务尚未终态',
});
const LEGACY_A = isoRef({
  refName: 'refs/heads/bridge-iso/legacy-a',
  origin: 'legacy_inventory',
  state: 'kept_unknown',
  baseSha: 'd'.repeat(40),
  currentSha: 'd'.repeat(40),
  reason: 'M1 遗留，未登记',
});
const LEGACY_B = isoRef({
  refName: 'refs/heads/bridge-iso/legacy-b',
  origin: 'legacy_inventory',
  state: 'kept_unknown',
  baseSha: 'e'.repeat(40),
  currentSha: 'e'.repeat(40),
  reason: 'M1 遗留，未登记',
});
/** legacy 但盘点时没读到当前 sha：不能逐条确认（没有 CAS 旧值）。 */
const LEGACY_NOSHA = isoRef({
  refName: 'refs/heads/bridge-iso/legacy-c',
  origin: 'legacy_inventory',
  state: 'kept_unknown',
  currentSha: null,
  reason: 'rev-parse 失败',
});

const ISO_DRY_REPORT: BridgeIsoGcReport = {
  scannedProjects: 2,
  deleted: [REF_DONE],
  kept: [REF_MOVED, REF_UNSURE],
  legacy: [LEGACY_A, LEGACY_B, LEGACY_NOSHA],
  errors: [],
};

const ISO_EXEC_REPORT: BridgeIsoGcReport = {
  scannedProjects: 2,
  deleted: [{ ...REF_DONE, state: 'gc_deleted' }],
  kept: [REF_MOVED, REF_UNSURE],
  legacy: [LEGACY_B, LEGACY_NOSHA],
  errors: [],
};

const DISCARD_REPORT: BridgeTaskDiscardReport = { discarded: ['task-done'], skipped: [], errors: [] };

/** remote_iso_gc 的内层 req（外层 transportId 恒为活跃远端通道 mac-bridge）。 */
function isoCalls(): BridgeIsoGcReq[] {
  return hub.ipc.remoteIsoGc.mock.calls.map((call) => {
    const arg = call[0] as { transportId: string; req: BridgeIsoGcReq };
    expect(arg.transportId).toBe('mac-bridge');
    return arg.req;
  });
}

/** 以 `?nodesTab=iso` 打开模态并等「隔离引用」页（React.lazy 独立 chunk）完成首次 dry-run 盘点。 */
async function openIsoTab(): Promise<HTMLElement> {
  window.history.replaceState(null, '', '/?nodesTab=iso');
  const dialog = openModal();
  await within(dialog).findByText(/上次盘点 .* 扫描 2 个项目/, undefined, { timeout: 5000 });
  return dialog;
}

function isoGroup(dialog: HTMLElement, group: 'deleted' | 'kept' | 'legacy' | 'discard'): HTMLElement {
  const el = dialog.querySelector<HTMLElement>(`[data-iso-group="${group}"]`);
  if (!el) throw new Error(`隔离引用分组 ${group} 未渲染`);
  return el;
}

function isoRow(container: HTMLElement, refName: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`tr[data-ref="${refName}"]`);
  if (!el) throw new Error(`隔离引用行 ${refName} 未渲染`);
  return el;
}

const SHELL: ShellContextValue = {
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

const TRIGGER_NAME = '外部触发按钮';

function Harness() {
  const openModal = useUiStore((state) => state.openModal);
  return (
    <ShellContext.Provider value={SHELL}>
      <button type="button" onClick={() => openModal('nodes')}>
        {TRIGGER_NAME}
      </button>
      <NodesModalSlot />
    </ShellContext.Provider>
  );
}

/** 聚焦并点击外部触发按钮打开模态（与 TopBar / CLI 胶囊相同的 ui.modal 状态位）。 */
function openModal(): HTMLElement {
  render(<Harness />);
  const trigger = screen.getByRole('button', { name: TRIGGER_NAME });
  trigger.focus();
  fireEvent.click(trigger);
  return screen.getByRole('dialog');
}

/** 等 cli_status 与别名快照都读取完成（live 按钮文案依赖 cli_status，锁状态条依赖快照）。 */
async function waitForPoolData(): Promise<HTMLElement> {
  await screen.findByText(/当前策略已禁用本机 Claude/);
  return screen.findByRole('button', { name: '仅本机（agy / codex）' });
}

function probeCalls(): CliProbeReq[] {
  return hub.ipc.cliProbe.mock.calls.map((call) => call[0] as CliProbeReq);
}

beforeEach(() => {
  for (const fn of Object.values(hub.ipc)) fn.mockReset();
  hub.ipc.cliStatus.mockImplementation(() => Promise.resolve(CLI));
  hub.ipc.nodeStatus.mockImplementation(() => Promise.resolve(NODES));
  hub.ipc.cliProbe.mockImplementation((req: CliProbeReq) => Promise.resolve(probeResults(req)));
  hub.ipc.aliasesSnapshot.mockImplementation(() => Promise.resolve(snapshot()));
  hub.ipc.aliasesReload.mockImplementation(() => Promise.resolve(snapshot({ revision: 'rev-2', issues: [V10] })));
  hub.ipc.aliasesPreview.mockImplementation((req: AliasesPreviewReq) => previewFor(req));
  hub.ipc.remoteIsoGc.mockImplementation(({ req }: { transportId: string; req: BridgeIsoGcReq }) =>
    Promise.resolve(req.dryRun ? ISO_DRY_REPORT : ISO_EXEC_REPORT),
  );
  hub.ipc.remoteTaskDiscard.mockImplementation(() => Promise.resolve(DISCARD_REPORT));
  hub.ipc.remoteTaskCancel.mockImplementation(() => Promise.resolve(undefined));
  // V1.1：既有用例按「严格隔离」策略运行（与 V1.0 老配置迁移后的行为一致：本机 Claude 锁定）
  hub.ipc.policyGet.mockImplementation(() =>
    Promise.resolve({ id: 'strict', active: true, rules: { allowLocalAnthropic: false }, passthroughAllowlist: {}, updatedAt: T }),
  );
  hub.ipc.driverList.mockImplementation(() => Promise.resolve([]));
  hub.handlers.clear();
  window.history.replaceState(null, '', '/');
  resetPolicyStore();
  resetCustomDriversStore();
  resetNodesNavStore();
  resetUiStore();
  // 既有用例覆盖完整的运维与底层字段：在开发者模式下运行（非开发者模式的 L2 折叠见文件末尾的专门用例）
  useUiStore.setState({ developerMode: true });
  resetCliStatusStore();
  resetAliasesStore();
  resetProbeStore();
});

afterEach(() => {
  cleanup();
});

/* ───────────────────────── 对话框与页签无障碍 ───────────────────────── */

describe('NodesModal · 对话框与双页签无障碍（FA-07）', () => {
  it('dialog + aria-modal；tablist ←/→ 循环、Home / End、roving tabindex；Tab 循环；Esc 关闭并还焦', async () => {
    const dialog = openModal();
    const trigger = screen.getByRole('button', { name: TRIGGER_NAME });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    const close = within(dialog).getByRole('button', { name: '关闭设备与模型（Esc）' });
    expect(document.activeElement).toBe(close);

    const tablist = within(dialog).getByRole('tablist', { name: '设备与模型视图' });
    // V1.1：第 3 个常驻页签「安全策略」；「隔离引用」仍在末尾（V1.1 M0：只在开发者模式下可见；页签不再带英文副标）
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs).toHaveLength(4);
    const [pool, aliases, policy, iso] = tabs;
    expect(tabs.map((tab) => tab.textContent)).toEqual(['设备状态', '模型映射', '安全策略', '隔离引用']);
    expect(dialog.querySelector('.np-tab-sub')).toBeNull();
    expect(pool.textContent).toContain('设备状态');
    expect(aliases.textContent).toContain('模型映射');
    expect(policy.textContent).toContain('安全策略');
    expect(iso.textContent).toContain('隔离引用');
    expect(pool.getAttribute('aria-selected')).toBe('true');
    expect(aliases.getAttribute('aria-selected')).toBe('false');
    expect(policy.getAttribute('aria-selected')).toBe('false');
    expect(iso.getAttribute('aria-selected')).toBe('false');
    expect([pool.tabIndex, aliases.tabIndex, policy.tabIndex, iso.tabIndex]).toEqual([0, -1, -1, -1]);
    expect(within(dialog).getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(pool.id);
    expect(pool.getAttribute('aria-controls')).toBe(within(dialog).getByRole('tabpanel').id);

    pool.focus();
    fireEvent.keyDown(pool, { key: 'ArrowRight' });
    expect(aliases.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(aliases);
    expect([pool.tabIndex, aliases.tabIndex, policy.tabIndex, iso.tabIndex]).toEqual([-1, 0, -1, -1]);
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    expect(within(dialog).getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(aliases.id);
    await within(dialog).findByText('rev-1');

    fireEvent.keyDown(aliases, { key: 'ArrowRight' });
    expect(policy.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(policy);
    expect([pool.tabIndex, aliases.tabIndex, policy.tabIndex, iso.tabIndex]).toEqual([-1, -1, 0, -1]);
    expect(within(dialog).getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(policy.id);

    fireEvent.keyDown(policy, { key: 'ArrowRight' });
    expect(iso.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(iso);
    expect([pool.tabIndex, aliases.tabIndex, policy.tabIndex, iso.tabIndex]).toEqual([-1, -1, -1, 0]);
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    expect(within(dialog).getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(iso.id);

    fireEvent.keyDown(iso, { key: 'ArrowRight' }); // 末尾 → 回到首个
    expect(pool.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(pool);
    fireEvent.keyDown(pool, { key: 'ArrowLeft' }); // 首个 → 末尾
    expect(iso.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(iso, { key: 'Home' });
    expect(pool.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(pool, { key: 'End' });
    expect(iso.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(pool);
    expect(pool.getAttribute('aria-selected')).toBe('true');

    // Tab 焦点循环：首个（关闭按钮）Shift+Tab → 末个（完成）；末个 Tab → 首个
    close.focus();
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    const done = within(dialog).getByRole('button', { name: '完成' });
    expect(document.activeElement).toBe(done);
    fireEvent.keyDown(done, { key: 'Tab' });
    expect(document.activeElement).toBe(close);

    // Esc：关闭模态，焦点回到触发按钮
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useUiStore.getState().modal).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();
  });

  it('订阅 cli:status / node:status / aliases:reloaded；?nodesTab=aliases 直接打开「模型映射」页', async () => {
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = openModal();
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    expect(within(dialog).getByRole('tab', { selected: true }).textContent).toContain('模型映射');
    await within(dialog).findByText('rev-1');
    expect([...hub.handlers.keys()].sort()).toEqual(['aliases:reloaded', 'cli:status', 'node:status']);

    // cli:status 事件整表替换（与侧栏 CLI 胶囊共享 store）
    fireEvent.click(within(dialog).getByRole('tab', { name: /^设备状态/ }));
    await screen.findByRole('table', { name: '本机 CLI 执行器' });
    act(() => {
      hub.handlers.get('cli:status')?.(CLI.map((item) => (item.executable === 'agy' ? { ...item, runningSpans: 2 } : item)));
    });
    const agy = document.querySelector('tr[data-executable="agy"]') as HTMLElement;
    expect(within(agy).getByText('运行 2')).toBeTruthy();
  });
});

/* ───────────────────────── 算力池 ───────────────────────── */

describe('NodesModal ·「算力池」页', () => {
  it('U-01 锁状态条（只读开关）+ 本机 CLI 执行器表（claude 锁标「已禁用 · U-01」、无启用入口）+ mac-bridge 传输行 + 节点表', async () => {
    const dialog = openModal();
    await waitForPoolData();

    // U-01 锁状态条：allowLocalAnthropic = false，只读开关（禁用、未勾选）
    const strip = dialog.querySelector('[data-allow-local-anthropic]') as HTMLElement;
    expect(strip.getAttribute('data-allow-local-anthropic')).toBe('false');
    const toggle = within(dialog).getByRole('switch', {
      name: '本机运行 Claude 开关（策略只读锁定）',
    }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(true);
    expect(within(dialog).getByText(/当前策略已禁用本机 Claude/)).toBeTruthy();

    // 本机 CLI 执行器表：mac-bridge 不在此表（单列为传输行）
    const exec = within(dialog).getByRole('table', { name: '本机 CLI 执行器' });
    const rows = within(exec).getAllByRole('row').slice(1);
    expect(rows.map((row) => row.getAttribute('data-executable'))).toEqual(['agy', 'codex', 'claude']);

    const agy = exec.querySelector('tr[data-executable="agy"]') as HTMLElement;
    expect(within(agy).getByText('D:\\bin\\agy.exe')).toBeTruthy();
    expect(within(agy).getByText('exe')).toBeTruthy();
    expect(within(agy).getByText('agy 1.2.3')).toBeTruthy();
    expect(within(agy).getByText('已配置')).toBeTruthy();
    expect(within(agy).getByText('就绪')).toBeTruthy();
    const keys = within(agy).getByRole('list', { name: 'agy 已屏蔽的 Key 变量名' });
    expect(within(keys).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['GEMINI_API_KEY']);
    expect(agy.textContent).not.toContain('='); // 只有变量名，没有任何值

    const codex = exec.querySelector('tr[data-executable="codex"]') as HTMLElement;
    expect(within(codex).getByText('cmd')).toBeTruthy();
    expect(within(codex).getByText('不适用')).toBeTruthy();

    const claude = exec.querySelector('tr[data-executable="claude"]') as HTMLElement;
    expect(claude.getAttribute('data-locked')).toBe('true');
    expect(within(claude).getByText('已禁用 · U-01')).toBeTruthy();
    expect(claude.querySelector('[aria-label="U-01 锁定"]')).not.toBeNull();
    expect(within(claude).queryAllByRole('button')).toHaveLength(0);
    expect(within(claude).queryAllByRole('switch')).toHaveLength(0);
    await waitFor(() => expect(within(claude).getByText(/本机不提供启用入口/)).toBeTruthy());

    // 远端桥接传输行（V1.2 中立文案）：node 解析路径 / 版本 / scriptPath / doctor / 远端通道配置
    const bridge = within(dialog).getByLabelText('远端桥接传输行');
    expect(within(bridge).getByText('D:\\bin\\node.exe')).toBeTruthy();
    expect(within(bridge).getByText('node v24.18.0')).toBeTruthy();
    expect(within(bridge).getByText('D:\\sync-console\\bridge.mjs')).toBeTruthy();
    expect(within(bridge).getByText('doctor --json：ok')).toBeTruthy();
    expect(bridge.textContent).toContain('已启用');
    expect(bridge.textContent).toContain('1/1 在线');

    // 节点表：online = null →「未记录」；agents / providers / 明细
    const nodeTable = within(dialog).getByRole('table', { name: '算力节点列表' });
    const mac1 = nodeTable.querySelector('tr[data-node="mac-1"]') as HTMLElement;
    expect(mac1.querySelector('.node-state')?.textContent).toBe('在线');
    expect(within(mac1).getByRole('list', { name: 'mac-1 agents' }).textContent).toBe('claude');
    expect(within(mac1).getByRole('list', { name: 'mac-1 providers' }).textContent).toBe('anthropic');
    const mac2 = nodeTable.querySelector('tr[data-node="mac-2"]') as HTMLElement;
    expect(mac2.querySelector('.node-state')?.textContent).toBe('未记录');
    expect(within(mac2).getByText('未启用')).toBeTruthy();
    expect(within(mac2).getByText('M3 启用')).toBeTruthy();

    // 打开算力池不发起任何探测
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();
  });

  it('免费体检：直接调用 cli_probe({ live: false })，无二次确认；展示每条结果与耗时，并重读 cli_status', async () => {
    openModal();
    await waitForPoolData();
    expect(hub.ipc.cliStatus).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '免费体检' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(hub.ipc.cliProbe).toHaveBeenCalledTimes(1);
    expect(hub.ipc.cliProbe).toHaveBeenCalledWith({ live: false });

    const results = await screen.findByRole('table', { name: 'cli_probe 探测结果' });
    const rows = within(results).getAllByRole('row').slice(1);
    expect(rows.map((row) => row.getAttribute('data-probe'))).toEqual(['agy', 'codex', 'mac-bridge']);
    expect(within(results).getAllByText('成功')).toHaveLength(3);
    expect(within(results).getAllByText('180 ms')).toHaveLength(3);
    expect(screen.getByText('免费 · 不消耗额度')).toBeTruthy();
    expect(screen.getByText(/上次免费体检/)).toBeTruthy();
    await waitFor(() => expect(hub.ipc.cliStatus).toHaveBeenCalledTimes(2));
    expect(probeCalls().every((req) => req.live === false)).toBe(true);
  });

  it('实测连通：点击只展开二次确认（提示消耗额度）；取消 / Esc 只收起确认面板，绝不调用 cli_probe({ live: true })', async () => {
    const dialog = openModal();
    const local = await waitForPoolData();

    fireEvent.click(local);
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认实测连通 · 仅本机' });
    expect(local.getAttribute('aria-expanded')).toBe('true');
    expect(within(confirm).getByText(LIVE_PROBE_WARNING)).toBeTruthy();
    expect(LIVE_PROBE_WARNING).toBe('实测连通会真实调用模型，消耗模型或 Mac 额度；建议先用免费体检');
    expect(within(dialog).getByRole('group', { name: '实测连通（消耗额度，需二次确认）' })).toBeTruthy();
    const scope = within(confirm).getByRole('list', { name: '将探测的 executables' });
    expect(within(scope).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['agy', 'codex']);
    expect(within(confirm).getByText(/不在范围：本机 claude/)).toBeTruthy();
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();

    // 安全缺省：焦点落在「取消」；取消后焦点回到触发按钮
    const cancel = within(confirm).getByRole('button', { name: '取消' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(local);

    // 远端：同样必须二次确认；Esc 只收起确认面板，不关闭模态
    const remote = within(dialog).getByRole('button', { name: '含远端 Mac（消耗 Mac 额度）' });
    fireEvent.click(remote);
    const remoteConfirm = within(dialog).getByRole('alertdialog', { name: '确认实测连通 · 含远端 Mac' });
    expect(within(remoteConfirm).getByText(LIVE_PROBE_WARNING)).toBeTruthy();
    const remoteScope = within(remoteConfirm).getByRole('list', { name: '将探测的 executables' });
    expect(within(remoteScope).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'agy',
      'codex',
      'mac-bridge',
    ]);
    fireEvent.keyDown(within(remoteConfirm).getByRole('button', { name: '取消' }), { key: 'Escape' });
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(useUiStore.getState().modal).toBe('nodes');

    // 再次点击同一触发按钮 = 收起
    fireEvent.click(local);
    fireEvent.click(local);
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();
  });

  it('确认后才调用 cli_probe({ live: true, executables })：仅本机 = agy / codex；含远端 = + mac-bridge；永不含 claude', async () => {
    const dialog = openModal();
    const local = await waitForPoolData();

    fireEvent.click(local);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认实测连通（消耗模型额度）' }));
    expect(hub.ipc.cliProbe).toHaveBeenCalledTimes(1);
    expect(hub.ipc.cliProbe).toHaveBeenLastCalledWith({ live: true, executables: ['agy', 'codex'] });
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    await screen.findByText(/上次实测连通 · 仅本机/);

    fireEvent.click(within(dialog).getByRole('button', { name: '含远端 Mac（消耗 Mac 额度）' }));
    expect(hub.ipc.cliProbe).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认实测连通（消耗 Mac 额度）' }));
    expect(hub.ipc.cliProbe).toHaveBeenCalledTimes(2);
    expect(hub.ipc.cliProbe).toHaveBeenLastCalledWith({ live: true, executables: ['agy', 'codex', 'mac-bridge'] });

    await waitFor(() => expect(document.querySelector('tr[data-probe="mac-bridge"]')).not.toBeNull());
    const bridgeRow = document.querySelector('tr[data-probe="mac-bridge"]') as HTMLElement;
    expect(within(bridgeRow).getByText('失败')).toBeTruthy();
    expect(within(bridgeRow).getByText('BRIDGE_UNAVAILABLE')).toBeTruthy();
    expect(within(bridgeRow).getByText('9,800 ms')).toBeTruthy();
    expect(within(bridgeRow).getByText('tasks create 超时（mock）')).toBeTruthy();
    expect(within(bridgeRow).getByText('live')).toBeTruthy();
    const agyRow = document.querySelector('tr[data-probe="agy"]') as HTMLElement;
    expect(within(agyRow).getByText('成功')).toBeTruthy();
    expect(within(agyRow).getByText('4,200 ms')).toBeTruthy();
    expect(screen.getByText('实测 · 已消耗额度')).toBeTruthy();
    expect(screen.getByText(/上次实测连通 · 含远端 Mac/)).toBeTruthy();

    for (const req of probeCalls()) {
      expect(req.live).toBe(true);
      expect(Array.isArray(req.executables)).toBe(true);
      expect(req.executables).not.toContain('claude');
    }
  });

  it('?nodesConfirm=remote（截图用）：打开即展开远端二次确认，但不发起任何探测；Esc 依次收起确认、关闭模态并还焦', async () => {
    window.history.replaceState(null, '', '/?nodesConfirm=remote');
    const dialog = openModal();
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认实测连通 · 含远端 Mac' });
    expect(within(confirm).getByText(LIVE_PROBE_WARNING)).toBeTruthy();
    await waitFor(() =>
      expect(
        within(within(confirm).getByRole('list', { name: '将探测的 executables' }))
          .getAllByRole('listitem')
          .map((item) => item.textContent),
      ).toEqual(['agy', 'codex', 'mac-bridge']),
    );
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();

    fireEvent.keyDown(within(confirm).getByRole('button', { name: '取消' }), { key: 'Escape' });
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(useUiStore.getState().modal).toBe('nodes');

    fireEvent.keyDown(within(dialog).getByRole('button', { name: '关闭设备与模型（Esc）' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: TRIGGER_NAME }));
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();
  });
});

/* ───────────────────────── 模型映射 ───────────────────────── */

describe('NodesModal ·「模型映射」页', () => {
  it('热加载元数据 + issues（V-19 error）+ 角色 × 别名 × effort 矩阵；aliases_reload 与 aliases:reloaded 合并', async () => {
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = openModal();
    await within(dialog).findByText('rev-1');

    const meta = within(dialog).getByLabelText('别名快照元数据');
    expect(within(meta).getByText('2.0')).toBeTruthy();
    expect(within(meta).getByText('D:\\cfg\\model-aliases.json')).toBeTruthy();
    expect(within(meta).getByText(SHA)).toBeTruthy();
    expect(within(meta).getByText('禁用 · 策略只读')).toBeTruthy();
    const envStrip = within(meta).getByRole('list', { name: '环境变量过滤模式与变量名' });
    expect(within(envStrip).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '*_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
    ]);

    // issues：规则号 · 级别 · JSON 路径 · 信息；error → 整体拒绝提示
    const issues = within(dialog).getByRole('table', { name: '校验问题列表' });
    const v19 = issues.querySelector('tr[data-rule="V-19"]') as HTMLElement;
    expect(v19.getAttribute('data-level')).toBe('error');
    expect(within(v19).getByText('V-19')).toBeTruthy();
    expect(within(v19).getByText('error')).toBeTruthy();
    expect(within(v19).getByText('roles.claude.nodes')).toBeTruthy();
    expect(within(v19).getByText(/违反 U-01/)).toBeTruthy();
    expect(within(dialog).getByText(/存在 error 级问题/)).toBeTruthy();

    // 矩阵：claude 默认路由走 mac-1（mac-bridge）；各档 cliModel / verified / 证据；缺档「不支持」
    const claude = dialog.querySelector('[data-role="claude"]') as HTMLElement;
    expect(claude.querySelector('[data-field="route"]')?.textContent).toBe('opus · xhigh @ mac-1（mac-bridge）');
    expect(within(claude).getByText('远端 · via mac-bridge')).toBeTruthy();
    const opus = claude.querySelector('tr[data-alias="opus"]') as HTMLElement;
    expect(within(opus).getAllByText('claude-opus-5-5')).toHaveLength(3);
    expect(within(opus).getAllByText('live')).toHaveLength(2);
    expect(within(opus).getAllByText('pending')).toHaveLength(1);
    expect(within(opus).getAllByText('mac-bridge@mac-1 · 2026-11-25T03:00:00Z')).toHaveLength(2);
    expect(within(opus).getByText('默认')).toBeTruthy();
    const fable = claude.querySelector('tr[data-alias="fable"]') as HTMLElement;
    expect(within(fable).getAllByText('不支持')).toHaveLength(2);
    const controller = dialog.querySelector('[data-role="controller"]') as HTMLElement;
    expect(controller.querySelector('[data-field="route"]')?.textContent).toBe('hydrogen · low @ local-win（local）');
    expect(within(controller.querySelector('tr[data-alias="hydrogen"]') as HTMLElement).getByText('listed')).toBeTruthy();

    // 立即重载（aliases_reload）
    fireEvent.click(within(dialog).getByRole('button', { name: '重新加载配置' }));
    expect(hub.ipc.aliasesReload).toHaveBeenCalledTimes(1);
    await within(dialog).findByText('rev-2');
    expect(within(dialog).getByText(/手动重载 · 通过 · revision rev-2/)).toBeTruthy();
    let table = within(dialog).getByRole('table', { name: '校验问题列表' });
    expect(table.querySelector('tr[data-rule="V-10"]')?.getAttribute('data-level')).toBe('warning');
    expect(table.querySelector('tr[data-rule="V-19"]')).toBeNull();
    expect(within(dialog).queryByText(/存在 error 级问题/)).toBeNull();

    // aliases:reloaded（ok = false）：保留快照，只替换问题列表，不重新读取
    act(() => {
      hub.handlers.get('aliases:reloaded')?.({ ok: false, revision: 'rev-2', issues: [V20] });
    });
    table = within(dialog).getByRole('table', { name: '校验问题列表' });
    expect(table.querySelector('tr[data-rule="V-20"]')?.getAttribute('data-level')).toBe('error');
    expect(within(dialog).getByText(/热加载事件 · 被拒绝/)).toBeTruthy();
    expect(within(dialog).getByText(/存在 error 级问题/)).toBeTruthy();
    expect(within(dialog).getByText('rev-2')).toBeTruthy();
    expect(hub.ipc.aliasesSnapshot).toHaveBeenCalledTimes(1);
  });

  it('aliases_preview：默认路由预览；切到 claude → node + 完整 CLI 参数（占位符）、envRemoved 仅变量名、warnings；节点不含本机；pending → MODEL_UNVERIFIED', async () => {
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = openModal();
    await within(dialog).findByText('rev-1');

    await waitFor(() =>
      expect(hub.ipc.aliasesPreview).toHaveBeenCalledWith({
        role: 'controller',
        alias: 'hydrogen',
        effort: 'low',
        node: 'local-win',
      }),
    );
    await waitFor(() =>
      expect(within(dialog).getByLabelText('完整命令行').textContent).toBe(
        'agy --print --output-format stream-json --model gemini-4-hydrogen-low',
      ),
    );
    expect(within(within(dialog).getByRole('list', { name: 'envSetKeys 变量名' })).getByText('HTTPS_PROXY')).toBeTruthy();

    fireEvent.change(within(dialog).getByRole('combobox', { name: '角色（role）' }), { target: { value: 'claude' } });
    await waitFor(() =>
      expect(hub.ipc.aliasesPreview).toHaveBeenLastCalledWith({
        role: 'claude',
        alias: 'opus',
        effort: 'xhigh',
        node: 'mac-1',
      }),
    );

    // U-01：即使快照把 local-win 加回 roles.claude.nodes，节点选项也不出现本机；未启用节点不可选
    const nodeSelect = within(dialog).getByRole('combobox', { name: '节点（node）' });
    const nodeOptions = within(nodeSelect).getAllByRole('option') as HTMLOptionElement[];
    expect(nodeOptions.map((option) => [option.value, option.disabled])).toEqual([
      ['mac-1', false],
      ['mac-2', true],
    ]);
    const effortSelect = within(dialog).getByRole('combobox', { name: 'Effort（effort）' });
    expect((within(effortSelect).getAllByRole('option') as HTMLOptionElement[]).map((option) => option.textContent)).toEqual([
      'high · live',
      'xhigh · live',
      'max · pending',
    ]);

    await waitFor(() =>
      expect(within(dialog).getByLabelText('完整命令行').textContent).toBe(
        'node D:\\sync-console\\bridge.mjs tasks create --project <bridgeProject> --agent claude --node mac-1 --model claude-opus-5-5 --effort xhigh --prompt-file <promptFile> --wait --json',
      ),
    );
    const args = within(dialog).getByRole('list', { name: 'args 逐项' });
    expect(within(args).getAllByRole('listitem')).toHaveLength(BRIDGE_ARGS.length);
    expect(
      Array.from(args.querySelectorAll('li[data-placeholder="true"]')).map((item) => item.querySelector('code')?.textContent),
    ).toEqual(['<bridgeProject>', '<promptFile>']);
    expect(within(dialog).getByText('file-ref（--prompt-file）')).toBeTruthy();
    expect(within(dialog).getByText('D:\\bin\\node.exe')).toBeTruthy();
    const removed = within(dialog).getByRole('list', { name: 'envRemoved 变量名' });
    expect(within(removed).getAllByRole('listitem').map((item) => item.textContent)).toEqual(ENV_REMOVED);
    expect(removed.textContent).not.toContain('=');
    expect(within(within(dialog).getByRole('list', { name: 'warnings' })).getByText(/远端执行：消耗 mac-1 额度/)).toBeTruthy();
    expect(args.textContent).not.toContain('--confirm');

    // pending 档：解析器拒绝（MODEL_UNVERIFIED），以错误码展示，不降级、不改写选择
    fireEvent.change(effortSelect, { target: { value: 'max' } });
    await within(dialog).findByText('MODEL_UNVERIFIED');
    expect(hub.ipc.aliasesPreview).toHaveBeenLastCalledWith({ role: 'claude', alias: 'opus', effort: 'max', node: 'mac-1' });
    expect((effortSelect as HTMLSelectElement).value).toBe('max');
  });
});

/* ───────────────────────── 隔离引用（M2-FE-06 · N4） ───────────────────────── */

describe('NodesModal ·「隔离引用」页（bridge_iso_gc · bridge_task_discard · N4）', () => {
  it('?nodesTab=iso|isolation|gc 定位；打开即 dry-run 盘点一次（只读），按状态与来源分组展示', async () => {
    expect(NODES_TABS.map((spec) => spec.id)).toEqual(['pool', 'aliases', 'policy', 'iso']);
    for (const raw of ['iso', 'isolation', 'GC', ' refs ']) expect(parseNodesTab(raw)).toBe('iso');
    expect(parseNodesTab('pool')).toBe('pool');
    expect(parseNodesTab('aliases')).toBe('aliases');
    expect(parseNodesTab('policy')).toBe('policy');
    expect(parseNodesTab('unknown')).toBeNull();

    const dialog = await openIsoTab();
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    expect(within(dialog).getByRole('tab', { selected: true }).textContent).toContain('隔离引用');
    expect(isoCalls()).toEqual([{ dryRun: true }]);
    expect(within(dialog).getByText(/可回收 1 · 保留 2 · 历史遗留 3/)).toBeTruthy();

    // 可安全回收：recorded · 已释放（契约不支持逐条挑选，因此没有逐条勾选框）
    const deleted = isoGroup(dialog, 'deleted');
    expect(within(deleted).getByRole('heading', { name: /可安全回收（预演 · 尚未删除）/ })).toBeTruthy();
    const done = isoRow(deleted, REF_DONE.refName);
    expect([done.getAttribute('data-state'), done.getAttribute('data-origin')]).toEqual(['released', 'recorded']);
    expect(within(done).getByText(ISO_STATE_LABEL.released)).toBeTruthy();
    expect(within(done).getByText(ISO_ORIGIN_LABEL.recorded)).toBeTruthy();
    expect(within(deleted).queryAllByRole('checkbox')).toHaveLength(0);

    // 保留：sha 被移动（永不删除）/ 远端结果不确定（提供带二次确认的取消入口）
    const kept = isoGroup(dialog, 'kept');
    const moved = isoRow(kept, REF_MOVED.refName);
    expect(moved.getAttribute('data-state')).toBe('kept_moved');
    expect(within(moved).getByText(ISO_STATE_LABEL.kept_moved)).toBeTruthy();
    expect(moved.querySelector('[data-sha-moved="true"]')?.textContent).toBe('c'.repeat(10));
    const unsure = isoRow(kept, REF_UNSURE.refName);
    expect(unsure.getAttribute('data-state')).toBe('kept_uncertain');
    expect(within(unsure).getByText(ISO_STATE_LABEL.kept_uncertain)).toBeTruthy();
    expect(within(unsure).getByRole('button', { name: '取消远端任务…' })).toBeTruthy();
    expect(within(kept).queryAllByRole('checkbox')).toHaveLength(0);

    // M1 遗留：legacy_inventory，默认全部未勾选；盘点时没读到当前 sha 的条目不能确认
    const legacy = isoGroup(dialog, 'legacy');
    const rows = within(legacy).getAllByRole('row').slice(1);
    expect(rows.map((row) => row.getAttribute('data-origin'))).toEqual([
      'legacy_inventory',
      'legacy_inventory',
      'legacy_inventory',
    ]);
    expect(within(legacy).getAllByText(ISO_ORIGIN_LABEL.legacy_inventory)).toHaveLength(3);
    const boxes = within(legacy).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([
      [false, false],
      [false, false],
      [false, true],
    ]);
    const nosha = isoRow(legacy, LEGACY_NOSHA.refName);
    expect(within(nosha).getByText('未读取到当前 sha，不能确认')).toBeTruthy();
    expect(within(nosha).getByText('未读取')).toBeTruthy();

    // 只读盘点不触发任何删除 / 远端写操作；V1.2 起不再直接调用 bridge_* 迁移命令
    expect(hub.ipc.remoteTaskDiscard).not.toHaveBeenCalled();
    expect(hub.ipc.remoteTaskCancel).not.toHaveBeenCalled();
    expect(hub.ipc.bridgeIsoGc).not.toHaveBeenCalled();
    expect(hub.ipc.bridgeTaskDiscard).not.toHaveBeenCalled();
    expect(hub.ipc.bridgeTaskCancel).not.toHaveBeenCalled();
  });

  it('执行清理：必须勾选「我已核对」并经二次确认（Esc 只收起面板）；未逐条确认的 M1 遗留引用绝不提交', async () => {
    const dialog = await openIsoTab();
    const exec = within(dialog).getByRole('button', { name: '执行清理…' }) as HTMLButtonElement;
    expect(exec.disabled).toBe(true); // 尚未核对
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /我已核对上述 1 个可安全回收引用/ }));
    expect(exec.disabled).toBe(false);
    expect(within(dialog).getByText('将提交：可安全回收 1 个 · 已逐条确认的历史遗留 0 个')).toBeTruthy();

    fireEvent.click(exec);
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认执行隔离引用清理' });
    expect(within(confirm).getByText(ISO_EXECUTE_WARNING)).toBeTruthy();
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: '取消' })); // 安全缺省
    const chips = within(confirm).getByRole('list', { name: '将提交删除的引用' });
    expect(within(chips).getAllByRole('listitem').map((item) => item.textContent)).toEqual([REF_DONE.refName]);
    expect(isoCalls()).toEqual([{ dryRun: true }]); // 展开确认面板不发起任何删除

    // Esc：只收起确认面板，不关闭模态，不提交
    fireEvent.keyDown(within(confirm).getByRole('button', { name: '取消' }), { key: 'Escape' });
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(useUiStore.getState().modal).toBe('nodes');
    expect(isoCalls()).toEqual([{ dryRun: true }]);

    fireEvent.click(exec);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认执行清理（CAS 删除）' }));
    await waitFor(() => expect(isoCalls()).toHaveLength(2));
    expect(isoCalls()[1]).toEqual({ dryRun: false });
    expect('confirmLegacy' in isoCalls()[1]).toBe(false);

    await within(dialog).findByText(/清理完成 .* 扫描 2 个项目/);
    const deleted = isoGroup(dialog, 'deleted');
    expect(within(deleted).getByRole('heading', { name: /本次已回收/ })).toBeTruthy();
    expect(isoRow(deleted, REF_DONE.refName).getAttribute('data-state')).toBe('gc_deleted');
    // 执行结果不可再次提交：必须重新盘点并重新确认
    expect(dialog.querySelector('[data-iso-exec]')).toBeNull();
    expect(within(isoGroup(dialog, 'legacy')).queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('N4：只有逐条勾选的 M1 遗留引用才以 { projectId, refName, observedSha } 写入 confirmLegacy；重新盘点清空全部确认', async () => {
    const dialog = await openIsoTab();
    const legacyBox = (ref: IsoRefView): HTMLInputElement =>
      within(isoGroup(dialog, 'legacy')).getByRole('checkbox', {
        name: `确认删除历史遗留引用 ${ref.refName}`,
      }) as HTMLInputElement;

    // 没读到 sha 的条目：禁用，点击无效
    expect(legacyBox(LEGACY_NOSHA).disabled).toBe(true);
    fireEvent.click(legacyBox(LEGACY_NOSHA));
    expect(legacyBox(LEGACY_NOSHA).checked).toBe(false);

    // 勾选后重新盘点：确认只对当次盘点结果有效，全部清空
    fireEvent.click(legacyBox(LEGACY_A));
    fireEvent.click(legacyBox(LEGACY_B));
    expect([legacyBox(LEGACY_A).checked, legacyBox(LEGACY_B).checked]).toEqual([true, true]);
    fireEvent.click(within(dialog).getByRole('button', { name: /重新盘点（只读）/ }));
    await waitFor(() => expect(isoCalls()).toEqual([{ dryRun: true }, { dryRun: true }]));
    await waitFor(() => {
      const again = within(isoGroup(dialog, 'legacy')).getAllByRole('checkbox') as HTMLInputElement[];
      expect(again.map((box) => box.checked)).toEqual([false, false, false]);
      expect(again.map((box) => box.disabled)).toEqual([false, false, true]);
    });

    // 只确认 legacy-a：legacy-b / legacy-c 不提交；可回收集合仍需「我已核对」
    fireEvent.click(legacyBox(LEGACY_A));
    expect(within(dialog).getByText('将提交：可安全回收 1 个 · 已逐条确认的历史遗留 1 个')).toBeTruthy();
    const exec = within(dialog).getByRole('button', { name: '执行清理…' }) as HTMLButtonElement;
    expect(exec.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /我已核对上述 1 个可安全回收引用/ }));
    fireEvent.click(exec);
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认执行隔离引用清理' });
    expect(
      within(within(confirm).getByRole('list', { name: '将提交删除的引用' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([REF_DONE.refName, `${LEGACY_A.refName} @ ${'d'.repeat(10)}`]);
    expect(isoCalls()).toHaveLength(2);

    fireEvent.click(within(confirm).getByRole('button', { name: '确认执行清理（CAS 删除）' }));
    await waitFor(() => expect(isoCalls()).toHaveLength(3));
    expect(isoCalls()[2]).toEqual({
      dryRun: false,
      confirmLegacy: [{ projectId: ISO_PROJECT, refName: LEGACY_A.refName, observedSha: 'd'.repeat(40) }],
    });
    await within(dialog).findByText(/清理完成/);
  });

  it('纯函数：confirmLegacy 只收已勾选且读到 sha 的 legacy；远端清理只开放「已释放 / 回收 + 远端终态」', () => {
    expect(canConfirmLegacy(LEGACY_A)).toBe(true);
    expect(canConfirmLegacy(LEGACY_NOSHA)).toBe(false);
    expect(canConfirmLegacy(REF_DONE)).toBe(false); // recorded 引用不走 confirmLegacy

    const all = new Set([LEGACY_A, LEGACY_B, LEGACY_NOSHA, REF_DONE].map((ref) => legacyConfirmKey(ref)));
    expect(buildLegacyConfirmations([LEGACY_A, LEGACY_B, LEGACY_NOSHA], new Set())).toEqual([]);
    expect(buildLegacyConfirmations([LEGACY_A, LEGACY_B, LEGACY_NOSHA, REF_DONE], all)).toEqual([
      { projectId: ISO_PROJECT, refName: LEGACY_A.refName, observedSha: 'd'.repeat(40) },
      { projectId: ISO_PROJECT, refName: LEGACY_B.refName, observedSha: 'e'.repeat(40) },
    ]);
    // sha 变化后，旧的逐条确认自然失效
    expect(buildLegacyConfirmations([{ ...LEGACY_A, currentSha: 'f'.repeat(40) }], all)).toEqual([]);

    expect(discardEligibility(REF_DONE)).toEqual({ eligible: true, reason: null });
    expect(discardEligibility(REF_UNSURE).eligible).toBe(false);
    expect(discardEligibility(REF_MOVED).eligible).toBe(false); // 没有远端任务
    expect(discardEligibility({ ...REF_DONE, remoteState: 'running' }).eligible).toBe(false);
    expect(discardEligibility({ ...REF_DONE, remoteState: 'discarded' }).eligible).toBe(false);

    const candidates = discardCandidates(ISO_DRY_REPORT);
    expect(candidates.map((ref) => ref.remoteTaskId)).toEqual(['task-done', 'task-unsure']);
    const selected = new Set(candidates.map((ref) => discardKey(ref)));
    expect(buildDiscardTargets(candidates, selected)).toEqual([
      { projectId: ISO_PROJECT, refName: REF_DONE.refName, remoteTaskId: 'task-done' },
    ]);
  });

  it('远端任务清理（bridge_task_discard）与取消（bridge_task_cancel）都必须经二次确认', async () => {
    const dialog = await openIsoTab();
    const discard = isoGroup(dialog, 'discard');
    expect((within(discard).getByRole('button', { name: /清理所选远端任务（0）/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    const unsureBox = within(discard).getByRole('checkbox', { name: '清理远端任务 task-unsure' }) as HTMLInputElement;
    expect(unsureBox.disabled).toBe(true);
    const unsureRow = discard.querySelector<HTMLElement>('tr[data-remote-task="task-unsure"]') as HTMLElement;
    expect(within(unsureRow).getByText('隔离引用尚未释放 / 回收')).toBeTruthy();

    fireEvent.click(within(discard).getByRole('checkbox', { name: '清理远端任务 task-done' }));
    fireEvent.click(within(discard).getByRole('button', { name: /清理所选远端任务（1）/ }));
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认清理远端任务' });
    expect(
      within(within(confirm).getByRole('list', { name: '将清理的远端任务' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['task-done']);
    expect(hub.ipc.remoteTaskDiscard).not.toHaveBeenCalled();

    fireEvent.click(within(confirm).getByRole('button', { name: '确认清理 1 个远端任务' }));
    await waitFor(() => expect(hub.ipc.remoteTaskDiscard).toHaveBeenCalledTimes(1));
    expect(hub.ipc.remoteTaskDiscard).toHaveBeenCalledWith({
      transportId: 'mac-bridge',
      req: {
        confirmed: true,
        targets: [{ projectId: ISO_PROJECT, refName: REF_DONE.refName, remoteTaskId: 'task-done' }],
      },
    });
    const result = await within(dialog).findByRole('group', { name: '远端任务清理结果' });
    expect(result.textContent).toContain('已清理 1 个：task-done');

    // kept_uncertain：取消远端任务 → 二次确认 → bridge_task_cancel({ spanId })
    fireEvent.click(
      within(isoRow(isoGroup(dialog, 'kept'), REF_UNSURE.refName)).getByRole('button', { name: '取消远端任务…' }),
    );
    const cancelConfirm = within(dialog).getByRole('alertdialog', { name: '确认取消远端任务' });
    expect(hub.ipc.remoteTaskCancel).not.toHaveBeenCalled();
    fireEvent.click(within(cancelConfirm).getByRole('button', { name: '确认取消远端任务' }));
    await waitFor(() => expect(hub.ipc.remoteTaskCancel).toHaveBeenCalledTimes(1));
    expect(hub.ipc.remoteTaskCancel).toHaveBeenCalledWith({ transportId: 'mac-bridge', req: { spanId: 'sp-unsure' } });
    expect(hub.ipc.bridgeTaskDiscard).not.toHaveBeenCalled();
    expect(hub.ipc.bridgeTaskCancel).not.toHaveBeenCalled();
    await within(dialog).findByText(/已请求取消远端任务 task-unsure/);

    // 远端写操作都不会触发隔离引用删除
    expect(isoCalls().every((req) => req.dryRun)).toBe(true);
  });
});

/* ───────────────────────── mac-bridge 不可用插画（M2-FE-06 · IMG-01） ───────────────────────── */

describe('NodesModal ·「算力池」页 · bridge-offline 插画', () => {
  it('mac-bridge 就绪且远端在线：不显示插画', async () => {
    const dialog = openModal();
    await waitForPoolData();
    await screen.findByRole('table', { name: '算力节点列表' });
    expect(dialog.querySelector('[data-bridge-offline]')).toBeNull();
    expect(dialog.querySelector('img')).toBeNull();
  });

  it('state = missing：传输行上方显示 bridge-offline 插画（只渲染装饰性 img）与 HTML 文案', async () => {
    hub.ipc.cliStatus.mockImplementation(() =>
      Promise.resolve(
        CLI.map(
          (item): CliStatus =>
            item.executable === 'mac-bridge'
              ? { ...item, state: 'missing', version: null, resolvedPath: null, detail: null }
              : item,
        ),
      ),
    );
    const dialog = openModal();
    await waitForPoolData();
    const offline = await waitFor(() => {
      const el = dialog.querySelector<HTMLElement>('[data-bridge-offline]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(offline.getAttribute('data-bridge-offline')).toBe('missing');
    expect(within(offline).getByText('远端桥接暂不可用')).toBeTruthy();
    expect(within(offline).getByText('未找到 node 或 bridge.mjs（state = missing）')).toBeTruthy();

    const imgs = offline.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    const img = imgs[0];
    expect(img.getAttribute('data-illustration-scene')).toBe('bridge-offline');
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('role')).toBe('presentation');
    expect([img.getAttribute('width'), img.getAttribute('height')]).toEqual(['320', '200']);
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(Object.values(ILLUSTRATIONS['bridge-offline'].src)).toContain(img.getAttribute('src'));
    expect(img.className).toContain('illus-bridge-offline');
    expect(offline.querySelector('svg, object, embed, iframe')).toBeNull();

    // 传输行本身照常渲染
    expect(within(dialog).getByLabelText('远端桥接传输行').getAttribute('data-bridge-state')).toBe('missing');
  });

  it('远端节点 0 在线 → remote-offline；bridgeAvailability 覆盖 loading / disabled / unreported / error / unknown', async () => {
    hub.ipc.nodeStatus.mockImplementation(() =>
      Promise.resolve(NODES.map((node): NodeStatus => (node.id === 'mac-1' ? { ...node, online: false } : node))),
    );
    const dialog = openModal();
    await waitForPoolData();
    await waitFor(() =>
      expect(dialog.querySelector('[data-bridge-offline]')?.getAttribute('data-bridge-offline')).toBe('remote-offline'),
    );
    const offline = dialog.querySelector('[data-bridge-offline]') as HTMLElement;
    expect(within(offline).getByText('远端节点 0/1 在线')).toBeTruthy();
    expect(offline.querySelector('img')?.getAttribute('data-illustration-scene')).toBe('bridge-offline');

    const bridgeRow = CLI.find((item) => item.executable === 'mac-bridge') as CliStatus;
    const runners = [{ id: 'mac-bridge' as const, display: 'MacBridgeCliRunner-lite', enabled: true }];
    const kind = (cli: CliStatus[] | null, nodes: NodeStatus[] | null, list = runners): string =>
      bridgeAvailability(describeBridge(cli, list, nodes), cli !== null, nodes !== null).kind;
    expect(kind(null, null)).toBe('loading');
    expect(kind([bridgeRow], NODES)).toBe('available');
    expect(kind([bridgeRow], NODES, [{ ...runners[0], enabled: false }])).toBe('disabled');
    expect(kind([], NODES)).toBe('unreported');
    expect(kind([{ ...bridgeRow, state: 'error' }], NODES)).toBe('error');
    expect(kind([{ ...bridgeRow, state: 'unknown' }], NODES)).toBe('unknown');
    expect(bridgeAvailability(describeBridge([bridgeRow], runners, NODES), true, true)).toEqual({
      kind: 'available',
      offline: false,
      reason: null,
    });
  });
});

/* ───────────────────────── V1.1 M0 · 非开发者模式（L2 披露折叠） ───────────────────────── */

describe('NodesModal · 非开发者模式（缺省）', () => {
  it('标题「设备与模型」、无技术副标题；「隔离引用」页签隐藏，?nodesTab=iso 回落到「设备状态」', async () => {
    useUiStore.setState({ developerMode: false });
    window.history.replaceState(null, '', '/?nodesTab=iso');
    const dialog = openModal();
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    expect(dialog.textContent).not.toMatch(/AgentRunner|LocalCliRunner · cli_status|cli_status · node_status|bridge_iso_gc/);
    const tabs = within(within(dialog).getByRole('tablist', { name: '设备与模型视图' })).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['设备状态', '模型映射', '安全策略']);
    expect(within(dialog).getByRole('tab', { selected: true }).textContent).toBe('设备状态');
    expect(dialog.getAttribute('data-nodes-tab')).toBe('pool');
    await waitForPoolData();
    expect(screen.getByRole('button', { name: '免费体检' })).toBeTruthy();
    expect(hub.ipc.remoteIsoGc).not.toHaveBeenCalled();
    expect(hub.ipc.bridgeIsoGc).not.toHaveBeenCalled();
  });

  it('「模型映射」页：sourceSha256 / envStrip / maxPromptBytes / aliases_preview 等底层字段折叠，提示可在开发者模式查看', async () => {
    useUiStore.setState({ developerMode: false });
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = openModal();
    await within(dialog).findByText('rev-1');
    const meta = within(dialog).getByLabelText('别名快照元数据');
    expect(within(meta).queryByText(SHA)).toBeNull();
    expect(within(meta).queryByText('D:\\cfg\\model-aliases.json')).toBeNull();
    expect(within(meta).queryByRole('list', { name: '环境变量过滤模式与变量名' })).toBeNull();
    expect(meta.textContent).not.toContain('maxPromptBytes');
    expect(dialog.querySelector('[data-dev-hidden="aliases-meta"]')?.textContent).toContain('开发者模式');
    expect(within(dialog).queryByLabelText('完整命令行')).toBeNull();
    expect(hub.ipc.aliasesPreview).not.toHaveBeenCalled();
    // 矩阵与校验问题照常显示
    expect(within(dialog).getByRole('table', { name: '校验问题列表' })).toBeTruthy();
    expect(dialog.querySelector('[data-role="claude"] [data-field="route"]')?.textContent).toBe('opus · xhigh @ mac-1（mac-bridge）');
  });
});
