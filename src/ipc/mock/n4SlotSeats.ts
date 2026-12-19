/**
 * BE-N4 槽位席位 + BE-N5 席位级网络策略的开发态 mock（./index.ts 在 exe_caps_probe 之后接入，保持 lib.rs 注册顺序）。
 *
 * 复刻 crates/arr-kernel/src/storage/repo/slot_seats.rs 与 approval/grants.rs 的对外语义（开发态模拟，不是事实来源）：
 * - slot_seats_get：始终返回 6 个槽位（初始 revision = 0，各槽位为空 = 自动路由）。
 * - slot_seats_set：先校验（槽位不重复、每个槽位至多 4 个席位、同一槽位内席位引用不重复、标识非空）→ CAS
 *   （expectedRevision ≠ revision → DECISION_STALE，detail.reason = slot_seats_revision_conflict）→ 两段确认
 *   （T2 · policy_change，摘要绑定 requestId 与请求内容；不带 confirm 返回 CONFIRMATION_REQUIRED）。成功后全量替换
 *   （省略的槽位恢复自动路由），revision + 1，并写入审批审计。
 * - issues：席位引用的模型别名不存在 / 已停用 / 与可执行程序不符，或设备不在已知设备中时，按槽位给出诊断。
 * - seat_network_*：按席位引用记录网络级别与白名单（缺省 api）；allowlist / open 需 network_access 确认（T2 / T3）。
 */

import type {
  AliasView,
  ConfirmGate,
  ErrorCode,
  ExecutionSeat,
  SeatNetworkSetReq,
  SeatNetworkView,
  SeatRef,
  SlotSeatIssue,
  SlotSeats,
  SlotSeatsSetReq,
  SlotSeatsView,
  WorkflowSlot,
} from '../types';
import { canonical, type approvalHistory } from './approval';
import { sha256Hex } from './fixtures';

export const MOCK_SLOT_ORDER = [
  'controller',
  'planner',
  'reviewer',
  'synthesizer',
  'executor',
  'verifier',
] as const satisfies readonly WorkflowSlot[];

/** 每个槽位的席位上限（与后端 validate 一致）。 */
export const MOCK_MAX_SEATS_PER_SLOT = 4;

export interface SlotSeatsMockState {
  revision: number;
  slots: Record<WorkflowSlot, ExecutionSeat[]>;
  /** 已成功提交的 requestId → 载荷摘要（同键同载荷重试按成功重放）。 */
  applied: Map<string, string>;
  network: Map<string, SeatNetworkView>;
}

export interface SlotSeatsMockDeps {
  fail: (code: ErrorCode, message: string, detail?: unknown) => never;
  approvals: ReturnType<typeof approvalHistory>;
  /** 当前别名快照中的模型别名（诊断用）。 */
  aliases: () => readonly AliasView[];
  /** 已知设备 ID（本机 + device_list + node_status；诊断用）。 */
  deviceIds: () => readonly string[];
}

function emptySlots(): Record<WorkflowSlot, ExecutionSeat[]> {
  return {
    controller: [],
    planner: [],
    reviewer: [],
    synthesizer: [],
    executor: [],
    verifier: [],
  };
}

export function createSlotSeatsState(): SlotSeatsMockState {
  return { revision: 0, slots: emptySlots(), applied: new Map(), network: new Map() };
}

const refKey = (seat: SeatRef): string => `${seat.executableId}\u001f${seat.aliasId}\u001f${seat.deviceId}`;
const refOf = ({ executableId, aliasId, deviceId }: SeatRef): SeatRef => ({ executableId, aliasId, deviceId });

function seatIssue(seat: ExecutionSeat, aliases: readonly AliasView[], devices: readonly string[]): SlotSeatIssue | null {
  const alias = aliases.find((item) => item.id === seat.aliasId);
  if (!alias) return { seat: refOf(seat), code: 'ALIAS_NOT_FOUND', message: 'Alias is not configured' };
  if (!alias.enabled) return { seat: refOf(seat), code: 'ALIAS_DISABLED', message: 'Alias is disabled' };
  if (alias.executable !== seat.executableId) {
    return { seat: refOf(seat), code: 'INVALID_ARGUMENT', message: 'Seat executable does not match the alias' };
  }
  if (!devices.includes(seat.deviceId)) {
    return { seat: refOf(seat), code: 'NODE_UNAVAILABLE', message: 'Seat device does not match the resolved node' };
  }
  return null;
}

/** 槽位席位 + 席位网络策略的 4 个命令处理函数（键序 = lib.rs 注册顺序）。 */
export function createSlotSeatHandlers(state: SlotSeatsMockState, deps: SlotSeatsMockDeps) {
  const { fail } = deps;

  const view = (): SlotSeatsView => {
    const aliases = deps.aliases();
    const devices = deps.deviceIds();
    return {
      revision: state.revision,
      slots: MOCK_SLOT_ORDER.map((slot) => {
        const seats = state.slots[slot].map((seat) => ({ ...seat }));
        const issues = seats.flatMap((seat) => seatIssue(seat, aliases, devices) ?? []);
        return { slot, seats, issues };
      }),
    };
  };

  const validate = (slots: readonly SlotSeats[]): void => {
    if (!Array.isArray(slots)) fail('INVALID_ARGUMENT', 'slots must be an array');
    slots.forEach((entry, i) => {
      if (!(MOCK_SLOT_ORDER as readonly string[]).includes(entry?.slot)) fail('INVALID_ARGUMENT', 'Unknown workflow slot');
      if (slots.slice(0, i).some((other) => other.slot === entry.slot)) fail('INVALID_ARGUMENT', 'Duplicate workflow slot');
      if (!Array.isArray(entry.seats)) fail('INVALID_ARGUMENT', 'seats must be an array');
      if (entry.seats.length > MOCK_MAX_SEATS_PER_SLOT) fail('INVALID_ARGUMENT', 'At most four seats are allowed per slot');
      entry.seats.forEach((seat, j) => {
        const ids = [seat?.aliasId, seat?.executableId, seat?.deviceId];
        const control = (id: string): boolean => [...id].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
        if (ids.some((id) => typeof id !== 'string' || id.trim() === '' || control(id))) {
          fail('INVALID_ARGUMENT', 'Invalid seat identifier');
        }
        if (entry.seats.slice(0, j).some((other) => refKey(other) === refKey(seat))) {
          fail('INVALID_ARGUMENT', 'Duplicate seat in workflow slot');
        }
      });
    });
  };

  return {
    slot_seats_get: (): SlotSeatsView => view(),

    slot_seats_set: (req: SlotSeatsSetReq): SlotSeatsView => {
      if (typeof req?.requestId !== 'string' || req.requestId.trim() === '') fail('INVALID_ARGUMENT', 'requestId is required');
      validate(req.slots);
      const payload = { expectedRevision: req.expectedRevision, slots: req.slots };
      const payloadKey = sha256Hex(canonical(payload));
      // 同一 requestId + 同一载荷：按成功重放（不重复写入、不重复审计）
      if (state.applied.get(req.requestId) === payloadKey) return view();
      if (req.expectedRevision !== state.revision) {
        fail('DECISION_STALE', 'Slot seat plan revision changed; reload before saving', {
          reason: 'slot_seats_revision_conflict',
          expectedRevision: req.expectedRevision,
          actualRevision: state.revision,
        });
      }
      const gate: ConfirmGate | undefined = req.confirm;
      try {
        requireSlotSeatsGate(req, gate);
      } catch (error) {
        deps.approvals.record('slot_seats.update', 'routing.slot_seats', 't2', 'rejected', error, req.requestId);
        throw error;
      }
      const previous = { revision: state.revision, slots: structuredClone(state.slots) };
      const next = emptySlots();
      for (const entry of req.slots) next[entry.slot] = entry.seats.map((seat) => ({ ...seat }));
      state.slots = next;
      state.revision += 1;
      state.applied.set(req.requestId, payloadKey);
      deps.approvals.record(
        'slot_seats.update',
        'routing.slot_seats',
        't2',
        'succeeded',
        { previous_value: previous, new_value: { revision: state.revision, slots: next } },
        req.requestId,
      );
      return view();
    },

    seat_network_get: (req: { seat: SeatRef }): SeatNetworkView => {
      const seat = req?.seat;
      if (!seat) fail('INVALID_ARGUMENT', 'seat is required');
      return { ...(state.network.get(refKey(seat)) ?? { level: 'api', hosts: [], enforcement: 'none' }) };
    },

    seat_network_set: (req: SeatNetworkSetReq): SeatNetworkView => {
      if (!req?.seat) fail('INVALID_ARGUMENT', 'seat is required');
      if (req.level === 'allowlist' || req.level === 'open') {
        const tier = req.level === 'open' ? 't3' : 't2';
        const digest = sha256Hex(
          'kordox.confirm_gate.v1\u001f' + canonical({ reason: 'network_access', tier, payload: { seat: req.seat, level: req.level, hosts: req.hosts } }),
        );
        if (req.confirm?.digest !== digest || req.confirm.reason !== 'network_access') {
          fail(req.confirm ? 'CONFIRM_DIGEST_MISMATCH' : 'CONFIRMATION_REQUIRED', 'Network access requires confirmation', {
            reason: 'network_access',
            tier,
            summary: 'Network access requires confirmation',
            digest,
          });
        }
      }
      const next: SeatNetworkView = {
        level: req.level,
        hosts: req.level === 'allowlist' ? [...req.hosts] : [],
        enforcement: 'none',
        ...(req.level === 'off' || req.level === 'api' ? {} : { grantAuditSeq: Date.now() }),
      };
      state.network.set(refKey(req.seat), next);
      return { ...next };
    },
  };
}

/** 槽位席位变更的两段确认（T2 · policy_change；摘要绑定 requestId 与请求内容，与 requireGate 同一摘要算法）。 */
function requireSlotSeatsGate(req: SlotSeatsSetReq, supplied: ConfirmGate | undefined): void {
  const reason = 'policy_change' as const;
  const tier = 't2';
  const payload = { requestId: req.requestId, expectedRevision: req.expectedRevision, slots: req.slots };
  const digest = sha256Hex('kordox.confirm_gate.v1\u001f' + canonical({ reason, tier, payload }));
  if (supplied?.digest === digest && supplied.reason === reason) return;
  const summary = 'Slot seat plan change requires confirmation';
  throw {
    code: supplied ? 'CONFIRM_DIGEST_MISMATCH' : 'CONFIRMATION_REQUIRED',
    message: summary,
    detail: { reason, tier, summary, digest },
    retryable: false,
  };
}
