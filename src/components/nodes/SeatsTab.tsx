/**
 * NodesModal ·「角色与席位」页（FE-N2）：为六个逻辑槽位指定执行席位（可执行程序 · 模型别名 · 思考强度 · 设备）。
 *
 * - 顶部「协作方案」：由席位库存动态生成的「全 Claude / 全 Codex / 全 Gemini / 混搭 / 自定义」（state/seatPresets）；
 *   缺工具的方案置灰并写明原因（仍可聚焦，读屏可读到原因）。选择方案只填入草稿，保存后才生效。
 * - 6 行槽位表（中控、规划、审查、综合、执行、验证）：主席位、备选席位（按顺序接替）、后端诊断（slot_seats_get 的
 *   issues）与「调整」。调整区复用 SeatPicker（FE-N1）：替换主席位或添加备选（每个槽位至多 4 个席位、同一席位不重复），
 *   并可上移 / 下移 / 移除或改回自动匹配。
 * - 保存：slot_seats_set 全量替换（未指定席位的槽位恢复自动匹配）；服务端要求确认时展开 T2 ConfirmGate（逐槽位列出变更），
 *   确认后保持同一请求重发；CAS 冲突时提示并重读最新配置，草稿保留，核对后可重新保存（state/slotSeats）。
 * - 不内置任何厂商路由限制：任何工具都可以担任任何槽位，可用性只来自库存与后端诊断。
 */

import { Fragment, useEffect, useId, useMemo, useState, type KeyboardEvent } from 'react';
import { RefreshCw } from 'lucide-react';
import { Icon } from '../Icon';
import type { AliasView, ExecutionSeat, SeatRef, SlotSeatIssue, WorkflowSlot } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import {
  buildSeatPresets,
  matchSeatPreset,
  presetPlan,
  type SeatPreset,
  type SeatPresetId,
} from '../../state/seatPresets';
import { seatDeviceLabel, seatDeviceSupport, useSeatInventory, type SeatInventory } from '../../state/seatInventory';
import {
  MAX_SEATS_PER_SLOT,
  SLOT_ORDER,
  configuredSlotCount,
  emptySlotSeatPlan,
  planFromSlots,
  plansEqual,
  sameSeatRef,
  slotIssues,
  slotSeatsEqual,
  useSlotSeatsStore,
  type SlotSeatPlan,
} from '../../state/slotSeats';
import { ROLE_SLOT_LABEL, driverLabel } from '../canvas/workflowModel';
import { ConfirmGate } from '../common/ConfirmGate';
import { confirmationCopy } from '../common/confirmationCopy';
import { ErrorCard } from '../common/ErrorCard';
import { describeError } from '../common/errorCatalog';
import { EFFORT_LABEL, SeatPicker, type SeatOption } from '../drawer-sections/SeatPicker';

/** 各槽位的职能说明（表格首列的副标题）。 */
export const SLOT_HINT: Readonly<Record<WorkflowSlot, string>> = {
  controller: '接收需求、分派任务并汇报',
  planner: '拆解需求、给出方案',
  reviewer: '独立审查方案与产出',
  synthesizer: '综合各方意见并签发',
  executor: '在隔离环境中落地修改',
  verifier: '运行验证、确认结果',
};

/* ───────────────────────── 文案（纯函数） ───────────────────────── */

/** 席位文字：「Claude · sonnet · 高 @ node-b」。 */
export function seatText(seat: ExecutionSeat, inventory: Pick<SeatInventory, 'devices'>): string {
  return `${driverLabel(seat.executableId)} · ${seat.aliasId} · ${EFFORT_LABEL[seat.effort] ?? seat.effort} @ ${seatDeviceLabel(inventory, seat.deviceId)}`;
}

/** 席位引用文字（诊断不带思考强度）：「Claude · sonnet @ node-b」。 */
export function seatRefText(seat: SeatRef, inventory: Pick<SeatInventory, 'devices'>): string {
  return `${driverLabel(seat.executableId)} · ${seat.aliasId} @ ${seatDeviceLabel(inventory, seat.deviceId)}`;
}

function slotSummary(seats: readonly ExecutionSeat[], inventory: Pick<SeatInventory, 'devices'>): string {
  if (seats.length === 0) return '自动匹配';
  const head = seatText(seats[0], inventory);
  return seats.length > 1 ? `${head}（另 ${seats.length - 1} 个备选）` : head;
}

/** 两份计划之间逐槽位的变更说明（确认面板的风险插槽）。 */
export function describeSeatChanges(before: SlotSeatPlan, after: SlotSeatPlan, inventory: Pick<SeatInventory, 'devices'>): string[] {
  return SLOT_ORDER.flatMap((slot) =>
    slotSeatsEqual(before[slot], after[slot])
      ? []
      : [`${ROLE_SLOT_LABEL[slot]}：${slotSummary(before[slot], inventory)} → ${slotSummary(after[slot], inventory)}`],
  );
}

/** 后端诊断的中文标题（原文只作为悬停提示）。 */
export function issueText(issue: SlotSeatIssue, inventory: Pick<SeatInventory, 'devices'>): string {
  return `${seatRefText(issue.seat, inventory)}：${describeError({ code: issue.code, message: issue.message, detail: undefined }).title}`;
}

/* ───────────────────────── 协作方案（与新手引导共用） ───────────────────────── */

export interface SeatPresetPickerProps {
  presets: readonly SeatPreset[];
  /** 当前选中的方案。 */
  value: SeatPresetId;
  onSelect: (preset: SeatPreset) => void;
  /** 与已保存配置一致的方案（显示「当前」徽标）。 */
  current?: SeatPresetId | null;
  disabled?: boolean;
  label?: string;
  className?: string;
}

/**
 * 协作方案单选卡片：缺工具的方案以 aria-disabled 置灰（仍可聚焦，原因写在卡片内），点击不生效；
 * ←/→（↑/↓）在可选方案间移动并选中。
 */
export function SeatPresetPicker({
  presets,
  value,
  onSelect,
  current = null,
  disabled = false,
  label = '协作方案',
  className,
}: SeatPresetPickerProps) {
  const choose = (preset: SeatPreset): void => {
    if (!disabled && preset.available) onSelect(preset);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    for (let offset = 1; offset <= presets.length; offset += 1) {
      const next = presets[(index + step * offset + presets.length * offset) % presets.length];
      if (next.available) {
        choose(next);
        const group = event.currentTarget.parentElement;
        group?.querySelector<HTMLButtonElement>(`[data-preset="${next.id}"]`)?.focus();
        return;
      }
    }
  };
  return (
    <div className={`seat-presets${className ? ` ${className}` : ''}`} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined}>
      {presets.map((preset, index) => {
        const checked = preset.id === value;
        return (
          <button
            key={preset.id}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-disabled={!preset.available || disabled || undefined}
            tabIndex={checked ? 0 : -1}
            className={`seat-preset${checked ? ' is-selected' : ''}${preset.available ? '' : ' is-unavailable'}`}
            data-preset={preset.id}
            data-available={preset.available ? 'true' : 'false'}
            title={preset.reason ?? undefined}
            onClick={() => choose(preset)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            <span className="seat-preset-head">
              <span className="seat-preset-title">{preset.title}</span>
              {current === preset.id && <span className="pill-badge ok seat-preset-badge">当前</span>}
              {!preset.available && <span className="pill-badge seat-preset-badge">不可用</span>}
            </span>
            <span className="seat-preset-desc">{preset.available ? preset.description : preset.reason}</span>
            {preset.available && preset.note && <span className="seat-preset-note">{preset.note}</span>}
          </button>
        );
      })}
    </div>
  );
}

/* ───────────────────────── 两段确认（与新手引导共用） ───────────────────────── */

/**
 * 槽位席位保存的服务端两段确认（T2）：只在 state/slotSeats 的 `pendingConfirm` 非空时渲染；风险插槽逐槽位列出
 * 相对已保存配置的变更。「确认保存」保持原请求携带门票重发，「取消」放弃（配置保持原样）。
 */
export function SlotSeatsConfirmGate({ inventory, className }: { inventory: Pick<SeatInventory, 'devices'>; className?: string }) {
  const pending = useSlotSeatsStore((state) => state.pendingConfirm);
  const saving = useSlotSeatsStore((state) => state.saving);
  const view = useSlotSeatsStore((state) => state.view);
  const confirmPending = useSlotSeatsStore((state) => state.confirmPending);
  const cancelPending = useSlotSeatsStore((state) => state.cancelPending);
  if (pending === null) return null;
  const next = planFromSlots(pending.req.slots);
  const changes = describeSeatChanges(planFromSlots(view?.slots), next, inventory);
  return (
    <ConfirmGate
      key={pending.challenge.gate.digest}
      className={className}
      action="保存角色与席位"
      target={`${configuredSlotCount(next)} 个槽位已指定席位`}
      impact="服务端要求确认此次席位变更：确认后从下一次运行起按新的席位调度，未指定席位的槽位恢复自动匹配；变更会写入审批审计。"
      challenge={pending.challenge}
      tier="t2"
      risk={
        changes.length > 0 ? (
          <ul className="confirm-gate-changes" aria-label="本次变更">
            {changes.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : undefined
      }
      busy={saving}
      confirmLabel="确认保存"
      onCancel={cancelPending}
      onConfirm={confirmPending}
    />
  );
}

/* ───────────────────────── 席位展示 ───────────────────────── */

function SeatChip({ seat, inventory, primary }: { seat: ExecutionSeat; inventory: SeatInventory; primary: boolean }) {
  const device = inventory.devices.find((item) => item.id === seat.deviceId);
  const support = device ? seatDeviceSupport(inventory, device, seat.executableId) : null;
  const blocked = support !== null && support.state !== 'ready' && support.state !== 'unknown';
  return (
    <span className={`seat-chip${primary ? ' is-primary' : ''}`} data-seat-device={seat.deviceId}>
      <strong>{driverLabel(seat.executableId)}</strong>
      <span className="seat-chip-meta">
        {seat.aliasId} · {EFFORT_LABEL[seat.effort] ?? seat.effort} @ {seatDeviceLabel(inventory, seat.deviceId)}
      </span>
      {blocked && support && (
        <span className={`pill-badge ${support.state === 'error' ? 'warn' : 'err'}`} data-testid="seat-chip-device">
          {device?.label}：{support.reason}
        </span>
      )}
    </span>
  );
}

/* ───────────────────────── 槽位调整区 ───────────────────────── */

type AddMode = 'primary' | 'fallback';

interface SlotEditorProps {
  slot: WorkflowSlot;
  seats: readonly ExecutionSeat[];
  inventory: SeatInventory;
  executables: readonly SeatOption[];
  aliases: readonly AliasView[];
  onChange: (seats: ExecutionSeat[]) => void;
}

function SlotEditor({ slot, seats, inventory, executables, aliases, onChange }: SlotEditorProps) {
  const label = ROLE_SLOT_LABEL[slot];
  const [mode, setMode] = useState<AddMode>('primary');
  const [note, setNote] = useState<string | null>(null);
  const radioName = useId();
  const full = seats.length >= MAX_SEATS_PER_SLOT;
  const effectiveMode: AddMode = seats.length === 0 || (mode === 'fallback' && full) ? 'primary' : mode;

  const add = (seat: ExecutionSeat): void => {
    const existing = seats.findIndex((item) => sameSeatRef(item, seat));
    if (effectiveMode === 'primary') {
      const rest = seats.slice(1).filter((item) => !sameSeatRef(item, seat));
      onChange([seat, ...rest].slice(0, MAX_SEATS_PER_SLOT));
      setNote(`${label}的主席位已设为 ${seatText(seat, inventory)}`);
      return;
    }
    if (existing >= 0) {
      setNote('这个席位已经在该槽位中（同一工具、模型别名与设备只能出现一次）。');
      return;
    }
    if (full) {
      setNote(`每个槽位最多 ${MAX_SEATS_PER_SLOT} 个席位。`);
      return;
    }
    onChange([...seats, seat]);
    setNote(`已添加第 ${seats.length} 个备选席位：${seatText(seat, inventory)}`);
  };

  const move = (index: number, delta: number): void => {
    const target = index + delta;
    if (target < 0 || target >= seats.length) return;
    const next = [...seats];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };

  return (
    <div className="seat-editor" role="group" aria-label={`${label} · 调整席位`} data-editor-slot={slot}>
      {seats.length > 0 && (
        <ol className="seat-editor-list" aria-label={`${label}席位顺序`}>
          {seats.map((seat, index) => (
            <li key={`${seat.executableId}-${seat.aliasId}-${seat.deviceId}`} className="seat-editor-item">
              <span className="seat-editor-order">{index === 0 ? '主席位' : `备选 ${index}`}</span>
              <SeatChip seat={seat} inventory={inventory} primary={index === 0} />
              <span className="seat-editor-actions">
                <button type="button" className="btn-subtle btn-sm" aria-label="上移席位" disabled={index === 0} onClick={() => move(index, -1)}>
                  上移
                </button>
                <button
                  type="button"
                  className="btn-subtle btn-sm"
                  aria-label="下移席位"
                  disabled={index === seats.length - 1}
                  onClick={() => move(index, 1)}
                >
                  下移
                </button>
                <button
                  type="button"
                  className="btn-subtle btn-sm"
                  aria-label="移除席位"
                  onClick={() => onChange(seats.filter((_, at) => at !== index))}
                >
                  移除
                </button>
              </span>
            </li>
          ))}
        </ol>
      )}

      <div className="seat-editor-mode" role="radiogroup" aria-label="添加方式">
        <label className="wfe-check">
          <input type="radio" name={radioName} checked={effectiveMode === 'primary'} onChange={() => setMode('primary')} />
          <span>{seats.length === 0 ? '设定主席位' : '替换主席位'}</span>
        </label>
        <label className="wfe-check">
          <input
            type="radio"
            name={radioName}
            checked={effectiveMode === 'fallback'}
            disabled={seats.length === 0 || full}
            onChange={() => setMode('fallback')}
          />
          <span>添加为备选{full ? `（已达 ${MAX_SEATS_PER_SLOT} 个上限）` : ''}</span>
        </label>
      </div>

      <SeatPicker
        executables={executables}
        aliases={aliases}
        inventory={inventory}
        legend={`${label} · 选择席位`}
        submitLabel={effectiveMode === 'primary' ? '设为主席位' : '添加为备选'}
        onAdd={add}
      />
      {note && (
        <p className="dsx-note" role="status" data-testid="seat-editor-note">
          {note}
        </p>
      )}
      {seats.length > 0 && (
        <div className="seat-editor-foot">
          <button type="button" className="btn-subtle btn-sm" onClick={() => onChange([])}>
            改为自动匹配
          </button>
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── 页面 ───────────────────────── */

const NO_ALIASES: readonly AliasView[] = [];

export function SeatsTab() {
  const snapshot = useAliasesStore((state) => state.snapshot);
  const loadAliases = useAliasesStore((state) => state.load);
  const inventory = useSeatInventory();
  const view = useSlotSeatsStore((state) => state.view);
  const status = useSlotSeatsStore((state) => state.status);
  const loadError = useSlotSeatsStore((state) => state.loadError);
  const saving = useSlotSeatsStore((state) => state.saving);
  const saveError = useSlotSeatsStore((state) => state.saveError);
  const pending = useSlotSeatsStore((state) => state.pendingConfirm);
  const conflict = useSlotSeatsStore((state) => state.conflict);
  const lastSavedRevision = useSlotSeatsStore((state) => state.lastSavedRevision);
  const load = useSlotSeatsStore((state) => state.load);
  const save = useSlotSeatsStore((state) => state.save);
  const clearFeedback = useSlotSeatsStore((state) => state.clearFeedback);

  const [draft, setDraft] = useState<SlotSeatPlan | null>(null);
  const [editing, setEditing] = useState<WorkflowSlot | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const editorBase = useId();

  useEffect(() => {
    void load({ force: true });
    void loadAliases();
  }, [load, loadAliases]);
  // 离开本页时放弃挂起的确认（不残留旧挑战；配置保持原样）
  useEffect(() => () => useSlotSeatsStore.getState().cancelPending(), []);

  const saved = useMemo(() => planFromSlots(view?.slots), [view]);
  const plan: SlotSeatPlan = draft ?? saved;
  const dirty = draft !== null && !plansEqual(draft, saved);
  const aliases = snapshot?.aliases ?? NO_ALIASES;
  const executables = useMemo<SeatOption[]>(
    () => (snapshot?.executables ?? []).filter((exe) => exe.enabled).map((exe) => ({ id: exe.id, label: driverLabel(exe.id) })),
    [snapshot],
  );
  const presets = useMemo(
    () => buildSeatPresets({ inventory, aliases: snapshot ? snapshot.aliases : null, executables: snapshot?.executables ?? null }),
    [inventory, snapshot],
  );
  const active = matchSeatPreset(plan, presets);
  const current = view ? matchSeatPreset(saved, presets) : null;
  const busy = saving || pending !== null;
  const changedSlots = SLOT_ORDER.filter((slot) => !slotSeatsEqual(plan[slot], saved[slot]));

  const updateSlot = (slot: WorkflowSlot, seats: ExecutionSeat[]): void => {
    setDraft({ ...plan, [slot]: seats });
    setNotice(null);
    clearFeedback();
  };

  const applyPreset = (preset: SeatPreset): void => {
    if (busy) return;
    clearFeedback();
    if (preset.id === 'custom') {
      setEditing((open) => open ?? 'controller');
      setNotice('自定义：在下方逐个槽位指定主席位与备选席位，保存后生效。');
      return;
    }
    const next = presetPlan(preset);
    if (!next) return;
    setDraft(next);
    setEditing(null);
    setNotice(`已套用「${preset.title}」：${preset.description}。保存后生效。`);
  };

  const onSave = async (): Promise<void> => {
    if (!dirty || busy) return;
    setNotice(null);
    const outcome = await save(plan);
    if (outcome === 'saved') {
      setDraft(null);
      setEditing(null);
    }
  };

  const discard = (): void => {
    setDraft(null);
    setNotice(null);
    clearFeedback();
  };

  const clearAll = (): void => {
    clearFeedback();
    setDraft(emptySlotSeatPlan());
    setEditing(null);
    setNotice('已清空全部席位：保存后六个槽位都按自动匹配。');
  };

  if (view === null && status === 'error') {
    return (
      <section className="np-section seats-tab" aria-label="角色与席位">
        <ErrorCard error={loadError} where="角色与席位 · slot_seats_get" onRetry={() => void load({ force: true })} retryMode="always" />
      </section>
    );
  }

  return (
    <section className="np-section seats-tab" aria-label="角色与席位" aria-busy={status === 'loading' || undefined}>
      <div className="np-section-head">
        <h3>
          角色与席位
          <span className="np-section-sub">
            {view ? `配置版本 ${view.revision} · 已指定 ${configuredSlotCount(saved)} / ${SLOT_ORDER.length} 个槽位` : '正在读取席位配置…'}
          </span>
        </h3>
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={busy || status === 'loading'}
          onClick={() => {
            clearFeedback();
            void load({ force: true });
          }}
        >
          <Icon icon={RefreshCw} size="xs" />
          重新读取席位配置
        </button>
      </div>
      <p className="np-note">
        每个逻辑槽位按顺序使用其中的席位：主席位优先，忙碌或不可用时由备选席位依次接替；未指定席位的槽位按自动匹配。
        任何工具都可以担任任何槽位，可用性取决于设备上检测到的工具与下方诊断。
      </p>

      <SeatPresetPicker presets={presets} value={active} current={current} onSelect={applyPreset} disabled={busy} />
      {notice && (
        <p className="np-status" role="status" data-testid="seats-notice">
          {notice}
        </p>
      )}

      <div className="table-wrap">
        <table className="clean-table seats-table" aria-label="逻辑槽位与执行席位">
          <thead>
            <tr>
              <th scope="col">槽位</th>
              <th scope="col">主席位</th>
              <th scope="col">备选席位</th>
              <th scope="col">诊断</th>
              <th scope="col">
                <span className="sr-only">操作</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {SLOT_ORDER.map((slot) => {
              const seats = plan[slot];
              const label = ROLE_SLOT_LABEL[slot];
              const issues = slotIssues(view, slot);
              const changed = !slotSeatsEqual(seats, saved[slot]);
              const open = editing === slot;
              const editorId = `${editorBase}-${slot}`;
              return (
                <Fragment key={slot}>
                <tr data-slot={slot} className={`seats-row${changed ? ' is-changed' : ''}${open ? ' is-open' : ''}`}>
                  <th scope="row">
                    <span className="seats-slot-name">{label}</span>
                    <span className="seats-slot-hint">{SLOT_HINT[slot]}</span>
                  </th>
                  <td data-field="primary">
                    {seats.length === 0 ? (
                      <span className="seats-auto">自动匹配</span>
                    ) : (
                      <SeatChip seat={seats[0]} inventory={inventory} primary />
                    )}
                    {changed && <span className="pill-badge sig seats-changed">未保存</span>}
                  </td>
                  <td data-field="fallbacks">
                    {seats.length <= 1 ? (
                      <span className="np-muted">—</span>
                    ) : (
                      <ol className="seats-fallbacks" aria-label={`${label}备选席位`}>
                        {seats.slice(1).map((seat) => (
                          <li key={`${seat.executableId}-${seat.aliasId}-${seat.deviceId}`}>
                            <SeatChip seat={seat} inventory={inventory} primary={false} />
                          </li>
                        ))}
                      </ol>
                    )}
                  </td>
                  <td data-field="issues">
                    {issues.length === 0 ? (
                      <span className="np-muted">{view === null ? '—' : '无'}</span>
                    ) : (
                      <ul className="seats-issues" aria-label={`${label}诊断`} data-testid={`seat-issues-${slot}`}>
                        {issues.map((issue) => (
                          <li key={`${issue.seat.executableId}-${issue.seat.aliasId}-${issue.seat.deviceId}-${issue.code}`} title={confirmationCopy(issue.message)} data-code={issue.code}>
                            {issueText(issue, inventory)}
                          </li>
                        ))}
                        {changed && <li className="seats-issues-hint">以上诊断针对已保存的配置，保存后重新诊断</li>}
                      </ul>
                    )}
                  </td>
                  <td className="seats-actions">
                    <button
                      type="button"
                      className="btn-subtle btn-sm"
                      aria-label={`调整${label}席位`}
                      aria-expanded={open}
                      aria-controls={open ? editorId : undefined}
                      disabled={busy}
                      onClick={() => setEditing(open ? null : slot)}
                    >
                      {open ? '收起' : '调整'}
                    </button>
                  </td>
                </tr>
                {open && (
                  <tr className="seats-editor-row">
                    <td colSpan={5} id={editorId}>
                      <SlotEditor
                        key={slot}
                        slot={slot}
                        seats={seats}
                        inventory={inventory}
                        executables={executables}
                        aliases={aliases}
                        onChange={(next) => updateSlot(slot, next)}
                      />
                    </td>
                  </tr>
                )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {conflict && (
        <p className="seats-alert" role="alert" data-testid="seats-conflict">
          席位配置已在别处被修改
          {conflict.expectedRevision !== null && conflict.actualRevision !== null
            ? `（版本 ${conflict.expectedRevision} → ${conflict.actualRevision}）`
            : ''}
          ，已重新读取最新配置。你的修改仍保留在上方，请核对后重新保存。
        </p>
      )}
      {saveError && <ErrorCard error={saveError} where="角色与席位 · 保存" compact />}
      {lastSavedRevision !== null && !dirty && (
        <p className="np-status" role="status" data-testid="seats-saved">
          已保存 · 配置版本 {lastSavedRevision}。新的席位从下一次运行起生效。
        </p>
      )}

      <SlotSeatsConfirmGate inventory={inventory} />

      <div className="seats-foot">
        <span className="np-status" data-testid="seats-dirty">
          {dirty ? `有未保存的修改（${changedSlots.length} 个槽位）` : view ? '与已保存的配置一致' : ''}
        </span>
        <div className="seats-foot-actions">
          <button
            type="button"
            className="btn-subtle btn-sm"
            disabled={busy || configuredSlotCount(plan) === 0}
            onClick={clearAll}
          >
            全部恢复自动匹配
          </button>
          <button type="button" className="btn-subtle btn-sm" disabled={busy || !dirty} onClick={discard}>
            放弃修改
          </button>
          <button type="button" className="btn-ink btn-sm" disabled={busy || !dirty} onClick={() => void onSave()}>
            {saving ? '正在保存…' : pending ? '等待确认…' : '保存席位配置'}
          </button>
        </div>
      </div>
    </section>
  );
}

export default SeatsTab;
