// live 模式处理屏共用的小部件：未选中事项提示、已退场事项提示、签批结果横幅（只显示属于本屏的那一次签署）、
// 不提供动作时的统一说明（需回电脑 / 只读兜底原因 / 仅供查看 / 缺少决策信息）、没有收件箱卡片的运行的只读动态。

import { liveFlowStore, rpcActionOf, type LiveItem, type LiveUpdate } from '../../app/live-ui';
import type { RouteId } from '../../app/router';
import { createStore, useStore } from '../../app/store';
import type { InboxEvent } from '../../ccp/bindings/InboxEvent';
import { DESKTOP_ONLY_MESSAGE, RPC_METHOD_NOT_FOUND } from '../../ccp/errors';
import { getPlatform } from '../../platform';
import type { KordoxPlatform } from '../../platform/types';
import { useEffect } from '../../ui/runtime';
import { RouteLink } from './RouteLink';
import { ThemeLine } from './ThemeBadge';

// ── M4-M01 共用件 ────────────────────────────────────────────────────────────────

/** 桌面端尚未提供该 CCP 方法（JSON-RPC -32601）：特性探测，不重试。 */
export function isMethodMissing(error: unknown): boolean {
  const action = rpcActionOf(error);
  return action?.kind === 'failed' && action.rpcCode === RPC_METHOD_NOT_FOUND;
}

/** 本机无法完成 T2 / T3 所需的确认（越界路径须桌面授予等）时的统一指引。 */
export const DESKTOP_CONFIRM_MESSAGE = '请在桌面确认';

/** -32601 的统一文案（feature = 「赛马战绩」「记忆沉淀」等）。 */
export function outdatedDesktopText(feature: string): string {
  return `桌面端版本过旧，暂不支持${feature}`;
}

const platformStore = createStore<{ readonly platform: KordoxPlatform | null }>({ platform: null });

/** 当前平台（getPlatform() 记忆化；首次渲染时尚未就绪即为 null，就绪后重渲染）。 */
export function usePlatform(): KordoxPlatform | null {
  const platform = useStore(platformStore, (state) => state.platform);
  useEffect(() => {
    if (platform) return;
    void getPlatform().then((ready) => platformStore.set({ platform: ready }));
  }, [platform]);
  return platform;
}

function summaryOf(event: InboxEvent | null): Record<string, unknown> | null {
  const summary = event?.kind === 'run.state' ? event.summary : null;
  return typeof summary === 'object' && summary !== null && !Array.isArray(summary)
    ? (summary as Record<string, unknown>)
    : null;
}

/**
 * 收件箱跳转（M4-M01 §8.6）：run.state 摘要含 raceReport: true → 「查看赛马战绩」（#/race?run=<runId>）；含
 * memoryCandidates: n（n > 0）→ 「处理记忆沉淀」（#/memory）。两者都只是 T0 查看去向；其余条目零渲染、行为不变。
 */
export function M4Links({ runId, event }: { readonly runId: string; readonly event: InboxEvent | null }) {
  const summary = summaryOf(event);
  const race = summary?.raceReport === true;
  const pending = summary?.memoryCandidates;
  const memory = typeof pending === 'number' && Number.isSafeInteger(pending) && pending > 0 ? pending : 0;
  if (!race && memory === 0) return null;
  return (
    <p class="meta m4-links">
      {race && (
        <a class="btn btn-ghost" href={`#/race?run=${encodeURIComponent(runId)}`} data-link="race">
          查看赛马战绩
        </a>
      )}
      {memory > 0 && (
        <a class="btn btn-ghost" href="#/memory" data-link="memory">
          处理记忆沉淀（{memory} 条候选）
        </a>
      )}
    </p>
  );
}

/** 已识别、但本主题在手机上没有可做的拍板动作（验证结果、预算预警、已处理的决策……）。 */
export const VIEW_ONLY_MESSAGE = '该事项仅供查看，手机上无需处理。';
export const MISSING_DECISION_MESSAGE = `该事项缺少可在手机上处理的决策信息。${DESKTOP_ONLY_MESSAGE}`;
/** 冻结列表含「本次运行不限预算」，但本设备不具备 T2 能力（档位不足或未注册 Passkey）。 */
export const UNLIMITED_T2_MESSAGE = `「本次运行不限预算」需要本设备可审批 T2 并已注册 Passkey，手机不提供该选项。${DESKTOP_ONLY_MESSAGE}`;

/**
 * 没有收件箱卡片的运行（普通运行中的换席、预算预警、验证结果……）的最新推送：只读动态——只有主题徽标、状态说明与
 * 标题，零按钮、零提交控件；唯一例外是 M4Links 的 T0 查看去向（赛马战绩 / 记忆沉淀，只在摘要带对应标记时出现）。
 */
export function LiveUpdates({ updates }: { readonly updates: readonly LiveUpdate[] }) {
  if (updates.length === 0) return null;
  return (
    <section class="card" aria-label="实时动态">
      <h2 class="card-title">实时动态</h2>
      <ul class="update-list">
        {updates.map((update) => (
          <li key={update.runId} class="inbox-card tier-bar tier-bar-t0" data-update={update.runId} data-entry={update.entry}>
            <strong>{update.summary.title}</strong>
            <ThemeLine theme={update.theme} />
            {update.summary.detail && <p class="muted">{update.summary.detail}</p>}
            {update.projectId && (
              <p class="meta">
                <span>{update.projectId}</span>
              </p>
            )}
            <M4Links runId={update.runId} event={update.event} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 处理屏不渲染拍板动作时的说明文字。 */
export function readOnlyText(item: LiveItem): string {
  if (item.desktopOnly) return DESKTOP_ONLY_MESSAGE;
  if (item.theme.readOnlyReason !== null) return item.theme.readOnlyReason;
  if (item.theme.kind !== null && !item.theme.actions.has('decision')) return VIEW_ONLY_MESSAGE;
  return MISSING_DECISION_MESSAGE;
}

/** 未从收件箱选定事项。 */
export function NoSelection({ what }: { readonly what: string }) {
  return (
    <section class="card" role="status" aria-label="未选择事项">
      <p class="muted">请先在收件箱选择一项{what}。</p>
      <RouteLink to="inbox">去收件箱</RouteLink>
    </section>
  );
}

/** 所选事项已从收件箱退场（已处理、已合入或已结束）：保留最后状态与回执，并明示其来源。 */
export function RetiredNote({ item }: { readonly item: LiveItem }) {
  if (!item.retired) return null;
  return (
    <p class="muted small" role="status" data-retired="true">
      该事项已离开收件箱（已处理或已结束），以下为最后状态。
    </p>
  );
}

/** 本屏发起的签批未完成（拒签 / 内容变化 / 取消 / 失败）时的横幅；文案来自 IX-3 映射。 */
export function FlowBanner({ route }: { readonly route: RouteId }) {
  const flow = useStore(liveFlowStore, (state) => state);
  if (flow.returnTo !== route || flow.outcome === 'none' || flow.outcome === 'done' || !flow.message) return null;
  return (
    <p class={flow.outcome === 'cancelled' ? 'hint' : 'hint risk'} role="alert" data-flow-outcome={flow.outcome}>
      {flow.message}
    </p>
  );
}

/**
 * 是否有签批在途（请求中或等待本机确认）。单一在途签署锁：任何一屏的签署在途时，所有屏的签署入口一律停用，
 * 绝不并发开启第二个签署流（runConfirmable 另有同口径的硬锁兜底）。
 */
export function useFlowBusy(_route: RouteId): boolean {
  return useStore(liveFlowStore, (state) => state.submitting || state.awaiting);
}
