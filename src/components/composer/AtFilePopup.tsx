/**
 * `@文件` 实时弹层（FE-05 · CP §8.3）：输入 `@` 触发，继续输入即按关键字过滤（project_files 防抖查询，
 * 必传 limit）。键盘（↑/↓/Enter/Tab/Esc）由 Composer 的输入框统一处理——焦点始终留在输入框，
 * 列表以 aria-activedescendant 指示当前项；鼠标点击同样可选（mousedown 阻止失焦）。
 *
 * 只列出项目内文件；选中后成为上下文芯片（ContextChips），正文中的 `@关键字` 被移除，不内联文件内容。
 */

import { useEffect, useRef, type ReactNode } from 'react';
import { AtSign, FileText, RotateCw } from 'lucide-react';
import { Icon } from '../Icon';
import type { FileEntry } from '../../ipc/types';
import { AT_FILES_LIMIT } from '../../state/composer';
import { splitPath } from '../chat/spanMeta';
import type { AtSearchState } from './useAtFileSearch';

export interface AtFilePopupProps {
  /** 弹层根元素 id（输入框 aria-controls 指向它）。 */
  id: string;
  search: AtSearchState & { retry: () => void };
  activeIndex: number;
  hasProject: boolean;
  onPick: (entry: FileEntry) => void;
  onHover: (index: number) => void;
}

/** 列表项 id（输入框 aria-activedescendant 使用）。 */
export function atOptionId(popupId: string, index: number): string {
  return `${popupId}-opt-${index}`;
}

function fileSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function keepFocus(event: { preventDefault: () => void }): void {
  event.preventDefault(); // 点击弹层时焦点留在输入框，键盘导航与 IME 状态不被打断
}

export function AtFilePopup({ id, search, activeIndex, hasProject, onPick, onHover }: AtFilePopupProps) {
  const listRef = useRef<HTMLUListElement | null>(null);

  useEffect(() => {
    const item = listRef.current?.children[activeIndex];
    if (item instanceof HTMLElement && typeof item.scrollIntoView === 'function') {
      item.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex, search.items]);

  let body: ReactNode;
  if (!hasProject) {
    body = <p className="cmp-pop-note">会话未关联项目，无法引用文件。</p>;
  } else if (search.status === 'error' && search.error) {
    body = (
      <div className="cmp-pop-note is-error" role="status">
        <span>
          读取项目文件失败：<code>{search.error.code}</code> {search.error.message}
        </span>
        <button type="button" className="mini-btn" onMouseDown={keepFocus} onClick={search.retry}>
          <Icon icon={RotateCw} size="xs" />
          重试
        </button>
      </div>
    );
  } else if (search.items.length === 0) {
    body =
      search.status === 'ready' ? (
        <p className="cmp-pop-note">
          {search.query === '' ? '该项目没有可引用的文件。' : `没有匹配「${search.query}」的文件。`}
        </p>
      ) : (
        <p className="cmp-pop-note" aria-busy="true">
          正在检索项目文件…
        </p>
      );
  } else {
    body = (
      <ul ref={listRef} className="cmp-pop-list" role="listbox" id={`${id}-list`} aria-label="可引用的项目文件">
        {search.items.map((entry, index) => {
          const { dir, base } = splitPath(entry.relPath);
          const active = index === activeIndex;
          return (
            <li
              key={entry.relPath}
              id={atOptionId(id, index)}
              role="option"
              aria-selected={active}
              className={`cmp-pop-item${active ? ' is-active' : ''}`}
              data-path={entry.relPath}
              title={entry.relPath}
              onMouseDown={keepFocus}
              onMouseEnter={() => onHover(index)}
              onClick={() => onPick(entry)}
            >
              <Icon icon={FileText} size="xs" />
              <span className="cpi-path">
                {dir && <span className="cpi-dir">{dir}</span>}
                <span className="cpi-base">{base}</span>
              </span>
              <span className="cpi-size">{fileSize(entry.bytes)}</span>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="cmp-pop" id={id} data-testid="at-file-popup" data-status={search.status}>
      <div className="cmp-pop-head">
        <span className="cmp-pop-title">
          <Icon icon={AtSign} size="xs" />
          引用项目文件
          {search.query !== '' && <code className="cmp-pop-query">{search.query}</code>}
        </span>
        <span className="cmp-pop-keys">↑↓ 选择 · Enter / Tab 引用 · Esc 关闭</span>
      </div>
      {body}
      {hasProject && search.status === 'ready' && (search.hasMore || search.truncated) && (
        <p className="cmp-pop-foot">只显示前 {AT_FILES_LIMIT} 项：继续输入关键字缩小范围。</p>
      )}
    </div>
  );
}
