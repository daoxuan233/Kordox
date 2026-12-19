// 演示夹具：下发屏（已授权项目、文件搜索结果、赛马席位、下发草稿与赛马启动结果）。
// @ 引用胶囊只能来自 DEMO_FILE_SEARCH；预算滑块上限取会话设备的 maxTaskBudgetTokens。

import type { OrchStartParams } from '../src/ccp/bindings/OrchStartParams';
import type { OrchStartResult } from '../src/ccp/bindings/OrchStartResult';
import type { ProjectFilesSearchResult } from '../src/ccp/bindings/ProjectFilesSearchResult';
import type { ProjectListResult } from '../src/ccp/bindings/ProjectListResult';
import type { RaceSeat } from '../src/ccp/bindings/RaceSeat';

export const DEMO_PROJECTS = {
  projects: [{ projectId: 'demo-api' }, { projectId: 'demo-web' }, { projectId: 'demo-cli' }],
} satisfies ProjectListResult;

export const DEMO_FILE_SEARCH = {
  paths: [
    'demo-api/src/budget/guard.ts',
    'demo-api/src/budget/guard.test.ts',
    'demo-api/src/gateway/session.ts',
    'demo-api/docs/budget.md',
  ],
  truncated: false,
} satisfies ProjectFilesSearchResult;

export const DEMO_RACE_SEATS = [
  { seatId: 'seat-1', model: 'demo-model-a' },
  { seatId: 'seat-2', model: 'demo-model-b' },
  { seatId: 'seat-3', model: 'demo-model-a' },
  { seatId: 'seat-4', model: 'demo-model-c' },
] satisfies RaceSeat[];

export const DEMO_ORCH_DRAFT = {
  mode: 'sandbox_write',
  projectId: 'demo-api',
  sessionId: null,
  templateId: null,
  prompt: '为预算熔断补充按项目粒度的校验，并补齐单元测试。',
  refs: ['demo-api/src/budget/guard.ts'],
  maxBudgetTokens: 150000,
  auth: { requestId: 'demo-request-2', ts: 1765250000000, sig: 'AAAA' },
} satisfies OrchStartParams;

/** 同模型席位并存时网关回传 independence = low（界面温和提示，不阻断）。 */
export const DEMO_RACE_START = {
  runId: 'run-race-1',
  seats: [
    { seatId: 'seat-1', worktreeId: 'wt-race-1' },
    { seatId: 'seat-3', worktreeId: 'wt-race-3' },
  ],
  independence: 'low',
} satisfies OrchStartResult;
