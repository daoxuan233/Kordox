// 收件箱：分段（全部 / 待拍板 / 待合入 / 需回电脑）、档位色条配文字、「另有 N 项排队」。
// externalApprovalOnly 与 pc_only 一律落「需回电脑」，且卡片物理不渲染任何操作按钮或链接。
// live 模式（已配对）：卡片取 inboxFeedStore（inbox.list 快照，摘要取该 runId 最新的 inbox.event），事件按 afterSeq
// 增量到达即刷新；「处理」先选定 runId 再进入对应处理屏；可手动全量刷新，失败以横幅呈现。
// M3 主题：每张卡片带主题徽标（形状 + 文字）与状态说明；只有主题允许的去向才给「处理」，其余已识别主题给只读「查看」，
// 未识别类型 / 摘要异常 / 未知决策类型 / 弱隔离运行一律不给任何入口，只显示原因。
// M3-P01 R2：没有 inbox.list 卡片的运行（普通运行中的换席、预算预警、验证结果……）的最新推送在「实时动态」中只读呈现，
// 零入口、零提交控件。

import { DEMO_INBOX } from '../../app/demo';
import { cardsIn, SEGMENTS, segmentCounts } from '../../app/inbox';
import {
  refreshLiveInbox,
  selectRun,
  useLiveItems,
  useLiveMode,
  useLiveQuery,
  useLiveUpdates,
  type LiveItem,
} from '../../app/live-ui';
import { useStore } from '../../app/store';
import { diffStore, inboxFeedStore, inboxStore } from '../../app/ui-state';
import { DESKTOP_ONLY_MESSAGE } from '../../ccp/errors';
import { ChoiceGroup } from '../ui/ChoiceGroup';
import { SEGMENT_LABEL } from '../ui/labels';
import { LiveUpdates, M4Links } from '../ui/LiveBits';
import { RouteLink } from '../ui/RouteLink';
import { Screen } from '../ui/Screen';
import { ThemeLine } from '../ui/ThemeBadge';
import { TierBadge } from '../ui/TierBadge';
import { itemsIn, type InboxItem } from './inbox-items';

function InboxRow({ item }: { readonly item: InboxItem }) {
  const { card, summary } = item;
  return (
    <li
      class={`inbox-card tier-bar tier-bar-${summary.tier}`}
      data-run={card.runId}
      data-segment={item.segment}
      data-desktop-only={item.desktopOnly ? 'true' : undefined}
    >
      <div class="row">
        <strong>{summary.title}</strong>
        <TierBadge tier={summary.tier} />
      </div>
      <p class="muted">{summary.detail}</p>
      <p class="meta">
        <span>{item.projectId}</span>
        {summary.rev !== undefined && <span>版本 {summary.rev}</span>}
        {card.queuedBehind > 0 && <span class="pill">另有 {card.queuedBehind} 项排队</span>}
      </p>
      {item.desktopOnly ? (
        <p class="desk-note">{DESKTOP_ONLY_MESSAGE}</p>
      ) : (
        <RouteLink
          to={summary.opens}
          class="btn btn-secondary"
          aria-label={`处理：${summary.title}`}
          before={() => {
            if (summary.opens === 'diff') diffStore.set({ runId: card.runId });
          }}
        >
          处理
        </RouteLink>
      )}
    </li>
  );
}

export function M2Inbox() {
  return useLiveMode() ? <LiveInbox /> : <DemoInbox />;
}

function DemoInbox() {
  const segment = useStore(inboxStore, (state) => state.segment);
  const counts = segmentCounts(DEMO_INBOX.cards);
  const items = itemsIn(segment);

  return (
    <Screen id="inbox">
      <ChoiceGroup
        label="收件箱分段"
        options={SEGMENTS.map((id) => ({ id, label: `${SEGMENT_LABEL[id]} ${counts[id]}` }))}
        value={segment}
        onSelect={(id) => inboxStore.set({ segment: id })}
      />
      {items.length === 0 ? (
        <p class="muted">这一段暂时没有待处理事项。</p>
      ) : (
        <ul class="inbox-list">
          {items.map((item) => (
            <InboxRow key={item.card.runId} item={item} />
          ))}
        </ul>
      )}
    </Screen>
  );
}

function LiveInboxRow({ item }: { readonly item: LiveItem }) {
  const { card, summary, theme, entry } = item;
  // 只读兜底（未识别类型 / 摘要异常 / 未知决策类型 / 弱隔离运行）：档位按只读呈现，且不渲染任何入口。
  const readOnly = !item.desktopOnly && theme.readOnlyReason !== null;
  const tier = readOnly ? 't0' : summary.tier;
  const verb = entry === 'handle' ? '处理' : '查看';
  return (
    <li
      class={`inbox-card tier-bar tier-bar-${tier}`}
      data-run={card.runId}
      data-segment={item.segment}
      data-desktop-only={item.desktopOnly ? 'true' : undefined}
      data-entry={entry}
      data-read-only={readOnly ? 'true' : undefined}
    >
      <div class="row">
        <strong>{summary.title}</strong>
        <TierBadge tier={tier} />
      </div>
      <ThemeLine theme={theme} />
      {summary.detail && <p class="muted">{summary.detail}</p>}
      <p class="meta">
        {item.projectId && <span>{item.projectId}</span>}
        {summary.rev !== undefined && <span>版本 {summary.rev}</span>}
        {card.queuedBehind > 0 && <span class="pill">另有 {card.queuedBehind} 项排队</span>}
      </p>
      {/* M4-M01：run.state 摘要带赛马战绩 / 记忆候选标记时给出 T0 查看去向（需回电脑的卡片物理不渲染任何链接）。 */}
      {!item.desktopOnly && <M4Links runId={card.runId} event={item.event} />}
      {item.desktopOnly ? (
        <p class="desk-note">{DESKTOP_ONLY_MESSAGE}</p>
      ) : entry === 'none' ? (
        <p class="desk-note" role="note">
          {theme.readOnlyReason ?? DESKTOP_ONLY_MESSAGE}
        </p>
      ) : (
        <RouteLink
          to={summary.opens}
          class={entry === 'handle' ? 'btn btn-secondary' : 'btn btn-ghost'}
          aria-label={`${verb}：${summary.title}`}
          before={() => selectRun(card.runId)}
        >
          {verb}
        </RouteLink>
      )}
    </li>
  );
}

function LiveInbox() {
  const segment = useStore(inboxStore, (state) => state.segment);
  const cards = useStore(inboxFeedStore, (state) => state.cards);
  const afterSeq = useStore(inboxFeedStore, (state) => state.afterSeq);
  const refresh = useLiveQuery<true>('inbox.refresh');
  const counts = segmentCounts(cards);
  const visible = new Set(cardsIn(cards, segment).map((card) => card.runId));
  const items = useLiveItems().filter((item) => visible.has(item.card.runId));
  const updates = useLiveUpdates();

  return (
    <Screen id="inbox">
      <ChoiceGroup
        label="收件箱分段"
        options={SEGMENTS.map((id) => ({ id, label: `${SEGMENT_LABEL[id]} ${counts[id]}` }))}
        value={segment}
        onSelect={(id) => inboxStore.set({ segment: id })}
      />
      {refresh.status === 'error' && (
        <p class="hint risk" role="alert">
          {refresh.message}
        </p>
      )}
      {items.length === 0 ? (
        <p class="muted">这一段暂时没有待处理事项。</p>
      ) : (
        <ul class="inbox-list">
          {items.map((item) => (
            <LiveInboxRow key={item.card.runId} item={item} />
          ))}
        </ul>
      )}
      <LiveUpdates updates={updates} />
      <div class="row">
        <span class="muted small">已同步到第 {afterSeq} 条事件</span>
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
      </div>
    </Screen>
  );
}
