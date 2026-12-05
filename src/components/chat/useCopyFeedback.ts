/**
 * 复制到剪贴板 + 短暂的「已复制」反馈（taskId / SHA-256 / 核对信息等按钮共用）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { copyText } from '../common/diagnostics';

export type CopyState = 'idle' | 'done' | 'failed';

export const COPY_FEEDBACK_MS = 1800;

export function useCopyFeedback(): [CopyState, (text: string) => Promise<boolean>] {
  const [state, setState] = useState<CopyState>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const copy = useCallback(async (text: string): Promise<boolean> => {
    const ok = await copyText(text);
    setState(ok ? 'done' : 'failed');
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), COPY_FEEDBACK_MS);
    return ok;
  }, []);

  return [state, copy];
}
