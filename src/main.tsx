import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// 样式顺序固定：字体 @font-face → 设计 token → 全局基础样式（FE-01）→ 壳层布局与反馈组件（FE-02）
// → 项目侧栏（FE-03：会话树 / 筛选 / CLI 胶囊 / 项目菜单与浮层 / 文件抽屉面板）
// → 对话工作台（FE-04：会话栏 / 轮次卡 / span 卡 / Markdown / 原始流虚拟列表 / 产物芯片 / 空态）
// → Composer 输入区（FE-05：上下文芯片 / @文件 弹层 / D-07 目标指示与调试直连选择器 / 停止按钮 / 字节计量）
// → 右侧产物与文件抽屉（FE-06：调宽分隔条 / 面板切换 / 校验徽章 / 行号文本 / 棋盘格图片衬底 / 文件行 @引用）
// → NodesModal 算力池与模型映射（FE-07：双页签 / U-01 锁状态条 / 探测工具条与 live 二次确认 / 执行器与节点表 /
//   mac-bridge 传输行 / 校验问题与 verified 矩阵 / 指令预览）
// → 工作看板 M1 子集与编排拓扑画布 M2 空态（FE-08：CLI 读数卡 / U-01 锁定卡 / 节点与活跃 span 表格及窄容器堆叠 /
//   图例 / 时间轴 M2 占位卡 / 蓝图网格画布与就绪通道模块卡）
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/feedback.css';
import './styles/sidebar.css';
import './styles/chat.css';
import './styles/composer.css';
import './styles/drawer.css';
import './styles/nodes.css';
import './styles/board.css';
import App from './App';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { initTheme } from './lib/theme';

const container = document.getElementById('root');
if (!container) {
  throw new Error('index.html 缺少 #root 挂载点');
}

// 首次渲染前接管主题：与 index.html 内联脚本同一判定规则，结论一致 → 首帧之后不会再次换色（FA-04）
initTheme();

createRoot(container).render(
  <StrictMode>
    {/* 顶层兜底：整页崩溃卡保留 #app-root 诊断属性（data-app-state="crashed"），截图脚本不会空等 */}
    <ErrorBoundary name="Kordox" variant="page">
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
