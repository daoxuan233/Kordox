/**
 * Composer · M2 编排发送的纯函数与常量（M2-FE-03 · m2-plan §3.3 / §1.4 / §1.7）。
 *
 * - 发送方式：编排（orch_start，Q-M2-09 默认）/ 中控直答（M1 run_start{role: controller}）。
 *   编排可用性按后端 Settings 判定：真实 M2 后端恒下发 review / routeMode / routePins（types.ts 注释）；
 *   只有 M1 形状的设置（三个字段都缺失）才视为不支持编排，回落中控直答并保留 M1 的全部行为。
 * - D4 审查：按钮文案「对抗审查 n/3」/「审查已关（留独立方案）」；effective(Rk) = master ∧ rk（§1.4）。
 * - 中控评估：TriagePreview 的分级标题（「L2 标准（6.8/10）」）、档位文案（「Claude (opus·high) + …」）与回落提示。
 * - 执行方式：`sandbox` 仅当执行角色（codex）的 `profiles.sandbox-write.verified === 'live'`；AliasSnapshot 的 TS 镜像
 *   尚未暴露 profiles，这里按形状容错读取，缺失一律按「未实测」处理（宁可置灰，不放行，A2）。
 * 本文件不含任何颜色字面量与 IO。
 */

import {
  ROLES,
  type AliasSnapshot,
  type ExecutionMode,
  type OrchestrationState,
  type ReviewConfig,
  type Role,
  type RoutePins,
  type RouteEntryView,
  type Settings,
  type TriageLevel,
  type TriagePreview,
  type TriageView,
  type VerifiedLevel,
} from '../../ipc/types';
import { roleLabel } from '../chat/spanMeta';

/* ───────────────────────── 发送方式 ───────────────────────── */

export type SendMode = 'orchestrate' | 'direct';

/** Q-M2-09 = A：默认「编排」。 */
export const DEFAULT_SEND_MODE: SendMode = 'orchestrate';

export const SEND_MODE_LABEL: Readonly<Record<SendMode, string>> = {
  orchestrate: '编排协作',
  direct: '快速直答',
};

/** 编排不可用时（M1 形状设置）的说明。 */
export const ORCH_UNSUPPORTED_REASON =
  '当前后端版本不支持编排协作（设置中缺少 review / routeMode / routePins）：暂时只能快速直答。';

/**
 * 后端是否支持编排：设置未知（尚未读取 / 读取失败）按 M2 默认处理；设置存在但三个 M2 字段全部缺失
 * = M1 形状（M1 后端或 M1 夹具）→ 不支持编排。
 */
export function supportsOrchestration(settings: Settings | null | undefined): boolean {
  if (settings === null || settings === undefined) return true;
  return settings.review !== undefined || settings.routeMode !== undefined || settings.routePins !== undefined;
}

/** 实际生效的发送方式：不支持编排时恒为中控直答；否则取用户选择，缺省为编排。 */
export function effectiveSendMode(choice: SendMode | null, orchestrationSupported: boolean): SendMode {
  if (!orchestrationSupported) return 'direct';
  return choice ?? DEFAULT_SEND_MODE;
}

/* ───────────────────────── D4 对抗审查 ───────────────────────── */

export const REVIEW_OFF_LABEL = '审查已关（留独立方案）';
/** D4 铁律（§1.4）：任何开关组合下都派发 Gemini 独立提案，交 Claude 综合。 */
export const D4_IRON_RULE = '关总闸仍保留 Gemini 产出 1 份独立提案提交 Claude 综合';

export type ReviewGateKey = 'r1' | 'r2' | 'r3';

export interface ReviewGateMeta {
  key: ReviewGateKey;
  label: string;
  hint: string;
}

export const REVIEW_GATES: readonly ReviewGateMeta[] = [
  { key: 'r1', label: 'R1 方案互审', hint: 'Claude ↔ Gemini 互审对方提案，最多 2 轮' },
  { key: 'r2', label: 'R2 任务卡审阅', hint: 'Gemini 逐卡审阅 Claude 签发的任务卡，最多 2 轮' },
  { key: 'r3', label: 'R3 交付审查', hint: 'Claude 审查 Codex 沙箱产出，达上限即熔断待你拍板' },
];

/** 开启的分项门禁数（与总闸无关：总闸关闭时分项保留各自取值）。 */
export function activeGateCount(review: Pick<ReviewConfig, 'r1' | 'r2' | 'r3'>): number {
  return [review.r1, review.r2, review.r3].filter(Boolean).length;
}

/** Composer 工具栏按钮文案。 */
export function reviewTriggerLabel(review: ReviewConfig): string {
  return review.master ? `对抗审查 ${activeGateCount(review)}/3` : REVIEW_OFF_LABEL;
}

/* ───────────────────────── 中控实时评估 ───────────────────────── */

/** §0.5 #25：输入后 300 ms 防抖调用 orch_triage_preview。 */
export const TRIAGE_DEBOUNCE_MS = 300;

export const TRIAGE_LEVEL_LABEL: Readonly<Record<TriageLevel, string>> = {
  L1: '轻量',
  L2: '标准',
  L3: '复杂',
};

/** scoreX10（整数，0..=100）→ 「6.8」。 */
export function formatTriageScore(scoreX10: number): string {
  if (!Number.isFinite(scoreX10)) return '未记录';
  return (Math.round(scoreX10) / 10).toFixed(1);
}

/** 进度条宽度（百分比，夹在 0..=100）。 */
export function triageScorePercent(scoreX10: number): number {
  if (!Number.isFinite(scoreX10)) return 0;
  return Math.min(100, Math.max(0, Math.round(scoreX10)));
}

/** 「L2 标准（6.8/10）」。 */
export function triageHeadline(triage: Pick<TriageView, 'level' | 'scoreX10'>): string {
  const name = (TRIAGE_LEVEL_LABEL as Record<string, string>)[triage.level];
  return `${triage.level}${name ? ` ${name}` : ''}（${formatTriageScore(triage.scoreX10)}/10）`;
}

/** 档位文案中出现的执行角色（中控单列，不计入档位）。 */
const TIER_ROLES: readonly Role[] = ['claude', 'gemini', 'codex'];

function routeEntry(route: readonly RouteEntryView[], role: Role): RouteEntryView | undefined {
  return route.find((entry) => entry.role === role);
}

/** 「Claude (opus·high) + Gemini (carbon·high) + Codex (sol·high)」。 */
export function routeTierText(route: readonly RouteEntryView[]): string {
  return TIER_ROLES.flatMap((role) => {
    const entry = routeEntry(route, role);
    return entry ? [`${roleLabel(role)} (${entry.alias}·${entry.effort})`] : [];
  }).join(' + ');
}

/** 悬停详情：逐角色列出别名 · effort @ 节点（runner）与来源。 */
export function routeDetailText(route: readonly RouteEntryView[]): string {
  const SOURCE: Record<string, string> = { tier: '档位', pin: '手动锁定', default: '角色默认' };
  return route
    .map(
      (entry) =>
        `${roleLabel(entry.role)}：${entry.alias} · ${entry.effort} @ ${entry.node}（${entry.runner}） · ${SOURCE[entry.source] ?? entry.source}`,
    )
    .join('\n');
}

export interface RouteAdjustment {
  role: Role;
  text: string;
}

/** §0.7：adjustment 非空 = 自动回落的原因，UI 必须显示。 */
export function routeAdjustments(route: readonly RouteEntryView[]): RouteAdjustment[] {
  return route.flatMap((entry) =>
    typeof entry.adjustment === 'string' && entry.adjustment.trim() !== ''
      ? [{ role: entry.role, text: entry.adjustment.trim() }]
      : [],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** orch_triage_preview 响应的最低限度形状校验（渲染层依赖的字段）。 */
export function isTriagePreview(value: unknown): value is TriagePreview {
  if (!isRecord(value) || !Array.isArray(value.route)) return false;
  const triage: unknown = value.triage;
  return isRecord(triage) && typeof triage.level === 'string' && typeof triage.scoreX10 === 'number';
}

/* ───────────────────────── 执行方式（A2） ───────────────────────── */

export const EXECUTION_LABEL: Readonly<Record<ExecutionMode, string>> = {
  sandbox: '沙箱执行',
  plan_only: '仅规划',
};

/** 「沙箱试跑」置灰时的说明（§3.3）。 */
export const SANDBOX_BLOCK_REASON = 'Codex 需先通过沙箱实测，才能开启沙箱执行';
export const SANDBOX_WRITE_PROFILE = 'sandbox-write';
/** 执行步骤的角色（§1.1：execution 只由 codex 承担）。 */
export const EXECUTION_ROLE: Role = 'codex';

export interface SandboxWriteStatus {
  /** profiles.sandbox-write.verified；快照未就绪或未暴露该字段时为 null（= 未记录）。 */
  verified: VerifiedLevel | null;
  live: boolean;
  detail: string;
}

function verifiedOf(value: unknown): VerifiedLevel | null {
  return value === 'live' || value === 'listed' || value === 'pending' ? value : null;
}

function profileVerified(owner: unknown): VerifiedLevel | null {
  if (!isRecord(owner)) return null;
  const profiles: unknown = owner.profiles;
  if (!isRecord(profiles)) return null;
  const profile: unknown = profiles[SANDBOX_WRITE_PROFILE] ?? profiles.sandboxWrite;
  return isRecord(profile) ? verifiedOf(profile.verified) : null;
}

/**
 * 执行角色的 sandbox-write 实测状态：先看执行角色默认别名所用 executable 的 `profiles['sandbox-write']`
 * （M2-BE-05：`executables.*.profiles.sandbox-write`），再看别名自身的 profiles（容错）。
 */
export function sandboxWriteStatus(snapshot: AliasSnapshot | null | undefined): SandboxWriteStatus {
  if (!isRecord(snapshot)) {
    return { verified: null, live: false, detail: '别名快照未就绪：sandbox-write 实测状态未记录' };
  }
  const roles = Array.isArray(snapshot.roles) ? snapshot.roles : [];
  const aliases = Array.isArray(snapshot.aliases) ? snapshot.aliases : [];
  const executables = Array.isArray(snapshot.executables) ? snapshot.executables : [];
  const role = roles.find((item) => isRecord(item) && item.id === EXECUTION_ROLE);
  const roleDefault: unknown = role ? role.default : null;
  const aliasId = isRecord(roleDefault) && typeof roleDefault.alias === 'string' ? roleDefault.alias : null;
  const alias = aliasId === null ? undefined : aliases.find((item) => isRecord(item) && item.id === aliasId);
  const executableId = alias && typeof alias.executable === 'string' ? alias.executable : EXECUTION_ROLE;
  const executable = executables.find((item) => isRecord(item) && item.id === executableId);
  const verified = profileVerified(executable) ?? profileVerified(alias);
  if (verified === 'live') {
    return {
      verified,
      live: true,
      detail: `${executableId} · sandbox-write 已实测（live）：只写 span 工作目录内的沙箱副本，不触碰真实项目`,
    };
  }
  return {
    verified,
    live: false,
    detail: `${executableId} · sandbox-write 实测状态：${verified ?? '未记录'}（未达 live 时只提供仅规划）`,
  };
}

/** 实际生效的执行方式：沙箱未实测时恒为仅规划；否则取用户选择，缺省为沙箱试跑。 */
export function effectiveExecution(choice: ExecutionMode | null, sandboxLive: boolean): ExecutionMode {
  if (!sandboxLive) return 'plan_only';
  return choice ?? 'sandbox';
}

/* ───────────────────────── 路由模式与 pins ───────────────────────── */

export const ROUTE_MODE_LABEL = { auto: '自动', manual: '手动' } as const;

export interface PinChip {
  role: Role;
  label: string;
  title: string;
}

/** 手动模式下的 pin 摘要芯片（字段为 null 表示该项沿用角色默认值）。 */
export function pinChips(pins: RoutePins | null | undefined): PinChip[] {
  if (!isRecord(pins)) return [];
  return ROLES.flatMap((role): PinChip[] => {
    const pin = pins[role];
    if (!isRecord(pin)) return [];
    const alias = typeof pin.alias === 'string' ? pin.alias : null;
    const effort = typeof pin.effort === 'string' ? pin.effort : null;
    const node = typeof pin.node === 'string' ? pin.node : null;
    if (alias === null && effort === null && node === null) return [];
    const label = `${roleLabel(role)} · ${alias ?? '默认别名'}·${effort ?? '默认档'}${node ? ` @ ${node}` : ''}`;
    return [
      {
        role,
        label,
        title: `手动锁定 ${roleLabel(role)}：别名 ${alias ?? '（角色默认）'} · effort ${effort ?? '（角色默认）'} · 节点 ${node ?? '（角色默认）'}`,
      },
    ];
  });
}

/** pins 的稳定序列化键（按 ROLES 顺序），用作评估与渲染的依赖。 */
export function routePinsKey(pins: RoutePins | null | undefined): string {
  if (!isRecord(pins)) return '{}';
  return JSON.stringify(ROLES.map((role) => [role, pins[role] ?? null]));
}

/* ───────────────────────── 编排运行中 ───────────────────────── */

export const ORCH_STATE_LABEL: Readonly<Record<OrchestrationState, string>> = {
  planning: 'Planning 规划',
  assign_tasks: '签发任务卡',
  execution: '沙箱执行',
  awaiting_decision: '等你拍板',
  reporting: '中控汇报',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export function orchStateLabel(state: string): string {
  return (ORCH_STATE_LABEL as Record<string, string>)[state] ?? state;
}
