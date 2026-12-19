/**
 * 功能模块 companion（手机远程）· UI 扩展注册（M2-F01，W3）。
 *
 * - 'topbar.capsule'：顶栏「手机」胶囊（L0 网关关闭且无设备时不渲染；宿主以 Suspense fallback={null} 挂载）。
 * - 'nodes-modal.tab'：「设备与模型」的「手机远程」页签（原型 D1）。
 * - 'settings.section'：设置页签尾部的手机远程网关设置。
 * - 'decision-card.section'（M2-F02）：决策卡的跨端成功回执、选项档位与预算补充信息。
 * - 'merge-review.panel'（M2-F02）：合入影子面板（已建合入前快照、回滚 / 强制回滚）。
 *
 * 本文件只含 registerUiExtension(...) 与 lazy() 声明（UI-3）：不静态引用任何组件实体、./api 或样式表；
 * 可见性统一以 `ctx.enabledModules.includes('companion')` 为前置条件。
 */

import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { DecisionCardSectionContext, MergeReviewPanelContext, NodesModalTabContext, SettingsSectionContext, TopbarCapsuleContext } from '../../kernel/slotContexts';

export function register(): void {
  registerUiExtension<TopbarCapsuleContext>({
    id: 'companion.capsule',
    module: 'companion',
    slot: 'topbar.capsule',
    order: 20,
    when: (ctx) => ctx.enabledModules.includes('companion'),
    Component: lazy(() => import('./CompanionCapsule')),
  });
  registerUiExtension<NodesModalTabContext>({
    id: 'companion.tab',
    module: 'companion',
    slot: 'nodes-modal.tab',
    order: 20,
    when: (ctx) => ctx.enabledModules.includes('companion'),
    Component: lazy(() => import('./CompanionTab')),
  });
  registerUiExtension<SettingsSectionContext>({
    id: 'companion.settings',
    module: 'companion',
    slot: 'settings.section',
    order: 20,
    when: (ctx) => ctx.enabledModules.includes('companion'),
    Component: lazy(() => import('./CompanionSettings')),
  });
  // M2-F02（W4）：order 与第一方扩展错开（决策卡：gates = 20；合入审阅：isolation = 10）
  registerUiExtension<DecisionCardSectionContext>({
    id: 'companion.decision-section',
    module: 'companion',
    slot: 'decision-card.section',
    order: 30,
    when: (ctx) => ctx.enabledModules.includes('companion'),
    Component: lazy(() => import('./DecisionCompanionSection')),
  });
  registerUiExtension<MergeReviewPanelContext>({
    id: 'companion.merge-shadow',
    module: 'companion',
    slot: 'merge-review.panel',
    order: 20,
    when: (ctx) => ctx.enabledModules.includes('companion'),
    Component: lazy(() => import('./MergeShadowPanel')),
  });
}
