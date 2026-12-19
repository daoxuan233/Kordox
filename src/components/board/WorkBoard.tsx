/**
 * WorkBoard · 工作看板完整版（M2-FE-04 · m2-plan §3.4 / §5.4 · prototype「视图 2：工作看板」；M1 子集 FE-08 的升级）。
 *
 *   ┌ 头部：工作看板 · 截至 hh:mm:ss · 在跑 N 个会话 · 等你 N 件 ｜ 只看等你 · 时间轴 / 表格 · 刷新快照 · 打开算力池
 *   ├ CLI 状态矩阵：本机 CLI、远端传输通道与按工具汇总的远端算力池 +「绑定任务」一行
 *   ├ 图例（#el-legend）：状态条（在跑 / 等你 / 已跑完 / 排队 / 未记录）+ 6 形状 +「悬停形状看详情卡 · 无记录标「未记录」」
 *   ├ 时间轴（组卡：并发阶梯面积图 · 派发箭线 · 泳道 · 6 形状锚点）｜ 表格（计数三态）；空态 board-empty / board-no-waiting
 *   ├ 节点状态矩阵（node_status）
 *   └ 活跃 span · 当前会话（parserCaps 三态）
 *
 * - 数据：board_snapshot 只经 state/board.ts（1 s 节流 · run:span / orch:run 失效 · 视图模式与「只看等你」写 URL）；
 *   CLI / 节点读数仍来自 cliStatus store。「刷新快照」只读重读 cli_status / node_status / board_snapshot，不发起 cli_probe。
 * - 本机锁定由安全策略的放置规则逐工具判定（useLocalPlacementResolver）；远端传输按别名快照的传输配置与节点上报识别，
 *   远端算力池按工具匹配任意远端节点（remoteNodesFor），不绑定特定传输或设备。
 * - 事件检查抽屉：模块加载时 registerDrawerPanel('event', BoardEventDrawer)（FA-13：壳层不静态引用看板代码）。
 * - 缺失值一律经 `<Unrecorded>` 显示「未记录」，真实 0 照常显示 0（C-04 / C-18）；颜色只来自 token（board.css，FA-01）。
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  ChartGantt,
  Hourglass,
  Inbox,
  Info,
  Lock,
  RefreshCw,
  Server,
  Table2,
  Terminal,
  type LucideIcon,
} from 'lucide-react';
import { Icon } from '../Icon';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import { useIpcEvent } from '../../ipc/events';
import type { NodeStatus } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { BOARD_REFRESH_INTERVAL_MS, useBoardStore } from '../../state/board';
import { useChatStore } from '../../state/chat';
import { remoteNodesFor, useCliStatusStore } from '../../state/cliStatus';
import { registerDrawerPanel } from '../../state/drawerRegistry';
import { useEnabledModules } from '../../state/kernelModules';
import { useLocalPlacementResolver } from '../../state/nodes';
import { useWorkspaceStore } from '../../state/projects';
import { useBootReady } from '../../state/shell';
import { formatAbsoluteTime } from '../../state/sidebarTree';
import { useUiStore } from '../../state/ui';
import { ErrorCard } from '../common/ErrorCard';
import { Illustration } from '../common/Illustration';
import { Unrecorded, UnrecordedCount } from '../common/Unrecorded';
import { CHANNEL_LABEL } from '../chat/orchMeta';
import { BoardEventDrawer } from './BoardEventDrawer';
import { BoardHoverCard } from './BoardHoverCard';
import { BoardTable } from './BoardTable';
import { GroupCard } from './BoardTimeline';
import { EventGlyph } from './EventGlyph';
import { EVENT_DRAWER_PANEL, hideEventCard } from './boardEvents';
import { openSessionInChat } from './boardNav';
import { companionPresence, listInbox, type InboxCard, type InboxPage } from './inboxApi';
import {
  NOT_APPLICABLE,
  SPAN_STATE_LABEL,
  TONE_BADGE,
  TONE_DOT,
  buildActiveSpanRows,
  buildCliCards,
  buildNodeRows,
  computeActiveSpanStats,
  spanDotClass,
  type ActiveSpanRow,
  type CliCardKind,
  type CliCardModel,
  type NodeMatrixRow,
} from './boardModel';
import {
  SHAPE_META,
  SHAPE_ORDER,
  buildCliBindings,
  buildGroupView,
  buildTableRows,
  formatClock,
  visibleGroups,
  type CliBinding,
} from './timelineModel';
// M1-F01：看板样式随 WorkBoard chunk 加载，不再计入入口 CSS（MainStage 模块求值时即后台预取本 chunk 连同 board.css）。
// 顶栏「等你 N」徽标（.nav-count）属于入口外壳 StageNav，其样式已归位到入口 layout.css（M1-F01 R1 m1），不依赖本 chunk。
import '../../styles/board.css';

// 事件检查抽屉：随 WorkBoard chunk 注册到抽屉注册表（DrawerSlot 按注册表渲染）
registerDrawerPanel(EVENT_DRAWER_PANEL, BoardEventDrawer);

export interface WorkBoardProps {
  /** 「返回对话工作台」；缺省切回 chat 视图。 */
  onBackToChat?: () => void;
  /** 「打开算力池」；缺省打开 NodesModal（算力池页）。 */
  onOpenNodes?: () => void;
}

const KIND_ICON: Readonly<Record<CliCardKind, LucideIcon>> = {
  local: Terminal,
  locked: Lock,
  transport: Server,
  remote: Server,
};

/** 本机节点上被安全策略禁止的 agent 的说明：列出可承载它的远端设备（任意远端传输）。 */
function lockedAgentTitle(agent: string, nodes: readonly NodeStatus[] | null): string {
  const hosts = remoteNodesFor(nodes, agent).map((node) => node.id);
  const base = `当前安全策略不允许在本机运行 ${agent}`;
  return hosts.length > 0 ? `${base}：可经远端设备 ${hosts.join(' / ')} 运行` : `${base}；可在「设备与模型 → 安全策略」中调整`;
}

const BAR_LEGEND: ReadonlyArray<{ cls: string; label: string }> = [
  { cls: 'run', label: '在跑' },
  { cls: 'wait', label: '等你' },
  { cls: 'done', label: '已跑完' },
  { cls: 'queue', label: '排队' },
  { cls: 'unknown', label: '未记录' },
];

/** 只读刷新看板快照；IPC 不可用（测试桩缺命令、启动未就绪）时保持现状，不抛到渲染层或遗留后台定时器。 */
function refreshBoardSnapshot(): void {
  if (typeof ipc.boardSnapshot !== 'function') return;
  try {
    void useBoardStore
      .getState()
      .refreshSnapshot()
      .catch(() => undefined);
  } catch {
    // 同步抛错（命令未实现）：snapshot 保持 null，界面显示「未记录 / 读取中」
  }
}

function ProbeTime({ value }: { value: number | null }) {
  return (
    <Unrecorded value={value} reason="后端尚未记录探活时间" variant="dash">
      {value === null ? null : formatAbsoluteTime(value)}
    </Unrecorded>
  );
}

/* ───────────────────────── 读数胶囊 ───────────────────────── */

function StatPill({ label, value, tone }: { label: string; value: number | null; tone: 'run' | 'warn' | '' }) {
  const lit = value !== null && value > 0 ? tone : '';
  return (
    <span className={`pill-badge wb-stat ${lit}`.trim()} data-stat={label}>
      {label}
      <strong className="wb-stat-num">
        <Unrecorded value={value} reason="会话列表尚未读取" variant="dash" />
      </strong>
    </span>
  );
}

function SnapshotPill({
  stat,
  prefix,
  unit,
  value,
  tone,
}: {
  stat: string;
  prefix: string;
  unit: string;
  value: number | null;
  tone: 'run' | 'warn';
}) {
  const lit = value !== null && value > 0 ? tone : '';
  return (
    <span className={`pill-badge wb-stat ${lit}`.trim()} data-stat={stat}>
      {prefix}
      <strong className="wb-stat-num">
        <Unrecorded value={value} reason="看板快照尚未读取" variant="dash" />
      </strong>
      {unit}
    </span>
  );
}

/* ───────────────────────── CLI 状态矩阵 ───────────────────────── */

type BindingState =
  | { kind: 'unknown'; reason: string }
  | { kind: 'none' }
  | { kind: 'bound'; binding: CliBinding };

function BindingRow({ state }: { state: BindingState }) {
  return (
    <div className="wb-bind" data-bind={state.kind}>
      <span className="wb-reading-k">绑定任务</span>
      {state.kind === 'unknown' ? (
        <Unrecorded value={null} reason={state.reason} variant="dash" />
      ) : state.kind === 'none' ? (
        <span className="wb-muted">当前无活跃任务</span>
      ) : (
        <button
          type="button"
          className="wb-bind-btn"
          onClick={() => openSessionInChat(state.binding.sessionId)}
          title={`${state.binding.title} · ${state.binding.stage}（点击进入该会话）`}
        >
          <span className={`dot ${spanDotClass(state.binding.state)}`} aria-hidden="true" />
          <span className="wb-ellipsis">
            {state.binding.title} · {state.binding.stage}
          </span>
        </button>
      )}
    </div>
  );
}

function CliCard({ card, binding }: { card: CliCardModel; binding: BindingState | null }) {
  const locked = card.kind === 'locked';
  return (
    <li
      className={`cli-card wb-cli-card is-${card.kind}`}
      data-cli={card.key}
      data-tone={card.tone}
      data-locked={locked ? 'true' : undefined}
    >
      <div className="cli-card-top">
        <span className="cli-idx">{card.index}</span>
        <span className={`pill-badge ${TONE_BADGE[card.tone]}`.trim()}>
          {locked && <Icon icon={Lock} size="xs" />}
          {card.stateLabel}
        </span>
      </div>
      <div className="cli-card-name">
        <span className={`dot ${TONE_DOT[card.tone]}`} aria-hidden="true" />
        <Icon icon={KIND_ICON[card.kind]} size="xs" className="wb-kind-ico" />
        <span className="wb-ellipsis">{card.name}</span>
      </div>
      <div className="cli-card-model" title={card.sub}>
        {card.sub}
      </div>
      <div className="wb-reading">
        <span className="wb-reading-k">{card.readingLabel}</span>
        <span className="wb-reading-v" title={card.reading ?? undefined}>
          <Unrecorded value={card.reading} variant="dash" />
        </span>
      </div>
      {card.note && (
        <p className="wb-card-note" title={card.note}>
          {card.note}
        </p>
      )}
      {/* 本机禁用的 CLI 卡片没有任何绑定 / 跳转入口 */}
      {!locked && binding !== null && <BindingRow state={binding} />}
      <dl className="cli-card-foot wb-card-foot">
        <div>
          <dt>活跃 span</dt>
          <dd>
            {card.running === NOT_APPLICABLE ? (
              <span className="wb-na" title="本机已禁用：不计入运行中的任务">
                不适用
              </span>
            ) : (
              <Unrecorded value={card.running} variant="dash" />
            )}
          </dd>
        </div>
        <div>
          <dt>最近探活</dt>
          <dd>
            {card.lastProbeAt === NOT_APPLICABLE ? (
              <span className="wb-na" title="本机已禁用：不检测、不调用">
                不探测
              </span>
            ) : (
              <ProbeTime value={card.lastProbeAt} />
            )}
          </dd>
        </div>
      </dl>
    </li>
  );
}

/* ───────────────────────── 节点状态矩阵 ───────────────────────── */

function NodeRowView({ row, nodes }: { row: NodeMatrixRow; nodes: readonly NodeStatus[] | null }) {
  return (
    <tr data-node={row.id} className={row.enabled ? undefined : 'is-disabled'}>
      <th scope="row" data-label="节点">
        <span className="wb-node-name">{row.display}</span>
        <span className="wb-node-id">{row.id}</span>
        {row.detail && (
          <span className="wb-node-detail" title={row.detail}>
            {row.detail}
          </span>
        )}
      </th>
      <td data-label="启用态">
        <span className={`pill-badge ${row.enabled ? 'ok' : ''}`.trim()}>{row.enabled ? '已启用' : '未启用'}</span>
      </td>
      <td data-label="在线状态">
        <span className="wb-online" data-online={row.onlineTone}>
          <span className={`dot ${row.onlineTone}`} aria-hidden="true" />
          {row.onlineTone === 'idle' ? <Unrecorded value={null} reason="还没有检测过这个节点" variant="dash" /> : row.onlineLabel}
        </span>
      </td>
      <td data-label="支持 Agent">
        {row.agents.length === 0 ? (
          <span className="wb-muted">无</span>
        ) : (
          <span className="wb-chips" role="list" aria-label={`${row.id} 支持的 Agent`}>
            {row.agents.map((agent) => (
              <code
                key={agent.id}
                role="listitem"
                className={agent.locked ? 'wb-chip is-locked' : 'wb-chip'}
                title={agent.locked ? lockedAgentTitle(agent.id, nodes) : undefined}
              >
                {agent.locked && <Icon icon={Lock} size="xs" />}
                {agent.id}
              </code>
            ))}
          </span>
        )}
      </td>
      <td data-label="传输 runner">
        <code className="wb-chip">{row.runner}</code>
        <span className="wb-node-id">{row.runnerSub}</span>
      </td>
      <td data-label="活跃 span" className="wb-num">
        {row.running}
      </td>
      <td data-label="最近探活" className="wb-mono">
        <ProbeTime value={row.lastProbeAt} />
      </td>
    </tr>
  );
}

/* ───────────────────────── 当前会话活跃 span ───────────────────────── */

function ActiveSpanTable({ rows }: { rows: ActiveSpanRow[] }) {
  return (
    <div className="wb-table-wrap">
      <table className="wb-table wb-span-table" aria-label="当前会话活跃 span">
        <thead>
          <tr>
            <th scope="col">span</th>
            <th scope="col">节点 · runner</th>
            <th scope="col">状态</th>
            <th scope="col">原始行</th>
            <th scope="col">文件</th>
            <th scope="col">MCP</th>
            <th scope="col">Skill</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ span, lines, file, mcp, skill }) => (
            <tr key={span.id} data-span={span.id} data-state={span.state}>
              <th scope="row" data-label="span">
                <span className="wb-node-name">
                  {span.role} · {span.modelAlias} · {span.effort}
                </span>
                <span className="wb-node-id">{span.executable}</span>
              </th>
              <td data-label="节点 · runner" className="wb-mono">
                {span.execNode} · {span.runner}
              </td>
              <td data-label="状态">
                <span className="wb-online">
                  <span className={`dot ${spanDotClass(span.state)}`} aria-hidden="true" />
                  {SPAN_STATE_LABEL[span.state]}
                </span>
              </td>
              <td data-label="原始行" className="wb-num">
                {lines}
              </td>
              <td data-label="文件" className="wb-num">
                <UnrecordedCount value={file} caps={span.parserCaps} cap="file" variant="dash" />
              </td>
              <td data-label="MCP" className="wb-num">
                <UnrecordedCount value={mcp} caps={span.parserCaps} cap="mcp" variant="dash" />
              </td>
              <td data-label="Skill" className="wb-num">
                <UnrecordedCount value={skill} caps={span.parserCaps} cap="skill" variant="dash" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ───────────────────────── 图例 ───────────────────────── */

/** 图例说明（悬停图标查看）。 */
export const LEGEND_NOTE = '悬停形状看详情卡 · 缺失的数据显示为「—」（尚未记录）';

/** V1.1 M0：图例收敛为图标，文字说明放在悬停提示里（读屏仍可读到隐藏文字）。 */
function BoardLegend() {
  return (
    <div className="legend-bar is-compact" id="el-legend" role="group" aria-label="工作看板图例">
      <div className="leg-group" role="list" aria-label="状态条">
        {BAR_LEGEND.map((item) => (
          <span key={item.cls} className="leg-item" role="listitem" data-bar={item.cls} title={item.label}>
            <span className={`leg-bar ${item.cls}`} aria-hidden="true" />
            <span className="sr-only">{item.label}</span>
          </span>
        ))}
        <span className="leg-item" role="listitem" title="本机已禁用（只在远端运行）">
          <Icon icon={Lock} size="xs" className="wb-lock-ico" />
          <span className="sr-only">本机已禁用</span>
        </span>
      </div>
      <span className="leg-sep" aria-hidden="true" />
      <div className="leg-group" role="list" aria-label="事件形状">
        {SHAPE_ORDER.map((shape) => (
          <span
            key={shape}
            className={`leg-item leg-shape ev-${shape}`}
            role="listitem"
            data-shape={shape}
            title={SHAPE_META[shape].label}
          >
            <EventGlyph shape={shape} />
            <span className="leg-shape-label sr-only">{SHAPE_META[shape].label}</span>
          </span>
        ))}
      </div>
      <span className="leg-sep" aria-hidden="true" />
      <span className="leg-note" title={LEGEND_NOTE}>
        <Icon icon={Info} size="xs" />
        <span className="sr-only">{LEGEND_NOTE}</span>
      </span>
    </div>
  );
}

/* ───────────────────────── 空态（M2-FE-06：IMG-01 插画挂在 .wb-illus-slot 内） ─────────────────────────
 * board-empty：时间轴没有任何组（显示宽同 chat-empty，≤ 320px）；board-no-waiting：「只看等你」结果为空（≤ 240px）。
 * 插画只经 <Illustration>（img + alt="" + role="presentation"）加载，文案在下方 HTML 中。 */

type EmptyScene = 'board-empty' | 'board-no-waiting';

function BoardEmpty({
  scene,
  onBack,
  onOpenNodes,
  onShowAll,
}: {
  scene: EmptyScene;
  onBack: () => void;
  onOpenNodes: () => void;
  onShowAll: () => void;
}) {
  const titleId = useId();
  const waiting = scene === 'board-no-waiting';
  return (
    <div className="board-empty wb-empty-state" data-scene={scene} role="group" aria-labelledby={titleId}>
      <span className="wb-illus-slot" data-illustration={scene} aria-hidden="true">
        <Illustration scene={scene} className="wb-illus" />
      </span>
      <h3 id={titleId}>{waiting ? '没有等你处理的事项' : '还没有可展示的协作记录'}</h3>
      <p>
        {waiting
          ? '「只看等你」已过滤掉正常推进中的会话：当前没有待拍板的决策卡，也没有等你回答的 span。'
          : '向中控下达需求后，这里按调度与运行记录绘制并发阶梯、派发箭线与泳道；没有记录时不绘制任何推测数据。'}
      </p>
      <div className="wb-timeline-actions">
        {waiting ? (
          <button type="button" className="btn-subtle btn-sm" onClick={onShowAll}>
            显示全部会话
          </button>
        ) : (
          <>
            <button type="button" className="btn-subtle btn-sm" onClick={onBack}>
              <Icon icon={ArrowLeft} size="xs" />
              返回对话工作台
            </button>
            <button type="button" className="btn-subtle btn-sm" aria-haspopup="dialog" onClick={onOpenNodes}>
              <Icon icon={RefreshCw} size="xs" />
              打开设备与模型体检
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── 「等你处理」统一收件箱（C-49） ─────────────────────────
 * 运行期 enabledModules 含手机远程模块时才读取（不以静态命令表判定）；网关关闭且没有任何已配对设备时隐藏，网关关闭但
 * 仍有已配对设备时照常显示。后端明确返回「功能未启用」（NOT_IMPLEMENTED：未编译手机远程模块）时降级隐藏；其余错误或
 * 计数字段缺失 / 非法时显示紧凑错误卡，绝不按 0 处理。经既有事件 orch:run / companion:status 失效刷新，至少间隔 1 s。 */

type InboxGroupKey = 'decide' | 'merge' | 'pc_only' | 'other';

const INBOX_GROUPS: ReadonlyArray<{ key: InboxGroupKey; label: string; hint: string }> = [
  { key: 'decide', label: '待决策', hint: '有待拍板的决策卡' },
  { key: 'merge', label: '待合入', hint: '沙箱产出已就绪，等待审阅合入' },
  { key: 'pc_only', label: '需回本机', hint: '只能在这台电脑上处理，含须在电脑上审批的事项' },
  { key: 'other', label: '通用确认', hint: '其余需要你确认的事项' },
];

function inboxGroup(card: InboxCard): InboxGroupKey {
  if (card.externalApprovalOnly || card.segment === 'pc_only') return 'pc_only';
  return card.segment === 'decide' || card.segment === 'merge' ? card.segment : 'other';
}

/** 来源徽章：服务端 origin_json.channel 投影；字段缺失或渠道未登记时不渲染。 */
function inboxSource(card: InboxCard): string | null {
  const origin = (card as InboxCard & { readonly origin?: unknown }).origin;
  const channel = typeof origin === 'object' && origin !== null ? (origin as { readonly channel?: unknown }).channel : undefined;
  return typeof channel === 'string' && Object.hasOwn(CHANNEL_LABEL, channel) ? CHANNEL_LABEL[channel] : null;
}

type InboxState =
  | { phase: 'idle' }
  | { phase: 'hidden' }
  | { phase: 'error'; error: AppError }
  | { phase: 'ready'; page: InboxPage };

function WaitingInbox({ ready }: { ready: boolean }) {
  const titleId = useId();
  const modules = useEnabledModules();
  const active = ready && modules.includes('companion');
  const [state, setState] = useState<InboxState>({ phase: 'idle' });
  const token = useRef(0);
  const lastLoad = useRef(-Infinity);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async (): Promise<void> => {
    token.current += 1;
    const mine = token.current;
    lastLoad.current = Date.now();
    try {
      const presence = await companionPresence();
      if (mine !== token.current) return;
      if (!presence.gatewayEnabled && presence.pairedDeviceCount === 0) {
        setState({ phase: 'hidden' });
        return;
      }
      const page = await listInbox('all');
      if (mine === token.current) setState({ phase: 'ready', page });
    } catch (error) {
      if (mine !== token.current) return;
      const failure = toAppError(error);
      setState(failure.is('NOT_IMPLEMENTED') ? { phase: 'hidden' } : { phase: 'error', error: failure });
    }
  }, []);

  /** 事件失效刷新：与看板快照同口径，两次读取至少间隔 1 s，期间的多次事件合并为一次。 */
  const schedule = useCallback((): void => {
    if (timer.current !== null) return;
    const delay = Math.max(0, lastLoad.current + BOARD_REFRESH_INTERVAL_MS - Date.now());
    timer.current = setTimeout(() => {
      timer.current = null;
      void load();
    }, delay);
  }, [load]);

  useEffect(() => {
    if (!active) return undefined;
    void load();
    return () => {
      token.current += 1;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [active, load]);
  useIpcEvent('orch:run', () => schedule(), active);
  useIpcEvent('companion:status', () => schedule(), active);

  if (!active || state.phase === 'idle' || state.phase === 'hidden') return null;
  const head = (
    <h2 id={titleId}>
      <Icon icon={Inbox} size="xs" />
      等你处理
      <span className="wb-section-sub">手机与电脑共用同一份待办：决策、合入、只能在本机处理的事项与其余确认</span>
    </h2>
  );
  if (state.phase === 'error') {
    return (
      <section className="wb-section" aria-labelledby={titleId} data-section="inbox">
        <div className="wb-section-head">{head}</div>
        <ErrorCard error={state.error} where="工作看板 · 等你处理" onRetry={() => void load()} retryMode="always" compact />
      </section>
    );
  }
  const { cards, nextCursor } = state.page;
  const groups = INBOX_GROUPS.map((group) => ({ ...group, cards: cards.filter((card) => inboxGroup(card) === group.key) }));
  return (
    <section className="wb-section" aria-labelledby={titleId} data-section="inbox">
      <div className="wb-section-head">
        {head}
        <span className="wb-stats" role="group" aria-label="等你处理分组计数">
          {groups.map((group) => (
            <span
              key={group.key}
              className={`pill-badge wb-stat${group.cards.length > 0 ? ' warn' : ''}`}
              data-inbox-count={group.key}
              title={group.hint}
            >
              {group.label}
              <strong className="wb-stat-num">{group.cards.length}</strong>
            </span>
          ))}
        </span>
      </div>
      <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
        {groups.map((group) => (
          <div key={group.key} role="group" aria-label={group.label} data-inbox-group={group.key}>
            <span className="wb-reading-k">{group.label}</span>
            {group.cards.length === 0 ? (
              <p className="wb-muted">暂无</p>
            ) : (
              <ul className="wb-chips" aria-label={`${group.label}事项`}>
                {group.cards.map((card) => {
                  const source = inboxSource(card);
                  return (
                    <li key={card.runId} data-run={card.runId}>
                      <code className="wb-chip" title={card.runId}>
                        {card.runId}
                      </code>
                      {source && (
                        <span className="pill-badge" data-inbox-source="">
                          {`来自${source}`}
                        </span>
                      )}
                      {card.externalApprovalOnly && <span className="pill-badge warn">须在电脑上审批</span>}
                      {card.queuedBehind > 0 && (
                        <span className="wb-muted" data-inbox-queued="">
                          {`另有 ${card.queuedBehind} 项排队`}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ))}
      </div>
      {nextCursor !== null && <p className="wb-muted">只显示最近的 100 项。</p>}
    </section>
  );
}

/* ───────────────────────── 看板 ───────────────────────── */

export function WorkBoard({ onBackToChat, onOpenNodes }: WorkBoardProps) {
  const ready = useBootReady();
  const cli = useCliStatusStore((state) => state.cli);
  const nodes = useCliStatusStore((state) => state.nodes);
  const cliError = useCliStatusStore((state) => state.cliError);
  const nodesError = useCliStatusStore((state) => state.nodesError);
  const loadStatus = useCliStatusStore((state) => state.status);
  const load = useCliStatusStore((state) => state.load);
  const applyCli = useCliStatusStore((state) => state.applyCli);
  const applyNodes = useCliStatusStore((state) => state.applyNodes);
  const sessionsStatus = useWorkspaceStore((state) => state.sessionsStatus);
  const sessions = useWorkspaceStore((state) => state.sessions);
  const projects = useWorkspaceStore((state) => state.projects);
  const activeSessionId = useWorkspaceStore((state) => state.activeSessionId);
  const chatSessionId = useChatStore((state) => state.sessionId);
  const turns = useChatStore((state) => state.turns);
  const live = useChatStore((state) => state.live);
  const setView = useUiStore((state) => state.setView);
  const openModal = useUiStore((state) => state.openModal);
  const snapshot = useBoardStore((state) => state.snapshot);
  const boardError = useBoardStore((state) => state.error);
  const boardLoading = useBoardStore((state) => state.loading);
  const onlyWaiting = useBoardStore((state) => state.onlyWaiting);
  const viewMode = useBoardStore((state) => state.viewMode);
  const setOnlyWaiting = useBoardStore((state) => state.setOnlyWaiting);
  const setViewMode = useBoardStore((state) => state.setViewMode);

  const cliTitleId = useId();
  const nodeTitleId = useId();
  const spanTitleId = useId();
  const boardTitleId = useId();
  // 本机锁定按安全策略的放置规则逐工具判定（策略未就绪时只看后端状态）；远端传输配置取自别名快照（未读取时按节点上报识别）
  const localAccess = useLocalPlacementResolver();
  const runners = useAliasesStore((state) => state.snapshot?.runners ?? null);

  // boot 序列已读取一次（幂等）；侧栏不可用时看板自己兜底读取并订阅整表替换事件
  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);
  // 看板快照：进入看板即读一次（store 内 1 s 节流；之后由 run:span / orch:run 失效刷新）
  useEffect(() => {
    if (ready) refreshBoardSnapshot();
  }, [ready]);
  // 离开看板时收起悬停详卡（portal 在 body 上）
  useEffect(() => () => void hideEventCard(), []);
  useIpcEvent('cli:status', (payload) => applyCli(payload), ready);
  useIpcEvent('node:status', (payload) => applyNodes(payload), ready);

  const back = onBackToChat ?? (() => setView('chat'));
  const openNodes = onOpenNodes ?? (() => openModal('nodes'));
  const refreshing = loadStatus === 'loading';
  const refreshAll = (): void => {
    void load({ force: true });
    refreshBoardSnapshot();
  };

  const cards = useMemo(
    () => buildCliCards(cli, nodes, { cli: cliError, nodes: nodesError }, localAccess, runners),
    [cli, nodes, cliError, nodesError, localAccess, runners],
  );
  const nodeRows = useMemo(
    () => (nodes === null ? [] : buildNodeRows(nodes, localAccess)),
    [nodes, localAccess],
  );
  const stats = useMemo(
    () => computeActiveSpanStats(sessionsStatus === 'ready' ? sessions : null, cli, nodes, localAccess, runners),
    [sessionsStatus, sessions, cli, nodes, localAccess, runners],
  );
  const sessionOpen = activeSessionId !== null && chatSessionId === activeSessionId;
  const spanRows = useMemo(
    () => (sessionOpen ? buildActiveSpanRows(turns, live) : []),
    [sessionOpen, turns, live],
  );

  const projectNames = useMemo(() => new Map(projects.map((p) => [p.id, p.name] as const)), [projects]);
  const projectName = useCallback((id: string) => projectNames.get(id) ?? id, [projectNames]);

  const visible = useMemo(() => (snapshot === null ? [] : visibleGroups(snapshot.groups, onlyWaiting)), [snapshot, onlyWaiting]);
  const groupViews = useMemo(
    () => (viewMode === 'timeline' && snapshot !== null ? visible.map((g) => buildGroupView(g, snapshot.generatedAt)) : []),
    [viewMode, visible, snapshot],
  );
  const tableRows = useMemo(() => (viewMode === 'table' ? buildTableRows(visible) : []), [viewMode, visible]);
  const bindings = useMemo(() => buildCliBindings(snapshot === null ? null : snapshot.groups), [snapshot]);

  const bindingFor = (card: CliCardModel): BindingState | null => {
    if (card.kind === 'locked') return null;
    if (bindings === null) return { kind: 'unknown', reason: '看板快照尚未读取' };
    const found = bindings.get(card.key);
    if (found) return { kind: 'bound', binding: found };
    return onlyWaiting ? { kind: 'unknown', reason: '「只看等你」快照只含等你的组，其余绑定未读取' } : { kind: 'none' };
  };

  let boardBody: ReactNode;
  if (snapshot === null) {
    boardBody =
      boardError !== null ? (
        <ErrorCard
          error={boardError}
          where="工作看板 · board_snapshot"
          onRetry={refreshBoardSnapshot}
          retryMode="always"
          compact
        />
      ) : (
        <p className="wb-empty" data-scene="board-loading">
          {ready ? '正在读取看板快照…' : '等待后端就绪后读取看板快照…'}
        </p>
      );
  } else if (visible.length === 0) {
    boardBody = (
      <BoardEmpty
        scene={onlyWaiting ? 'board-no-waiting' : 'board-empty'}
        onBack={back}
        onOpenNodes={openNodes}
        onShowAll={() => setOnlyWaiting(false)}
      />
    );
  } else if (viewMode === 'table') {
    boardBody = <BoardTable rows={tableRows} projectName={projectName} />;
  } else {
    boardBody = (
      <div className="wb-timeline-host">
        {groupViews.map((view) => (
          <GroupCard key={view.key} view={view} projectName={projectName(view.group.projectId)} />
        ))}
      </div>
    );
  }

  return (
    <div className="stage stage-board">
      <div className="board-scroll">
        <div className="board-inner reveal" data-board="m2">
          {/* ── 头部 ── */}
          <div className="board-head">
            <div className="board-head-text">
              <div className="board-title-row">
                <h1>工作看板</h1>
                <span className="wb-asof" data-stat="as-of">
                  截至{' '}
                  {snapshot === null ? (
                    <Unrecorded value={null} reason="看板快照尚未读取" variant="dash" />
                  ) : (
                    <time
                      dateTime={Number.isFinite(snapshot.generatedAt) ? new Date(snapshot.generatedAt).toISOString() : undefined}
                    >
                      {formatClock(snapshot.generatedAt)}
                    </time>
                  )}
                </span>
                <span className="wb-stats" role="group" aria-label="看板快照读数">
                  <SnapshotPill
                    stat="running-sessions"
                    prefix="在跑"
                    unit="个会话"
                    value={snapshot === null ? null : snapshot.runningSessions}
                    tone="run"
                  />
                  <SnapshotPill
                    stat="waiting"
                    prefix="等你"
                    unit="件"
                    value={snapshot === null ? null : snapshot.waitingCount}
                    tone="warn"
                  />
                </span>
              </div>
              <p className="board-sub">
                各会话的并发情况、任务派发与时间线；缺失的数据显示为「—」（悬停可查看说明），真实的 0 照常显示 0。
              </p>
            </div>
            <div className="board-controls">
              <button
                type="button"
                className={`btn-subtle btn-sm wb-toggle${onlyWaiting ? ' is-on' : ''}`}
                aria-pressed={onlyWaiting}
                onClick={() => setOnlyWaiting(!onlyWaiting)}
                title="只显示有待拍板决策卡或等你回答的会话"
              >
                <Icon icon={Hourglass} size="xs" />
                只看等你
              </button>
              <div className="wb-seg" role="group" aria-label="看板视图">
                <button
                  type="button"
                  className="wb-seg-btn"
                  aria-pressed={viewMode === 'timeline'}
                  onClick={() => setViewMode('timeline')}
                >
                  <Icon icon={ChartGantt} size="xs" />
                  时间轴
                </button>
                <button
                  type="button"
                  className="wb-seg-btn"
                  aria-pressed={viewMode === 'table'}
                  onClick={() => setViewMode('table')}
                >
                  <Icon icon={Table2} size="xs" />
                  表格
                </button>
              </div>
              <button
                type="button"
                className="btn-subtle btn-sm"
                onClick={refreshAll}
                disabled={refreshing}
                title="重新读取最新状态（只读，不会发起检测或调用模型）"
              >
                <Icon icon={RefreshCw} size="xs" />
                {refreshing || boardLoading ? '刷新中…' : '刷新快照'}
              </button>
              <button type="button" className="btn-subtle btn-sm" aria-haspopup="dialog" onClick={openNodes}>
                <Icon icon={Server} size="xs" />
                打开设备与模型
              </button>
            </div>
          </div>

          {/* ── 等你处理（手机远程模块在位时的统一收件箱） ── */}
          <WaitingInbox ready={ready} />

          {/* ── CLI 状态矩阵 ── */}
          <section className="wb-section" aria-labelledby={cliTitleId}>
            <div className="wb-section-head">
              <h2 id={cliTitleId}>
                <Icon icon={Terminal} size="xs" />
                CLI 状态矩阵
                <span className="wb-section-sub">本机工具、远端传输与远端设备的实时状态，以及各自正在处理的任务</span>
              </h2>
              <span className="wb-section-tools">
                <span className="wb-stats" role="group" aria-label="活跃 span 读数">
                  <StatPill label="活跃 span" value={stats.sessionSpans} tone="run" />
                  <StatPill label="在跑会话" value={stats.runningSessions} tone="run" />
                  <StatPill label="等你回答" value={stats.waitingSessions} tone="warn" />
                </span>
                <span className="wb-section-meta" data-stat="executor-spans">
                  活跃 span · 本机 <Unrecorded value={stats.localSpans} reason="本机工具状态尚未读取" variant="dash" /> · 远端{' '}
                  <Unrecorded value={stats.remoteSpans} reason="远端节点状态尚未读取" variant="dash" />
                </span>
              </span>
            </div>
            {cliError && cli === null && (
              <ErrorCard
                error={cliError}
                where="工作看板 · 工具状态"
                onRetry={() => void load({ force: true })}
                retryMode="always"
                compact
              />
            )}
            <ul className="cli-matrix wb-cli-matrix" aria-label="CLI 状态读数">
              {cards.map((card) => (
                <CliCard key={card.key} card={card} binding={bindingFor(card)} />
              ))}
            </ul>
          </section>

          {/* ── 图例 ── */}
          <BoardLegend />

          {/* ── 时间轴 / 表格 ── */}
          <section
            className="wb-section wb-board-view"
            aria-labelledby={boardTitleId}
            aria-busy={boardLoading || undefined}
            data-view-mode={viewMode}
            data-only-waiting={onlyWaiting ? 'true' : undefined}
          >
            <div className="wb-section-head">
              <h2 id={boardTitleId}>
                <Icon icon={viewMode === 'timeline' ? ChartGantt : Table2} size="xs" />
                {viewMode === 'timeline' ? '多轮协作时间轴' : '会话任务表格'}
                <span className="wb-section-sub">
                  {viewMode === 'timeline'
                    ? '并发阶梯 · 派发箭线 · 泳道 · 6 形状事件'
                    : '计数三态：未记录 / 0 / 真实计数'}
                </span>
              </h2>
              {snapshot !== null && (
                <span className="wb-section-meta" data-stat="groups">
                  {visible.length} 组{onlyWaiting ? ' · 只看等你' : ''}
                  {snapshot.truncatedGroups > 0 ? ` · 另有 ${snapshot.truncatedGroups} 组未显示（最多 20 组）` : ''}
                </span>
              )}
            </div>
            {snapshot !== null && boardError !== null && (
              <p className="wb-stale" role="status">
                快照刷新失败（{boardError.code}），显示的是 {formatClock(snapshot.generatedAt)} 的上一次快照。
              </p>
            )}
            {boardBody}
          </section>

          {/* ── 节点状态矩阵 ── */}
          <section className="wb-section" aria-labelledby={nodeTitleId}>
            <div className="wb-section-head">
              <h2 id={nodeTitleId}>
                <Icon icon={Server} size="xs" />
                节点状态矩阵
                <span className="wb-section-sub">本机与远端设备的在线情况；未检测过的显示「—」</span>
              </h2>
            </div>
            {nodesError && nodes === null && (
              <ErrorCard
                error={nodesError}
                where="工作看板 · 设备状态"
                onRetry={() => void load({ force: true })}
                retryMode="always"
                compact
              />
            )}
            {nodes === null ? (
              !nodesError && <p className="wb-empty">正在读取设备状态…</p>
            ) : nodeRows.length === 0 ? (
              <p className="wb-empty">未配置任何算力节点</p>
            ) : (
              <div className="wb-table-wrap">
                <table className="wb-table wb-node-table" aria-label="设备状态矩阵">
                  <thead>
                    <tr>
                      <th scope="col">节点</th>
                      <th scope="col">启用态</th>
                      <th scope="col">在线状态</th>
                      <th scope="col">支持 Agent</th>
                      <th scope="col">传输 runner</th>
                      <th scope="col">活跃 span</th>
                      <th scope="col">最近探活</th>
                    </tr>
                  </thead>
                  <tbody>
                    {nodeRows.map((row) => (
                      <NodeRowView key={row.id} row={row} nodes={nodes} />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* ── 当前会话活跃 span ── */}
          <section className="wb-section" aria-labelledby={spanTitleId}>
            <div className="wb-section-head">
              <h2 id={spanTitleId}>
                活跃 span · 当前会话
                <span className="wb-section-sub">当前会话里正在运行或等你回答的任务；无法统计的计数显示「—」</span>
              </h2>
            </div>
            {!sessionOpen ? (
              <p className="wb-empty">未打开会话：活跃 span 明细取自对话工作台当前会话；全局计数见 CLI 状态矩阵读数。</p>
            ) : spanRows.length === 0 ? (
              <p className="wb-empty">当前会话没有活跃 span（排队 / 在跑 / 等你回答）。</p>
            ) : (
              <ActiveSpanTable rows={spanRows} />
            )}
          </section>
        </div>
      </div>
      <BoardHoverCard />
    </div>
  );
}
