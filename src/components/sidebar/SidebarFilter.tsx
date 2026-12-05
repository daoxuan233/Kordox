/**
 * 侧栏筛选框（FE-03 · prototype `.side-filter-box`）：关键字搜索 + 「仅在跑 / 待处理」快速过滤。
 *
 * - 关键字实时过滤项目名与会话标题（不区分大小写，sidebarTree.buildTree）；非空时显示一键清空。
 *   输入框内：↓ 把焦点移入树；Esc 清空关键字（已为空时不拦截，交给全局 Esc 关闭抽屉 / 弹层）。
 * - 「仅在跑 / 待处理」是 role="switch" 开关，带全局计数提示（在跑 + 等你回答 + 失败 + 中断）。
 * - 筛选生效时显示「显示 N / M 个会话」（aria-live 播报）与「清除」。
 */

import { useRef, type KeyboardEvent } from 'react';
import { Search, X } from 'lucide-react';
import { Icon } from '../Icon';
import type { TreeModel } from '../../state/sidebarTree';
import { PROJECT_TREE_ID } from './ProjectTree';

export const FILTER_BOX_ID = 'sidebar-filter';

export interface SidebarFilterProps {
  query: string;
  onlyActive: boolean;
  model: TreeModel;
  onQueryChange: (query: string) => void;
  onOnlyActiveChange: (onlyActive: boolean) => void;
  onClear: () => void;
  /** ↓：把焦点移入树（第一个可见节点）。 */
  onFocusTree: () => void;
}

export function SidebarFilter({
  query,
  onlyActive,
  model,
  onQueryChange,
  onOnlyActiveChange,
  onClear,
  onFocusTree,
}: SidebarFilterProps) {
  const inputRef = useRef<HTMLInputElement>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && query !== '') {
      event.preventDefault();
      onQueryChange('');
    } else if (event.key === 'ArrowDown' && model.groups.length > 0) {
      event.preventDefault();
      onFocusTree();
    }
  };

  return (
    <div className="side-filter-box" id={FILTER_BOX_ID}>
      <div className="side-search">
        <Icon icon={Search} size="xs" className="side-search-ico" />
        <input
          ref={inputRef}
          type="text"
          role="searchbox"
          className="side-input"
          placeholder="搜索项目或会话…"
          aria-label="搜索项目或会话"
          aria-controls={PROJECT_TREE_ID}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {query !== '' && (
          <button
            type="button"
            className="icon-btn sm side-clear"
            aria-label="清空搜索"
            title="清空搜索（Esc）"
            onClick={() => {
              onQueryChange('');
              inputRef.current?.focus();
            }}
          >
            <Icon icon={X} size="xs" />
          </button>
        )}
      </div>

      <div className="side-filter-row">
        <button
          type="button"
          role="switch"
          aria-checked={onlyActive}
          className={`filter-switch${onlyActive ? ' on' : ''}`}
          title="只显示在跑、等你回答、失败或中断的会话"
          onClick={() => onOnlyActiveChange(!onlyActive)}
        >
          <span className="sw-track" aria-hidden="true">
            <span className="sw-thumb" />
          </span>
          <span className="filter-switch-label">仅在跑 / 待处理</span>
          <span className={`filter-count${model.attentionCount > 0 ? ' lit' : ''}`}>{model.attentionCount}</span>
        </button>

        <span className="filter-summary" role="status" aria-live="polite">
          {model.filterActive && (
            <>
              <span>
                显示 {model.visibleSessions} / {model.totalSessions}
              </span>
              <button type="button" className="link-btn" onClick={onClear}>
                清除
              </button>
            </>
          )}
        </span>
      </div>
    </div>
  );
}
