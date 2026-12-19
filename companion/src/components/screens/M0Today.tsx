// 今天：连接状态卡（路径与往返时延取自会话状态）、焦点待拍板卡、分组计数与中央 ＋ 下发入口；
// 「算力脉搏」没有后端支撑，以灰态卡占位（卡内零数字）。
// live 模式（已配对）：连接卡取 liveConnectionStore（路径胶囊 局域网 / Tailnet / 中继、连接中超时提示「需与电脑同网或
// 开启中继」）、计数与焦点卡取 inboxFeedStore（inbox.list 快照 + inbox.event 增量），可手动全量刷新；未配对保持演示态。
// M3 主题：焦点卡只取主题允许在手机上拍板的事项；电脑更新设备授权策略（device.updated，按项目广播、不属于任何运行、
// 也不指向具体设备）时只给中性的策略变化说明，本机能否下发任务以连接时电脑下发的设备档案（hello.device）为准。
// M3-P01 R2：没有收件箱卡片的运行的最新推送（换席、预算预警、验证结果……）在「实时动态」中只读呈现（至多 3 条）。

import { DEMO_INBOX } from '../../app/demo';
import { segmentCounts, type CardSegment } from '../../app/inbox';
import { liveConnectionStore, liveReachStore, startLive } from '../../app/live';
import {
  livePathKind,
  refreshLiveInbox,
  selectRun,
  useLiveDevice,
  useLiveDeviceNotice,
  useLiveItems,
  useLiveMode,
  useLiveQuery,
  useLiveUpdates,
} from '../../app/live-ui';
import { useStore } from '../../app/store';
import { inboxFeedStore, inboxStore, sessionStore } from '../../app/ui-state';
import { GreyCard } from '../ui/GreyCard';
import { PATH_LABEL, SEGMENT_LABEL } from '../ui/labels';
import { LiveUpdates } from '../ui/LiveBits';
import { RouteLink } from '../ui/RouteLink';
import { Screen } from '../ui/Screen';
import { ThemeLine } from '../ui/ThemeBadge';
import { TierBadge } from '../ui/TierBadge';
import { INBOX_ITEMS } from './inbox-items';

const COUNT_SEGMENTS: readonly CardSegment[] = ['decide', 'merge', 'pc_only'];

export function M0Today() {
  return useLiveMode() ? <LiveToday /> : <DemoToday />;
}

function DemoToday() {
  const connection = useStore(sessionStore, (state) => state.connection);
  const counts = segmentCounts(DEMO_INBOX.cards);
  const focus = INBOX_ITEMS.find((item) => item.segment === 'decide' && !item.desktopOnly);
  const offline = connection.path === 'offline';

  return (
    <Screen id="today">
      <section class="card" aria-label="连接状态">
        <div class="row">
          <strong>{offline ? '正在重连电脑' : `已连接 ${connection.hostLabel}`}</strong>
          <span class={`pill path-${connection.path}`}>{PATH_LABEL[connection.path]}</span>
        </div>
        <p class="muted">
          {connection.rttMs === null ? '往返时延：重连后恢复' : `往返时延 ${connection.rttMs} ms`} · 已同步到第{' '}
          {connection.seq} 条事件
        </p>
      </section>

      {focus && (
        <section class="card card-focus" aria-label="焦点待拍板">
          <div class="row">
            <strong>{focus.summary.title}</strong>
            <TierBadge tier={focus.summary.tier} />
          </div>
          <p class="muted">{focus.summary.detail}</p>
          <RouteLink to={focus.summary.opens} class="btn btn-primary">
            去拍板
          </RouteLink>
        </section>
      )}

      <section class="card" aria-label="待处理分组">
        <div class="row">
          <h2 class="card-title">待处理分组</h2>
          <RouteLink to="inbox" class="btn btn-ghost" before={() => inboxStore.set({ segment: 'all' })}>
            全部 {counts.all} 项
          </RouteLink>
        </div>
        <div class="count-grid">
          {COUNT_SEGMENTS.map((segment) => (
            <RouteLink
              key={segment}
              to="inbox"
              class="count-tile"
              aria-label={`${SEGMENT_LABEL[segment]} ${counts[segment]} 项`}
              before={() => inboxStore.set({ segment })}
            >
              <span class="count-num">{counts[segment]}</span>
              <span class="muted small">{SEGMENT_LABEL[segment]}</span>
            </RouteLink>
          ))}
        </div>
      </section>

      <RouteLink to="compose" class="fab" aria-label="下发任务">
        ＋
      </RouteLink>

      <GreyCard title="算力脉搏" note="活跃电脑与实时速率接入后在此显示。" />

      <section class="card" aria-label="更多">
        <h2 class="card-title">更多</h2>
        <RouteLink to="evidence">证据与席位</RouteLink>
        <RouteLink to="resume">抢批与续传</RouteLink>
        <RouteLink to="pair">扫码配对新设备</RouteLink>
      </section>
    </Screen>
  );
}

/** live 连接卡：路径胶囊 + 状态说明；连接中超时亮出「需与电脑同网或开启中继」，断开时可手动重连。 */
function LiveConnectionCard() {
  const connection = useStore(liveConnectionStore, (state) => state);
  const unreachable = useStore(liveReachStore, (state) => state.unreachable);
  const afterSeq = useStore(inboxFeedStore, (state) => state.afterSeq);
  const path = livePathKind(connection);
  const lost = connection.phase === 'closed' || connection.phase === 'error';

  return (
    <section class="card" aria-label="连接状态" data-live-phase={connection.phase}>
      <div class="row">
        <strong>
          {connection.phase === 'connected' ? '已连接电脑' : lost ? '与电脑的连接已断开' : '正在连接电脑…'}
        </strong>
        <span class={`pill path-${path}`} data-path={path}>
          {PATH_LABEL[path]}
        </span>
      </div>
      <p class="muted">已同步到第 {afterSeq} 条事件</p>
      {unreachable && (
        <p class="hint risk" role="alert">
          需与电脑同网或开启中继
        </p>
      )}
      {lost && (
        <button
          type="button"
          class="btn btn-secondary"
          onClick={() => {
            startLive().catch(() => undefined);
          }}
        >
          重新连接
        </button>
      )}
    </section>
  );
}

function LiveToday() {
  const items = useLiveItems();
  const cards = useStore(inboxFeedStore, (state) => state.cards);
  const gap = useStore(inboxFeedStore, (state) => state.gap);
  const refresh = useLiveQuery<true>('inbox.refresh');
  const deviceNotice = useLiveDeviceNotice();
  const device = useLiveDevice();
  const updates = useLiveUpdates().slice(0, 3);
  const counts = segmentCounts(cards);
  // 焦点卡只取手机上能拍板的事项（只读兜底与仅供查看的主题不进焦点，也就不会出现「去拍板」）。
  const focus = items.find((item) => item.segment === 'decide' && item.entry === 'handle');

  return (
    <Screen id="today">
      <LiveConnectionCard />

      {refresh.status === 'error' && (
        <p class="hint risk" role="alert">
          {refresh.message}
        </p>
      )}
      {gap && (
        <p class="hint" role="status">
          事件游标出现断档，已全量刷新收件箱。
        </p>
      )}
      {deviceNotice && (
        <section class="card" aria-label="设备授权">
          <ThemeLine theme={deviceNotice} />
          {device && (
            <p class="muted small" data-dispatch={device.allowTaskDispatch ? 'on' : 'off'}>
              {device.allowTaskDispatch ? '本机当前权限：可以从手机下发任务' : '本机当前权限：不能从手机下发任务'}
            </p>
          )}
        </section>
      )}

      {focus ? (
        <section class="card card-focus" aria-label="焦点待拍板">
          <div class="row">
            <strong>{focus.summary.title}</strong>
            <TierBadge tier={focus.summary.tier} />
          </div>
          <ThemeLine theme={focus.theme} />
          {focus.summary.detail && <p class="muted">{focus.summary.detail}</p>}
          <RouteLink to={focus.summary.opens} class="btn btn-primary" before={() => selectRun(focus.card.runId)}>
            去拍板
          </RouteLink>
        </section>
      ) : (
        <p class="muted">暂时没有等你拍板的事项。</p>
      )}

      <LiveUpdates updates={updates} />

      <section class="card" aria-label="待处理分组">
        <div class="row">
          <h2 class="card-title">待处理分组</h2>
          <RouteLink to="inbox" class="btn btn-ghost" before={() => inboxStore.set({ segment: 'all' })}>
            全部 {counts.all} 项
          </RouteLink>
        </div>
        <div class="count-grid">
          {COUNT_SEGMENTS.map((segment) => (
            <RouteLink
              key={segment}
              to="inbox"
              class="count-tile"
              aria-label={`${SEGMENT_LABEL[segment]} ${counts[segment]} 项`}
              before={() => inboxStore.set({ segment })}
            >
              <span class="count-num">{counts[segment]}</span>
              <span class="muted small">{SEGMENT_LABEL[segment]}</span>
            </RouteLink>
          ))}
        </div>
        <button
          type="button"
          class="btn btn-ghost"
          disabled={refresh.status === 'loading'}
          onClick={() => {
            void refreshLiveInbox();
          }}
        >
          {refresh.status === 'loading' ? '正在刷新…' : '刷新收件箱'}
        </button>
      </section>

      <RouteLink to="compose" class="fab" aria-label="下发任务">
        ＋
      </RouteLink>

      <GreyCard title="算力脉搏" note="活跃电脑与实时速率接入后在此显示。" />

      <section class="card" aria-label="更多">
        <h2 class="card-title">更多</h2>
        <RouteLink to="evidence">证据与席位</RouteLink>
        <RouteLink to="resume">抢批与续传</RouteLink>
        <RouteLink to="pair">扫码配对新设备</RouteLink>
      </section>
    </Screen>
  );
}
