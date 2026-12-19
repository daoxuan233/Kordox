/**
 * TopBar（FE-02 · prototype `.topbar`）：48px 应用顶栏，位于 Windows 原生标题栏之下（D-12，decorations: true）。
 *
 * 三栏网格 `minmax(0,1fr) auto minmax(0,1fr)`：中区导航始终居中，左右两区等宽并可收缩，任何宽度都不换行。
 *   左区：侧栏开关（Ctrl/⌘+B）· 品牌标识（版本号只在悬停提示中；开发者模式下另显示版本徽标）· 只读盾牌徽标
 *   中区：三态分段导航（StageNav）
 *   右区：功能模块胶囊位（M1-F05 · 'topbar.capsule'，如模型独立性胶囊）· 开发态 IPC 标识（仅 mock）·
 *         设备在线圆环（悬停看设备明细，点击打开「设备与模型」）· 审计复盘 ·
 *         开发者模式开关（低调图标，缺省关闭；开启后出现「开发者面板」入口）· 主题切换
 *
 * V1.1 M0 降噪（L0 常驻 / L1 悬停 / L2 开发者模式）：顶栏不再常驻版本号与内部代号，提示一律使用自然语言。
 */

import { Suspense, lazy } from 'react';
import { Bug, PanelLeftClose, PanelLeftOpen, ScrollText, ShieldCheck, Wrench } from 'lucide-react';
import { Icon } from '../Icon';
import { useBootReady, useShell } from '../../state/shell';
import { useNodeStatus } from '../../state/nodes';
import { modKeyLabel } from '../../state/shortcuts';
import { DEVELOPER_DRAWER_PANEL, useUiStore } from '../../state/ui';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { ensureDeveloperDrawer } from '../developer/developerDrawer';
import { preloadNodesModal } from './NodesModalSlot';
import { StageNav } from './StageNav';
import { ThemeSwitch } from './ThemeSwitch';

// M1-F05 · 'topbar.capsule' 渲染位：插槽宿主（ctx 构造、已启用模块读取、「定位到席位小节」跳转）随独立 chunk
// 按需加载，不计入入口包（M0·F07 R1 m6：入口 JS 余量）；加载失败时静默缺席，不影响顶栏其余操作
const TopbarCapsules = lazy(() => import('./TopbarCapsules'));

// 开发者面板（懒加载 chunk）注册为自定义抽屉面板；只注册轻量外壳，面板本体按需加载
ensureDeveloperDrawer();

export const SIDEBAR_TOGGLE_ID = 'sidebar-toggle';
export const SIDEBAR_ID = 'app-sidebar';

/** 只读盾牌徽标的悬停说明（自然语言，不含内部代号）。 */
export const READONLY_HINT =
  '快速直答只读：直答只回答问题，不会修改你的项目文件。';

function SidebarToggle() {
  const collapsed = useUiStore((state) => state.sidebarCollapsed);
  const toggle = useUiStore((state) => state.toggleSidebar);
  const shortcut = modKeyLabel('b');
  const label = `${collapsed ? '展开' : '收起'}左侧项目栏（${shortcut}）`;
  return (
    <button
      type="button"
      id={SIDEBAR_TOGGLE_ID}
      className="icon-btn"
      aria-label={label}
      title={label}
      aria-expanded={!collapsed}
      aria-controls={SIDEBAR_ID}
      onClick={toggle}
    >
      <Icon icon={collapsed ? PanelLeftOpen : PanelLeftClose} size="sm" />
    </button>
  );
}

function NodeStatusButton() {
  const ready = useBootReady();
  const { summary } = useNodeStatus(ready);
  const modal = useUiStore((state) => state.modal);
  const openModal = useUiStore((state) => state.openModal);
  const closeModal = useUiStore((state) => state.closeModal);
  const open = modal === 'nodes';
  const short = summary.total > 0 ? `${summary.online}/${summary.total}` : null;
  return (
    <button
      type="button"
      className="node-status-btn"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`设备与模型：${summary.label}。点击查看`}
      title={`${summary.detail}\n\n点击打开「设备与模型」`}
      data-node-tone={summary.tone}
      data-node-online={summary.online}
      data-node-total={summary.total}
      // M1-F01：NodesModal 是独立 chunk，悬停 / 聚焦即预取，点击时通常已就绪
      onPointerEnter={preloadNodesModal}
      onFocus={preloadNodesModal}
      onClick={() => (open ? closeModal() : openModal('nodes'))}
    >
      <span className={`dot ${summary.tone}${summary.tone === 'run' ? ' pulse' : ''}`} aria-hidden="true" />
      <span className="node-status-label">{short ?? summary.label}</span>
      {short && <span className="sr-only">{summary.label}</span>}
    </button>
  );
}

function DeveloperToggle() {
  const developerMode = useUiStore((state) => state.developerMode);
  const toggleDeveloperMode = useUiStore((state) => state.toggleDeveloperMode);
  const panelOpen = useUiStore((state) => state.drawer === DEVELOPER_DRAWER_PANEL);
  const toggleDrawer = useUiStore((state) => state.toggleDrawer);
  return (
    <>
      {developerMode && (
        <button
          type="button"
          className="icon-btn"
          aria-label="开发者面板"
          title="开发者面板：运行诊断、组件样例、隔离引用运维与底层数据"
          aria-expanded={panelOpen}
          data-testid="developer-panel-toggle"
          onClick={() => toggleDrawer(DEVELOPER_DRAWER_PANEL)}
        >
          <Icon icon={Bug} size="sm" />
        </button>
      )}
      <button
        type="button"
        role="switch"
        className={`icon-btn tb-dev-switch${developerMode ? ' is-on' : ''}`}
        aria-checked={developerMode}
        aria-label="开发者模式"
        title={developerMode ? '开发者模式已开启：点击关闭，隐藏诊断与底层字段' : '开发者模式（默认关闭）：显示诊断信息与底层字段'}
        data-testid="developer-mode-switch"
        onClick={toggleDeveloperMode}
      >
        <Icon icon={Wrench} size="sm" />
      </button>
    </>
  );
}

export function TopBar() {
  const { mode, boot } = useShell();
  const auditOpen = useUiStore((state) => state.drawer === 'audit');
  const toggleDrawer = useUiStore((state) => state.toggleDrawer);
  const developerMode = useUiStore((state) => state.developerMode);
  const version = boot.phase === 'ready' ? boot.info.version : '1.0.0';
  return (
    <header className="topbar" data-testid="topbar">
      <div className="tb-left">
        <SidebarToggle />
        <span className="app-mark" title={`Kordox · 版本 ${version}`}>
          <span className="mark-sq" aria-hidden="true">
            K
          </span>
          <span className="app-name">Kordox</span>
          {developerMode && <span className="ver-tag">V{version}</span>}
        </span>
        <span className="tb-mode" title={READONLY_HINT}>
          <Icon icon={ShieldCheck} size="xs" />
          <span className="sr-only">直答只读</span>
        </span>
      </div>

      <nav className="tb-center" aria-label="视图切换">
        <StageNav />
      </nav>

      <div className="tb-right">
        <ErrorBoundary name="顶栏胶囊" fallback={() => null}>
          <Suspense fallback={null}>
            <TopbarCapsules />
          </Suspense>
        </ErrorBoundary>
        {mode === 'mock' && (
          <span className="ipc-pill" title="开发调试用的模拟后端（正式版本中不存在）">
            DEV MOCK
          </span>
        )}
        <NodeStatusButton />
        <button
          type="button"
          className="icon-btn"
          title="审计复盘"
          aria-label="审计复盘"
          aria-expanded={auditOpen}
          onClick={() => toggleDrawer('audit')}
        >
          <Icon icon={ScrollText} size="sm" />
        </button>
        <DeveloperToggle />
        <ThemeSwitch />
      </div>
    </header>
  );
}
