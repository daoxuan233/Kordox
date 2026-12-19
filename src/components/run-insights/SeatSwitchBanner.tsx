/**
 * 切流提示条（运行页时间线顶部保留）：原 / 新 `Slot × Seat` 别名、方式（同节点不同作用域 / 跨节点）、节点化名、
 * 会话方式、失败类别与来源标签。不显示证据正文与任何账号标识。
 */

import { formatTurnTime } from '../chat/spanMeta';
import { FAILURE_SOURCE_LABEL, type SeatSwitch, type SeatSwitchView } from '../../state/runInsightsModel';
import { isoTime } from './timelineFormat';
import './runInsights.css';

export interface SeatSwitchItem {
  sw: SeatSwitch;
  view: SeatSwitchView;
}

export function SeatSwitchBanner({ items }: { items: readonly SeatSwitchItem[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="ri-switches" aria-label="切流提示" data-testid="ri-switches">
      {[...items].reverse().map(({ sw, view }) => {
        const meta = [
          view.modeLabel,
          view.nodeLabel,
          view.sessionLabel,
          view.failureLabel ? `原因：${view.failureLabel}（${FAILURE_SOURCE_LABEL}）` : null,
          view.latencyLabel ? `用时 ${view.latencyLabel}` : null,
        ].filter((part): part is string => part !== null);
        const iso = isoTime(sw.createdAt);
        return (
          <li key={sw.seq} className="ri-switch" data-seq={sw.seq} data-mode={view.mode ?? 'unknown'}>
            <span>
              <strong>已切换执行席位</strong>{' '}
              {iso && (
                <time className="ri-muted" dateTime={iso} title={iso}>
                  {formatTurnTime(sw.createdAt)}
                </time>
              )}
            </span>
            <span data-testid="ri-switch-seats">
              {view.from} → {view.to}
            </span>
            {meta.length > 0 && <span className="ri-note">{meta.join(' · ')}</span>}
          </li>
        );
      })}
    </ul>
  );
}
