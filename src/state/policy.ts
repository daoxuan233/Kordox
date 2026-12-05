/**
 * 安全策略状态（V1.1 · PolicyEngine 前端镜像 · docs/V1.1/architecture.html §06）。
 *
 * - 数据：boot 就绪后读取一次 policy_get；打开「设备与模型」时强制刷新。policy_update 成功后以返回值为准，
 *   并强制重读别名快照与 CLI 状态（后端随之推送 `cli:status`，两者幂等）。
 * - 预设：standard（推荐，允许本机已登录的工具，含仅支持 Anthropic 的 claude）/ strict（严格隔离，等同 V1.0 行为）/
 *   custom（自定义规则）。按 driverId 粒度的环境变量透传白名单 passthroughAllowlist 随任一预设保存。
 * - 有效判定（effectiveAllowLocalAnthropic）：优先取 policy_get 的 rules；策略尚未读取（或读取失败）时回落到别名快照
 *   policies 中由后端投影的同名开关；两者都不可用 → null（未就绪，前端按「不允许」处理，对仅 Anthropic 的 CLI 显示
 *   策略禁用态并提供直达设置入口）。前端不再写死禁止本机 Claude。
 * - 只经 src/ipc/client.ts 访问后端（G0）；失败统一为 AppError，不抛到渲染层。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type { AliasSnapshot, PolicyPresetId, PolicyProfile, PolicyRules, PolicyUpdateReq } from '../ipc/types';
import { useAliasesStore } from './aliases';
import { useCliStatusStore } from './cliStatus';

export type PolicyLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 只支持 Anthropic 厂商的本机 CLI（策略不允许时在本机禁用）。 */
export const ANTHROPIC_ONLY_EXECUTABLES: readonly string[] = ['claude'];

/** 后端在策略禁止本机 Anthropic 时写入的锁定原因（内部代号：只在开发者模式中显示原文）。 */
export const POLICY_LOCK_REASON = 'U-01';

/** 两个固定预设的规则（与 src-tauri/src/policy/mod.rs 的 preset_rules 一致）。 */
export const PRESET_RULES: Readonly<Record<Exclude<PolicyPresetId, 'custom'>, PolicyRules>> = {
  strict: { allowLocalAnthropic: false },
  standard: { allowLocalAnthropic: true },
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

export function isPolicyLockReason(reason: string | null | undefined): boolean {
  return reason === POLICY_LOCK_REASON;
}

export function isAnthropicOnlyExecutable(id: string): boolean {
  return ANTHROPIC_ONLY_EXECUTABLES.includes(id);
}

/** 当前是否允许本机运行仅支持 Anthropic 的工具；null = 策略尚未就绪。 */
export function effectiveAllowLocalAnthropic(
  profile: Pick<PolicyProfile, 'rules'> | null | undefined,
  snapshot: Pick<AliasSnapshot, 'policies'> | null | undefined,
): boolean | null {
  if (profile && typeof profile.rules?.allowLocalAnthropic === 'boolean') return profile.rules.allowLocalAnthropic;
  const fromSnapshot = snapshot?.policies?.allowLocalAnthropic;
  return typeof fromSnapshot === 'boolean' ? fromSnapshot : null;
}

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

export interface PolicySnapshot {
  status: PolicyLoadStatus;
  profile: PolicyProfile | null;
  error: AppError | null;
  saving: boolean;
  saveError: AppError | null;
}

export interface PolicyActions {
  /** 读取 policy_get；force = false 时已在读取 / 已就绪则跳过。 */
  load(options?: { force?: boolean }): Promise<void>;
  /** policy_update：成功返回新策略，失败返回 null（错误写入 saveError）。 */
  update(req: PolicyUpdateReq): Promise<PolicyProfile | null>;
  /** 切换到固定预设（保留透传白名单）。 */
  setPreset(id: Exclude<PolicyPresetId, 'custom'>): Promise<PolicyProfile | null>;
  /** 自定义规则：切换「允许本机运行 Claude 等工具」（保留透传白名单）。 */
  setAllowLocalAnthropic(allow: boolean): Promise<PolicyProfile | null>;
  /** 设置某个驱动的环境变量透传白名单（保留当前预设与规则）。 */
  setPassthrough(driverId: string, names: readonly string[]): Promise<PolicyProfile | null>;
  /** 合并外部得到的策略（形状不符时忽略）。 */
  applyProfile(profile: unknown): void;
  clearSaveError(): void;
}

export type PolicyStore = PolicySnapshot & PolicyActions;

const INITIAL: PolicySnapshot = { status: 'idle', profile: null, error: null, saving: false, saveError: null };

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
    typeof value.rules.allowLocalAnthropic === 'boolean' &&
    isRecord(value.passthroughAllowlist)
  );
}

let loadPromise: Promise<void> | null = null;

export const usePolicyStore = create<PolicyStore>()((set, get) => {
  const save = async (req: PolicyUpdateReq): Promise<PolicyProfile | null> => {
    if (get().saving) return null;
    set({ saving: true, saveError: null });
    try {
      const profile = await attempt(() => ipc.policyUpdate(req));
      if (!isPolicyProfile(profile)) throw new Error('policy_update 返回了约定之外的形状');
      set({ status: 'ready', profile, error: null, saving: false });
      // 策略已投影到别名快照与 CLI 状态：强制重读（与后端推送的 cli:status 幂等）
      void useAliasesStore.getState().load({ force: true });
      void useCliStatusStore.getState().load({ force: true });
      return profile;
    } catch (error) {
      set({ saving: false, saveError: toAppError(error) });
      return null;
    }
  };

  const currentAllowlist = (): Record<string, string[]> => ({ ...(get().profile?.passthroughAllowlist ?? {}) });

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
        },
        (error: unknown) => {
          if (loadPromise !== promise) return;
          // 读取失败保留已有策略；未就绪时界面按「不允许」处理
          set({ status: 'error', error: toAppError(error) });
        },
      );
      loadPromise = promise;
      return promise;
    },

    update: (req) => save(req),

    setPreset: (id) => save({ id, rules: PRESET_RULES[id], passthroughAllowlist: currentAllowlist() }),

    setAllowLocalAnthropic: (allow) =>
      save({ id: 'custom', rules: { allowLocalAnthropic: allow }, passthroughAllowlist: currentAllowlist() }),

    setPassthrough: (driverId, names) => {
      const profile = get().profile;
      const id: PolicyPresetId = profile?.id ?? 'standard';
      const rules = profile?.rules ?? PRESET_RULES.standard;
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

/** 组件用：当前是否允许本机运行仅支持 Anthropic 的工具（策略未就绪时回落到别名快照；都没有 → null）。 */
export function useAllowLocalAnthropic(): boolean | null {
  const profile = usePolicyStore((state) => state.profile);
  const snapshot = useAliasesStore((state) => state.snapshot);
  return effectiveAllowLocalAnthropic(profile, snapshot);
}

/** 非 React 场景读取当前有效判定。 */
export function readAllowLocalAnthropic(): boolean | null {
  return effectiveAllowLocalAnthropic(usePolicyStore.getState().profile, useAliasesStore.getState().snapshot);
}

/** 测试隔离。 */
export function resetPolicyStore(): void {
  loadPromise = null;
  usePolicyStore.setState(INITIAL);
}
