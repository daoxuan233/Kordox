/**
 * D4 对抗审查弹层（M2-FE-03 · m2-plan §3.3 / §1.4 · prototype「对抗审查」）。
 *
 * - 触发按钮文案：总闸开 →「对抗审查 n/3」（n = 开启的 R1/R2/R3 数）；总闸关 →「审查已关（留独立方案）」。
 * - 弹层：总闸开关 + R1 / R2 / R3 分项开关（`role="switch"`）+ R3 上限分段「1 轮 / 2 轮」+ 铁律说明。
 *   总闸关闭时分项开关置灰（disabled），但 aria-checked 仍是各自保存的取值——**不清零**，重新打开总闸后原样恢复。
 * - 单一数据源：直接读写 src/state/review.ts 的 useReviewStore（与编排画布门禁共用同一个 zustand 切片），
 *   任何一侧的修改都在同一次 React 提交内反映到另一侧（M2-DoD-05）；落库由 review store 300 ms 防抖完成。
 * - 焦点管理（FA-15）：打开后焦点进入总闸开关；Esc 关闭并把焦点交还触发按钮（preventDefault，不连带关闭抽屉）；
 *   点击弹层外部关闭。输入法组字期间不处理按键（FA-07）。
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent, type Ref } from 'react';
import { ShieldCheck, ShieldOff, Sparkles } from 'lucide-react';
import { Icon } from '../Icon';
import type { R3Limit, ReviewConfig } from '../../ipc/types';
import { useReviewStore } from '../../state/review';
import {
  D4_IRON_RULE,
  REVIEW_GATES,
  activeGateCount,
  reviewTriggerLabel,
  type ReviewGateKey,
} from './orchestrationModel';
import { Segmented } from './Segmented';

interface GateSwitchProps {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  testId: string;
  buttonRef?: Ref<HTMLButtonElement>;
  onToggle: () => void;
}

function GateSwitch({ label, hint, checked, disabled = false, testId, buttonRef, onToggle }: GateSwitchProps) {
  const hintId = useId();
  return (
    <button
      ref={buttonRef}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={hintId}
      disabled={disabled}
      className={`cmp-switch${checked ? ' is-on' : ''}${disabled ? ' is-off' : ''}`}
      data-testid={testId}
      data-checked={checked}
      onClick={onToggle}
    >
      <span className="cmp-switch-track" aria-hidden="true">
        <span className="cmp-switch-thumb" />
      </span>
      <span className="cmp-switch-body">
        <span className="cmp-switch-label">{label}</span>
        <span className="cmp-switch-hint" id={hintId}>
          {hint}
        </span>
      </span>
      <span className="cmp-switch-state" aria-hidden="true">
        {checked ? '开' : '关'}
      </span>
    </button>
  );
}

const R3_LIMIT_OPTIONS = [
  { value: '1', label: '1 轮' },
  { value: '2', label: '2 轮' },
] as const;

export interface ReviewPopoverProps {
  /** 例如无会话 / 后端未就绪时禁用触发按钮（配置本身仍保存在 review store）。 */
  disabled?: boolean;
}

export function ReviewPopover({ disabled = false }: ReviewPopoverProps) {
  const review = useReviewStore((state) => state.review);
  const setReview = useReviewStore((state) => state.setReview);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const masterRef = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();
  const titleId = useId();
  const ruleId = useId();

  const label = reviewTriggerLabel(review);
  const gatesLocked = !review.master;
  const r3LimitLocked = !review.master || !review.r3;

  // 点击弹层外部关闭
  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event: MouseEvent): void => {
      if (wrapRef.current && event.target instanceof Node && !wrapRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open]);

  // 打开后焦点进入总闸开关
  useEffect(() => {
    if (open) masterRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const close = (): void => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault(); // 不让全局 Esc 顺带关闭抽屉
      event.stopPropagation();
      close();
    }
  };

  const toggleGate = (key: ReviewGateKey): void => {
    if (!review.master) return; // 置灰时不改值（disabled 按钮本身也不会触发）
    const patch: Partial<ReviewConfig> =
      key === 'r1' ? { r1: !review.r1 } : key === 'r2' ? { r2: !review.r2 } : { r3: !review.r3 };
    setReview(patch);
  };

  return (
    <div className="cmp-review-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`cmp-review-trigger ${review.master ? 'is-on' : 'is-off'}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={
          review.master
            ? `对抗审查：已开启 ${activeGateCount(review)} 项审查（交付审查最多 ${review.r3Limit} 轮），与编排画布同步`
            : `审查总开关已关闭：跳过全部审查，但${D4_IRON_RULE}`
        }
        data-testid="composer-review-trigger"
        data-master={review.master}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={review.master ? ShieldCheck : ShieldOff} size="xs" />
        <span className="cmp-review-trigger-label">{label}</span>
      </button>

      {open && (
        <div
          id={panelId}
          className="cmp-review-pop"
          role="dialog"
          aria-modal="false"
          aria-labelledby={titleId}
          aria-describedby={ruleId}
          data-testid="composer-review-pop"
          onKeyDown={onPanelKeyDown}
        >
          <div className="crp-head">
            <strong id={titleId}>对抗审查</strong>
            <span>与编排画布同步 · 下次编排协作时生效</span>
          </div>

          <GateSwitch
            buttonRef={masterRef}
            label="总闸"
            hint={review.master ? '按下方分项执行 R1 / R2 / R3 审阅' : '已关：跳过全部审阅，分项取值保留'}
            checked={review.master}
            testId="review-master"
            onToggle={() => setReview({ master: !review.master })}
          />

          <div
            className={`crp-gates${gatesLocked ? ' is-locked' : ''}`}
            role="group"
            aria-label="分项门禁"
            data-testid="review-gates"
          >
            {REVIEW_GATES.map((gate) => (
              <GateSwitch
                key={gate.key}
                label={gate.label}
                hint={gate.hint}
                checked={review[gate.key]}
                disabled={gatesLocked}
                testId={`review-${gate.key}`}
                onToggle={() => toggleGate(gate.key)}
              />
            ))}
            {gatesLocked && (
              <p className="crp-locked-note">总闸关闭：R1 / R2 / R3 置灰并保留各自取值，重新打开总闸后原样恢复。</p>
            )}
          </div>

          <div className="crp-row">
            <span className="crp-row-label" aria-hidden="true">
              R3 上限
            </span>
            <Segmented
              label="R3 上限"
              value={String(review.r3Limit) as '1' | '2'}
              options={R3_LIMIT_OPTIONS}
              disabled={r3LimitLocked}
              testId="review-r3-limit"
              onChange={(value) => setReview({ r3Limit: (value === '1' ? 1 : 2) satisfies R3Limit })}
            />
            <span className="crp-row-hint">达上限仍未通过即熔断，等你授权追加（每次 +1 轮）</span>
          </div>

          <p className="crp-rule" id={ruleId} data-testid="review-iron-rule">
            <Icon icon={Sparkles} size="xs" />
            <span className="crp-rule-tag">铁律</span>
            <span className="crp-rule-text">{D4_IRON_RULE}</span>
          </p>
        </div>
      )}
    </div>
  );
}
