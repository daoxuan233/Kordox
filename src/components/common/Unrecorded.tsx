/**
 * `<Unrecorded>`：「未记录」铁律的通用组件（FE-08 · CP §8.4 · CP §9.1 C-04「未知值存 NULL，绝不写 0」）。
 *
 * - 缺失值：`null` / `undefined` / `''`（以及非有限数 NaN / ±Infinity，属于无效读数）一律显示「未记录」；
 *   **真实数值 `0` 照常显示 `0`**——0 是有意义的读数，不能被当成缺失。
 * - 计数类字段走三态（resolveCount / `<UnrecordedCount>`），判定依据是 span 的 `parserCaps`（types.ts ParserCapabilities）：
 *     unsupported：`parserCaps[cap] === false`，解析器根本不报告该字段 → 「未记录」；即使数据里是 0 也不显示
 *                  （此时的 0 是假零，显示出来会误导）；
 *     unrecorded ：解析器支持（或能力未知），但值缺失 → 「未记录」；
 *     recorded   ：值为有限数字 → 照常显示（含 0）。
 * - 样式沿用全局 `.unrecorded`（layout.css：斜体 · 无衬线），颜色由使用处的 token 决定（FA-01 零颜色字面量）。
 *
 * NodesModal（FE-07）的 nodes/format.tsx 内另有一个同语义的局部实现；本组件是看板 / 画布及后续视图共用的版本。
 */

import type { ReactNode } from 'react';
import type { ParserCapabilities } from '../../ipc/types';

export const UNRECORDED_LABEL = '未记录';
/** V1.1 M0 · 紧凑变体：密集读数（看板卡片 / 表格）里缺失值显示为短横线，悬停说明「尚未记录」。 */
export const UNRECORDED_DASH = '—';
export const UNRECORDED_HINT = '尚未记录';

/**
 * 缺失值的展示形态：label = 「未记录」（缺省）；dash = 「—」+ 悬停「尚未记录」（V1.1 M0 降噪，用于密集读数）。
 * 两种形态都保留 `.unrecorded` 与 data-unrecorded 标记，便于测试与样式定位；真实 0 一律照常显示 0。
 */
export type UnrecordedVariant = 'label' | 'dash';

function unrecordedTitle(variant: UnrecordedVariant, reason: string | undefined): string | undefined {
  if (variant === 'label') return reason;
  return reason ? `${UNRECORDED_HINT}：${reason}` : UNRECORDED_HINT;
}

function unrecordedClass(variant: UnrecordedVariant, className: string | undefined): string {
  const base = variant === 'dash' ? 'unrecorded is-dash' : 'unrecorded';
  return className ? `${base} ${className}` : base;
}

/** null / undefined / '' / 非有限数 → 缺失（0 不是缺失）。 */
export function isUnrecordedValue(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return true;
  return typeof value === 'number' && !Number.isFinite(value);
}

export interface UnrecordedProps {
  value: unknown;
  /** 已记录时的自定义渲染（如格式化时间）；缺省为 String(value)。 */
  children?: ReactNode;
  /** 「未记录」的悬停说明（例如数据来源）。 */
  reason?: string;
  className?: string;
  /** 缺失值形态（缺省 label =「未记录」）。 */
  variant?: UnrecordedVariant;
}

export function Unrecorded({ value, children, reason, className, variant = 'label' }: UnrecordedProps) {
  if (isUnrecordedValue(value)) {
    return (
      <span
        className={unrecordedClass(variant, className)}
        data-unrecorded="missing"
        title={unrecordedTitle(variant, reason)}
      >
        {variant === 'dash' ? UNRECORDED_DASH : UNRECORDED_LABEL}
      </span>
    );
  }
  return <>{children ?? String(value)}</>;
}

/* ───────────────────────── 计数三态（parserCaps） ───────────────────────── */

export type CountCapability = keyof ParserCapabilities;
export type CountState = 'unsupported' | 'unrecorded' | 'recorded';

export interface CountReading {
  state: CountState;
  /** 仅 recorded 时为数字。 */
  value: number | null;
}

/**
 * 计数类字段三态判定（纯函数）。
 * @param value 计数值（null / undefined / '' / NaN = 缺失）
 * @param caps  span 的 parserCaps；null / undefined = 能力未知（只按值判定）
 * @param cap   该计数对应的能力位（file / mcp / skill / usage / duration）
 */
export function resolveCount(
  value: unknown,
  caps?: Partial<ParserCapabilities> | null,
  cap?: CountCapability,
): CountReading {
  if (cap !== undefined && caps != null && caps[cap] === false) return { state: 'unsupported', value: null };
  if (typeof value === 'number' && Number.isFinite(value)) return { state: 'recorded', value };
  return { state: 'unrecorded', value: null };
}

const COUNT_REASON: Readonly<Record<Exclude<CountState, 'recorded'>, string>> = {
  unsupported: '解析器不报告该字段（parserCaps = false）',
  unrecorded: '解析器支持该字段，但本次没有记录',
};

export interface UnrecordedCountProps {
  value: unknown;
  caps?: Partial<ParserCapabilities> | null;
  cap?: CountCapability;
  /** 已记录时的格式化（缺省 String）。 */
  format?: (value: number) => ReactNode;
  className?: string;
  /** 缺失值形态（缺省 label =「未记录」）。 */
  variant?: UnrecordedVariant;
}

export function UnrecordedCount({ value, caps, cap, format, className, variant = 'label' }: UnrecordedCountProps) {
  const reading = resolveCount(value, caps, cap);
  if (reading.state !== 'recorded' || reading.value === null) {
    const state = reading.state === 'recorded' ? 'unrecorded' : reading.state;
    const reason = cap ? `${COUNT_REASON[state]} · ${cap}` : COUNT_REASON[state];
    return (
      <span
        className={unrecordedClass(variant, className)}
        data-unrecorded={state}
        title={variant === 'dash' ? `${UNRECORDED_HINT}：${reason}` : reason}
      >
        {variant === 'dash' ? UNRECORDED_DASH : UNRECORDED_LABEL}
      </span>
    );
  }
  return <>{format ? format(reading.value) : String(reading.value)}</>;
}
