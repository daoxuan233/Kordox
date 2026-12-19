/**
 * 功能模块 isolation（卡级隔离工作区）· UI 扩展注册（M1-F05）。
 *
 * - 'merge-review.panel'：合入审阅中该任务卡各次执行的卡级工作区与收割引用（只读）。
 * - 'workflow-drawer.section'：节点的写入权限与隔离方式（drawer-sections/IsolationSection，由 F04 节点属性侧栏迁入）。
 *
 * 只经 React.lazy 引入面板组件（不静态导入）；可见性统一以 `ctx.enabledModules.includes('isolation')` 为前置条件。
 */

import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { MergeReviewPanelContext, WorkflowDrawerSectionContext } from '../../kernel/slotContexts';

export function register(): void {
  registerUiExtension<MergeReviewPanelContext>({
    id: 'isolation.card-worktrees',
    module: 'isolation',
    slot: 'merge-review.panel',
    order: 10,
    when: (ctx) => ctx.enabledModules.includes('isolation'),
    Component: lazy(() => import('./CardWorktreesPanel')),
  });
  registerUiExtension<WorkflowDrawerSectionContext>({
    id: 'isolation.write-isolation',
    module: 'isolation',
    slot: 'workflow-drawer.section',
    order: 10,
    when: (ctx) => ctx.enabledModules.includes('isolation'),
    Component: lazy(() => import('./DrawerIsolationSection')),
  });
}
