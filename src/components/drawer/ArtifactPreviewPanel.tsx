/**
 * 产物完整只读预览（FE-06 · CP §8.3 · 定稿 §9.1 FE-06 · N-1 / N-6 / FA-08）。
 *
 * - 读取：`ipc.artifactRead({ projectId, relPath })`，**省略 maxPreviewBytes**（后端缺省：文本 2 MiB、图片 8 MiB；
 *   绝不传 0）。每次打开（target.nonce 变化）或「重新读取」都会重新请求。
 * - 校验徽章：前端用 @noble/hashes 复算 SHA-256（规则见 artifactVerify.ts），与后端全文件流式哈希比对：
 *   一致 →「✓ 与磁盘一致（后端流式哈希 = 前端复算）」；不一致 → 显式告警；utf8Lossy / 截断 / 超大图片 / 二进制
 *   都明确标注「未复算」的原因，绝不冒充一致。
 * - 文本：行号 + 等宽字体 + 长行横向滚动（行号栏与正文各是一个文本节点，React 转义，无 innerHTML）。
 * - 图片：棋盘格衬底居中 + onLoad 读取 naturalWidth × naturalHeight；SVG 也只走 <img src="data:image/svg+xml;base64,…">，
 *   不内联 XML、不执行脚本。超过 8 MiB（content = null）只显示元信息卡片。
 * - 二进制：只显示大小、MIME、后端全文件 SHA-256（一键复制）与只读说明；绝不尝试文本解码或 DOM 渲染。
 * - 快捷操作：复制路径 · 复制 SHA-256 · 引用到 Composer（仅当前会话与文件同项目时可用）。
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  AtSign,
  Binary,
  Check,
  Copy,
  FileImage,
  FileText,
  Info,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  type LucideIcon,
} from 'lucide-react';
import { Icon } from '../Icon';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import { LIMITS, type ArtifactContent, type ArtifactKind } from '../../ipc/types';
import type { ArtifactOpenSource, ArtifactTarget } from '../../state/artifacts';
import { useWorkspaceStore } from '../../state/projects';
import { useCopyFeedback, type CopyState } from '../chat/useCopyFeedback';
import { ErrorCard } from '../common/ErrorCard';
import {
  countLines,
  formatBytes,
  formatExactBytes,
  imageDataUrl,
  isSvgMime,
  lineNumberText,
  verifyArtifact,
  verifyBadge,
  type VerifyState,
  type VerifyTone,
} from './artifactVerify';
import { useComposerRef } from './useComposerRef';

type LoadState =
  | { phase: 'loading' }
  | { phase: 'ready'; content: ArtifactContent }
  | { phase: 'error'; error: AppError };

const SOURCE_LABEL: Readonly<Record<ArtifactOpenSource, string>> = {
  ref: '@引用',
  tool: '工具产物',
  file: '项目文件',
};

const KIND_ICON: Readonly<Record<ArtifactKind, LucideIcon>> = {
  text: FileText,
  image: FileImage,
  binary: Binary,
};

const TONE_ICON: Readonly<Record<VerifyTone, LucideIcon>> = {
  ok: ShieldCheck,
  err: ShieldAlert,
  warn: ShieldOff,
  muted: Info,
};

function guessKind(relPath: string): ArtifactKind {
  if (/\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(relPath)) return 'image';
  if (/\.(bin|exe|dll|so|dylib|zip|gz|7z|tar|pdf|wasm)$/i.test(relPath)) return 'binary';
  return 'text';
}

function copyLabel(state: CopyState, idle: string): string {
  if (state === 'done') return '已复制';
  if (state === 'failed') return '复制失败';
  return idle;
}

/* ───────────────────────── 子组件 ───────────────────────── */

function VerifyBadgeView({ state }: { state: VerifyState | null }) {
  const badge = verifyBadge(state);
  return (
    <div
      className={`verify-badge tone-${badge.tone}`}
      role={badge.tone === 'err' ? 'alert' : 'status'}
      data-testid="verify-badge"
      data-verify={state?.status ?? 'pending'}
    >
      <Icon icon={TONE_ICON[badge.tone]} size="sm" />
      <span className="vb-text">
        <strong>{badge.text}</strong>
        {badge.detail && <span className="vb-detail">{badge.detail}</span>}
      </span>
    </div>
  );
}

/** 只读文本：行号栏 + 正文（同字号同行高），容器双向滚动、行号栏横向吸附。 */
function CodeView({ text, relPath }: { text: string; relPath: string }) {
  const lines = useMemo(() => countLines(text), [text]);
  const gutter = useMemo(() => lineNumberText(lines), [lines]);
  return (
    <div
      className="ap-code"
      role="region"
      aria-label={`${relPath} 只读文本（${lines} 行）`}
      tabIndex={0}
      data-testid="artifact-code"
      data-lines={lines}
    >
      <pre className="ap-gutter" aria-hidden="true" data-testid="artifact-gutter">
        {gutter}
      </pre>
      <pre className="ap-text">
        <code>{text}</code>
      </pre>
    </div>
  );
}

/** 只读图片：棋盘格衬底居中；SVG 同样只经 <img>（不内联 XML、不执行脚本）。 */
function ImagePreview({ src, relPath, svg }: { src: string; relPath: string; svg: boolean }) {
  const [dims, setDims] = useState<{ width: number; height: number } | null>(null);
  const [failed, setFailed] = useState(false);
  return (
    <figure className="ap-figure" data-testid="artifact-image">
      <div className={`ap-stage${svg ? ' is-svg' : ''}`}>
        {failed ? (
          <p className="ap-note">浏览器无法解码该图片（内容可能已损坏）；元信息与哈希仍以后端为准。</p>
        ) : (
          <img
            className={`ap-img${svg ? ' is-svg' : ''}`}
            src={src}
            alt={relPath}
            decoding="async"
            draggable={false}
            onLoad={(event) =>
              setDims({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
            }
            onError={() => setFailed(true)}
          />
        )}
      </div>
      <figcaption className="ap-caption">
        <span className="ap-dims" data-testid="artifact-dims">
          {failed
            ? '无法解码'
            : dims === null
              ? '读取像素尺寸…'
              : dims.width > 0 && dims.height > 0
                ? `${dims.width} × ${dims.height} px`
                : '矢量图 · 无固定像素尺寸'}
        </span>
        {svg && (
          <span className="ap-svg-note">
            SVG 仅以 {'<img>'} 只读渲染：不内联 XML、不执行脚本、不加载外部资源
          </span>
        )}
      </figcaption>
    </figure>
  );
}

function MetaRow({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? 'wide' : undefined}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function ArtifactBody({ content, verify }: { content: ArtifactContent; verify: VerifyState | null }) {
  const lines = content.kind === 'text' && content.content !== null ? countLines(content.content) : null;
  const dataUrl = imageDataUrl(content);
  const svg = isSvgMime(content.mime);
  const computed =
    verify !== null && (verify.status === 'match' || verify.status === 'mismatch') ? verify.computed : null;

  return (
    <>
      <VerifyBadgeView state={verify} />

      <dl className="ap-meta">
        <MetaRow label="大小">
          {formatBytes(content.bytes)}
          <span className="ap-sub"> · {formatExactBytes(content.bytes)}</span>
        </MetaRow>
        <MetaRow label="类型">
          {content.mime} · {content.kind}
        </MetaRow>
        <MetaRow label="编码">{content.encoding ?? '—（未传输内容）'}</MetaRow>
        <MetaRow label={content.kind === 'text' ? '行数' : '预览'}>
          {content.kind === 'text'
            ? lines === null
              ? '—'
              : `${lines.toLocaleString('en-US')} 行${content.truncated ? '（已截断）' : ''}`
            : content.kind === 'image'
              ? dataUrl
                ? svg
                  ? 'SVG · <img> 只读'
                  : '整图 base64'
                : '不渲染'
              : '不渲染'}
        </MetaRow>
        <MetaRow label="SHA-256 · 后端全文件流式" wide>
          <code className="ap-sha" data-testid="artifact-sha">
            {content.sha256}
          </code>
        </MetaRow>
        {computed !== null && (
          <MetaRow label="SHA-256 · 前端复算" wide>
            <code className={`ap-sha${verify?.status === 'mismatch' ? ' is-mismatch' : ''}`} data-testid="artifact-sha-computed">
              {computed}
            </code>
          </MetaRow>
        )}
      </dl>

      {content.kind === 'text' &&
        (content.content !== null ? (
          <>
            <CodeView text={content.content} relPath={content.relPath} />
            {content.truncated && (
              <p className="ap-note">
                已截断：仅显示前 {formatBytes(LIMITS.artifactTextPreviewMaxBytes)}（全文件 {formatBytes(content.bytes)}）。
                上方 SHA-256 为后端对全文件的流式哈希，前端未复算。
              </p>
            )}
          </>
        ) : (
          <p className="ap-note">后端未返回文本内容。</p>
        ))}

      {content.kind === 'image' &&
        (dataUrl !== null ? (
          <ImagePreview src={dataUrl} relPath={content.relPath} svg={svg} />
        ) : (
          <div className="ap-card" data-testid="artifact-image-meta">
            <Icon icon={FileImage} size="sm" />
            <p>
              {content.content === null && content.truncated
                ? `图片超过 ${formatBytes(LIMITS.artifactImagePreviewMaxBytes)} 预览上限：后端未传输内容，这里不渲染 <img>，只展示元信息与全文件 SHA-256。`
                : '图片内容无法安全预览（MIME 或编码不符合只读预览白名单），只展示元信息。'}
            </p>
          </div>
        ))}

      {content.kind === 'binary' && (
        <div className="ap-card" data-testid="artifact-binary">
          <Icon icon={Binary} size="sm" />
          <p>
            二进制文件只读：前端不做文本解码、不渲染内容、不在 DOM 中执行。上方为大小、MIME 与后端全文件 SHA-256
            （可一键复制），如需查看请用外部工具打开。
          </p>
        </div>
      )}
    </>
  );
}

/* ───────────────────────── 面板 ───────────────────────── */

export function ArtifactPreviewPanel({ target }: { target: ArtifactTarget }) {
  const project = useWorkspaceStore((state) => state.projects.find((p) => p.id === target.projectId));
  const [state, setState] = useState<LoadState>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [pathCopy, copyPath] = useCopyFeedback();
  const [shaCopy, copySha] = useCopyFeedback();
  const ref = useComposerRef(target.projectId);
  const referenced = ref.isReferenced(target.relPath);

  useEffect(() => {
    let active = true;
    setState({ phase: 'loading' });
    // 省略 maxPreviewBytes：后端缺省即文本 2 MiB / 图片 8 MiB 上限（绝不传 0）
    ipc.artifactRead({ projectId: target.projectId, relPath: target.relPath }).then(
      (content) => {
        if (active) setState({ phase: 'ready', content });
      },
      (error: unknown) => {
        if (active) setState({ phase: 'error', error: toAppError(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [target.projectId, target.relPath, target.nonce, attempt]);

  // 前端复算放到下一个宏任务：先渲染元信息与内容，再给出校验徽章（8 MiB 图片约数十毫秒，不阻塞首帧）
  const content = state.phase === 'ready' ? state.content : null;
  const [verified, setVerified] = useState<{ content: ArtifactContent; result: VerifyState } | null>(null);
  useEffect(() => {
    if (content === null) return;
    const timer = setTimeout(() => {
      let result: VerifyState;
      try {
        result = verifyArtifact(content);
      } catch (error) {
        result = { status: 'invalid', reason: error instanceof Error ? error.message : String(error) };
      }
      setVerified({ content, result });
    }, 0);
    return () => clearTimeout(timer);
  }, [content]);
  const verify = verified !== null && verified.content === content ? verified.result : null;

  const kind = content?.kind ?? guessKind(target.relPath);

  return (
    <section
      className="ap"
      aria-label={`产物预览：${target.relPath}`}
      data-path={target.relPath}
      data-kind={content?.kind ?? 'pending'}
      data-phase={state.phase}
      data-verify={verify?.status ?? 'pending'}
      aria-busy={state.phase === 'loading' || (content !== null && verify === null)}
    >
      <header className="ap-head">
        <span className="empty-icon sm" aria-hidden="true">
          <Icon icon={KIND_ICON[kind]} size="sm" />
        </span>
        <div className="ap-title">
          <strong title={target.relPath}>{target.relPath}</strong>
          <span>
            {project?.name ?? '未知项目'} · {SOURCE_LABEL[target.source]}
          </span>
        </div>
      </header>

      <div className="ap-actions" role="toolbar" aria-label="产物快捷操作">
        <button
          type="button"
          className="mini-btn"
          onClick={() => void copyPath(target.relPath)}
          title={`复制项目内相对路径：${target.relPath}`}
        >
          <Icon icon={pathCopy === 'done' ? Check : Copy} size="xs" />
          {copyLabel(pathCopy, '复制路径')}
        </button>
        <button
          type="button"
          className="mini-btn"
          disabled={content === null}
          onClick={() => {
            if (content !== null) void copySha(content.sha256);
          }}
          title="复制后端对全文件流式计算的 SHA-256"
        >
          <Icon icon={shaCopy === 'done' ? Check : Copy} size="xs" />
          {copyLabel(shaCopy, '复制 SHA-256')}
        </button>
        <button
          type="button"
          className={`mini-btn ap-ref${referenced ? ' is-on' : ''}`}
          disabled={ref.blockedReason !== null}
          aria-pressed={referenced}
          onClick={() => ref.add(target.relPath)}
          title={
            ref.blockedReason ??
            (referenced
              ? `已在「${ref.sessionTitle ?? '当前会话'}」的 @引用 中`
              : `加入「${ref.sessionTitle ?? '当前会话'}」的 Composer @引用（只写相对路径，不内联内容）`)
          }
        >
          <Icon icon={referenced ? Check : AtSign} size="xs" />
          {referenced ? '已引用' : '引用到 Composer'}
        </button>
      </div>

      {state.phase === 'loading' && (
        <div className="ap-loading" aria-label="正在读取产物">
          <span className="skeleton-block line" />
          <span className="skeleton-block ap-skel-meta" />
          <span className="skeleton-block ap-skel-body" />
        </div>
      )}

      {state.phase === 'error' && (
        <ErrorCard
          error={state.error}
          where="产物抽屉 · artifact_read"
          compact
          retryMode="always"
          retryLabel="重新读取"
          onRetry={() => setAttempt((n) => n + 1)}
        />
      )}

      {state.phase === 'ready' && <ArtifactBody content={state.content} verify={verify} />}
    </section>
  );
}
