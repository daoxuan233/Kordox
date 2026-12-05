/**
 * 主工作区插槽（FE-02）：按当前视图渲染 role="tabpanel"，为 FE-04（ChatWorkbench）/ FE-05（Composer）/
 * FE-08（WorkBoard M1 子集、TopologyCanvas 空态）预留清晰的组件边界。
 *
 * 各视图本身视觉完整（不是裸占位）：
 *   - 对话（FE-04）：ChatWorkbench（会话栏 · 轮次 · Agent span 卡 · 空态 · 底部真正的 Composer，FE-05）；未选会话时
 *     空态下方保留三步上手与快捷键（V1.1 M0：运行状态 / Toast 示例 / 壳层组件样例移入开发者面板，缺省隐藏）；
 *   - 看板（FE-08 · FE-09 起为独立 chunk，见下方 FA-13 说明）：WorkBoard（CLI 状态矩阵 · 节点状态 · 活跃 span · 时间轴）；
 *   - 画布（V1.1 M0）：TopologyCanvas——没有编排运行时直接显示 6 节点蓝图（默认角色绑定 + R1/R2/R3 开关），
 *     有运行时切换为实时 / 回放 DAG。
 * boot 失败时各视图统一显示可重试的 ErrorCard（重新连接是只读操作，允许一键重试）。
 */

import { Suspense, lazy, useEffect, useState, type ComponentType, type ElementType } from 'react';
import { FolderPlus, MessageSquarePlus, SendHorizontal, type LucideIcon } from 'lucide-react';
import { Icon } from '../Icon';
import type { UiView } from '../../ipc/types';
import { useShell } from '../../state/shell';
import { modKeyLabel } from '../../state/shortcuts';
import { LAZY_STAGE_VIEWS, markStageMounted, type LazyStageView } from '../../state/stageReady';
import { useUiStore } from '../../state/ui';
import { ChatWorkbench } from '../chat/ChatWorkbench';
import { ErrorCard } from '../common/ErrorCard';
import { Illustration } from '../common/Illustration';
import { usePageVisibilityFlag } from '../common/pageVisibility';
import { stagePanelId, stageTabId } from './StageNav';

/* ───────────────────────── 对话视图 ───────────────────────── */

export const GUIDE_STEPS: ReadonlyArray<{ icon: LucideIcon; title: string; body: string }> = [
  {
    icon: FolderPlus,
    title: '登记项目目录',
    body: '选择本机代码仓库登记为项目；可以同时管理多个项目，会话按项目归类。',
  },
  {
    icon: MessageSquarePlus,
    title: '新建会话',
    body: '会话支持多轮对话，会自动带上最近几轮的上下文。',
  },
  {
    icon: SendHorizontal,
    title: '向中控下达需求',
    body: 'Enter 发送 · Shift+Enter 换行；输入 @ 可以引用项目文件。',
  },
];

/**
 * 未选会话时的引导（ChatWorkbench idle 空态内容）：三步上手与快捷键。
 * V1.1 M0：运行状态卡、Toast 示例与壳层组件样例入口已移入开发者面板（DeveloperPanel，缺省隐藏）。
 */
function ChatIdleGuide() {
  return (
    <div className="chat-guide reveal">
      <div className="guide-hero">
        <h1>从左侧选择会话，或新建一个会话开始</h1>
        <p>
          中控是唯一面向你的汇报出口；Claude / Gemini / Codex 的完整原话自动折叠归档，主对话流只保留精炼汇报。
        </p>
      </div>

      {/* IMG-01 · M2-FE-06：三步上手横条插画（登记项目 → 新建会话 → 向中控下达需求；不含文字，步骤文案见下方卡片） */}
      <div className="guide-strip" data-illustration="onboarding-strip">
        <Illustration scene="onboarding-strip" />
      </div>

      <ol className="guide-steps">
        {GUIDE_STEPS.map((step, index) => (
          <li key={step.title} className="guide-step">
            <span className="guide-step-top">
              <span className="guide-step-ico" aria-hidden="true">
                <Icon icon={step.icon} size="sm" />
              </span>
              <span className="guide-step-idx">0{index + 1}</span>
            </span>
            <strong>{step.title}</strong>
            <span className="guide-step-body">{step.body}</span>
          </li>
        ))}
      </ol>

      <div className="guide-keys" aria-label="快捷键">
        <span>
          <kbd className="kbd">{modKeyLabel('b')}</kbd>
          收起 / 展开侧栏
        </span>
        <span>
          <kbd className="kbd">←</kbd>
          <kbd className="kbd">→</kbd>
          在导航中切换视图
        </span>
        <span>
          <kbd className="kbd">Esc</kbd>
          关闭抽屉与弹层
        </span>
      </div>
    </div>
  );
}

/** 对话视图（FE-04）：ChatWorkbench（底部 Composer 由 ChatWorkbench 固定渲染，FE-05）。 */
function ChatStage() {
  const { boot } = useShell();
  return <ChatWorkbench ready={boot.phase === 'ready'} idle={<ChatIdleGuide />} />;
}

/* ───────────────────────── 看板 / 画布（FE-08 · FA-13 独立 chunk） ─────────────────────────
 * 看板：src/components/board/WorkBoard.tsx（CLI 状态矩阵 · 节点状态矩阵 · 活跃 span · 时间轴「M2 启用」占位卡）；
 * 画布：src/components/canvas/TopologyCanvas.tsx（编排拓扑画布 · M2 启用空态 + M1 就绪通道概览）。
 *
 * FE-09 · FA-13：二者经 dynamic import 拆成独立 chunk，不进入入口包（首屏 JS 只含壳层 + 对话工作台）。
 *   - 本模块求值时即在后台预取两个 chunk（不阻塞首帧）；chunk 已就绪时视图同步渲染、不经过 Suspense 回退（切换无闪烁）；
 *     尚未就绪（冷启动 `?stage=board|canvas`、预取失败重试）时经 React.lazy + <Suspense> 挂起并显示加载态。
 *   - chunk 根组件挂载后 markStageMounted(view)：AppShell 的 data-screen-ready 等到视图首帧真正提交才置为 true
 *     （state/stageReady.ts），截图脚本不会抓到回退态。
 *   - 加载失败抛给「主工作区」ErrorBoundary（切换视图即复位）；失败的 chunk 不缓存，下次挂载重新加载。 */

type StageComponent = ComponentType;

const STAGE_TITLE: Readonly<Record<LazyStageView, string>> = {
  board: '工作看板',
  canvas: '编排画布',
};

const STAGE_LOADERS: Readonly<Record<LazyStageView, () => Promise<StageComponent>>> = {
  board: () => import('../board/WorkBoard').then((mod) => mod.WorkBoard),
  canvas: () => import('../canvas/TopologyCanvas').then((mod) => mod.TopologyCanvas),
};

/** 进行中 / 已完成的 chunk 加载（失败时移除，允许重试）。 */
const stageChunks = new Map<LazyStageView, Promise<StageComponent>>();
/** 已加载完成的视图组件（同步渲染路径）。 */
const loadedStages: Partial<Record<LazyStageView, StageComponent>> = {};
/** 带「首帧已提交」标记的 chunk 根组件（按视图缓存，保持组件身份稳定）。 */
const stageRoots = new Map<LazyStageView, { component: StageComponent; root: StageComponent }>();

/** 加载（或复用）视图 chunk；resolve 为视图组件。 */
export function preloadStageChunk(view: LazyStageView): Promise<StageComponent> {
  let chunk = stageChunks.get(view);
  if (!chunk) {
    chunk = STAGE_LOADERS[view]().then(
      (component) => {
        loadedStages[view] = component;
        return component;
      },
      (error: unknown) => {
        stageChunks.delete(view);
        throw error;
      },
    );
    stageChunks.set(view, chunk);
  }
  return chunk;
}

/** 测试隔离：丢弃 chunk 缓存（下次渲染重新经 dynamic import 加载，可观察 Suspense 回退态）。 */
export function resetStageChunks(): void {
  stageChunks.clear();
  stageRoots.clear();
  for (const view of LAZY_STAGE_VIEWS) delete loadedStages[view];
}

function stageRoot(view: LazyStageView, component: StageComponent): StageComponent {
  const cached = stageRoots.get(view);
  if (cached && cached.component === component) return cached.root;
  const Stage = component;
  function StageChunkRoot() {
    useEffect(() => markStageMounted(view), []);
    return <Stage />;
  }
  StageChunkRoot.displayName = `StageChunk(${view})`;
  stageRoots.set(view, { component, root: StageChunkRoot });
  return StageChunkRoot;
}

// 首屏后台预取（失败不在此处理：渲染时会重新加载并交给 ErrorBoundary）
for (const view of LAZY_STAGE_VIEWS) {
  preloadStageChunk(view).catch(() => undefined);
}

/** 每次挂载固定一条渲染路径：chunk 已就绪 → 直接渲染；否则 React.lazy 挂起（避免中途切换导致重新挂载）。 */
function LazyStage({ view }: { view: LazyStageView }) {
  const [Stage] = useState<ElementType>(() => {
    const loaded = loadedStages[view];
    if (loaded) return stageRoot(view, loaded);
    return lazy(() => preloadStageChunk(view).then((component) => ({ default: stageRoot(view, component) })));
  });
  return <Stage />;
}

function StageLoading({ view }: { view: LazyStageView }) {
  return (
    <div className="stage stage-center" aria-busy="true" data-stage-loading={view}>
      <span role="status">正在加载{STAGE_TITLE[view]}…</span>
    </div>
  );
}

/* ───────────────────────── 启动态 ───────────────────────── */

function BootFailure() {
  const { boot, retryBoot } = useShell();
  const openModal = useUiStore((state) => state.openModal);
  if (boot.phase !== 'failed') return null;
  return (
    <div className="stage stage-center">
      <div className="boot-failure">
        <ErrorCard
          error={boot.error}
          where="启动 · app_info"
          onRetry={retryBoot}
          retryMode="always"
          retryLabel="重新连接"
          onOpenNodes={() => openModal('nodes')}
        />
      </div>
    </div>
  );
}

/* ───────────────────────── 插槽 ───────────────────────── */

function StageContent({ view }: { view: UiView }) {
  if (view === 'chat') return <ChatStage />;
  return (
    <Suspense fallback={<StageLoading view={view} />}>
      <LazyStage key={view} view={view} />
    </Suspense>
  );
}

export function MainStage() {
  const view = useUiStore((state) => state.view);
  const { boot } = useShell();
  // M2-FE-06 · L-β：窗口隐藏（最小化 / 切到后台）时暂停全部 CSS 动画（base.css [data-doc-hidden]）
  usePageVisibilityFlag();
  return (
    <div
      className="stage-panel"
      role="tabpanel"
      id={stagePanelId(view)}
      aria-labelledby={stageTabId(view)}
      data-view={view}
    >
      {boot.phase === 'failed' ? <BootFailure /> : <StageContent view={view} />}
    </div>
  );
}
