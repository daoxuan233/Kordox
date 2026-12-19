/**
 * race · 节点属性侧栏「路由建议」小节（'workflow-drawer.section'，仅运行中的执行节点）。
 *
 * - 数据：orch_get({ runId }).route 中与本节点对应的路由条目（有 workflowNodeId 时按节点匹配，否则按槽位匹配），
 *   取其中 kind === 'data_driven' 的调整并去重。
 * - mode === 'suggested'：展示桌面端唯一的「采用」按钮，调用 routing_suggestion_accept({ runId, slot, seat })；
 *   采用后同一槽位的其他建议不再提供采用入口。
 * - mode === 'applied'（含本次已采用）：只读标注「已采用」。内置执行节点的模板只读，运行中的路由仍可采用。
 */

import './race.css';
import { useEffect, useId, useState } from 'react';
import { ipc } from '../../ipc/client';
import { isTerminalOrchestrationState } from '../../ipc/types';
import type { OrchestrationRunView, RouteAdjustment, RoutingSuggestionAccepted } from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { useOrchestrationStore } from '../../state/orchestration';
import { errorText, percentText } from './raceShared';

type DataDriven = Extract<RouteAdjustment, { kind: 'data_driven' }>;
type Seat = DataDriven['to'];

function seatKey(seat: Seat): string {
  return `${seat.executableId}|${seat.aliasId}|${seat.deviceId}`;
}

function adjustmentKey(adjustment: DataDriven): string {
  return `${adjustment.slot}|${seatKey(adjustment.to)}|${adjustment.mode}`;
}

/** 与本节点对应的数据驱动调整（去重，保持出现顺序）。 */
export function dataDrivenFor(run: OrchestrationRunView, nodeId: string, nodeSlot: string | null): DataDriven[] {
  const seen = new Set<string>();
  const out: DataDriven[] = [];
  for (const entry of run.route) {
    const matches = entry.workflowNodeId !== undefined ? entry.workflowNodeId === nodeId : entry.slot !== null && entry.slot === nodeSlot;
    if (!matches) continue;
    for (const adjustment of entry.adjustments) {
      if (adjustment.kind !== 'data_driven') continue;
      const key = adjustmentKey(adjustment);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(adjustment);
    }
  }
  return out;
}

export default function RouteSuggestionSection({ ctx }: SlotExtensionProps<'workflow-drawer.section'>) {
  const { runId, nodeId, node, readOnly } = ctx;
  const titleId = useId();
  const nodeSlot = node.slot ?? (node.kind === 'execute' ? 'executor' : null);
  const runState = useOrchestrationStore((state) => runId ? state.runs[runId]?.state : undefined);
  const liveExecutor = nodeId === 'codex' && node.kind === 'execute' && node.slot === 'executor' &&
    runState !== undefined && !isTerminalOrchestrationState(runState);
  const [terminal, setTerminal] = useState(false);
  const canAccept = !terminal && (!readOnly || liveExecutor);
  const [items, setItems] = useState<DataDriven[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState<Readonly<Record<string, RoutingSuggestionAccepted>>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    if (!runId) return;
    let alive = true;
    setItems(null);
    setLoadError(null);
    ipc.orchGet({ runId }).then(
      (run) => {
        if (!alive) return;
        setTerminal(isTerminalOrchestrationState(run.state));
        setItems(dataDrivenFor(run, nodeId, nodeSlot));
      },
      (reason: unknown) => {
        if (alive) setLoadError(errorText(reason));
      },
    );
    return () => {
      alive = false;
    };
  }, [runId, nodeId, nodeSlot]);

  const acceptedSlots = new Set(Object.values(accepted).map((receipt) => receipt.slot));

  const accept = async (adjustment: DataDriven, key: string): Promise<void> => {
    if (!runId || !canAccept || busyKey) return;
    setBusyKey(key);
    setError(null);
    try {
      const receipt = await ipc.routingSuggestionAccept({ runId, slot: adjustment.slot, seat: adjustment.to });
      setAccepted((current) => ({ ...current, [key]: receipt }));
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className="np-section rc-suggest" aria-labelledby={titleId} data-testid="race-route-suggestions">
      <div className="np-section-head">
        <h3 id={titleId}>路由建议</h3>
      </div>
      {items === null && !loadError && (
        <p className="np-status" role="status">
          正在读取路由建议…
        </p>
      )}
      {loadError && (
        <p className="remedy-note tone-warn" role="alert">
          暂时无法读取路由建议：{loadError}
        </p>
      )}
      {items && items.length === 0 && <p className="np-empty">该节点暂无基于历史战绩的路由建议。</p>}
      {items && items.length > 0 && (
        <ul className="m4-change-list" aria-label="路由建议">
          {items.map((adjustment) => {
            const key = adjustmentKey(adjustment);
            const receipt = accepted[key];
            const applied = adjustment.mode === 'applied' || Boolean(receipt);
            const scope = adjustment.prefix ? (
              <>
                <code>{adjustment.prefix}</code> 范围内
              </>
            ) : (
              '全部路径中'
            );
            return (
              <li key={key} className="rc-suggest-item" data-mode={applied ? 'applied' : 'suggested'}>
                <span>
                  {adjustment.mode === 'applied' ? '已自动改用' : '建议改用'} <code>{adjustment.to.aliasId}</code>（原为{' '}
                  <code>{adjustment.from.aliasId}</code>；{scope}有效样本 {adjustment.samples}，胜率下限{' '}
                  {percentText(adjustment.lowerBoundPermille)}）
                </span>
                {applied ? (
                  <span className="rc-applied" data-testid="route-suggestion-applied">
                    已采用（只读）
                  </span>
                ) : (
                  canAccept &&
                  !acceptedSlots.has(adjustment.slot) && (
                    <button
                      type="button"
                      className="btn-solid btn-sm"
                      disabled={busyKey !== null}
                      onClick={() => void accept(adjustment, key)}
                    >
                      采用
                    </button>
                  )
                )}
                {receipt && (
                  <span className="np-hint">
                    {receipt.appliesToSteps.length > 0
                      ? `将用于后续 ${receipt.appliesToSteps.length} 个执行步骤。`
                      : '已记录，后续没有待执行的步骤。'}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && (
        <p className="remedy-note tone-warn" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
