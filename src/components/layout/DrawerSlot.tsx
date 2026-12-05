/**
 * 右侧抽屉插槽（FE-02 预留 · FE-06 接管）：AppShell 在 Workbench 的抽屉轨道中渲染本组件。
 *
 * M1 面板仍由 RightDrawer 提供；懒加载视图可在运行时注册额外的详情面板（FA-13）。
 */

import { X } from 'lucide-react';
import { useDrawerRegistry } from '../../state/drawerRegistry';
import { isBuiltinDrawerPanel, useUiStore } from '../../state/ui';
import { Icon } from '../Icon';
import { DrawerResizeHandle } from '../drawer/DrawerResizeHandle';
import { RightDrawer } from '../drawer/RightDrawer';

export function DrawerSlot() {
  const id = useUiStore((state) => state.drawer);
  const close = useUiStore((state) => state.closeDrawer);
  const width = useUiStore((state) => state.drawerWidth);
  const Panel = useDrawerRegistry((state) => id === null ? undefined : state.panels.get(id)?.Component);
  if (id === null || isBuiltinDrawerPanel(id)) return <RightDrawer />;

  return (
    <div className="drawer right-drawer" data-panel={id} data-width={width}>
      <DrawerResizeHandle />
      <div className="drawer-head">
        <div className="drawer-head-tools">
          <button type="button" className="icon-btn sm" aria-label="关闭抽屉（Esc）" onClick={close}>
            <Icon icon={X} size="sm" />
          </button>
        </div>
      </div>
      <div className="drawer-body" key={id}>{Panel && <Panel close={close} />}</div>
    </div>
  );
}
