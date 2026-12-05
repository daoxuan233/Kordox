/**
 * 会话栏（FE-04）：所属项目 · 会话标题（点击内联编辑，Enter 保存 / Esc 取消，调 session_update）· 会话状态 ·
 * 历史拼接说明「携带上文 N 轮 · 最多 6 轮 / 24 KiB」（定稿 §6.7，与后端拼接规则一致）。
 */

import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { History, Pencil } from 'lucide-react';
import { Icon } from '../Icon';
import { ipc } from '../../ipc/client';
import { toAppError } from '../../ipc/errors';
import type { Project, SessionSummary, TurnView } from '../../ipc/types';
import { computeHistoryCarry } from '../../state/chat';
import { useWorkspaceStore } from '../../state/projects';
import { modKeyLabel } from '../../state/shortcuts';
import { sessionStatusMeta } from '../../state/sidebarTree';
import { toast } from '../../state/toast';

export const SESSION_TITLE_MAX = 120;

function kib(bytes: number): string {
  return `${Math.round(bytes / 1024)} KiB`;
}

export interface SessionHeaderProps {
  session: SessionSummary;
  project: Project | null;
  turns: readonly TurnView[];
}

export function SessionHeader({ session, project, turns }: SessionHeaderProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const meta = sessionStatusMeta(session);
  const carry = computeHistoryCarry(turns);

  useEffect(() => {
    if (!editing) setDraft(session.title);
  }, [editing, session.title]);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  // 切换会话时退出编辑
  useEffect(() => {
    setEditing(false);
  }, [session.id]);

  // Enter 提交与失焦（onBlur）可能先后触发：同一时刻只发出一次 session_update
  const busy = useRef(false);
  const save = async (event?: FormEvent): Promise<void> => {
    event?.preventDefault();
    if (busy.current) return;
    const title = draft.trim();
    if (title === '' || title === session.title) {
      setEditing(false);
      return;
    }
    busy.current = true;
    setSaving(true);
    try {
      const saved = await ipc.sessionUpdate({ id: session.id, title: title.slice(0, SESSION_TITLE_MAX) });
      useWorkspaceStore.getState().applySessionChanged(saved);
      setEditing(false);
    } catch (error) {
      const appError = toAppError(error);
      toast.error('会话重命名失败', { message: appError.message, code: appError.code });
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault(); // 不让全局 Esc 关闭抽屉
      setDraft(session.title);
      setEditing(false);
    }
  };

  const carryTitle = `下一轮发送时自动携带最近 ${carry.turns} 轮已完成对话（约 ${kib(carry.bytes)}）；上限 ${carry.maxTurns} 轮 / ${kib(carry.maxBytes)}，超出时从最早一轮起整轮丢弃。`;

  return (
    <div className="session-bar chat-session-bar">
      <div className="sb-left">
        <span className="sb-proj" title={project?.rootPath ?? '项目不存在或已移除'}>
          {project?.name ?? '未知项目'}
        </span>
        {editing ? (
          <form className="sb-title-form" onSubmit={(event) => void save(event)}>
            <input
              ref={inputRef}
              className="sb-title-input"
              value={draft}
              maxLength={SESSION_TITLE_MAX}
              disabled={saving}
              aria-label="会话标题"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
              onBlur={() => void save()}
            />
          </form>
        ) : (
          <button
            type="button"
            className="sb-title-btn"
            title="点击重命名会话"
            aria-label={`重命名会话：${session.title}`}
            onClick={() => setEditing(true)}
          >
            <span className="sb-title">{session.title}</span>
            <Icon icon={Pencil} size="xs" className="sb-title-edit" />
          </button>
        )}
        <span className="pill-badge sb-status" title={session.lastErrorCode ?? undefined}>
          <span className={`dot ${meta.dotClass}`} aria-hidden="true" />
          {meta.label}
        </span>
      </div>
      <div className="sb-right">
        <span className="sb-history" title={carryTitle} data-testid="history-carry">
          <Icon icon={History} size="xs" />
          <span className="sb-history-full">
            携带上文 {carry.turns} 轮 · 最多 {carry.maxTurns} 轮 / {kib(carry.maxBytes)}
          </span>
          <span className="sb-history-short">上文 {carry.turns} 轮</span>
        </span>
        <span className="sb-hint">
          <kbd className="kbd">{modKeyLabel('b')}</kbd>
          侧栏
        </span>
      </div>
    </div>
  );
}
