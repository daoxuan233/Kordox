/**
 * 确认文案与服务端确认挑战（ConfirmGate）的纯函数工具。
 *
 * - `confirmationCopy`：C-14，后端诊断可能提到只属于命令行的确认参数，绝不原样回显到用户提示中。
 * - `readConfirmChallenge`：从 `CONFIRMATION_REQUIRED` 的 `detail` 中读取服务端签发的确认挑战
 *   （兼容 `detail.confirm = { reason, digest }` 嵌套形状与 `{ reason, tier, summary, digest }` 扁平形状），
 *   只接受 19 种已知原因与 64 位小写十六进制摘要；其余一律视为无效挑战（失败即关闭）。
 * - 档位（T0–T3）、原因（`ConfirmReason` 全部 19 种）与摘要预览的自然中文，供 `ConfirmGate` 渲染。
 * - V1.2 BE-N5 新增「联网授权」（network_access）：同一原因覆盖白名单主机（T2）与完全开放（T3）两种行为，
 *   `NETWORK_ACCESS_COPY` 按档位给出准确的说明与风险，经 ConfirmGate 的 `reasonCopy` 使用。
 */

import type { ConfirmGate, ConfirmReason } from '../../ipc/types';

/** C-14: backend diagnostics can mention CLI-only flags; do not echo them into user prompts. */
export function confirmationCopy(text: string): string {
  return text.replace(/--confirm[\w-]*(?:=[^\s"'\x60]+)?/gi, '[命令行确认参数已隐藏]');
}

/** 服务端审批档位（arr-kernel-api `Tier`，snake_case 序列化）。 */
export type ConfirmTier = 't0' | 't1' | 't2' | 't3';

export const CONFIRM_TIERS = ['t0', 't1', 't2', 't3'] as const satisfies readonly ConfirmTier[];

export const CONFIRM_TIER_LABEL: Readonly<Record<ConfirmTier, string>> = {
  t0: 'T0',
  t1: 'T1',
  t2: 'T2',
  t3: 'T3',
};

export const CONFIRM_TIER_HINT: Readonly<Record<ConfirmTier, string>> = {
  t0: '档位 T0：只读或系统记录',
  t1: '档位 T1：常规操作，确认后立即生效',
  t2: '档位 T2：敏感操作，请核对服务端摘要后确认',
  t3: '档位 T3：高风险操作，需逐项核对并再次勾选确认',
};

/** `ConfirmReason` 的全部取值（与 bindings/ConfirmReason.ts 一致，编译期穷举校验）。 */
export const CONFIRM_REASONS = [
  'remote_redispatch',
  'accept_blocking_review',
  'sandbox_merge',
  'out_of_scope_merge',
  'discard_worktree',
  'placement_confirm',
  'policy_change',
  'consent_change',
  // M1-B06 / M1-B05 新增 5 种；M1-B09 新增「接受未验证产出」
  'verify_trust',
  'accept_unverified',
  'harvest_findings',
  'unverified_seat',
  'unsandboxed_write',
  'legacy_ref_cleanup',
  'task_dispatch',
  'budget_override',
  'merge_rollback',
  'run_weak_isolation',
  // V1.2 BE-N5：席位级联网授权（allowlist = T2 / open = T3）
  'network_access',
] as const satisfies readonly ConfirmReason[];

export const CONFIRM_REASONS_EXHAUSTIVE: [
  Exclude<ConfirmReason, (typeof CONFIRM_REASONS)[number]>, typeof CONFIRM_REASONS.length,
] extends [never, 19]
  ? true
  : never = true;

export interface ConfirmReasonCopy {
  /** 原因短标题（徽标与读屏文案）。 */
  title: string;
  /** 一句话说明确认后会发生什么。 */
  detail: string;
}

export const CONFIRM_REASON_COPY: Readonly<Record<ConfirmReason, ConfirmReasonCopy>> = {
  remote_redispatch: {
    title: '远端重派',
    detail: '将在远端新建一个任务重新执行该步骤。请先核对旧任务，避免同一工作被重复执行。',
  },
  accept_blocking_review: {
    title: '带阻断意见接受',
    detail: '评审仍有阻断级意见，接受后当前结果会直接进入下一阶段。',
  },
  sandbox_merge: {
    title: '合入沙箱产出',
    detail: '沙箱产出将写入目标工作区，不会自动提交 Git commit。',
  },
  out_of_scope_merge: {
    title: '越界合入',
    detail: '产出包含任务范围之外的文件，只有逐项核对过的路径才会被写入。',
  },
  discard_worktree: {
    title: '丢弃工作树',
    detail: '隔离工作树及其中未提交的文件将被移除，项目主目录不受影响。',
  },
  placement_confirm: {
    title: '放置规则确认',
    detail: '当前放置规则要求在所选设备上运行前先由你确认。',
  },
  policy_change: {
    title: '安全策略变更',
    detail: '新的安全策略从下一次运行起生效，变更前后的内容都会写入审批审计。',
  },
  consent_change: {
    title: '授权变更',
    detail: '授权范围的变化会影响之后的检测与运行，变更会写入审批审计。',
  },
  verify_trust: {
    title: '信任验证命令',
    detail: '该验证命令将被标记为受信并在本机执行；请先核对命令内容，信任记录会写入审批审计。',
  },
  accept_unverified: {
    title: '接受未验证产出',
    detail: '产出没有通过验证即被接受，任务卡会标记为未验证并继续后续流程；该选择会写入审批审计。',
  },
  harvest_findings: {
    title: '接受收割发现项',
    detail: '收回的产出存在发现项，接受后这些产出会按当前内容进入后续合入流程。',
  },
  unverified_seat: {
    title: '未验证席位',
    detail: '所选席位的模型或设备尚未通过实测，确认后将直接由它执行该步骤。',
  },
  unsandboxed_write: {
    title: '非隔离写入',
    detail: '该步骤将不经隔离工作区直接写入项目目录，写入前不会再单独询问。',
  },
  legacy_ref_cleanup: {
    title: '清理遗留隔离引用',
    detail: '将删除所选的历史 Git 引用；只删除与预览时 SHA 一致的引用，删除结果写入审批审计。',
  },
  task_dispatch: {
    title: '下发写入任务',
    detail: '任务将在隔离工作区中修改文件。请核对项目、任务内容和预算。',
  },
  budget_override: {
    title: '允许超出预算上限',
    detail: '本次任务可能消耗超过设备预算上限的用量。请核对申请的额度。',
  },
  merge_rollback: {
    title: '回滚本次合入',
    detail: '将撤销本次合入对项目文件的修改。请核对受影响的文件。',
  },
  run_weak_isolation: {
    title: '本次以弱隔离运行',
    detail: '仅授权本步骤的这一次尝试。进程可能访问本机文件和网络，请先核对执行内容。',
  },
  network_access: {
    title: '授予席位联网权限',
    detail:
      '该席位将被持久允许访问额外的网络：白名单主机为 T2，只放行列出的精确主机名；完全开放为 T3，可访问任意公网主机。联网后项目内容可能被发往外部服务，授权写入审批审计，可随时撤销。',
  },
};

/**
 * 联网授权（network_access）按档位细分的确认文案：同一服务端原因覆盖 T2 与 T3 两种行为，
 * 经 ConfirmGate 的 `reasonCopy` 传入，使原因说明与用户实际选择的档位一致。
 */
export const NETWORK_ACCESS_COPY: Readonly<Record<'allowlist' | 'open', ConfirmReasonCopy>> = {
  allowlist: {
    title: '联网白名单授权（T2）',
    detail:
      '该席位将被持久允许访问下列精确主机名（不含子域名与通配符）。这些主机能收到席位发出的项目内容；主机清单写入审批审计，可随时撤销或改回仅模型接口。',
  },
  open: {
    title: '完全开放联网（T3）',
    detail:
      '该席位将被持久允许访问任意公网主机：执行过程可能把项目代码、日志或凭据发往任意外部服务，也可能下载并运行不受信任的内容。仅在确有需要时授予；授权写入审批审计，可随时撤销。',
  },
};

/** 服务端签发的确认挑战：回传用的 `gate` + 仅供展示的档位与短摘要。 */
export interface ConfirmChallenge {
  gate: ConfirmGate;
  tier: ConfirmTier | null;
  summary: string | null;
}

const DIGEST_RE = /^[0-9a-f]{64}$/;
const SUMMARY_MAX = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isConfirmReason(value: unknown): value is ConfirmReason {
  return typeof value === 'string' && (CONFIRM_REASONS as readonly string[]).includes(value);
}

export function isConfirmTier(value: unknown): value is ConfirmTier {
  return typeof value === 'string' && (CONFIRM_TIERS as readonly string[]).includes(value);
}

function normalizeTier(value: unknown): ConfirmTier | null {
  const tier = typeof value === 'string' ? value.trim().toLowerCase() : null;
  return isConfirmTier(tier) ? tier : null;
}

function normalizeSummary(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  const points = Array.from(text);
  return points.length > SUMMARY_MAX ? `${points.slice(0, SUMMARY_MAX).join('')}…` : text;
}

/**
 * 读取 `CONFIRMATION_REQUIRED` 携带的服务端确认挑战；不是该错误码、形状不符、原因不在 `accept` 中时返回 null。
 * 兼容 `detail.confirm`（嵌套）与 `detail`（扁平）两种形状；档位与短摘要可来自任一层。
 */
export function readConfirmChallenge(
  error: { code: string; detail?: unknown } | null | undefined,
  accept?: ConfirmReason | readonly ConfirmReason[],
): ConfirmChallenge | null {
  if (!error || error.code !== 'CONFIRMATION_REQUIRED' || !isRecord(error.detail)) return null;
  const detail = error.detail;
  const nested = isRecord(detail.confirm) ? detail.confirm : null;
  const reason = nested?.reason ?? detail.reason;
  const digest = nested?.digest ?? detail.digest;
  if (!isConfirmReason(reason) || typeof digest !== 'string' || !DIGEST_RE.test(digest)) return null;
  if (accept !== undefined) {
    const allowed: readonly ConfirmReason[] = typeof accept === 'string' ? [accept] : accept;
    if (!allowed.includes(reason)) return null;
  }
  return {
    gate: { reason, digest },
    tier: normalizeTier(detail.tier ?? nested?.tier),
    summary: normalizeSummary(detail.summary ?? nested?.summary),
  };
}

/** 摘要的可读预览：前 8 位 + 末 4 位（完整值放在 title 中，可悬停核对）。 */
export function digestPreview(digest: string): string {
  return digest.length > 16 ? `${digest.slice(0, 8)}…${digest.slice(-4)}` : digest;
}
