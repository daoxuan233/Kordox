/**
 * 全局后端事件桥：9 个后端事件在壳层（AppShell）只挂载一次。
 *
 *   run:span / run:agent-event / run:transcript-tick → chat store（rev 单调 · sourceSeq 去重 · 原始流缺口补洞）
 *   session:changed                                  → projects store（侧栏会话列表 + Chat 会话栏标题同源）
 *   cli:status / node:status                         → cliStatus store（侧栏胶囊 · TopBar 节点入口 · 看板 · 算力池同源）
 *   aliases:reloaded                                 → aliases store（问题列表 / revision 变化时重读快照）
 *   orch:run                                         → orchestration store；与 run:span 一起使看板快照失效；
 *                                                      运行洞察时间线增量刷新与切流提示（懒块，见 syncRunInsights；
 *                                                      每个合法 orch:run 都转发，不论编排 store 是否已是同一版本）
 *   app:error                                        → Toast（由调用方传入展示函数，缺省为通用错误 Toast）
 *
 * 信封 `{ v: 1, ts, data }` 由 src/ipc/events.ts 统一解包（与 src-tauri/src/ipc/events.rs 的 EventEnvelope 一致）。
 * 各 store 的合并函数都是幂等的：同一负载被其他组件的遗留订阅重复投递时不会产生副作用。
 * 本文件只经 src/ipc/events.ts 订阅，不引用开发态 mock（G0）。
 */

import { toAppError, type AppError } from '../ipc/errors';
import { isOrchestrationRunView, useIpcEvent } from '../ipc/events';
import { EVENTS, type EventName, type OrchestrationRunView } from '../ipc/types';
import { useAliasesStore } from './aliases';
import { useBoardStore } from './board';
import { isSpanView, useChatStore } from './chat';
import { useCliStatusStore } from './cliStatus';
import { useOrchestrationStore } from './orchestration';
import { refreshAfterWriteLockConflict } from './projectWriteLock';
import { useWorkspaceStore } from './projects';
import { toast } from './toast';

/** 全局桥订阅的事件（= 后端 events.rs 的 9 个事件常量）。 */
export const GLOBAL_EVENTS: readonly EventName[] = EVENTS;

export interface GlobalEventHandlers {
  /** `app:error` 的展示方式（AppShell 传入按错误目录生成标题的 Toast）。 */
  onAppError?: (error: AppError) => void;
}

function defaultAppError(error: AppError): void {
  toast.error('后台任务出错', { message: error.message, code: error.code });
}

/**
 * 运行洞察（run_events 时间线增量刷新与切流提示）：只由 orch:run 触发，零定时器、零轮询。
 * 实现随独立懒块加载，入口只保留这一处动态导入；加载失败时静默跳过（不影响编排 store）。
 */
function syncRunInsights(run: OrchestrationRunView): void {
  import('./runInsights').then(
    (feed) => feed.syncRunEvents(run),
    () => undefined,
  );
}

/** 在壳层调用一次；enabled = boot 已就绪（未就绪时不建立任何监听）。 */
export function useGlobalEventBridge(enabled: boolean, handlers: GlobalEventHandlers = {}): void {
  const onAppError = handlers.onAppError ?? defaultAppError;
  useIpcEvent('run:span', (span) => {
    if (!isSpanView(span)) return;
    useChatStore.getState().applySpan(span);
    useBoardStore.getState().markDirty();
  }, enabled);
  useIpcEvent('run:agent-event', (payload) => {
    useChatStore.getState().applyAgentEvent(payload);
    if (payload?.event?.kind === 'toolCall' || payload?.event?.kind === 'toolResult') useBoardStore.getState().markDirty();
  }, enabled);
  useIpcEvent('run:transcript-tick', (payload) => useChatStore.getState().applyTick(payload), enabled);
  useIpcEvent('session:changed', (summary) => useWorkspaceStore.getState().applySessionChanged(summary), enabled);
  useIpcEvent('cli:status', (list) => useCliStatusStore.getState().applyCli(list), enabled);
  useIpcEvent('node:status', (list) => useCliStatusStore.getState().applyNodes(list), enabled);
  useIpcEvent('aliases:reloaded', (payload) => useAliasesStore.getState().applyReloaded(payload), enabled);
  useIpcEvent('app:error', (payload) => {
    const error = toAppError(payload);
    refreshAfterWriteLockConflict(error, useWorkspaceStore.getState().activeProjectId);
    onAppError(error);
  }, enabled);
  useIpcEvent('orch:run', (run) => {
    if (!isOrchestrationRunView(run)) return;
    if (useOrchestrationStore.getState().applyRunEvent(run)) {
      useChatStore.getState().reconcileRun(run);
      useBoardStore.getState().markDirty();
    }
    // 不以「编排 store 是否接受」为前提：orch_get / orch_decide / orch_wait_and_resume 可能已先把同一版本写入 store，
    // 此时 applyRunEvent 返回 false，但运行事件仍可能有新增行。时间线按游标与 seq 去重，重复触发是幂等的。
    syncRunInsights(useOrchestrationStore.getState().runs[run.id] ?? run);
  }, enabled);
}
