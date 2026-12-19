/**
 * 槽位席位（FE-N2 · BE-N4 slot_seats_get / slot_seats_set 的前端状态）。
 *
 * - 读取：slot_seats_get 始终返回 6 个逻辑槽位（初始 revision = 0，各槽位为空 = 自动路由）与后端逐席位诊断（issues）。
 *   读取失败（后端较旧、命令缺失）不抛到渲染层，界面以错误态呈现并可重试。
 * - 保存：slot_seats_set 全量替换——只提交有席位的槽位，省略的槽位恢复自动路由；`expectedRevision` 取当前视图的版本。
 * - 两段确认（ApprovalGuard · T2 · policy_change）：首次保存返回 `CONFIRMATION_REQUIRED` 不算失败——请求与服务端挑战
 *   挂到 `pendingConfirm`，由界面用 ConfirmGate 展示；`confirmPending()` 保持同一 `requestId` 与参数、携带 `confirm` 重发，
 *   `cancelPending()` 放弃（配置保持原样）。`save()` 返回的 Promise 在保存成功 / 取消 / 冲突 / 失败后才落定。
 * - CAS 冲突：`DECISION_STALE`（detail.reason = slot_seats_revision_conflict，带 expectedRevision / actualRevision）时记录
 *   `conflict` 并强制重读最新配置；界面保留用户的草稿，核对后可在新版本上重新保存。
 * - 只经 src/ipc/client.ts 访问后端（G0）；失败统一为 AppError。
 */

import { create } from 'zustand';
import { readConfirmChallenge, type ConfirmChallenge } from '../components/common/confirmationCopy';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type {
  ExecutionSeat,
  SeatRef,
  SlotSeatIssue,
  SlotSeats,
  SlotSeatsEntryView,
  SlotSeatsSetReq,
  SlotSeatsView,
  WorkflowSlot,
} from '../ipc/types';

/** 六个逻辑槽位的固定顺序（与后端 SLOTS 一致）。 */
export const SLOT_ORDER = [
  'controller',
  'planner',
  'reviewer',
  'synthesizer',
  'executor',
  'verifier',
] as const satisfies readonly WorkflowSlot[];

/** 每个槽位最多的席位数（主席位 + 3 个备选；与后端 validate 一致）。 */
export const MAX_SEATS_PER_SLOT = 4;

/** CAS 冲突的错误原因（DECISION_STALE.detail.reason）。 */
export const SLOT_SEATS_CONFLICT_REASON = 'slot_seats_revision_conflict';

/** 槽位 → 有序席位（第 1 个为主席位，其余为按顺序接替的备选席位；空 = 自动匹配）。 */
export type SlotSeatPlan = Readonly<Record<WorkflowSlot, readonly ExecutionSeat[]>>;

/* ───────────────────────── 纯函数 ───────────────────────── */

export function emptySlotSeatPlan(): Record<WorkflowSlot, ExecutionSeat[]> {
  return { controller: [], planner: [], reviewer: [], synthesizer: [], executor: [], verifier: [] };
}

function isWorkflowSlot(value: unknown): value is WorkflowSlot {
  return typeof value === 'string' && (SLOT_ORDER as readonly string[]).includes(value);
}

/** 由槽位列表（视图或请求）得到完整的 6 槽位计划（未出现的槽位为空）。 */
export function planFromSlots(slots: readonly Pick<SlotSeats, 'slot' | 'seats'>[] | null | undefined): Record<WorkflowSlot, ExecutionSeat[]> {
  const plan = emptySlotSeatPlan();
  for (const entry of slots ?? []) {
    if (isWorkflowSlot(entry.slot) && Array.isArray(entry.seats)) plan[entry.slot] = entry.seats.map((seat) => ({ ...seat }));
  }
  return plan;
}

/** 提交用的槽位列表：按固定顺序、只含有席位的槽位（省略 = 恢复自动路由）。 */
export function planToSlots(plan: SlotSeatPlan): SlotSeats[] {
  return SLOT_ORDER.filter((slot) => plan[slot].length > 0).map((slot) => ({
    slot,
    seats: plan[slot].map(({ executableId, aliasId, effort, deviceId }) => ({ executableId, aliasId, effort, deviceId })),
  }));
}

/** 席位引用键（可执行程序 · 模型别名 · 设备；不含思考强度——同一槽位内不得重复）。 */
export function seatRefKey(seat: SeatRef): string {
  return `${seat.executableId}\u001f${seat.aliasId}\u001f${seat.deviceId}`;
}

export function sameSeatRef(a: SeatRef, b: SeatRef): boolean {
  return a.executableId === b.executableId && a.aliasId === b.aliasId && a.deviceId === b.deviceId;
}

export function sameSeat(a: ExecutionSeat, b: ExecutionSeat): boolean {
  return sameSeatRef(a, b) && a.effort === b.effort;
}

export function slotSeatsEqual(a: readonly ExecutionSeat[], b: readonly ExecutionSeat[]): boolean {
  return a.length === b.length && a.every((seat, index) => sameSeat(seat, b[index]));
}

export function plansEqual(a: SlotSeatPlan, b: SlotSeatPlan): boolean {
  return SLOT_ORDER.every((slot) => slotSeatsEqual(a[slot], b[slot]));
}

/** 已配置席位的槽位数。 */
export function configuredSlotCount(plan: SlotSeatPlan): number {
  return SLOT_ORDER.filter((slot) => plan[slot].length > 0).length;
}

/** 视图规范化：始终 6 个槽位、按固定顺序；缺失的槽位视为空（防御较旧或异常的后端返回）。 */
export function normalizeSlotSeatsView(view: SlotSeatsView): SlotSeatsView {
  const entries: SlotSeatsEntryView[] = SLOT_ORDER.map((slot) => {
    const found = view.slots.find((entry) => entry.slot === slot);
    return { slot, seats: found?.seats ?? [], issues: found?.issues ?? [] };
  });
  return { revision: view.revision, slots: entries };
}

/** 某槽位的后端诊断。 */
export function slotIssues(view: SlotSeatsView | null, slot: WorkflowSlot): readonly SlotSeatIssue[] {
  return view?.slots.find((entry) => entry.slot === slot)?.issues ?? [];
}

export interface SlotSeatsConflict {
  expectedRevision: number | null;
  actualRevision: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** CAS 冲突（DECISION_STALE · slot_seats_revision_conflict）的版本信息；不是该冲突时返回 null。 */
export function readSlotSeatsConflict(error: Pick<AppError, 'code' | 'detail'>): SlotSeatsConflict | null {
  if (error.code !== 'DECISION_STALE' || !isRecord(error.detail) || error.detail.reason !== SLOT_SEATS_CONFLICT_REASON) return null;
  const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return { expectedRevision: num(error.detail.expectedRevision), actualRevision: num(error.detail.actualRevision) };
}

function newRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `slot-seats-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/* ───────────────────────── store ───────────────────────── */

export type SlotSeatsLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 一次保存的结局：成功 / 用户取消确认 / CAS 冲突（已重读）/ 失败 / 已有保存在进行中。 */
export type SlotSeatsSaveOutcome = 'saved' | 'cancelled' | 'conflict' | 'error' | 'busy';

export interface SlotSeatsPending {
  req: SlotSeatsSetReq;
  challenge: ConfirmChallenge;
}

export interface SlotSeatsState {
  view: SlotSeatsView | null;
  status: SlotSeatsLoadStatus;
  loadError: AppError | null;
  saving: boolean;
  saveError: AppError | null;
  /** 服务端要求确认的挂起保存（界面渲染 ConfirmGate）。 */
  pendingConfirm: SlotSeatsPending | null;
  /** 最近一次 CAS 冲突（成功保存或重新保存时清除）。 */
  conflict: SlotSeatsConflict | null;
  /** 最近一次成功保存后的版本（界面提示用）。 */
  lastSavedRevision: number | null;
  load(options?: { force?: boolean }): Promise<SlotSeatsView | null>;
  save(plan: SlotSeatPlan): Promise<SlotSeatsSaveOutcome>;
  confirmPending(): Promise<void>;
  cancelPending(): void;
  /** 清除冲突 / 保存错误 / 已保存提示。 */
  clearFeedback(): void;
}

const INITIAL = {
  view: null,
  status: 'idle',
  loadError: null,
  saving: false,
  saveError: null,
  pendingConfirm: null,
  conflict: null,
  lastSavedRevision: null,
} satisfies Partial<SlotSeatsState>;

/** 读取世代：保存成功或重置后递增，迟到的旧读取结果被丢弃。 */
let loadSeq = 0;
/** 当前保存流程的落定函数（同一时刻至多一个保存流程）。 */
let settle: ((outcome: SlotSeatsSaveOutcome) => void) | null = null;

function finish(outcome: SlotSeatsSaveOutcome): void {
  const done = settle;
  settle = null;
  done?.(outcome);
}

export const useSlotSeatsStore = create<SlotSeatsState>()((set, get) => {
  async function send(req: SlotSeatsSetReq): Promise<void> {
    set({ saving: true, saveError: null });
    try {
      const raw = await ipc.slotSeatsSet(req);
      const view = normalizeSlotSeatsView(raw);
      loadSeq += 1;
      set({
        view,
        status: 'ready',
        loadError: null,
        saving: false,
        pendingConfirm: null,
        conflict: null,
        lastSavedRevision: view.revision,
      });
      finish('saved');
    } catch (rawError) {
      const error = toAppError(rawError);
      const challenge = readConfirmChallenge(error);
      if (challenge !== null) {
        // 首次保存（或摘要变化后）要求确认：挂起，等待用户确认或取消
        set({ saving: false, pendingConfirm: { req, challenge } });
        return;
      }
      const conflict = readSlotSeatsConflict(error);
      if (conflict !== null) {
        set({ saving: false, pendingConfirm: null, conflict, saveError: null });
        finish('conflict');
        void get().load({ force: true });
        return;
      }
      set({ saving: false, pendingConfirm: null, saveError: error });
      finish('error');
    }
  }

  return {
    ...INITIAL,

    async load({ force = false } = {}) {
      const { status, view } = get();
      if (!force && (status === 'loading' || status === 'ready')) return view;
      loadSeq += 1;
      const seq = loadSeq;
      set({ status: 'loading', loadError: null });
      try {
        const raw = await Promise.resolve().then(() => ipc.slotSeatsGet());
        if (seq !== loadSeq) return get().view;
        const next = normalizeSlotSeatsView(raw);
        set({ view: next, status: 'ready', loadError: null });
        return next;
      } catch (rawError) {
        if (seq !== loadSeq) return get().view;
        set({ status: 'error', loadError: toAppError(rawError) });
        return null;
      }
    },

    async save(plan) {
      if (get().saving || get().pendingConfirm !== null || settle !== null) return 'busy';
      const done = new Promise<SlotSeatsSaveOutcome>((resolve) => {
        settle = resolve;
      });
      set({ conflict: null, saveError: null, lastSavedRevision: null });
      // 尚未读取过配置时先读一次，以当前版本做 CAS；仍读不到时按初始版本 0 提交（冲突由后端判定）
      const view = get().view ?? (await get().load({ force: true }));
      await send({ requestId: newRequestId(), expectedRevision: view?.revision ?? 0, slots: planToSlots(plan) });
      return done;
    },

    async confirmPending() {
      const pending = get().pendingConfirm;
      if (pending === null || get().saving) return;
      // 保持原 requestId 与参数，只追加服务端签发的确认门票
      await send({ ...pending.req, confirm: pending.challenge.gate });
    },

    cancelPending() {
      if (get().pendingConfirm === null || get().saving) return;
      set({ pendingConfirm: null });
      finish('cancelled');
    },

    clearFeedback() {
      set({ conflict: null, saveError: null, lastSavedRevision: null });
    },
  };
});

/** 测试隔离：恢复初始状态并丢弃在途读取与挂起的保存。 */
export function resetSlotSeatsStore(): void {
  loadSeq += 1;
  finish('cancelled');
  useSlotSeatsStore.setState({ ...INITIAL });
}
