import { create } from 'zustand';
import type { WriteIsolationMode } from '../ipc/types';
import { createSettingsSync, type SettingsSync } from './settingsSync';
import { toast } from './toast';

export const WRITE_ISOLATION_SYNC_DELAY_MS = 300;

interface WriteIsolationStore {
  writeIsolation: WriteIsolationMode;
  hydrate(mode?: WriteIsolationMode): void;
  setWriteIsolation(mode: WriteIsolationMode): void;
}

let sync: SettingsSync | undefined;

export const useWriteIsolationStore = create<WriteIsolationStore>()((set, get) => ({
  writeIsolation: 'write_lock',
  hydrate: (mode) => {
    if (!sync) set({ writeIsolation: mode ?? 'write_lock' });
  },
  setWriteIsolation: (writeIsolation) => {
    if (get().writeIsolation === writeIsolation) return;
    sync ??= createSettingsSync({
      delayMs: WRITE_ISOLATION_SYNC_DELAY_MS,
      onError: (error) =>
        toast.error('写隔离设置未保存', { code: error.code, message: error.message }),
    });
    sync.schedule({ writeIsolation });
    set({ writeIsolation });
  },
}));

export function resetWriteIsolationStore(): void {
  sync?.cancel();
  void sync?.dispose();
  sync = undefined;
  useWriteIsolationStore.getState().hydrate();
}
