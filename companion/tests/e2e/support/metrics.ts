// 时延与证据的逐轮登记：写入 target/companion-e2e/metrics/<name>.json，并作为附件挂到当前用例（报告可追溯）。
// 统计口径：P95 取最近秩（nearest-rank，ceil(0.95 × n) 位，n 个样本升序），与样本一并落盘，不做任何平滑。

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestInfo } from '@playwright/test';
import { METRICS_DIR } from './paths';

export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return Number.NaN;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1];
}

export function summarize(samples: readonly number[]): { n: number; min: number; p50: number; p95: number; max: number } {
  return {
    n: samples.length,
    min: samples.length ? Math.min(...samples) : Number.NaN,
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    max: samples.length ? Math.max(...samples) : Number.NaN,
  };
}

/** 单调时钟（毫秒，带小数）：测试进程内的 performance.now()。 */
export function monotonic(): number {
  return performance.now();
}

export async function recordMetric(testInfo: TestInfo, name: string, data: unknown): Promise<void> {
  mkdirSync(METRICS_DIR, { recursive: true });
  const body = `${JSON.stringify(data, null, 2)}\n`;
  writeFileSync(join(METRICS_DIR, `${name}.json`), body);
  await testInfo.attach(`${name}.json`, { body, contentType: 'application/json' });
}
