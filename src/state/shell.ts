/**
 * 壳层上下文（FE-02）：把启动结果与诊断信息下发给 TopBar / 插槽组件，避免逐层传参。
 * 值由 AppShell 提供；测试可直接用 ShellContext.Provider 注入。
 */

import { createContext, useContext } from 'react';
import type { IpcMode } from '../ipc/client';
import type { AppError } from '../ipc/errors';
import type { BootState, FirstPaintReport, FontSummary } from './boot';

export interface ShellContextValue {
  boot: BootState;
  mode: IpcMode;
  firstPaint: FirstPaintReport | null;
  readyError: AppError | null;
  fonts: FontSummary;
  retryBoot: () => void;
}

const FALLBACK: ShellContextValue = {
  boot: { phase: 'booting' },
  mode: 'tauri',
  firstPaint: null,
  readyError: null,
  fonts: 'pending',
  retryBoot: () => undefined,
};

export const ShellContext = createContext<ShellContextValue>(FALLBACK);

export function useShell(): ShellContextValue {
  return useContext(ShellContext);
}

/** boot 是否已就绪（插槽据此决定是否发起 IPC 请求）。 */
export function useBootReady(): boolean {
  return useContext(ShellContext).boot.phase === 'ready';
}
