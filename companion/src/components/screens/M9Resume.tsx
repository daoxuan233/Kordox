// 抢批与续传：电脑先批（DECISION_STALE）→ 成功回执「已在 电脑 于 HH:mm 处理」；
// 换路径后按游标补齐漏掉的事件（「已补齐 N 条」）；游标断档（gap）→ 全量刷新。
// live 模式（已配对）：回执取 liveStaleStore 的原始 DecisionStaleDetail——仅当 state = resolved 且 actorChannel /
// resolvedAt / choice 均非空才显示成功回执（RQ-8），否则只提示「该事项已变化」并已全量刷新，绝不编造设备名；
// 续传统计取 liveResumeStore（建连次数、续传起点、gap 全量刷新次数）与 inboxFeedStore；路径取真实连接状态。
// Phase 1 R3：刷新状态严格绑定当前回执（liveStaleStore.token）——旧回执的刷新完成不会把新回执标为已刷新；刷新失败时
// 不再停在「正在刷新」，改为明确提示「刷新未完成」并给出「重新刷新收件箱」（结果同样只写回这一张回执）。

import {
  DEMO_DECISION,
  DEMO_INBOX,
  DEMO_RESUME_CURSOR,
  DEMO_RESUME_EVENTS,
  DEMO_RESUME_GAP,
  DEMO_RESUME_OK,
  DEMO_STALE,
} from '../../app/demo';
import { inboxEventSummary } from '../../app/inbox';
import { liveConnectionStore, liveResumeStore, liveStaleStore, refreshStaleReceipt } from '../../app/live';
import { livePathKind, useLiveMode } from '../../app/live-ui';
import { useStore } from '../../app/store';
import { cyclePath, inboxFeedStore, resumeStore, sessionStore, showToast } from '../../app/ui-state';
import type { ActorChannel } from '../../ccp/bindings/ActorChannel';
import type { DecisionStaleDetail } from '../../ccp/bindings/DecisionStaleDetail';
import { formatClock, PATH_LABEL } from '../ui/labels';
import { RouteLink } from '../ui/RouteLink';
import { Screen } from '../ui/Screen';

const ACTOR_LABEL: Readonly<Record<ActorChannel, string>> = {
  desktop: '电脑',
  companion_direct: '另一台手机',
  companion_relay: '另一台手机（经中继）',
  system: '系统',
};

/** 线上 ActorChannel 枚举（bindings/ActorChannel.ts：desktop / companion_direct / companion_relay / system）。 */
const ACTOR_CHANNELS: ReadonlySet<string> = new Set(Object.keys(ACTOR_LABEL));

function isActorChannel(value: unknown): value is ActorChannel {
  return typeof value === 'string' && ACTOR_CHANNELS.has(value);
}

/** STALE 回执文案：「已在 电脑 于 HH:mm 处理」（渠道不在枚举内一律说「另一端」）。 */
export function staleReceipt(detail: DecisionStaleDetail): string {
  const actor = isActorChannel(detail.actorChannel) ? ACTOR_LABEL[detail.actorChannel] : '另一端';
  return detail.resolvedAt === null ? `已在 ${actor} 处理` : `已在 ${actor} 于 ${formatClock(detail.resolvedAt)} 处理`;
}

/**
 * RQ-8：只有真实胜者才构成成功回执——state = resolved、actorChannel 属于线上枚举、resolvedAt 为安全非负整数、
 * 获胜选项为非空字符串；任一不符只提示「该事项已变化」，绝不编造渠道、时刻或结果。
 */
export function isWinningStale(detail: DecisionStaleDetail): boolean {
  const { resolvedAt, choice } = detail;
  return (
    detail.state === 'resolved' &&
    isActorChannel(detail.actorChannel) &&
    typeof resolvedAt === 'number' &&
    Number.isSafeInteger(resolvedAt) &&
    resolvedAt >= 0 &&
    typeof choice === 'string' &&
    choice.trim() !== ''
  );
}

export function M9Resume() {
  return useLiveMode() ? <LiveResume /> : <DemoResume />;
}

function DemoResume() {
  const refreshed = useStore(resumeStore, (state) => state.refreshed);
  const switches = useStore(resumeStore, (state) => state.switches);
  const path = useStore(sessionStore, (state) => state.connection.path);
  const seq = useStore(sessionStore, (state) => state.connection.seq);
  const choice = DEMO_DECISION.options.find((option) => option.id === DEMO_STALE.choice);
  const gap = refreshed ? DEMO_RESUME_GAP.gap : DEMO_RESUME_OK.gap;

  return (
    <Screen id="resume">
      <section class="card receipt" aria-label="抢批回执">
        <div class="row">
          <h2 class="card-title">这项已经处理好了</h2>
          <span class="pill pill-ok">成功</span>
        </div>
        <p>{staleReceipt(DEMO_STALE)}</p>
        <p class="muted">
          结果：{choice?.title ?? '已处理'} · 当前版本 {DEMO_STALE.currentRev}。你在手机上的确认已作废，不会重复执行。
        </p>
      </section>

      <section class="card" aria-label="断线续传">
        <h2 class="card-title">断线续传</h2>
        <p>
          从第 {DEMO_RESUME_CURSOR.afterSeq} 条之后续传，已补齐 {DEMO_RESUME_EVENTS.length} 条。
        </p>
        <ul class="check-list">
          {DEMO_RESUME_EVENTS.map((event) => (
            <li key={event.seq}>
              <span class="mono">#{event.seq}</span> {event.summary.title}
            </li>
          ))}
        </ul>
        {gap ? (
          <p class="hint" role="status">
            事件游标出现断档，已全量刷新收件箱（{DEMO_INBOX.cards.length} 项）。
          </p>
        ) : (
          <p class="muted small">游标连续，无需全量刷新。</p>
        )}
        {!refreshed && (
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => resumeStore.update((state) => ({ ...state, refreshed: true }))}
          >
            演示：游标出现断档
          </button>
        )}
      </section>

      <section class="card" aria-label="切换网络">
        <h2 class="card-title">切换网络</h2>
        <p>
          当前路径：{PATH_LABEL[path]} · 已切换 {switches} 次 · 事件序号 {seq}
        </p>
        <p class="muted small">换路径即重新握手并按游标续传，事件序号保持单调。</p>
        <button
          type="button"
          class="btn btn-secondary"
          onClick={() => showToast(`已切换到${PATH_LABEL[cyclePath()]}`)}
        >
          演示：切换网络
        </button>
      </section>
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

/** 续传清单最多展示的条数。 */
const RESUME_LIST_LIMIT = 10;

/** 抢批回执的收件箱刷新状态文案（只描述当前这张回执）。 */
export const STALE_REFRESH_TEXT = {
  done: '你在手机上的确认未生效，收件箱已全量刷新为最新状态。',
  failed: '你在手机上的确认未生效，但收件箱刷新未完成，请重新刷新。',
  pending: '你在手机上的确认未生效，正在刷新收件箱…',
} as const;

function LiveStaleCard() {
  const detail = useStore(liveStaleStore, (state) => state.detail);
  const refreshed = useStore(liveStaleStore, (state) => state.refreshed);
  const failed = useStore(liveStaleStore, (state) => state.failed);
  if (!detail) {
    return (
      <section class="card" aria-label="抢批回执">
        <h2 class="card-title">抢批回执</h2>
        <p class="muted">暂无被另一端抢先处理的事项。</p>
      </section>
    );
  }
  if (!isWinningStale(detail)) {
    return (
      <section class="card" aria-label="抢批回执" data-stale-state={detail.state}>
        <h2 class="card-title">该事项已变化</h2>
        <p
          class="hint"
          role="status"
          data-refreshed={refreshed ? 'true' : 'false'}
          data-refresh-failed={failed && !refreshed ? 'true' : 'false'}
        >
          {refreshed ? STALE_REFRESH_TEXT.done : failed ? STALE_REFRESH_TEXT.failed : STALE_REFRESH_TEXT.pending}
        </p>
        <p class="muted small">当前版本 {detail.currentRev}</p>
        {failed && !refreshed && (
          <button
            type="button"
            class="btn btn-secondary"
            onClick={() => {
              // 结果只写回这一张回执；失败仍停在「刷新未完成」（不再抛出到界面）。
              refreshStaleReceipt().catch(() => undefined);
            }}
          >
            重新刷新收件箱
          </button>
        )}
      </section>
    );
  }
  const viaPhone = detail.actorChannel !== 'desktop' && detail.actorChannel !== 'system';
  return (
    <section class="card receipt" aria-label="抢批回执" data-stale-state={detail.state}>
      <div class="row">
        <h2 class="card-title">这项已经处理好了</h2>
        <span class="pill pill-ok">成功</span>
      </div>
      <p>{staleReceipt(detail)}</p>
      {viaPhone && detail.actorDeviceName !== null && (
        <p class="muted small">
          处理设备：{detail.actorDeviceName}
          {detail.actorDeviceRevoked ? '（该设备已被移除）' : ''}
        </p>
      )}
      <p class="muted">
        结果：<span class="mono">{detail.choice}</span> · 当前版本 {detail.currentRev}。你在手机上的确认已作废，不会重复执行。
      </p>
      <RouteLink to="inbox">返回收件箱</RouteLink>
    </section>
  );
}

function LiveResume() {
  const resume = useStore(liveResumeStore, (state) => state);
  const connection = useStore(liveConnectionStore, (state) => state);
  const events = useStore(inboxFeedStore, (state) => state.events);
  const cards = useStore(inboxFeedStore, (state) => state.cards);
  const afterSeq = useStore(inboxFeedStore, (state) => state.afterSeq);
  const replayed = events.filter((event) => event.seq > resume.resumedFrom);
  const path = livePathKind(connection);
  const switches = Math.max(0, resume.connects - 1);

  return (
    <Screen id="resume">
      <LiveStaleCard />

      <section class="card" aria-label="断线续传">
        <h2 class="card-title">断线续传</h2>
        <p>
          从第 {resume.resumedFrom} 条之后续传，已补齐 {replayed.length} 条。
        </p>
        {replayed.length > 0 && (
          <ul class="check-list">
            {replayed.slice(-RESUME_LIST_LIMIT).map((event) => (
              <li key={event.seq}>
                <span class="mono">#{event.seq}</span> {inboxEventSummary(event).title}
              </li>
            ))}
          </ul>
        )}
        {resume.gapRefreshes > 0 ? (
          <p class="hint" role="status">
            事件游标出现断档，已全量刷新收件箱（{cards.length} 项）。
          </p>
        ) : (
          <p class="muted small">游标连续，无需全量刷新。</p>
        )}
      </section>

      <section class="card" aria-label="切换网络">
        <h2 class="card-title">切换网络</h2>
        <p>
          当前路径：{PATH_LABEL[path]} · 已切换 {switches} 次 · 事件序号 {afterSeq}
        </p>
        <p class="muted small">换路径即重新握手并按游标续传，事件序号保持单调。</p>
      </section>
    </Screen>
  );
}
