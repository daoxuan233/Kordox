/**
 * 放置判定覆盖计数（M1-F04-A · 诊断）：前端离线预估被后端预检推翻的累计次数，按放置目标分桶。
 *
 * - 按需模块（AD-20）：只由 placementConfirmFlow · verifyPlacement 上报，随其经 import('./placementConfirmFlow')
 *   动态加载——不进入口 JS，也不静态打进 TopologyCanvas chunk。
 * - 诊断面板 / 开发者模式经 readPlacementOverrides / subscribePlacementOverrides 读取；测试经 resetPlacementOverrides 隔离。
 */

/** 离线预估被后端预检推翻的累计次数（按放置目标分桶）。 */
export interface PlacementOverrideStats {
  total: number;
  byTarget: Readonly<Record<string, number>>;
}

let stats: PlacementOverrideStats = { total: 0, byTarget: {} };
const listeners = new Set<(next: PlacementOverrideStats) => void>();

/** 记录一次「前端离线预估与后端预检结论不一致、已按后端覆盖」，通知订阅者（诊断上报）；返回累计次数。 */
export function reportPlacementOverride(targetKey: string): number {
  const { total, byTarget } = stats;
  stats = { total: total + 1, byTarget: { ...byTarget, [targetKey]: (byTarget[targetKey] ?? 0) + 1 } };
  for (const listener of [...listeners]) listener(stats);
  return stats.total;
}

export const readPlacementOverrides = (): PlacementOverrideStats => stats;

/** 订阅覆盖计数（诊断面板 / 开发者模式读取）；返回取消订阅函数。 */
export function subscribePlacementOverrides(listener: (next: PlacementOverrideStats) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** 测试隔离。 */
export function resetPlacementOverrides(): void {
  stats = { total: 0, byTarget: {} };
}
