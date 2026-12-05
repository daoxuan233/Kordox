/**
 * 看板 → 对话工作台的跳转（M2-FE-04）：「进入对话」「绑定任务」「打开该会话对话流」「去拍板」。
 *
 * - 只经 state 层：projects.selectSession（同步 URL `?session=`）+ ui.setView('chat')。
 * - 「去拍板」：切到会话后，在对话流中查找决策卡锚点 `[data-decision-id="…"]`（FE-02 DecisionCard 渲染），
 *   找到即滚动到视口中央并聚焦；会话详情是异步加载的，因此有界重试（≤ 20 次 × 100 ms），找不到就停在该会话。
 */

import { useWorkspaceStore } from '../../state/projects';
import { useUiStore } from '../../state/ui';

export const DECISION_ANCHOR_ATTR = 'data-decision-id';
const SEEK_ATTEMPTS = 20;
const SEEK_INTERVAL_MS = 100;

let seekTimer: ReturnType<typeof setTimeout> | undefined;

function cancelSeek(): void {
  if (seekTimer !== undefined) clearTimeout(seekTimer);
  seekTimer = undefined;
}

function escapeAttr(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

/** 打开会话的对话流（会话不在列表中时只切换视图）。 */
export function openSessionInChat(sessionId: string): void {
  cancelSeek();
  useWorkspaceStore.getState().selectSession(sessionId);
  useUiStore.getState().setView('chat');
}

/** 「去拍板」：打开会话并定位到对应的决策卡。 */
export function gotoDecision(sessionId: string, decisionId: string | null): void {
  openSessionInChat(sessionId);
  if (decisionId === null || typeof document === 'undefined') return;
  let attempts = 0;
  const seek = (): void => {
    seekTimer = undefined;
    const card = document.querySelector<HTMLElement>(`[${DECISION_ANCHOR_ATTR}="${escapeAttr(decisionId)}"]`);
    if (card) {
      card.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');
      card.focus({ preventScroll: true });
      return;
    }
    attempts += 1;
    if (attempts < SEEK_ATTEMPTS) seekTimer = setTimeout(seek, SEEK_INTERVAL_MS);
  };
  seekTimer = setTimeout(seek, 0);
}
