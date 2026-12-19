// 演示夹具：证据 × 席位。证据包（evidence.get）在本版本恒为 null；验证摘要与席位结果为演示视图数据。
// 变异测试仪与战绩海报在界面上是灰态「后续版本启用」，夹具不为它们提供任何数字。

import type { EvidenceGetResult } from '../src/ccp/bindings/EvidenceGetResult';
import type { OrchStartResult } from '../src/ccp/bindings/OrchStartResult';
import type { SeatOutcome, VerifierCheck } from '../src/app/view';

export const DEMO_EVIDENCE = { evidenceReport: null } satisfies EvidenceGetResult;

export const DEMO_VERIFIER = [
  { label: '格式检查', passed: 1, total: 1 },
  { label: '静态检查', passed: 1, total: 1 },
  { label: '单元测试', passed: 47, total: 47 },
  { label: '合并后状态测试', passed: 64, total: 64 },
] satisfies VerifierCheck[];

export const DEMO_RACE_RESULT = {
  runId: 'run-race-1',
  seats: [
    { seatId: 'seat-1', worktreeId: 'wt-race-1' },
    { seatId: 'seat-2', worktreeId: 'wt-race-2' },
    { seatId: 'seat-4', worktreeId: 'wt-race-4' },
  ],
} satisfies OrchStartResult;

export const DEMO_SEAT_OUTCOMES = [
  { seatId: 'seat-1', model: 'demo-model-a', passed: 47, total: 47, verdict: 'pass' },
  { seatId: 'seat-2', model: 'demo-model-b', passed: 45, total: 47, verdict: 'fail' },
  { seatId: 'seat-4', model: 'demo-model-c', passed: 46, total: 47, verdict: 'fail' },
] satisfies SeatOutcome[];
