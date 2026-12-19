/**
 * 隔离等级徽标与节点来源标签（依 architecture 既有隔离等级口径：Strong / Standard / Weak）。
 *
 * - 等级只取 span 上报的沙箱强度摘要；未知或缺失显示中性「未知」徽标，绝不默认 Strong；
 * - Weak 用警示色并附「本次以弱隔离运行（已审计）」；
 * - 节点来源只显示「本机」或「远端节点 <控制端化名>」，不显示设备 ID 原文；不使用任何单字母节点徽章。
 */

import type { NodeStatus, SpanView } from '../../ipc/types';
import {
  ISOLATION_HINT,
  ISOLATION_LABEL,
  WEAK_ISOLATION_NOTE,
  isolationLevelOf,
  nodeSourceLabel,
  type IsolationLevel,
} from '../../state/runInsightsModel';
import './runInsights.css';

const TONE: Readonly<Record<IsolationLevel, string>> = {
  Strong: 'ok',
  Standard: '',
  Weak: 'warn',
  unknown: 'is-unknown',
};

export interface IsolationBadgeProps {
  span: SpanView | null | undefined;
  nodes: readonly NodeStatus[] | null | undefined;
}

export function IsolationBadge({ span, nodes }: IsolationBadgeProps) {
  const level = isolationLevelOf(span);
  const node = span ? nodeSourceLabel(span.execNode, nodes) : '节点未上报';
  return (
    <span className="ri-iso" data-isolation={level} data-testid="ri-isolation">
      <span className={`pill-badge ${TONE[level]}`.trim()} title={ISOLATION_HINT[level]} data-testid="ri-isolation-level">
        <span className="sr-only">隔离等级 </span>
        {ISOLATION_LABEL[level]}
      </span>
      <span className="ri-node" data-testid="ri-node-label">
        {node}
      </span>
      {level === 'Weak' && <span className="ri-warn">{WEAK_ISOLATION_NOTE}</span>}
    </span>
  );
}
