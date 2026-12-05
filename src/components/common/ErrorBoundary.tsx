/**
 * ErrorBoundary（FE-02）：React 渲染异常兜底，渲染可恢复的崩溃卡。
 *
 * - 每个壳层区域（侧栏 / 主工作区 / 抽屉 / 模态）各包一层：一个区域崩溃不会拖垮整个应用。
 * - 崩溃卡提供「重试渲染」（清除错误并以新 key 重新挂载子树）与「复制错误详情」（脱敏 JSON，含组件栈前 12 行）。
 * - resetKeys 变化时自动恢复（例如切换视图后主工作区重新渲染）。
 * - variant = 'page'（main.tsx 顶层兜底）：渲染整页崩溃卡，并保留 #app-root 诊断属性：
 *   data-app-state="crashed" 与 data-screen-ready="true"，截图脚本不会空等，且崩溃会如实写进截图清单。
 */

import { Component, Fragment, useEffect, useId, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { Bug, Check, Copy, RotateCw } from 'lucide-react';
import { Icon } from '../Icon';
import { buildCrashDiagnostics, copyText } from './diagnostics';

export interface CrashFallbackProps {
  name: string;
  error: Error;
  componentStack: string | null;
  reset: () => void;
  variant: 'region' | 'page';
}

export interface ErrorBoundaryProps {
  /** 区域名称（显示在崩溃卡标题与诊断中），如「主工作区」。 */
  name: string;
  children: ReactNode;
  /** 任一值变化时自动清除错误并重新挂载。 */
  resetKeys?: readonly unknown[];
  onReset?: () => void;
  /** 自定义兜底渲染；缺省为 CrashCard。 */
  fallback?: (props: CrashFallbackProps) => ReactNode;
  variant?: 'region' | 'page';
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string | null;
  generation: number;
}

function sameKeys(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null, componentStack: null, generation: 0 };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`[ErrorBoundary · ${this.props.name}] 渲染异常`, error, info.componentStack);
    this.setState({ componentStack: info.componentStack ?? null });
  }

  override componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error !== null && !sameKeys(prevProps.resetKeys, this.props.resetKeys)) {
      this.reset();
    }
  }

  reset = (): void => {
    this.props.onReset?.();
    this.setState((state) => ({
      error: null,
      componentStack: null,
      generation: state.generation + 1,
    }));
  };

  override render(): ReactNode {
    const { error, componentStack, generation } = this.state;
    const variant = this.props.variant ?? 'region';
    if (error !== null) {
      const props: CrashFallbackProps = {
        name: this.props.name,
        error,
        componentStack,
        reset: this.reset,
        variant,
      };
      return this.props.fallback ? this.props.fallback(props) : <CrashCard {...props} />;
    }
    return <Fragment key={generation}>{this.props.children}</Fragment>;
  }
}

const COPY_FEEDBACK_MS = 2400;

/** 缺省崩溃卡（与 ErrorCard 同一视觉语言）。 */
export function CrashCard({ name, error, componentStack, reset, variant }: CrashFallbackProps) {
  const titleId = useId();
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(buildCrashDiagnostics(error, componentStack, { where: name }));
    setCopyState(ok ? 'done' : 'failed');
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopyState('idle'), COPY_FEEDBACK_MS);
  };

  const card = (
    <section
      className="error-card tone-error crash-card"
      role="alert"
      aria-labelledby={titleId}
      data-crash-region={name}
    >
      <div className="ec-head">
        <span className="ec-icon" aria-hidden="true">
          <Icon icon={Bug} size="sm" />
        </span>
        <h3 className="ec-title" id={titleId}>
          「{name}」渲染异常
        </h3>
        <span className="ec-badges">
          <code className="ec-code" title="异常类型">
            {error.name || 'Error'}
          </code>
          <span className="ec-origin">界面</span>
        </span>
      </div>
      <p className="ec-body">
        {variant === 'page'
          ? '应用界面发生了未处理的异常。可以重试渲染；若反复出现，请复制错误详情反馈给开发者。'
          : '该区域发生了未处理的异常，其余界面不受影响。可以重试渲染；若反复出现，请复制错误详情反馈。'}
      </p>
      {error.message && (
        <p className="ec-message">
          <span className="ec-label">原文</span>
          <span className="ec-message-text">{error.message}</span>
        </p>
      )}
      <div className="ec-actions">
        <button type="button" className="btn-solid btn-sm" onClick={reset}>
          <Icon icon={RotateCw} size="xs" />
          重试渲染
        </button>
        <button type="button" className="btn-subtle btn-sm" onClick={() => void handleCopy()}>
          <Icon icon={copyState === 'done' ? Check : Copy} size="xs" />
          {copyState === 'done' ? '已复制' : '复制错误详情'}
        </button>
        <span className="ec-status" role="status" aria-live="polite">
          {copyState === 'done'
            ? '错误详情已复制（已脱敏）'
            : copyState === 'failed'
              ? '复制失败：剪贴板不可用'
              : ''}
        </span>
      </div>
    </section>
  );

  if (variant !== 'page') return <div className="crash-region">{card}</div>;
  return (
    <div
      id="app-root"
      className="app-shell crash-page"
      data-app-state="crashed"
      data-screen-ready="true"
    >
      <div className="crash-page-inner">{card}</div>
    </div>
  );
}
