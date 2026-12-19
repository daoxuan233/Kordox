// T1 滑块确认（IX-1）：Pointer Events 拖动，越过 90% 松手即确认、不足则回弹；
// navigator.vibrate 可用时给触觉反馈；读屏 / 键盘替代：滑块可聚焦（方向键推进、End / Enter 直接确认），
// 另提供显式的按钮确认。状态经 createStore + useStore 持有（不使用组件内 Signal）。

import { createStore, useStore } from '../../app/store';
import { useMemo, useRef } from '../../ui/runtime';

/** 确认阈值：滑过轨道可行程的 90%。 */
export const SLIDE_THRESHOLD = 0.9;
/** 滑块把手宽度（px），与 var(--touch-target) 一致。 */
const KNOB_PX = 44;
const KEY_STEP = 0.1;

interface SlideState {
  readonly progress: number;
  readonly offset: number;
  readonly dragging: boolean;
  readonly done: boolean;
}

const IDLE: SlideState = { progress: 0, offset: 0, dragging: false, done: false };

function buzz(): void {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(12);
}

export interface SlideConfirmProps {
  readonly label: string;
  readonly onConfirm: () => void;
  readonly disabled?: boolean;
}

export function SlideConfirm({ label, onConfirm, disabled = false }: SlideConfirmProps) {
  const store = useMemo(() => createStore<SlideState>(IDLE), []);
  const progress = useStore(store, (state) => state.progress);
  const offset = useStore(store, (state) => state.offset);
  const dragging = useStore(store, (state) => state.dragging);
  const done = useStore(store, (state) => state.done);
  const trackRef = useRef<HTMLDivElement>(null);
  const originRef = useRef(0);

  const travel = (): number => Math.max(0, (trackRef.current?.getBoundingClientRect().width ?? 0) - KNOB_PX);

  const confirm = (): void => {
    if (disabled || store.get().done) return;
    store.set({ progress: 1, offset: travel(), dragging: false, done: true });
    buzz();
    onConfirm();
  };

  const advance = (delta: number): void => {
    const next = Math.min(1, Math.max(0, store.get().progress + delta));
    if (next >= SLIDE_THRESHOLD) {
      confirm();
      return;
    }
    store.set({ ...store.get(), progress: next, offset: next * travel() });
  };

  const percent = Math.round(progress * 100);

  return (
    <div class={`slide${done ? ' is-done' : ''}${disabled ? ' is-disabled' : ''}`}>
      <div class="slide-track" ref={trackRef}>
        <span class="slide-fill" style={{ width: `${offset + KNOB_PX}px` }} aria-hidden="true" />
        <span class="slide-label" aria-hidden="true">
          {done ? '已确认' : label}
        </span>
        <div
          class={`slide-knob${dragging ? ' is-dragging' : ''}`}
          role="slider"
          tabIndex={disabled || done ? -1 : 0}
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={done ? '已确认' : `已滑动 ${percent}%`}
          aria-disabled={disabled}
          style={{ transform: `translateX(${offset}px)` }}
          onPointerDown={(event) => {
            if (disabled || store.get().done) return;
            originRef.current = event.clientX - store.get().offset;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            store.set({ ...store.get(), dragging: true });
          }}
          onPointerMove={(event) => {
            const state = store.get();
            if (!state.dragging) return;
            const max = travel();
            const next = max > 0 ? Math.min(max, Math.max(0, event.clientX - originRef.current)) : 0;
            store.set({ ...state, offset: next, progress: max > 0 ? next / max : 0 });
          }}
          onPointerUp={() => {
            const state = store.get();
            if (!state.dragging) return;
            if (state.progress >= SLIDE_THRESHOLD) confirm();
            else store.set(IDLE); // 未越过阈值：松手回弹
          }}
          onPointerCancel={() => {
            if (store.get().dragging) store.set(IDLE);
          }}
          onKeyDown={(event) => {
            if (disabled || store.get().done) return;
            if (event.key === 'ArrowRight' || event.key === 'ArrowUp') advance(KEY_STEP);
            else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') advance(-KEY_STEP);
            else if (event.key === 'End' || event.key === 'Enter') confirm();
            else return;
            event.preventDefault();
          }}
        >
          {done ? '✓' : '→'}
        </div>
      </div>
      {!done && (
        <button type="button" class="btn btn-ghost slide-alt" disabled={disabled} onClick={confirm}>
          无法滑动？改用按钮确认
        </button>
      )}
    </div>
  );
}
