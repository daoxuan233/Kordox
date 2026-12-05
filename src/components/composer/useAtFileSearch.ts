/**
 * `@文件` 弹层的数据源（FE-05）：防抖调用 project_files（**必传 limit = AT_FILES_LIMIT**，1..=200），
 * 关键字为空时列出项目首屏文件；切换关键字 / 项目时丢弃在途的过期响应。
 *
 * - query = null 表示弹层关闭：不发请求，状态回到 idle。
 * - 只展示文件（kind = file）：`@引用` 的语义是「把项目内文件的相对路径交给 CLI 自行读取」，不内联内容（CP §5.8）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { FileEntry, ProjectFilesReq } from '../../ipc/types';
import { AT_FILES_LIMIT, AT_SEARCH_DEBOUNCE_MS } from '../../state/composer';

export type AtSearchStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface AtSearchState {
  status: AtSearchStatus;
  /** 当前结果对应的关键字。 */
  query: string;
  items: FileEntry[];
  /** 后端还有下一页（弹层只展示首页，提示继续输入关键字缩小范围）。 */
  hasMore: boolean;
  /** 后端遍历达到上限。 */
  truncated: boolean;
  error: AppError | null;
}

const IDLE: AtSearchState = { status: 'idle', query: '', items: [], hasMore: false, truncated: false, error: null };

function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

/** 构造 project_files 请求：limit 恒显式传入；关键字为空时不带 query。 */
export function atFilesRequest(projectId: string, query: string): ProjectFilesReq {
  const trimmed = query.trim();
  return trimmed === '' ? { projectId, limit: AT_FILES_LIMIT } : { projectId, query: trimmed, limit: AT_FILES_LIMIT };
}

export function useAtFileSearch(
  projectId: string | null,
  query: string | null,
): AtSearchState & { retry: () => void } {
  const [state, setState] = useState<AtSearchState>(IDLE);
  const [nonce, setNonce] = useState(0);
  const requestRef = useRef(0);

  useEffect(() => {
    if (query === null || projectId === null) {
      setState(IDLE);
      return undefined;
    }
    requestRef.current += 1;
    const request = requestRef.current;
    setState((prev) => ({ ...prev, status: 'loading', query, error: null }));
    const timer = setTimeout(() => {
      attempt(() => ipc.projectFiles(atFilesRequest(projectId, query))).then(
        (page) => {
          if (request !== requestRef.current) return;
          const items = Array.isArray(page?.items) ? page.items.filter((entry) => entry.kind === 'file') : [];
          setState({
            status: 'ready',
            query,
            items,
            hasMore: typeof page?.nextCursor === 'string',
            truncated: page?.truncated === true,
            error: null,
          });
        },
        (error: unknown) => {
          if (request !== requestRef.current) return;
          setState({ ...IDLE, status: 'error', query, error: toAppError(error) });
        },
      );
    }, AT_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      requestRef.current += 1; // 关键字 / 项目变化或卸载：丢弃在途响应
    };
  }, [projectId, query, nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, retry };
}
