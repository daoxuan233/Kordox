/**
 * 项目分组（FE-03 · prototype `.proj-group`）：ARIA tree 的一级 treeitem，内含会话 `role="group"`。
 *
 * - 头部：折叠箭头 · 文件夹 · 项目名 · 待处理提示点 · 会话计数 · sync-console 关联标识；悬停时显示
 *   `⋯`（项目菜单）与 `+`（新建会话）。两枚图标按钮不进入 Tab 序列（tabIndex = -1，APG tree 不在
 *   treeitem 内放可 Tab 的控件）：键盘用户聚焦项目后按 Shift+F10 打开同一菜单（菜单首项即「新建会话」）。
 * - 点击头部切换折叠；折叠状态的写库规则见 state/projects.ts。
 * - 可访问名称取项目名（aria-labelledby），说明取会话数与待处理提示（aria-describedby），避免把整组会话标题
 *   读成分组名称。
 */

import { memo, useId } from 'react';
import { ChevronDown, Ellipsis, Folder, FolderOpen, GitBranch, Plus } from 'lucide-react';
import { Icon } from '../Icon';
import { projectKey, sessionKey, type TreeGroup, type TreeKey } from '../../state/sidebarTree';
import { SessionRow } from './SessionRow';

export interface ProjectGroupProps {
  group: TreeGroup;
  posinset: number;
  setsize: number;
  filterActive: boolean;
  activeSessionId: string | null;
  tabbableKey: TreeKey | null;
  now: number;
  creating: boolean;
  menuOpen: boolean;
  registerRef: (key: TreeKey, element: HTMLLIElement | null) => void;
  onToggle: (projectId: string) => void;
  onSelect: (sessionId: string) => void;
  onCreate: (projectId: string) => void;
  onOpenMenu: (projectId: string, anchor: HTMLElement, returnFocus: HTMLElement | null) => void;
}

export const ProjectGroup = memo(function ProjectGroup({
  group,
  posinset,
  setsize,
  filterActive,
  activeSessionId,
  tabbableKey,
  now,
  creating,
  menuOpen,
  registerRef,
  onToggle,
  onSelect,
  onCreate,
  onOpenMenu,
}: ProjectGroupProps) {
  const { project, sessions, expanded } = group;
  const key = projectKey(project.id);
  const nameId = useId();
  const descId = useId();
  const count = filterActive ? `${sessions.length}/${group.totalSessions}` : String(group.totalSessions);
  const attentionLabel =
    group.attention === 'err' ? '有失败或中断的会话' : group.attention === 'warn' ? '有等你回答的会话' : null;
  const description = [
    `${group.totalSessions} 个会话`,
    filterActive ? `匹配 ${sessions.length} 个` : null,
    group.running > 0 ? `${group.running} 个在跑` : null,
    attentionLabel,
    project.bridgeProjectId ? `已关联 sync-console 项目 ${project.bridgeProjectId}` : null,
  ]
    .filter(Boolean)
    .join('，');

  return (
    <li
      ref={(element) => registerRef(key, element)}
      role="treeitem"
      aria-level={1}
      aria-posinset={posinset}
      aria-setsize={setsize}
      aria-expanded={expanded}
      aria-labelledby={nameId}
      aria-describedby={descId}
      tabIndex={tabbableKey === key ? 0 : -1}
      data-tree-key={key}
      className={`proj-group${expanded ? '' : ' collapsed'}`}
    >
      <div className="proj-header" title={project.rootPath} onClick={() => onToggle(project.id)}>
        <span className="proj-header-l">
          <Icon icon={ChevronDown} size="xs" className="proj-chev" />
          <Icon icon={expanded ? FolderOpen : Folder} size="sm" className="proj-ico" />
          <span className="proj-name" id={nameId}>
            {project.name}
          </span>
          {attentionLabel && (
            <span className={`dot ${group.attention}`} role="img" aria-label={attentionLabel} />
          )}
          <span className="proj-cnt" aria-hidden="true">
            {count}
          </span>
          {project.bridgeProjectId && (
            <span className="proj-sync" aria-hidden="true">
              <Icon icon={GitBranch} size="xs" />
            </span>
          )}
        </span>
        <span className="proj-actions">
          <button
            type="button"
            className={`icon-btn sm${menuOpen ? ' is-open' : ''}`}
            tabIndex={-1}
            aria-label={`项目菜单：${project.name}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="项目菜单（Shift+F10）"
            onClick={(event) => {
              event.stopPropagation();
              const item = event.currentTarget.closest<HTMLElement>('[role="treeitem"]');
              onOpenMenu(project.id, event.currentTarget, item);
            }}
          >
            <Icon icon={Ellipsis} size="xs" />
          </button>
          <button
            type="button"
            className="icon-btn sm"
            tabIndex={-1}
            aria-label={`在 ${project.name} 下新建会话`}
            title={`在 ${project.name} 下新建会话`}
            disabled={creating}
            onClick={(event) => {
              event.stopPropagation();
              onCreate(project.id);
            }}
          >
            <Icon icon={Plus} size="xs" />
          </button>
        </span>
      </div>

      {expanded &&
        (sessions.length > 0 ? (
          <ul role="group" className="proj-sessions">
            {sessions.map((session, index) => (
              <SessionRow
                key={session.id}
                session={session}
                active={session.id === activeSessionId}
                tabbable={tabbableKey === sessionKey(session.id)}
                posinset={index + 1}
                setsize={sessions.length}
                now={now}
                registerRef={registerRef}
                onSelect={onSelect}
              />
            ))}
          </ul>
        ) : (
          <div className="proj-empty">{filterActive ? '暂无匹配会话' : '暂无会话 · 点击 + 新建'}</div>
        ))}

      <span id={descId} className="sr-only">
        {description}
      </span>
    </li>
  );
});
