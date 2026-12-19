// 熔断与预算：环形预算仪（已用 / 上限）、验证结果与剩余卡点；采纳当前产出走 T1 滑块，追加预算标注 T2 并进入所见即所签。
// 只展示有后端支撑的两个动作，不出现其它选项。
// live 模式（已配对）：预算、验证结果与决策标识取自所选事项的 inbox.event 摘要；两个动作都是 decision.resolve——
// 采纳（T1 滑块）与追加预算（choice = 追加选项 + newMaxTokens，T2 经所见即所签以 Passkey 签名；上限不超过本设备封顶）。
// M3：预算预警 / 超出预算主题给出用量说明（consumedTokens 缺省取 consumed）；只渲染电脑冻结选项列表中的动作，列表
// 缺失或不是数组时零提交控件（绝不补造缺省选项）——「本次运行不限预算」（unlimited_this_run）经 unlimitedEligible()
// 判定（非需回电脑 + 本设备 T2 能力 + 列表包含），提交只带 {runId, decisionId, expectedRev, choice}（超限维度以电脑冻结
// 的记录为准，绝不附带维度或上限）。
// M3-P01 R2：环形仪与用量说明按预算维度区分——成本维度只画成本（成本未知时不画、只说「成本未知」），Token 维度明确
// 标注「Token 用量」；追加预算追加的是 Token 上限，成本维度的超限交回电脑处理。

import { DEMO_FUSE } from '../../app/demo';
import {
  liveDetailOf,
  runConfirmable,
  unlimitedEligible,
  useLiveDevice,
  useLiveDraft,
  useLiveMode,
  useSelectedItem,
  type LiveItem,
} from '../../app/live-ui';
import { useStore } from '../../app/store';
import { budgetGauge, budgetSides, UNLIMITED_THIS_RUN } from '../../app/themes';
import { fuseStore, prepareSign, showToast } from '../../app/ui-state';
import { DESKTOP_ONLY_MESSAGE } from '../../ccp/errors';
import { formatNumber } from '../ui/labels';
import { FlowBanner, NoSelection, readOnlyText, UNLIMITED_T2_MESSAGE, useFlowBusy } from '../ui/LiveBits';
import { RingGauge } from '../ui/RingGauge';
import { RouteLink } from '../ui/RouteLink';
import { Screen } from '../ui/Screen';
import { SlideConfirm } from '../ui/SlideConfirm';
import { ThemeLine } from '../ui/ThemeBadge';
import { TierBadge } from '../ui/TierBadge';

export function M4Fuse() {
  return useLiveMode() ? <LiveFuse /> : <DemoFuse />;
}

function DemoFuse() {
  const accepted = useStore(fuseStore, (state) => state.accepted);
  const allPassed = DEMO_FUSE.checks.every((check) => check.ok);

  return (
    <Screen id="budget" back="inbox">
      <section class="card">
        <h2 class="card-title">{DEMO_FUSE.title}</h2>
        <div class="gauge-row">
          <RingGauge value={DEMO_FUSE.consumedTokens} max={DEMO_FUSE.maxTokens} label="预算已用" />
          <div>
            <p>
              已用 {formatNumber(DEMO_FUSE.consumedTokens)} / {formatNumber(DEMO_FUSE.maxTokens)}
            </p>
            <ul class="check-list" aria-label="验证结果">
              {DEMO_FUSE.checks.map((check) => (
                <li key={check.label} class={check.ok ? 'ok' : 'bad'}>
                  {check.ok ? '✓' : '✕'} {check.label}
                </li>
              ))}
            </ul>
          </div>
        </div>
        <p class="muted">剩余卡点：{DEMO_FUSE.remaining}</p>
      </section>

      {accepted ? (
        <section class="card receipt" role="status">
          <strong>已采纳当前产出</strong>
          <p class="muted">产出进入合入审阅，可在差异与合入中查看。</p>
          <RouteLink to="diff" class="btn btn-secondary">
            去看差异
          </RouteLink>
        </section>
      ) : (
        <section class="card actions" aria-label="可选动作">
          <div class="row">
            <strong>采纳当前产出{allPassed ? '（验证全部通过）' : ''}</strong>
            <TierBadge tier="t1" />
          </div>
          <SlideConfirm
            label="滑动采纳当前产出"
            onConfirm={() => {
              fuseStore.set({ accepted: true });
              showToast('已采纳当前产出');
            }}
          />
          <div class="row">
            <RouteLink to="sign" class="btn btn-secondary" before={() => prepareSign('budget')}>
              追加预算
            </RouteLink>
            <TierBadge tier="t2" />
          </div>
        </section>
      )}
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

/** 追加预算的步长与缺省追加量。 */
const BUDGET_STEP = 10_000;
/** 熔断屏承接的冻结选项（DecisionChoiceKind）：采纳当前产出 / 提高预算；只在冻结列表包含时才渲染，绝不补造。 */
const ACCEPT_CHOICE = 'accept_current';
const RAISE_CHOICE = 'raise_budget';

type FuseDone = 'accepted' | 'raised' | 'unlimited';

interface FuseDraft {
  readonly newMax: number | null;
  readonly done: FuseDone | null;
}

const EMPTY_DRAFT: FuseDraft = { newMax: null, done: null };

const RECEIPT: Readonly<Record<FuseDone, { readonly title: string; readonly note: string }>> = {
  accepted: { title: '已采纳当前产出', note: '产出进入合入审阅，可在差异与合入中查看。' },
  raised: { title: '追加预算已签名提交', note: '电脑按新的预算上限继续执行。' },
  unlimited: { title: '已选择本次运行不限预算', note: '电脑按冻结的超限记录解除本次运行的预算上限。' },
};

function LiveFuse() {
  const item = useSelectedItem();
  if (!item) {
    return (
      <Screen id="budget" back="inbox">
        <NoSelection what="熔断事项" />
      </Screen>
    );
  }
  return <LiveFuseCard key={item.card.runId} item={item} />;
}

function LiveFuseCard({ item }: { readonly item: LiveItem }) {
  const runId = item.card.runId;
  const [fresh, patch] = useLiveDraft(`budget:${runId}`, EMPTY_DRAFT);
  const device = useLiveDevice();
  const busy = useFlowBusy('budget');
  const detail = liveDetailOf(item.event);
  const gauge = budgetGauge(detail.budget);
  const listed = (id: string): string | null => (detail.options.some((option) => option.id === id) ? id : null);
  // 只提交电脑冻结列表中的选项：列表缺失 / 不是数组 / 不含该项时一律不渲染（绝不补造缺省标识）。
  const accept = listed(ACCEPT_CHOICE);
  // 追加的是 Token 上限：成本维度的超限不在手机上追加（交回电脑）。
  const raise = budgetSides(detail.budget).tokens ? listed(RAISE_CHOICE) : null;
  // 本次不限：经唯一的 unlimitedEligible() 判定；提交只带选项本身（绝不附带维度、上限或批注）。
  const unlimitedListed = listed(UNLIMITED_THIS_RUN) !== null;
  const unlimited = unlimitedEligible(item, device, detail.options)
    ? (detail.options.find((option) => option.id === UNLIMITED_THIS_RUN) ?? null)
    : null;
  const handled = new Set<string | null>([accept, raise, UNLIMITED_THIS_RUN]);
  const others = detail.options.filter((option) => !handled.has(option.id));
  const cap = device?.maxTaskBudgetTokens ?? 0;
  const floor = (detail.maxTokens ?? 0) + BUDGET_STEP;
  const newMax = Math.min(cap, Math.max(floor, fresh.newMax ?? floor));
  const ready = !item.desktopOnly && detail.decisionId !== null && detail.rev !== null;
  const canRaise = ready && raise !== null && cap >= floor;

  const resolve = async (choice: string, extra: { newMaxTokens?: number }, title: string): Promise<boolean> => {
    if (!ready || detail.decisionId === null || detail.rev === null) return false;
    const result = await runConfirmable(
      'decision.resolve',
      { runId, decisionId: detail.decisionId, expectedRev: detail.rev, choice, ...extra },
      { title, returnTo: 'budget', target: { runId, action: 'decision' } },
    );
    return result !== null;
  };

  const checkList = detail.checks.length > 0 && (
    <ul class="check-list" aria-label="验证结果">
      {detail.checks.map((check) => (
        <li key={check.label} class={check.ok ? 'ok' : 'bad'}>
          {check.ok ? '✓' : '✕'} {check.label}
        </li>
      ))}
    </ul>
  );

  return (
    <Screen id="budget" back="inbox">
      <section class="card" data-run={runId} data-theme={item.theme.kind ?? undefined}>
        <h2 class="card-title">{item.summary.title}</h2>
        <ThemeLine theme={item.theme} />
        {gauge ? (
          <div class="gauge-row">
            <RingGauge value={gauge.value} max={gauge.max} label={gauge.label} />
            <div>
              <p>{gauge.text}</p>
              {checkList}
            </div>
          </div>
        ) : (
          checkList
        )}
        {item.summary.detail && <p class="muted">{item.summary.detail}</p>}
        {detail.remaining && <p class="muted">剩余卡点：{detail.remaining}</p>}
      </section>

      <FlowBanner route="budget" />

      {fresh.done ? (
        <section class="card receipt" role="status">
          <strong>{RECEIPT[fresh.done].title}</strong>
          <p class="muted">{RECEIPT[fresh.done].note}</p>
          <RouteLink to="inbox" class="btn btn-secondary">
            返回收件箱
          </RouteLink>
        </section>
      ) : !ready ? (
        <p class="desk-note" role="note">
          {readOnlyText(item)}
        </p>
      ) : busy ? (
        <p class="muted" role="status">
          正在提交…
        </p>
      ) : (
        <section class="card actions" aria-label="可选动作">
          {accept !== null && (
            <>
              <div class="row">
                <strong>采纳当前产出</strong>
                <TierBadge tier="t1" />
              </div>
              <SlideConfirm
                key={`accept-${runId}`}
                label="滑动采纳当前产出"
                onConfirm={() => {
                  void resolve(accept, {}, '采纳当前产出').then((ok) => {
                    if (!ok) return;
                    patch({ done: 'accepted' });
                    showToast('已采纳当前产出');
                  });
                }}
              />
            </>
          )}
          {raise !== null && (
            <div class="row">
              <strong>追加预算</strong>
              <TierBadge tier="t2" />
            </div>
          )}
          {raise === null ? null : canRaise ? (
            <>
              <label class="form-field">
                <span class="row">
                  <span>新的预算上限</span>
                  <span class="budget-value">
                    {formatNumber(newMax)} / 封顶 {formatNumber(cap)}
                  </span>
                </span>
                <input
                  type="range"
                  aria-label="新的预算上限"
                  min={floor}
                  max={cap}
                  step={BUDGET_STEP}
                  value={newMax}
                  onInput={(event) => patch({ newMax: Number(event.currentTarget.value) })}
                />
              </label>
              <button
                type="button"
                class="btn btn-secondary"
                onClick={() => {
                  void resolve(raise, { newMaxTokens: newMax }, '追加预算').then((ok) => {
                    if (ok) patch({ done: 'raised' });
                  });
                }}
              >
                追加预算并签名
              </button>
            </>
          ) : (
            <p class="desk-note" role="note">
              已达到本设备的预算封顶，追加预算须在电脑上处理。
            </p>
          )}
          {unlimited !== null && (
            <>
              <div class="row">
                <strong>{unlimited.title}</strong>
                <TierBadge tier="t2" />
              </div>
              <p class="muted small">超出的预算维度以电脑冻结的记录为准，手机只提交这一选项。</p>
              <button
                type="button"
                class="btn btn-secondary"
                data-choice={UNLIMITED_THIS_RUN}
                onClick={() => {
                  void resolve(UNLIMITED_THIS_RUN, {}, unlimited.title).then((ok) => {
                    if (!ok) return;
                    patch({ done: 'unlimited' });
                    showToast(RECEIPT.unlimited.title);
                  });
                }}
              >
                本次不限预算并签名
              </button>
            </>
          )}
          {unlimitedListed && unlimited === null && (
            <p class="muted small" role="note">
              {UNLIMITED_T2_MESSAGE}
            </p>
          )}
          {accept === null && raise === null && unlimited === null && (
            <p class="desk-note" role="note">
              该决策没有可在手机上提交的选项。{DESKTOP_ONLY_MESSAGE}
            </p>
          )}
          {others.length > 0 && (
            <p class="muted small">其他选项（{others.map((option) => option.title).join('、')}）请在电脑上处理。</p>
          )}
        </section>
      )}
    </Screen>
  );
}
