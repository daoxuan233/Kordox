/**
 * Workbench（FE-02 · prototype `.workbench`）：侧栏 / 主工作区 / 右侧抽屉三栏网格。
 *
 * - `grid-template-columns: var(--wb-sidebar) minmax(0,1fr) var(--wb-drawer)`，侧栏收起、抽屉开合只改轨道宽度并
 *   做网格轨道插值（CP §8.2），主区内容不重排抖动；侧栏 / 抽屉内部固定宽度，收起时被裁切而不是被挤压换行。
 * - 收起的侧栏与关闭的抽屉带 inert + aria-hidden：不可聚焦、不被读屏。收起瞬间若焦点在侧栏内，焦点移回侧栏开关；
 *   关闭抽屉时若焦点在抽屉内，焦点移回主工作区。
 * - 抽屉宽度（FE-06）：ui.drawerWidth（localStorage 镜像 → DB 设置 drawerWidth 对齐）写入 --wb-drawer-open；
 *   layout.css 再与 --wb-drawer-cap（主工作区至少保留 420px）取小，1100px 视口也不会被挤坏。左边框拖拽 / 键盘调宽由
 *   drawer/DrawerResizeHandle 实现；拖拽期间带 is-drawer-resizing：关闭轨道过渡（跟手不拖影）并禁止选中文本。
 */

import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { useUiStore } from '../../state/ui';
import { SIDEBAR_ID, SIDEBAR_TOGGLE_ID } from './TopBar';

export const MAIN_ID = 'app-main';

export interface WorkbenchProps {
  sidebar: ReactNode;
  main: ReactNode;
  drawer: ReactNode;
}

function containsFocus(element: HTMLElement | null): boolean {
  const active = typeof document === 'undefined' ? null : document.activeElement;
  return element !== null && active instanceof HTMLElement && element.contains(active);
}

export function Workbench({ sidebar, main, drawer }: WorkbenchProps) {
  const collapsed = useUiStore((state) => state.sidebarCollapsed);
  const panel = useUiStore((state) => state.drawer);
  const drawerWidth = useUiStore((state) => state.drawerWidth);
  const drawerResizing = useUiStore((state) => state.drawerResizing);
  const sidebarRef = useRef<HTMLElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  /** 焦点是否在抽屉内（focusin / focusout 维护）。 */
  const drawerFocusRef = useRef(false);
  const drawerOpen = panel !== null;

  useLayoutEffect(() => {
    if (collapsed && containsFocus(sidebarRef.current)) {
      document.getElementById(SIDEBAR_TOGGLE_ID)?.focus();
    }
  }, [collapsed]);

  useLayoutEffect(() => {
    if (drawerOpen) return;
    // 抽屉内容随关闭一并卸载：持有焦点的节点（如关闭按钮）被移除后 activeElement 已回落到 body，
    // 所以要看「焦点此前是否在抽屉内」，不能只看当前焦点。被移除的子树已脱离文档，
    // 移除时即使派发 blur 也冒泡不到 aside，不会提前清掉这个标记。
    const hadFocus = drawerFocusRef.current || containsFocus(drawerRef.current);
    drawerFocusRef.current = false;
    if (hadFocus) mainRef.current?.focus();
  }, [drawerOpen]);

  const classes = [
    'workbench',
    collapsed ? 'is-sidebar-collapsed' : '',
    drawerOpen ? 'is-drawer-open' : '',
    drawerOpen && drawerResizing ? 'is-drawer-resizing' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const style = { '--wb-drawer-open': `${drawerWidth}px` } as CSSProperties;

  return (
    <div
      className={classes}
      style={style}
      data-sidebar={collapsed ? 'collapsed' : 'open'}
      data-drawer={panel ?? 'closed'}
    >
      <aside
        id={SIDEBAR_ID}
        ref={sidebarRef}
        className="wb-sidebar"
        aria-label="项目与会话"
        inert={collapsed}
        aria-hidden={collapsed ? true : undefined}
      >
        <div className="wb-sidebar-inner">{sidebar}</div>
      </aside>

      <main id={MAIN_ID} ref={mainRef} className="wb-main" tabIndex={-1}>
        {main}
      </main>

      <aside
        ref={drawerRef}
        className="wb-drawer"
        aria-label="详情抽屉"
        inert={!drawerOpen}
        aria-hidden={drawerOpen ? undefined : true}
        onFocus={() => {
          drawerFocusRef.current = true;
        }}
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
            drawerFocusRef.current = false;
          }
        }}
      >
        <div className="wb-drawer-inner">{drawerOpen ? drawer : null}</div>
      </aside>
    </div>
  );
}
