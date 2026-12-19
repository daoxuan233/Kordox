// 决策：选项列表（推荐项标注）+ 可选批注 + T1 滑块确认；提交后显示回执（带版本号，供 CAS 乐观锁）。
// live 模式（已配对）：选项、版本与决策标识取自所选事项的 inbox.event 摘要；滑动确认后经统一签批流提交
// decision.resolve{runId, decisionId, expectedRev, choice, note?}——网关要求生物识别（T2）时自动进入所见即所签；
// 电脑先批（DECISION_STALE）→ 续传屏回执；缺少决策标识 / 版本 / 选项时不渲染任何提交动作。
// M3 主题：未识别类型、摘要异常、未知决策类型与不允许拍板的主题（已处理的决策、验证结果……）一律只读并说明原因；
// 弱隔离运行（run_weak_isolation）的选项只作为「仅限电脑」条目展示——不是按钮、不可选、不可提交。
// M3-P01 R2：选项只认冻结白名单（未知标识已在投影层丢弃）；「本次运行不限预算」与熔断屏共用 unlimitedEligible()——
// T0 / T1 或未注册 Passkey 的设备不渲染该选项；选中它时提交只带 {runId, decisionId, expectedRev, choice}，绝不附带批注。

import { DEMO_DECISION, DEMO_DECISION_DRAFT } from '../../app/demo';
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
import { UNLIMITED_THIS_RUN, WEAK_ISOLATION_REASON } from '../../app/themes';
import { decisionStore, showToast } from '../../app/ui-state';
import { FlowBanner, NoSelection, readOnlyText, RetiredNote, UNLIMITED_T2_MESSAGE, useFlowBusy } from '../ui/LiveBits';
import { Screen } from '../ui/Screen';
import { SlideConfirm } from '../ui/SlideConfirm';
import { ThemeLine } from '../ui/ThemeBadge';
import { TierBadge } from '../ui/TierBadge';

const NOTE_LIMIT = 2000;

export function M3Decision() {
  return useLiveMode() ? <LiveDecision /> : <DemoDecision />;
}

function DemoDecision() {
  const choice = useStore(decisionStore, (state) => state.choice);
  const note = useStore(decisionStore, (state) => state.note);
  const submitted = useStore(decisionStore, (state) => state.submitted);
  const selected = DEMO_DECISION.options.find((option) => option.id === choice) ?? DEMO_DECISION.options[0];

  const confirm = (): void => {
    decisionStore.update((state) => ({ ...state, submitted: true }));
    showToast(`已提交决策：${selected.title}`);
  };

  return (
    <Screen id="decision" back="inbox">
      <section class="card">
        <div class="row">
          <h2 class="card-title">{DEMO_DECISION.title}</h2>
          <TierBadge tier="t1" />
        </div>
        <p>{DEMO_DECISION.question}</p>
        <p class="meta">版本 {DEMO_DECISION_DRAFT.expectedRev}</p>
        <div class="option-list" role="radiogroup" aria-label="决策选项">
          {DEMO_DECISION.options.map((option) => (
            <button
              key={option.id}
              type="button"
              role="radio"
              class="option"
              aria-checked={option.id === choice}
              disabled={submitted}
              onClick={() => decisionStore.update((state) => ({ ...state, choice: option.id }))}
            >
              <span class="option-title">
                {option.title}
                {option.recommended && <span class="pill pill-accent">推荐</span>}
              </span>
              <span class="muted small">{option.detail}</span>
            </button>
          ))}
        </div>
        <label class="form-field">
          <span>批注（可选，驳回时会带入下一轮）</span>
          <textarea
            rows={2}
            maxLength={NOTE_LIMIT}
            value={note}
            disabled={submitted}
            onInput={(event) => decisionStore.update((state) => ({ ...state, note: event.currentTarget.value }))}
          />
        </label>
      </section>

      {submitted ? (
        <section class="card receipt" role="status">
          <strong>已提交：{selected.title}</strong>
          <p class="muted">
            版本 {DEMO_DECISION_DRAFT.expectedRev}
            {note.trim() !== '' && ` · 批注 ${note.trim().length} 字`}
          </p>
        </section>
      ) : (
        <SlideConfirm label={`滑动确认：${selected.title}`} onConfirm={confirm} />
      )}
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

interface LiveDraft {
  readonly choice: string | null;
  readonly note: string;
  readonly done: boolean;
  /** 已提交的回执（标题、版本与实际提交的批注字数）：随后的 decision.resolved 不再携带可选项时，回执照样保留。 */
  readonly receipt: { readonly title: string; readonly rev: number; readonly noted: number } | null;
}

const EMPTY_DRAFT: LiveDraft = { choice: null, note: '', done: false, receipt: null };

function LiveDecision() {
  const item = useSelectedItem();
  if (!item) {
    return (
      <Screen id="decision" back="inbox">
        <NoSelection what="待拍板事项" />
      </Screen>
    );
  }
  return <LiveDecisionCard key={item.card.runId} item={item} />;
}

function LiveDecisionCard({ item }: { readonly item: LiveItem }) {
  const runId = item.card.runId;
  const [fresh, patch] = useLiveDraft(`decision:${runId}`, EMPTY_DRAFT);
  const busy = useFlowBusy('decision');
  const device = useLiveDevice();
  const detail = liveDetailOf(item.event);
  // 可选项只来自电脑冻结的列表，且已剔除弱隔离运行（只能在电脑上确认）；「本次运行不限预算」须经 unlimitedEligible()。
  const unlimitedOk = unlimitedEligible(item, device, detail.options);
  const options = detail.options.filter((option) => option.id !== UNLIMITED_THIS_RUN || unlimitedOk);
  const unlimitedHeld = !item.desktopOnly && !unlimitedOk && detail.options.some((option) => option.id === UNLIMITED_THIS_RUN);
  const fallback = options.find((option) => option.recommended) ?? options[0];
  const selected = options.find((option) => option.id === fresh.choice) ?? fallback;
  const ready = !item.desktopOnly && detail.decisionId !== null && detail.rev !== null && selected !== undefined;
  const onlyBlocked = detail.options.length === 0 && detail.blockedOptions.length > 0;
  // 本次不限只提交选项本身：不附带批注（即使已输入）。
  const noteAllowed = selected?.id !== UNLIMITED_THIS_RUN;

  const submit = async (): Promise<void> => {
    if (!ready || !selected || detail.decisionId === null || detail.rev === null) return;
    const note = noteAllowed ? fresh.note.trim() : '';
    const result = await runConfirmable(
      'decision.resolve',
      {
        runId,
        decisionId: detail.decisionId,
        expectedRev: detail.rev,
        choice: selected.id,
        ...(note === '' ? {} : { note }),
      },
      { title: `决策：${selected.title}`, returnTo: 'decision', target: { runId, action: 'decision' } },
    );
    if (result !== null) {
      patch({ choice: selected.id, done: true, receipt: { title: selected.title, rev: detail.rev, noted: note.length } });
      showToast(`已提交决策：${selected.title}`);
    }
  };

  return (
    <Screen id="decision" back="inbox">
      <section class="card" data-run={runId} data-theme={item.theme.kind ?? undefined}>
        <div class="row">
          <h2 class="card-title">{item.summary.title}</h2>
          <TierBadge tier={ready ? item.summary.tier : 't0'} />
        </div>
        <RetiredNote item={item} />
        <ThemeLine theme={item.theme} />
        {item.summary.detail && <p>{item.summary.detail}</p>}
        {detail.rev !== null && <p class="meta">版本 {detail.rev}</p>}
        {detail.blockedOptions.length > 0 && !item.desktopOnly && (
          <ul class="option-list" aria-label="须在电脑上确认的选项">
            {detail.blockedOptions.map((option) => (
              <li key={option.id} class="option is-blocked" data-choice={option.id} aria-disabled="true">
                <span class="option-title">
                  {option.title}
                  <span class="pill">仅限电脑</span>
                </span>
                <span class="muted small">以弱隔离方式运行须在电脑上确认，手机不提供该选项。</span>
              </li>
            ))}
          </ul>
        )}
        {ready && (
          <>
            <div class="option-list" role="radiogroup" aria-label="决策选项">
              {options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  class="option"
                  aria-checked={option.id === selected?.id}
                  disabled={fresh.done || busy}
                  onClick={() => patch({ choice: option.id })}
                >
                  <span class="option-title">
                    {option.title}
                    {option.recommended && <span class="pill pill-accent">推荐</span>}
                  </span>
                  {option.detail && <span class="muted small">{option.detail}</span>}
                </button>
              ))}
            </div>
            <label class="form-field">
              <span>批注（可选，驳回时会带入下一轮）</span>
              <textarea
                rows={2}
                maxLength={NOTE_LIMIT}
                value={fresh.note}
                disabled={fresh.done || busy || !noteAllowed}
                onInput={(event) => patch({ note: event.currentTarget.value })}
              />
              {!noteAllowed && <span class="muted small">选择「本次运行不限预算」时只提交该选项，不附带批注。</span>}
            </label>
          </>
        )}
        {unlimitedHeld && options.length > 0 && <p class="muted small">{UNLIMITED_T2_MESSAGE}</p>}
      </section>

      <FlowBanner route="decision" />

      {fresh.done ? (
        <section class="card receipt" role="status">
          <strong>已提交：{fresh.receipt?.title ?? selected?.title}</strong>
          <p class="muted">
            版本 {fresh.receipt?.rev ?? detail.rev}
            {(fresh.receipt?.noted ?? 0) > 0 && ` · 批注 ${fresh.receipt?.noted ?? 0} 字`}
          </p>
        </section>
      ) : !ready ? (
        <p class="desk-note" role="note">
          {onlyBlocked && !item.desktopOnly
            ? WEAK_ISOLATION_REASON
            : unlimitedHeld && options.length === 0
              ? UNLIMITED_T2_MESSAGE
              : readOnlyText(item)}
        </p>
      ) : busy ? (
        <p class="muted" role="status">
          正在提交…
        </p>
      ) : (
        <SlideConfirm
          key={`${runId}-${selected?.id}`}
          label={`滑动确认：${selected?.title ?? ''}`}
          onConfirm={() => {
            void submit();
          }}
        />
      )}
    </Screen>
  );
}
