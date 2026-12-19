// 收件箱条目视图：卡片（InboxCard）与事件摘要（InboxEvent.summary 的演示形状）按 runId 合并。
// 今天屏的焦点卡与收件箱屏共用；分段口径一律经 app/inbox 的 displaySegment（externalApprovalOnly → 需回电脑）。

import { DEMO_INBOX, DEMO_INBOX_EVENTS } from '../../app/demo';
import { displaySegment, type CardSegment } from '../../app/inbox';
import type { InboxSummary } from '../../app/view';
import type { InboxCard } from '../../ccp/bindings/InboxCard';
import type { InboxSegment } from '../../ccp/bindings/InboxSegment';
import { inboxCardAction } from '../../ccp/errors';

export interface InboxItem {
  readonly card: InboxCard;
  readonly summary: InboxSummary;
  readonly projectId: string;
  readonly segment: CardSegment;
  readonly desktopOnly: boolean;
}

const EVENTS = new Map(DEMO_INBOX_EVENTS.map((event) => [event.runId, event] as const));

export const INBOX_ITEMS: readonly InboxItem[] = DEMO_INBOX.cards.flatMap((card): InboxItem[] => {
  const event = EVENTS.get(card.runId);
  if (!event) return [];
  return [
    {
      card,
      summary: event.summary as InboxSummary,
      projectId: event.projectId,
      segment: displaySegment(card),
      desktopOnly: inboxCardAction(card) === 'desktop-only',
    },
  ];
});

export function itemsIn(segment: InboxSegment): InboxItem[] {
  return segment === 'all' ? [...INBOX_ITEMS] : INBOX_ITEMS.filter((item) => item.segment === segment);
}
