/**
 * RightDrawer（FE-06 · prototype `.drawer` · CP §8.3）：右侧产物与文件抽屉。
 *
 *   ┌ drawer ─────────────────────────────────────────────┐
 *   │▌ 调宽分隔条（左边框：拖拽 / ←→ / Enter·双击恢复 400px）│
 *   │ 顶栏 48px：图标 + 标题 ··· 面板切换（产物 / 文件 / 审计 / 样例）· 关闭（Esc） │
 *   │ 面板：artifact → ArtifactPreviewPanel（完整只读预览 + SHA-256 复算）│
 *   │       files    → ProjectFilesPanel（点击预览 · + @引用）          │
 *   │       audit    → AuditReplayPanel（审计查询、工作树、复盘导出）   │
 *   │       showcase → 壳层组件样例                                    │
 *   └─────────────────────────────────────────────────────┘
 *
 * - 开合 / 面板由 ui store 管理（URL `?drawer=` 同步不变）；宽度 ui.drawerWidth 在面板切换与开合之间保留，
 *   持久化见 persistence.ts（localStorage 镜像 + 防抖 settings_update）。
 * - Esc：抽屉内按 Esc 直接关闭（模态打开时让给模态）；全局 Esc 由 AppShell 处理（先模态后抽屉）。
 * - files 面板：侧栏「打开项目文件」写入的 drawerProjectId 优先，否则回落到当前会话所属项目（`?drawer=files` 可直接截图）。
 * - artifact 面板：URL `?artifact=<相对路径>` 在当前会话所属项目就绪后自动接管（useArtifactStore.adoptPending）。
 */

import { Suspense, lazy, useEffect, type KeyboardEvent, type ReactNode } from 'react';
import { FileSearch, FolderTree, LayoutTemplate, ScrollText, X, type LucideIcon } from 'lucide-react';
import { Icon } from '../Icon';
import { useArtifactStore } from '../../state/artifacts';
import { useChatStore } from '../../state/chat';
import { useOrchestrationStore } from '../../state/orchestration';
import { useWorkspaceStore } from '../../state/projects';
import { BUILTIN_DRAWER_PANELS, isBuiltinDrawerPanel, useUiStore, type BuiltinDrawerPanel } from '../../state/ui';
import { DrawerResizeHandle } from './DrawerResizeHandle';

const ArtifactPreviewPanel = lazy(() =>
  import('./ArtifactPreviewPanel').then((mod) => ({ default: mod.ArtifactPreviewPanel })),
);
const AuditReplayPanel = lazy(() =>
  import('./AuditReplayPanel').then((mod) => ({ default: mod.AuditReplayPanel })),
);
const ProjectFilesPanel = lazy(() =>
  import('../sidebar/ProjectFilesPanel').then((mod) => ({ default: mod.ProjectFilesPanel })),
);
const ShellShowcase = lazy(() =>
  import('./ShellShowcase').then((mod) => ({ default: mod.ShellShowcase })),
);

export const DRAWER_PANELS = BUILTIN_DRAWER_PANELS;

export const PANEL_META: Readonly<Record<BuiltinDrawerPanel, { title: string; icon: LucideIcon }>> = {
  artifact: { title: '产物预览', icon: FileSearch },
  files: { title: '项目文件', icon: FolderTree },
  audit: { title: '审计复盘', icon: ScrollText },
  showcase: { title: '壳层组件样例', icon: LayoutTemplate },
};

export const DRAWER_BODY_ID = 'drawer-body';

export function drawerTabId(panel: BuiltinDrawerPanel): string {
  return `drawer-tab-${panel}`;
}

function PanelEmpty({ panel }: { panel: 'artifact' | 'files' }) {
  const meta = PANEL_META[panel];
  return (
    <div className="drawer-empty">
      <span className="empty-icon" aria-hidden="true">
        <Icon icon={meta.icon} />
      </span>
      <strong>{panel === 'artifact' ? '尚未选择产物' : '尚未打开项目文件'}</strong>
      <p>
        {panel === 'artifact'
          ? '在对话中点击产物芯片、@引用，或在「项目文件」面板中点击文件，即可在此完整只读预览；后端流式 SHA-256 与前端复算一致时标注「✓ 与磁盘一致」。'
          : '从侧栏项目的「⋯」菜单打开项目文件，或先选中一个会话（默认显示其所属项目）；点击文件预览，「+ @引用」加入当前会话。'}
      </p>
      <span className="empty-tag">只读预览</span>
    </div>
  );
}

function DrawerTabs({ panel }: { panel: BuiltinDrawerPanel }) {
  const openDrawer = useUiStore((state) => state.openDrawer);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const index = DRAWER_PANELS.indexOf(panel);
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % DRAWER_PANELS.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + DRAWER_PANELS.length) % DRAWER_PANELS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = DRAWER_PANELS.length - 1;
    if (next === null) return;
    event.preventDefault();
    const target = DRAWER_PANELS[next];
    openDrawer(target);
    // 选中后焦点跟随（roving tabindex）
    queueMicrotask(() => document.getElementById(drawerTabId(target))?.focus());
  };
  return (
    <div className="drawer-tabs" role="tablist" aria-label="抽屉面板" onKeyDown={onKeyDown}>
      {DRAWER_PANELS.map((item) => {
        const selected = item === panel;
        return (
          <button
            key={item}
            id={drawerTabId(item)}
            type="button"
            role="tab"
            className="drawer-tab"
            aria-selected={selected}
            aria-controls={DRAWER_BODY_ID}
            aria-label={PANEL_META[item].title}
            title={PANEL_META[item].title}
            tabIndex={selected ? 0 : -1}
            onClick={() => openDrawer(item)}
          >
            <Icon icon={PANEL_META[item].icon} size="sm" />
          </button>
        );
      })}
    </div>
  );
}

function SessionAudit({ projectId }: { projectId: string | null }) {
  const sessionId = useWorkspaceStore((state) => state.activeSessionId);
  const historyRunId = useChatStore((state) => {
    if (sessionId === null || state.sessionId !== sessionId) return null;
    for (let i = state.turns.length - 1; i >= 0; i -= 1) {
      const run = state.turns[i].orchestration;
      if (run) return run.runId;
    }
    return null;
  });
  const currentRunId = useOrchestrationStore((state) => {
    const active = state.activeRunForSession(sessionId);
    if (active) return active.id;
    let latest = historyRunId === null ? undefined : state.runs[historyRunId];
    if (historyRunId === null || latest) {
      for (const run of Object.values(state.runs)) {
        if (run.sessionId === sessionId && (!latest || run.createdAt > latest.createdAt)) latest = run;
      }
    }
    return latest?.id ?? historyRunId;
  });
  return <AuditReplayPanel projectId={projectId} runId={currentRunId} />;
}

export function RightDrawer() {
  const panel = useUiStore((state) => state.drawer);
  const close = useUiStore((state) => state.closeDrawer);
  const drawerWidth = useUiStore((state) => state.drawerWidth);
  // files：侧栏「打开项目文件」的项目优先；未指定时回落到当前会话所属项目；项目已移除时显示说明性空态
  const drawerProjectId = useUiStore((state) => state.drawerProjectId);
  const filesProject = useWorkspaceStore((state) => {
    const id = drawerProjectId ?? state.activeProjectId;
    return id === null ? undefined : state.projects.find((p) => p.id === id);
  });
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId);
  const artifactTarget = useArtifactStore((state) => state.target);
  const pendingRelPath = useArtifactStore((state) => state.pendingRelPath);

  // `?artifact=` 冷启动：当前会话所属项目就绪后接管为预览目标（不改变抽屉开合）
  useEffect(() => {
    if (artifactTarget !== null || pendingRelPath === null || activeProjectId === null) return;
    useArtifactStore.getState().adoptPending(activeProjectId);
  }, [artifactTarget, pendingRelPath, activeProjectId]);

  if (panel === null || !isBuiltinDrawerPanel(panel)) return null;
  const meta = PANEL_META[panel];

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const ui = useUiStore.getState();
    if (ui.modal !== null) return; // 先关模态（交给全局 Esc）
    event.preventDefault();
    ui.closeDrawer();
  };

  let body: ReactNode;
  if (panel === 'showcase') {
    body = <ShellShowcase />;
  } else if (panel === 'files') {
    body = filesProject ? <ProjectFilesPanel project={filesProject} /> : <PanelEmpty panel="files" />;
  } else if (panel === 'audit') {
    const projectId = activeProjectId ?? filesProject?.id ?? null;
    body = <SessionAudit key={projectId} projectId={projectId} />;
  } else {
    body = artifactTarget ? (
      <ArtifactPreviewPanel
        key={`${artifactTarget.projectId}:${artifactTarget.relPath}:${artifactTarget.nonce}`}
        target={artifactTarget}
      />
    ) : (
      <PanelEmpty panel="artifact" />
    );
  }

  return (
    <div className="drawer right-drawer" data-panel={panel} data-width={drawerWidth} onKeyDown={onKeyDown}>
      <DrawerResizeHandle />
      <div className="drawer-head">
        <h3>
          <Icon icon={meta.icon} size="sm" />
          <span>{meta.title}</span>
        </h3>
        <div className="drawer-head-tools">
          <DrawerTabs panel={panel} />
          <span className="drawer-head-sep" aria-hidden="true" />
          <button type="button" className="icon-btn sm" aria-label="关闭抽屉（Esc）" title="关闭抽屉（Esc）" onClick={close}>
            <Icon icon={X} size="sm" />
          </button>
        </div>
      </div>
      <div className="drawer-body" id={DRAWER_BODY_ID} role="tabpanel" aria-labelledby={drawerTabId(panel)} data-panel={panel}>
        <Suspense fallback={null}>{body}</Suspense>
      </div>
    </div>
  );
}
