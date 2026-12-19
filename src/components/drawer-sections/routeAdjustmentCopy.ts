/**
 * 调度调整（RouteAdjustment）的自然中文说明表。
 *
 * 只经懒加载分包引用（节点属性小节 / 决策详情），不进入口与常驻模块；文案不出现内部标识符。
 */

import type { RouteAdjustment } from '../../ipc/types';

export type RouteAdjustmentKind = RouteAdjustment['kind'];

export const ROUTE_ADJUSTMENT_TITLE: Readonly<Record<RouteAdjustmentKind, string>> = {
  seat_unavailable: '原席位不可用，已改用下一席位',
  cross_vendor_fallback: '已改用其他厂商的工具',
  unverified_seat_used: '已在知情确认后使用未实测的席位',
  quota_exhausted: '额度用尽，已改用下一席位',
  placement_redirected: '按放置规则改派到其他设备',
  smdp_persona: '为保持独立性调整了评审视角',
  shared_tool: '与其他职能共用同一工具，独立性降低',
  restricted_seed: '受限环境下使用了保守的初始设置',
  effort_changed: '已调整思考强度',
  data_driven: '根据赛马战绩推荐执行席位',
};

const UNAVAILABLE_REASON: Readonly<Record<string, string>> = {
  offline: '设备离线',
  capability_missing: '缺少所需能力',
  model_unavailable: '模型暂不可用',
  user_switched: '用户选择改用其他席位',
};

/** 单条调度调整的一句话说明（含不可用原因等补充信息）。 */
export function routeAdjustmentText(adjustment: RouteAdjustment): string {
  const title = ROUTE_ADJUSTMENT_TITLE[adjustment.kind] ?? '调度已调整';
  if (adjustment.kind === 'seat_unavailable') {
    const reason = UNAVAILABLE_REASON[adjustment.reason];
    return reason ? `${title}（${reason}）` : title;
  }
  if (adjustment.kind === 'quota_exhausted' && adjustment.to === null) return '额度用尽，暂无可替代的席位';
  if (adjustment.kind === 'data_driven') {
    const action = adjustment.mode === 'suggested' ? '建议采用' : '已自动采用';
    return `${action} ${adjustment.to.aliasId}（有效样本 ${adjustment.samples}，胜率下限 ${adjustment.lowerBoundPermille / 10}%）`;
  }
  return title;
}

/** 改用其他席位时将记录的调整原因。 */
export const SWITCH_SEAT_NOTE = `改用其他席位后，调度会记录：${ROUTE_ADJUSTMENT_TITLE.seat_unavailable}（${UNAVAILABLE_REASON.user_switched}）。`;
