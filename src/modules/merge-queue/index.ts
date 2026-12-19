import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { MergeReviewPanelContext } from '../../kernel/slotContexts';

/**
 * merge-queue · 合入队列模块。
 *
 * 'merge-review.panel'：合入审阅面板中的「合入队列」小节——队列条目（序号 / 集成序 / 状态）、集成顺序、最近一次
 * 二分定位结论、就绪批次（摘要 / 文件分页 / 范围外路径逐条确认）与「应用批次」；回滚与中断态只读展示回执与条目状态。
 */
export function register(): void {
  registerUiExtension<MergeReviewPanelContext>({
    id: 'merge-queue.queue',
    module: 'merge-queue',
    slot: 'merge-review.panel',
    order: 30,
    when: (ctx) => ctx.enabledModules.includes('merge-queue'),
    Component: lazy(() => import('./MergeQueuePanel')),
  });
}
