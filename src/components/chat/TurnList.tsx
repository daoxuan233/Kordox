/**
 * 轮次列表（FE-04 · M2-FE-02）。
 *
 * - 非编排轮次（`turn.orchestration == null`，M1 行为不变）：用户轮（prompt + 提交时间 + @引用芯片）+ 该轮的
 *   Agent span 卡片；span 按 queuedAt 排序；单 span 轮次把 turn.replyText 作为正文兜底（finalText 缺失时）。
 * - 编排轮次（`turn.orchestration != null`）：交给 OrchestrationTurn——1 个用户轮 + **唯一** `.turn-ctrl` 中控汇报块，
 *   全部 Agent 原话只出现在汇报块内的 TraceAccordion 折叠面板里（D-07 单出口，m2-plan §1.8 / §3.2）。
 * - 用户 prompt 按纯文本渲染（保留换行），不做 Markdown 解析。
 */

import { memo } from 'react';
import type { Project, TurnView } from '../../ipc/types';
import { AgentSpanCard } from './AgentSpanCard';
import { OrchestrationTurn } from './OrchestrationTurn';
import { UserTurnCard } from './UserTurnCard';

export { UserTurnCard } from './UserTurnCard';

export interface TurnListProps {
  turns: readonly TurnView[];
  project: Project | null;
}

export const TurnList = memo(function TurnList({ turns, project }: TurnListProps) {
  return (
    <ol className="turn-list" aria-label="对话轮次">
      {turns.map((turn) => {
        if (turn.orchestration != null) {
          return <OrchestrationTurn key={turn.id} turn={turn} orchestration={turn.orchestration} project={project} />;
        }
        const spans = [...turn.spans].sort((a, b) => a.queuedAt - b.queuedAt);
        return (
          <li key={turn.id} className="turn" aria-label={`第 ${turn.seq} 轮`}>
            <UserTurnCard turn={turn} project={project} />
            {spans.map((span) => (
              <AgentSpanCard
                key={span.id}
                span={span}
                fallbackReply={spans.length === 1 ? turn.replyText : null}
                refs={turn.refs}
                project={project}
              />
            ))}
          </li>
        );
      })}
    </ol>
  );
});
