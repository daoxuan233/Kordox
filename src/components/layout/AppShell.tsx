/**
 * AppShell（FE-02）：应用壳层根组件，位于 Windows 原生标题栏之下（D-12）。
 *
 *   #app-root（诊断属性：data-app-state / data-first-paint / data-first-paint-via / data-fonts / data-screen-ready，
 *              以及 data-view / data-sidebar / data-drawer；FE-03 起另有 data-session / data-project，
 *              镜像侧栏当前选中的会话与所属项目）
 *   ├─ TopBar（48px 三栏网格）
 *   ├─ Workbench（侧栏 · 主工作区 · 右侧抽屉，各自包一层 ErrorBoundary）
 *   ├─ NodesModal 状态位
 *   └─ ToastViewport
 *
 * 职责：
 * - 下发 ShellContext（启动结果、IPC 模式、首帧与字体诊断、重连）；
 * - boot 就绪后与 DB 设置对齐（主题 syncThemeFromSettings、侧栏 / 抽屉宽度 hydrateFromSettings），应用开发态舞台提示；
 *   FE-09：叠加上次运行未确认落库的设置补丁（settingsSync 待确认日志），Webview 重载前后主题 / 侧栏 / 抽屉宽度一致；
 * - 启动 URL / localStorage / settings_update（防抖）同步（persistence.ts）；
 * - 全局快捷键：Ctrl/⌘+B 切换侧栏（规范见 state/shortcuts.ts），Esc 先关模态再关抽屉；
 * - FE-09：全局事件桥只挂载一次（state/eventBridge.ts：run:* / session:changed / cli:status / node:status /
 *   aliases:reloaded / app:error），`app:error` 转为按错误目录命名的错误 Toast；
 * - FE-09 · FA-13：看板 / 画布是独立 chunk，data-screen-ready 还要等当前视图的 chunk 首帧提交（state/stageReady.ts）。
 */

import { useEffect, useMemo } from 'react';
import { getIpcMode } from '../../ipc/client';
import type { AppError } from '../../ipc/errors';
import { syncThemeFromSettings } from '../../lib/theme';
import type { BootSequence } from '../../state/boot';
import { useGlobalEventBridge } from '../../state/eventBridge';
import { useOnboardingStore } from '../../state/onboarding';
import { startUiPersistence } from '../../state/persistence';
import { usePolicyStore } from '../../state/policy';
import { useWorkspaceStore } from '../../state/projects';
import { applySettingsJournal, createSettingsSync, getStartupSettingsJournal } from '../../state/settingsSync';
import { ShellContext, type ShellContextValue } from '../../state/shell';
import { useStageSettled } from '../../state/stageReady';
import { isComposingEvent, isRichTextTarget, isToggleSidebarShortcut } from '../../state/shortcuts';
import { toast } from '../../state/toast';
import { useUiStore } from '../../state/ui';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { describeError } from '../common/errorCatalog';
import { ToastViewport } from '../common/Toast';
import { DrawerSlot } from './DrawerSlot';
import { MainStage } from './MainStage';
import { NodesModalSlot } from './NodesModalSlot';
import { OnboardingSlot } from './OnboardingSlot';
import { SidebarSlot } from './SidebarSlot';
import { TopBar } from './TopBar';
import { Workbench } from './Workbench';

export type AppShellProps = BootSequence;

/** 全局快捷键（window 级 keydown，冒泡阶段：组件可先 preventDefault 以自行处理）。 */
export function handleShellKeyDown(event: KeyboardEvent): void {
  if (event.defaultPrevented || isComposingEvent(event)) return;

  if (isToggleSidebarShortcut(event)) {
    if (isRichTextTarget(event.target)) return; // 富文本中 Ctrl+B = 加粗
    event.preventDefault(); // 不让宿主浏览器 / WebView 处理同名快捷键
    if (!event.repeat) useUiStore.getState().toggleSidebar();
    return;
  }

  if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const ui = useUiStore.getState();
    if (ui.modal !== null) {
      event.preventDefault();
      ui.closeModal();
    } else if (ui.drawer !== null) {
      event.preventDefault();
      ui.closeDrawer();
    }
  }
}

function useShellShortcuts(): void {
  useEffect(() => {
    window.addEventListener('keydown', handleShellKeyDown);
    return () => window.removeEventListener('keydown', handleShellKeyDown);
  }, []);
}

/** `app:error` → 错误 Toast（标题取错误目录，正文为后端原文）。 */
function showAppError(error: AppError): void {
  toast.error(describeError(error).title, { message: error.message, code: error.code });
}

function useShellPersistence(): void {
  useEffect(() => {
    const sync = createSettingsSync({
      // FE-09：待确认日志——重载打断防抖 / 在途请求时，下次启动重发并叠加到 boot.settings
      journal: true,
      onError: (error) =>
        toast.warn('设置未能写入数据库', {
          message: '已保存在本地镜像，下次启动仍会生效。',
          code: error.code,
        }),
    });
    const stop = startUiPersistence({ sync });
    return () => {
      stop();
      void sync.dispose();
    };
  }, []);
}

export function AppShell({ boot, firstPaint, readyError, fonts, screenReady, retry }: AppShellProps) {
  const view = useUiStore((state) => state.view);
  const sidebarCollapsed = useUiStore((state) => state.sidebarCollapsed);
  const drawer = useUiStore((state) => state.drawer);
  // FE-03：侧栏选中的会话 / 项目（store 为准，FE-04 / FE-06 经 useActiveSession / useActiveProject 消费），
  // 这里只镜像到 #app-root 的诊断属性，供 VER-FE 的 DOM 检查与截图清单核对
  const activeSessionId = useWorkspaceStore((state) => state.activeSessionId);
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId);
  const mode = getIpcMode();
  const ready = boot.phase === 'ready';
  // FA-13：看板 / 画布 chunk 的首帧尚未提交时不报告截图就绪（对话视图恒为已就绪）
  const stageSettled = useStageSettled(view);
  const screenReadyNow = screenReady && (boot.phase !== 'ready' || stageSettled);

  useShellShortcuts();
  useShellPersistence();

  // boot 就绪：与 DB 设置对齐、应用开发态舞台提示（StrictMode 下重复执行是幂等的，Toast 自带去重）
  useEffect(() => {
    if (boot.phase !== 'ready') return;
    const ui = useUiStore.getState();
    if (boot.settings) {
      // DB 为准；上次运行未确认落库的补丁（重载打断）以用户最后一次操作为准叠加
      const settings = applySettingsJournal(boot.settings, getStartupSettingsJournal());
      syncThemeFromSettings(settings.theme);
      ui.hydrateFromSettings(settings);
    } else if (boot.settingsError && !boot.settingsError.is('NOT_IMPLEMENTED')) {
      toast.warn('读取设置失败，已使用本地镜像', {
        message: boot.settingsError.message,
        code: boot.settingsError.code,
      });
    }
    if (boot.hints) {
      ui.applyDevHints(boot.hints);
      if (boot.hints.warnings.length > 0) {
        toast.warn('URL 参数无法识别，已回落默认值', { message: boot.hints.warnings.join('；') });
      }
    }
  }, [boot]);

  // V1.1：boot 就绪后读取一次安全策略，并检查是否需要首次启动的初始化向导（从未做过授权决定 → 自动打开）。
  // 两者都只做一次（store 内去重，StrictMode 重复执行幂等）；后端不支持时静默跳过，不打扰用户。
  useEffect(() => {
    if (!ready) return;
    void usePolicyStore.getState().load();
    void useOnboardingStore.getState().check();
  }, [ready]);

  // FE-09：8 个后端事件在壳层只订阅一次（切到看板 / 画布、侧栏收起、模态关闭时都不丢增量）
  useGlobalEventBridge(ready, { onAppError: showAppError });

  const context = useMemo<ShellContextValue>(
    () => ({ boot, mode, firstPaint, readyError, fonts, retryBoot: retry }),
    [boot, mode, firstPaint, readyError, fonts, retry],
  );

  return (
    <ShellContext.Provider value={context}>
      <div
        id="app-root"
        className="app-shell"
        data-app-state={boot.phase}
        data-first-paint={firstPaint !== null ? 'reported' : readyError ? 'error' : 'pending'}
        data-first-paint-via={firstPaint?.via}
        data-fonts={fonts}
        data-screen-ready={screenReadyNow ? 'true' : 'false'}
        data-stage-chunk={stageSettled ? 'ready' : 'loading'}
        data-view={view}
        data-sidebar={sidebarCollapsed ? 'collapsed' : 'open'}
        data-drawer={drawer ?? 'closed'}
        data-session={activeSessionId ?? undefined}
        data-project={activeProjectId ?? undefined}
        aria-busy={boot.phase === 'booting'}
      >
        <TopBar />
        <Workbench
          sidebar={
            <ErrorBoundary name="侧栏">
              <SidebarSlot />
            </ErrorBoundary>
          }
          main={
            <ErrorBoundary name="主工作区" resetKeys={[view]}>
              <MainStage />
            </ErrorBoundary>
          }
          drawer={
            <ErrorBoundary name="抽屉" resetKeys={[drawer]}>
              <DrawerSlot />
            </ErrorBoundary>
          }
        />
        <ErrorBoundary name="算力池">
          <NodesModalSlot />
        </ErrorBoundary>
        <ErrorBoundary name="初始化向导">
          <OnboardingSlot />
        </ErrorBoundary>
        <ToastViewport />
      </div>
    </ShellContext.Provider>
  );
}
