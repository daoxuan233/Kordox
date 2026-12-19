/**
 * 功能模块 gates（验证与收割门禁）· UI 扩展注册（M1-F05）。
 *
 * - 'decision-card.section'：验证失败 / 收割发现项决策卡的服务端记录摘要（验证轮次、发现项处理状态；只读）。
 * - 'workflow-drawer.section'：执行节点的验证要求（drawer-sections/VerifierSection，由 F04 节点属性侧栏迁入）。
 *
 * 只经 React.lazy 引入面板组件（不静态导入）；可见性统一以 `ctx.enabledModules.includes('gates')` 为前置条件。
 */

import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { DecisionCardSectionContext, WorkflowDrawerSectionContext } from '../../kernel/slotContexts';

export function register(): void {
  registerUiExtension<DecisionCardSectionContext>({
    id: 'gates.decision-records',
    module: 'gates',
    slot: 'decision-card.section',
    order: 20,
    when: (ctx) =>
      ctx.enabledModules.includes('gates') &&
      ctx.taskCardId !== null &&
      (ctx.decision.kind === 'verify_failed' || ctx.decision.kind === 'harvest_findings'),
    Component: lazy(() => import('./DecisionRecords')),
  });
  registerUiExtension<WorkflowDrawerSectionContext>({
    id: 'gates.verifier-settings',
    module: 'gates',
    slot: 'workflow-drawer.section',
    order: 20,
    when: (ctx) =>
      ctx.enabledModules.includes('gates') && (ctx.node.kind === 'execute' || ctx.node.slot === 'verifier'),
    Component: lazy(() => import('./DrawerVerifierSection')),
  });
}
