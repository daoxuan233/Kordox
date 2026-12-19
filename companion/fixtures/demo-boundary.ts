// 演示夹具：红线边界。externalApprovalOnly 事项被网关以 GUARD_FORBIDDEN 拒绝（界面物理不渲染操作按钮）；
// 远端任务重试须先展开旧任务摘要并勾选，确认时携带 ackPriorRemoteJob。

import type { AckPriorRemoteJob } from '../src/ccp/bindings/AckPriorRemoteJob';
import type { GuardForbiddenDetail } from '../src/ccp/bindings/GuardForbiddenDetail';
import type { PriorJobView } from '../src/app/view';

export const DEMO_GUARD_FORBIDDEN = { reason: 'ExternalApprovalOnlyForbidden' } satisfies GuardForbiddenDetail;

export const DEMO_PRIOR_JOB = {
  title: 'demo-cli 构建脚本迁移',
  node: 'demo-node-1',
  state: '工作树干净，没有残留提交',
  lastStep: '单元测试通过后被中断',
} satisfies PriorJobView;

export const DEMO_ACK_PRIOR_REMOTE_JOB = {
  remoteJobId: 'job-7',
  priorSummaryDigest: '9999999999999999999999999999999999999999999999999999999999999999',
} satisfies AckPriorRemoteJob;
