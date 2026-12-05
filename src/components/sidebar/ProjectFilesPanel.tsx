/**
 * 项目文件抽屉面板（FE-03 接线 · FE-06 联动）：侧栏项目 `⋯` →「打开项目文件」（或 `?drawer=files` 时当前会话所属项目）
 * 在右侧抽屉显示。
 *
 * - project_files 分页命令必传 limit（1..=LIMITS.projectFilesPageMax，这里取 FILES_PAGE_LIMIT），按游标「加载更多」。
 * - 只读列表：目录 / 文件、相对路径、大小；遵守 .gitignore 与 5 万项遍历上限（truncated）由后端保证。
 * - FE-06：点击文件 → 在 artifact 抽屉完整只读预览（useArtifactStore.open(…, 'file')，SHA-256 前端复算）；
 *   行尾「+ @引用」→ 加入当前会话的 Composer 草稿（仅当前会话与该项目一致时可用），Toast 与按钮态给出反馈。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AtSign, Check, File as FileGlyph, Folder, GitBranch } from 'lucide-react';
import { Icon } from '../Icon';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import { LIMITS, type FileEntry, type Project } from '../../ipc/types';
import { useArtifactStore } from '../../state/artifacts';
import { ErrorCard } from '../common/ErrorCard';
import { useComposerRef } from '../drawer/useComposerRef';

/** 每页条数（≤ LIMITS.projectFilesPageMax = 200）。 */
export const FILES_PAGE_LIMIT = Math.min(50, LIMITS.projectFilesPageMax);

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

interface FilesState {
  status: 'loading' | 'ready' | 'error';
  items: FileEntry[];
  nextCursor: string | null;
  truncated: boolean;
  error: AppError | null;
  loadingMore: boolean;
}

const INITIAL: FilesState = {
  status: 'loading',
  items: [],
  nextCursor: null,
  truncated: false,
  error: null,
  loadingMore: false,
};

export function ProjectFilesPanel({ project }: { project: Project }) {
  const [state, setState] = useState<FilesState>(INITIAL);
  const requestRef = useRef(0);
  const openArtifact = useArtifactStore((s) => s.open);
  const previewing = useArtifactStore((s) =>
    s.target !== null && s.target.projectId === project.id ? s.target.relPath : null,
  );
  const ref = useComposerRef(project.id);

  const fetchPage = useCallback(
    async (cursor: string | null) => {
      requestRef.current += 1;
      const request = requestRef.current;
      try {
        const page = await ipc.projectFiles({
          projectId: project.id,
          limit: FILES_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        });
        if (request !== requestRef.current) return;
        setState((prev) => ({
          status: 'ready',
          items: cursor ? [...prev.items, ...page.items] : page.items,
          nextCursor: page.nextCursor,
          truncated: page.truncated,
          error: null,
          loadingMore: false,
        }));
      } catch (error) {
        if (request !== requestRef.current) return;
        setState((prev) => ({
          ...prev,
          status: cursor ? prev.status : 'error',
          error: toAppError(error),
          loadingMore: false,
        }));
      }
    },
    [project.id],
  );

  useEffect(() => {
    setState(INITIAL);
    void fetchPage(null);
    return () => {
      requestRef.current += 1; // 切换项目 / 卸载：丢弃仍在途的响应
    };
  }, [fetchPage]);

  return (
    <div className="files-panel" data-project={project.id}>
      <div className="files-head">
        <span className="files-head-name">
          <Icon icon={Folder} size="sm" />
          <strong>{project.name}</strong>
        </span>
        <code className="files-path" title={project.rootPath}>
          {project.rootPath}
        </code>
        {project.bridgeProjectId && (
          <span className="pill-badge files-bridge" title="sync-console 项目 ID（远端 Claude 运行时使用）">
            <Icon icon={GitBranch} size="xs" />
            {project.bridgeProjectId}
          </span>
        )}
      </div>

      <p className={`files-ref-hint${ref.blockedReason ? ' is-blocked' : ''}`} data-testid="files-ref-hint">
        <Icon icon={AtSign} size="xs" />
        {ref.blockedReason ?? `点击文件在右侧预览；「+ @引用」加入「${ref.sessionTitle ?? '当前会话'}」的 Composer 草稿。`}
      </p>

      {state.status === 'loading' && (
        <p className="files-note" aria-busy="true">
          正在读取项目文件…
        </p>
      )}

      {state.status === 'error' && state.error && (
        <ErrorCard
          error={state.error}
          where="抽屉 · 项目文件"
          onRetry={() => {
            setState(INITIAL);
            void fetchPage(null);
          }}
          retryMode="always"
          compact
        />
      )}

      {state.status === 'ready' && state.items.length === 0 && <p className="files-note">该项目没有可列出的文件。</p>}

      {state.items.length > 0 && (
        <ul className="file-list" aria-label={`${project.name} 的项目文件`}>
          {state.items.map((entry) => {
            if (entry.kind === 'dir') {
              return (
                <li key={entry.relPath} className="file-row kind-dir" title={entry.relPath}>
                  <span className="file-main">
                    <Icon icon={Folder} size="xs" />
                    <span className="file-path">{entry.relPath}</span>
                  </span>
                </li>
              );
            }
            const current = previewing === entry.relPath;
            const referenced = ref.isReferenced(entry.relPath);
            return (
              <li
                key={entry.relPath}
                className={`file-row kind-file${current ? ' is-current' : ''}`}
                data-path={entry.relPath}
              >
                <button
                  type="button"
                  className="file-main file-open"
                  aria-label={`预览 ${entry.relPath}`}
                  aria-current={current ? 'true' : undefined}
                  title={`在产物抽屉中只读预览：${entry.relPath}`}
                  onClick={() => openArtifact(project.id, entry.relPath, 'file')}
                >
                  <Icon icon={FileGlyph} size="xs" />
                  <span className="file-path">{entry.relPath}</span>
                  <span className="file-size">{formatBytes(entry.bytes)}</span>
                </button>
                <button
                  type="button"
                  className={`file-ref${referenced ? ' is-on' : ''}`}
                  aria-label={referenced ? `${entry.relPath} 已在 @引用 中` : `将 ${entry.relPath} 加入 @引用`}
                  aria-pressed={referenced}
                  disabled={ref.blockedReason !== null}
                  title={ref.blockedReason ?? (referenced ? '已在当前会话的 @引用 中' : '加入当前会话的 Composer @引用')}
                  onClick={() => ref.add(entry.relPath)}
                >
                  {referenced ? <Icon icon={Check} size="xs" /> : <span aria-hidden="true">+</span>}
                  {referenced ? '已引用' : '@引用'}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {state.status === 'ready' && state.error && (
        <p className="files-note is-error" role="status">
          加载更多失败：<code>{state.error.code}</code> {state.error.message}
        </p>
      )}

      {state.status === 'ready' && state.nextCursor && (
        <button
          type="button"
          className="btn-subtle btn-sm files-more"
          disabled={state.loadingMore}
          onClick={() => {
            setState((prev) => ({ ...prev, loadingMore: true, error: null }));
            void fetchPage(state.nextCursor);
          }}
        >
          {state.loadingMore ? '加载中…' : `加载更多（每页 ${FILES_PAGE_LIMIT} 项）`}
        </button>
      )}

      {state.truncated && <p className="files-note">目录过大：后端遍历已达上限，列表被截断。</p>}

      <p className="files-note">
        只读列表（遵守 .gitignore）。预览省略 maxPreviewBytes（文本 2 MiB / 图片 8 MiB 上限），后端全文件 SHA-256
        与前端复算一致时标注「✓ 与磁盘一致」。
      </p>
    </div>
  );
}
