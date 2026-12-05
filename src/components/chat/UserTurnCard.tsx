/**
 * 用户轮（FE-04 · M2-FE-02 起独立成文件，供 TurnList 与 OrchestrationTurn 共用）：prompt（纯文本，保留换行）+
 * 提交时间 + @引用芯片。TurnList 继续 re-export 本组件，M1 的导入路径不变。
 */

import { memo } from 'react';
import type { Project, TurnView } from '../../ipc/types';
import { ArtifactChips } from './ArtifactChips';
import { formatTurnTime } from './spanMeta';

export const UserTurnCard = memo(function UserTurnCard({ turn, project }: { turn: TurnView; project: Project | null }) {
  const iso = Number.isFinite(turn.createdAt) ? new Date(turn.createdAt).toISOString() : undefined;
  return (
    <div className="turn-user" data-turn-id={turn.id}>
      <div className="tu-meta">
        <span className="tu-seq">#{turn.seq}</span>
        <time dateTime={iso} title={iso}>
          {formatTurnTime(turn.createdAt)}
        </time>
        <span className="tu-who">你</span>
      </div>
      <div className="tu-bubble">
        <p className="tu-text">{turn.userPrompt}</p>
        <ArtifactChips projectId={project?.id ?? null} paths={turn.refs} source="ref" label="@引用" className="tu-refs" />
      </div>
    </div>
  );
});
