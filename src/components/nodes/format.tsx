/**
 * NodesModal 共用的展示小件（FE-07）：「未记录」、时间与耗时格式化、变量名芯片。
 *
 * - `<Unrecorded>`：null / undefined / '' 显示「未记录」，0 照常显示（CP §8.4「未记录」铁律）。
 * - 变量名芯片只渲染名称（apiKeyEnvMasked / envRemoved / envSetKeys），绝不渲染任何变量值。
 */

import type { ReactNode } from 'react';
import { formatAbsoluteTime } from '../../state/sidebarTree';
import { useUiStore } from '../../state/ui';

/**
 * V1.1 M0 · L2 披露：只在开发者模式下渲染的技术副标题（命令名 / 数据源 / 内部组件名）。
 * 非开发者模式下返回 null（不占位、不进入可访问名称）。
 */
export function DevSub({ children }: { children: ReactNode }) {
  const developerMode = useUiStore((state) => state.developerMode);
  if (!developerMode) return null;
  return <span className="np-section-sub">{children}</span>;
}

/** 当前是否处于开发者模式（底层字段 / 原始标识的 L2 披露开关）。 */
export function useDeveloperMode(): boolean {
  return useUiStore((state) => state.developerMode);
}

export function isUnrecorded(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

export function Unrecorded({ value, children }: { value: unknown; children?: ReactNode }) {
  if (isUnrecorded(value)) return <span className="unrecorded np-unrec">未记录</span>;
  return <>{children ?? String(value)}</>;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 最近探活等时间点：YYYY-MM-DD HH:MM（本地时区）；null → 「未记录」。 */
export function formatProbeTime(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '未记录';
  return formatAbsoluteTime(ms);
}

/** 时分秒（探测结果、重载回执）。 */
export function formatClock(ms: number): string {
  if (!Number.isFinite(ms)) return '未记录';
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** 毫秒耗时：保留原值，千分位分隔（tabular-nums）。null → 「未记录」。 */
export function formatDurationMs(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '未记录';
  return `${Math.round(ms).toLocaleString('en-US')} ms`;
}

/**
 * 名称芯片组：只显示名称；为空时显示 emptyLabel。
 * tone = 'env'（缺省）：环境变量名（虚线框，强调「只有名称、没有值」）；'plain'：agents / providers 等普通标识。
 */
export function NameChips({
  names,
  emptyLabel = '无',
  label,
  tone = 'env',
}: {
  names: readonly string[];
  emptyLabel?: string;
  label?: string;
  tone?: 'env' | 'plain';
}) {
  if (names.length === 0) return <span className="np-muted">{emptyLabel}</span>;
  return (
    <span className="np-chips" role="list" aria-label={label}>
      {names.map((name) => (
        <code key={name} className={tone === 'env' ? 'np-chip is-env' : 'np-chip'} role="listitem">
          {name}
        </code>
      ))}
    </span>
  );
}
