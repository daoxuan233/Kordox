// 收件箱（纯函数）：
// - 分段：externalApprovalOnly 与 pc_only 一律落「需回电脑」（与 ccp/errors.ts 的 inboxCardAction 同口径）；
// - live 增量（Stage 1B-1）：inbox.event 以 afterSeq 为游标——seq ≤ afterSeq 的重放事件丢弃、同 seq 去重
//   （先到者为准）、按 seq 升序、只保留最近 MAX_FEED_EVENTS 条；seq 非安全非负整数的事件一律丢弃；
// - 摘要：InboxEvent.summary 为不透明载荷，按 view.ts 的 InboxSummary 形状逐字段校验，缺失或越界字段回退为
//   中性文案，绝不把未知结构直接交给界面；M3 十类主题的缺省标题 / 去向 / 档位与只读兜底见 app/themes.ts。

import type { InboxCard } from '../ccp/bindings/InboxCard';
import type { InboxEvent } from '../ccp/bindings/InboxEvent';
import type { InboxSegment } from '../ccp/bindings/InboxSegment';
import { inboxCardAction } from '../ccp/errors';
import { inboxEventTheme, seatSwitchOf, summaryRecord } from './themes';
import type { InboxSummary, TierLevel } from './view';

export type CardSegment = Exclude<InboxSegment, 'all'>;

export const SEGMENTS: readonly InboxSegment[] = ['all', 'decide', 'merge', 'pc_only'];

/** live 收件箱最多保留的事件条数（更早的事件由 inbox.list 全量刷新兜底）。 */
export const MAX_FEED_EVENTS = 500;

export function displaySegment(card: InboxCard): CardSegment {
  if (inboxCardAction(card) === 'desktop-only') return 'pc_only';
  return card.segment === 'all' ? 'decide' : card.segment;
}

export function cardsIn(cards: readonly InboxCard[], segment: InboxSegment): InboxCard[] {
  return segment === 'all' ? [...cards] : cards.filter((card) => displaySegment(card) === segment);
}

export function segmentCounts(cards: readonly InboxCard[]): Readonly<Record<InboxSegment, number>> {
  const counts: Record<InboxSegment, number> = { all: cards.length, decide: 0, merge: 0, pc_only: 0 };
  for (const card of cards) counts[displaySegment(card)] += 1;
  return counts;
}

/** 手机上可以处理的卡片数（导航徽标）。 */
export function actionableCount(cards: readonly InboxCard[]): number {
  return cards.filter((card) => inboxCardAction(card) === 'actionable').length;
}

// ── live 增量 ─────────────────────────────────────────────────────────────────────

function validSeq(seq: unknown): seq is number {
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0;
}

export interface InboxMergeResult {
  /** 合并后的事件（seq 升序、无重复、至多 MAX_FEED_EVENTS 条）。 */
  readonly events: readonly InboxEvent[];
  /** 新游标：已应用事件的最大 seq（不回退）。 */
  readonly afterSeq: number;
  /** 本次真正新增的事件（seq 升序）。 */
  readonly added: readonly InboxEvent[];
}

/**
 * afterSeq 增量合并：丢弃 seq ≤ afterSeq 的重放、已存在或本批内重复的 seq（先到者为准）以及非法 seq，
 * 结果按 seq 升序并截到最近 limit 条；afterSeq 只前进不回退。
 */
export function mergeInboxEvents(
  current: readonly InboxEvent[],
  afterSeq: number,
  incoming: readonly InboxEvent[],
  limit = MAX_FEED_EVENTS,
): InboxMergeResult {
  const floor = validSeq(afterSeq) ? afterSeq : 0;
  const seen = new Set(current.map((event) => event.seq));
  const added: InboxEvent[] = [];
  for (const event of incoming) {
    if (!validSeq(event.seq) || event.seq <= floor || seen.has(event.seq)) continue;
    seen.add(event.seq);
    added.push(event);
  }
  added.sort((a, b) => a.seq - b.seq);
  if (added.length === 0) return { events: current, afterSeq: floor, added };
  const merged = [...current, ...added].sort((a, b) => a.seq - b.seq);
  const events = merged.length > limit ? merged.slice(merged.length - limit) : merged;
  return { events, afterSeq: Math.max(floor, added[added.length - 1].seq), added };
}

/** 每个 runId 的最新事件（seq 最大者）。 */
export function latestEventByRun(events: readonly InboxEvent[]): ReadonlyMap<string, InboxEvent> {
  const latest = new Map<string, InboxEvent>();
  for (const event of events) {
    if (event.runId === undefined) continue;
    const previous = latest.get(event.runId);
    if (!previous || previous.seq < event.seq) latest.set(event.runId, event);
  }
  return latest;
}

const TIERS: ReadonlySet<string> = new Set(['t0', 't1', 't2', 't3']);
const OPENS: ReadonlySet<string> = new Set(['decision', 'budget', 'diff', 'boundary']);
const MAX_SUMMARY_TEXT = 200;

function text(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return fallback;
  return trimmed.length > MAX_SUMMARY_TEXT ? `${trimmed.slice(0, MAX_SUMMARY_TEXT - 1)}…` : trimmed;
}

/**
 * 事件 → 界面摘要：逐字段校验 InboxSummary 形状，越界字段回退。缺省值按 M3 主题（app/themes）给出：标题取主题的
 * 自然中文标题，去向 / 档位取主题缺省（合入类 → 差异屏、预算类 → 熔断屏……）；未识别类型沿用中性缺省
 * （「有新的事项待你处理」、档位 t1、去向 decision），其处理入口由 live-ui 的只读兜底统一拿掉。
 * 摘要外形异常（越界 / type 或 runId 不一致）的已知类型只取主题缺省，不采信摘要里的任何字段。
 */
export function inboxEventSummary(event: InboxEvent): InboxSummary {
  const theme = inboxEventTheme(event);
  const shaped =
    theme.kind === null
      ? typeof event.summary === 'object' && event.summary !== null && !Array.isArray(event.summary)
        ? (event.summary as Record<string, unknown>)
        : {}
      : summaryRecord(event).raw;
  // 换席（run.state · seat_switched）只认类型化的厂商投影（seatSwitchOf）：绝不读取摘要里的 title / detail 等原文。
  const raw = seatSwitchOf(event.kind, shaped) ? {} : shaped;
  const tier = typeof raw.tier === 'string' && TIERS.has(raw.tier) ? (raw.tier as TierLevel) : theme.tier;
  const opens = typeof raw.opens === 'string' && OPENS.has(raw.opens) ? (raw.opens as InboxSummary['opens']) : theme.opens;
  const summary: InboxSummary = {
    title: text(raw.title, theme.title),
    detail: text(raw.detail, ''),
    tier,
    opens,
  };
  return validSeq(raw.rev) ? { ...summary, rev: raw.rev } : summary;
}

export interface InboxDigest {
  readonly total: number;
  readonly actionable: number;
  readonly desktopOnly: number;
  readonly segments: Readonly<Record<InboxSegment, number>>;
  /** 已应用事件的最大 seq。 */
  readonly latestSeq: number;
}

/** 收件箱摘要（今天屏、导航徽标与推送计数同口径）。 */
export function summarizeInbox(cards: readonly InboxCard[], events: readonly InboxEvent[]): InboxDigest {
  const actionable = actionableCount(cards);
  let latestSeq = 0;
  for (const event of events) if (validSeq(event.seq) && event.seq > latestSeq) latestSeq = event.seq;
  return {
    total: cards.length,
    actionable,
    desktopOnly: cards.length - actionable,
    segments: segmentCounts(cards),
    latestSeq,
  };
}
