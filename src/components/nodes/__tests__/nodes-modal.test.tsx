/**
 * FE-07 NodesModal 组件测试（CP §8.3 FE-07 · 定稿 §9.1 FE-07 · FA-07；V1.2 M0-F04 中立传输与放置规则编辑器）。
 *
 * 覆盖：
 * - 对话框无障碍：role="dialog" + aria-modal、打开聚焦关闭按钮、Tab / Shift+Tab 循环、Esc 关闭并还焦到触发按钮；
 *   页签 role="tablist" / "tab" / "tabpanel"，←/→ 循环、Home / End、roving tabindex。
 * - 设备状态（算力池）：安全策略状态条（预设 · 生效规则数 · 被放置规则禁止在本机运行的工具 · 跳转「安全策略」）、
 *   本机 CLI 执行器表（被规则禁止的 claude 锁标、无任何启用入口；已屏蔽 Key 只列变量名）、远端通道表与节点表
 *   只出现本机 / SSH / 局域网三种中立传输；没有远端通道时显示一致的空态。
 * - 探针：免费体检 = cli_probe({ live: false })（免确认）；实测连通未经二次确认绝不调用 cli_probe({ live: true })，
 *   取消 / Esc 只收起确认面板；确认后传入 executables（仅本机 = agy / codex；含远端设备 = + ssh），永不含被禁止的 claude；
 *   每条 CliProbeResult 的成功 / 失败、errorCode、detail、durationMs。`?nodesConfirm=` 只展开确认面板、不发起探测。
 * - 模型映射：元数据（schemaVersion / revision / sourcePath / sourceSha256 / 放置规则只读徽标）、issues（V-19 error →
 *   整体拒绝提示）、aliases_reload、`aliases:reloaded` 事件合并、角色 × 别名 × effort 矩阵（claude 默认
 *   opus · xhigh @ studio-1（ssh））、aliases_preview 指令预览（args 占位符、envRemoved 仅变量名、warnings；节点选项列出
 *   角色的全部节点，本机能否运行交给放置规则；pending → MODEL_UNVERIFIED）。
 * - 安全策略 · 放置规则编辑器：空态「全部开放」、自定义 CLI 匹配说明、新增 / 编辑 / 启停 / 删除 / 上移下移 / 放弃修改、
 *   「需确认」效果提示、「迁移」徽标与引导横幅（一键全部停用 / 关闭横幅）、指定设备的必填校验与候选值、
 *   保存时的 PolicyConfirmGate 两段确认（取消保留草稿；确认带回服务端摘要）。
 * - 「隔离引用」页签（React.lazy 独立 chunk；`?nodesTab=iso|isolation|gc`）：打开即 remote_iso_gc({ dryRun: true })
 *   只读盘点（传输 ID 取活跃远端通道），按 deleted / kept / legacy 分组展示 IsoRefState 与 IsoRefOrigin；执行清理需
 *   「我已核对」+ 二次确认（Esc 只收起面板）；M1 遗留引用只有逐条勾选、且盘点时读到 currentSha 的条目才写入
 *   confirmLegacy，未勾选绝不提交，重新盘点清空全部确认；remote_job_discard / remote_job_cancel 同样只在二次确认后调用。
 * - IMG-01：已配置的远端通道全部不可用（missing / error / unknown / 未报告 / 未启用 / 远端节点 0 在线）时显示离线插画
 *   （只渲染 alt="" role="presentation" 的 img），仍有可用通道或数据读取中时不显示。
 * - 非开发者模式：隐藏「隔离引用」页签与底层字段；被规则禁止的工具只显示「安全策略」，不显示后端原文。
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
  CliProbeReq,
  CliProbeResult,
  CliStatus,
  CommandPreview,
  Effort,
  IsoRefView,
  NodeStatus,
  PlacementRule,
  PolicyPresetId,
  PolicyProfile,
  PolicyUpdateReq,
  RemoteIsoGcReport,
  RemoteIsoGcReq,
  RemoteJobDiscardReport,
  RunnerView,
  VerifiedLevel,
} from '../../../ipc/types';
import { resetAliasesStore, useAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { resetCustomDriversStore } from '../../../state/customDrivers';
import { describeRemoteTransports, resetProbeStore } from '../../../state/nodes';
import { resetNodesNavStore } from '../../../state/nodesNav';
import { resetSlotSeatsStore } from '../../../state/slotSeats';
import { POLICY_DENIED_REASON, resetPolicyStore } from '../../../state/policy';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { useToastStore } from '../../../state/toast';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { ILLUSTRATIONS } from '../../common/Illustration';
import { PLACEMENT_LIVE_BATCH_NOTE } from '../../composer/PlacementConfirmPanel';
import { NodesModalSlot } from '../../layout/NodesModalSlot';
import { transportAvailability } from '../ComputePoolTab';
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
import { EXCLUDED_NOTE, LIVE_PROBE_MIXED_NOTE, LIVE_PROBE_WARNING } from '../LiveProbeConfirm';
import { NODES_TABS, parseNodesTab } from '../NodesModal';
import { CONFIRM_EFFECT_NOTE, CUSTOM_DRIVER_RULE_HINT, MIGRATED_BADGE, OPEN_POLICY_TITLE } from '../PolicySettingsTab';

const hub = vi.hoisted(() => ({
  ipc: {
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    cliProbe: vi.fn(),
    aliasesSnapshot: vi.fn(),
    aliasesReload: vi.fn(),
    aliasesPreview: vi.fn(),
    // 「隔离引用」页：V1.2 起只调用中立 remote_*（{ transportId, req }）
    remoteIsoGc: vi.fn(),
    remoteJobDiscard: vi.fn(),
    remoteJobCancel: vi.fn(),
    // 「安全策略」页与自定义 CLI 列表
    policyGet: vi.fn(),
    policyUpdate: vi.fn(),
    driverList: vi.fn(),
    // FE-N2「角色与席位」页：六槽位执行席位（初始 revision = 0，全部自动匹配）
    slotSeatsGet: vi.fn(),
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

// 「隔离引用」「安全策略」页是 React.lazy 独立 chunk（首个用例可能需要即时编译），放宽用例超时
vi.setConfig({ testTimeout: 15_000 });

/* ───────────────────────── fixtures ───────────────────────── */

const T = Date.UTC(2026, 10, 25, 3, 0, 0);
const SHA = 'ab'.repeat(32);
const DIGEST = 'c3'.repeat(32);
const SSH_PATH = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';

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
    // 放置规则禁止本机运行：后端不探测、不调用，写入策略原文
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
    detail: null,
    localEnabled: false,
    disabledReason: POLICY_DENIED_REASON,
  },
  {
    // SSH 远端通道自身的状态行（不属于本机 CLI）
    executable: 'ssh',
    display: 'OpenSSH 客户端',
    resolvedPath: SSH_PATH,
    programKind: 'exe',
    version: 'OpenSSH_for_Windows_9.5',
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: 'ssh -V：通道可用',
    localEnabled: true,
    disabledReason: null,
  },
];

const LOCAL_NODE: NodeStatus = {
  id: 'local',
  display: '本机',
  runner: 'local',
  enabled: true,
  online: true,
  agents: ['agy', 'codex'],
  providers: ['google', 'openai'],
  runningSpans: 0,
  lastProbeAt: T,
  detail: null,
};

const NODES: NodeStatus[] = [
  LOCAL_NODE,
  {
    id: 'studio-1',
    display: 'Studio 工作站',
    runner: 'ssh',
    enabled: true,
    online: true,
    agents: ['claude'],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: T,
    detail: 'ssh studio-1：在线',
  },
  {
    id: 'lab-2',
    display: '实验室主机',
    runner: 'lan',
    enabled: false,
    online: null,
    agents: [],
    providers: ['anthropic', 'google', 'openai'],
    runningSpans: 0,
    lastProbeAt: null,
    detail: '待配对',
  },
];

const RUNNERS: RunnerView[] = [
  { id: 'local', display: '本机直调', enabled: true },
  { id: 'ssh', display: 'SSH 远端设备', enabled: true },
  { id: 'lan', display: '局域网设备', enabled: true },
];

/** 用户规则：禁止在本机运行 anthropic 厂商的工具（claude 唯一声明 anthropic → 本机锁定）。 */
const RULE_LOCAL_DENY: PlacementRule = {
  id: 'fixture-local-deny',
  enabled: true,
  selector: { provider: 'anthropic', deviceScope: 'local' },
  effect: 'deny',
  origin: 'user',
};

/** 旧版设置迁移而来的规则（与 arr-kernel policy/legacy.rs 同 ID）。 */
const MIGRATED_RULE: PlacementRule = {
  id: 'migrated-local-anthropic',
  enabled: true,
  selector: { provider: 'anthropic', deviceScope: 'local' },
  effect: 'deny',
  origin: 'migrated',
  reason: 'Preserved the previous local execution restriction',
};

const USER_RULE: PlacementRule = {
  id: 'user-codex-remote',
  enabled: true,
  selector: { executable: 'codex', deviceScope: 'remote' },
  effect: 'allow',
  origin: 'user',
};

function policyProfile(
  id: PolicyPresetId,
  placementRules: PlacementRule[],
  passthroughAllowlist: Record<string, string[]> = {},
): PolicyProfile {
  return { id, active: true, rules: { placementRules }, passthroughAllowlist, updatedAt: T };
}

/** policy_update 的回显：以请求为准返回新策略。 */
function echoPolicy(req: PolicyUpdateReq): Promise<PolicyProfile> {
  return Promise.resolve({
    id: req.id,
    active: true,
    rules: req.rules ?? { placementRules: [] },
    passthroughAllowlist: req.passthroughAllowlist ?? {},
    updatedAt: T + 1,
  });
}

/** 服务端两段确认挑战（ApprovalGuard · CONFIRMATION_REQUIRED）。 */
function policyChallenge() {
  return {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Policy change requires confirmation',
    retryable: false,
    detail: { confirm: { reason: 'policy_change', digest: DIGEST }, tier: 't2', summary: 'Placement rules changed' },
  };
}

const V19: AliasIssue = {
  rule: 'V-19',
  level: 'error',
  path: 'roles.claude.nodes',
  message: 'roles.claude.nodes 引用了未声明的节点：配置被整体拒绝，已保留上一版快照。',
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
  path: 'runners.ssh.invoke.createArgs',
  message: 'createArgs 不得包含 --confirm',
};

function ev(effort: Effort, verified: VerifiedLevel, via: string | null = null, cliModel: string | null = null): AliasEffortView {
  return { effort, cliModel, verified, verifiedAt: verified === 'live' ? '2026-11-25T03:00:00Z' : null, verifiedVia: via };
}

/** 快照：V-19 error（最近一次加载被拒绝）；claude 角色同时列出本机与远端节点，本机能否运行交给放置规则判定。 */
function snapshot(patch: Partial<AliasSnapshot> = {}): AliasSnapshot {
  return {
    schemaVersion: '2.0',
    revision: 'rev-1',
    sourcePath: 'D:\\cfg\\model-aliases.json',
    sourceSha256: SHA,
    loadedAt: T,
    issues: [V19],
    policies: { placementRules: [RULE_LOCAL_DENY], envStripPatterns: ['*_API_KEY'], envStripNames: ['ANTHROPIC_AUTH_TOKEN'] },
    limits: { maxPromptBytes: 131072, defaultTimeoutSec: 1800, historyMaxTurns: 6, historyMaxBytes: 24576 },
    roles: [
      {
        id: 'controller',
        display: '中控 Dispatcher',
        providers: ['google'],
        aliases: ['hydrogen'],
        efforts: ['low', 'medium'],
        nodes: ['local'],
        default: { alias: 'hydrogen', effort: 'low', node: 'local' },
        available: true,
        unavailableReason: null,
      },
      {
        id: 'claude',
        display: 'Claude 主控',
        providers: ['anthropic'],
        aliases: ['opus', 'fable'],
        efforts: ['high', 'xhigh', 'max'],
        nodes: ['local', 'studio-1', 'lab-2'],
        default: { alias: 'opus', effort: 'xhigh', node: 'studio-1' },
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
        efforts: [ev('high', 'live', 'ssh@studio-1'), ev('xhigh', 'live', 'ssh@studio-1'), ev('max', 'pending')],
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
      { id: 'agy', display: 'Antigravity CLI', enabled: true, localEnabled: true, localDisabledReason: null, supportsProviders: ['google'] },
      { id: 'codex', display: 'OpenAI Codex CLI', enabled: true, localEnabled: true, localDisabledReason: null, supportsProviders: ['openai'] },
      {
        id: 'claude',
        display: 'Claude Code CLI',
        enabled: true,
        localEnabled: false,
        localDisabledReason: POLICY_DENIED_REASON,
        supportsProviders: ['anthropic'],
      },
    ],
    runners: RUNNERS,
    nodes: [
      { id: 'local', display: '本机', runner: 'local', enabled: true, providers: ['google', 'openai'], agents: [] },
      { id: 'studio-1', display: 'Studio 工作站', runner: 'ssh', enabled: true, providers: ['anthropic'], agents: ['claude'] },
      { id: 'lab-2', display: '实验室主机', runner: 'lan', enabled: false, providers: ['anthropic'], agents: [] },
    ],
    ...patch,
  };
}

/** 被动：全部成功（180 ms）；live：ssh 通道失败（NODE_UNAVAILABLE · 9,800 ms），本机 4,200 ms。 */
function probeResults(req: CliProbeReq): CliProbeResult[] {
  const ids = req.executables ?? ['agy', 'codex', 'ssh'];
  return ids.map((id): CliProbeResult => {
    const failed = req.live && id === 'ssh';
    return {
      executable: id,
      ok: !failed,
      live: req.live,
      version: `${id} 1.0`,
      resolvedPath: `D:\\bin\\${id}.exe`,
      programKind: 'exe',
      errorCode: failed ? 'NODE_UNAVAILABLE' : null,
      detail: failed ? 'ssh studio-1 测试任务超时（mock）' : '--version ok',
      durationMs: req.live ? (id === 'ssh' ? 9800 : 4200) : 180,
      probedAt: T,
    };
  });
}

const ENV_REMOVED = ['ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'OPENAI_API_KEY'];

const REMOTE_ARGS = [
  'studio-1',
  '--',
  'claude',
  '--print',
  '--model',
  'claude-opus-5-5',
  '--effort',
  'xhigh',
  '--prompt-file',
  '<promptFile>',
  '--project',
  '<remoteProject>',
];

function previewFor(req: AliasesPreviewReq): Promise<CommandPreview> {
  if (req.effort === 'max') {
    return Promise.reject({ code: 'MODEL_UNVERIFIED', message: `${req.alias ?? ''}·max 尚未实测（pending），不可选`, retryable: false });
  }
  if (req.node === 'studio-1') {
    return Promise.resolve({
      program: 'ssh',
      resolvedPath: SSH_PATH,
      args: REMOTE_ARGS,
      promptDelivery: 'file-ref（--prompt-file）',
      envRemoved: ENV_REMOVED,
      envSetKeys: [],
      warnings: ['远端执行：消耗 studio-1 额度，首包较慢'],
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

/* ── 「隔离引用」（remote_iso_gc / remote_job_discard）夹具：字段形状 = src/ipc/bindings/IsoRefView.ts ── */

const ISO_PROJECT = 'p-iso';

function isoRef(patch: Partial<IsoRefView> & Pick<IsoRefView, 'refName'>): IsoRefView {
  return {
    projectId: ISO_PROJECT,
    spanId: null,
    baseSha: 'b'.repeat(40),
    currentSha: 'b'.repeat(40),
    state: 'released',
    origin: 'recorded',
    remoteJobId: null,
    remoteState: null,
    reason: '',
    ...patch,
  };
}

/** 可安全回收：recorded + 已释放 + 远端终态（同时是唯一可 remote_job_discard 的条目）。 */
const REF_DONE = isoRef({
  refName: 'refs/heads/remote-iso/sp-done',
  spanId: 'sp-done',
  remoteJobId: 'task-done',
  remoteState: 'succeeded',
  reason: 'span 终态 · 远端终态 · sha 未移动',
});
/** 保留：sha 被移动（永不删除）。 */
const REF_MOVED = isoRef({
  refName: 'refs/heads/remote-iso/sp-moved',
  spanId: 'sp-moved',
  currentSha: 'c'.repeat(40),
  state: 'kept_moved',
  reason: '当前 sha 与 base sha 不一致',
});
/** 保留：远端结果不确定（远端仍在运行，可取消）。 */
const REF_UNSURE = isoRef({
  refName: 'refs/heads/remote-iso/sp-unsure',
  spanId: 'sp-unsure',
  state: 'kept_uncertain',
  remoteJobId: 'task-unsure',
  remoteState: 'running',
  reason: '远端任务尚未终态',
});
const LEGACY_A = isoRef({
  refName: 'refs/heads/remote-iso/legacy-a',
  origin: 'legacy_inventory',
  state: 'kept_unknown',
  baseSha: 'd'.repeat(40),
  currentSha: 'd'.repeat(40),
  reason: 'M1 遗留，未登记',
});
const LEGACY_B = isoRef({
  refName: 'refs/heads/remote-iso/legacy-b',
  origin: 'legacy_inventory',
  state: 'kept_unknown',
  baseSha: 'e'.repeat(40),
  currentSha: 'e'.repeat(40),
  reason: 'M1 遗留，未登记',
});
/** legacy 但盘点时没读到当前 sha：不能逐条确认（没有 CAS 旧值）。 */
const LEGACY_NOSHA = isoRef({
  refName: 'refs/heads/remote-iso/legacy-c',
  origin: 'legacy_inventory',
  state: 'kept_unknown',
  currentSha: null,
  reason: 'rev-parse 失败',
});

const ISO_DRY_REPORT: RemoteIsoGcReport = {
  scannedProjects: 2,
  deleted: [REF_DONE],
  kept: [REF_MOVED, REF_UNSURE],
  legacy: [LEGACY_A, LEGACY_B, LEGACY_NOSHA],
  errors: [],
};

const ISO_EXEC_REPORT: RemoteIsoGcReport = {
  scannedProjects: 2,
  deleted: [{ ...REF_DONE, state: 'gc_deleted' }],
  kept: [REF_MOVED, REF_UNSURE],
  legacy: [LEGACY_B, LEGACY_NOSHA],
  errors: [],
};

const DISCARD_REPORT: RemoteJobDiscardReport = { discarded: ['task-done'], skipped: [], errors: [] };

/** remote_iso_gc 的内层 req（外层 transportId 恒为活跃远端通道：配置中第一个已启用的非本机传输 ssh）。 */
function isoCalls(): RemoteIsoGcReq[] {
  return hub.ipc.remoteIsoGc.mock.calls.map((call) => {
    const arg = call[0] as { transportId: string; req: RemoteIsoGcReq };
    expect(arg.transportId).toBe('ssh');
    return arg.req;
  });
}

/** 以 `?nodesTab=iso` 打开模态并等「隔离引用」页（React.lazy 独立 chunk）完成首次 dry-run 盘点。 */
async function openIsoTab(): Promise<HTMLElement> {
  // 先读到别名快照：活跃远端通道由快照中的 runners 决定
  await act(async () => {
    await useAliasesStore.getState().load();
  });
  window.history.replaceState(null, '', '/?nodesTab=iso');
  const dialog = await openModal();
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

/**
 * 聚焦并点击外部触发按钮打开模态（与 TopBar / CLI 胶囊相同的 ui.modal 状态位）。
 * M1-F01：NodesModal 经 React.lazy 拆成独立 chunk（NodesModalSlot），对话框异步出现——等它挂载、且首帧已把焦点
 * 移进对话框后再返回，后续断言与原同步打开时看到的状态一致。
 */
async function openModal(): Promise<HTMLElement> {
  render(<Harness />);
  const trigger = screen.getByRole('button', { name: TRIGGER_NAME });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
  await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  return dialog;
}

/** 等 cli_status、别名快照与安全策略都读取完成（实测按钮文案依赖 cli_status，策略状态条依赖放置规则）。 */
async function waitForPoolData(): Promise<HTMLElement> {
  await screen.findByText(/放置规则禁止在本机运行：claude/);
  return screen.findByRole('button', { name: '仅本机（agy / codex）' });
}

function probeCalls(): CliProbeReq[] {
  return hub.ipc.cliProbe.mock.calls.map((call) => call[0] as CliProbeReq);
}

/* ── 「安全策略」页辅助 ── */

/** 以 `?nodesTab=policy` 打开模态，等安全策略读取完成（React.lazy 独立 chunk）。 */
async function openPolicyTab(
  rules: PlacementRule[],
  preset: PolicyPresetId = 'custom',
  passthroughAllowlist: Record<string, string[]> = {},
): Promise<HTMLElement> {
  hub.ipc.policyGet.mockImplementation(() => Promise.resolve(policyProfile(preset, rules, passthroughAllowlist)));
  window.history.replaceState(null, '', '/?nodesTab=policy');
  const dialog = await openModal();
  await waitFor(() => expect(dialog.querySelector('.pol-tab[data-policy-state="ready"]')).not.toBeNull(), { timeout: 5000 });
  return dialog;
}

function rulesSection(dialog: HTMLElement): HTMLElement {
  const el = dialog.querySelector<HTMLElement>('section.pol-rules');
  if (!el) throw new Error('放置规则区未渲染');
  return el;
}

function ruleCards(section: HTMLElement): HTMLElement[] {
  return Array.from(section.querySelectorAll<HTMLElement>('li.pol-rule-card'));
}

function ruleIds(section: HTMLElement): (string | null)[] {
  return ruleCards(section).map((card) => card.getAttribute('data-rule'));
}

/**
 * 规则卡片朗读到的序号与摘要（「规则 1：…」）。卡片本身不设 aria-label（m4：会覆盖卡片内容的朗读），
 * 序号前的「规则」以 sr-only 文本提供。
 */
function ruleLabel(card: HTMLElement): string {
  expect(card.hasAttribute('aria-label')).toBe(false);
  const order = card.querySelector('.pol-rule-order')?.textContent ?? '';
  const summary = card.querySelector('.pol-rule-summary')?.textContent ?? '';
  return `${order}：${summary}`;
}

function datalistValues(input: HTMLElement): string[] {
  const id = input.getAttribute('list');
  const list = id ? document.getElementById(id) : null;
  if (!list) throw new Error('候选列表未渲染');
  return Array.from(list.querySelectorAll('option')).map((option) => option.getAttribute('value') ?? '');
}

function toastText(): string {
  return JSON.stringify(useToastStore.getState().toasts);
}

beforeEach(() => {
  for (const fn of Object.values(hub.ipc)) fn.mockReset();
  hub.ipc.cliStatus.mockImplementation(() => Promise.resolve(CLI));
  hub.ipc.nodeStatus.mockImplementation(() => Promise.resolve(NODES));
  hub.ipc.cliProbe.mockImplementation((req: CliProbeReq) => Promise.resolve(probeResults(req)));
  hub.ipc.aliasesSnapshot.mockImplementation(() => Promise.resolve(snapshot()));
  hub.ipc.aliasesReload.mockImplementation(() => Promise.resolve(snapshot({ revision: 'rev-2', issues: [V10] })));
  hub.ipc.aliasesPreview.mockImplementation((req: AliasesPreviewReq) => previewFor(req));
  hub.ipc.remoteIsoGc.mockImplementation(({ req }: { transportId: string; req: RemoteIsoGcReq }) =>
    Promise.resolve(req.dryRun ? ISO_DRY_REPORT : ISO_EXEC_REPORT),
  );
  hub.ipc.remoteJobDiscard.mockImplementation(() => Promise.resolve(DISCARD_REPORT));
  hub.ipc.remoteJobCancel.mockImplementation(() => Promise.resolve(undefined));
  // 测试策略：一条显式的用户规则禁止本机运行 anthropic 工具（固定预设本身不带任何放置规则）
  hub.ipc.policyGet.mockImplementation(() => Promise.resolve(policyProfile('custom', [RULE_LOCAL_DENY])));
  hub.ipc.driverList.mockImplementation(() => Promise.resolve([]));
  hub.ipc.slotSeatsGet.mockImplementation(() =>
    Promise.resolve({
      revision: 0,
      slots: (['controller', 'planner', 'reviewer', 'synthesizer', 'executor', 'verifier'] as const).map((slot) => ({
        slot,
        seats: [],
        issues: [],
      })),
    }),
  );
  hub.handlers.clear();
  resetSlotSeatsStore();
  window.history.replaceState(null, '', '/');
  resetPolicyStore();
  resetCustomDriversStore();
  resetNodesNavStore();
  resetUiStore();
  // 既有用例覆盖完整的运维与底层字段：在开发者模式下运行（非开发者模式的 L2 折叠见文件末尾的专门用例）
  useUiStore.setState({ developerMode: true });
  useToastStore.setState({ toasts: [] });
  resetCliStatusStore();
  resetAliasesStore();
  resetProbeStore();
});

afterEach(() => {
  cleanup();
});

/* ───────────────────────── 对话框与页签无障碍 ───────────────────────── */

describe('NodesModal · 对话框与页签无障碍（FA-07）', () => {
  it('dialog + aria-modal；tablist ←/→ 循环、Home / End、roving tabindex；Tab 循环；Esc 关闭并还焦', async () => {
    const dialog = await openModal();
    const trigger = screen.getByRole('button', { name: TRIGGER_NAME });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    const close = within(dialog).getByRole('button', { name: '关闭设备与模型（Esc）' });
    expect(document.activeElement).toBe(close);

    const tablist = within(dialog).getByRole('tablist', { name: '设备与模型视图' });
    // 第 3 个常驻页签「安全策略」；「隔离引用」在末尾（只在开发者模式下可见；页签不带英文副标）
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs).toHaveLength(4);
    const [pool, aliases, policy, iso] = tabs;
    // FE-N2：「模型映射」入口升级为「角色与席位」（别名矩阵折叠在该页的「高级」区）
    expect(tabs.map((tab) => tab.textContent)).toEqual(['设备状态', '角色与席位', '安全策略', '隔离引用']);
    expect(dialog.querySelector('.np-tab-sub')).toBeNull();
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

  it('订阅 cli:status / node:status / aliases:reloaded；?nodesTab=aliases 直接打开「角色与席位」页（含折叠的别名矩阵）', async () => {
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = await openModal();
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    expect(within(dialog).getByRole('tab', { selected: true }).textContent).toContain('角色与席位');
    expect(within(dialog).getByRole('table', { name: '逻辑槽位与执行席位' })).toBeTruthy();
    expect(dialog.querySelector('details[data-advanced="aliases"]')?.hasAttribute('open')).toBe(false);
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

/* ───────────────────────── 设备状态（算力池） ───────────────────────── */

describe('NodesModal ·「设备状态」页', () => {
  it('安全策略状态条 + 本机 CLI 执行器表（被规则禁止的 claude 锁标、无启用入口）+ 远端通道表与节点表只出现本机 / SSH / 局域网', async () => {
    const dialog = await openModal();
    await waitForPoolData();

    // 安全策略状态条：自定义规则 · 1 条生效 · 本机禁止 claude
    const strip = dialog.querySelector('.np-policy-strip') as HTMLElement;
    expect(strip.getAttribute('data-policy-preset')).toBe('custom');
    expect(strip.getAttribute('data-policy-rules')).toBe('1');
    expect(strip.getAttribute('data-local-denied')).toBe('claude');
    expect(within(strip).getByText('1 条放置规则生效')).toBeTruthy();
    expect(within(strip).getByText('放置规则禁止在本机运行：claude（不探测、不调用）。其余工具按规则顺序判定。')).toBeTruthy();
    expect(within(strip).queryAllByRole('switch')).toHaveLength(0);

    // 本机 CLI 执行器表：远端通道（ssh）不在此表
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

    // 被规则禁止的 claude：锁标 + 开发者模式显示后端原文；不探测、无任何启用入口
    const claude = exec.querySelector('tr[data-executable="claude"]') as HTMLElement;
    expect(claude.getAttribute('data-locked')).toBe('true');
    expect(claude.getAttribute('data-policy-locked')).toBe('true');
    expect(within(claude).getByText(`已禁用 · ${POLICY_DENIED_REASON}`)).toBeTruthy();
    expect(claude.querySelector(`[aria-label="${POLICY_DENIED_REASON} 锁定"]`)).not.toBeNull();
    expect(within(claude).getByText(`不探测（${POLICY_DENIED_REASON}）`)).toBeTruthy();
    expect(within(claude).getByText(/放置规则禁止在本机运行：可在「安全策略」中调整/)).toBeTruthy();
    expect(within(claude).queryAllByRole('button')).toHaveLength(0);
    expect(within(claude).queryAllByRole('switch')).toHaveLength(0);

    // 远端通道表：只有 SSH 与局域网两种中立传输（本机不在此表）
    const transports = within(dialog).getByRole('table', { name: '远端通道' });
    const transportRows = Array.from(transports.querySelectorAll<HTMLElement>('tr[data-transport]'));
    expect(
      transportRows.map((row) => [
        row.getAttribute('data-transport'),
        row.getAttribute('data-transport-kind'),
        row.getAttribute('data-availability'),
      ]),
    ).toEqual([
      ['ssh', 'SSH', 'available'],
      ['lan', '局域网', 'unreported'],
    ]);
    const [ssh, lan] = transportRows;
    expect(within(ssh).getByText('SSH 远端设备')).toBeTruthy();
    expect(within(ssh).getByText('就绪')).toBeTruthy();
    expect(within(ssh).getByText('1/1 在线')).toBeTruthy();
    expect(within(ssh).getByText('OpenSSH_for_Windows_9.5')).toBeTruthy();
    expect(within(ssh).getByText(SSH_PATH)).toBeTruthy(); // 解析路径只在开发者模式显示
    expect(lan.querySelector('.np-state-cell .pill-badge')?.textContent).toBe('未记录');
    expect(within(lan).getByText('尚未报告该通道的状态，也没有已启用的远端节点')).toBeTruthy();
    expect(transports.textContent).not.toContain('扩展通道');

    // 节点表：传输方式只显示本机 / SSH / 局域网；online = null →「未记录」
    const nodeTable = within(dialog).getByRole('table', { name: '算力节点列表' });
    const nodeRows = Array.from(nodeTable.querySelectorAll<HTMLElement>('tr[data-node]'));
    expect(nodeRows.map((row) => [row.getAttribute('data-node'), row.getAttribute('data-runner')])).toEqual([
      ['local', 'local'],
      ['studio-1', 'ssh'],
      ['lab-2', 'lan'],
    ]);
    const [local, studio, lab] = nodeRows;
    expect(within(local).getByText('本机', { selector: 'td' })).toBeTruthy();
    expect(studio.querySelector('.node-state')?.textContent).toBe('在线');
    expect(within(studio).getByText('SSH')).toBeTruthy();
    expect(within(studio).getByRole('list', { name: 'studio-1 agents' }).textContent).toBe('claude');
    expect(within(studio).getByRole('list', { name: 'studio-1 providers' }).textContent).toBe('anthropic');
    expect(lab.querySelector('.node-state')?.textContent).toBe('未记录');
    expect(within(lab).getByText('局域网')).toBeTruthy();
    expect(within(lab).getByText('未启用')).toBeTruthy();
    expect(within(lab).getByText('待配对')).toBeTruthy();
    expect(nodeTable.textContent).not.toContain('扩展通道');

    // 整个设备状态页只出现 local / ssh / lan 三种传输，不再保留任何已退役传输通道
    const runners = new Set(Array.from(dialog.querySelectorAll('[data-runner]')).map((el) => el.getAttribute('data-runner')));
    expect([...runners].sort()).toEqual(['lan', 'local', 'ssh']);

    // 远端路由预览：只列远端节点；没有已登记的项目时给出空态
    const route = within(dialog).getByRole('region', { name: '远端路由预览' });
    expect(route.getAttribute('data-remote-nodes')).toBe('2');
    expect(within(route).getByText('没有已登记的项目。')).toBeTruthy();

    // 打开设备状态页不发起任何探测
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();

    // 「调整放置规则」切换到「安全策略」页
    fireEvent.click(within(strip).getByRole('button', { name: '调整放置规则' }));
    expect(dialog.getAttribute('data-nodes-tab')).toBe('policy');
    expect(within(dialog).getByRole('tab', { selected: true }).textContent).toBe('安全策略');
    await waitFor(() => expect(dialog.querySelector('section.pol-rules')).not.toBeNull(), { timeout: 5000 });
  });

  it('没有远端通道（只有本机 runner）：通道表与路由预览显示一致的空态，「含远端设备」不可用，不显示离线插画', async () => {
    hub.ipc.cliStatus.mockImplementation(() => Promise.resolve(CLI.filter((item) => item.executable !== 'ssh')));
    hub.ipc.nodeStatus.mockImplementation(() => Promise.resolve([LOCAL_NODE]));
    hub.ipc.aliasesSnapshot.mockImplementation(() =>
      Promise.resolve(
        snapshot({
          runners: [RUNNERS[0]],
          nodes: [{ id: 'local', display: '本机', runner: 'local', enabled: true, providers: ['google', 'openai'], agents: [] }],
        }),
      ),
    );
    const dialog = await openModal();
    await waitForPoolData();

    const empty = await waitFor(() => {
      const el = dialog.querySelector<HTMLElement>('[data-empty="transports"]');
      expect(el?.textContent).toBe('未配置任何远端通道');
      return el as HTMLElement;
    });
    expect(empty.closest('section')?.getAttribute('data-transports')).toBe('0');
    expect(within(dialog).queryByRole('table', { name: '远端通道' })).toBeNull();
    expect(dialog.querySelector('[data-transport-offline]')).toBeNull();
    expect(dialog.querySelector('img')).toBeNull();

    // 本机 CLI 照常列出；节点表只有本机
    const exec = within(dialog).getByRole('table', { name: '本机 CLI 执行器' });
    expect(within(exec).getAllByRole('row').slice(1).map((row) => row.getAttribute('data-executable'))).toEqual([
      'agy',
      'codex',
      'claude',
    ]);
    const nodeTable = within(dialog).getByRole('table', { name: '算力节点列表' });
    expect(Array.from(nodeTable.querySelectorAll('tr[data-node]')).map((row) => row.getAttribute('data-runner'))).toEqual(['local']);

    // 没有远端设备可测：只能实测本机
    const remote = within(dialog).getByRole('button', { name: '含远端设备（消耗远端额度）' }) as HTMLButtonElement;
    expect(remote.disabled).toBe(true);
    const route = within(dialog).getByRole('region', { name: '远端路由预览' });
    expect(route.getAttribute('data-remote-nodes')).toBe('0');
    expect(within(route).getByText('未配置任何远端节点：添加 SSH 或局域网设备后即可预览路由。')).toBeTruthy();
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();
  });

  it('免费体检：直接调用 cli_probe({ live: false })，无二次确认；展示每条结果与耗时，并重读 cli_status', async () => {
    await openModal();
    await waitForPoolData();
    expect(hub.ipc.cliStatus).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '免费体检' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(hub.ipc.cliProbe).toHaveBeenCalledTimes(1);
    expect(hub.ipc.cliProbe).toHaveBeenCalledWith({ live: false });

    const results = await screen.findByRole('table', { name: 'cli_probe 探测结果' });
    const rows = within(results).getAllByRole('row').slice(1);
    expect(rows.map((row) => row.getAttribute('data-probe'))).toEqual(['agy', 'codex', 'ssh']);
    expect(within(results).getAllByText('成功')).toHaveLength(3);
    expect(within(results).getAllByText('180 ms')).toHaveLength(3);
    expect(screen.getByText('免费 · 不消耗额度')).toBeTruthy();
    expect(screen.getByText(/上次免费体检/)).toBeTruthy();
    await waitFor(() => expect(hub.ipc.cliStatus).toHaveBeenCalledTimes(2));
    expect(probeCalls().every((req) => req.live === false)).toBe(true);
  });

  it('实测连通：点击只展开二次确认（提示消耗额度）；取消 / Esc 只收起确认面板，绝不调用 cli_probe({ live: true })', async () => {
    const dialog = await openModal();
    const local = await waitForPoolData();

    fireEvent.click(local);
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认实测连通 · 仅本机' });
    expect(local.getAttribute('aria-expanded')).toBe('true');
    expect(within(confirm).getByText(LIVE_PROBE_WARNING)).toBeTruthy();
    expect(LIVE_PROBE_WARNING).toBe('实测连通会真实调用模型，消耗模型或远端设备额度；建议先用免费体检');
    const mixed = within(confirm).getByTestId('live-probe-mixed');
    expect(mixed.textContent).toBe(LIVE_PROBE_MIXED_NOTE);
    expect(LIVE_PROBE_MIXED_NOTE).toBe(PLACEMENT_LIVE_BATCH_NOTE);
    expect(document.getElementById(confirm.getAttribute('aria-describedby') ?? '')?.contains(mixed)).toBe(true);
    expect(within(dialog).getByRole('group', { name: '实测连通（消耗额度，需二次确认）' })).toBeTruthy();
    const scope = within(confirm).getByRole('list', { name: '将探测的 executables' });
    expect(within(scope).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['agy', 'codex']);
    expect(within(confirm).getByText(`不在范围：本机 claude（${EXCLUDED_NOTE}）`)).toBeTruthy();
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();

    // 安全缺省：焦点落在「取消」；取消后焦点回到触发按钮
    const cancel = within(confirm).getByRole('button', { name: '取消' });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(local);

    // 含远端设备：同样必须二次确认；Esc 只收起确认面板，不关闭模态
    const remote = within(dialog).getByRole('button', { name: '含远端设备（消耗远端额度）' });
    fireEvent.click(remote);
    const remoteConfirm = within(dialog).getByRole('alertdialog', { name: '确认实测连通 · 含远端设备' });
    expect(within(remoteConfirm).getByText(LIVE_PROBE_WARNING)).toBeTruthy();
    expect(within(remoteConfirm).getByTestId('live-probe-mixed').textContent).toBe(LIVE_PROBE_MIXED_NOTE);
    const remoteScope = within(remoteConfirm).getByRole('list', { name: '将探测的 executables' });
    expect(within(remoteScope).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['agy', 'codex', 'ssh']);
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

  it('确认后才调用 cli_probe({ live: true, executables })：仅本机 = agy / codex；含远端设备 = + ssh；永不含被禁止的 claude', async () => {
    const dialog = await openModal();
    const local = await waitForPoolData();

    fireEvent.click(local);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认实测连通（消耗模型额度）' }));
    expect(hub.ipc.cliProbe).toHaveBeenCalledTimes(1);
    expect(hub.ipc.cliProbe).toHaveBeenLastCalledWith({ live: true, executables: ['agy', 'codex'] });
    expect(within(dialog).queryByRole('alertdialog')).toBeNull();
    await screen.findByText(/上次实测连通 · 仅本机/);

    fireEvent.click(within(dialog).getByRole('button', { name: '含远端设备（消耗远端额度）' }));
    expect(hub.ipc.cliProbe).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认实测连通（消耗远端额度）' }));
    expect(hub.ipc.cliProbe).toHaveBeenCalledTimes(2);
    expect(hub.ipc.cliProbe).toHaveBeenLastCalledWith({ live: true, executables: ['agy', 'codex', 'ssh'] });

    await waitFor(() => expect(document.querySelector('tr[data-probe="ssh"]')).not.toBeNull());
    const sshRow = document.querySelector('tr[data-probe="ssh"]') as HTMLElement;
    expect(within(sshRow).getByText('失败')).toBeTruthy();
    expect(within(sshRow).getByText('NODE_UNAVAILABLE')).toBeTruthy();
    expect(within(sshRow).getByText('9,800 ms')).toBeTruthy();
    expect(within(sshRow).getByText('ssh studio-1 测试任务超时（mock）')).toBeTruthy();
    expect(within(sshRow).getByText('live')).toBeTruthy();
    const agyRow = document.querySelector('tr[data-probe="agy"]') as HTMLElement;
    expect(within(agyRow).getByText('成功')).toBeTruthy();
    expect(within(agyRow).getByText('4,200 ms')).toBeTruthy();
    expect(screen.getByText('实测 · 已消耗额度')).toBeTruthy();
    expect(screen.getByText(/上次实测连通 · 含远端设备/)).toBeTruthy();

    for (const req of probeCalls()) {
      expect(req.live).toBe(true);
      expect(Array.isArray(req.executables)).toBe(true);
      expect(req.executables).not.toContain('claude');
    }
  });

  it('?nodesConfirm=remote（截图用）：打开即展开远端二次确认，但不发起任何探测；Esc 依次收起确认、关闭模态并还焦', async () => {
    window.history.replaceState(null, '', '/?nodesConfirm=remote');
    const dialog = await openModal();
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认实测连通 · 含远端设备' });
    expect(within(confirm).getByText(LIVE_PROBE_WARNING)).toBeTruthy();
    await waitFor(() =>
      expect(
        within(within(confirm).getByRole('list', { name: '将探测的 executables' }))
          .getAllByRole('listitem')
          .map((item) => item.textContent),
      ).toEqual(['agy', 'codex', 'ssh']),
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
  it('热加载元数据 + 放置规则只读徽标 + issues（V-19 error）+ 角色 × 别名 × effort 矩阵；aliases_reload 与 aliases:reloaded 合并', async () => {
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = await openModal();
    await within(dialog).findByText('rev-1');

    const meta = within(dialog).getByLabelText('别名快照元数据');
    expect(within(meta).getByText('2.0')).toBeTruthy();
    expect(within(meta).getByText('D:\\cfg\\model-aliases.json')).toBeTruthy();
    expect(within(meta).getByText(SHA)).toBeTruthy();
    expect(meta.querySelector('[data-field="placement-rules"]')?.textContent).toBe('1 条生效 · 策略只读');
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
    expect(within(v19).getByText(/引用了未声明的节点/)).toBeTruthy();
    expect(within(dialog).getByText(/存在 error 级问题/)).toBeTruthy();

    // 矩阵：claude 默认路由走 studio-1（ssh）；徽标只显示中立传输方式；各档 cliModel / verified / 证据；缺档「不支持」
    const claude = dialog.querySelector('[data-role="claude"]') as HTMLElement;
    expect(claude.querySelector('[data-field="route"]')?.textContent).toBe('opus · xhigh @ studio-1（ssh）');
    const remoteBadge = within(claude).getByText('远端 · SSH');
    expect(remoteBadge.getAttribute('data-transport')).toBe('ssh');
    const opus = claude.querySelector('tr[data-alias="opus"]') as HTMLElement;
    expect(within(opus).getAllByText('claude-opus-5-5')).toHaveLength(3);
    expect(within(opus).getAllByText('live')).toHaveLength(2);
    expect(within(opus).getAllByText('pending')).toHaveLength(1);
    expect(within(opus).getAllByText('ssh@studio-1 · 2026-11-25T03:00:00Z')).toHaveLength(2);
    expect(within(opus).getByText('默认')).toBeTruthy();
    const fable = claude.querySelector('tr[data-alias="fable"]') as HTMLElement;
    expect(within(fable).getAllByText('不支持')).toHaveLength(2);
    const controller = dialog.querySelector('[data-role="controller"]') as HTMLElement;
    expect(controller.querySelector('[data-field="route"]')?.textContent).toBe('hydrogen · low @ local（local）');
    expect(controller.querySelector('[data-transport]')).toBeNull();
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

  it('没有放置规则时元数据显示「全部开放 · 策略只读」', async () => {
    hub.ipc.aliasesSnapshot.mockImplementation(() =>
      Promise.resolve(snapshot({ policies: { placementRules: [], envStripPatterns: [], envStripNames: [] } })),
    );
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = await openModal();
    await within(dialog).findByText('rev-1');
    const meta = within(dialog).getByLabelText('别名快照元数据');
    expect(meta.querySelector('[data-field="placement-rules"]')?.textContent).toBe('全部开放 · 策略只读');
  });

  it('aliases_preview：默认路由预览；切到 claude → node + 完整 CLI 参数（占位符）、envRemoved 仅变量名、warnings；节点选项列出角色全部节点；pending → MODEL_UNVERIFIED', async () => {
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = await openModal();
    await within(dialog).findByText('rev-1');

    await waitFor(() =>
      expect(hub.ipc.aliasesPreview).toHaveBeenCalledWith({
        role: 'controller',
        alias: 'hydrogen',
        effort: 'low',
        node: 'local',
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
        node: 'studio-1',
      }),
    );

    // 节点选项列出角色配置中的全部节点（本机能否运行由放置规则判定，不做写死过滤）；未启用节点不可选
    const nodeSelect = within(dialog).getByRole('combobox', { name: '节点（node）' });
    const nodeOptions = within(nodeSelect).getAllByRole('option') as HTMLOptionElement[];
    expect(nodeOptions.map((option) => [option.value, option.disabled])).toEqual([
      ['local', false],
      ['studio-1', false],
      ['lab-2', true],
    ]);
    const effortSelect = within(dialog).getByRole('combobox', { name: 'Effort（effort）' });
    expect((within(effortSelect).getAllByRole('option') as HTMLOptionElement[]).map((option) => option.textContent)).toEqual([
      'high · live',
      'xhigh · live',
      'max · pending',
    ]);

    await waitFor(() =>
      expect(within(dialog).getByLabelText('完整命令行').textContent).toBe(
        'ssh studio-1 -- claude --print --model claude-opus-5-5 --effort xhigh --prompt-file <promptFile> --project <remoteProject>',
      ),
    );
    const args = within(dialog).getByRole('list', { name: 'args 逐项' });
    expect(within(args).getAllByRole('listitem')).toHaveLength(REMOTE_ARGS.length);
    expect(
      Array.from(args.querySelectorAll('li[data-placeholder="true"]')).map((item) => item.querySelector('code')?.textContent),
    ).toEqual(['<promptFile>', '<remoteProject>']);
    expect(within(dialog).getByText('file-ref（--prompt-file）')).toBeTruthy();
    expect(within(dialog).getByText(SSH_PATH)).toBeTruthy();
    const removed = within(dialog).getByRole('list', { name: 'envRemoved 变量名' });
    expect(within(removed).getAllByRole('listitem').map((item) => item.textContent)).toEqual(ENV_REMOVED);
    expect(removed.textContent).not.toContain('=');
    expect(within(within(dialog).getByRole('list', { name: 'warnings' })).getByText(/远端执行：消耗 studio-1 额度/)).toBeTruthy();
    expect(args.textContent).not.toContain('--confirm');

    // pending 档：解析器拒绝（MODEL_UNVERIFIED），以错误码展示，不降级、不改写选择
    fireEvent.change(effortSelect, { target: { value: 'max' } });
    await within(dialog).findByText('MODEL_UNVERIFIED');
    expect(hub.ipc.aliasesPreview).toHaveBeenLastCalledWith({ role: 'claude', alias: 'opus', effort: 'max', node: 'studio-1' });
    expect((effortSelect as HTMLSelectElement).value).toBe('max');
  });
});

/* ───────────────────────── 安全策略 · 放置规则编辑器（M0-F04） ───────────────────────── */

describe('NodesModal ·「安全策略」页 · 放置规则编辑器', () => {
  it('空态「全部开放」+ 自定义 CLI 匹配说明；新增第一条规则 → 编辑条件与效果（需确认提示）→ 保存为自定义规则', async () => {
    hub.ipc.policyUpdate.mockImplementation(echoPolicy);
    const dialog = await openPolicyTab([], 'standard');
    const section = rulesSection(dialog);
    expect(section.getAttribute('data-rules')).toBe('0');

    // 空态：全部开放，只有「添加第一条规则」入口，没有保存 / 放弃按钮
    const empty = section.querySelector('[data-empty="rules"]') as HTMLElement;
    expect(within(empty).getByText(OPEN_POLICY_TITLE)).toBeTruthy();
    expect(empty.textContent).toContain('已配置的工具都可以在本机与所有远端设备上运行');
    expect(section.querySelector('[data-note="custom-driver"]')?.textContent).toBe(CUSTOM_DRIVER_RULE_HINT);
    expect(within(section).queryByRole('button', { name: '保存规则' })).toBeNull();
    expect(within(section).queryByRole('button', { name: '放弃修改' })).toBeNull();
    expect(dialog.querySelector('[data-testid="preset-clears-rules"]')).toBeNull();
    expect(dialog.querySelector('[data-testid="strict-allowlist-activation"]')).toBeNull();

    // 新增：缺省为「本机 · 允许 · 已启用」的用户规则（不会误锁全部本机工具），条件留空时提示对全部工具生效
    fireEvent.click(within(section).getByRole('button', { name: '添加第一条规则' }));
    expect(section.querySelector('[data-empty="rules"]')).toBeNull();
    const [card] = ruleCards(section);
    expect(card.getAttribute('data-rule')).toBe('rule-1');
    expect([card.getAttribute('data-origin'), card.getAttribute('data-effect'), card.getAttribute('data-enabled')]).toEqual([
      'user',
      'allow',
      'true',
    ]);
    expect(ruleLabel(card)).toBe('规则 1：本机 · 全部工具 → 允许');
    expect(card.querySelector('[data-badge="migrated"]')).toBeNull();
    expect(card.querySelector('[data-note="unconditional"]')?.textContent).toContain('会对本机');
    expect(card.querySelector('[data-note="blanket-deny"]')).toBeNull();
    expect(section.getAttribute('data-dirty')).toBe('true');
    expect(within(section).getByText('有未保存的修改')).toBeTruthy();
    const save = within(section).getByRole('button', { name: '保存规则' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);

    // 高风险（m3）：改为「禁止」且没有任何条件 → 警告 + 须勾选确认（或补充条件）才能保存
    fireEvent.change(within(card).getByLabelText('效果'), { target: { value: 'deny' } });
    expect(ruleLabel(card)).toBe('规则 1：本机 · 全部工具 → 禁止');
    expect(card.querySelector('[data-note="unconditional"]')).toBeNull();
    expect(card.querySelector('[data-note="blanket-deny"]')?.textContent).toContain('会禁止本机上的全部工具运行');
    expect(section.querySelector('[data-note="blanket-deny-pending"]')).not.toBeNull();
    expect(save.disabled).toBe(true);
    const ack = within(card).getByRole('checkbox', { name: '我确认要禁止本机上的全部工具' }) as HTMLInputElement;
    expect(ack.checked).toBe(false);
    fireEvent.click(ack);
    expect(ack.checked).toBe(true);
    expect(section.querySelector('[data-note="blanket-deny-pending"]')).toBeNull();
    expect(save.disabled).toBe(false);

    // 编辑：填写可执行文件后不再是无条件规则（高风险警告消失）；候选值来自已知的本机工具与厂商
    const executable = within(card).getByLabelText('可执行文件');
    await waitFor(() => expect(datalistValues(executable)).toEqual(['agy', 'codex', 'claude']));
    expect(datalistValues(within(card).getByLabelText('厂商（provider）'))).toEqual(['google', 'openai', 'anthropic']);
    fireEvent.change(executable, { target: { value: 'codex' } });
    expect(ruleLabel(card)).toBe('规则 1：本机 · 可执行文件 codex → 禁止');
    expect(card.querySelector('[data-note="unconditional"]')).toBeNull();
    expect(card.querySelector('[data-note="blanket-deny"]')).toBeNull();
    expect(card.querySelector('[data-note="confirm-effect"]')).toBeNull();

    // 清空条件后需重新确认（之前的勾选随规则修改失效）
    fireEvent.change(executable, { target: { value: '' } });
    expect((within(card).getByRole('checkbox', { name: '我确认要禁止本机上的全部工具' }) as HTMLInputElement).checked).toBe(false);
    expect(save.disabled).toBe(true);
    fireEvent.change(executable, { target: { value: 'codex' } });
    expect(save.disabled).toBe(false);

    // 「需确认」效果：说明运行时确认弹窗尚未接入，配置照常保存
    fireEvent.change(within(card).getByLabelText('效果'), { target: { value: 'confirm' } });
    expect(card.getAttribute('data-effect')).toBe('confirm');
    expect(ruleLabel(card)).toBe('规则 1：本机 · 可执行文件 codex → 需确认');
    expect(card.querySelector('[data-note="confirm-effect"]')?.textContent).toBe(CONFIRM_EFFECT_NOTE);
    fireEvent.change(within(card).getByLabelText('说明'), { target: { value: '  codex 在本机运行前先确认  ' } });

    // 保存：规范化（去空白、省略空条件）后一次提交，切换为自定义规则
    fireEvent.click(within(section).getByRole('button', { name: '保存规则' }));
    await waitFor(() => expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(1));
    expect(hub.ipc.policyUpdate).toHaveBeenCalledWith({
      id: 'custom',
      rules: {
        placementRules: [
          {
            id: 'rule-1',
            enabled: true,
            selector: { deviceScope: 'local', executable: 'codex' },
            effect: 'confirm',
            origin: 'user',
            reason: 'codex 在本机运行前先确认',
          },
        ],
      },
      passthroughAllowlist: {},
    });
    await waitFor(() => expect(dialog.querySelector('.pol-tab')?.getAttribute('data-policy-preset')).toBe('custom'));
    expect(within(dialog).getByRole('radio', { name: /自定义规则/ }).getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(within(section).getByText('1 条已启用')).toBeTruthy());
    expect(section.getAttribute('data-dirty')).toBeNull();
    expect(ruleCards(section)[0].getAttribute('data-effect')).toBe('confirm');
    expect(within(dialog).getByTestId('preset-clears-rules').textContent).toContain('当前 1 条放置规则将被清除');
    expect(toastText()).toContain('放置规则已保存');
  });

  it('迁移规则：「迁移」徽标 + 引导横幅；上移 / 下移、启停、删除与放弃修改只改草稿；横幅「全部停用」一次保存', async () => {
    hub.ipc.policyUpdate.mockImplementation(echoPolicy);
    const dialog = await openPolicyTab([MIGRATED_RULE, USER_RULE]);
    const section = rulesSection(dialog);

    const banner = within(section).getByRole('region', { name: '已保留 1 条由旧版设置迁移的规则' });
    expect(banner.getAttribute('data-migrated')).toBe('1');
    expect(banner.textContent).toContain(`「${MIGRATED_BADGE}」`);

    let cards = ruleCards(section);
    expect(ruleIds(section)).toEqual(['migrated-local-anthropic', 'user-codex-remote']);
    expect(cards[0].className).toContain('is-migrated');
    expect(cards[0].getAttribute('data-origin')).toBe('migrated');
    expect(within(cards[0]).getByText(MIGRATED_BADGE).getAttribute('data-badge')).toBe('migrated');
    expect(cards[1].querySelector('[data-badge="migrated"]')).toBeNull();
    expect(cards.map(ruleLabel)).toEqual([
      '规则 1：本机 · 厂商 anthropic → 禁止',
      '规则 2：远端设备 · 可执行文件 codex → 允许',
    ]);
    expect(within(section).getByText('2 条已启用')).toBeTruthy();

    // 首条不能再上移、末条不能再下移
    expect((within(cards[0]).getByRole('button', { name: '上移规则 1' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(cards[1]).getByRole('button', { name: '下移规则 2' }) as HTMLButtonElement).disabled).toBe(true);

    // 下移：匹配优先级随序号变化；有未保存的修改时横幅的一键处理锁定
    fireEvent.click(within(cards[0]).getByRole('button', { name: '下移规则 1' }));
    cards = ruleCards(section);
    expect(ruleIds(section)).toEqual(['user-codex-remote', 'migrated-local-anthropic']);
    expect(ruleLabel(cards[1])).toBe('规则 2：本机 · 厂商 anthropic → 禁止');
    expect(within(section).getByText('有未保存的修改')).toBeTruthy();
    expect((within(banner).getByRole('button', { name: '全部停用' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(banner).getByRole('button', { name: '全部删除' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(banner).getByText('请先保存或放弃当前对规则的修改。')).toBeTruthy();

    // 上移回原位：与已保存的规则相同，不再有未保存的修改
    fireEvent.click(within(cards[1]).getByRole('button', { name: '上移规则 2' }));
    expect(ruleIds(section)).toEqual(['migrated-local-anthropic', 'user-codex-remote']);
    expect(within(section).getByText('2 条已启用')).toBeTruthy();
    expect(within(banner).queryByText('请先保存或放弃当前对规则的修改。')).toBeNull();

    // 启停
    cards = ruleCards(section);
    const toggle = within(cards[1]).getByRole('switch', { name: '启用规则 2' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(cards[1].getAttribute('data-enabled')).toBe('false');
    expect(cards[1].className).toContain('is-disabled');

    // 删除
    fireEvent.click(within(cards[1]).getByRole('button', { name: '删除规则 2' }));
    expect(ruleIds(section)).toEqual(['migrated-local-anthropic']);

    // 放弃修改：回到已保存的规则
    fireEvent.click(within(section).getByRole('button', { name: '放弃修改' }));
    cards = ruleCards(section);
    expect(ruleIds(section)).toEqual(['migrated-local-anthropic', 'user-codex-remote']);
    expect(cards[1].getAttribute('data-enabled')).toBe('true');
    expect(hub.ipc.policyUpdate).not.toHaveBeenCalled();

    // 横幅「全部停用」：只停用已启用的迁移规则，其余规则原样保存
    fireEvent.click(within(banner).getByRole('button', { name: '全部停用' }));
    await waitFor(() => expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(1));
    expect(hub.ipc.policyUpdate).toHaveBeenCalledWith({
      id: 'custom',
      rules: { placementRules: [{ ...MIGRATED_RULE, enabled: false }, USER_RULE] },
      passthroughAllowlist: {},
    });
    await waitFor(() => expect(within(section).queryByRole('region', { name: /迁移的规则/ })).toBeNull());
    cards = ruleCards(section);
    expect(cards[0].getAttribute('data-enabled')).toBe('false');
    expect(within(cards[0]).getByText(MIGRATED_BADGE)).toBeTruthy(); // 停用后仍保留「迁移」徽标
    expect(within(section).getByText('1 条已启用')).toBeTruthy();
    expect(toastText()).toContain('已停用迁移规则');
  });

  it('PolicyConfirmGate 两步确认：保存规则需服务端确认；取消保留草稿且不报错；再次保存并「确认保存」后带回摘要', async () => {
    hub.ipc.policyUpdate
      .mockRejectedValueOnce(policyChallenge())
      .mockRejectedValueOnce(policyChallenge())
      .mockImplementationOnce(echoPolicy);
    const dialog = await openPolicyTab([MIGRATED_RULE]);
    const section = rulesSection(dialog);

    // 关闭迁移横幅：只隐藏引导，不改规则
    fireEvent.click(within(section).getByRole('button', { name: '关闭迁移提示' }));
    expect(within(section).queryByRole('region', { name: /迁移的规则/ })).toBeNull();
    expect(ruleIds(section)).toEqual(['migrated-local-anthropic']);

    // 追加一条规则（优先级最低）：任意设备 · 模型通配
    fireEvent.click(within(section).getByRole('button', { name: '添加规则' }));
    const added = ruleCards(section)[1];
    expect(added.getAttribute('data-rule')).toBe('rule-2');
    fireEvent.change(within(added).getByLabelText('设备范围'), { target: { value: 'any' } });
    fireEvent.change(within(added).getByLabelText('模型'), { target: { value: 'gpt-*' } });
    fireEvent.change(within(added).getByLabelText('效果'), { target: { value: 'deny' } });
    expect(ruleLabel(added)).toBe('规则 2：任意设备 · 模型 gpt-* → 禁止');

    const save = within(section).getByRole('button', { name: '保存规则' }) as HTMLButtonElement;
    fireEvent.click(save);
    const gate = await within(dialog).findByRole('alertdialog', { name: /保存安全策略.*自定义规则/ });
    expect(gate.className).toContain('pol-confirm');
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST);
    expect(
      within(within(gate).getByRole('list', { name: '本次变更' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['放置规则：1 条 → 2 条']);
    // 等待确认期间其余控件锁定
    expect(within(dialog).getByText('等待确认…')).toBeTruthy();
    expect(save.disabled).toBe(true);
    expect((within(added).getByLabelText('模型') as HTMLInputElement).disabled).toBe(true);
    expect(section.querySelector('form.pol-rules-form')?.getAttribute('aria-busy')).toBe('true');
    expect(dialog.querySelector('.pol-presets')?.getAttribute('aria-busy')).toBe('true');
    // F02 R2 N1 反向断言：整页根容器、各分区与分区标题本身不标 aria-busy（只标被锁定的交互区域）
    const root = dialog.querySelector('.pol-tab') as HTMLElement;
    expect(root.getAttribute('aria-busy')).toBeNull();
    const sections = Array.from(root.querySelectorAll('section'));
    expect(sections.length).toBeGreaterThanOrEqual(3);
    for (const item of sections) expect(item.getAttribute('aria-busy')).toBeNull();
    const headings = Array.from(root.querySelectorAll('section.np-section > .np-section-head > h3'));
    expect(headings.map((heading) => heading.textContent)).toEqual(['安全策略预设', '放置规则', '环境变量透传白名单']);
    for (const heading of headings) {
      expect(heading.getAttribute('aria-busy')).toBeNull();
      expect(heading.closest('[aria-busy="true"]')).toBeNull();
    }

    // 取消：策略保持原样，草稿保留以便继续修改；不写保存错误
    fireEvent.click(within(gate).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(within(dialog).queryByRole('alertdialog')).toBeNull());
    expect(ruleIds(section)).toEqual(['migrated-local-anthropic', 'rule-2']);
    expect(within(section).getByText('有未保存的修改')).toBeTruthy();
    expect(dialog.querySelector('.pol-save-error')).toBeNull();
    expect(save.disabled).toBe(false);
    expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(1);
    expect(toastText()).not.toContain('放置规则已保存');

    // 再次保存 → 确认：带回服务端摘要，以新策略为准
    fireEvent.click(save);
    const again = await within(dialog).findByRole('alertdialog', { name: /保存安全策略/ });
    fireEvent.click(within(again).getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(within(dialog).queryByRole('alertdialog')).toBeNull());
    expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(3);
    expect(hub.ipc.policyUpdate).toHaveBeenLastCalledWith({
      id: 'custom',
      rules: {
        placementRules: [
          MIGRATED_RULE,
          { id: 'rule-2', enabled: true, selector: { deviceScope: 'any', model: 'gpt-*' }, effect: 'deny', origin: 'user' },
        ],
      },
      passthroughAllowlist: {},
      confirm: { reason: 'policy_change', digest: DIGEST },
    });
    await waitFor(() => expect(within(section).getByText('2 条已启用')).toBeTruthy());
    expect(section.getAttribute('data-dirty')).toBeNull();
    expect(toastText()).toContain('放置规则已保存');
  });

  it('指定设备：设备 ID 必填（未填写或条件含空白时禁止保存）；设备候选只来自远端节点', async () => {
    const dialog = await openPolicyTab([RULE_LOCAL_DENY]);
    const section = rulesSection(dialog);
    expect(within(dialog).getByTestId('preset-clears-rules').textContent).toContain('当前 1 条放置规则将被清除');

    const [card] = ruleCards(section);
    fireEvent.change(within(card).getByLabelText('设备范围'), { target: { value: 'device' } });
    const device = within(card).getByLabelText('设备 ID') as HTMLInputElement;
    expect(device.getAttribute('aria-invalid')).toBe('true');
    await waitFor(() => expect(datalistValues(device)).toEqual(['studio-1', 'lab-2']));
    expect(within(card).getByRole('alert').textContent).toBe('请填写设备 ID');
    expect(within(section).getByText('请先修正标出的问题再保存。')).toBeTruthy();
    const save = within(section).getByRole('button', { name: '保存规则' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(device, { target: { value: 'studio-1' } });
    expect(device.getAttribute('aria-invalid')).toBeNull();
    expect(within(card).queryByRole('alert')).toBeNull();
    expect(ruleLabel(card)).toBe('规则 1：设备 studio-1 · 厂商 anthropic → 禁止');
    expect(save.disabled).toBe(false);

    // m4：出错的输入框标 aria-invalid 并以错误文案为描述；字段容器（不可聚焦）不挂 aria-describedby
    const executable = within(card).getByLabelText('可执行文件') as HTMLInputElement;
    expect(executable.getAttribute('aria-invalid')).toBeNull();
    fireEvent.change(executable, { target: { value: 'my tool' } });
    const alert = within(card).getByRole('alert');
    expect(alert.textContent).toBe('可执行文件名不能包含空白');
    expect(executable.getAttribute('aria-invalid')).toBe('true');
    expect(executable.getAttribute('aria-describedby')).toBe(alert.id);
    expect(within(card).getByLabelText('模型').getAttribute('aria-invalid')).toBeNull();
    expect(within(card).getByLabelText('厂商（provider）').getAttribute('aria-invalid')).toBeNull();
    expect(card.querySelector('.pol-rule-fields')?.hasAttribute('aria-describedby')).toBe(false);
    expect(save.disabled).toBe(true);

    fireEvent.change(within(card).getByLabelText('厂商（provider）'), { target: { value: 'open ai' } });
    expect(within(card).getByLabelText('厂商（provider）').getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(within(card).getByLabelText('模型'), { target: { value: 'gpt 5' } });
    expect(within(card).getByLabelText('模型').getAttribute('aria-invalid')).toBe('true');

    fireEvent.click(within(section).getByRole('button', { name: '放弃修改' }));
    expect(ruleLabel(ruleCards(section)[0])).toBe('规则 1：本机 · 厂商 anthropic → 禁止');
    expect(within(section).queryByText('请先修正标出的问题再保存。')).toBeNull();
    expect(hub.ipc.policyUpdate).not.toHaveBeenCalled();
  });

  it('m1：有未保存的规则草稿时单独保存透传白名单，草稿原样保留（按已保存规则的内容比对，不按对象引用）', async () => {
    // 回显时深拷贝：模拟后端返回全新的策略对象（规则内容不变、引用全新）
    hub.ipc.policyUpdate.mockImplementation((req: PolicyUpdateReq) => echoPolicy(JSON.parse(JSON.stringify(req)) as PolicyUpdateReq));
    const dialog = await openPolicyTab([RULE_LOCAL_DENY]);
    const section = rulesSection(dialog);

    // 规则草稿：只针对 claude
    fireEvent.change(within(ruleCards(section)[0]).getByLabelText('可执行文件'), { target: { value: 'claude' } });
    expect(section.getAttribute('data-dirty')).toBe('true');

    // 单独保存 codex 的透传白名单
    const row = await waitFor(() => {
      const el = dialog.querySelector<HTMLFormElement>('form.pol-pass-row[data-driver="codex"]');
      if (!el) throw new Error('透传白名单行未渲染');
      return el;
    });
    fireEvent.change(within(row).getByRole('textbox'), { target: { value: 'OPENAI_API_KEY' } });
    fireEvent.click(within(row).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(1));
    expect(hub.ipc.policyUpdate).toHaveBeenCalledWith({
      id: 'custom',
      rules: { placementRules: [RULE_LOCAL_DENY] },
      passthroughAllowlist: { codex: ['OPENAI_API_KEY'] },
    });
    await waitFor(() => expect(toastText()).toContain('透传白名单已保存'));
    await waitFor(() => expect((within(row).getByRole('textbox') as HTMLInputElement).value).toBe('OPENAI_API_KEY'));

    // 已保存规则的内容未变：草稿保留，仍提示有未保存的修改
    expect(section.getAttribute('data-dirty')).toBe('true');
    expect(within(section).getByText('有未保存的修改')).toBeTruthy();
    expect((within(ruleCards(section)[0]).getByLabelText('可执行文件') as HTMLInputElement).value).toBe('claude');

    // 随后保存规则：保留刚保存的白名单；规则内容变化后草稿以后端返回为准
    fireEvent.click(within(section).getByRole('button', { name: '保存规则' }));
    await waitFor(() => expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(2));
    expect(hub.ipc.policyUpdate).toHaveBeenLastCalledWith({
      id: 'custom',
      rules: { placementRules: [{ ...RULE_LOCAL_DENY, selector: { ...RULE_LOCAL_DENY.selector, executable: 'claude' } }] },
      passthroughAllowlist: { codex: ['OPENAI_API_KEY'] },
    });
    await waitFor(() => expect(section.getAttribute('data-dirty')).toBeNull());
    expect(ruleLabel(ruleCards(section)[0])).toBe('规则 1：本机 · 可执行文件 claude · 厂商 anthropic → 禁止');
  });

  it('m2：严格隔离 + 迁移规则 + 已保留透传白名单：提示保存规则后白名单生效；切换到标准模式会清除规则（含迁移规则）', async () => {
    const dialog = await openPolicyTab([MIGRATED_RULE], 'strict', { codex: ['OPENAI_API_KEY'] });
    const section = rulesSection(dialog);

    const clears = within(dialog).getByTestId('preset-clears-rules');
    expect(clears.textContent).toContain('标准模式不带放置规则');
    expect(clears.textContent).not.toContain('严格隔离');
    expect(clears.textContent).toContain('当前 1 条放置规则将被清除，其中 1 条为迁移规则');

    // 迁移横幅可见：提示处理迁移规则 / 保存规则会切换为自定义规则，已保留的透传白名单随之生效
    expect(within(section).getByRole('region', { name: '已保留 1 条由旧版设置迁移的规则' })).toBeTruthy();
    const note = within(section).getByTestId('strict-allowlist-activation');
    expect(note.textContent).toContain('当前为严格隔离');
    expect(note.textContent).toContain('1 个工具');
    expect(note.textContent).toContain('透传白名单会随之生效');

    // 关闭横幅且没有未保存的修改：不再提示；修改规则草稿后在规则操作区再次提示
    fireEvent.click(within(section).getByRole('button', { name: '关闭迁移提示' }));
    expect(within(section).queryByTestId('strict-allowlist-activation')).toBeNull();
    fireEvent.click(within(ruleCards(section)[0]).getByRole('switch', { name: '启用规则 1' }));
    expect(within(section).getByTestId('strict-allowlist-activation')).toBeTruthy();
    expect(hub.ipc.policyUpdate).not.toHaveBeenCalled();
  });

  it('m2：严格隔离但没有透传白名单时不提示白名单生效；仍提示切换到标准模式会清除迁移规则', async () => {
    const dialog = await openPolicyTab([MIGRATED_RULE], 'strict', { codex: [] });
    const section = rulesSection(dialog);
    expect(within(section).getByRole('region', { name: '已保留 1 条由旧版设置迁移的规则' })).toBeTruthy();
    expect(within(section).queryByTestId('strict-allowlist-activation')).toBeNull();
    expect(within(dialog).getByTestId('preset-clears-rules').textContent).toContain('其中 1 条为迁移规则');
  });

  /* ── F04 R2 m3：保存进行中（busy）锁定与防连点 ── */

  /** policy_update 挂起，直到测试调用 `release()` 才以请求回显落定（模拟慢速保存）。 */
  function holdPolicyUpdate(): { release: () => void } {
    const pending: Array<() => void> = [];
    hub.ipc.policyUpdate.mockImplementation(
      (req: PolicyUpdateReq) =>
        new Promise<PolicyProfile>((done) => {
          pending.push(() => void echoPolicy(req).then(done));
        }),
    );
    return { release: () => pending.splice(0).forEach((fn) => fn()) };
  }

  /** 规则卡片内的全部交互控件（启停 / 排序 / 删除 / 条件字段）。 */
  function cardControls(card: HTMLElement): (HTMLButtonElement | HTMLInputElement | HTMLSelectElement)[] {
    return Array.from(card.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button, input, select'));
  }

  function presetRadios(dialog: HTMLElement): HTMLButtonElement[] {
    return Array.from(dialog.querySelectorAll<HTMLButtonElement>('.pol-presets [role="radio"]'));
  }

  it('F04 R2 m3：保存规则进行中锁定全部编辑与保存入口；连点 / 重复提交 / 其它入口都不会再发出 policy_update，落定后解锁', async () => {
    const hold = holdPolicyUpdate();
    const dialog = await openPolicyTab([RULE_LOCAL_DENY], 'custom', { codex: ['OPENAI_API_KEY'] });
    const section = rulesSection(dialog);
    const passRow = await waitFor(() => {
      const el = dialog.querySelector<HTMLFormElement>('form.pol-pass-row[data-driver="codex"]');
      if (!el) throw new Error('透传白名单行未渲染');
      return el;
    });

    // 草稿：追加一条「本机 · codex → 允许」
    fireEvent.click(within(section).getByRole('button', { name: '添加规则' }));
    const added = ruleCards(section)[1];
    fireEvent.change(within(added).getByLabelText('可执行文件'), { target: { value: 'codex' } });
    expect(ruleLabel(added)).toBe('规则 2：本机 · 可执行文件 codex → 允许');
    const form = section.querySelector('form.pol-rules-form') as HTMLFormElement;
    const save = within(section).getByRole('button', { name: '保存规则' }) as HTMLButtonElement;
    const discard = within(section).getByRole('button', { name: '放弃修改' }) as HTMLButtonElement;
    const addRule = within(section).getByRole('button', { name: '添加规则' }) as HTMLButtonElement;
    expect([save.disabled, discard.disabled, addRule.disabled]).toEqual([false, false, false]);
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(presetRadios(dialog).every((radio) => !radio.disabled)).toBe(true);

    // 连点「保存规则」+ 回车重复提交：首次点击即进入保存中，其余全部被拦下
    fireEvent.click(save);
    fireEvent.click(save);
    fireEvent.submit(form);
    await waitFor(() => expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(1));
    expect(within(dialog).getByText('正在保存…')).toBeTruthy();

    // 保存中：保存 / 放弃 / 添加、每条规则的全部控件、预设单选与透传白名单都禁用；被锁定的交互区域标 aria-busy
    expect(save.disabled).toBe(true);
    expect(discard.disabled).toBe(true);
    expect(addRule.disabled).toBe(true);
    expect(form.getAttribute('aria-busy')).toBe('true');
    for (const card of ruleCards(section)) {
      const controls = cardControls(card);
      expect(controls.length).toBeGreaterThanOrEqual(8);
      for (const control of controls) expect(control.disabled).toBe(true);
    }
    const presets = presetRadios(dialog);
    expect(presets.length).toBeGreaterThan(1);
    for (const radio of presets) expect(radio.disabled).toBe(true);
    expect(dialog.querySelector('.pol-presets')?.getAttribute('aria-busy')).toBe('true');
    expect((within(passRow).getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
    for (const button of within(passRow).getAllByRole('button')) expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(dialog.querySelector('.pol-pass-list')?.getAttribute('aria-busy')).toBe('true');

    // 保存中点击其它入口：草稿不变，也不会发出新的保存请求
    fireEvent.click(within(ruleCards(section)[1]).getByRole('button', { name: '删除规则 2' }));
    fireEvent.click(within(ruleCards(section)[0]).getByRole('switch', { name: '启用规则 1' }));
    fireEvent.click(addRule);
    fireEvent.click(discard);
    const otherPreset = presets.find((radio) => radio.getAttribute('aria-checked') === 'false');
    if (!otherPreset) throw new Error('缺少未选中的预设');
    fireEvent.click(otherPreset);
    fireEvent.submit(passRow);
    expect(ruleIds(section)).toEqual(['fixture-local-deny', 'rule-2']);
    expect(ruleCards(section)[0].getAttribute('data-enabled')).toBe('true');
    expect(section.getAttribute('data-dirty')).toBe('true');
    expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(1);

    // 落定：以唯一一次请求的回显为准，界面解锁；只提示一次保存成功
    await act(async () => {
      hold.release();
    });
    await waitFor(() => expect(within(section).getByText('2 条已启用')).toBeTruthy());
    expect(hub.ipc.policyUpdate).toHaveBeenCalledExactlyOnceWith({
      id: 'custom',
      rules: {
        placementRules: [
          RULE_LOCAL_DENY,
          { id: 'rule-2', enabled: true, selector: { deviceScope: 'local', executable: 'codex' }, effect: 'allow', origin: 'user' },
        ],
      },
      passthroughAllowlist: { codex: ['OPENAI_API_KEY'] },
    });
    expect(within(dialog).queryByText('正在保存…')).toBeNull();
    expect(section.getAttribute('data-dirty')).toBeNull();
    expect(form.getAttribute('aria-busy')).toBeNull();
    expect(dialog.querySelector('.pol-presets')?.getAttribute('aria-busy')).toBeNull();
    expect((within(section).getByRole('button', { name: '添加规则' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(ruleCards(section)[0]).getByRole('switch', { name: '启用规则 1' }) as HTMLButtonElement).disabled).toBe(false);
    expect(presetRadios(dialog).every((radio) => !radio.disabled)).toBe(true);
    expect((within(passRow).getByRole('textbox') as HTMLInputElement).disabled).toBe(false);
    expect(toastText().split('放置规则已保存')).toHaveLength(2);
  });

  it('F04 R2 m3：迁移横幅一键处理进行中，「全部停用 / 全部删除」与规则控件禁用；连点只提交一次', async () => {
    const hold = holdPolicyUpdate();
    const dialog = await openPolicyTab([MIGRATED_RULE, USER_RULE]);
    const section = rulesSection(dialog);
    const banner = within(section).getByRole('region', { name: '已保留 1 条由旧版设置迁移的规则' });
    const disableAll = within(banner).getByRole('button', { name: '全部停用' }) as HTMLButtonElement;
    const removeAll = within(banner).getByRole('button', { name: '全部删除' }) as HTMLButtonElement;
    expect([disableAll.disabled, removeAll.disabled]).toEqual([false, false]);

    fireEvent.click(disableAll);
    fireEvent.click(disableAll);
    fireEvent.click(removeAll);
    await waitFor(() => expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(1));
    expect(within(dialog).getByText('正在保存…')).toBeTruthy();
    expect([disableAll.disabled, removeAll.disabled]).toEqual([true, true]);
    for (const card of ruleCards(section)) {
      for (const control of cardControls(card)) expect(control.disabled).toBe(true);
    }
    expect(section.querySelector('form.pol-rules-form')?.getAttribute('aria-busy')).toBe('true');
    // 规则本身在落定前保持原样（不做乐观更新）
    expect(ruleCards(section)[0].getAttribute('data-enabled')).toBe('true');

    await act(async () => {
      hold.release();
    });
    await waitFor(() => expect(within(section).queryByRole('region', { name: /迁移的规则/ })).toBeNull());
    expect(hub.ipc.policyUpdate).toHaveBeenCalledExactlyOnceWith({
      id: 'custom',
      rules: { placementRules: [{ ...MIGRATED_RULE, enabled: false }, USER_RULE] },
      passthroughAllowlist: {},
    });
    expect(ruleIds(section)).toEqual(['migrated-local-anthropic', 'user-codex-remote']);
    expect(ruleCards(section)[0].getAttribute('data-enabled')).toBe('false');
    expect(within(dialog).queryByText('正在保存…')).toBeNull();
    expect(toastText()).toContain('已停用迁移规则');
    expect(toastText()).not.toContain('已删除迁移规则');
  });
});

/* ───────────────────────── 隔离引用（M2-FE-06 · N4） ───────────────────────── */

describe('NodesModal ·「隔离引用」页（remote_iso_gc · remote_job_discard · N4）', () => {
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

    // 只读盘点不触发任何删除 / 远端写操作
    expect(hub.ipc.remoteJobDiscard).not.toHaveBeenCalled();
    expect(hub.ipc.remoteJobCancel).not.toHaveBeenCalled();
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
    expect(candidates.map((ref) => ref.remoteJobId)).toEqual(['task-done', 'task-unsure']);
    const selected = new Set(candidates.map((ref) => discardKey(ref)));
    expect(buildDiscardTargets(candidates, selected)).toEqual([
      { projectId: ISO_PROJECT, refName: REF_DONE.refName, remoteJobId: 'task-done' },
    ]);
  });

  it('远端任务清理（remote_job_discard）与取消（remote_job_cancel）都必须经二次确认，传输 ID 取活跃远端通道', async () => {
    const dialog = await openIsoTab();
    const discard = isoGroup(dialog, 'discard');
    expect((within(discard).getByRole('button', { name: /清理所选远端任务（0）/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    const unsureBox = within(discard).getByRole('checkbox', { name: '清理远端任务 task-unsure' }) as HTMLInputElement;
    expect(unsureBox.disabled).toBe(true);
    const unsureRow = discard.querySelector<HTMLElement>('tr[data-remote-job="task-unsure"]') as HTMLElement;
    expect(within(unsureRow).getByText('隔离引用尚未释放 / 回收')).toBeTruthy();

    fireEvent.click(within(discard).getByRole('checkbox', { name: '清理远端任务 task-done' }));
    fireEvent.click(within(discard).getByRole('button', { name: /清理所选远端任务（1）/ }));
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认清理远端任务' });
    expect(
      within(within(confirm).getByRole('list', { name: '将清理的远端任务' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['task-done']);
    expect(hub.ipc.remoteJobDiscard).not.toHaveBeenCalled();

    fireEvent.click(within(confirm).getByRole('button', { name: '确认清理 1 个远端任务' }));
    await waitFor(() => expect(hub.ipc.remoteJobDiscard).toHaveBeenCalledTimes(1));
    expect(hub.ipc.remoteJobDiscard).toHaveBeenCalledWith({
      transportId: 'ssh',
      req: {
        confirmed: true,
        targets: [{ projectId: ISO_PROJECT, refName: REF_DONE.refName, remoteJobId: 'task-done' }],
      },
    });
    const result = await within(dialog).findByRole('group', { name: '远端任务清理结果' });
    expect(result.textContent).toContain('已清理 1 个：task-done');

    // kept_uncertain：取消远端任务 → 二次确认 → remote_job_cancel({ spanId })
    fireEvent.click(
      within(isoRow(isoGroup(dialog, 'kept'), REF_UNSURE.refName)).getByRole('button', { name: '取消远端任务…' }),
    );
    const cancelConfirm = within(dialog).getByRole('alertdialog', { name: '确认取消远端任务' });
    expect(hub.ipc.remoteJobCancel).not.toHaveBeenCalled();
    fireEvent.click(within(cancelConfirm).getByRole('button', { name: '确认取消远端任务' }));
    await waitFor(() => expect(hub.ipc.remoteJobCancel).toHaveBeenCalledTimes(1));
    expect(hub.ipc.remoteJobCancel).toHaveBeenCalledWith({ transportId: 'ssh', req: { spanId: 'sp-unsure' } });
    await within(dialog).findByText(/已请求取消远端任务 task-unsure/);

    // 远端写操作都不会触发隔离引用删除
    expect(isoCalls().every((req) => req.dryRun)).toBe(true);
  });
});

/* ───────────────────────── 远端通道不可用插画（M2-FE-06 · IMG-01） ───────────────────────── */

describe('NodesModal ·「设备状态」页 · 远端通道离线插画', () => {
  it('仍有可用的远端通道（ssh 就绪且节点在线）：不显示插画', async () => {
    const dialog = await openModal();
    await waitForPoolData();
    await screen.findByRole('table', { name: '远端通道' });
    expect(dialog.querySelector('[data-transport-offline]')).toBeNull();
    expect(dialog.querySelector('img')).toBeNull();
  });

  it('全部远端通道不可用（ssh state = missing · lan 未报告）：通道表上方显示离线插画（只渲染装饰性 img）与 HTML 文案', async () => {
    hub.ipc.cliStatus.mockImplementation(() =>
      Promise.resolve(
        CLI.map(
          (item): CliStatus =>
            item.executable === 'ssh' ? { ...item, state: 'missing', version: null, resolvedPath: null, detail: null } : item,
        ),
      ),
    );
    const dialog = await openModal();
    await waitForPoolData();
    const offline = await waitFor(() => {
      const el = dialog.querySelector<HTMLElement>('[data-transport-offline]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(offline.getAttribute('data-transport-offline')).toBe('true');
    expect(within(offline).getByText('远端通道暂不可用')).toBeTruthy();
    expect(within(offline).getByText('未找到该通道的运行程序（state = missing）')).toBeTruthy();
    expect(within(offline).getByText('尚未报告该通道的状态，也没有已启用的远端节点')).toBeTruthy();

    const imgs = offline.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    const img = imgs[0];
    expect(img.getAttribute('data-illustration-scene')).toBe('remote-offline');
    expect(img.getAttribute('alt')).toBe('');
    expect(img.getAttribute('role')).toBe('presentation');
    expect([img.getAttribute('width'), img.getAttribute('height')]).toEqual(['320', '200']);
    expect(img.getAttribute('loading')).toBe('lazy');
    expect(Object.values(ILLUSTRATIONS['remote-offline'].src)).toContain(img.getAttribute('src'));
    expect(img.className).toContain('illus-remote-offline');
    expect(offline.querySelector('svg, object, embed, iframe')).toBeNull();

    // 通道行本身照常渲染
    const transports = within(dialog).getByRole('table', { name: '远端通道' });
    expect(transports.querySelector('tr[data-transport="ssh"]')?.getAttribute('data-availability')).toBe('missing');
    expect(transports.querySelector('tr[data-transport="lan"]')?.getAttribute('data-availability')).toBe('unreported');
  });

  it('远端节点 0 在线 → remote-offline；transportAvailability 覆盖 loading / available / disabled / unreported / missing / error / unknown', async () => {
    hub.ipc.nodeStatus.mockImplementation(() =>
      Promise.resolve(NODES.map((node): NodeStatus => (node.id === 'studio-1' ? { ...node, online: false } : node))),
    );
    const dialog = await openModal();
    await waitForPoolData();
    await waitFor(() =>
      expect(dialog.querySelector('tr[data-transport="ssh"]')?.getAttribute('data-availability')).toBe('remote-offline'),
    );
    const offline = dialog.querySelector('[data-transport-offline]') as HTMLElement;
    expect(within(offline).getByText('远端节点 0/1 在线')).toBeTruthy();
    expect(offline.querySelector('img')?.getAttribute('data-illustration-scene')).toBe('remote-offline');

    const sshStatus = CLI.find((item) => item.executable === 'ssh') as CliStatus;
    const kind = (
      cli: CliStatus[] | null,
      nodes: NodeStatus[] | null,
      runners: RunnerView[] = RUNNERS,
      loaded: [boolean, boolean] = [cli !== null, nodes !== null],
    ): string => {
      const row = describeRemoteTransports(cli, runners, nodes).find((item) => item.id === 'ssh');
      if (!row) throw new Error('ssh 通道行缺失');
      return transportAvailability(row, loaded[0], loaded[1]).kind;
    };
    expect(kind(null, null)).toBe('loading');
    expect(kind([sshStatus], NODES)).toBe('available');
    expect(kind([sshStatus], NODES, RUNNERS.map((runner) => (runner.id === 'ssh' ? { ...runner, enabled: false } : runner)))).toBe(
      'disabled',
    );
    expect(kind([], NODES.filter((node) => node.runner !== 'ssh'))).toBe('unreported');
    expect(kind([{ ...sshStatus, state: 'missing' }], NODES)).toBe('missing');
    expect(kind([{ ...sshStatus, state: 'error' }], NODES)).toBe('error');
    expect(kind([{ ...sshStatus, state: 'unknown' }], NODES)).toBe('unknown');
    expect(kind([sshStatus], NODES.map((node) => (node.runner === 'ssh' ? { ...node, online: false } : node)))).toBe(
      'remote-offline',
    );
    const ready = describeRemoteTransports([sshStatus], RUNNERS, NODES).find((item) => item.id === 'ssh');
    expect(ready && transportAvailability(ready, true, true)).toEqual({ kind: 'available', offline: false, reason: null });
  });
});

/* ───────────────────────── V1.1 M0 · 非开发者模式（L2 披露折叠） ───────────────────────── */

describe('NodesModal · 非开发者模式（缺省）', () => {
  it('标题「设备与模型」、无技术副标题；「隔离引用」页签隐藏，?nodesTab=iso 回落到「设备状态」；被禁止的工具只显示「安全策略」', async () => {
    useUiStore.setState({ developerMode: false });
    window.history.replaceState(null, '', '/?nodesTab=iso');
    const dialog = await openModal();
    expect(screen.getByRole('dialog', { name: '设备与模型' })).toBe(dialog);
    expect(dialog.textContent).not.toMatch(/AgentRunner|LocalCliRunner · cli_status|cli_status · node_status|remote_iso_gc/);
    const tabs = within(within(dialog).getByRole('tablist', { name: '设备与模型视图' })).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['设备状态', '角色与席位', '安全策略']);
    expect(within(dialog).getByRole('tab', { selected: true }).textContent).toBe('设备状态');
    expect(dialog.getAttribute('data-nodes-tab')).toBe('pool');
    await waitForPoolData();
    expect(screen.getByRole('button', { name: '免费体检' })).toBeTruthy();

    // 锁定原因只显示「安全策略」，后端原文与传输 ID 只在开发者模式中出现
    const claude = dialog.querySelector('tr[data-executable="claude"]') as HTMLElement;
    expect(within(claude).getByText('已禁用 · 安全策略')).toBeTruthy();
    expect(claude.querySelector('[aria-label="安全策略 锁定"]')).not.toBeNull();
    expect(within(claude).getByText('不探测（安全策略）')).toBeTruthy();
    expect(dialog.textContent).not.toContain(POLICY_DENIED_REASON);
    const ssh = dialog.querySelector('tr[data-transport="ssh"]') as HTMLElement;
    expect(within(ssh).queryByText(SSH_PATH)).toBeNull();
    expect(hub.ipc.remoteIsoGc).not.toHaveBeenCalled();
  });

  it('「模型映射」页：sourceSha256 / envStrip / maxPromptBytes / aliases_preview 等底层字段折叠，提示可在开发者模式查看', async () => {
    useUiStore.setState({ developerMode: false });
    window.history.replaceState(null, '', '/?nodesTab=aliases');
    const dialog = await openModal();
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
    expect(dialog.querySelector('[data-role="claude"] [data-field="route"]')?.textContent).toBe('opus · xhigh @ studio-1（ssh）');
  });
});
