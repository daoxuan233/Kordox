/**
 * 功能模块 drivers（可执行程序能力）· UI 扩展注册（M1-F05）。
 *
 * - 'nodes-modal.tab'：「设备与模型」中的「能力实测」页签——按设备列出各可执行程序的声明 / 实测能力，可对单项
 *   「重新实测」（exe_caps_probe；服务端要求确认时经确认面板原样回传门票）。设备选中与宿主双向联动。
 *
 * 只经 React.lazy 引入面板组件（不静态导入）；可见性统一以 `ctx.enabledModules.includes('drivers')` 为前置条件。
 */

import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { NodesModalTabContext } from '../../kernel/slotContexts';

export function register(): void {
  registerUiExtension<NodesModalTabContext>({
    id: 'drivers.exe-caps',
    module: 'drivers',
    slot: 'nodes-modal.tab',
    order: 10,
    when: (ctx) => ctx.enabledModules.includes('drivers'),
    Component: lazy(() => import('./ExeCapsTab')),
  });
}
