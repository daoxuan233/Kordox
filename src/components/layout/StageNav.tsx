/**
 * 居中三态分段导航（FE-02 · prototype `.seg-nav`）：对话工作台 / 工作看板 / 编排画布（V1.1 M0 起去掉预览标签，
 * 悬停说明一律使用自然语言）。
 *
 * - WAI-ARIA Tabs：role="tablist" + role="tab" + aria-selected + aria-controls → 主工作区 role="tabpanel"。
 * - 键盘：←/→ 循环切换并立即激活（自动激活）、Home / End 跳到首尾；roving tabindex（只有当前项可 Tab 聚焦）。
 * - 切换写入 ui store；persistence.ts 负责把 `?stage=` 同步到 URL。
 * - M2-FE-04：「工作看板」标签上的「等你 N」徽标（#nav-wait-badge · prototype `.nav-count`）：
 *   N = board_snapshot.waitingCount（待拍板决策卡 + 等你回答的 span）；快照尚未读取时按 orchestration store 中
 *   pending 决策卡数轻量派生。N = 0 时不显示。只读 state 层，不静态引用 components/board/**（FA-13）。
 */

import { useRef, type KeyboardEvent } from 'react';
import { LayoutDashboard, MessagesSquare, Workflow, type LucideIcon } from 'lucide-react';
import { Icon } from '../Icon';
import type { OrchestrationRunView, UiView } from '../../ipc/types';
import { useBoardStore } from '../../state/board';
import { useOrchestrationStore } from '../../state/orchestration';
import { UI_VIEWS, useUiStore } from '../../state/ui';

export interface NavItem {
  view: UiView;
  label: string;
  icon: LucideIcon;
  tag: string | null;
  tagVariant?: 'subset' | 'preview';
  description: string;
}

export const NAV_ITEMS: readonly NavItem[] = [
  {
    view: 'chat',
    label: '对话工作台',
    icon: MessagesSquare,
    tag: null,
    description: '和中控对话，下达需求并查看汇报',
  },
  {
    view: 'board',
    label: '工作看板',
    icon: LayoutDashboard,
    tag: null,
    description: '查看各模型的工作进度、待你处理的事项与时间线',
  },
  {
    view: 'canvas',
    label: '编排画布',
    icon: Workflow,
    tag: null,
    description: '查看协作流程蓝图，配置每个角色使用的模型与审查开关',
  },
];

export function stageTabId(view: UiView): string {
  return `stage-tab-${view}`;
}

export function stagePanelId(view: UiView): string {
  return `stage-panel-${view}`;
}

/** orchestration store 中待拍板的决策卡数（快照尚未读取时的轻量派生）。 */
function pendingDecisionCount(runs: Readonly<Record<string, OrchestrationRunView>>): number {
  let count = 0;
  for (const run of Object.values(runs)) {
    if (!Array.isArray(run.decisions)) continue;
    for (const decision of run.decisions) if (decision.state === 'pending') count += 1;
  }
  return count;
}

/** 顶栏「等你 N」：优先 board_snapshot.waitingCount，其次 pending 决策卡数。 */
export function useBoardWaitingCount(): number {
  const fromSnapshot = useBoardStore((state) => (state.snapshot === null ? null : state.snapshot.waitingCount));
  const fromRuns = useOrchestrationStore((state) => pendingDecisionCount(state.runs));
  return fromSnapshot ?? fromRuns;
}

function WaitBadge() {
  const count = useBoardWaitingCount();
  if (!(count > 0)) return null;
  return (
    <span
      className="nav-count"
      id="nav-wait-badge"
      data-count={count}
      title={`工作看板：有 ${count} 件事等你处理（待拍板的决策或待回答的问题）`}
    >
      等你 {count}
    </span>
  );
}

export function StageNav() {
  const view = useUiStore((state) => state.view);
  const setView = useUiStore((state) => state.setView);
  const refs = useRef<Partial<Record<UiView, HTMLButtonElement | null>>>({});

  const activate = (next: UiView): void => {
    setView(next);
    refs.current[next]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = UI_VIEWS.indexOf(view);
    let next: UiView | null = null;
    switch (event.key) {
      case 'ArrowRight':
        next = UI_VIEWS[(index + 1) % UI_VIEWS.length];
        break;
      case 'ArrowLeft':
        next = UI_VIEWS[(index - 1 + UI_VIEWS.length) % UI_VIEWS.length];
        break;
      case 'Home':
        next = UI_VIEWS[0];
        break;
      case 'End':
        next = UI_VIEWS[UI_VIEWS.length - 1];
        break;
      default:
        return;
    }
    event.preventDefault();
    activate(next);
  };

  return (
    <div className="seg-nav" role="tablist" aria-label="主视图" onKeyDown={onKeyDown}>
      {NAV_ITEMS.map((item) => {
        const selected = item.view === view;
        return (
          <button
            key={item.view}
            ref={(node) => {
              refs.current[item.view] = node;
            }}
            type="button"
            role="tab"
            id={stageTabId(item.view)}
            className="seg-btn"
            aria-selected={selected}
            aria-controls={stagePanelId(item.view)}
            tabIndex={selected ? 0 : -1}
            title={item.description}
            data-view={item.view}
            onClick={() => setView(item.view)}
          >
            <Icon icon={item.icon} size="sm" />
            <span className="seg-label">{item.label}</span>
            {item.tag && (
              <span className={`nav-tag ${item.tagVariant ?? ''}`.trim()}>{item.tag}</span>
            )}
            {item.view === 'board' && <WaitBadge />}
          </button>
        );
      })}
    </div>
  );
}
