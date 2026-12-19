/**
 * smdp · 顶栏模型独立性胶囊（'topbar.capsule'）。
 *
 * - 显示本次运行的模型独立性等级（良好 / 偏低 / 待评估）与一句自然中文原因；只用设计 token 着色。
 * - 无障碍：外层 role="status" + aria-live="polite"（等级或原因变化时朗读）；胶囊本身是按钮，可经 Tab 聚焦，
 *   Enter / Space 展开说明，Esc 收起并把焦点归还胶囊，aria-expanded 随展开状态同步。
 * - 展开说明给出已启用的补偿措施与「更换审查席位」建议入口：经宿主 ctx.openSeatSection() 跳到画布中对应节点的
 *   席位小节（本组件不操作路由、不直接写宿主 store）。
 * - 永不阻断任何操作：说明浮层不是模态、不截获焦点，点击胶囊以外的位置即收起。
 */

import './capsule.css';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { describeIndependence } from './independence';

export const SEAT_SWITCH_LABEL = '更换审查席位';

export default function IndependenceCapsule({ ctx }: SlotExtensionProps<'topbar.capsule'>) {
  const { smdp, openSeatSection } = ctx;
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  // 点击胶囊以外的位置收起说明（不抢焦点）
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  if (smdp === null) return null;
  const view = describeIndependence(smdp);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape' || !open || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    pillRef.current?.focus();
  };

  return (
    <div
      ref={rootRef}
      className={`smdp-capsule tone-${view.tone}`}
      data-testid="independence-capsule"
      data-smdp-level={smdp.level ?? 'none'}
      data-tone={view.tone}
      onKeyDown={onKeyDown}
    >
      <span className="smdp-capsule-status" role="status" aria-live="polite">
        <button
          ref={pillRef}
          type="button"
          className="smdp-pill"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={`模型独立性：${view.grade}。${view.reason}`}
          title={view.reason}
          onClick={() => setOpen((value) => !value)}
        >
          <span className={`dot ${view.dot}`} aria-hidden="true" />
          <span className="smdp-pill-text">模型独立性 · {view.grade}</span>
        </button>
      </span>
      <div id={panelId} className="smdp-popover" role="region" aria-label="模型独立性说明" hidden={!open}>
        <p className="smdp-reason" data-testid="independence-reason">
          {view.reason}
        </p>
        <p className="smdp-muted">{view.measures}</p>
        {view.notes.map((note) => (
          <p key={note} className="smdp-muted">
            {note}
          </p>
        ))}
        <p className="smdp-muted">这只是提醒，不会阻止你继续任何操作。</p>
        <button
          type="button"
          className="btn-subtle btn-sm"
          onClick={() => {
            setOpen(false);
            openSeatSection();
          }}
        >
          {SEAT_SWITCH_LABEL}
        </button>
      </div>
    </div>
  );
}
