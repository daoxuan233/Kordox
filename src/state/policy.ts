/**
 * 安全策略状态（V1.1 · PolicyEngine 前端镜像 · docs/V1.1/architecture.html §06；V1.2 M0-F04 · 通用放置规则）。
 *
 * - 数据：boot 就绪后读取一次 policy_get；打开「设备与模型」时强制刷新。policy_update 成功后以返回值为准，
 *   并强制重读别名快照与 CLI 状态（后端随之推送 `cli:status`，两者幂等）。
 * - 固定预设不带放置规则；严格隔离不启用凭据透传。编辑并保存放置规则即切换为自定义规则（保留透传白名单）。
 * - 放置规则（PlacementRule）按顺序匹配，第一条命中的已启用规则生效（与后端 PolicyEngine::check_placement 一致）；
 *   本机可执行判定（evaluateLocalPlacement / useLocalExecutableAllowed）与后端探测 cli_status 时的口径相同：
 *   厂商取该工具唯一声明的厂商、不带模型、设备为本机。策略未就绪时返回 null（调用方自行决定回落）。
 * - 规则编辑辅助（纯函数）：新增 / 编辑 / 删除 / 上移下移 / 迁移规则识别 / 规范化 / 校验；保存统一经 saveRules。
 * - 两段确认（ApprovalGuard · MAJOR-1）：policy_update 返回 `CONFIRMATION_REQUIRED` 时不算失败——请求与服务端挑战
 *   挂到 `pendingConfirm`，由界面用 PolicyConfirmGate 展示；`confirmPending()` 以 `{ ...req, confirm: gate }` 重发，
 *   `cancelPending()` 放弃（策略保持原样，界面随之回到原选择，不阻塞向导或设置页）。发起保存的 Promise 在确认
 *   或取消后才落定。后端（或 mock）直接返回策略时照常一次完成。
 * - 只经 src/ipc/client.ts 访问后端（G0）；失败统一为 AppError，不抛到渲染层。
 */

import { useMemo } from 'react';
import { create } from 'zustand';
import { readConfirmChallenge, type ConfirmChallenge } from '../components/common/confirmationCopy';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type {
  AliasSnapshot,
  ConfirmReason,
  DeviceScope,
  PlacementEffect,
  PlacementRule,
  PlacementSelector,
  PolicyPresetId,
  PolicyProfile,
  PolicyRules,
  PolicyUpdateReq,
} from '../ipc/types';
import { useAliasesStore } from './aliases';
import { useCliStatusStore } from './cliStatus';
import { toast } from './toast';

export type PolicyLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 两个固定预设的规则（与后端 PolicyPresetId::preset_rules 一致：均不带放置规则）。 */
export const PRESET_RULES: Readonly<Record<Exclude<PolicyPresetId, 'custom'>, PolicyRules>> = {
  strict: { placementRules: [] },
  standard: { placementRules: [] },
};

/** 环境变量名（与后端 validate_allowlist 一致：字母 / 数字 / 下划线，不以数字开头，≤ 128）。 */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** 透传白名单的建议变量名（只用于输入提示）。 */
export const SUGGESTED_PASSTHROUGH_NAMES: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'DEEPSEEK_API_KEY',
];

/* ═══════════════════════ 放置规则：匹配与本机判定 ═══════════════════════ */

/** 后端因放置规则禁止本机运行时写入 cli_status.disabledReason 的原文（PLACEMENT_RULE_DENIED 的信息）。 */
export const POLICY_DENIED_REASON = 'The active policy denies this placement';

/** 锁定原因是否来自安全策略（界面在非开发者模式下显示为「安全策略」）。 */
export function isPolicyLockReason(reason: string | null | undefined): boolean {
  return reason === POLICY_DENIED_REASON;
}

/** 本机在放置规则中的设备 ID（后端探测本机工具时使用的固定值）。 */
export const PLACEMENT_LOCAL_DEVICE = 'local';

/** 一次放置判定的目标（与后端 check_placement 的参数一一对应）。 */
export interface PlacementTarget {
  provider: string | null;
  executable: string;
  model: string | null;
  deviceId: string;
  local: boolean;
}

/** 与后端 model_matches 一致：区分大小写的 glob，支持 `*`（任意串）与 `?`（单个字符）。 */
export function modelGlobMatches(pattern: string, model: string): boolean {
  let p = 0;
  let m = 0;
  let star: [number, number] | null = null;
  while (m < model.length) {
    const ch = pattern[p];
    if (ch === '*') {
      star = [p, m];
      p += 1;
    } else if (ch !== undefined && (ch === '?' || ch === model[m])) {
      p += 1;
      m += 1;
    } else {
      if (star === null) return false;
      p = star[0] + 1;
      m = star[1] + 1;
      star = [star[0], m];
    }
  }
  return [...pattern.slice(p)].every((ch) => ch === '*');
}

function scopeMatches(scope: DeviceScope, target: Pick<PlacementTarget, 'deviceId' | 'local'>): boolean {
  if (scope === 'any') return true;
  if (scope === 'local') return target.local;
  if (scope === 'remote') return !target.local;
  return scope.device === target.deviceId;
}

/** 单条规则是否命中目标（未启用的规则永不命中）。 */
export function placementRuleMatches(rule: PlacementRule, target: PlacementTarget): boolean {
  const { provider, executable, model, deviceScope } = rule.selector;
  return (
    rule.enabled &&
    (provider == null || (target.provider != null && target.provider.toLowerCase() === provider.toLowerCase())) &&
    (executable == null || executable === target.executable) &&
    (model == null || (target.model != null && modelGlobMatches(model, target.model))) &&
    scopeMatches(deviceScope, target)
  );
}

/** 第一条命中的已启用规则（没有 → null，即默认放行）。 */
export function matchPlacementRule(rules: readonly PlacementRule[], target: PlacementTarget): PlacementRule | null {
  return rules.find((rule) => placementRuleMatches(rule, target)) ?? null;
}

export interface LocalPlacementDecision {
  /** 命中的规则；null = 没有规则命中（默认放行）。 */
  rule: PlacementRule | null;
  effect: PlacementEffect;
  /** effect !== 'deny'（confirm 视为允许：运行时确认在后续设备授权版本接入）。 */
  allowed: boolean;
}

type PolicyRulesSource = Pick<PolicyProfile, 'rules'> | null | undefined;
type SnapshotSource = Partial<Pick<AliasSnapshot, 'policies' | 'executables'>> | null | undefined;

/**
 * 某个可执行工具在本机的放置判定（纯函数）。规则取 policy_get 的结果，未就绪时回落到别名快照中投影的规则；
 * 都没有 → null。厂商条件依赖别名快照中该工具声明的厂商（仅当声明唯一厂商时参与匹配，与后端一致）：
 * 快照未就绪而需要判断厂商条件时同样返回 null。
 */
export function evaluateLocalPlacement(
  profile: PolicyRulesSource,
  snapshot: SnapshotSource,
  executable: string,
): LocalPlacementDecision | null {
  const rules = profile?.rules?.placementRules ?? snapshot?.policies?.placementRules;
  if (!rules) return null;
  const known = Array.isArray(snapshot?.executables);
  const providers = snapshot?.executables?.find((item) => item.id === executable)?.supportsProviders ?? [];
  const target: PlacementTarget = {
    provider: providers.length === 1 ? providers[0] : null,
    executable,
    model: null,
    deviceId: PLACEMENT_LOCAL_DEVICE,
    local: true,
  };
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.selector.provider != null && !known) {
      const rest: PlacementRule = { ...rule, selector: { ...rule.selector, provider: null } };
      if (placementRuleMatches(rest, target)) return null;
      continue;
    }
    if (placementRuleMatches(rule, target)) return { rule, effect: rule.effect, allowed: rule.effect !== 'deny' };
  }
  return { rule: null, effect: 'allow', allowed: true };
}

/** 本机是否允许运行该工具：true / false；策略未就绪 → null。 */
export function isLocalExecutableAllowed(
  profile: PolicyRulesSource,
  snapshot: SnapshotSource,
  executable: string,
): boolean | null {
  return evaluateLocalPlacement(profile, snapshot, executable)?.allowed ?? null;
}

/** 逐个工具的本机判定函数（同一策略 / 快照内缓存结果）。 */
export type LocalPlacementResolver = (executable: string) => boolean | null;

export function localPlacementResolver(profile: PolicyRulesSource, snapshot: SnapshotSource): LocalPlacementResolver {
  const cache = new Map<string, boolean | null>();
  return (executable) => {
    if (!cache.has(executable)) cache.set(executable, isLocalExecutableAllowed(profile, snapshot, executable));
    return cache.get(executable) ?? null;
  };
}

/* ═══════════════════════ 放置规则：编辑辅助（纯函数） ═══════════════════════ */

export const PLACEMENT_EFFECTS: readonly PlacementEffect[] = ['allow', 'confirm', 'deny'];

export const PLACEMENT_EFFECT_LABEL: Readonly<Record<PlacementEffect, string>> = {
  allow: '允许',
  confirm: '需确认',
  deny: '禁止',
};

export type DeviceScopeKind = 'any' | 'local' | 'remote' | 'device';

export const DEVICE_SCOPE_KINDS: readonly DeviceScopeKind[] = ['local', 'remote', 'any', 'device'];

export const DEVICE_SCOPE_LABEL: Readonly<Record<DeviceScopeKind, string>> = {
  any: '任意设备',
  local: '本机',
  remote: '远端设备',
  device: '指定设备',
};

export function deviceScopeKind(scope: DeviceScope): DeviceScopeKind {
  return typeof scope === 'string' ? scope : 'device';
}

/** 由旧版设置自动迁移而来的规则（UD-04：界面以「迁移」徽标标识）。 */
export function isMigratedRule(rule: Pick<PlacementRule, 'origin'>): boolean {
  return rule.origin === 'migrated';
}

/** 已启用的迁移规则（存在时设置页顶部展示迁移引导横幅）。 */
export function enabledMigratedRules(rules: readonly PlacementRule[]): PlacementRule[] {
  return rules.filter((rule) => rule.enabled && isMigratedRule(rule));
}

/** 规则字段补丁：字符串条件为空串 / null 表示「不限」。 */
export interface PlacementRulePatch {
  enabled?: boolean;
  effect?: PlacementEffect;
  reason?: string | null;
  provider?: string | null;
  executable?: string | null;
  model?: string | null;
  deviceScope?: DeviceScope;
}

/** 新规则 ID：`rule-<n>`，跳过已占用的编号。 */
export function newPlacementRuleId(rules: readonly Pick<PlacementRule, 'id'>[]): string {
  const taken = new Set(rules.map((rule) => rule.id));
  let n = rules.length + 1;
  while (taken.has(`rule-${n}`)) n += 1;
  return `rule-${n}`;
}

function patchRule(rule: PlacementRule, patch: PlacementRulePatch): PlacementRule {
  const selector: PlacementSelector = { ...rule.selector };
  if ('provider' in patch) selector.provider = patch.provider;
  if ('executable' in patch) selector.executable = patch.executable;
  if ('model' in patch) selector.model = patch.model;
  if (patch.deviceScope !== undefined) selector.deviceScope = patch.deviceScope;
  return {
    ...rule,
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.effect !== undefined ? { effect: patch.effect } : {}),
    ...('reason' in patch ? { reason: patch.reason } : {}),
    selector,
  };
}

/**
 * 新建一条用户规则（缺省：本机 · 允许 · 已启用；条件留空待填写）。缺省效果为「允许」：刚添加、尚未填写条件的规则
 * 不会误锁本机的全部工具；改为「禁止」且没有任何条件时由界面给出高风险提示并要求显式确认（isBlanketDenyRule）。
 */
export function createPlacementRule(
  rules: readonly Pick<PlacementRule, 'id'>[],
  init: PlacementRulePatch = {},
): PlacementRule {
  const base: PlacementRule = {
    id: newPlacementRuleId(rules),
    enabled: true,
    selector: { deviceScope: 'local' },
    effect: 'allow',
    origin: 'user',
  };
  return patchRule(base, init);
}

/** 在末尾追加一条新规则（优先级最低）。 */
export function addPlacementRule(rules: readonly PlacementRule[], init?: PlacementRulePatch): PlacementRule[] {
  return [...rules, createPlacementRule(rules, init)];
}

export function updatePlacementRule(
  rules: readonly PlacementRule[],
  id: string,
  patch: PlacementRulePatch,
): PlacementRule[] {
  return rules.map((rule) => (rule.id === id ? patchRule(rule, patch) : rule));
}

export function removePlacementRule(rules: readonly PlacementRule[], id: string): PlacementRule[] {
  return rules.filter((rule) => rule.id !== id);
}

/** 调整匹配优先级：offset = -1 上移 / +1 下移；越界时原样返回。 */
export function movePlacementRule(rules: readonly PlacementRule[], id: string, offset: -1 | 1): PlacementRule[] {
  const from = rules.findIndex((rule) => rule.id === id);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= rules.length) return [...rules];
  const next = [...rules];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

function cleanText(value: string | null | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

/** 提交前规范化：去空白，空条件 / 空说明省略（后端 selector 拒绝未知字段，空值以缺省表示）。 */
export function normalizePlacementRule(rule: PlacementRule): PlacementRule {
  const scope = rule.selector.deviceScope;
  const selector: PlacementSelector = {
    deviceScope: typeof scope === 'string' ? scope : { device: scope.device.trim() },
  };
  const provider = cleanText(rule.selector.provider);
  const executable = cleanText(rule.selector.executable);
  const model = cleanText(rule.selector.model);
  if (provider !== undefined) selector.provider = provider;
  if (executable !== undefined) selector.executable = executable;
  if (model !== undefined) selector.model = model;
  const out: PlacementRule = { id: rule.id, enabled: rule.enabled, selector, effect: rule.effect, origin: rule.origin };
  const reason = cleanText(rule.reason);
  if (reason !== undefined) out.reason = reason;
  return out;
}

/** 两组规则（规范化后）是否相同。 */
export function placementRulesEqual(a: readonly PlacementRule[], b: readonly PlacementRule[]): boolean {
  return JSON.stringify(a.map(normalizePlacementRule)) === JSON.stringify(b.map(normalizePlacementRule));
}

/** 可单独标错的规则字段（界面据此为对应输入框设置 aria-invalid）。 */
export type PlacementRuleField = 'device' | 'executable' | 'provider' | 'model';

/** 逐字段的问题（没有问题的字段不出现）；顺序与 validatePlacementRule 一致。 */
export function placementRuleFieldErrors(rule: PlacementRule): Partial<Record<PlacementRuleField, string>> {
  const errors: Partial<Record<PlacementRuleField, string>> = {};
  const scope = rule.selector.deviceScope;
  if (typeof scope !== 'string' && scope.device.trim() === '') errors.device = '请填写设备 ID';
  if (/\s/.test(rule.selector.executable?.trim() ?? '')) errors.executable = '可执行文件名不能包含空白';
  if (/\s/.test(rule.selector.provider?.trim() ?? '')) errors.provider = '厂商标识不能包含空白';
  if (/\s/.test(rule.selector.model?.trim() ?? '')) errors.model = '模型名不能包含空白';
  return errors;
}

/** 阻止保存的问题（空数组 = 可以保存）。 */
export function validatePlacementRule(rule: PlacementRule): string[] {
  const errors = placementRuleFieldErrors(rule);
  return (['device', 'executable', 'provider', 'model'] as const).flatMap((field) => errors[field] ?? []);
}

/** 规则是否没有任何条件（对全部工具生效，界面给出提醒但不阻止保存）。 */
export function isUnconditionalRule(rule: PlacementRule): boolean {
  const { provider, executable, model } = rule.selector;
  return cleanText(provider) === undefined && cleanText(executable) === undefined && cleanText(model) === undefined;
}

/**
 * 高风险规则：已启用、效果为「禁止」且没有任何条件——会禁止该设备范围内的全部工具运行。
 * 界面对新增或改成这种形态的规则给出高风险警告，并要求补充条件或显式确认后才能保存。
 */
export function isBlanketDenyRule(rule: PlacementRule): boolean {
  return rule.enabled && rule.effect === 'deny' && isUnconditionalRule(rule);
}

/** 规则的一句话摘要，如「本机 · 可执行文件 codex → 禁止」。 */
export function describePlacementRule(rule: PlacementRule): string {
  const { provider, executable, model, deviceScope } = normalizePlacementRule(rule).selector;
  const scope = typeof deviceScope === 'string' ? DEVICE_SCOPE_LABEL[deviceScope] : `设备 ${deviceScope.device || '（未填写）'}`;
  const parts = [scope];
  if (executable) parts.push(`可执行文件 ${executable}`);
  if (model) parts.push(`模型 ${model}`);
  if (provider) parts.push(`厂商 ${provider}`);
  if (parts.length === 1) parts.push('全部工具');
  return `${parts.join(' · ')} → ${PLACEMENT_EFFECT_LABEL[rule.effect]}`;
}

/* ═══════════════════════ 透传白名单 ═══════════════════════ */

/** 规范化环境变量名列表：去空白、去重、保持顺序；返回非法名称。 */
export function normalizeEnvNames(raw: readonly string[] | string): { names: string[]; invalid: string[] } {
  const items = typeof raw === 'string' ? raw.split(/[\s,，;；]+/) : raw;
  const names: string[] = [];
  const invalid: string[] = [];
  for (const item of items) {
    const value = item.trim();
    if (value === '') continue;
    if (!ENV_NAME_RE.test(value)) {
      if (!invalid.includes(value)) invalid.push(value);
      continue;
    }
    if (!names.includes(value)) names.push(value);
  }
  return { names, invalid };
}

/** 在白名单中设置某个驱动的变量名（空列表 = 删除该驱动条目）；返回新对象。 */
export function withPassthrough(
  list: Readonly<Record<string, string[]>>,
  driverId: string,
  names: readonly string[],
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const [id, values] of Object.entries(list)) {
    if (id !== driverId) next[id] = [...values];
  }
  if (names.length > 0) next[driverId] = [...names];
  return next;
}

/* ═══════════════════════ store ═══════════════════════ */

/**
 * policy_update 只接受这两类确认原因（与 ProjectWorktreeList 只接受 discard_worktree 同理）：其余原因的
 * CONFIRMATION_REQUIRED 视为普通失败写入 saveError，绝不把无关挑战的摘要回传给后端（失败即关闭）。
 */
export const POLICY_CONFIRM_REASONS: readonly ConfirmReason[] = ['policy_change', 'consent_change'];

/** 等待用户确认的策略变更：原始请求 + 服务端签发的确认挑战。 */
export interface PolicyPendingConfirm {
  req: PolicyUpdateReq;
  challenge: ConfirmChallenge;
}

export interface PolicySnapshot {
  status: PolicyLoadStatus;
  profile: PolicyProfile | null;
  error: AppError | null;
  saving: boolean;
  saveError: AppError | null;
  pendingConfirm: PolicyPendingConfirm | null;
}

export type MigratedRuleAction = 'disable' | 'remove';

export interface PolicyActions {
  /** 读取 policy_get；force = false 时已在读取 / 已就绪则跳过。 */
  load(options?: { force?: boolean }): Promise<void>;
  /**
   * policy_update：成功返回新策略，失败返回 null（错误写入 saveError）。
   * 服务端要求确认时挂起，直到 confirmPending / cancelPending 落定（取消 → null，且不写 saveError）。
   */
  update(req: PolicyUpdateReq): Promise<PolicyProfile | null>;
  /** 确认挂起的策略变更：带确认凭据重发；成功返回新策略，否则 null。 */
  confirmPending(): Promise<PolicyProfile | null>;
  /** 放弃挂起的策略变更（策略保持原样）。 */
  cancelPending(): void;
  /** 切换到固定预设（保留透传白名单）。 */
  setPreset(id: Exclude<PolicyPresetId, 'custom'>): Promise<PolicyProfile | null>;
  /** 保存放置规则（规范化后提交，切换为自定义规则并保留透传白名单）。 */
  saveRules(rules: readonly PlacementRule[]): Promise<PolicyProfile | null>;
  /** 一键处理已启用的迁移规则：全部停用或全部删除（其余规则保持原样）。 */
  resolveMigratedRules(action: MigratedRuleAction): Promise<PolicyProfile | null>;
  /** 设置某个驱动的环境变量透传白名单（保留当前预设与规则）。 */
  setPassthrough(driverId: string, names: readonly string[]): Promise<PolicyProfile | null>;
  /** 合并外部得到的策略（形状不符时忽略）。 */
  applyProfile(profile: unknown): void;
  clearSaveError(): void;
}

export type PolicyStore = PolicySnapshot & PolicyActions;

const INITIAL: PolicySnapshot = { status: 'idle', profile: null, error: null, saving: false, saveError: null, pendingConfirm: null };

function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isPolicyProfile(value: unknown): value is PolicyProfile {
  return (
    isRecord(value) &&
    (value.id === 'strict' || value.id === 'standard' || value.id === 'custom') &&
    isRecord(value.rules) &&
    Array.isArray(value.rules.placementRules) &&
    value.rules.placementRules.every((rule: unknown) => {
      if (!isRecord(rule) || !isRecord(rule.selector) || typeof rule.id !== 'string' ||
        typeof rule.enabled !== 'boolean' || !['user', 'migrated'].some((origin) => origin === rule.origin) ||
        !['allow', 'confirm', 'deny'].some((effect) => effect === rule.effect)) return false;
      const { deviceScope, provider, executable, model } = rule.selector;
      return [provider, executable, model].every((part) => part == null || typeof part === 'string') &&
        (deviceScope === 'any' || deviceScope === 'local' || deviceScope === 'remote' ||
          (isRecord(deviceScope) && typeof deviceScope.device === 'string'));
    }) &&
    isRecord(value.passthroughAllowlist)
  );
}

let loadPromise: Promise<void> | null = null;
let migrationNotified = false;
/** 挂起中的保存 Promise 的落定函数（确认 / 取消 / 重置时调用）。 */
let settlePending: ((profile: PolicyProfile | null) => void) | null = null;

function settle(profile: PolicyProfile | null): void {
  const resolve = settlePending;
  settlePending = null;
  resolve?.(profile);
}

export const usePolicyStore = create<PolicyStore>()((set, get) => {
  /** 校验并落地 policy_update 的返回值。 */
  const commit = (profile: unknown): PolicyProfile => {
    if (!isPolicyProfile(profile)) throw new Error('policy_update 返回了约定之外的形状');
    set({ status: 'ready', profile, error: null, saving: false, saveError: null, pendingConfirm: null });
    // 策略已投影到别名快照与 CLI 状态：强制重读（与后端推送的 cli:status 幂等）
    void useAliasesStore.getState().load({ force: true });
    void useCliStatusStore.getState().load({ force: true });
    return profile;
  };

  const save = async (req: PolicyUpdateReq): Promise<PolicyProfile | null> => {
    if (get().saving || get().pendingConfirm !== null) return null;
    set({ saving: true, saveError: null });
    try {
      return commit(await attempt(() => ipc.policyUpdate(req)));
    } catch (error) {
      const appError = toAppError(error);
      const challenge = readConfirmChallenge(appError, POLICY_CONFIRM_REASONS);
      if (challenge) {
        settle(null);
        // 先登记落定函数再挂起：store 订阅者（如 PolicyConfirmGate 的卸载守卫）可能在 set 中同步取消
        const settled = new Promise<PolicyProfile | null>((resolve) => {
          settlePending = resolve;
        });
        set({ saving: false, pendingConfirm: { req, challenge } });
        return settled;
      }
      set({ saving: false, saveError: appError });
      return null;
    }
  };

  const confirmPending = async (): Promise<PolicyProfile | null> => {
    const pending = get().pendingConfirm;
    if (pending === null || get().saving) return null;
    set({ saving: true, saveError: null });
    try {
      const profile = commit(await attempt(() => ipc.policyUpdate({ ...pending.req, confirm: pending.challenge.gate })));
      settle(profile);
      return profile;
    } catch (error) {
      if (get().pendingConfirm !== pending) return null; // 期间已被取消或重置
      const appError = toAppError(error);
      const next = readConfirmChallenge(appError, POLICY_CONFIRM_REASONS);
      if (next && next.gate.digest !== pending.challenge.gate.digest) {
        // 服务端签发了新的挑战（状态已变化）：换成新摘要，等待用户重新核对
        set({ saving: false, pendingConfirm: { req: pending.req, challenge: next } });
        return null;
      }
      set({ saving: false, pendingConfirm: null, saveError: appError });
      settle(null);
      return null;
    }
  };

  const currentAllowlist = (): Record<string, string[]> => ({ ...(get().profile?.passthroughAllowlist ?? {}) });

  const saveRules = (rules: readonly PlacementRule[]): Promise<PolicyProfile | null> =>
    save({
      id: 'custom',
      rules: { placementRules: rules.map(normalizePlacementRule) },
      passthroughAllowlist: currentAllowlist(),
    });

  return {
    ...INITIAL,

    load: ({ force = false } = {}) => {
      const current = get();
      if (!force && loadPromise) return loadPromise;
      if (!force && current.status === 'ready') return Promise.resolve();
      set({ status: current.profile ? current.status : 'loading' });
      const promise = attempt(() => ipc.policyGet()).then(
        (profile) => {
          if (loadPromise !== promise) return;
          if (!isPolicyProfile(profile)) {
            set({ status: 'error', error: toAppError(new Error('policy_get 返回了约定之外的形状')) });
            return;
          }
          set({ status: 'ready', profile, error: null });
          if (!migrationNotified && enabledMigratedRules(profile.rules.placementRules).length > 0) {
            migrationNotified = true;
            toast.warn('已保留旧版的设备限制', { message: '可在「设备与模型 · 安全策略」中检查、调整或移除标有「迁移」的规则。' });
          }
        },
        (error: unknown) => {
          if (loadPromise !== promise) return;
          // 读取失败保留已有策略；未就绪时界面按「未知」处理
          set({ status: 'error', error: toAppError(error) });
        },
      );
      loadPromise = promise;
      return promise;
    },

    update: (req) => save(req),

    confirmPending,

    cancelPending: () => {
      // 确认请求在途时不可取消（ConfirmGate 在 busy 期间取消按钮 aria-disabled、Esc 也不响应）；
      // 宿主在此期间卸载时由 PolicyConfirmGate 的卸载守卫在请求落定后补做清理
      if (get().pendingConfirm === null || get().saving) return;
      set({ pendingConfirm: null });
      settle(null);
    },

    setPreset: (id) => save({ id, rules: PRESET_RULES[id], passthroughAllowlist: currentAllowlist() }),

    saveRules,

    resolveMigratedRules: (action) => {
      const existing = get().profile?.rules.placementRules ?? [];
      const rules = action === 'remove'
        ? existing.filter((rule) => !(rule.enabled && isMigratedRule(rule)))
        : existing.map((rule) => (rule.enabled && isMigratedRule(rule) ? { ...rule, enabled: false } : rule));
      return saveRules(rules);
    },

    setPassthrough: (driverId, names) => {
      const profile = get().profile;
      const id: PolicyPresetId = profile?.id ?? 'standard';
      const rules = id === 'custom' ? profile?.rules ?? PRESET_RULES.standard : PRESET_RULES[id];
      return save({ id, rules, passthroughAllowlist: withPassthrough(currentAllowlist(), driverId, names) });
    },

    applyProfile: (profile) => {
      if (!isPolicyProfile(profile)) return;
      set({ status: 'ready', profile, error: null });
    },

    clearSaveError: () => {
      if (get().saveError !== null) set({ saveError: null });
    },
  };
});

/* ═══════════════════════ 组件 / 非 React 读取 ═══════════════════════ */

/** 组件用：逐个工具的本机判定函数（策略或别名快照变化时更新）。 */
export function useLocalPlacementResolver(): LocalPlacementResolver {
  const profile = usePolicyStore((state) => state.profile);
  const snapshot = useAliasesStore((state) => state.snapshot);
  return useMemo(() => localPlacementResolver(profile, snapshot), [profile, snapshot]);
}

/** 组件用：本机是否允许运行该工具（策略未就绪时回落到别名快照中的规则；都没有 → null）。 */
export function useLocalExecutableAllowed(executable: string): boolean | null {
  const profile = usePolicyStore((state) => state.profile);
  const snapshot = useAliasesStore((state) => state.snapshot);
  return isLocalExecutableAllowed(profile, snapshot, executable);
}

/** 非 React 场景：当前策略下的逐个工具本机判定函数。 */
export function readLocalPlacementResolver(): LocalPlacementResolver {
  return localPlacementResolver(usePolicyStore.getState().profile, useAliasesStore.getState().snapshot);
}

/** 非 React 场景：本机是否允许运行该工具。 */
export function readLocalExecutableAllowed(executable: string): boolean | null {
  return isLocalExecutableAllowed(usePolicyStore.getState().profile, useAliasesStore.getState().snapshot, executable);
}

/** 测试隔离。 */
export function resetPolicyStore(): void {
  loadPromise = null;
  migrationNotified = false;
  usePolicyStore.setState(INITIAL);
  settle(null);
}
