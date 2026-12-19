/**
 * 懒加载 chunk 的幂等加载器（M1-F01 · 入口 JS 预算）。
 *
 * 同一 chunk 只发起一次 dynamic import，供 React.lazy 与「悬停 / 聚焦 / 数据到达时预取」共用：
 *   - load()：返回加载 Promise（React.lazy 的工厂函数调用它；失败照常抛出，交给最近的 ErrorBoundary）；
 *   - preload()：后台预取，失败静默。
 * 加载失败时清空缓存：预取失败后，首次真正渲染（React.lazy 调用 load()）会重新发起 import。
 * React.lazy 实例一旦渲染失败会保留失败结果（与仓库内其余 React.lazy 面板一致），由所在区域的 ErrorBoundary 兜底。
 *
 * 注意：importer 里必须是字面量路径的 `import('./X')`，Vite 才能静态识别并拆出独立 chunk。
 */

export interface LazyChunk<T> {
  load: () => Promise<T>;
  preload: () => void;
}

export function lazyChunk<T>(importer: () => Promise<T>): LazyChunk<T> {
  let pending: Promise<T> | null = null;
  const load = (): Promise<T> => {
    if (pending === null) {
      const chunk = importer();
      pending = chunk;
      chunk.catch(() => {
        if (pending === chunk) pending = null;
      });
    }
    return pending;
  };
  return {
    load,
    preload: () => {
      load().catch(() => undefined);
    },
  };
}
