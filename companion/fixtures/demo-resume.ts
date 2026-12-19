// 演示夹具：抢批与续传。DECISION_STALE（电脑先批）→ 成功回执；按 afterSeq 补齐漏掉的事件；gap → 全量刷新。

import type { DecisionStaleDetail } from '../src/ccp/bindings/DecisionStaleDetail';
import type { InboxEvent } from '../src/ccp/bindings/InboxEvent';
import type { InboxSubscribeParams } from '../src/ccp/bindings/InboxSubscribeParams';
import type { InboxSubscribeResult } from '../src/ccp/bindings/InboxSubscribeResult';

export const DEMO_STALE = {
  state: 'resolved',
  currentRev: 4,
  actorChannel: 'desktop',
  actorDeviceId: null,
  actorDeviceName: null,
  actorDeviceRevoked: false,
  actorPath: 'desktop',
  resolvedAt: 1765249928000,
  choice: 'merge-both',
} satisfies DecisionStaleDetail;

export const DEMO_RESUME_CURSOR = { afterSeq: 480 } satisfies InboxSubscribeParams;

export const DEMO_RESUME_EVENTS = [
  { seq: 481, kind: 'decision.resolved', projectId: 'demo-api', runId: 'run-decide-1', summary: { title: '方案分歧已在电脑上处理' } },
  { seq: 482, kind: 'merge.ready', projectId: 'demo-web', runId: 'run-merge-1', summary: { title: '沙箱产出待合入' } },
] satisfies InboxEvent[];

export const DEMO_RESUME_OK = { gap: false } satisfies InboxSubscribeResult;

export const DEMO_RESUME_GAP = { gap: true } satisfies InboxSubscribeResult;
