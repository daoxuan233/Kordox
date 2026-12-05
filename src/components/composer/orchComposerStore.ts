/**
 * Composer · M2 编排偏好与路由设置（M2-FE-03）。
 *
 * 写入白名单只含 src/components/composer/**，src/state/** 中没有 sendMode / execution / routeMode / routePins 的
 * 前端切片，因此由本模块级 zustand store 承载（Composer 卸载 → 再挂载不丢选择）：
 *   - sendMode / execution：用户在 Composer 分段上的显式选择（null = 缺省：编排；沙箱实测 live 时沙箱试跑，否则仅规划）。
 *   - routeMode / routePins：Settings 的同名字段（§0.7）。boot 后经 hydrateRoute 与 DB 对齐（用户本次会话显式切换过的
 *     不再被覆盖）；切换路由模式立即 settings_update{ routeMode }（orch_triage_preview 的请求不带路由，后端从 Settings
 *     读取，因此评估条在写入期间暂停，写入落定后再评估）。pins 只在画布节点抽屉中编辑（§3.5），Composer 只读摘要；
 *     画布侧可调用 applyRouteSettings 把已落库的结果同步进来。
 * ReviewConfig 不在这里：D4 的唯一前端来源是 src/state/review.ts（与画布门禁共用）。
 */

import { create } from 'zustand';
import { ipc } from '../../ipc/client';
import { toAppError } from '../../ipc/errors';
import {
  DEFAULT_ROUTE_MODE,
  defaultRoutePins,
  type ExecutionMode,
  type RouteMode,
  type RoutePins,
  type Settings,
} from '../../ipc/types';
import { toast } from '../../state/toast';
import { routePinsKey, type SendMode } from './orchestrationModel';

/** default = 缺省值；settings = 与 DB 设置对齐；user = 本次会话中用户的显式操作。 */
export type RoutePrefSource = 'default' | 'settings' | 'user';

export interface OrchComposerSnapshot {
  sendMode: SendMode | null;
  execution: ExecutionMode | null;
  routeMode: RouteMode;
  routePins: RoutePins;
  routeSource: RoutePrefSource;
  /** settings_update{ routeMode } 在途。 */
  routeSaving: boolean;
}

export interface OrchComposerActions {
  setSendMode(mode: SendMode): void;
  setExecution(mode: ExecutionMode): void;
  /** boot 后与 DB 设置对齐（用户已显式切换过路由模式时不覆盖）。 */
  hydrateRoute(settings: Settings | null | undefined): void;
  /** 切换路由模式并立即写入 Settings；失败时保留本地选择（orch_start 显式携带 mode）并提示一次。 */
  setRouteMode(mode: RouteMode): Promise<void>;
  /** 外部（画布节点抽屉）落库后的同步入口：只更新本地，不发请求。 */
  applyRouteSettings(patch: { routeMode?: RouteMode; routePins?: RoutePins }): void;
}

export type OrchComposerStore = OrchComposerSnapshot & OrchComposerActions;

export function initialOrchComposerSnapshot(): OrchComposerSnapshot {
  return {
    sendMode: null,
    execution: null,
    routeMode: DEFAULT_ROUTE_MODE,
    routePins: defaultRoutePins(),
    routeSource: 'default',
    routeSaving: false,
  };
}

function isRouteMode(value: unknown): value is RouteMode {
  return value === 'auto' || value === 'manual';
}

function isPins(value: unknown): value is RoutePins {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 同步抛错（测试替身缺少命令等）也统一转成 rejection。 */
function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

/** 最近一次 setRouteMode 的序号：迟到的响应不覆盖较新的选择。 */
let routeSeq = 0;

export const useOrchComposerStore = create<OrchComposerStore>()((set, get) => ({
  ...initialOrchComposerSnapshot(),

  setSendMode: (mode) => {
    if (get().sendMode === mode) return;
    set({ sendMode: mode });
  },

  setExecution: (mode) => {
    if (get().execution === mode) return;
    set({ execution: mode });
  },

  hydrateRoute: (settings) => {
    if (!settings) return;
    const state = get();
    if (state.routeSource === 'user') return;
    const routeMode = isRouteMode(settings.routeMode) ? settings.routeMode : state.routeMode;
    const routePins = isPins(settings.routePins) ? { ...settings.routePins } : state.routePins;
    if (routeMode === state.routeMode && routePinsKey(routePins) === routePinsKey(state.routePins)) return;
    set({ routeMode, routePins, routeSource: 'settings' });
  },

  setRouteMode: async (mode) => {
    if (get().routeMode === mode) return;
    routeSeq += 1;
    const seq = routeSeq;
    set({ routeMode: mode, routeSource: 'user', routeSaving: true });
    try {
      const saved = await attempt(() => ipc.settingsUpdate({ routeMode: mode }));
      if (seq !== routeSeq) return;
      const patch: Partial<OrchComposerSnapshot> = { routeSaving: false };
      const savedPins: unknown = saved?.routePins;
      if (isPins(savedPins)) patch.routePins = { ...savedPins };
      set(patch);
    } catch (error) {
      if (seq !== routeSeq) return;
      set({ routeSaving: false });
      const appError = toAppError(error);
      if (appError.is('NOT_IMPLEMENTED')) {
        console.info(`[composer] settings_update 尚未实现，路由模式仅保存在本次会话：${appError.message}`);
        return;
      }
      toast.error('路由模式未保存', { message: appError.message, code: appError.code });
    }
  },

  applyRouteSettings: (patch) => {
    const next: Partial<OrchComposerSnapshot> = {};
    if (isRouteMode(patch.routeMode) && patch.routeMode !== get().routeMode) next.routeMode = patch.routeMode;
    if (isPins(patch.routePins) && routePinsKey(patch.routePins) !== routePinsKey(get().routePins)) {
      next.routePins = { ...patch.routePins };
    }
    if (Object.keys(next).length > 0) set(next);
  },
}));

/** 测试隔离：恢复缺省并作废在途的路由写入。 */
export function resetOrchComposerStore(): void {
  routeSeq += 1;
  useOrchComposerStore.setState(initialOrchComposerSnapshot());
}
