import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { MergeReviewPanelContext, SettingsSectionContext } from '../../kernel/slotContexts';

/**
 * evidence · 证据报告模块。
 *
 * - 'merge-review.panel'：就绪批次的证据摘要；仅在技术报告开启（reportState 为 enabled）时展示技术报告与
 *   「复制 Markdown / 导出 .md」，关闭态只展示摘要，DOM 中没有任何复制 / 导出入口。
 * - 'settings.section'：「证据技术报告」开关（feature_setting_set · evidence.report）。
 */
export function register(): void {
  registerUiExtension<MergeReviewPanelContext>({
    id: 'evidence.report',
    module: 'evidence',
    slot: 'merge-review.panel',
    order: 40,
    when: (ctx) => ctx.enabledModules.includes('evidence'),
    Component: lazy(() => import('./EvidencePanel')),
  });
  registerUiExtension<SettingsSectionContext>({
    id: 'evidence.settings',
    module: 'evidence',
    slot: 'settings.section',
    order: 30,
    when: (ctx) => ctx.enabledModules.includes('evidence'),
    Component: lazy(() => import('./EvidenceSettings')),
  });
}
