/**
 * 全局 Toast 队列（FE-02）。
 *
 * - 四种语气：info / success / warn / error；缺省停留 4 / 3.2 / 6 / 8 秒，durationMs = 0 表示常驻（需手动关闭）。
 * - 计时由 <ToastViewport> 的每一项自行负责（悬停 / 聚焦时暂停，离开后重新计时），store 只保存队列。
 * - 同语气、同标题、同正文的通知不会叠加：已存在时移到最前并重新计时（stamp 自增）。
 * - 最多保留 TOAST_MAX 条，超出时丢弃最早的一条。
 * - 任意模块都可以调用 `toast.*`（不依赖 React 上下文），例如设置同步失败、IPC `app:error` 事件。
 */

import { create } from 'zustand';

export type ToastTone = 'info' | 'success' | 'warn' | 'error';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastInput {
  tone?: ToastTone;
  title: string;
  message?: string;
  /** 错误码徽章（如 AppError.code）。 */
  code?: string;
  /** 停留时长（毫秒）；0 = 常驻；缺省按语气取 TOAST_DEFAULT_DURATION。 */
  durationMs?: number;
  action?: ToastAction;
}

export interface ToastItem {
  id: string;
  tone: ToastTone;
  title: string;
  message: string | null;
  code: string | null;
  durationMs: number;
  action: ToastAction | null;
  /** 每次重新激活（去重命中）时自增，驱动计时器重新开始。 */
  stamp: number;
}

export const TOAST_DEFAULT_DURATION: Readonly<Record<ToastTone, number>> = {
  info: 4000,
  success: 3200,
  warn: 6000,
  error: 8000,
};

export const TOAST_MAX = 4;

interface ToastStore {
  toasts: ToastItem[];
  push(input: ToastInput): string;
  dismiss(id: string): void;
  clear(): void;
}

let seq = 0;

function normalizeDuration(value: number | undefined, tone: ToastTone): number {
  if (value === undefined) return TOAST_DEFAULT_DURATION[tone];
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

export const useToastStore = create<ToastStore>()((set, get) => ({
  toasts: [],

  push: (input) => {
    const tone = input.tone ?? 'info';
    const message = input.message?.trim() ? input.message.trim() : null;
    const existing = get().toasts.find(
      (item) => item.tone === tone && item.title === input.title && item.message === message,
    );
    if (existing) {
      const refreshed: ToastItem = {
        ...existing,
        code: input.code ?? existing.code,
        durationMs: normalizeDuration(input.durationMs, tone),
        action: input.action ?? existing.action,
        stamp: existing.stamp + 1,
      };
      set((state) => ({
        toasts: [refreshed, ...state.toasts.filter((item) => item.id !== existing.id)],
      }));
      return existing.id;
    }
    seq += 1;
    const item: ToastItem = {
      id: `toast-${seq}`,
      tone,
      title: input.title,
      message,
      code: input.code ?? null,
      durationMs: normalizeDuration(input.durationMs, tone),
      action: input.action ?? null,
      stamp: 0,
    };
    set((state) => ({ toasts: [item, ...state.toasts].slice(0, TOAST_MAX) }));
    return item.id;
  },

  dismiss: (id) => {
    if (!get().toasts.some((item) => item.id === id)) return;
    set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }));
  },

  clear: () => set({ toasts: [] }),
}));

type ToneHelper = (title: string, options?: Omit<ToastInput, 'tone' | 'title'>) => string;

function toneHelper(tone: ToastTone): ToneHelper {
  return (title, options = {}) => useToastStore.getState().push({ ...options, tone, title });
}

/** 非 React 代码也可调用的便捷 API。 */
export const toast = {
  push: (input: ToastInput): string => useToastStore.getState().push(input),
  info: toneHelper('info'),
  success: toneHelper('success'),
  warn: toneHelper('warn'),
  error: toneHelper('error'),
  dismiss: (id: string): void => useToastStore.getState().dismiss(id),
  clear: (): void => useToastStore.getState().clear(),
};
