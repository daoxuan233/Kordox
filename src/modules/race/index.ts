import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { NodesModalTabContext, SettingsSectionContext, WorkflowDrawerSectionContext } from '../../kernel/slotContexts';

/**
 * race · 竞速与路由学习模块。
 *
 * - 'settings.section'：「路由学习」两个开关（feature_setting_set · routing.learning；建议关闭时自动采用不可开启）。
 * - 'workflow-drawer.section'：运行中执行节点的路由建议条——桌面端唯一的「采用」入口（routing_suggestion_accept），
 *   已采用的建议只读标注。
 * - 'nodes-modal.tab'：「竞速」页签——手动发起、定时竞速（编辑 / 摘要复述同意 / 暂停恢复停用 / 触发记录）、战绩与周汇总。
 */
export function register(): void {
  registerUiExtension<SettingsSectionContext>({
    id: 'race.routing-learning',
    module: 'race',
    slot: 'settings.section',
    order: 40,
    when: (ctx) => ctx.enabledModules.includes('race'),
    Component: lazy(() => import('./RoutingLearningSettings')),
  });
  registerUiExtension<WorkflowDrawerSectionContext>({
    id: 'race.route-suggestions',
    module: 'race',
    slot: 'workflow-drawer.section',
    order: 40,
    when: (ctx) =>
      ctx.enabledModules.includes('race') && ctx.runId !== null && (ctx.node.kind === 'execute' || ctx.node.slot === 'executor'),
    Component: lazy(() => import('./RouteSuggestionSection')),
  });
  registerUiExtension<NodesModalTabContext>({
    id: 'race.tab',
    module: 'race',
    slot: 'nodes-modal.tab',
    order: 30,
    when: (ctx) => ctx.enabledModules.includes('race'),
    Component: lazy(() => import('./RaceTab')),
  });
}
