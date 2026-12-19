/**
 * NodesModal 状态位（FE-02 → FE-07）：TopBar 节点状态按钮、侧栏 CLI 胶囊、ErrorCard「打开算力池」与 mock 的
 * `?stage=u01-locked` 舞台提示都只切换 ui.modal = 'nodes'；本组件据此挂载 / 卸载 NodesModal。
 *
 * FE-07 起模态主体（算力池 / 模型映射双页签、CLI 探针、一键复检、live 探针二次确认、aliases_preview）
 * 由 src/components/nodes/NodesModal.tsx 实现；打开 / 关闭语义保持不变：
 *   - 无障碍：role="dialog" + aria-modal + aria-labelledby（默认页签标题「算力池 · 节点状态」）；打开时聚焦关闭按钮、
 *     Tab 在对话框内循环、关闭后焦点回到触发按钮；
 *   - Esc：对话框内由 NodesModal 处理（页内确认面板优先），对话框外由 AppShell 的全局快捷键统一处理（先关模态，再关抽屉）。
 *
 * M1-F01（入口 JS / CSS 预算）：NodesModal 及其页签、nodes.css 经 React.lazy 拆成独立 chunk，不计入入口包。
 *   - 触发点（TopBar 设备按钮、侧栏 CLI 胶囊）悬停 / 聚焦时调用 preloadNodesModal() 预取，点击时 chunk 通常已就绪；
 *   - 加载期间 Suspense 回退为空（不渲染半成品对话框）：Esc 仍由 AppShell 全局快捷键关闭；chunk 就绪后 NodesModal
 *     首帧照常聚焦关闭按钮，并以首帧时的焦点元素（触发按钮）作为关闭后的还焦目标；
 *   - 预取失败静默且不缓存（真正打开时重新加载）；打开时加载失败交给 AppShell 的「算力池」ErrorBoundary。
 */

import { Suspense, lazy } from 'react';
import { useUiStore } from '../../state/ui';
import { lazyChunk } from '../common/lazyChunk';

const nodesModalChunk = lazyChunk(() => import('../nodes/NodesModal'));

const NodesModal = lazy(() => nodesModalChunk.load().then((mod) => ({ default: mod.NodesModal })));

/** 预取「设备与模型」模态 chunk（幂等；失败静默，真正打开时重新加载并交给 ErrorBoundary）。 */
export function preloadNodesModal(): void {
  nodesModalChunk.preload();
}

export function NodesModalSlot() {
  const modal = useUiStore((state) => state.modal);
  if (modal !== 'nodes') return null;
  return (
    <Suspense fallback={null}>
      <NodesModal />
    </Suspense>
  );
}
