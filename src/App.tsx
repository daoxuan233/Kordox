/**
 * 应用根组件（FE-02）：驱动启动序列并渲染 App Shell。
 *
 * - 启动序列（src/state/boot.ts）：app_info + ipcVersion 校验 → 开发态舞台提示 → settings_get；
 *   成功渲染后的下一帧调用 app_mark_ready{ firstPaintMs }（rAF 为主、FIRST_PAINT_FALLBACK_MS 兜底定时器接手无帧场景，
 *   见 scheduleAfterPaint）；打包字体探测 useFontStatus。三者均由模块级缓存保证 StrictMode 安全。
 * - 截图就绪标记：#app-root[data-screen-ready="true"]（boot 终态 + 首帧上报结束 + 字体探测结束），
 *   scripts/fe-screens.ps1 先用 --dump-dom 轮询该标记再抓图；辅助属性 data-app-state / data-first-paint /
 *   data-first-paint-via / data-fonts 写入截图清单。
 * - 壳层（TopBar / Workbench / Toast / ErrorBoundary / ErrorCard）见 src/components/layout 与 src/components/common。
 * - 颜色一律经 var(--token)，前端源码 0 颜色字面量（FA-01）。生产构建中 getIpcMode() 恒为 'tauri'（FA-12）。
 */

import { AppShell } from './components/layout/AppShell';
import { useBootSequence } from './state/boot';

/**
 * 兼容导出：FE-01 时首帧上报 / 字体探测等启动原语（scheduleAfterPaint、FIRST_PAINT_FALLBACK_MS、
 * useFontStatus …）定义在本文件，FE-02 移到 src/state/boot.ts。这里原名转出，旧的导入路径继续可用。
 */
export * from './state/boot';

export default function App() {
  const sequence = useBootSequence();
  return <AppShell {...sequence} />;
}
