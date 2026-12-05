import { create } from 'zustand';
import { defaultReviewConfig, type ReviewConfig } from '../ipc/types';
import { createSettingsSync, type SettingsSync } from './settingsSync';
import { toast } from './toast';

export const REVIEW_SYNC_DELAY_MS = 300;

interface ReviewStore {
  review: ReviewConfig;
  hydrateReview(review?: ReviewConfig | null): void;
  setReview(patch: Partial<ReviewConfig>): void;
}

function sameReview(a: ReviewConfig, b: ReviewConfig): boolean {
  return a.master === b.master && a.r1 === b.r1 && a.r2 === b.r2 && a.r3 === b.r3 && a.r3Limit === b.r3Limit;
}

let sync: SettingsSync | undefined;
let edited = false;

export const useReviewStore = create<ReviewStore>()((set, get) => ({
  review: defaultReviewConfig(),
  hydrateReview: (review) => {
    if (edited) return;
    const next = { ...defaultReviewConfig(), ...review };
    if (!sameReview(next, get().review)) set({ review: next });
  },
  setReview: (patch) => {
    const review = { ...get().review, ...patch };
    if (sameReview(review, get().review)) return;
    edited = true;
    sync ??= createSettingsSync({
      delayMs: REVIEW_SYNC_DELAY_MS,
      onError: (error) => toast.error('审阅设置未保存', { message: error.message, code: error.code }),
    });
    sync.schedule({ review });
    set({ review });
  },
}));

export function hydrateReview(review?: ReviewConfig | null): void {
  useReviewStore.getState().hydrateReview(review);
}

export function resetReviewStore(): void {
  sync?.cancel();
  void sync?.dispose();
  sync = undefined;
  edited = false;
  useReviewStore.setState({ review: defaultReviewConfig() });
}
