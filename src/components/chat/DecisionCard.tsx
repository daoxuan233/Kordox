/**
 * DecisionCard（M2-FE-02 · m2-plan §1.5 / §1.6 / §3.2 · C-14 / C-17 · FA-07 / FA-15）：AwaitingDecision 决策卡。
 *
 * - 选项与 `DecisionView.options` **一一对应**（顺序、label、禁用原因全部来自后端；前端不自造、不隐藏选项）；
 *   推荐项为实心主按钮，`stop` 为危险按钮，其余为次级按钮；选项是语义化按钮组（role="group"）。
 * - `requiresConfirm` 的选项点击后先弹出内联二次确认（role="alertdialog"，Esc / 「返回」取消），确认后才提交。
 * - 批注 ≤ 2000 字（按 Unicode 码点，与后端 §0.7 一致）；IME 安全（FA-07）：组字期间（compositionstart~end、
 *   `isComposing`、keyCode 229）不截断、不响应任何提交快捷键；Ctrl/⌘ + Enter = 确认已弹出的二次确认，或选择唯一推荐项。
 * - 提交：`useOrchestrationStore.getState().decide({ runId, decisionId, rev: decision.rev, choice, options?, note? })`；
 *   `DECISION_STALE` / `ORCH_INVALID_TRANSITION` 时 store 已用 orch_get 刷新快照，这里 Toast 提示并解除提交锁定。
 * - 已处理 / 已失效的卡只显示审计回执（选择、时间、批注），不再有可点击的选项。
 * - R3 熔断卡标题：`Awaiting decision · R3 交付审查达 k/k 轮硬上限（已熔断）`。
 * - `BRIDGE_CONFIRM_REQUIRED` 失败卡：只说明「请在 sync-console 处理后重试该步骤」，**绝不**渲染任何 `--confirm` 类按钮（C-14）。
 * - Q-M2-07：远端步骤的「重试 / 恢复」须先勾选「我已在 sync-console 核对旧任务」，随请求带 `confirmNewRemoteTask`。
 */

import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent,
} from 'react';
import { Gavel, ShieldAlert } from 'lucide-react';
import { Icon } from '../Icon';
import { toAppError } from '../../ipc/errors';
import {
  LIMITS,
  type DecisionOption,
  type DecisionView,
  type OrchDecideOptions,
  type OrchDecideReq,
  type OrchestrationRunView,
  type SpanView,
  type TaskCardView,
} from '../../ipc/types';
import { useOrchestrationStore } from '../../state/orchestration';
import { toast } from '../../state/toast';
import { MarkdownView } from './MarkdownView';
import {
  CHOICE_LABEL,
  DECISION_KIND_LABEL,
  clipCodePoints,
  codePointLength,
  decisionHeadline,
  isBlockedBridgeActionLabel,
  isConfirmRequiredDecision,
  needsRemoteCheck,
  r3FuseRounds,
} from './orchMeta';
import { formatTurnTime } from './spanMeta';
import { BridgeTaskPanel } from './BridgeTaskPanel';
import { confirmationCopy } from '../common/confirmationCopy';

export const DECISION_NOTE_MAX = LIMITS.decisionNoteMaxChars;

/** BRIDGE_CONFIRM_REQUIRED 决策卡的固定说明（不含任何可点击的 --confirm 操作）。 */
export const CONFIRM_REQUIRED_NOTE =
  '远端任务需要人工确认（BRIDGE_CONFIRM_REQUIRED）：请在 sync-console 处理后再重试该步骤。本卡不提供代替你补传确认参数的操作（C-14）。';

function optionClass(option: DecisionOption): string {
  if (option.recommended) return 'btn-solid';
  if (option.choice === 'stop') return 'btn-danger';
  return 'btn-subtle';
}

export interface DecisionCardProps {
  run: OrchestrationRunView;
  decision: DecisionView;
  card?: TaskCardView | null;
  /** 决策锚点 span（anchorSpanId 对应的 span；用于 BRIDGE_CONFIRM_REQUIRED / 远端核对判定）。 */
  anchor?: SpanView | null;
}

export const DecisionCard = memo(function DecisionCard({ run, decision, card = null, anchor = null }: DecisionCardProps) {
  const noteId = useId();
  const hintId = useId();
  const headlineId = useId();
  const [note, setNote] = useState('');
  const [armed, setArmed] = useState<DecisionOption | null>(null);
  const [busy, setBusy] = useState(false);
  const [remoteChecked, setRemoteChecked] = useState(false);
  const [effortMax, setEffortMax] = useState(false);
  const composing = useRef(false);
  const busyRef = useRef(false);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  const interactive = decision.state === 'pending' && run.state === 'awaiting_decision';
  const fuseRounds = decision.kind === 'r3_fuse' ? r3FuseRounds(decision, card, run.reviews) : null;
  const headline = confirmationCopy(decisionHeadline(decision, fuseRounds));
  const confirmRequired = isConfirmRequiredDecision(decision, anchor);
  const guardTriggered = decision.kind === 'step_failure' && (
    decision.context.includes('D16') ||
    decision.context.includes('INTERRUPT_GUARD_TRIGGERED') ||
    anchor?.errorCode === 'INTERRUPT_GUARD_TRIGGERED' ||
    (interactive && run.errorCode === 'INTERRUPT_GUARD_TRIGGERED')
  );
  const needsCheck = decision.options.some((option) => needsRemoteCheck(option.choice, anchor));
  const offersExtraRound = decision.options.some((option) => option.choice === 'authorize_extra_round');
  const noteLength = codePointLength(note);

  // 二次确认弹出后把焦点移到「确认提交」（FA-15：键盘可直接确认或 Esc 返回）
  useEffect(() => {
    if (armed) confirmRef.current?.focus();
  }, [armed]);

  const submit = async (option: DecisionOption): Promise<void> => {
    if (busyRef.current || !interactive || blockedReason(option) !== null) return;
    busyRef.current = true;
    setBusy(true);
    const trimmed = clipCodePoints(note, DECISION_NOTE_MAX).trim();
    const options: OrchDecideOptions = {};
    if (needsRemoteCheck(option.choice, anchor) && remoteChecked) options.confirmNewRemoteTask = true;
    if (option.choice === 'authorize_extra_round' && effortMax) options.effortMax = true;
    const req: OrchDecideReq = {
      runId: run.id,
      decisionId: decision.id,
      rev: decision.rev,
      choice: option.choice,
      ...(Object.keys(options).length > 0 ? { options } : {}),
      ...(trimmed !== '' ? { note: trimmed } : {}),
    };
    try {
      await useOrchestrationStore.getState().decide(req);
      setArmed(null);
      toast.success('决策已提交', { message: `${option.label}（编排器按该选择继续）` });
    } catch (error) {
      const appError = toAppError(error);
      setArmed(null);
      if (appError.is('DECISION_STALE', 'ORCH_INVALID_TRANSITION')) {
        toast.warn('决策卡已过期，已刷新编排快照', {
          code: appError.code,
          message: '该决策已被处理、被替代或版本已变化；请按最新状态重新决策（批注已保留）。',
        });
      } else {
        toast.error('决策提交失败', { code: appError.code, message: appError.message });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const blockedReason = (option: DecisionOption): string | null => {
    if (isBlockedBridgeActionLabel(option.label)) return '该操作不在此处提供';
    if (option.disabledReason) return confirmationCopy(option.disabledReason);
    if (needsRemoteCheck(option.choice, anchor) && !remoteChecked) return '请先勾选「我已在 sync-console 核对旧任务」';
    return null;
  };

  const choose = (option: DecisionOption): void => {
    if (busyRef.current || blockedReason(option) !== null) return;
    if (option.requiresConfirm) {
      setArmed(option);
      return;
    }
    void submit(option);
  };

  const onNoteChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    const value = event.target.value;
    // 组字期间不截断（截断会打断输入法候选）；组字结束后再按码点裁剪
    setNote(composing.current ? value : clipCodePoints(value, DECISION_NOTE_MAX));
  };

  const onCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>): void => {
    composing.current = false;
    setNote(clipCodePoints(event.currentTarget.value, DECISION_NOTE_MAX));
  };

  const onNoteKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // FA-07：输入法组字期间的任何按键（含 Enter）都交给 IME，绝不提交
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && armed) {
      event.preventDefault();
      setArmed(null);
      return;
    }
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    if (armed) {
      void submit(armed);
      return;
    }
    const recommended = decision.options.filter((option) => option.recommended && !isBlockedBridgeActionLabel(option.label));
    if (recommended.length === 1) choose(recommended[0]);
  };

  const chosen = decision.choice
    ? (decision.options.find((option) => option.choice === decision.choice)?.label ?? CHOICE_LABEL[decision.choice])
    : null;
  const resolvedIso =
    decision.resolvedAt !== null && Number.isFinite(decision.resolvedAt)
      ? new Date(decision.resolvedAt).toISOString()
      : undefined;

  return (
    <article
      className={`decision-card kind-${decision.kind} state-${decision.state}${confirmRequired ? ' is-confirm-required' : ''}`}
      data-decision-id={decision.id}
      data-decision-kind={decision.kind}
      data-decision-state={decision.state}
      aria-labelledby={headlineId}
    >
      <header className="dc-head">
        <span className="dc-icon" aria-hidden="true">
          <Icon icon={Gavel} size="xs" />
        </span>
        <h4 className="dc-title" id={headlineId} data-testid="decision-title">
          {headline}
        </h4>
        <span className="dc-kind">{DECISION_KIND_LABEL[decision.kind]}</span>
        {card && <code className="dc-card">{card.cardKey}</code>}
        <span className={`pill-badge ${decision.state === 'pending' ? 'warn' : decision.state === 'resolved' ? 'ok' : ''}`}>
          {decision.state === 'pending' ? '等你拍板' : decision.state === 'resolved' ? '已处理' : '已失效'}
        </span>
      </header>

      {guardTriggered && (
        <div className="dc-guard" role={interactive ? 'alert' : undefined}>
          <Icon icon={ShieldAlert} size="sm" />
          <div>
            <strong>安全守卫已触发</strong>
            <p>安全守卫已实时中止涉及风险命令或路径的步骤。所有已落盘的有效沙箱产出均已保留，未回滚。</p>
            {interactive && <p>请核查产出，再从下方可用选项中选择重编、断点重试或全停。</p>}
          </div>
        </div>
      )}
      {decision.context.trim() !== '' && (
        <div className="dc-context">
          <MarkdownView source={confirmationCopy(decision.context)} />
        </div>
      )}

      {confirmRequired && (
        <p className="dc-blocked-note remedy-note is-boxed" data-testid="decision-confirm-required">
          <Icon icon={ShieldAlert} size="xs" />
          {CONFIRM_REQUIRED_NOTE}
        </p>
      )}
      {anchor?.runner === 'mac-bridge' && anchor.remoteTaskId && (
        <BridgeTaskPanel key={anchor.remoteTaskId} taskId={anchor.remoteTaskId} allowReview={interactive && confirmRequired} />
      )}

      {interactive ? (
        <>
          {(needsCheck || offersExtraRound) && (
            <div className="dc-checks">
              {needsCheck && (
                <label className="dc-check">
                  <input
                    type="checkbox"
                    checked={remoteChecked}
                    disabled={busy}
                    onChange={(event) => setRemoteChecked(event.target.checked)}
                  />
                  我已在 sync-console 核对旧任务{anchor?.remoteTaskId ? `（${anchor.remoteTaskId}）` : ''}，同意新建一个远端任务
                </label>
              )}
              {offersExtraRound && (
                <label className="dc-check">
                  <input
                    type="checkbox"
                    checked={effortMax}
                    disabled={busy}
                    onChange={(event) => setEffortMax(event.target.checked)}
                  />
                  授权追加时，下一次 Codex attempt 的 effort 升为 max（需该别名 max 已实测）
                </label>
              )}
            </div>
          )}

          <div className="dc-options" role="group" aria-label="决策选项" aria-describedby={hintId}>
            {decision.options.map((option) => {
              if (isBlockedBridgeActionLabel(option.label)) {
                return (
                  <span key={option.choice} className="dc-option-blocked" data-choice={option.choice} role="note">
                    远端操作不在此处提供（C-14）
                  </span>
                );
              }
              const reason = blockedReason(option);
              return (
                <button
                  key={option.choice}
                  type="button"
                  className={`${optionClass(option)} dc-option`}
                  data-choice={option.choice}
                  data-recommended={option.recommended ? 'true' : 'false'}
                  data-requires-confirm={option.requiresConfirm ? 'true' : 'false'}
                  disabled={busy || reason !== null}
                  title={reason ?? (option.requiresConfirm ? '需要二次确认' : undefined)}
                  aria-pressed={armed?.choice === option.choice}
                  onClick={() => choose(option)}
                >
                  {option.label}
                  {option.recommended && <span className="dc-rec">推荐</span>}
                </button>
              );
            })}
          </div>
          {decision.options.some((option) => option.disabledReason) && (
            <ul className="dc-reasons">
              {decision.options
                .filter((option) => option.disabledReason && !isBlockedBridgeActionLabel(option.label))
                .map((option) => (
                  <li key={option.choice}>
                    {option.label}：{confirmationCopy(option.disabledReason ?? '')}
                  </li>
                ))}
            </ul>
          )}

          {armed && (
            <div className="confirm-box dc-confirm" role="alertdialog" aria-label={`二次确认：${armed.label}`}>
              <p className="confirm-text">
                <Icon icon={ShieldAlert} size="xs" />
                确认选择「{armed.label}」？将立即提交给编排器（orch_decide · rev {decision.rev}），提交后不可撤回。
              </p>
              <div className="remedy-row">
                <button
                  ref={confirmRef}
                  type="button"
                  className={armed.choice === 'stop' ? 'btn-danger btn-sm' : 'btn-solid btn-sm'}
                  disabled={busy}
                  onClick={() => void submit(armed)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                      event.preventDefault();
                      setArmed(null);
                    }
                  }}
                >
                  {busy ? '提交中…' : '确认提交'}
                </button>
                <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => setArmed(null)}>
                  返回
                </button>
              </div>
            </div>
          )}

          <div className="dc-note-wrap">
            <label className="dc-note-label" htmlFor={noteId}>
              批注（可选，≤ {DECISION_NOTE_MAX.toLocaleString('en-US')} 字，随决策写入审计）
            </label>
            <textarea
              id={noteId}
              className="dc-note"
              rows={2}
              value={note}
              disabled={busy}
              placeholder="说明你的判断依据（会出现在中控汇报与审计回执中）"
              aria-describedby={hintId}
              onChange={onNoteChange}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={onCompositionEnd}
              onKeyDown={onNoteKeyDown}
            />
            <div className="dc-note-foot" id={hintId}>
              <span>Ctrl/⌘ + Enter：确认已弹出的二次确认，或选择唯一推荐项（输入法组字期间不触发）</span>
              <span className={`dc-note-count${noteLength >= DECISION_NOTE_MAX ? ' is-full' : ''}`} data-testid="decision-note-count">
                {noteLength.toLocaleString('en-US')} / {DECISION_NOTE_MAX.toLocaleString('en-US')}
              </span>
            </div>
          </div>
        </>
      ) : (
        <dl className="dc-receipt" data-testid="decision-receipt">
          <div>
            <dt>选择</dt>
            <dd>{chosen ? confirmationCopy(chosen) : decision.state === 'superseded' ? '未选择（已被替代：编排已取消或出现新决策）' : '未记录'}</dd>
          </div>
          <div>
            <dt>时间</dt>
            <dd>
              {resolvedIso ? (
                <time dateTime={resolvedIso} title={resolvedIso}>
                  {formatTurnTime(decision.resolvedAt ?? 0)}
                </time>
              ) : (
                <span className="unrecorded">未记录</span>
              )}
            </dd>
          </div>
          <div>
            <dt>批注</dt>
            <dd>{decision.note && decision.note.trim() !== '' ? decision.note : '（无）'}</dd>
          </div>
          <div>
            <dt>版本</dt>
            <dd>
              <code>rev {decision.rev}</code>
            </dd>
          </div>
        </dl>
      )}
    </article>
  );
});
