/**
 * 开发者面板抽屉外壳（V1.1 M0）：入口包里只有这层很薄的注册与 Suspense 外壳；面板本体 DeveloperPanel
 * 经 React.lazy 拆成独立 chunk，只有在开发者模式下打开「开发者面板」时才会加载（入口 JS 预算 ≤ 220,000 B gzip）。
 *
 * 注册为自定义抽屉面板 `developer`（state/drawerRegistry.ts）：DrawerSlot 按注册表渲染，不静态引用面板代码。
 */

import { Suspense, lazy } from 'react';
import { registerDrawerPanel, type DrawerPanelProps } from '../../state/drawerRegistry';
import { DEVELOPER_DRAWER_PANEL } from '../../state/ui';

const DeveloperPanel = lazy(() => import('./DeveloperPanel').then((mod) => ({ default: mod.DeveloperPanel })));

function DeveloperPanelLoading() {
  return (
    <p className="np-status" role="status" aria-busy="true" data-developer-loading="true">
      正在加载开发者面板…
    </p>
  );
}

export function DeveloperDrawer(props: DrawerPanelProps) {
  return (
    <Suspense fallback={<DeveloperPanelLoading />}>
      <DeveloperPanel {...props} />
    </Suspense>
  );
}

let registered = false;

/** 幂等注册（TopBar 模块加载时调用一次）。 */
export function ensureDeveloperDrawer(): void {
  if (registered) return;
  registered = true;
  registerDrawerPanel(DEVELOPER_DRAWER_PANEL, DeveloperDrawer);
}
