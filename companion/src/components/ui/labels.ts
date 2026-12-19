// 界面共享文案与格式化（自然中文；协议枚举值在此映射为用户可读的说法，不在界面上直出内部标识）。

import type { DeviceTier } from '../../ccp/bindings/DeviceTier';
import type { InboxSegment } from '../../ccp/bindings/InboxSegment';
import type { PathKind, TierLevel } from '../../app/view';

/** 灰态卡统一文案（F-10：灰态卡内不出现任何数字）。 */
export const FEATURE_LATER = '后续版本启用';

export const PATH_LABEL: Readonly<Record<PathKind, string>> = {
  lan: '局域网直连',
  tailnet: 'Tailnet 直连',
  relay: '加密中继',
  offline: '重连中',
};

export const TIER_LABEL: Readonly<Record<TierLevel, string>> = {
  t0: 'T0 只读',
  t1: 'T1 滑动确认',
  t2: 'T2 生物识别',
  t3: 'T3 确认码 + 生物识别',
};

export const DEVICE_TIER_LABEL: Readonly<Record<DeviceTier, string>> = {
  t0: 'T0',
  t1: 'T1',
  t2: 'T2',
  t3_guarded: 'T3（部分，需快照与确认码）',
  t3_full: 'T3',
};

export const SEGMENT_LABEL: Readonly<Record<InboxSegment, string>> = {
  all: '全部',
  decide: '待拍板',
  merge: '待合入',
  pc_only: '需回电脑',
};

/** 路径候选协议 → 界面说法。 */
export const PROTO_LABEL: Readonly<Record<string, string>> = {
  'webrtc-direct': '局域网直连',
  wss: 'Tailnet 加密直连',
  relay: '加密中继',
};

/** 赛马席位 ID → 界面说法（seat-2 → 席位 2）；下发屏与证据屏共用。 */
export function seatLabel(seatId: string): string {
  return `席位 ${seatId.replace(/^seat-/, '')}`;
}

export function formatNumber(value: number): string {
  return value.toLocaleString('en-US');
}

const pad = (value: number): string => String(value).padStart(2, '0');

/** 本地时区 HH:mm。 */
export function formatClock(unixMs: number): string {
  const date = new Date(unixMs);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function shortHex(hex: string, length = 12): string {
  return hex.slice(0, length);
}
