/**
 * 节点属性 · 槽位与执行席位（节点属性侧栏的懒加载小节，不进入口与拓扑画布分包）。
 *
 * - 六个职能槽位下拉取代按厂商划分的角色；旧模板的历史槽位名（与后端 arr-types · workflow_slot 同一映射，见
 *   workflowModel · LEGACY_SLOT）只读显示来源，并自动对应到新槽位；保存时按新槽位记录（WorkflowEditor 迁移）。
 * - 有序席位列表：工具 / 可执行程序 / 模型别名 / 思考强度 / 设备 / 能力实测徽标，可上移、下移、移除；
 *   席位所在设备在库存中判定为未检测到此程序 / 未启用 / 离线时附上原因徽标。
 * - 「添加执行席位」复用 SeatPicker（FE-N1）：按可执行程序 → 模型别名（别名快照）→ 思考强度 → 设备依次选择后加入列表末尾，
 *   空模板同样可用；设备选项由席位库存（state/seatInventory：cli_status + device_list + node_status + exe_caps_list）
 *   逐台标注可用性，同名工具在多台设备上各占一项。
 * - 未实测的席位照常可选（不置灰）；开启「允许使用未实测的席位」前须经知情确认，新加入的未实测席位会提示这一点。
 */

import { useState } from 'react';
import type { ExeCaps, ExecutionSeat, NodeBinding, WorkflowNode, WorkflowSlot, AliasView } from '../../ipc/types';
import {
  SEAT_LOCAL_DEVICE,
  seatCaps,
  seatDeviceLabel,
  seatDeviceSupport,
  seatVerified,
  useSeatInventory,
  type SeatInventory,
} from '../../state/seatInventory';
import { ConfirmGate } from '../common/ConfirmGate';
import { LEGACY_SLOT, ROLE_SLOT_LABEL, SLOT_REUSE_HINT, canonicalSlot, driverLabel } from '../canvas/workflowModel';
import { EFFORT_LABEL, SeatPicker, type SeatOption } from './SeatPicker';
import './drawerSections.css';

export { LEGACY_SLOT };
export { EFFORT_LABEL, aliasEfforts, type SeatOption } from './SeatPicker';
export { seatCaps, seatVerified } from '../../state/seatInventory';

export const WORKFLOW_SLOTS: readonly WorkflowSlot[] = ['controller', 'planner', 'reviewer', 'synthesizer', 'executor', 'verifier'];

/** 旧模板历史槽位的界面名称（只读显示来源，不出现内部标识符）。 */
export const LEGACY_ROLE_LABEL: Readonly<Record<string, string>> = {
  dispatcher: '调度',
  triage: '需求分析',
  summarize: '最终汇报',
  claude: 'Claude 主控',
  lead: '主控',
  gemini: 'Gemini 协同',
  collaborator: '协同',
  review: '交叉审阅',
  synthesis: '综合汇总',
  codex: 'Codex 执行',
  execute: '沙箱执行',
  verify: '验证',
};

/** 本机设备（与后端席位的 deviceId 约定一致）。 */
export const LOCAL_DEVICE = SEAT_LOCAL_DEVICE;

export const UNVERIFIED_SEAT_HINT = '新加入的席位能力尚未实测：开启「允许使用未实测的席位」并完成知情确认后，它才会被调度使用。';

export function isWorkflowSlot(value: string | null): value is WorkflowSlot {
  return value !== null && (WORKFLOW_SLOTS as readonly string[]).includes(value);
}

const CAP_BADGES: ReadonlyArray<readonly [keyof Pick<ExeCaps, 'headlessEdit' | 'sandbox' | 'supportsMcp' | 'supportsJsonSchema'>, string]> = [
  ['headlessEdit', '免交互编辑'],
  ['sandbox', '隔离沙箱'],
  ['supportsJsonSchema', '结构化输出'],
  ['supportsMcp', '工具扩展'],
];

export interface SlotSeatSectionProps {
  node: WorkflowNode;
  onChange: (patch: Partial<WorkflowNode>) => void;
  setBinding: (patch: Partial<NodeBinding>) => void;
  /** 可选的可执行程序（内置 + 用户接入的自定义工具）；别名快照中出现的可执行程序会自动补入。 */
  executables?: readonly SeatOption[];
  /** 宿主已知的远端设备（本机总是在列）；库存中没有的设备按「暂无探测记录」补入。 */
  devices?: readonly SeatOption[];
  /** 别名快照中的模型别名（按可执行程序筛选，并提供思考强度）。 */
  aliases?: readonly AliasView[];
}

const NO_OPTIONS: readonly SeatOption[] = [];
const NO_ALIASES: readonly AliasView[] = [];

/** 席位所在设备不可用时的原因徽标（已探活 / 暂无定论时不显示）。 */
function SeatDeviceBadge({ seat, inventory }: { seat: ExecutionSeat; inventory: SeatInventory }) {
  const device = inventory.devices.find((item) => item.id === seat.deviceId);
  if (!device) return null;
  const { state, reason } = seatDeviceSupport(inventory, device, seat.executableId);
  if (state === 'ready' || state === 'unknown') return null;
  return (
    <span className={`pill-badge ${state === 'error' ? 'warn' : 'err'}`} data-testid="seat-device-badge">
      {device.label}：{reason}
    </span>
  );
}

export default function SlotSeatSection({
  node,
  onChange,
  setBinding,
  executables = NO_OPTIONS,
  devices = NO_OPTIONS,
  aliases = NO_ALIASES,
}: SlotSeatSectionProps) {
  const inventory = useSeatInventory(devices);
  const [confirming, setConfirming] = useState(false);
  const [addNote, setAddNote] = useState<{ text: string; unverified: boolean } | null>(null);
  const seats = node.binding?.seats ?? [];
  const legacy = node.slot !== null && Object.hasOwn(LEGACY_SLOT, node.slot) ? node.slot : null;
  const canonical = canonicalSlot(node.slot);
  const slotValue = isWorkflowSlot(canonical) ? canonical : '';
  const allowUnverified = node.binding?.allowUnverifiedModels ?? false;
  const deviceLabel = (id: string): string => seatDeviceLabel(inventory, id);

  const moveSeat = (index: number, delta: number): void => {
    const target = index + delta;
    if (target < 0 || target >= seats.length) return;
    const next = [...seats];
    [next[index], next[target]] = [next[target], next[index]];
    setBinding({ seats: next });
  };

  const addSeat = (seat: ExecutionSeat): void => {
    const duplicate = seats.some(
      (item) => item.executableId === seat.executableId && item.aliasId === seat.aliasId && item.effort === seat.effort && item.deviceId === seat.deviceId,
    );
    if (duplicate) {
      setAddNote({ text: '这个席位已经在列表中。', unverified: false });
      return;
    }
    setBinding({ seats: [...seats, seat] });
    setAddNote({
      text: `已添加第 ${seats.length + 1} 个席位：${driverLabel(seat.executableId)} · ${seat.aliasId} · ${EFFORT_LABEL[seat.effort]} @ ${deviceLabel(seat.deviceId)}`,
      unverified: !seatVerified(seatCaps(seat, inventory.caps)),
    });
  };

  return (
    <section className="dsx-section" aria-label="槽位与执行席位">
      <label className="wfe-field">
        <span className="wfe-label" title={SLOT_REUSE_HINT}>
          逻辑槽位
        </span>
        <select
          className="wfe-input"
          aria-label="逻辑槽位"
          value={slotValue}
          onChange={(event) => onChange({ slot: event.target.value === '' ? null : event.target.value })}
        >
          <option value="">不指定</option>
          {WORKFLOW_SLOTS.map((slot) => (
            <option key={slot} value={slot}>
              {ROLE_SLOT_LABEL[slot]}
            </option>
          ))}
        </select>
      </label>
      {legacy && (
        <p className="dsx-note" role="note" data-testid="legacy-slot">
          沿用旧模板的「{LEGACY_ROLE_LABEL[legacy] ?? legacy}」角色，已自动对应为「{ROLE_SLOT_LABEL[LEGACY_SLOT[legacy]]}」槽位；保存后按新槽位记录。
        </p>
      )}

      <div className="wfe-field">
        <span className="wfe-label">执行席位（按顺序尝试）</span>
        {seats.length === 0 ? (
          <p className="dsx-note">未指定席位，按槽位自动匹配。</p>
        ) : (
          <ol className="dsx-seats" aria-label="执行席位">
            {seats.map((seat, index) => {
              const caps = seatCaps(seat, inventory.caps);
              const verified = seatVerified(caps);
              return (
                <li key={`${seat.executableId}-${seat.aliasId}-${seat.effort}-${seat.deviceId}-${index}`} className="dsx-seat">
                  <span className="dsx-seat-main">
                    <strong>{driverLabel(seat.executableId)}</strong>
                    <span>可执行程序 {seat.executableId}</span>
                    <span>模型别名 {seat.aliasId}</span>
                    <span>思考强度 {EFFORT_LABEL[seat.effort] ?? seat.effort}</span>
                    <span>设备 {deviceLabel(seat.deviceId)}</span>
                  </span>
                  <span className="dsx-badges">
                    {CAP_BADGES.map(([key, label]) => (
                      <span key={key} className={`pill-badge${caps?.[key].verified ? '' : ' warn'}`}>
                        {label}
                        {caps?.[key].verified ? '' : '·未实测'}
                      </span>
                    ))}
                    {!verified && <span className="pill-badge warn">能力未实测</span>}
                    <SeatDeviceBadge seat={seat} inventory={inventory} />
                  </span>
                  <span className="dsx-seat-actions">
                    <button type="button" className="btn-subtle btn-sm" aria-label="上移席位" disabled={index === 0} onClick={() => moveSeat(index, -1)}>
                      上移
                    </button>
                    <button
                      type="button"
                      className="btn-subtle btn-sm"
                      aria-label="下移席位"
                      disabled={index === seats.length - 1}
                      onClick={() => moveSeat(index, 1)}
                    >
                      下移
                    </button>
                    <button
                      type="button"
                      className="btn-subtle btn-sm"
                      aria-label="移除席位"
                      onClick={() => setBinding({ seats: seats.filter((_, at) => at !== index) })}
                    >
                      移除
                    </button>
                  </span>
                </li>
              );
            })}
          </ol>
        )}

        <SeatPicker executables={executables} aliases={aliases} inventory={inventory} onAdd={addSeat} />
        {addNote && (
          <p className="dsx-note" role="status" data-testid="seat-add-note">
            {addNote.text}
          </p>
        )}
        {addNote?.unverified && !allowUnverified && (
          <p className="dsx-note" role="note" data-testid="unverified-seat-hint">
            {UNVERIFIED_SEAT_HINT}
          </p>
        )}

        <label className="wfe-check">
          <input
            type="checkbox"
            checked={allowUnverified}
            onChange={(event) => {
              if (event.target.checked) setConfirming(true);
              else setBinding({ allowUnverifiedModels: false });
            }}
          />
          <span>允许使用未实测的席位</span>
        </label>
        {confirming && (
          <ConfirmGate
            action="允许未实测的席位"
            target={node.label || '当前节点'}
            impact="未实测的席位可以被调度使用；其能力不会因此变为已验证，执行结果可能与预期不同。"
            reasonCopy={{ title: '未验证能力', detail: '所选席位的部分能力尚未实测。' }}
            tier="t2"
            busy={false}
            onCancel={() => setConfirming(false)}
            onConfirm={async () => {
              setBinding({ allowUnverifiedModels: true });
              setConfirming(false);
            }}
          />
        )}
      </div>
    </section>
  );
}
