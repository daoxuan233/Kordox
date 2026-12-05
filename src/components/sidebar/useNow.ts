/**
 * 相对时间的「当前时刻」：按固定间隔刷新（会话行的「N 分钟前」随之更新）。
 * 只有挂载侧栏时计时；间隔 30 秒，开销可忽略。
 */

import { useEffect, useState } from 'react';

export const NOW_TICK_MS = 30_000;

export function useNow(intervalMs: number = NOW_TICK_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
