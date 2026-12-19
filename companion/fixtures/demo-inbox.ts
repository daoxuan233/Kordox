// 演示夹具：收件箱分段卡片与对应事件摘要（线数据 satisfies bindings；摘要形状见 src/app/view.ts 的 InboxSummary）。
// run-guard-1 虽在「待拍板」段，但 externalApprovalOnly = true，界面必须把它落到「需回电脑」且不给任何操作按钮。

import type { InboxEvent } from '../src/ccp/bindings/InboxEvent';
import type { InboxListResult } from '../src/ccp/bindings/InboxListResult';
import type { InboxSummary } from '../src/app/view';

export const DEMO_INBOX = {
  cards: [
    { runId: 'run-decide-1', segment: 'decide', queuedBehind: 0, externalApprovalOnly: false },
    { runId: 'run-fuse-1', segment: 'decide', queuedBehind: 2, externalApprovalOnly: false },
    { runId: 'run-remote-1', segment: 'decide', queuedBehind: 0, externalApprovalOnly: false },
    { runId: 'run-merge-1', segment: 'merge', queuedBehind: 0, externalApprovalOnly: false },
    { runId: 'run-merge-2', segment: 'merge', queuedBehind: 1, externalApprovalOnly: false },
    { runId: 'run-desk-1', segment: 'pc_only', queuedBehind: 0, externalApprovalOnly: true },
    { runId: 'run-guard-1', segment: 'decide', queuedBehind: 0, externalApprovalOnly: true },
  ],
  nextCursor: null,
} satisfies InboxListResult;

export const DEMO_INBOX_EVENTS = [
  {
    seq: 470,
    kind: 'decision.pending',
    projectId: 'demo-api',
    runId: 'run-decide-1',
    summary: {
      title: '架构方案分歧',
      detail: '两位协作者对沙箱网络策略有一处分歧，建议采用「综合并标注分歧」。',
      tier: 't1',
      opens: 'decision',
      rev: 3,
    } satisfies InboxSummary,
  },
  {
    seq: 474,
    kind: 'run.fuse',
    projectId: 'demo-api',
    runId: 'run-fuse-1',
    summary: {
      title: '轮次已达上限',
      detail: '验证已全部通过，等待你决定采纳当前产出或追加预算。',
      tier: 't2',
      opens: 'budget',
    } satisfies InboxSummary,
  },
  {
    seq: 475,
    kind: 'remote.retry',
    projectId: 'demo-cli',
    runId: 'run-remote-1',
    summary: {
      title: '远端任务重试',
      detail: '重试前须先展开并核对旧任务摘要。',
      tier: 't3',
      opens: 'boundary',
    } satisfies InboxSummary,
  },
  {
    seq: 476,
    kind: 'merge.ready',
    projectId: 'demo-web',
    runId: 'run-merge-1',
    summary: {
      title: '沙箱产出待合入',
      detail: '3 个文件全部在写入范围内，可逐行查看差异并带快照合入。',
      tier: 't2',
      opens: 'diff',
    } satisfies InboxSummary,
  },
  {
    seq: 478,
    kind: 'merge.ready',
    projectId: 'demo-cli',
    runId: 'run-merge-2',
    summary: {
      title: '产出含越界文件',
      detail: '有文件超出写入范围，合入须回电脑授予。',
      tier: 't2',
      opens: 'diff',
    } satisfies InboxSummary,
  },
  {
    seq: 479,
    kind: 'guard.desktop',
    projectId: 'demo-api',
    runId: 'run-desk-1',
    summary: {
      title: '高危命令需本机审批',
      detail: '该步骤请求修改全局信任设置，只能在电脑本机确认。',
      tier: 't3',
      opens: 'boundary',
    } satisfies InboxSummary,
  },
  {
    seq: 480,
    kind: 'guard.desktop',
    projectId: 'demo-web',
    runId: 'run-guard-1',
    summary: {
      title: '外部审批事项',
      detail: '该决策只接受电脑端的外部审批。',
      tier: 't2',
      opens: 'boundary',
    } satisfies InboxSummary,
  },
] satisfies InboxEvent[];
