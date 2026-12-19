/**
 * 开发态 mock：可执行文件能力（exe_caps_*）与卡级验证 / 收割发现 / 卡级工作树（verify_* / card_* / harvest_*）。
 *
 * - 语义近似 src-tauri/src/ipc/commands/{exe_caps.rs, harness.rs}：能力清单 = 已实测记录 ∪ 本机已启用可执行文件的声明能力；
 *   实测写入 `verified = { via: "probe:local" | "probe:remote:<device>", probeVersion: 1 }`；
 *   `card_verify_override` 只允许改动「待验证」且修订号一致的任务卡，`skip` 需 T2 确认（accept_unverified）；
 *   `verify_profile_trust` / `harvest_findings_accept` 由 index.ts 转交 orch_decide 的同一决策邮箱处理。
 * - 这是开发态模拟，**不是事实来源**。
 */

import type {
  AppErrorPayload,
  CardVerificationView,
  CardVerificationsListReq,
  CardVerifyOverrideReq,
  CardWorktreeView,
  CardWorktreesListReq,
  ConfirmReason,
  DecisionChoiceKind,
  DecisionView,
  ErrorCode,
  ExecutionSeat,
  ExeCaps,
  ExeCapsEntry,
  ExeCapsList,
  ExeCapsProbeReq,
  HarvestFindingView,
  HarvestFindingsListReq,
  OrchestrationRunView,
  RouteAdjustment,
  Verified,
  VerifyProfileGetReq,
  VerifyProfileView,
  WorkflowSlot,
} from '../types';
import { requireGate } from './approval';

function fail(code: ErrorCode, message: string, detail?: unknown): never {
  const payload: AppErrorPayload = { code, message, retryable: false };
  if (detail !== undefined) payload.detail = detail;
  throw payload;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** = src-tauri/src/lib.rs `enabled_modules()`（桌面默认构建启用全部模块）。 */
export const MOCK_ENABLED_MODULES = [
  'drivers', 'isolation', 'gates', 'context', 'smdp', 'companion', 'merge-queue', 'evidence', 'race', 'memory',
] as const;

const HARNESS_T0 = 1_760_000_000_000;

function declared<T>(value: T, verifiedAt: number | null, device = 'local'): Verified<T> {
  return {
    declared: value,
    declaredBy: 'spec',
    verified: verifiedAt === null ? null : { via: probeVia(device), at: verifiedAt, probeVersion: 1 },
  };
}

function probeVia(device: string): string {
  return device === 'local' ? 'probe:local' : `probe:remote:${device}`;
}

function caps(verifiedAt: number | null, sandboxVerified: boolean): ExeCaps {
  return {
    headlessEdit: declared(true, verifiedAt),
    sandbox: declared({ kind: 'native', name: 'workspace-write', flags: [] }, sandboxVerified ? verifiedAt : null),
    supportsFreshSession: declared(true, verifiedAt),
    supportsJsonSchema: declared(false, null),
    supportsMcp: declared(true, null),
    readsAgentsMd: declared(true, null),
    deliveries: ['FileRef', { Stdin: { arg_marker: '-' } }],
    launch: 'direct',
  };
}

/** 三个本机可执行文件：一个完整实测、一个仅编辑能力实测（沙箱未实测）、一个只有声明能力（未验证）。 */
function seedCaps(): ExeCapsEntry[] {
  return [
    { executableId: 'claude', deviceId: 'local', caps: caps(HARNESS_T0, true) },
    { executableId: 'codex', deviceId: 'local', caps: caps(HARNESS_T0, false) },
    { executableId: 'gemini', deviceId: 'local', caps: caps(null, false) },
  ];
}

const PROFILE_TOML = [
  'version = 1',
  '[defaults]',
  'mode = "required"',
  'self_heal_max = 3',
  'timeout_secs = 900',
  '[[check]]',
  'id = "typecheck"',
  'level = "lint"',
  'run = ["npm", "run", "typecheck"]',
  '[[check]]',
  'id = "unit"',
  'level = "unit"',
  'run = ["npx", "vitest", "run"]',
  'when_changed = ["src/**"]',
  '',
].join('\n');

export interface HarnessMockState {
  caps: ExeCapsEntry[];
  profile: VerifyProfileView;
}

export function createHarnessState(): HarnessMockState {
  return {
    caps: seedCaps(),
    profile: {
      id: 'vp-mock-1',
      source: 'repo',
      configSha256: '9f2c4e1d7b3a5c6e8f0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6a',
      configToml: PROFILE_TOML,
      trustedAt: HARNESS_T0,
      trustedAuditSeq: 1,
      suggestions: [],
    },
  };
}

function requireRequestId(id: unknown): void {
  if (typeof id !== 'string' || !id.trim() || Array.from(id).length > 128) {
    fail('INVALID_ARGUMENT', 'Invalid approval request ID');
  }
}

export function exeCapsList(h: HarnessMockState): ExeCapsList {
  return { entries: clone(h.caps), enabledModules: [...MOCK_ENABLED_MODULES] };
}

export function exeCapsProbe(h: HarnessMockState, req: ExeCapsProbeReq, at: number): ExeCapsEntry {
  requireRequestId(req?.requestId);
  const entry = h.caps.find((row) => row.executableId === req.executableId && row.deviceId === req.deviceId);
  if (!entry) fail('NOT_FOUND', 'Executable was not found on this device', { executableId: req.executableId });
  const stamp = { via: probeVia(entry.deviceId), at, probeVersion: 1 };
  if (req.kind === 'probe:mcp') {
    entry.caps.supportsMcp.verified = stamp;
  } else {
    entry.caps.headlessEdit.verified = stamp;
    entry.caps.supportsFreshSession.verified = stamp;
  }
  return clone(entry);
}

export function verifyProfileGet(h: HarnessMockState, req: VerifyProfileGetReq): VerifyProfileView | null {
  if (typeof req?.projectId !== 'string' || !req.projectId) fail('INVALID_ARGUMENT', 'projectId is required');
  return clone(h.profile);
}

function requireCard(run: OrchestrationRunView, taskCardId: unknown) {
  const card = run.taskCards.find(({ id }) => id === taskCardId);
  if (!card) fail('DECISION_STALE', 'Unknown verification target');
  return card;
}

const CHECKS: ReadonlyArray<[id: string, level: string]> = [['typecheck', 'lint'], ['unit', 'unit']];

export function cardVerificationsList(
  h: HarnessMockState,
  run: OrchestrationRunView,
  req: CardVerificationsListReq,
): CardVerificationView[] {
  const card = requireCard(run, req?.taskCardId);
  if (!card.verifyState || card.verifyState === 'pending' || card.verifyState === 'skipped') return [];
  const rounds = (card.verifyRound ?? 0) + 1;
  const rows: CardVerificationView[] = [];
  for (let round = 0; round < rounds; round += 1) {
    if (req.round !== null && req.round !== round) continue;
    const last = round === rounds - 1;
    for (const [checkId, level] of CHECKS) {
      const status = !last ? 'failed' : card.verifyState === 'running' ? 'running' : card.verifyState;
      rows.push({
        id: `cv-${card.id}-${round}-${checkId}`, taskCardId: card.id, attempt: card.attempts, round,
        profileId: h.profile.id, harvestSha: null, checkId, level, status,
        exitCode: status === 'passed' ? 0 : status === 'running' ? null : 1,
        durationMs: status === 'running' ? null : 4200, excerpt: null, fullArtifactId: null,
        startedAt: card.updatedAt, endedAt: status === 'running' ? null : card.updatedAt,
      });
    }
  }
  return req.attempt === null ? rows : rows.filter(({ attempt }) => attempt === req.attempt);
}

/** 覆写成功后由 index.ts 记审批审计并推送 orch:run；失败一律抛出（不改动任务卡）。 */
export function cardVerifyOverride(run: OrchestrationRunView, req: CardVerifyOverrideReq, at: number): void {
  requireRequestId(req?.requestId);
  if (!['required', 'advisory', 'skip'].includes(req.mode)) fail('INVALID_ARGUMENT', 'Unknown verification mode');
  const card = requireCard(run, req.taskCardId);
  if (card.rev !== req.rev || card.verifyState !== 'pending' || run.endedAt !== null) {
    fail('DECISION_STALE', 'Verification target changed');
  }
  if (req.mode === 'skip') {
    requireGate(
      'accept_unverified',
      { runId: run.id, taskCardId: card.id, rev: String(req.rev), mode: req.mode },
      req.confirm,
      '跳过这张任务卡的验证？未经验证的产出将直接进入后续步骤。',
    );
  }
  card.verifyMode = req.mode;
  card.rev += 1;
  card.updatedAt = at;
}

/** 席位确认挑战（= orchestrator `SeatChallenge`，以 JSON 写入 DecisionView.context）。 */
interface SeatChallengeContext {
  slot?: WorkflowSlot;
  seat?: ExecutionSeat;
  reason?: ConfirmReason;
}

function seatContext(decision: DecisionView): SeatChallengeContext {
  try {
    const value: unknown = JSON.parse(decision.context);
    return typeof value === 'object' && value !== null ? (value as SeatChallengeContext) : {};
  } catch {
    return {};
  }
}

const SEAT_SUMMARY: Partial<Record<ConfirmReason, string>> = {
  unsandboxed_write: '此席位的沙箱未经验证。允许它在此设备上写入任务卡范围内的文件？',
  unverified_seat: '此席位的模型未经实测。允许在此设备上使用？',
  placement_confirm: '放置规则要求确认此席位所在设备。继续？',
};

/**
 * 需确认的决策选项 → 确认原因与摘要（近似 approval/guard.rs 的动作描述）：
 * 席位确认按挑战中的原因（放置规则 / 未验证席位 / 非隔离写入）；信任验证配置、接受收割发现、接受未验证产出各有专属原因。
 */
export function decisionGate(
  decision: DecisionView,
  choice: DecisionChoiceKind,
): { reason: ConfirmReason; summary?: string; extra?: Record<string, unknown> } | null {
  switch (choice) {
    case 'accept_current':
      return { reason: 'accept_blocking_review' };
    case 'retry_step':
    case 'resume':
      return { reason: 'remote_redispatch' };
    case 'confirm_seat': {
      const context = seatContext(decision);
      const reason = context.reason ?? 'placement_confirm';
      return { reason, summary: SEAT_SUMMARY[reason], extra: { placement: context } };
    }
    case 'trust_and_run':
      return { reason: 'verify_trust' };
    case 'accept_findings':
      return { reason: 'harvest_findings' };
    case 'accept_unverified':
      return { reason: 'accept_unverified' };
    default:
      return null;
  }
}

/** switch_seat：记录一次「用户切换」的席位调整（下一席位由后端重新解析；mock 以同执行器的下一档代替）。 */
export function switchSeatAdjustment(decision: DecisionView): RouteAdjustment | null {
  const { slot, seat } = seatContext(decision);
  if (!slot || !seat) return null;
  const from = { executableId: seat.executableId, aliasId: seat.aliasId, deviceId: seat.deviceId };
  return { kind: 'seat_unavailable', slot, from, to: { ...from, deviceId: 'local' }, reason: 'user_switched' };
}

export function harvestFindingsList(req: HarvestFindingsListReq): HarvestFindingView[] {
  if (typeof req?.cardWorktreeId !== 'string' || !req.cardWorktreeId) fail('INVALID_ARGUMENT', 'cardWorktreeId is required');
  return [
    {
      id: `hf-${req.cardWorktreeId}-1`, checkId: 'scope', class: 'out_of_scope', fingerprint: 'scope:docs/notes.md',
      path: 'docs/notes.md', line: null, resolution: 'pending',
    },
  ];
}

export function cardWorktreesList(run: OrchestrationRunView, req: CardWorktreesListReq): CardWorktreeView[] {
  if (req?.runId !== run.id) fail('NOT_FOUND', 'Run was not found');
  return run.taskCards
    .filter((card) => card.attempts > 0 && (req.taskCardId === null || card.id === req.taskCardId))
    .map((card) => ({
      id: `cwt-${card.id}-${card.attempts}`, taskCardId: card.id, attempt: card.attempts,
      state: card.execState === 'passed' || card.execState === 'accepted' ? 'harvested' : 'active',
      relativePath: `.kordox/worktrees/${card.cardKey}`, baseSha: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      harvestSha: card.outputs.at(-1)?.sha256 ?? null, updatedAt: card.updatedAt,
    }));
}
