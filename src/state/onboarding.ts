/**
 * 首次启动 4 步授权引导的状态（V1.1 · docs/V1.1/architecture.html §06.2 · ADR-09）。
 *
 * - 触发：boot 就绪后由壳层调用 check()：consent_get({ scope: 'local_cli_scan' }) 返回 null（用户从未做过决定）
 *   → 自动打开向导；返回记录（无论授权与否）→ 不打扰。读取失败（后端未就绪 / 旧版后端）→ 不弹出，也不报错。
 * - 「设备与模型」页提供「重新运行初始化向导」入口（openWizard('manual')）。
 * - 授权：grant() 对 4 个授权范围逐项持久化 consent_grant（勾选 = granted: true，未勾选 = false），
 *   「暂不扫描」同样写入（全部 false），之后不再自动弹出。
 * - 只经 src/ipc/client.ts 访问后端（G0）。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type { ConsentRecord, ConsentScope } from '../ipc/types';

/** 授权清单版本（写入 consent_records.version；清单文案或范围变化时递增）。 */
export const CONSENT_VERSION = '2026-12.v1';

/** 4 个授权范围（顺序 = 向导中的展示顺序）。 */
export const CONSENT_SCOPES: readonly ConsentScope[] = ['local_cli_scan', 'env_name_check', 'mdns_discovery', 'live_probe'];

/** 推荐设置：零消耗的本机工具与环境变量名检查默认勾选；局域网发现与消耗额度的实测默认不勾选。 */
export const RECOMMENDED_CONSENTS: Readonly<Record<ConsentScope, boolean>> = {
  local_cli_scan: true,
  env_name_check: true,
  mdns_discovery: false,
  live_probe: false,
};

export type OnboardingCheck = 'idle' | 'checking' | 'decided' | 'pending' | 'unavailable';
export type OnboardingReason = 'first-run' | 'manual';

export interface OnboardingSnapshot {
  open: boolean;
  reason: OnboardingReason | null;
  checkStatus: OnboardingCheck;
  /** 最近一次写入的授权结果（scope → granted）。 */
  consents: Partial<Record<ConsentScope, boolean>>;
  granting: boolean;
  grantError: AppError | null;
}

export interface OnboardingActions {
  /** boot 就绪后检查一次；从未做过决定时自动打开向导。 */
  check(): Promise<void>;
  openWizard(reason?: OnboardingReason): void;
  close(): void;
  /** 逐项写入授权决定；全部成功返回 true。 */
  grant(selection: Readonly<Record<ConsentScope, boolean>>): Promise<boolean>;
}

export type OnboardingStore = OnboardingSnapshot & OnboardingActions;

const INITIAL: OnboardingSnapshot = {
  open: false,
  reason: null,
  checkStatus: 'idle',
  consents: {},
  granting: false,
  grantError: null,
};

function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function isConsentRecord(value: unknown): value is ConsentRecord {
  return typeof value === 'object' && value !== null && typeof (value as ConsentRecord).granted === 'boolean';
}

export const useOnboardingStore = create<OnboardingStore>()((set, get) => ({
  ...INITIAL,

  check: async () => {
    if (get().checkStatus !== 'idle') return;
    set({ checkStatus: 'checking' });
    try {
      const record = await attempt(() => ipc.consentGet({ scope: 'local_cli_scan' }));
      if (record === null) {
        // 首次启动：用户尚未做过任何决定
        set((state) => ({ checkStatus: 'pending', open: true, reason: state.reason ?? 'first-run' }));
        return;
      }
      set((state) => ({
        checkStatus: 'decided',
        consents: isConsentRecord(record) ? { ...state.consents, local_cli_scan: record.granted } : state.consents,
      }));
    } catch (error) {
      // 后端未就绪或尚不支持授权账本：不打扰用户（静默记录）
      console.info(`[onboarding] 无法读取授权记录，跳过初始化向导：${toAppError(error).message}`);
      set({ checkStatus: 'unavailable' });
    }
  },

  openWizard: (reason = 'manual') => {
    set({ open: true, reason, grantError: null });
  },

  close: () => {
    if (!get().open) return;
    set({ open: false, granting: false });
  },

  grant: async (selection) => {
    if (get().granting) return false;
    set({ granting: true, grantError: null });
    try {
      const records = await Promise.all(
        CONSENT_SCOPES.map((scope) =>
          attempt(() => ipc.consentGrant({ scope, granted: selection[scope] === true, version: CONSENT_VERSION })),
        ),
      );
      const consents: Partial<Record<ConsentScope, boolean>> = {};
      CONSENT_SCOPES.forEach((scope, index) => {
        const record = records[index];
        consents[scope] = isConsentRecord(record) ? record.granted : selection[scope] === true;
      });
      set({ granting: false, consents, checkStatus: 'decided' });
      return true;
    } catch (error) {
      set({ granting: false, grantError: toAppError(error) });
      return false;
    }
  },
}));

/** 测试隔离。 */
export function resetOnboardingStore(): void {
  useOnboardingStore.setState(INITIAL);
}
