import { useEffect, useState } from 'react';

/** 运行中的 span / 编排行的耗时每秒刷新一次；active = false 时不启动计时器（空闲不跑定时器）。 */
export function useNowWhile(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
