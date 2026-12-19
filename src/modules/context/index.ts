/**
 * 功能模块 context（上下文检索服务）· UI 扩展注册（M1-F05）。
 *
 * - 'settings.section'：设置页签尾部的「上下文检索服务」说明（开关与单次返回上限的缺省值与修改方式；只读——
 *   该配置位于模型映射配置文件的上下文设置中，不新增读写命令）。
 *
 * 只经 React.lazy 引入面板组件（不静态导入）；可见性统一以 `ctx.enabledModules.includes('context')` 为前置条件。
 */

import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { SettingsSectionContext } from '../../kernel/slotContexts';

export function register(): void {
  registerUiExtension<SettingsSectionContext>({
    id: 'context.mcp-server',
    module: 'context',
    slot: 'settings.section',
    order: 10,
    when: (ctx) => ctx.enabledModules.includes('context'),
    Component: lazy(() => import('./ContextServerSettings')),
  });
}
