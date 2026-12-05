/**
 * NodesModal 状态位（FE-02 → FE-07）：TopBar 节点状态按钮、侧栏 CLI 胶囊、ErrorCard「打开算力池」与 mock 的
 * `?stage=u01-locked` 舞台提示都只切换 ui.modal = 'nodes'；本组件据此挂载 / 卸载 NodesModal。
 *
 * FE-07 起模态主体（算力池 / 模型映射双页签、CLI 探针、一键复检、live 探针二次确认、aliases_preview）
 * 由 src/components/nodes/NodesModal.tsx 实现；打开 / 关闭语义保持不变：
 *   - 无障碍：role="dialog" + aria-modal + aria-labelledby（默认页签标题「算力池 · 节点状态」）；打开时聚焦关闭按钮、
 *     Tab 在对话框内循环、关闭后焦点回到触发按钮；
 *   - Esc：对话框内由 NodesModal 处理（页内确认面板优先），对话框外由 AppShell 的全局快捷键统一处理（先关模态，再关抽屉）。
 */

import { useUiStore } from '../../state/ui';
import { NodesModal } from '../nodes/NodesModal';

export function NodesModalSlot() {
  const modal = useUiStore((state) => state.modal);
  return modal === 'nodes' ? <NodesModal /> : null;
}
