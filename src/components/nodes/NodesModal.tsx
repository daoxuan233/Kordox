/**
 * NodesModal（FE-07 · CP §8.3 FE-07 · 定稿 §9.1 FE-07 · prototype「统一 AgentRunner 算力池与模型映射」；
 * M2-FE-06 增加第 3 个页签「隔离引用」）。
 *
 * - 页签：「设备状态」（ComputePoolTab）、「角色与席位」（FE-N2 · SeatsTab：协作方案 + 六槽位执行席位；原「模型映射」
 *   别名矩阵 AliasesTab 保留为折叠的「高级」区，只读契约不变；页签 id 仍为 'aliases'，`?nodesTab=aliases|seats|roles`
 *   都打开本页）、「安全策略」与「隔离引用」（IsoRefsTab · 远端隔离引用的盘点、回收与任务丢弃，m2-plan §4.3 N4）。
 *   role="tablist" / "tab" / "tabpanel"，←/→ 循环切换、Home / End 跳到首尾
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
 * - M1-F05 · 'nodes-modal.tab' 插槽：已注册且 `when` 为真的扩展页签追加在内置页签之后；每个扩展渲染两次——页签栏
 *   以 `part: 'label'` 渲染标题（加载中为中性骨架），内容区只对当前页签以 `part: 'panel'` 渲染。扩展 id 即页签 id，
 *   可经 openNodesTab 直接导航；激活的扩展页签被注销、所属模块卸载或 `when` 变假时回落到第一个内置页签。
 *   设备选中状态由本宿主持有，经 ctx 的 selectedDeviceId / selectDevice 与扩展页双向联动。
 */

import { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { Icon } from '../Icon';
import { useIpcEvent } from '../../ipc/events';
import { useSlot, type UiExtension } from '../../kernel/extensions';
import type { NodesModalTabContext } from '../../kernel/slotContexts';
import { useAliasesStore } from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import { useEnabledModules } from '../../state/kernelModules';
import { summarizeNodes } from '../../state/nodes';
import { consumeNodesTabRequest, useNodesNavStore } from '../../state/nodesNav';
import { usePolicyStore } from '../../state/policy';
import { useWorkspaceStore } from '../../state/projects';
import { useBootReady } from '../../state/shell';
import { useUiStore } from '../../state/ui';
import { readSearchParam } from '../../state/url';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { AliasesTab } from './AliasesTab';
import { ComputePoolTab } from './ComputePoolTab';
import { SeatsTab } from './SeatsTab';
// M1-F01：模态样式随 NodesModal chunk 加载（layout/NodesModalSlot.tsx 以 React.lazy 挂载），不再计入入口 CSS
import '../../styles/nodes.css';

/** M2-FE-06：「隔离引用」页按需加载（入口 JS 预算 ≤ 220,000 B gzip）。 */
const IsoRefsTab = lazy(() => import('./IsoRefsTab').then((mod) => ({ default: mod.IsoRefsTab })));
/** V1.1：「安全策略」页按需加载（独立 chunk，不计入入口 JS，FA-13）。 */
const PolicySettingsTab = lazy(() =>
  import('./PolicySettingsTab').then((mod) => ({ default: mod.PolicySettingsTab })),
);

/** 内置页签。 */
export type BuiltinNodesTab = 'pool' | 'aliases' | 'policy' | 'iso';

/**
 * 页签 id：内置页签 ∪ 已注册的扩展页签 id（M1-F05 · 'nodes-modal.tab' 插槽，扩展 id 即页签 id）。
 * `string & {}` 保留内置字面量的提示，同时接受任意扩展 id。
 */
export type NodesTab = BuiltinNodesTab | (string & {});

export const NODES_TAB_PARAM = 'nodesTab';

/** V1.1 M0：对话框标题统一为「设备与模型」（不随页签变化）。 */
export const NODES_MODAL_TITLE = '设备与模型';

interface TabSpec {
  id: NodesTab;
  label: string;
  /** 只在开发者模式下可见（L2 披露）。 */
  developerOnly: boolean;
  /** 扩展页签：标题与面板都经插槽按 part 渲染（label 为空串）。 */
  extension?: UiExtension<NodesModalTabContext>;
}

export const NODES_TABS: readonly TabSpec[] = [
  { id: 'pool', label: '设备状态', developerOnly: false },
  // FE-N2：「模型映射」入口升级为「角色与席位」（id 保持 'aliases'，深链与扩展导航不变）
  { id: 'aliases', label: '角色与席位', developerOnly: false },
  { id: 'policy', label: '安全策略', developerOnly: false },
  { id: 'iso', label: '隔离引用', developerOnly: true },
];

export function isBuiltinNodesTab(id: string): id is BuiltinNodesTab {
  return NODES_TABS.some((spec) => spec.id === id);
}

/**
 * 当前可见的页签：非开发者模式下隐藏「隔离引用」运维页；其后追加已注册且 `when` 为真的扩展页签
 * （`extensions` 为宿主经 useSlot 过滤后的结果；与内置页签同 id 的扩展被忽略，不能覆盖内置页签）。
 */
export function visibleNodesTabs(
  developerMode: boolean,
  extensions: readonly UiExtension<NodesModalTabContext>[] = [],
): readonly TabSpec[] {
  const builtin = developerMode ? NODES_TABS : NODES_TABS.filter((spec) => !spec.developerOnly);
  const added = extensions
    .filter((extension) => !isBuiltinNodesTab(extension.id))
    .map((extension): TabSpec => ({ id: extension.id, label: '', developerOnly: false, extension }));
  return added.length === 0 ? builtin : [...builtin, ...added];
}

export function parseNodesTab(raw: string | null | undefined): BuiltinNodesTab | null {
  const value = raw?.trim().toLowerCase();
  if (value === 'pool' || value === 'compute') return 'pool';
  if (value === 'aliases' || value === 'models' || value === 'mapping' || value === 'seats' || value === 'roles') return 'aliases';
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

/** 扩展页签标题加载中的中性骨架（不含文字）。 */
function ExtensionLabelSkeleton() {
  return (
    <span
      className="np-tab-skeleton"
      aria-hidden="true"
      data-tab-skeleton="true"
      style={{ display: 'inline-block', inlineSize: '4em' }}
    />
  );
}

function ExtensionPanelLoading() {
  return (
    <p className="np-status" role="status" aria-busy="true" data-extension-loading="true">
      正在加载…
    </p>
  );
}

/**
 * 「角色与席位」页：协作方案与六槽位执行席位在前；原「模型映射」别名矩阵（只读）折叠在「高级」区，
 * 内容始终挂载（保持既有只读契约与热加载行为），只是默认收起。
 */
function SeatsAndAliases() {
  return (
    <div className="np-aliases np-seats-page">
      <SeatsTab />
      <details className="np-advanced" data-advanced="aliases">
        <summary className="np-advanced-summary">
          <span className="np-advanced-title">高级 · 模型别名映射</span>
          <span className="np-section-sub">只读：别名快照、角色 × 别名 × 思考强度矩阵与校验问题</span>
        </summary>
        <div className="np-advanced-body">
          <AliasesTab />
        </div>
      </details>
    </div>
  );
}

function TabContent({ tab, onNavigate }: { tab: BuiltinNodesTab; onNavigate: (tab: BuiltinNodesTab) => void }) {
  if (tab === 'pool') return <ComputePoolTab onOpenPolicy={() => onNavigate('policy')} />;
  if (tab === 'aliases') return <SeatsAndAliases />;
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
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({ pool: null, aliases: null, policy: null, iso: null });
  // M1-F05：设备选中状态由宿主持有，经插槽 ctx 提供给扩展页（扩展页内选中设备时回写这里，二者始终同一份）
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const enabledModules = useEnabledModules();
  const projectId = useWorkspaceStore((state) => state.activeProjectId) ?? '';

  // V1.1：模态已打开时，预检浮层 / 向导等再次请求某个页签 → 原地切换
  const navSeq = useNodesNavStore((state) => state.seq);
  useEffect(() => {
    const requested = consumeNodesTabRequest();
    if (requested !== null) setTab(requested);
  }, [navSeq]);

  // V1.1：每次打开「设备与模型」都刷新一次安全策略（放置规则决定各工具可以在哪些设备上运行）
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
    // 隐藏页签与收起的「高级」区（<details> 未展开时其内容不可聚焦）不参与焦点循环
    const items = Array.from(boxRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
      (item) => !item.closest('[hidden]') && !item.closest('details:not([open]) > :not(summary)'),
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

  const selectTab = useCallback((next: NodesTab, focus: boolean): void => {
    setTab(next);
    if (focus) tabRefs.current[next]?.focus();
  }, []);
  const selectExtensionTab = useCallback((id: string): void => selectTab(id, false), [selectTab]);
  const selectDevice = useCallback((id: string | null): void => setSelectedDeviceId(id), []);

  // M1-F05 · 'nodes-modal.tab'：先以当前请求的页签求可见扩展（when 只依赖 enabledModules 等公共字段），
  // 再按回落后的实际页签为标题 / 面板分别构造 ctx
  const probeCtx = useMemo<NodesModalTabContext>(
    () => ({ projectId, enabledModules, part: 'label', activeTabId: tab, selectTab: selectExtensionTab, selectedDeviceId, selectDevice }),
    [projectId, enabledModules, tab, selectExtensionTab, selectedDeviceId, selectDevice],
  );
  const extensions = useSlot('nodes-modal.tab', probeCtx);
  const tabs = visibleNodesTabs(developerMode, extensions);
  // 非开发者模式下 `?nodesTab=iso`、开发者模式中途关闭、或激活的扩展页签被注销 / 所属模块卸载 / when 变假：
  // 回落到第一个内置页签「设备状态」，不抛错
  const activeTab: NodesTab = tabs.some((spec) => spec.id === tab) ? tab : 'pool';
  const labelCtx = useMemo<NodesModalTabContext>(() => ({ ...probeCtx, activeTabId: activeTab }), [probeCtx, activeTab]);
  const panelCtx = useMemo<NodesModalTabContext>(() => ({ ...labelCtx, part: 'panel' }), [labelCtx]);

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
        data-selected-device={selectedDeviceId ?? undefined}
        onKeyDown={handleKeyDown}
      >
        <div className="modal-head">
          <div>
            <h2 id={titleId}>{NODES_MODAL_TITLE}</h2>
            <p id={descId}>查看本机与远端设备是否在线、为每个角色指定执行席位，以及决定工具可以在哪些设备上运行的安全策略。</p>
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
                data-extension-tab={spec.extension ? 'true' : undefined}
                onClick={() => selectTab(spec.id, false)}
                onKeyDown={(event) => handleTabKeyDown(event, spec.id)}
              >
                {spec.extension ? (
                  <ErrorBoundary name="扩展页签" fallback={() => <span>扩展页签</span>}>
                    <Suspense fallback={<ExtensionLabelSkeleton />}>
                      <spec.extension.Component ctx={labelCtx} />
                    </Suspense>
                  </ErrorBoundary>
                ) : (
                  spec.label
                )}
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
            {spec.id !== activeTab ? null : spec.extension ? (
              <ErrorBoundary name="设备与模型 · 扩展页">
                <Suspense fallback={<ExtensionPanelLoading />}>
                  <spec.extension.Component ctx={panelCtx} />
                </Suspense>
              </ErrorBoundary>
            ) : isBuiltinNodesTab(spec.id) ? (
              <TabContent tab={spec.id} onNavigate={(next) => selectTab(next, false)} />
            ) : null}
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
