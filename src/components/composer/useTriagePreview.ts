/**
 * 中控实时评估的数据源（M2-FE-03 · §0.5 #25 · §3.3）：草稿（正文 / `@引用`）或路由（routeMode / pins）变化后
 * **300 ms 防抖**调用 orch_triage_preview（只跑 Rust 规则评分与档位解析，不调用 LLM、不建 span）。
 *
 * - 空草稿（无正文也无 `@引用`）或未启用（非编排发送 / 无会话）：不发请求，状态回到 idle（重置预览）。
 * - 最新请求序列保护：每次依赖变化（或卸载）都会作废在途请求，迟到的旧响应不回写（防乱序）。
 * - paused（路由设置正在写入 Settings）：暂缓评估——请求不带路由，后端从 Settings 读取，写入落定后再发。
 * - 评估进行中保留上一次结果（aria-busy 标示），避免逐字闪烁。
 */

import { useEffect, useRef, useState } from 'react';
import { ipc } from '../../ipc/client';
import { AppError, toAppError } from '../../ipc/errors';
import type { OrchTriagePreviewReq, TriagePreview } from '../../ipc/types';
import { TRIAGE_DEBOUNCE_MS, isTriagePreview } from './orchestrationModel';

export type TriageStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface TriagePreviewState {
  status: TriageStatus;
  preview: TriagePreview | null;
  error: AppError | null;
  /** 当前结果对应的请求（idle 时为 null）。 */
  request: OrchTriagePreviewReq | null;
}

export interface TriagePreviewInput {
  enabled: boolean;
  sessionId: string | null;
  /** 实际将发送的 prompt（resolveOutgoingPrompt 的结果）；null = 空草稿。 */
  prompt: string | null;
  refs: readonly string[];
  /** routeMode + pins 的稳定键：变化即重新评估。 */
  routeKey: string;
  paused?: boolean;
}

export const IDLE_TRIAGE: TriagePreviewState = Object.freeze({
  status: 'idle',
  preview: null,
  error: null,
  request: null,
}) as TriagePreviewState;

function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function useTriagePreview({
  enabled,
  sessionId,
  prompt,
  refs,
  routeKey,
  paused = false,
}: TriagePreviewInput): TriagePreviewState {
  // 以固定顺序序列化作依赖键：同一草稿的新数组 / 新对象不会重复请求
  const key = enabled && sessionId !== null && prompt !== null ? JSON.stringify([sessionId, prompt, refs, routeKey]) : null;
  const [state, setState] = useState<TriagePreviewState>(IDLE_TRIAGE);
  const seqRef = useRef(0);

  useEffect(() => {
    if (key === null) {
      seqRef.current += 1;
      setState(IDLE_TRIAGE);
      return undefined;
    }
    setState((prev) => (prev.status === 'loading' ? prev : { ...prev, status: 'loading' }));
    if (paused) return undefined;
    const [sid, text, list] = JSON.parse(key) as [string, string, string[], string];
    const req: OrchTriagePreviewReq = { sessionId: sid, prompt: text, refs: list };
    seqRef.current += 1;
    const seq = seqRef.current;
    const timer = setTimeout(() => {
      attempt(() => ipc.orchTriagePreview(req)).then(
        (preview) => {
          if (seq !== seqRef.current) return;
          if (!isTriagePreview(preview)) {
            setState({
              status: 'error',
              preview: null,
              error: new AppError('CLIENT_PROTOCOL', 'orch_triage_preview 返回了约定之外的形状'),
              request: req,
            });
            return;
          }
          setState({ status: 'ready', preview, error: null, request: req });
        },
        (error: unknown) => {
          if (seq !== seqRef.current) return;
          setState({ status: 'error', preview: null, error: toAppError(error), request: req });
        },
      );
    }, TRIAGE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      seqRef.current += 1; // 依赖变化或卸载：作废在途请求
    };
  }, [key, paused]);

  return key === null ? IDLE_TRIAGE : state;
}
