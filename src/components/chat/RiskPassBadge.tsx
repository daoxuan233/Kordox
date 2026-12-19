/**
 * 「带风险通过」徽标（任务卡列表项 / 决策卡卡头 / 画布派发模块共用）——轻量独立模块（M1-F05 · M0·F07 R1 m5）。
 *
 * 只依赖 ./riskFlags（纯函数）与图标；画布分支（DagBoard）直接引用本文件，不再经 TaskFlowCard 把沙箱预览、
 * 合入审阅等重依赖带入画布 chunk。TaskFlowCard 仍原样再导出本组件，既有导入路径保持兼容。
 *
 * - `flags` 为空时不渲染；悬停（title）列出风险条目；屏幕阅读器经徽标内的 sr-only 文本读到条目名称。
 * - 无障碍描述（M0-F03 R1 m2）：徽标是 role="note"，始终经 aria-describedby 关联一段**纯文本描述段落**：
 *   调用方传入 `describedBy`（其风险说明段落的 ID）；未传入时徽标自带一段视觉隐藏的描述段落，逐条给出自然中文说明。
 *   描述目标不能是带 aria-label 的区域——按可访问名称算法，那样的描述会退化为区域名称（如「风险说明」）本身。
 */

import { useId } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Icon } from '../Icon';
import { RISK_PASS_LABEL, riskFlagItems } from './riskFlags';

export function RiskPassBadge({ flags, describedBy }: { flags: readonly string[]; describedBy?: string }) {
  const fallbackId = useId();
  if (flags.length === 0) return null;
  const items = riskFlagItems(flags);
  const summary = items.map((item) => item.label).join('、');
  return (
    <>
      <span
        className="pill-badge warn risk-pass-badge"
        data-testid="risk-pass-badge"
        role="note"
        title={`${RISK_PASS_LABEL}：${summary}`}
        aria-describedby={describedBy ?? fallbackId}
      >
        <Icon icon={ShieldAlert} size="xs" />
        {RISK_PASS_LABEL}
        {items.length > 1 && (
          <span className="risk-pass-count" aria-hidden="true">
            ×{items.length}
          </span>
        )}
        <span className="sr-only">（{summary}）</span>
      </span>
      {describedBy === undefined && (
        <span id={fallbackId} className="sr-only" data-testid="risk-pass-desc">
          {`带有以下风险标记，处理前请重点复核。${items.map((item) => `${item.label}：${item.detail}`).join(' ')}`}
        </span>
      )}
    </>
  );
}
