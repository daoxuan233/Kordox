/**
 * TranscriptViewer（FE-04 · CP §8.3 / FA-09）：原始 stream-json 的虚拟列表。
 *
 * - 按需分页：展开时才调用 transcript_page，**每次都显式传 limit**（TRANSCRIPT_PAGE_LIMIT = 500，1..=2000）；
 *   滚动接近底部或点击「加载更多」时取下一页（afterSeq = 已加载的最大 seq）。
 * - 定高窗口渲染：行高 TRANSCRIPT_ROW_HEIGHT，视口高 TRANSCRIPT_VIEWPORT_HEIGHT，上下各多渲染 OVERSCAN 行；
 *   任意行数下 DOM 行节点都 ≤ 视口行数 + 2 × OVERSCAN（远小于 FA-09 的 200）。
 * - 头部：stdout / stderr / meta 标签与计数（可筛选）、总行数（后端 transcriptLines 与 tick 取大）、
 *   流末端 SHA-256（后端对 stdout 字节流计算；运行中为「未记录」）与复制按钮。
 * - 行文本按纯文本渲染（React 转义），不解析、不执行任何内容。
 */

import { memo, useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { Check, Copy, Hash, RotateCw } from 'lucide-react';
import { Icon } from '../Icon';
import type { SpanView, TranscriptLine, TranscriptStream } from '../../ipc/types';
import { TRANSCRIPT_PAGE_LIMIT, useChatStore } from '../../state/chat';
import { formatCount } from './spanMeta';
import { useCopyFeedback } from './useCopyFeedback';

export const TRANSCRIPT_ROW_HEIGHT = 20;
export const TRANSCRIPT_VIEWPORT_HEIGHT = 320;
export const TRANSCRIPT_OVERSCAN = 8;
/** 距底部不足该行数时预取下一页。 */
const PREFETCH_ROWS = 40;

type StreamFilter = 'all' | TranscriptStream;

const FILTERS: ReadonlyArray<{ id: StreamFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'stdout', label: 'stdout' },
  { id: 'stderr', label: 'stderr' },
  { id: 'meta', label: 'meta' },
];

/** 计算窗口：[start, end)。纯函数，单测直接覆盖。 */
export function visibleWindow(
  scrollTop: number,
  count: number,
  rowHeight: number = TRANSCRIPT_ROW_HEIGHT,
  viewport: number = TRANSCRIPT_VIEWPORT_HEIGHT,
  overscan: number = TRANSCRIPT_OVERSCAN,
): { start: number; end: number } {
  if (count <= 0) return { start: 0, end: 0 };
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const start = Math.max(0, Math.min(count - 1, first) - overscan);
  const end = Math.min(count, first + Math.ceil(viewport / rowHeight) + overscan);
  return { start, end: Math.max(start, end) };
}

function shortSha(sha: string): string {
  return sha.length > 20 ? `${sha.slice(0, 12)}…${sha.slice(-8)}` : sha;
}

const Row = memo(function Row({ line, top }: { line: TranscriptLine; top: number }) {
  return (
    <div
      role="listitem"
      className={`tv-row s-${line.stream}${line.lossy ? ' is-lossy' : ''}`}
      style={{ top, height: TRANSCRIPT_ROW_HEIGHT }}
      data-seq={line.seq}
    >
      <span className="tv-seq">{line.seq}</span>
      <span className="tv-tag">{line.stream}</span>
      <span className="tv-text" title={line.text.length > 160 ? line.text.slice(0, 2000) : undefined}>
        {line.text}
      </span>
      {line.lossy && (
        <span className="tv-lossy" title="该行含非 UTF-8 字节，已有损解码">
          lossy
        </span>
      )}
    </div>
  );
});

export interface TranscriptViewerProps {
  span: SpanView;
}

export function TranscriptViewer({ span }: TranscriptViewerProps) {
  const cache = useChatStore((state) => state.transcripts[span.id]);
  const tickLines = useChatStore((state) => state.live[span.id]?.tickLines ?? 0);
  const loadTranscript = useChatStore((state) => state.loadTranscript);
  const watchTranscript = useChatStore((state) => state.watchTranscript);
  const syncTranscript = useChatStore((state) => state.syncTranscript);
  const [filter, setFilter] = useState<StreamFilter>('all');
  const [scrollTop, setScrollTop] = useState(0);
  const [copyState, copy] = useCopyFeedback();

  const total = Math.max(span.transcriptLines, tickLines, cache ? cache.lastSeq + 1 : 0);
  const lines = useMemo(() => cache?.lines ?? [], [cache]);
  const loading = cache?.status === 'loading';
  // 后端未到末尾；或运行中的 span 在读到 eof 之后又经 run:transcript-tick 报告了新行
  const hasMore =
    cache !== undefined && cache.status !== 'error' && (!cache.eof || tickLines > cache.lastSeq + 1);

  // 首次展开：读取第一页（limit 必填）；面板打开期间登记补洞订阅（FE-09 · FA-08）：已读到末尾后，
  // tick / agent-event / run:span 报告的新行自动续读，最终与后端一致。被 LRU 淘汰后改为手动「重新读取」，
  // 避免多个面板同时展开时互相淘汰、反复请求。
  const requested = useRef<string | null>(null);
  useEffect(() => {
    requested.current = span.id;
    return watchTranscript(span.id);
  }, [watchTranscript, span.id]);
  // 打开面板时发现本地缓存落后于 span.transcriptLines（含终态的最终行数）→ 续读
  useEffect(() => {
    syncTranscript(span.id, span.transcriptLines - 1);
  }, [syncTranscript, span.id, span.transcriptLines]);
  const evicted = !cache && requested.current === span.id;

  const counts = useMemo(() => {
    const out: Record<TranscriptStream, number> = { stdout: 0, stderr: 0, meta: 0 };
    for (const line of lines) out[line.stream] = (out[line.stream] ?? 0) + 1;
    return out;
  }, [lines]);

  const rows = useMemo(() => (filter === 'all' ? lines : lines.filter((l) => l.stream === filter)), [lines, filter]);
  const { start, end } = visibleWindow(scrollTop, rows.length);
  const innerHeight = rows.length * TRANSCRIPT_ROW_HEIGHT;
  const viewportHeight = Math.min(TRANSCRIPT_VIEWPORT_HEIGHT, Math.max(innerHeight, TRANSCRIPT_ROW_HEIGHT * 3));

  const onScroll = (event: UIEvent<HTMLDivElement>): void => {
    const top = event.currentTarget.scrollTop;
    setScrollTop(top);
    if (hasMore && !loading && top + TRANSCRIPT_VIEWPORT_HEIGHT >= innerHeight - PREFETCH_ROWS * TRANSCRIPT_ROW_HEIGHT) {
      void loadTranscript(span.id);
    }
  };

  const sha = span.transcriptSha256;

  return (
    <section className="transcript" aria-label="原始 stream-json">
      <div className="tv-head">
        <div className="tv-filters" role="group" aria-label="按流筛选">
          {FILTERS.map((item) => {
            const count = item.id === 'all' ? lines.length : counts[item.id];
            return (
              <button
                key={item.id}
                type="button"
                className={`tv-filter f-${item.id}`}
                aria-pressed={filter === item.id}
                onClick={() => {
                  setFilter(item.id);
                  setScrollTop(0);
                }}
              >
                {item.label}
                <span className="tv-count">{formatCount(count)}</span>
              </button>
            );
          })}
        </div>
        <span className="tv-total" data-testid="transcript-total">
          总行数 {formatCount(total)}
        </span>
      </div>

      <div className="tv-sha">
        <span className="tv-sha-label">
          <Icon icon={Hash} size="xs" />
          流末端 SHA-256
        </span>
        {sha ? (
          <>
            <code className="tv-sha-value" title={sha}>
              {shortSha(sha)}
            </code>
            <button
              type="button"
              className="mini-btn"
              onClick={() => void copy(sha)}
              aria-label={copyState === 'done' ? 'SHA-256 已复制' : '复制 SHA-256'}
            >
              <Icon icon={copyState === 'done' ? Check : Copy} size="xs" />
              {copyState === 'done' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
            </button>
          </>
        ) : (
          <span className="unrecorded">未记录（运行结束后由后端对 stdout 字节流计算）</span>
        )}
      </div>

      {cache?.status === 'error' && cache.error ? (
        <div className="tv-error" role="alert">
          <span>
            读取原始流失败：<code>{cache.error.code}</code> {cache.error.message}
          </span>
          <button type="button" className="mini-btn" onClick={() => void loadTranscript(span.id)}>
            <Icon icon={RotateCw} size="xs" />
            重试
          </button>
        </div>
      ) : null}

      {evicted ? (
        <div className="tv-empty">
          <span>原始流缓存已释放（只保留最近 3 个 span）。</span>
          <button type="button" className="mini-btn" onClick={() => void loadTranscript(span.id, { reset: true })}>
            <Icon icon={RotateCw} size="xs" />
            重新读取
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="tv-empty">
          {loading || !cache ? '正在读取原始流…' : total === 0 ? '尚无原始输出' : '当前筛选下没有行'}
        </div>
      ) : (
        <div
          className="tv-viewport"
          style={{ height: viewportHeight }}
          onScroll={onScroll}
          tabIndex={0}
          role="list"
          aria-label={`原始流虚拟列表，共 ${rows.length} 行已加载`}
          data-testid="transcript-viewport"
        >
          <div className="tv-inner" style={{ height: innerHeight }}>
            {rows.slice(start, end).map((line, i) => (
              <Row key={line.seq} line={line} top={(start + i) * TRANSCRIPT_ROW_HEIGHT} />
            ))}
          </div>
        </div>
      )}

      <div className="tv-foot">
        <span>
          已加载 {formatCount(lines.length)} / {formatCount(total)} 行 · 每页 {TRANSCRIPT_PAGE_LIMIT} 行
        </span>
        {hasMore && (
          <button type="button" className="mini-btn" disabled={loading} onClick={() => void loadTranscript(span.id)}>
            {loading ? '读取中…' : '加载更多'}
          </button>
        )}
      </div>
    </section>
  );
}
