/**
 * 声明式自定义 CLI（V1.1 · DriverSpec v1 · docs/V1.1/architecture.html §03 / ADR-11）。
 *
 * - store：driver_list / driver_upsert / driver_delete / driver_probe 的前端状态（列表、最近一次体检结果、在途标记）。
 *   体检分两种：被动（live = false，只执行 --version / 模型列表 / 登录检测，零额度消耗）与实测连通（live = true，
 *   真实调用一次模型，必须由用户显式确认后才调用）。
 * - 纯函数：向导表单草稿 ⇄ DriverSpec、参数串拆分、唯一标识生成与逐步校验位于 ./customDriverDraft（只被向导使用，
 *   拓扑画布加载本 store 时不连带下载；AD-20），此处原样转出，旧引用路径不变。
 * - 只经 src/ipc/client.ts 访问后端（G0）。
 * - 放置确认（M1-F04-A）：driver_probe 以 CONFIRMATION_REQUIRED · placement_confirm 整体拒绝时不算体检失败（不写入
 *   probeErrors），请求冻结后挂到 placements[driverId]（附发起时的体检方式），由向导用统一 ConfirmGate 展示；确认后只用
 *   冻结副本附服务端 confirm 重发。作用域 = 当前项目 / 会话 / 运行 + 该工具的配置修订号：切换项目、会话、运行，或该工具
 *   被重新保存 / 删除，挂起的确认立即失效（按钮禁用、在途回调丢弃、不再发出任何请求）。
 */

import { create, type StoreApi, type UseBoundStore } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type { CustomDriver, DriverProbeResult, DriverSpec } from '../ipc/types';
import { readPlacementScope, watchPlacementScope } from './orchestration';
import { placementOwner, sendWithPlacement, type PlacementConfirmState, type PlacementOwner, type PlacementScope } from './preflight';

export {
  CUSTOM_PARSERS,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_TIMEOUT_SEC,
  EFFORT_MODES,
  EFFORT_SEPARATORS,
  PROMPT_MODES,
  RESERVED_DRIVER_IDS,
  draftToSpec,
  emptyDraft,
  joinArgs,
  slugifyDriverId,
  specToDraft,
  splitArgs,
  validateDraftStep,
  type DraftErrors,
  type DraftField,
  type DriverDraft,
  type ValidateOptions,
} from './customDriverDraft';

/* ───────────────────────── store ───────────────────────── */

export type DriversLoadStatus = 'idle' | 'loading' | 'ready' | 'error';
export type ProbeKind = 'passive' | 'live';

/** 放置确认挂载位：确认引擎状态 + 发起时的体检方式（向导据此显示「体检」或「实测连通」）。 */
export type DriverPlacement = PlacementConfirmState & { kind: ProbeKind };

export type DriverMutation<T> = { ok: true; value: T } | { ok: false; error: AppError };

export interface CustomDriversSnapshot {
  status: DriversLoadStatus;
  drivers: CustomDriver[];
  error: AppError | null;
  /** driverId → 最近一次体检结果。 */
  probes: Record<string, DriverProbeResult>;
  /** driverId → 体检在途。 */
  probing: Record<string, ProbeKind>;
  /** driverId → 体检调用本身失败（不是体检结果中的 error；放置规则要求确认不算失败）。 */
  probeErrors: Record<string, AppError>;
  /** driverId → 放置规则要求确认（待用户在 ConfirmGate 中确认）。 */
  placements: Record<string, DriverPlacement>;
  /** driverId → 保存 / 删除 / 启停在途。 */
  busy: Record<string, true>;
}

export interface CustomDriversActions {
  load(options?: { force?: boolean }): Promise<void>;
  upsert(spec: DriverSpec, enabled?: boolean | null): Promise<DriverMutation<CustomDriver>>;
  remove(id: string): Promise<DriverMutation<null>>;
  setEnabled(driver: CustomDriver, enabled: boolean): Promise<DriverMutation<CustomDriver>>;
  /** live = true 只能在用户显式确认（会消耗额度）后调用。 */
  probe(id: string, options?: { live?: boolean; model?: string | null }): Promise<DriverProbeResult | null>;
}

export type CustomDriversStore = CustomDriversSnapshot & CustomDriversActions;

const INITIAL: CustomDriversSnapshot = {
  status: 'idle',
  drivers: [],
  error: null,
  probes: {},
  probing: {},
  probeErrors: {},
  placements: {},
  busy: {},
};

function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function omit<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  if (!(key in record)) return record as Record<string, T>;
  const next = { ...record };
  delete next[key];
  return next;
}

function isCustomDriver(value: unknown): value is CustomDriver {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as CustomDriver).enabled === 'boolean' &&
    typeof (value as CustomDriver).spec?.id === 'string'
  );
}

function upsertInList(list: readonly CustomDriver[], driver: CustomDriver): CustomDriver[] {
  const index = list.findIndex((item) => item.spec.id === driver.spec.id);
  if (index < 0) return [...list, driver];
  const next = [...list];
  next[index] = driver;
  return next;
}

let loadPromise: Promise<void> | null = null;

/** driverId → 配置修订号：保存 / 删除成功后递增，挂起中的放置确认随之失效（在途回调也丢弃）。 */
const revisions = new Map<string, number>();

function bumpRevision(id: string): void {
  revisions.set(id, (revisions.get(id) ?? 0) + 1);
}

/** driverId → 体检放置确认槽位的所有权：发起新的体检或删除该工具后，旧流程的发布一律忽略（不覆盖、不清除）。 */
const placementSlots = new Map<string, PlacementOwner>();

function slotFor(id: string): PlacementOwner {
  let slot = placementSlots.get(id);
  if (!slot) placementSlots.set(id, (slot = placementOwner()));
  return slot;
}

// 显式标注类型：初始化闭包内（体检放置确认的 watch）引用了本 store 自身，否则推断成环（TS7022）
export const useCustomDriversStore: UseBoundStore<StoreApi<CustomDriversStore>> = create<CustomDriversStore>()((set, get) => {
  const markBusy = (id: string, on: boolean): void => {
    set((state) => ({ busy: on ? { ...state.busy, [id]: true } : omit(state.busy, id) }));
  };

  return {
    ...INITIAL,

    load: ({ force = false } = {}) => {
      if (!force && loadPromise) return loadPromise;
      if (get().status !== 'ready') set({ status: 'loading' });
      const promise = attempt(() => ipc.driverList()).then(
        (list) => {
          if (loadPromise !== promise) return;
          set({ status: 'ready', drivers: Array.isArray(list) ? list.filter(isCustomDriver) : [], error: null });
        },
        (error: unknown) => {
          if (loadPromise !== promise) return;
          set({ status: 'error', error: toAppError(error) });
        },
      );
      loadPromise = promise;
      return promise;
    },

    upsert: async (spec, enabled = null) => {
      markBusy(spec.id, true);
      try {
        const driver = await attempt(() => ipc.driverUpsert({ spec, enabled }));
        if (!isCustomDriver(driver)) throw new Error('driver_upsert 返回了约定之外的形状');
        // 配置已变化：先递增修订号，再写入 store（订阅回调据此使挂起的放置确认失效）
        bumpRevision(driver.spec.id);
        set((state) => ({ drivers: upsertInList(state.drivers, driver), status: 'ready' }));
        return { ok: true, value: driver };
      } catch (error) {
        return { ok: false, error: toAppError(error) };
      } finally {
        markBusy(spec.id, false);
      }
    },

    remove: async (id) => {
      markBusy(id, true);
      try {
        await attempt(() => ipc.driverDelete({ id }));
        bumpRevision(id);
        get().placements[id]?.dismiss();
        placementSlots.get(id)?.revoke();
        // 同步清除在途标记（槽位已撤销，迟到的体检结果不再写回、也不再清除它）：否则同一 ID 再次体检会被永久拦截
        set((state) => ({
          drivers: state.drivers.filter((item) => item.spec.id !== id),
          probes: omit(state.probes, id),
          probing: omit(state.probing, id),
          probeErrors: omit(state.probeErrors, id),
          placements: omit(state.placements, id),
        }));
        return { ok: true, value: null };
      } catch (error) {
        return { ok: false, error: toAppError(error) };
      } finally {
        markBusy(id, false);
      }
    },

    setEnabled: (driver, enabled) => get().upsert(driver.spec, enabled),

    probe: async (id, { live = false, model = null } = {}) => {
      const pending = get().placements[id];
      if (get().probing[id] || pending?.busy) return null;
      // 新的体检取代挂起的放置确认：先放弃旧确认（释放其作用域订阅），之后旧流程的发布一律忽略（新流程 claim 槽位）
      pending?.dismiss();
      const kind: ProbeKind = live ? 'live' : 'passive';
      set((state) => ({
        probing: { ...state.probing, [id]: kind },
        probeErrors: omit(state.probeErrors, id),
        placements: omit(state.placements, id),
      }));
      const done = (result: DriverProbeResult): void => {
        set((state) => ({ probing: omit(state.probing, id), probes: { ...state.probes, [id]: result } }));
      };
      const failed = (error: AppError): void => {
        set((state) => ({ probing: omit(state.probing, id), probeErrors: { ...state.probeErrors, [id]: error } }));
      };
      // 先登记槽位所有权（sendWithPlacement 沿用同一令牌）：之后撤销（revokeProbePlacement · 向导关闭 / 删除）或被新的体检
      // 取代，在途体检迟到的首发结果一律静默丢弃
      const slot = slotFor(id);
      const owns = slot.claim();
      // 同步抛错同样由 sendWithPlacement 的 try 接住，按普通失败呈现
      const first = await sendWithPlacement(model ? { id, live, model } : { id, live }, {
        send: (req) => ipc.driverProbe(req),
        // 作用域 = 当前项目 / 会话 / 运行 + 该工具的配置修订号；watch = 作用域 + 本 store（修订号随保存 / 删除递增）
        scope: (): PlacementScope => ({ ...readPlacementScope(), epoch: `${id}#${revisions.get(id) ?? 0}` }),
        watch: (onChange) => watchPlacementScope(onChange, useCustomDriversStore),
        owner: { claim: () => owns, revoke: () => slot.revoke() },
        publish: (state) => {
          set((s) => ({ placements: state ? { ...s.placements, [id]: { ...state, kind } } : omit(s.placements, id) }));
        },
        onSent: done,
        onFailed: failed,
      });
      // 槽位已被撤销或取代：不写结果 / 错误，也不动在途标记（撤销时已清除；新的体检自有其标记）
      if (!owns()) return null;
      if (first.kind === 'sent') done(first.value);
      else if (first.kind === 'failed') failed(first.error);
      // 放置规则要求确认：不是体检失败（不写入 probeErrors），由向导用统一 ConfirmGate 展示
      else set((state) => ({ probing: omit(state.probing, id) }));
      return first.kind === 'sent' ? first.value : null;
    },
  };
});

/**
 * 撤销该工具体检的放置确认槽位（M03）：向导离开第 3 步 / 关闭 / 卸载时调用。先放弃挂起的确认（释放其作用域订阅），再撤销
 * 槽位所有权——尚未返回的体检与携票重发迟到时一律静默丢弃（不发布确认、不写结果或错误），同时清除其在途标记与确认状态。
 */
export function revokeProbePlacement(driverId: string): void {
  useCustomDriversStore.getState().placements[driverId]?.dismiss();
  slotFor(driverId).revoke();
  useCustomDriversStore.setState((state) => ({
    probing: omit(state.probing, driverId),
    placements: omit(state.placements, driverId),
  }));
}

/** 体检结果的状态色（统一 4 态：可用 ok / 需设置 warn / 未安装 idle / 检测中 run）。 */
export type DriverTone = 'ok' | 'warn' | 'idle' | 'run';

export function driverProbeTone(result: DriverProbeResult | null | undefined, probing = false): DriverTone {
  if (probing) return 'run';
  if (!result) return 'idle';
  if (result.error?.code === 'EXECUTABLE_NOT_FOUND') return 'idle';
  if (result.error || result.authenticated === false || result.liveOk === false) return 'warn';
  return result.resolvedPath === null ? 'idle' : 'ok';
}

/** 测试隔离。 */
export function resetCustomDriversStore(): void {
  loadPromise = null;
  revisions.clear();
  for (const slot of placementSlots.values()) slot.revoke();
  placementSlots.clear();
  useCustomDriversStore.setState(INITIAL);
}
