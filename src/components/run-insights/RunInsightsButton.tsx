/**
 * 打开运行洞察侧栏的入口按钮（决策卡、看板组卡复用）。
 *
 * 运行洞察的 store 与侧栏都在独立懒块中：按钮本身只带一个动态导入（悬停 / 聚焦时预取，点击时加载并注册面板），
 * 不把时间线与侧栏代码并入看板或决策卡的静态闭包。
 */

import { Activity } from 'lucide-react';
import { Icon } from '../Icon';
import { lazyChunk } from '../common/lazyChunk';
import { toAppError } from '../../ipc/errors';
import { toast } from '../../state/toast';

export const RUN_INSIGHTS_LABEL = '运行洞察';

const insightsChunk = lazyChunk(() => import('../../state/runInsights'));

function preload(): void {
  insightsChunk.load().then((insights) => insights.preloadRunInsights(), () => undefined);
}

function open(runId: string): void {
  insightsChunk.load().then(
    (insights) => insights.openRunInsights(runId),
    (error: unknown) => {
      const appError = toAppError(error);
      toast.error('运行洞察面板加载失败', { code: appError.code, message: '请稍后重试。' });
    },
  );
}

export function RunInsightsButton({ runId, label = RUN_INSIGHTS_LABEL }: { runId: string; label?: string }) {
  return (
    <button
      type="button"
      className="btn-subtle btn-sm"
      data-testid="ri-open"
      data-run={runId}
      title="查看事件时间线、隔离等级、预算与本地 trace"
      onMouseEnter={preload}
      onFocus={preload}
      onClick={() => open(runId)}
    >
      <Icon icon={Activity} size="xs" />
      {label}
    </button>
  );
}
