// Node 侧对页内驱动的组合操作（两段式、审计增量）：只经真实传输与网关的只读观测口核对，不读任何应用内部状态。

import { expect } from '@playwright/test';
import type { HarnessClient } from './browser';
import type { TestGateway } from './gateway';
import type { AssertionView, AssertOptions, FirstStageView, InboxEventView, Outcome, PreparedView } from './harness/api';

/** 业务写库表（不含 companion_devices：签名计数等设备元数据另列）。 */
export const BUSINESS_TABLES = ['decisions', 'sandbox_merges', 'orchestration_runs', 'project_worktrees'] as const;

export type WriteCounts = Readonly<Record<(typeof BUSINESS_TABLES)[number], number>>;

/** 业务表的真实落库写入计数（网关夹具触发器按已提交事务计数，含更新）。 */
export async function businessWriteCounts(gateway: TestGateway): Promise<WriteCounts> {
  const { committedWrites } = await gateway.counts();
  return Object.fromEntries(BUSINESS_TABLES.map((table) => [table, committedWrites[table] ?? 0])) as WriteCounts;
}

export function expectNoBusinessWrites(before: WriteCounts, after: WriteCounts, label: string): void {
  for (const table of BUSINESS_TABLES) {
    expect(after[table] - before[table], `${label}: committed ${table} writes`).toBe(0);
  }
}

/** 业务错误码（data.code，如 GUARD_FORBIDDEN / DECISION_STALE）；无则 JSON-RPC 码或本地错误名。 */
export function rpcCode(outcome: Outcome): string | number | null {
  if (outcome.ok) return null;
  return outcome.rpc?.data?.code ?? outcome.rpc?.code ?? outcome.local?.code ?? outcome.local?.name ?? null;
}

/** GUARD_FORBIDDEN 等错误明细中的 reason。 */
export function rpcReason(outcome: Outcome): string | null {
  if (outcome.ok) return null;
  const detail = outcome.rpc?.data?.detail;
  if (typeof detail === 'object' && detail !== null && typeof (detail as { reason?: unknown }).reason === 'string') {
    return (detail as { reason: string }).reason;
  }
  const data = outcome.rpc?.data as { reason?: unknown } | undefined;
  return typeof data?.reason === 'string' ? data.reason : null;
}

export interface TwoStage {
  readonly first: FirstStageView;
  readonly prepared: PreparedView;
}

/** 第一段（不带 auth.webauthn / confirm）→ CONFIRMATION_REQUIRED → 本机重算（含 >50 条路径的分页拉齐）。 */
export async function challenge(
  harness: HarnessClient,
  session: string,
  method: string,
  params: Record<string, unknown>,
): Promise<TwoStage> {
  const first = await harness.invoke('firstStage', session, method, params);
  expect(rpcCode(first.outcome), `${method} first stage asks for confirmation`).toBe('CONFIRMATION_REQUIRED');
  const prepared = await harness.invoke('prepare', session, method, params, first);
  if ('error' in prepared) {
    throw new Error(`local WYSIWYS verification refused: ${prepared.error.name} ${prepared.error.code ?? ''} ${prepared.error.message}`);
  }
  expect(prepared.paramsDigest, 'server params.digest equals the locally recomputed digest').toBe(prepared.serverParamsDigest);
  return { first, prepared };
}

/** 以 CDP 虚拟认证器对已核验的挑战取断言（缺省 UV required、RP ID 为挑战的 rpId）。 */
export function assertion(harness: HarnessClient, prepared: PreparedView, options?: AssertOptions): Promise<AssertionView> {
  return harness.invoke('assert', prepared.key, options);
}

/**
 * 同一已配对设备另开外层会话并 inbox.subscribe{afterSeq = 网关 outbox 当前末尾}：此后桌面侧产生的 inbox.event 经真实
 * 传输推送到该会话（events() 读回线上原样摘要）。返回会话 id。
 */
export async function subscribeInbox(harness: HarnessClient, gateway: TestGateway): Promise<string> {
  const session = await harness.invoke('open', {});
  const afterSeq = (await gateway.counts()).counts.companion_outbox;
  const subscribed = await harness.invoke('call', session.id, 'inbox.subscribe', { afterSeq });
  expect(subscribed.ok, `inbox.subscribe{afterSeq: ${afterSeq}} → ${JSON.stringify(subscribed)}`).toBe(true);
  return session.id;
}

/** 等到该会话收到满足条件的 inbox.event（经真实传输推送）。 */
export async function waitInboxEvent(
  harness: HarnessClient,
  session: string,
  label: string,
  match: (event: InboxEventView) => boolean,
  timeout = 20_000,
): Promise<InboxEventView> {
  let found: InboxEventView | undefined;
  await expect
    .poll(
      async () => {
        found = (await harness.invoke('events', session)).find(match);
        return found !== undefined;
      },
      { message: `${label} arrives as inbox.event over the real transport`, timeout, intervals: [50, 100, 200, 400] },
    )
    .toBe(true);
  return found as InboxEventView;
}
