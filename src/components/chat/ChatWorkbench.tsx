/**
 * ChatWorkbench（FE-04 · CP §8.3）：对话工作台主区。
 *
 *   SessionHeader（项目 · 标题内联编辑 · 状态 · 携带上文 N 轮）
 *   chat-scroll：未选会话 → idle 空态（MainStage 注入引导与运行状态卡）；读取中 → 骨架；失败 → ErrorCard（可重试，只读）；
 *                无轮次 → fresh 空态；否则 TurnList（用户轮 + Agent span 卡；M2-FE-02：`turn.orchestration != null`
 *                的轮次改由 OrchestrationTurn 渲染唯一 `.turn-ctrl` 中控汇报块，Agent 原话只在折叠面板内）。
 *                新内容（span rev / 编排 run rev）到达时若视口贴底则自动滚到底。
 *   composer：底部插槽，FE-05 起固定渲染真正的 Composer（IME 安全发送 · @文件 · 上下文芯片 · D-07 目标指示 ·
 *             调试直连选择器 · 停止运行 · 超长拦截）。FE-06 清理：FE-04 禁用态预览的 `composer` 属性已删除。
 *   chat-scroll 预留对称滚动条槽位（chat.css · scrollbar-gutter），出现滚动条时轮次列与 Composer 左右边仍对齐。
 *
 * 数据：会话选中来自 projects store（侧栏）；详情 / 增量来自 chat store。会话打开由启动序列与本组件共同触发
 * （幂等），运行期事件由 AppShell 的 useChatEventBridge 合并，视图切换不会丢事件。
 */

import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useChatStore } from '../../state/chat';
import { useOrchestrationStore } from '../../state/orchestration';
import { useActiveProject, useActiveSession } from '../../state/projects';
import { modKeyLabel } from '../../state/shortcuts';
import { ErrorCard } from '../common/ErrorCard';
import { Composer } from '../composer/Composer';
import { ChatEmptyState } from './ChatEmptyState';
import { SessionHeader } from './SessionHeader';
import { TurnList } from './TurnList';

/** 距底部不足该像素时视为「贴底」，新内容到达时自动跟随。 */
const STICK_THRESHOLD_PX = 96;

function IdleHeader({ ready }: { ready: boolean }) {
  return (
    <div className="session-bar">
      <div className="sb-left">
        <span className="sb-proj">未选择项目</span>
        <span className="sb-title">对话工作台</span>
        <span className="pill-badge">{ready ? '待开始' : '连接中'}</span>
      </div>
      <div className="sb-right">
        <span className="sb-hint">
          <kbd className="kbd">{modKeyLabel('b')}</kbd>
          侧栏
        </span>
      </div>
    </div>
  );
}

function TurnSkeleton() {
  return (
    <div className="turn-skeleton" aria-busy="true" aria-label="正在读取会话">
      {[0, 1].map((i) => (
        <div key={i} className="ts-group">
          <span className="skeleton-block ts-user" />
          <span className="skeleton-block ts-card" />
        </div>
      ))}
    </div>
  );
}

export interface ChatWorkbenchProps {
  /** 未选会话时空态下方的引导内容。 */
  idle?: ReactNode;
  /** 后端是否就绪（未就绪时 idle 头部显示「连接中」）。 */
  ready?: boolean;
}

export function ChatWorkbench({ idle, ready = true }: ChatWorkbenchProps) {
  const session = useActiveSession();
  const project = useActiveProject();
  const chatSessionId = useChatStore((state) => state.sessionId);
  const status = useChatStore((state) => state.status);
  const error = useChatStore((state) => state.error);
  const turns = useChatStore((state) => state.turns);
  const open = useChatStore((state) => state.open);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  const sessionId = session?.id ?? null;
  useEffect(() => {
    if (ready) void open(sessionId);
  }, [open, ready, sessionId]);

  const current = sessionId !== null && chatSessionId === sessionId;
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
  const lastSpan = lastTurn?.spans.at(-1);
  // M2-FE-02：编排 turn 的汇报块随 orch:run（rev 单调）增长，贴底时同样自动跟随
  const lastRunId = lastTurn?.orchestration?.runId ?? null;
  const lastRunRev = useOrchestrationStore((state) => (lastRunId === null ? 0 : (state.runs[lastRunId]?.rev ?? 0)));
  const contentKey = `${sessionId ?? ''}:${turns.length}:${lastSpan?.id ?? ''}:${lastSpan?.rev ?? 0}:${lastRunRev}`;

  // 切换会话：回到贴底
  useEffect(() => {
    stickRef.current = true;
  }, [sessionId]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight });
    else el.scrollTop = el.scrollHeight;
  }, [contentKey]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
  };

  let content: ReactNode;
  let state: string;
  if (session === null) {
    state = 'idle';
    content = <ChatEmptyState variant="idle">{idle}</ChatEmptyState>;
  } else if (!current || status === 'idle' || (status === 'loading' && turns.length === 0)) {
    state = 'loading';
    content = <TurnSkeleton />;
  } else if (status === 'error' && error) {
    state = 'error';
    content = (
      <div className="chat-error">
        <ErrorCard
          error={error}
          where="对话 · session_detail"
          retryMode="always"
          retryLabel="重新读取"
          onRetry={() => void open(session.id, { force: true })}
        />
      </div>
    );
  } else if (turns.length === 0) {
    state = 'fresh';
    content = <ChatEmptyState variant="fresh" projectName={project?.name ?? null} />;
  } else {
    state = 'turns';
    content = <TurnList turns={turns} project={project} />;
  }

  return (
    <div className="stage stage-chat chat-workbench" data-chat-state={state} data-session-id={sessionId ?? undefined}>
      {session ? <SessionHeader session={session} project={project} turns={current ? turns : []} /> : <IdleHeader ready={ready} />}
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="chat-column">{content}</div>
      </div>
      <div className="composer-slot">
        <Composer ready={ready} />
      </div>
    </div>
  );
}
