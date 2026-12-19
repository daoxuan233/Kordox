/**
 * ErrorCard：统一消费 AppError 的标准错误卡（FE-02 · CP §8.3 / 定稿 §9.3）。
 *
 * - 输入：AppError、后端序列化负载 `{ code, message, detail?, retryable }` 或任意异常（经 toAppError 归一化）。
 * - 展示：语气图标 + 友好中文标题（errorCatalog）+ 错误码徽章 + 来源（后端 / 前端）+ 说明 + 原文 + 操作指引。
 * - 重试：缺省只在 canOfferRetry(error) 时提供（retryable = true）；retryMode = 'always' 用于只读操作的重试
 *   （如重新连接后端）。REMOTE_RESULT_UNKNOWN 与需远端人工批准的 CONFIRMATION_REQUIRED（remote_redispatch）
 *   在任何模式下都不提供重试（C-14）。
 * - 复制诊断：脱敏 JSON（diagnostics.ts），复制结果经 aria-live 播报。
 * - 颜色全部来自 token（FA-01）；图标按钮都带文字或 aria-label（FA-15）。
 */

import { useEffect, useId, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Info,
  Lightbulb,
  Lock,
  OctagonAlert,
  RotateCw,
  Server,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { Icon } from '../Icon';
import { canOfferRetry, isExternalApprovalError, toAppError } from '../../ipc/errors';
import { describeError, type ErrorTone } from './errorCatalog';
import { buildErrorDiagnostics, copyText } from './diagnostics';
import { confirmationCopy } from './confirmationCopy';

const TONE_ICON: Readonly<Record<ErrorTone, LucideIcon>> = {
  error: OctagonAlert,
  warn: TriangleAlert,
  lock: Lock,
  info: Info,
};

/** 永远不提供重试入口的错误码（C-14：禁止重放 tasks create、禁止代替用户补传 --confirm）。 */
/** 结果不明的远端错误不能盲目重试；LEGACY 只读展示历史记录，同样不提供重试。 */
const NEVER_RETRY = ['REMOTE_RESULT_UNKNOWN', 'LEGACY'] as const;

const COPY_FEEDBACK_MS = 2400;

export interface ErrorCardProps {
  /** AppError、后端错误负载或任意异常。 */
  error: unknown;
  /** 覆盖目录中的标题。 */
  title?: string;
  /** 出错位置，写入诊断（如「侧栏 · 项目列表」）。 */
  where?: string;
  onRetry?: () => void;
  /** auto = 仅 retryable 时提供重试；always = 只要传了 onRetry 就提供（仅用于只读操作）。 */
  retryMode?: 'auto' | 'always';
  retryLabel?: string;
  /** 目录建议「打开算力池」时显示该按钮（FE-07 前为 NodesModal 状态位）。 */
  onOpenNodes?: () => void;
  /** 窄容器（侧栏 / 抽屉）使用的紧凑样式。 */
  compact?: boolean;
  /** true（缺省）= role="alert"，挂载即播报；样例展示等静态场景传 false。 */
  live?: boolean;
  className?: string;
}

export function ErrorCard({
  error,
  title,
  where,
  onRetry,
  retryMode = 'auto',
  retryLabel,
  onOpenNodes,
  compact = false,
  live = true,
  className,
}: ErrorCardProps) {
  const appError = toAppError(error);
  const copy = describeError(appError);
  const titleId = useId();
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle');
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetTimer.current !== null) clearTimeout(resetTimer.current);
    },
    [],
  );

  // 需在远端管理端人工批准的确认（remote_redispatch，无本机摘要）在任何模式下都不提供重试（C-14）
  const retryBlocked = appError.is(...NEVER_RETRY) || isExternalApprovalError(appError);
  const showRetry =
    onRetry !== undefined && !retryBlocked && (retryMode === 'always' || canOfferRetry(appError));
  const showNodes = copy.action === 'openNodes' && onOpenNodes !== undefined;
  const showMessage = appError.message.trim() !== '' && appError.message !== appError.code;

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(buildErrorDiagnostics(appError, { where }));
    setCopyState(ok ? 'done' : 'failed');
    if (resetTimer.current !== null) clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setCopyState('idle'), COPY_FEEDBACK_MS);
  };

  const classes = ['error-card', `tone-${copy.tone}`, compact ? 'is-compact' : '', className ?? '']
    .filter(Boolean)
    .join(' ');

  return (
    <section
      className={classes}
      role={live ? 'alert' : 'group'}
      aria-labelledby={titleId}
      data-error-code={appError.code}
    >
      <div className="ec-head">
        <span className="ec-icon" aria-hidden="true">
          <Icon icon={TONE_ICON[copy.tone]} size="sm" />
        </span>
        <h3 className="ec-title" id={titleId}>
          {title ?? copy.title}
        </h3>
        <span className="ec-badges">
          <code className="ec-code" title="错误码">
            {appError.code}
          </code>
          <span className="ec-origin">{appError.origin === 'backend' ? '后端' : '前端'}</span>
        </span>
      </div>

      <p className="ec-body">{copy.body}</p>

      {showMessage && (
        <p className="ec-message">
          <span className="ec-label">原文</span>
          <span className="ec-message-text">{confirmationCopy(appError.message)}</span>
        </p>
      )}

      {copy.hint && (
        <p className="ec-hint">
          <Icon icon={Lightbulb} size="xs" />
          <span>{copy.hint}</span>
        </p>
      )}

      <div className="ec-actions">
        {showRetry && (
          <button type="button" className="btn-solid btn-sm" onClick={onRetry}>
            <Icon icon={RotateCw} size="xs" />
            {retryLabel ?? '重试'}
          </button>
        )}
        {showNodes && (
          <button type="button" className="btn-subtle btn-sm" onClick={onOpenNodes}>
            <Icon icon={Server} size="xs" />
            打开算力池
          </button>
        )}
        <button
          type="button"
          className="btn-subtle btn-sm"
          onClick={() => void handleCopy()}
          aria-describedby={`${titleId}-copy`}
        >
          <Icon icon={copyState === 'done' ? Check : Copy} size="xs" />
          {copyState === 'done' ? '已复制' : '复制诊断'}
        </button>
        <span className="ec-status" id={`${titleId}-copy`} role="status" aria-live="polite">
          {copyState === 'done'
            ? '诊断已复制（已脱敏）'
            : copyState === 'failed'
              ? '复制失败：剪贴板不可用'
              : ''}
        </span>
      </div>
    </section>
  );
}
