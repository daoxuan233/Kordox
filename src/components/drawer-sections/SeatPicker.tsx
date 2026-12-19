/**
 * 执行席位选择器（FE-N1）：按「可执行程序 → 模型别名 → 思考强度 → 设备」依次选择一个执行席位，点击「添加席位」交给宿主。
 *
 * - 可执行程序：宿主提供的选项 + 别名快照中出现的可执行程序（自动补入）；模型别名只列该程序已启用的别名，
 *   思考强度只列别名支持的档位（未列出档位时全部可选，默认「高」）。
 * - 设备：由席位库存（state/seatInventory）逐台判定，选项名为「<程序> · <设备>」（如「Claude · node-a」），
 *   同名工具在多台设备上各占一项；未检测到此程序 / 设备未启用 / 设备离线的设备归入「暂不可用」分组并注明中文原因，
 *   不可选择。没有任何探测数据时不阻止选择（是否可用由调度在运行时判定）。
 * - 不内置任何厂商名：可用性完全来自库存数据。重复席位判断、加入后的提示由宿主（SlotSeatSection）负责。
 */

import { useState } from 'react';
import { CircleCheck, CircleHelp, TriangleAlert } from 'lucide-react';
import { EFFORTS, type AliasView, type Effort, type ExecutionSeat } from '../../ipc/types';
import { defaultSeatDevice, seatDeviceOptions, type SeatDeviceOption, type SeatInventory } from '../../state/seatInventory';
import { Icon } from '../Icon';
import { driverLabel } from '../canvas/workflowModel';
import './drawerSections.css';

export interface SeatOption {
  id: string;
  label: string;
}

export const EFFORT_LABEL: Readonly<Record<Effort, string>> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
};

/** 别名支持的思考强度（按 EFFORTS 顺序）；别名未列出档位时视为全部可选。 */
export function aliasEfforts(alias: Pick<AliasView, 'efforts'> | null): Effort[] {
  if (!alias || alias.efforts.length === 0) return [...EFFORTS];
  return EFFORTS.filter((effort) => alias.efforts.some((item) => item.effort === effort));
}

/** 可执行程序选项：宿主提供的选项在前，别名快照中已启用别名的可执行程序自动补入（保持首次出现顺序）。 */
export function seatExecutableOptions(executables: readonly SeatOption[], aliases: readonly AliasView[]): SeatOption[] {
  const options: SeatOption[] = [...executables];
  for (const alias of aliases) {
    if (alias.enabled && !options.some((option) => option.id === alias.executable)) {
      options.push({ id: alias.executable, label: driverLabel(alias.executable) });
    }
  }
  return options;
}

/** 设备选项的界面文字：可选且已探活时只显示「<程序> · <设备>」，其余附上原因。 */
export function seatDeviceOptionText(option: SeatDeviceOption): string {
  return option.support.state === 'ready' ? option.label : `${option.label}（${option.support.reason}）`;
}

/** 某程序的设备概况：「Claude 已在 3 台设备上探活：node-a、node-b、node-c；1 台暂不可用」。没有任何定论时返回 null。 */
export function seatDeviceSummary(executableLabel: string, options: readonly SeatDeviceOption[]): string | null {
  if (options.every((option) => option.support.state === 'unknown')) return null;
  const ready = options.filter((option) => option.support.state === 'ready');
  const blocked = options.filter((option) => !option.support.selectable).length;
  const head =
    ready.length > 0
      ? `${executableLabel} 已在 ${ready.length} 台设备上探活：${ready.map((option) => option.deviceLabel).join('、')}`
      : `暂无设备探活到 ${executableLabel}`;
  return blocked > 0 ? `${head}；${blocked} 台暂不可用` : head;
}

export interface SeatPickerProps {
  /** 可选的可执行程序（内置 + 用户接入的自定义工具）。 */
  executables?: readonly SeatOption[];
  /** 别名快照中的模型别名。 */
  aliases?: readonly AliasView[];
  /** 席位库存（设备可用性与能力实测）。 */
  inventory: SeatInventory;
  /** 点击「添加席位」时交出所选席位。 */
  onAdd: (seat: ExecutionSeat) => void;
  /** 分组标题（同时作为分组的无障碍名称）。 */
  legend?: string;
  submitLabel?: string;
}

const NO_OPTIONS: readonly SeatOption[] = [];
const NO_ALIASES: readonly AliasView[] = [];

export function SeatPicker({
  executables = NO_OPTIONS,
  aliases = NO_ALIASES,
  inventory,
  onAdd,
  legend = '添加执行席位',
  submitLabel = '添加席位',
}: SeatPickerProps) {
  const [pickExe, setPickExe] = useState('');
  const [pickAlias, setPickAlias] = useState('');
  const [pickEffort, setPickEffort] = useState<Effort | ''>('');
  const [pickDevice, setPickDevice] = useState('');

  const exeOptions = seatExecutableOptions(executables, aliases);
  const exe = exeOptions.find((option) => option.id === pickExe) ?? exeOptions[0] ?? null;
  const exeId = exe?.id ?? '';
  const aliasOptions = aliases.filter((alias) => alias.enabled && alias.executable === exeId);
  const aliasId = aliasOptions.some((alias) => alias.id === pickAlias) ? pickAlias : (aliasOptions[0]?.id ?? '');
  const effortOptions = aliasEfforts(aliasOptions.find((alias) => alias.id === aliasId) ?? null);
  const effort: Effort =
    pickEffort !== '' && effortOptions.includes(pickEffort) ? pickEffort : effortOptions.includes('high') ? 'high' : effortOptions[0];

  const deviceOptions = exe ? seatDeviceOptions(inventory, exe.id, exe.label) : [];
  const usable = deviceOptions.filter((option) => option.support.selectable);
  const blocked = deviceOptions.filter((option) => !option.support.selectable);
  const deviceId = defaultSeatDevice(deviceOptions, pickDevice);
  const selected = deviceOptions.find((option) => option.id === deviceId) ?? null;
  const summary = exe ? seatDeviceSummary(exe.label, deviceOptions) : null;
  const canAdd = exeId !== '' && aliasId !== '' && deviceId !== '';

  const renderOption = (option: SeatDeviceOption) => (
    <option key={option.id} value={option.id} disabled={!option.support.selectable}>
      {seatDeviceOptionText(option)}
    </option>
  );

  return (
    <>
      <fieldset className="dsx-seat-add" aria-label={legend}>
        <legend className="wfe-label">{legend}</legend>
        <select
          className="wfe-input"
          aria-label="席位可执行程序"
          value={exeId}
          onChange={(event) => {
            setPickExe(event.target.value);
            setPickAlias('');
            setPickEffort('');
          }}
        >
          {exeOptions.length === 0 && <option value="">没有可选的可执行程序</option>}
          {exeOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
        <select
          className="wfe-input"
          aria-label="席位模型别名"
          value={aliasId}
          disabled={aliasOptions.length === 0}
          onChange={(event) => {
            setPickAlias(event.target.value);
            setPickEffort('');
          }}
        >
          {aliasOptions.length === 0 && <option value="">该程序没有可用的模型别名</option>}
          {aliasOptions.map((alias) => (
            <option key={alias.id} value={alias.id}>
              {alias.id} · {alias.display}
            </option>
          ))}
        </select>
        <select className="wfe-input" aria-label="席位思考强度" value={effort} onChange={(event) => setPickEffort(event.target.value as Effort)}>
          {effortOptions.map((item) => (
            <option key={item} value={item}>
              {EFFORT_LABEL[item]}
            </option>
          ))}
        </select>
        <select
          className="wfe-input"
          aria-label="席位设备"
          value={deviceId}
          disabled={deviceOptions.length === 0}
          onChange={(event) => setPickDevice(event.target.value)}
        >
          {usable.length === 0 && <option value="">{exe ? `没有可运行 ${exe.label} 的设备` : '没有可选的设备'}</option>}
          {blocked.length === 0 ? (
            usable.map(renderOption)
          ) : (
            <>
              {usable.length > 0 && <optgroup label="可选设备">{usable.map(renderOption)}</optgroup>}
              <optgroup label="暂不可用">{blocked.map(renderOption)}</optgroup>
            </>
          )}
        </select>
        <button type="button" className="btn-subtle btn-sm" disabled={!canAdd} onClick={() => onAdd({ executableId: exeId, aliasId, effort, deviceId })}>
          {submitLabel}
        </button>
      </fieldset>
      {summary && (
        <p className="dsx-note" data-testid="seat-device-summary">
          {summary}
        </p>
      )}
      {selected && <SeatDeviceStatus option={selected} />}
    </>
  );
}

/** 所选设备的状态行：已探活 / 暂无定论 / 探测出错，附版本与能力实测情况。 */
function SeatDeviceStatus({ option }: { option: SeatDeviceOption }) {
  const { state, reason, version } = option.support;
  const tone = state === 'ready' ? 'is-ok' : state === 'error' ? 'is-warn' : 'is-idle';
  const glyph = state === 'ready' ? CircleCheck : state === 'error' ? TriangleAlert : CircleHelp;
  const parts = [`${option.label}：${reason}`];
  if (version) parts.push(`版本 ${version}`);
  if (state === 'unknown') parts.push('是否可用将在运行时确认');
  if (state === 'error') parts.push('运行时可能失败');
  if (!option.verified) parts.push('能力尚未实测');
  return (
    <p className={`dsx-note dsx-seat-device ${tone}`} data-testid="seat-device-status" data-state={state}>
      <Icon icon={glyph} size="xs" />
      <span>{parts.join(' · ')}</span>
    </p>
  );
}

export default SeatPicker;
