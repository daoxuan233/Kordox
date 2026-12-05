/**
 * 项目 / 会话树（FE-03 · FA-06 / FA-15 · WAI-ARIA APG Tree View）。
 *
 *   ul[role=tree]
 *   └─ li[role=treeitem][aria-level=1][aria-expanded]      项目分组
 *      └─ ul[role=group] > li[role=treeitem][aria-level=2][aria-selected]   会话
 *
 * 键盘（roving tabindex：整棵树只有一个 tabIndex=0 的 treeitem，Tab 进出树只停一次）：
 *   ↑ / ↓        上一个 / 下一个可见节点（不循环）
 *   →            项目：折叠 → 展开；已展开 → 移到第一个会话
 *   ←            项目：已展开 → 折叠；会话 → 回到所属项目
 *   Home / End   第一个 / 最后一个可见节点
 *   Enter/Space  项目：切换折叠；会话：打开（选中并切到对话视图）
 *   Shift+F10 / ContextMenu   打开所属项目的 `⋯` 菜单
 * 新建会话 / 登记项目后，store 的 focusRequest 让焦点落到新节点。
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { useWorkspaceStore } from '../../state/projects';
import {
  moveKey,
  parentKeyOf,
  parseTreeKey,
  projectKey,
  sessionKey,
  visibleKeys,
  isPendingSessionId,
  type TreeKey,
  type TreeModel,
} from '../../state/sidebarTree';
import { ProjectGroup } from './ProjectGroup';

export const PROJECT_TREE_ID = 'project-tree';

export interface ProjectTreeProps {
  model: TreeModel;
  activeSessionId: string | null;
  creating: Readonly<Record<string, number>>;
  menuProjectId: string | null;
  now: number;
  onToggle: (projectId: string) => void;
  onSetExpanded: (projectId: string, expanded: boolean) => void;
  onSelect: (sessionId: string) => void;
  onCreate: (projectId: string) => void;
  onOpenMenu: (projectId: string, anchor: HTMLElement, returnFocus: HTMLElement | null) => void;
}

function treeItemOf(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null;
  return target.getAttribute('role') === 'treeitem' ? target : null;
}

export function ProjectTree({
  model,
  activeSessionId,
  creating,
  menuProjectId,
  now,
  onToggle,
  onSetExpanded,
  onSelect,
  onCreate,
  onOpenMenu,
}: ProjectTreeProps) {
  const hintId = useId();
  const keys = useMemo(() => visibleKeys(model), [model]);
  const [focusKey, setFocusKey] = useState<TreeKey | null>(null);
  const refs = useRef(new Map<TreeKey, HTMLLIElement>());
  const pendingFocus = useRef<TreeKey | null>(null);
  const focusRequest = useWorkspaceStore((state) => state.focusRequest);
  const consumeFocusRequest = useWorkspaceStore((state) => state.consumeFocusRequest);

  const registerRef = useCallback((key: TreeKey, element: HTMLLIElement | null) => {
    // 卸载时 React 先以 null 调用；节点是否仍在文档中由 focusItem 再判一次 isConnected
    if (element) refs.current.set(key, element);
  }, []);

  /** 唯一可 Tab 到的节点：最近聚焦的节点 → 当前会话 → 第一个可见节点。 */
  const tabbableKey = useMemo<TreeKey | null>(() => {
    if (focusKey !== null && keys.includes(focusKey)) return focusKey;
    if (activeSessionId !== null && keys.includes(sessionKey(activeSessionId))) return sessionKey(activeSessionId);
    return keys[0] ?? null;
  }, [focusKey, keys, activeSessionId]);

  const focusItem = useCallback((key: TreeKey) => {
    setFocusKey(key);
    const element = refs.current.get(key);
    if (element && element.isConnected) {
      element.focus();
      pendingFocus.current = null;
    } else {
      pendingFocus.current = key; // 节点尚未渲染（例如刚展开 / 刚创建），提交后再聚焦
    }
  }, []);

  useLayoutEffect(() => {
    const key = pendingFocus.current;
    if (key === null) return;
    if (!keys.includes(key)) {
      pendingFocus.current = null;
      return;
    }
    const element = refs.current.get(key);
    if (element && element.isConnected) {
      element.focus();
      pendingFocus.current = null;
    }
  });

  useEffect(() => {
    if (!focusRequest) return;
    focusItem(focusRequest.key);
    consumeFocusRequest(focusRequest.nonce);
  }, [focusRequest, focusItem, consumeFocusRequest]);

  const onFocus = (event: FocusEvent<HTMLUListElement>): void => {
    const item = treeItemOf(event.target);
    const key = item?.dataset.treeKey as TreeKey | undefined;
    if (key && key !== focusKey) setFocusKey(key);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const item = treeItemOf(event.target);
    const key = item?.dataset.treeKey as TreeKey | undefined;
    if (!item || !key) return;
    const parsed = parseTreeKey(key);
    if (!parsed) return;
    const group =
      parsed.kind === 'project' ? model.groups.find((g) => g.project.id === parsed.id) : undefined;

    const openMenuFor = (): void => {
      const projectId = group ? group.project.id : parentKeyOf(model, key)?.slice(2);
      if (!projectId) return;
      const anchor = (group ? item.querySelector<HTMLElement>('.proj-header') : item) ?? item;
      onOpenMenu(projectId, anchor, item);
    };

    switch (event.key) {
      case 'ArrowDown': {
        if (event.shiftKey) return;
        const next = moveKey(keys, key, 1);
        if (next) focusItem(next);
        break;
      }
      case 'ArrowUp': {
        if (event.shiftKey) return;
        const prev = moveKey(keys, key, -1);
        if (prev) focusItem(prev);
        break;
      }
      case 'Home':
        if (keys.length > 0) focusItem(keys[0]);
        break;
      case 'End':
        if (keys.length > 0) focusItem(keys[keys.length - 1]);
        break;
      case 'ArrowRight':
        if (group) {
          if (!group.expanded) onSetExpanded(group.project.id, true);
          else if (group.sessions.length > 0) focusItem(sessionKey(group.sessions[0].id));
        }
        break;
      case 'ArrowLeft':
        if (group) {
          if (group.expanded) onSetExpanded(group.project.id, false);
        } else {
          const parent = parentKeyOf(model, key);
          if (parent) focusItem(parent);
        }
        break;
      case 'Enter':
      case ' ':
        if (group) onToggle(group.project.id);
        else if (!isPendingSessionId(parsed.id)) onSelect(parsed.id);
        break;
      case 'ContextMenu':
        openMenuFor();
        break;
      case 'F10':
        if (!event.shiftKey) return;
        openMenuFor();
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <>
      <ul
        id={PROJECT_TREE_ID}
        role="tree"
        aria-label="项目与会话"
        aria-describedby={hintId}
        className="proj-tree"
        onKeyDown={onKeyDown}
        onFocus={onFocus}
      >
        {model.groups.map((group, index) => (
          <ProjectGroup
            key={group.project.id}
            group={group}
            posinset={index + 1}
            setsize={model.groups.length}
            filterActive={model.filterActive}
            activeSessionId={activeSessionId}
            tabbableKey={tabbableKey}
            now={now}
            creating={(creating[group.project.id] ?? 0) > 0}
            menuOpen={menuProjectId === group.project.id}
            registerRef={registerRef}
            onToggle={onToggle}
            onSelect={onSelect}
            onCreate={onCreate}
            onOpenMenu={onOpenMenu}
          />
        ))}
      </ul>
      <p id={hintId} className="sr-only">
        方向键上下移动，右键展开，左键折叠，Enter 打开会话，Shift+F10 打开项目菜单。
      </p>
    </>
  );
}

/** 供外部（搜索框 ↓）把焦点移入树：返回第一个可见节点的键。 */
export function firstTreeKey(model: TreeModel): TreeKey | null {
  const first = model.groups[0];
  return first ? projectKey(first.project.id) : null;
}
