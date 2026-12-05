/**
 * 懒加载视图的渲染就绪状态（FE-09 · FA-13）。
 *
 * 工作看板（WorkBoard）与编排拓扑画布（TopologyCanvas）拆成独立 chunk 后，`?stage=board|canvas` 冷启动时视图代码
 * 需要异步加载。截图就绪标记 `#app-root[data-screen-ready]` 必须等视图首帧真正提交之后才置为 true（AppShell 读取
 * useStageSettled），否则截图脚本可能抓到 Suspense 回退态。
 *
 * - MainStage 在 chunk 根组件的挂载 effect 中调用 markStageMounted(view)，卸载时撤销（计数制：StrictMode 的
 *   「挂载 → 卸载 → 再挂载」安全）。
 * - 对话视图（chat）同步渲染，始终视为已就绪。
 */

import { create } from 'zustand';
import type { UiView } from '../ipc/types';

export const LAZY_STAGE_VIEWS = ['board', 'canvas'] as const satisfies readonly UiView[];
export type LazyStageView = (typeof LAZY_STAGE_VIEWS)[number];

export function isLazyStageView(view: UiView): view is LazyStageView {
  return (LAZY_STAGE_VIEWS as readonly UiView[]).includes(view);
}

export type StageMountCounts = Readonly<Partial<Record<LazyStageView, number>>>;

interface StageReadyState {
  /** 已挂载（chunk 已加载且首帧已提交）的懒加载视图实例计数。 */
  mounted: StageMountCounts;
}

export const useStageReadyStore = create<StageReadyState>()(() => ({ mounted: {} }));

function bump(view: LazyStageView, delta: number): void {
  useStageReadyStore.setState((state) => ({
    mounted: { ...state.mounted, [view]: Math.max(0, (state.mounted[view] ?? 0) + delta) },
  }));
}

/** 记录视图首帧已提交；返回幂等的撤销函数（组件卸载时调用）。 */
export function markStageMounted(view: LazyStageView): () => void {
  bump(view, 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    bump(view, -1);
  };
}

/** 当前视图是否已可截图：对话视图恒为 true；懒加载视图需要至少一个已挂载实例。 */
export function isStageSettled(view: UiView, mounted: StageMountCounts): boolean {
  return !isLazyStageView(view) || (mounted[view] ?? 0) > 0;
}

export function useStageSettled(view: UiView): boolean {
  return useStageReadyStore((state) => isStageSettled(view, state.mounted));
}

/** 测试隔离。 */
export function resetStageReady(): void {
  useStageReadyStore.setState({ mounted: {} });
}
