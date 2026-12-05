/**
 * ProjectSidebar（FE-03 · CP §8.3 / 定稿 §9.1 FE-03 · prototype D-01 `.sidebar`）。
 *
 *   ┌ side-top：PROJECTS + 项目数 · 筛选开关 · 「+ 登记项目」（系统目录对话框；dev:mock / 浏览器降级为内联浮层）
 *   ├ SidebarFilter：关键字搜索（一键清空）· 「仅在跑 / 待处理」开关（计数提示）· 匹配计数
 *   ├ projects-scroll：骨架 / 读取失败 / 无项目 / 无匹配 / ProjectTree（ARIA tree）
 *   └ side-foot：AGENTRUNNER 运行条 · CliStatusBar（agy · codex · Claude@mac-1 → NodesModal）
 *   + ProjectMenu（`⋯`）与安全浮层（登记 / 关联 sync-console 项目 ID / 移除确认），portal 到 body。
 *
 * 数据与持久化：state/projects.ts（project_list + session_list、`session:changed` 增量、project_update 防抖、
 * URL `?session=`）；state/cliStatus.ts（cli_status + node_status、`cli:status` / `node:status`）。
 * FE-09：上述事件由 AppShell 的全局事件桥（state/eventBridge.ts）只订阅一次，侧栏本身不再订阅。
 * 业务代码只经 src/ipc/client.ts 与 src/ipc/events.ts 访问后端（G0）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Copy,
  Filter,
  FolderOpen,
  FolderPlus,
  Link2,
  MessageSquarePlus,
  RotateCw,
  SearchX,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { Icon } from '../Icon';
import { toAppError, type AppError } from '../../ipc/errors';
import type { Project } from '../../ipc/types';
import { useCliStatusStore } from '../../state/cliStatus';
import { isKeyVisible, useWorkspaceStore } from '../../state/projects';
import { useBootReady, useShell } from '../../state/shell';
import { buildTree, projectKey } from '../../state/sidebarTree';
import { toast } from '../../state/toast';
import { useUiStore } from '../../state/ui';
import { ErrorCard } from '../common/ErrorCard';
import { copyText } from '../common/diagnostics';
import { CliStatusBar } from './CliStatusBar';
import { BridgeLinkDialog, RegisterProjectDialog, RemoveProjectDialog } from './ProjectDialogs';
import { ProjectMenu, type ProjectMenuItem } from './ProjectMenu';
import { ProjectTree, firstTreeKey } from './ProjectTree';
import { FILTER_BOX_ID, SidebarFilter } from './SidebarFilter';
import { canUseSystemDirectoryDialog, pickProjectDirectory } from './pickDirectory';
import { useNow } from './useNow';

/** 降级浮层的说明：没有 Tauri 运行时（dev:mock / 浏览器）。 */
export const REGISTER_FALLBACK_REASON =
  '当前运行在浏览器或 dev:mock 环境，系统目录选择对话框不可用：请直接粘贴项目目录的绝对路径。';

interface MenuState {
  projectId: string;
  anchor: HTMLElement;
  returnFocus: HTMLElement | null;
}

type DialogState =
  | { kind: 'register'; reason: string; path?: string; error?: AppError | null; returnFocus: HTMLElement | null }
  | { kind: 'bridge'; projectId: string; returnFocus: HTMLElement | null }
  | { kind: 'remove'; projectId: string; returnFocus: HTMLElement | null };

function SkeletonRows() {
  return (
    <div className="proj-skeleton" aria-hidden="true">
      {[0, 1, 2].map((index) => (
        <div key={index} className="proj-skel-row">
          <span className="skeleton-block sq" />
          <span className="skeleton-block line" style={{ width: `${72 - index * 14}%` }} />
        </div>
      ))}
    </div>
  );
}

export function ProjectSidebar() {
  const ready = useBootReady();
  const { boot } = useShell();
  const now = useNow();

  const status = useWorkspaceStore((s) => s.status);
  const error = useWorkspaceStore((s) => s.error);
  const sessionsStatus = useWorkspaceStore((s) => s.sessionsStatus);
  const sessionsError = useWorkspaceStore((s) => s.sessionsError);
  const projects = useWorkspaceStore((s) => s.projects);
  const sessions = useWorkspaceStore((s) => s.sessions);
  const activeSessionId = useWorkspaceStore((s) => s.activeSessionId);
  const query = useWorkspaceStore((s) => s.query);
  const onlyActive = useWorkspaceStore((s) => s.onlyActive);
  const filterOpen = useWorkspaceStore((s) => s.filterOpen);
  const expandOverrides = useWorkspaceStore((s) => s.expandOverrides);
  const filterOverrides = useWorkspaceStore((s) => s.filterOverrides);
  const creating = useWorkspaceStore((s) => s.creating);
  const actions = useWorkspaceStore.getState();
  const bridgeNodeEnabled = useCliStatusStore(
    (s) => s.nodes?.some((node) => node.runner === 'mac-bridge' && node.enabled) ?? false,
  );
  const drawerProjectId = useUiStore((s) => s.drawerProjectId);

  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [picking, setPicking] = useState(false);
  const registerButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (ready) void useWorkspaceStore.getState().load();
  }, [ready]);

  // `session:changed` 由壳层全局事件桥（state/eventBridge.ts）订阅一次并写入 projects store（FE-09）

  const model = useMemo(
    () => buildTree({ projects, sessions, query, onlyActive, expandOverrides, filterOverrides }),
    [projects, sessions, query, onlyActive, expandOverrides, filterOverrides],
  );

  /* ── 树回调（稳定引用，配合 memo 行组件） ── */

  const onToggle = useCallback((projectId: string) => useWorkspaceStore.getState().toggleProject(projectId), []);
  const onSetExpanded = useCallback(
    (projectId: string, expanded: boolean) => useWorkspaceStore.getState().setProjectExpanded(projectId, expanded),
    [],
  );
  const onSelect = useCallback((sessionId: string) => {
    useWorkspaceStore.getState().selectSession(sessionId);
    useUiStore.getState().setView('chat');
  }, []);
  const onCreate = useCallback((projectId: string) => {
    void useWorkspaceStore.getState().createSession(projectId);
  }, []);
  const onOpenMenu = useCallback((projectId: string, anchor: HTMLElement, returnFocus: HTMLElement | null) => {
    setMenu((current) => (current?.projectId === projectId ? null : { projectId, anchor, returnFocus }));
  }, []);

  const menuRef = useRef<MenuState | null>(null);
  useEffect(() => {
    menuRef.current = menu;
  });

  const closeMenu = useCallback((restoreFocus: boolean) => {
    const current = menuRef.current;
    setMenu(null);
    if (restoreFocus && current?.returnFocus?.isConnected) current.returnFocus.focus();
  }, []);

  /* ── 登记项目：系统对话框优先，dev:mock / 浏览器降级为内联浮层 ── */

  const openRegisterDialog = useCallback(
    (reason: string, path?: string, registerError?: AppError | null) => {
      setDialog({ kind: 'register', reason, path, error: registerError ?? null, returnFocus: registerButtonRef.current });
    },
    [],
  );

  const onRegister = useCallback(async () => {
    if (!canUseSystemDirectoryDialog()) {
      openRegisterDialog(REGISTER_FALLBACK_REASON);
      return;
    }
    setPicking(true);
    let path: string | null;
    try {
      path = await pickProjectDirectory();
    } catch (reason) {
      setPicking(false);
      const appError = toAppError(reason);
      openRegisterDialog(`系统目录对话框调用失败（${appError.message}）：请直接粘贴项目目录的绝对路径。`);
      return;
    }
    if (path === null) {
      setPicking(false);
      return; // 用户取消
    }
    try {
      const project = await useWorkspaceStore.getState().registerProject({ path });
      toast.success('已登记项目', { message: `${project.name} · ${project.rootPath}` });
    } catch (reason) {
      const appError = toAppError(reason);
      // 出错时打开浮层并带上所选路径与错误，便于修正或定位已登记的项目
      openRegisterDialog('系统对话框所选目录未能登记，可修改路径后重试。', path, appError);
    } finally {
      setPicking(false);
    }
  }, [openRegisterDialog]);

  /* ── 项目菜单 ── */

  const menuProject = menu ? (projects.find((p) => p.id === menu.projectId) ?? null) : null;

  const menuItems = useMemo<ProjectMenuItem[]>(() => {
    if (!menu || !menuProject) return [];
    const project = menuProject;
    const returnFocus = menu.returnFocus;
    const items: ProjectMenuItem[] = [
      {
        id: 'new-session',
        label: '新建会话',
        icon: MessageSquarePlus,
        disabled: (creating[project.id] ?? 0) > 0,
        onSelect: () => {
          setMenu(null);
          void useWorkspaceStore.getState().createSession(project.id);
        },
      },
      {
        id: 'open-files',
        label: '打开项目文件',
        icon: FolderOpen,
        hint: '右侧抽屉 · 文件列表',
        onSelect: () => {
          closeMenu(true);
          useUiStore.getState().openProjectFiles(project.id);
        },
      },
      {
        id: 'copy-path',
        label: '复制路径',
        icon: Copy,
        hint: project.rootPath,
        onSelect: () => {
          closeMenu(true);
          void copyText(project.rootPath).then((ok) => {
            if (ok) toast.success('已复制项目路径', { message: project.rootPath });
            else toast.warn('无法写入剪贴板', { message: `请手动复制：${project.rootPath}` });
          });
        },
      },
    ];
    // 条件项（定稿 §9.1 FE-03 / P-17）：存在启用的 mac-bridge 远端节点、或该项目已有关联时才出现
    if (bridgeNodeEnabled || project.bridgeProjectId) {
      items.push({
        id: 'bridge-link',
        label: project.bridgeProjectId ? '修改 sync-console 关联' : '关联 sync-console 项目 ID',
        icon: Link2,
        hint: project.bridgeProjectId ? `当前：${project.bridgeProjectId}` : '远端 Claude（mac-1 / mac-2）运行时使用',
        onSelect: () => {
          setMenu(null);
          setDialog({ kind: 'bridge', projectId: project.id, returnFocus });
        },
      });
    }
    items.push({
      id: 'remove',
      label: '移除项目…',
      icon: Trash2,
      hint: '软移除，永不删除磁盘文件',
      danger: true,
      separatorBefore: true,
      onSelect: () => {
        setMenu(null);
        setDialog({ kind: 'remove', projectId: project.id, returnFocus });
      },
    });
    return items;
  }, [menu, menuProject, creating, bridgeNodeEnabled, closeMenu]);

  // 菜单所属项目被移除（或列表刷新后不存在）时关闭菜单
  useEffect(() => {
    if (menu && !menuProject) setMenu(null);
  }, [menu, menuProject]);

  const dialogProject =
    dialog && dialog.kind !== 'register' ? (projects.find((p) => p.id === dialog.projectId) ?? null) : null;

  const focusProject = useCallback((project: Project) => {
    const store = useWorkspaceStore.getState();
    store.clearFilters();
    store.requestFocus(projectKey(project.id));
  }, []);

  /* ── 渲染 ── */

  const runnerState = boot.phase === 'ready' ? 'READY' : boot.phase === 'failed' ? 'OFFLINE' : 'CONNECTING';
  const runnerTone = boot.phase === 'ready' ? 'ok' : boot.phase === 'failed' ? 'err' : 'idle';
  const count = status === 'ready' ? projects.length : null;
  const filterActive = model.filterActive;
  const loading = ready && (status === 'idle' || status === 'loading');

  return (
    <div className="sidebar" data-sidebar-status={status}>
      <div className="side-top">
        <span className="side-title">
          Projects
          {count !== null && <span className="side-count">{count}</span>}
        </span>
        <div className="side-tools">
          <button
            type="button"
            className={`icon-btn sm${filterOpen ? ' is-open' : ''}${filterActive ? ' is-lit' : ''}`}
            aria-label="筛选项目或会话"
            title={filterOpen ? '收起筛选（同时清除筛选条件）' : '筛选项目或会话'}
            aria-expanded={filterOpen}
            aria-controls={FILTER_BOX_ID}
            onClick={() => actions.setFilterOpen(!filterOpen)}
          >
            <Icon icon={Filter} size="xs" />
          </button>
          <button
            ref={registerButtonRef}
            type="button"
            className="icon-btn sm"
            aria-label="登记项目目录"
            title="登记项目目录（系统目录对话框）"
            disabled={!ready || picking}
            onClick={() => void onRegister()}
          >
            <Icon icon={FolderPlus} size="xs" />
          </button>
        </div>
      </div>

      {filterOpen && (
        <SidebarFilter
          query={query}
          onlyActive={onlyActive}
          model={model}
          onQueryChange={actions.setQuery}
          onOnlyActiveChange={actions.setOnlyActive}
          onClear={actions.clearFilters}
          onFocusTree={() => {
            const key = firstTreeKey(model);
            if (key) actions.requestFocus(key);
          }}
        />
      )}

      <div className="projects-scroll" aria-busy={loading}>
        {boot.phase === 'failed' && (
          <div className="side-empty">
            <strong>未连接到桌面后端</strong>
            <span>重新连接后加载项目与会话。</span>
          </div>
        )}

        {(boot.phase === 'booting' || loading) && <SkeletonRows />}

        {ready && status === 'error' && error && (
          <ErrorCard
            error={error}
            where="侧栏 · 项目列表"
            onRetry={() => void actions.load({ force: true })}
            retryMode="always"
            onOpenNodes={() => useUiStore.getState().openModal('nodes')}
            compact
          />
        )}

        {ready && status === 'ready' && sessionsStatus === 'error' && sessionsError && (
          <div className="tree-warn">
            <Icon icon={TriangleAlert} size="xs" />
            <span className="tree-warn-text">
              会话列表读取失败 <code>{sessionsError.code}</code>
            </span>
            <button type="button" className="link-btn" onClick={() => void actions.reloadSessions()}>
              <Icon icon={RotateCw} size="xs" />
              重试
            </button>
          </div>
        )}

        {ready && status === 'ready' && projects.length === 0 && (
          <div className="side-empty">
            <span className="empty-icon sm" aria-hidden="true">
              <Icon icon={FolderPlus} size="sm" />
            </span>
            <strong>尚未登记任何项目</strong>
            <span>登记本机代码仓库后，会话将按项目折叠显示。</span>
            <button type="button" className="btn-subtle btn-sm" disabled={picking} onClick={() => void onRegister()}>
              <Icon icon={FolderPlus} size="xs" />
              登记项目
            </button>
          </div>
        )}

        {ready && status === 'ready' && projects.length > 0 && model.groups.length === 0 && (
          <div className="side-empty filter-empty">
            <span className="empty-icon sm" aria-hidden="true">
              <Icon icon={SearchX} size="sm" />
            </span>
            <strong>
              {model.query !== ''
                ? `没有匹配「${query.trim()}」的项目或会话`
                : '当前没有在跑或待处理的会话'}
            </strong>
            <span>
              {onlyActive && model.query !== ''
                ? '已同时启用「仅在跑 / 待处理」，可放宽条件后重试。'
                : onlyActive
                  ? '在跑、等你回答、失败或中断的会话会出现在这里。'
                  : '试试项目名或会话标题中的其他关键字。'}
            </span>
            <button type="button" className="btn-subtle btn-sm" onClick={actions.clearFilters}>
              清除筛选
            </button>
          </div>
        )}

        {ready && status === 'ready' && model.groups.length > 0 && (
          <ProjectTree
            model={model}
            activeSessionId={activeSessionId}
            creating={creating}
            menuProjectId={menu?.projectId ?? null}
            now={now}
            onToggle={onToggle}
            onSetExpanded={onSetExpanded}
            onSelect={onSelect}
            onCreate={onCreate}
            onOpenMenu={onOpenMenu}
          />
        )}
      </div>

      <div className="side-foot">
        <div className="cli-strip">
          <span>AGENTRUNNER · ZERO-KEY</span>
          <span className={`cli-state ${runnerTone}`}>{runnerState}</span>
        </div>
        <CliStatusBar enabled={ready} offline={boot.phase === 'failed'} />
      </div>

      {menu && menuProject && (
        <ProjectMenu label={`项目菜单：${menuProject.name}`} anchor={menu.anchor} items={menuItems} onClose={closeMenu} />
      )}

      {dialog?.kind === 'register' && (
        <RegisterProjectDialog
          reason={dialog.reason}
          initialPath={dialog.path}
          initialError={dialog.error ?? null}
          returnFocus={dialog.returnFocus}
          onClose={() => setDialog(null)}
          onRegistered={() => setDialog(null)}
          onLocate={(project) => {
            setDialog(null);
            focusProject(project);
          }}
        />
      )}

      {dialog?.kind === 'bridge' && dialogProject && (
        <BridgeLinkDialog project={dialogProject} returnFocus={dialog.returnFocus} onClose={() => setDialog(null)} />
      )}

      {dialog?.kind === 'remove' && dialogProject && (
        <RemoveProjectDialog
          project={dialogProject}
          returnFocus={dialog.returnFocus}
          onClose={() => setDialog(null)}
          onRemoved={(project) => {
            setDialog(null);
            const ui = useUiStore.getState();
            if (ui.drawer === 'files' && drawerProjectId === project.id) ui.closeDrawer();
            // 被移除项目的 treeitem 已不存在：焦点交给第一个可见项目（没有项目时回到「登记项目」按钮）
            const store = useWorkspaceStore.getState();
            const next = store.projects.find((p) => isKeyVisible(store, projectKey(p.id)));
            if (next) store.requestFocus(projectKey(next.id));
            else registerButtonRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}
