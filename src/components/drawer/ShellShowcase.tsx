/**
 * 壳层组件样例（FE-02 起 · FE-06 迁入 drawer/）：四种语气的 Toast、典型 ErrorCard（U-01 锁 / BRIDGE_* /
 * FAILED_PRECONDITION）与 ErrorBoundary 的「崩溃 → 重试恢复」演示，供 VER-FE 目视验收。
 * 从运行状态卡的「壳层组件样例」或抽屉顶栏的面板切换进入（showcase 面板不写入 URL）。
 */

import { useState } from 'react';
import { Bomb } from 'lucide-react';
import { Icon } from '../Icon';
import { AppError } from '../../ipc/errors';
import { toast, type ToastTone } from '../../state/toast';
import { useUiStore } from '../../state/ui';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { ErrorCard } from '../common/ErrorCard';

const SAMPLE_ERRORS: readonly AppError[] = [
  new AppError('LOCAL_ANTHROPIC_FORBIDDEN', 'U-01：Claude（anthropic）模型禁止在本机运行', {
    detail: { alias: 'opus', node: 'local-win', lock: 'L5' },
  }),
  new AppError('BRIDGE_UNAVAILABLE', 'mac-bridge 传输未启用（示例）', {
    detail: { runner: 'mac-bridge' },
    retryable: true,
  }),
  new AppError(
    'AGY_PROXY_PRECONDITION',
    'agy 返回 FAILED_PRECONDITION (400)：多为子进程未拿到代理环境变量（示例）',
    { detail: { executable: 'agy', exitCode: 1 } },
  ),
  new AppError('BRIDGE_RESULT_UNKNOWN', '写请求超时，远端是否已创建任务不确定（示例）', {
    detail: { exitCode: 4 },
    retryable: true,
  }),
];

const TOAST_SAMPLES: ReadonlyArray<{ tone: ToastTone; label: string; title: string; message: string }> = [
  { tone: 'info', label: 'info', title: '已切换到工作看板', message: '视图状态已同步到 URL ?stage=。' },
  { tone: 'success', label: 'success', title: '诊断已复制', message: '内容已脱敏（凭据、用户目录已掩码）。' },
  { tone: 'warn', label: 'warn', title: '设置未能写入数据库', message: '已保存在本地镜像，下次启动仍会生效。' },
  { tone: 'error', label: 'error', title: 'mac-bridge 鉴权失败', message: '请在 sync-console 侧刷新鉴权后复检。' },
];

const TONE_DOT: Readonly<Record<ToastTone, string>> = {
  info: 'run',
  success: 'ok',
  warn: 'warn',
  error: 'err',
};

function Thrower(): never {
  throw new Error('ErrorBoundary 演示：样例区域在渲染时抛出异常');
}

function CrashDemo() {
  const [armed, setArmed] = useState(false);
  return (
    <div className="showcase-crash">
      {armed && <Thrower />}
      <p>点击后该样例区域在渲染时抛出异常，由 ErrorBoundary 兜底；「重试渲染」后恢复为本按钮。</p>
      <button type="button" className="btn-danger btn-sm" onClick={() => setArmed(true)}>
        <Icon icon={Bomb} size="xs" />
        触发渲染异常
      </button>
    </div>
  );
}

export function ShellShowcase() {
  const openModal = useUiStore((state) => state.openModal);
  return (
    <div className="showcase">
      <section className="showcase-section" aria-labelledby="showcase-toast">
        <h4 id="showcase-toast">Toast · 四种语气</h4>
        <div className="showcase-row">
          {TOAST_SAMPLES.map((sample) => (
            <button
              key={sample.tone}
              type="button"
              className="btn-subtle btn-sm"
              onClick={() => toast.push({ tone: sample.tone, title: sample.title, message: sample.message })}
            >
              <span className={`dot ${TONE_DOT[sample.tone]}`} aria-hidden="true" />
              {sample.label}
            </button>
          ))}
        </div>
      </section>

      <section className="showcase-section" aria-labelledby="showcase-errors">
        <h4 id="showcase-errors">ErrorCard · 统一消费 AppError</h4>
        {SAMPLE_ERRORS.map((error) => (
          <ErrorCard
            key={error.code}
            error={error}
            where="壳层组件样例"
            compact
            live={false}
            onRetry={() => toast.info('已重试（示例）', { code: error.code })}
            onOpenNodes={() => openModal('nodes')}
          />
        ))}
      </section>

      <section className="showcase-section" aria-labelledby="showcase-boundary">
        <h4 id="showcase-boundary">ErrorBoundary · 崩溃与恢复</h4>
        <ErrorBoundary name="样例区域">
          <CrashDemo />
        </ErrorBoundary>
      </section>
    </div>
  );
}
