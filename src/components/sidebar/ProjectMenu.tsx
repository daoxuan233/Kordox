/**
 * 项目 `⋯` 菜单（FE-03 · WAI-ARIA APG Menu Button）：以 portal 渲染到 body，fixed 定位贴在触发点旁，
 * 不被侧栏滚动区裁切。
 *
 * - role="menu" + role="menuitem"（原生 button，Enter / Space 激活）；打开时聚焦第一个可用项。
 * - ↑ / ↓ 循环移动，Home / End 首尾；Esc / Tab 关闭并把焦点还给触发它的 treeitem；点击菜单外关闭
 *   （点在触发按钮上不算外部，避免「关了又开」）。窗口尺寸变化时关闭。
 * - Esc 在本组件内 preventDefault，全局 Esc（关闭抽屉 / 模态）不会被连带触发。
 */

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import type { LucideIcon } from 'lucide-react';
import { Icon } from '../Icon';

export interface ProjectMenuItem {
  id: string;
  label: string;
  icon: LucideIcon;
  /** 次要说明（如当前关联的 sync-console 项目 ID）。 */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** 分隔线位于本项之前。 */
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ProjectMenuProps {
  /** 菜单的可访问名称，如「项目菜单：arrangement-studio」。 */
  label: string;
  anchor: HTMLElement;
  items: readonly ProjectMenuItem[];
  /** restoreFocus = true：把焦点还给触发它的 treeitem（Esc / Tab / 不打开对话框的菜单项）。 */
  onClose: (restoreFocus: boolean) => void;
}

const MENU_WIDTH = 236;
const VIEWPORT_MARGIN = 8;

export function ProjectMenu({ label, anchor, items, onClose }: ProjectMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const [position, setPosition] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // 定位：优先在触发点下方右对齐；下方放不下时翻到上方；左右夹在视口内
  useLayoutEffect(() => {
    const rect = anchor.getBoundingClientRect();
    const menu = menuRef.current;
    const height = menu ? menu.offsetHeight : 0;
    const viewportW = window.innerWidth || document.documentElement.clientWidth || MENU_WIDTH;
    const viewportH = window.innerHeight || document.documentElement.clientHeight || height;
    let top = rect.bottom + 4;
    if (height > 0 && top + height > viewportH - VIEWPORT_MARGIN && rect.top - height - 4 >= VIEWPORT_MARGIN) {
      top = rect.top - height - 4;
    }
    const left = Math.min(
      Math.max(VIEWPORT_MARGIN, rect.right - MENU_WIDTH),
      Math.max(VIEWPORT_MARGIN, viewportW - MENU_WIDTH - VIEWPORT_MARGIN),
    );
    setPosition({ top: Math.max(VIEWPORT_MARGIN, top), left });
  }, [anchor]);

  useEffect(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])');
    first?.focus();
  }, []);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (menuRef.current?.contains(target) || anchor.contains(target)) return;
      onCloseRef.current(false);
    };
    const onResize = (): void => onCloseRef.current(false);
    document.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [anchor]);

  const enabledItems = (): HTMLButtonElement[] =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const list = enabledItems();
    const index = list.findIndex((item) => item === document.activeElement);
    switch (event.key) {
      case 'ArrowDown':
        list[(index + 1 + list.length) % list.length]?.focus();
        break;
      case 'ArrowUp':
        list[(index - 1 + list.length) % list.length]?.focus();
        break;
      case 'Home':
        list[0]?.focus();
        break;
      case 'End':
        list[list.length - 1]?.focus();
        break;
      case 'Escape':
      case 'Tab':
        onClose(true);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return createPortal(
    <div
      ref={menuRef}
      className="proj-menu"
      role="menu"
      aria-label={label}
      style={{ top: position.top, left: position.left, width: MENU_WIDTH }}
      onKeyDown={onKeyDown}
    >
      {items.map((item) => (
        <div key={item.id} role="none" className="proj-menu-slot">
          {item.separatorBefore && <div className="proj-menu-sep" role="separator" />}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`proj-menu-item${item.danger ? ' danger' : ''}`}
            disabled={item.disabled}
            onClick={() => item.onSelect()}
          >
            <Icon icon={item.icon} size="sm" />
            <span className="proj-menu-text">
              <span className="proj-menu-label">{item.label}</span>
              {item.hint && <span className="proj-menu-hint">{item.hint}</span>}
            </span>
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}
