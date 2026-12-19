/**
 * 功能模块 smdp（模型独立性）· UI 扩展注册（M1-F05）。
 *
 * - 'topbar.capsule'：顶栏模型独立性胶囊（运行的独立性等级 + 一句自然中文原因；可展开说明并一键跳到审查席位）。
 *   无运行、本次运行未产出评估或模块缺席时不出现；胶囊是独立性事件在前端的唯一呈现方。
 * - 'workflow-drawer.section'：审阅 / 方案节点的独立性目标（drawer-sections/SmdpSection，由 F04 节点属性侧栏迁入）。
 *
 * 只经 React.lazy 引入面板组件（不静态导入）；可见性统一以 `ctx.enabledModules.includes('smdp')` 为前置条件。
 */

import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { TopbarCapsuleContext, WorkflowDrawerSectionContext } from '../../kernel/slotContexts';

export function register(): void {
  registerUiExtension<TopbarCapsuleContext>({
    id: 'smdp.independence-capsule',
    module: 'smdp',
    slot: 'topbar.capsule',
    order: 10,
    when: (ctx) => ctx.enabledModules.includes('smdp') && ctx.activeRunId !== null && ctx.smdp !== null,
    Component: lazy(() => import('./IndependenceCapsule')),
  });
  registerUiExtension<WorkflowDrawerSectionContext>({
    id: 'smdp.independence-target',
    module: 'smdp',
    slot: 'workflow-drawer.section',
    order: 30,
    when: (ctx) =>
      ctx.enabledModules.includes('smdp') && (ctx.node.kind === 'review' || ctx.node.kind === 'proposal'),
    Component: lazy(() => import('./DrawerSmdpSection')),
  });
}
