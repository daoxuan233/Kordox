/**
 * 左侧栏插槽（FE-02 预留 → FE-03 接入 ProjectSidebar）。
 *
 * Workbench 的插槽契约保持不变：本组件渲染在固定宽度的 `.wb-sidebar-inner` 中（收起时被裁切而不是挤压），
 * 外层由 AppShell 包一层 ErrorBoundary「侧栏」。项目分组与会话树、筛选、新建会话、`⋯` 菜单、登记项目、
 * 底部 CLI 胶囊与 ARIA tree 键盘导航见 src/components/sidebar/。
 */

import { ProjectSidebar } from '../sidebar/ProjectSidebar';

export function SidebarSlot() {
  return <ProjectSidebar />;
}
