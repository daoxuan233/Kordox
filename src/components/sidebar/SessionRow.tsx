/**
 * 会话行（FE-03 · prototype `.sess-row`）：ARIA tree 的二级 treeitem。
 *
 * - 状态点：running → run + 脉冲；waiting_user → warn + 呼吸；failed → err；interrupted → err 空心环；done → ok；
 *   idle → idle（sidebarTree.sessionStatusMeta）。状态点带 role="img" + 中文标签，整行的可访问名称为
 *   「标题，状态（错误码），相对时间」。
 * - 选中（当前会话）：aria-selected + 实体卡底色 + 左侧朱砂竖条；roving tabindex 由 ProjectTree 统一分配。
 * - 「创建中」占位行（session_create 返回前）不可选中。
 */

import { memo } from 'react';
import type { SessionSummary } from '../../ipc/types';
import {
  formatAbsoluteTime,
  formatRelativeTime,
  isPendingSessionId,
  sessionKey,
  sessionStatusMeta,
  type TreeKey,
} from '../../state/sidebarTree';

export interface SessionRowProps {
  session: SessionSummary;
  active: boolean;
  tabbable: boolean;
  posinset: number;
  setsize: number;
  now: number;
  registerRef: (key: TreeKey, element: HTMLLIElement | null) => void;
  onSelect: (sessionId: string) => void;
}

function isoOf(ms: number): string | undefined {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export const SessionRow = memo(function SessionRow({
  session,
  active,
  tabbable,
  posinset,
  setsize,
  now,
  registerRef,
  onSelect,
}: SessionRowProps) {
  const key = sessionKey(session.id);
  const meta = sessionStatusMeta(session);
  const pending = isPendingSessionId(session.id);
  const time = pending ? '创建中' : formatRelativeTime(session.updatedAt, now);
  const code = session.lastErrorCode && meta.tone === 'err' ? session.lastErrorCode : null;
  const statusText = code ? `${meta.label}（${code}）` : meta.label;
  const tooltip = [
    session.title,
    `状态：${statusText}`,
    pending ? null : `更新：${formatAbsoluteTime(session.updatedAt)}`,
    session.lastReplyPreview ? `最近回复：${session.lastReplyPreview}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <li
      ref={(element) => registerRef(key, element)}
      role="treeitem"
      aria-level={2}
      aria-posinset={posinset}
      aria-setsize={setsize}
      aria-selected={active}
      aria-disabled={pending || undefined}
      aria-label={`${session.title}，${statusText}，${time}`}
      tabIndex={tabbable ? 0 : -1}
      data-tree-key={key}
      data-status={pending ? 'pending' : session.status}
      className={`sess-row${active ? ' active' : ''}${pending ? ' pending' : ''}`}
      title={tooltip}
      onClick={() => {
        if (!pending) onSelect(session.id);
      }}
    >
      <span className="sess-l">
        <span className={`dot ${meta.dotClass}`} role="img" aria-label={statusText} />
        <span className="sess-title">{session.title}</span>
      </span>
      <time className="sess-time" dateTime={pending ? undefined : isoOf(session.updatedAt)}>
        {time}
      </time>
    </li>
  );
});
