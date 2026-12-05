/**
 * NodesModal（FE-07 · CP §8.3 FE-07 · 定稿 §9.1 FE-07 · prototype「统一 AgentRunner 算力池与模型映射」；
 * M2-FE-06 增加第 3 个页签「隔离引用」）。
 *
 * - 三页签：「算力池」（ComputePoolTab）、「模型映射」（AliasesTab）与「隔离引用」（IsoRefsTab · bridge_iso_gc /
 *   bridge_task_discard，m2-plan §4.3 N4）。role="tablist" / "tab" / "tabpanel"，←/→ 循环切换、Home / End 跳到首尾
 *   （自动激活 + roving tabindex）。只挂载当前页的内容（隐藏页不发请求）。
 * - 「隔离引用」页以 React.lazy 按需加载（独立 chunk，不计入入口 JS，FA-13）；加载期间显示 role="status" 占位。
 * - 对话框：role="dialog" + aria-modal + aria-labelledby（V1.1 M0：标题统一为「设备与模型」，页签不再带英文副标；
 *   「隔离引用」运维页只在开发者模式下可见）；打开时聚焦关闭按钮，Tab / Shift+Tab 在对话框内循环，关闭后焦点回到触发按钮。
 *   Esc：页内确认面板（LiveProbeConfirm / 隔离引用的二次确认）先消费（preventDefault）；否则关闭模态
 *   （AppShell 的全局快捷键按同一顺序兜底）。
 * - 数据：打开时（boot 就绪）读取 cli_status + node_status（cliStatus store，与侧栏 CLI 胶囊共享）与 aliases_snapshot；
 *   订阅 `cli:status` / `node:status` / `aliases:reloaded`。所有 IPC 只经 state 层或 src/ipc/client.ts（G0）。
 * - 截图 / 走查：`?nodesTab=aliases|pool|iso` 指定打开时的页签（iso 另接受 isolation / gc / refs；mock 下另有
 *   `?modal=nodes` 直接打开模态）。
 */

import { Suspense, lazy, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { Icon } from '../Icon';
import { useIpcEvent } from '../../ipc/events';
import { useAliasesStore } from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import { summarizeNodes } from '../../state/nodes';
import { consumeNodesTabRequest, useNodesNavStore } from '../../state/nodesNav';
import { usePolicyStore } from '../../state/policy';
import { useBootReady } from '../../state/shell';
import { useUiStore } from '../../state/ui';
import { readSearchParam } from '../../state/url';
import { AliasesTab } from './AliasesTab';
import { ComputePoolTab } from './ComputePoolTab';

/** M2-FE-06：「隔离引用」页按需加载（入口 JS 预算 ≤ 220,000 B gzip）。 */
const IsoRefsTab = lazy(() => import('./IsoRefsTab').then((mod) => ({ default: mod.IsoRefsTab })));
/** V1.1：「安全策略」页按需加载（独立 chunk，不计入入口 JS，FA-13）。 */
const PolicySettingsTab = lazy(() =>
  import('./PolicySettingsTab').then((mod) => ({ default: mod.PolicySettingsTab })),
);

export type NodesTab = 'pool' | 'aliases' | 'policy' | 'iso';

export const NODES_TAB_PARAM = 'nodesTab';

/** V1.1 M0：对话框标题统一为「设备与模型」（不随页签变化）。 */
export const NODES_MODAL_TITLE = '设备与模型';

interface TabSpec {
  id: NodesTab;
  label: string;
  /** 只在开发者模式下可见（L2 披露）。 */
  developerOnly: boolean;
}

export const NODES_TABS: readonly TabSpec[] = [
  { id: 'pool', label: '设备状态', developerOnly: false },
  { id: 'aliases', label: '模型映射', developerOnly: false },
  { id: 'policy', label: '安全策略', developerOnly: false },
  { id: 'iso', label: '隔离引用', developerOnly: true },
];

/** 当前可见的页签：非开发者模式下隐藏「隔离引用」运维页。 */
export function visibleNodesTabs(developerMode: boolean): readonly TabSpec[] {
  return developerMode ? NODES_TABS : NODES_TABS.filter((spec) => !spec.developerOnly);
}

export function parseNodesTab(raw: string | null | undefined): NodesTab | null {
  const value = raw?.trim().toLowerCase();
  if (value === 'pool' || value === 'compute') return 'pool';
  if (value === 'aliases' || value === 'models' || value === 'mapping') return 'aliases';
  if (value === 'policy' || value === 'security' || value === 'safety') return 'policy';
  if (value === 'iso' || value === 'isolation' || value === 'gc' || value === 'refs') return 'iso';
  return null;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface NodesModalProps {
  /** 打开时的页签（缺省：URL `?nodesTab=` → 算力池）。 */
  initialTab?: NodesTab;
}

function IsoRefsLoading() {
  return (
    <p className="np-status" role="status" aria-busy="true" data-iso-loading="true">
      正在加载隔离引用页…
    </p>
  );
}

function PolicyLoading() {
  return (
    <p className="np-status" role="status" aria-busy="true" data-policy-loading="true">
      正在加载安全策略…
    </p>
  );
}

function TabContent({ tab, onNavigate }: { tab: NodesTab; onNavigate: (tab: NodesTab) => void }) {
  if (tab === 'pool') return <ComputePoolTab onOpenPolicy={() => onNavigate('policy')} />;
  if (tab === 'aliases') return <AliasesTab />;
  if (tab === 'policy') {
    return (
      <Suspense fallback={<PolicyLoading />}>
        <PolicySettingsTab />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<IsoRefsLoading />}>
      <IsoRefsTab />
    </Suspense>
  );
}

export function NodesModal({ initialTab }: NodesModalProps) {
  const titleId = useId();
  const descId = useId();
  const baseId = useId();
  const close = useUiStore((state) => state.closeModal);
  const developerMode = useUiStore((state) => state.developerMode);
  const ready = useBootReady();
  const [tab, setTab] = useState<NodesTab>(
    // 只读取待处理的页签请求（StrictMode 下初始化函数可能执行两次）；由下方的挂载 effect 负责取走
    () => initialTab ?? useNodesNavStore.getState().request ?? parseNodesTab(readSearchParam(NODES_TAB_PARAM)) ?? 'pool',
  );
  const boxRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Record<NodesTab, HTMLButtonElement | null>>({ pool: null, aliases: null, policy: null, iso: null });

  // V1.1：模态已打开时，预检浮层 / 向导等再次请求某个页签 → 原地切换
  const navSeq = useNodesNavStore((state) => state.seq);
  useEffect(() => {
    const requested = consumeNodesTabRequest();
    if (requested !== null) setTab(requested);
  }, [navSeq]);

  // V1.1：每次打开「设备与模型」都刷新一次安全策略（策略决定本机 Claude 等工具是否可用）
  const loadPolicy = usePolicyStore((state) => state.load);
  useEffect(() => {
    if (ready) void loadPolicy({ force: true });
  }, [ready, loadPolicy]);

  const loadCli = useCliStatusStore((state) => state.load);
  const applyCli = useCliStatusStore((state) => state.applyCli);
  const applyNodes = useCliStatusStore((state) => state.applyNodes);
  const nodes = useCliStatusStore((state) => state.nodes);
  const nodesError = useCliStatusStore((state) => state.nodesError);
  const loadAliases = useAliasesStore((state) => state.load);
  const applyReloaded = useAliasesStore((state) => state.applyReloaded);

  useEffect(() => {
    if (!ready) return;
    void loadCli();
    void loadAliases();
  }, [ready, loadCli, loadAliases]);

  useIpcEvent('cli:status', (payload) => applyCli(payload), ready);
  useIpcEvent('node:status', (payload) => applyNodes(payload), ready);
  useIpcEvent('aliases:reloaded', (payload) => applyReloaded(payload), ready);

  // 还焦目标在首次渲染时记录：子组件的挂载 effect 先于本组件执行（如 `?nodesConfirm=` 展开的确认面板会先聚焦
  // 「取消」），若在 effect 里再读 activeElement 拿到的就是对话框内部元素，关闭后无法回到触发按钮
  const [restoreTarget] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );

  useEffect(() => {
    closeRef.current?.focus();
    return () => {
      if (restoreTarget && restoreTarget.isConnected) restoreTarget.focus();
    };
  }, [restoreTarget]);

  const trapTab = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!boxRef.current) return;
    const items = Array.from(boxRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (item) => !item.closest('[hidden]'),
    );
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !boxRef.current.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !boxRef.current.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Tab') {
      trapTab(event);
      return;
    }
    if (event.key !== 'Escape' || event.ctrlKey || event.metaKey || event.altKey) return;
    // 页内确认面板已消费（preventDefault）/ 输入法组合中：不关闭模态
    if (event.defaultPrevented || event.nativeEvent.defaultPrevented || event.nativeEvent.isComposing) return;
    event.preventDefault();
    close();
  };

  const selectTab = (next: NodesTab, focus: boolean): void => {
    setTab(next);
    if (focus) tabRefs.current[next]?.focus();
  };

  const tabs = visibleNodesTabs(developerMode);
  // 非开发者模式下 `?nodesTab=iso` 或开发者模式中途关闭：回落到「设备状态」
  const activeTab: NodesTab = tabs.some((spec) => spec.id === tab) ? tab : 'pool';

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: NodesTab): void => {
    const index = tabs.findIndex((spec) => spec.id === current);
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next === null) return;
    event.preventDefault();
    selectTab(tabs[next].id, true);
  };

  const summary = summarizeNodes(nodes, nodesError);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={boxRef}
        className="modal-box nodes-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-nodes-tab={activeTab}
        onKeyDown={handleKeyDown}
      >
        <div className="modal-head">
          <div>
            <h2 id={titleId}>{NODES_MODAL_TITLE}</h2>
            <p id={descId}>查看本机与远端 Mac 是否在线、每个角色使用的模型，以及本机工具的安全策略。</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-btn sm"
            aria-label="关闭设备与模型（Esc）"
            onClick={close}
          >
            <Icon icon={X} size="sm" />
          </button>
        </div>

        <div className="np-tabs" role="tablist" aria-label="设备与模型视图">
          {tabs.map((spec) => {
            const selected = spec.id === activeTab;
            return (
              <button
                key={spec.id}
                ref={(node) => {
                  tabRefs.current[spec.id] = node;
                }}
                id={`${baseId}-tab-${spec.id}`}
                type="button"
                role="tab"
                className="np-tab"
                data-tab={spec.id}
                aria-selected={selected}
                aria-controls={`${baseId}-panel-${spec.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => selectTab(spec.id, false)}
                onKeyDown={(event) => handleTabKeyDown(event, spec.id)}
              >
                {spec.label}
              </button>
            );
          })}
        </div>

        {tabs.map((spec) => (
          <div
            key={spec.id}
            id={`${baseId}-panel-${spec.id}`}
            role="tabpanel"
            className="np-panel"
            aria-labelledby={`${baseId}-tab-${spec.id}`}
            hidden={spec.id !== activeTab}
          >
            {spec.id === activeTab ? <TabContent tab={spec.id} onNavigate={(next) => selectTab(next, false)} /> : null}
          </div>
        ))}

        <div className="modal-foot">
          <span className="modal-summary">{summary.label}</span>
          <div className="modal-actions">
            <button type="button" className="btn-ink btn-sm" onClick={close}>
              完成
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
