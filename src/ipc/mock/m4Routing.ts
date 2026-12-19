import type {
  ErrorCode, OrchestrationRunView, RoutingSuggestionAcceptReq, RoutingSuggestionAccepted, SeatRef,
} from '../types';
import type { approvalHistory } from './approval';

const sameSeat = (a: SeatRef, b: SeatRef) =>
  a.executableId === b.executableId && a.aliasId === b.aliasId && a.deviceId === b.deviceId;

export function createRoutingMock(
  requireRun: (id: string) => OrchestrationRunView,
  fail: (code: ErrorCode, message: string) => never,
  approvals: ReturnType<typeof approvalHistory>,
) {
  const pins = new Map<string, SeatRef>();
  return ({ runId, slot, seat }: RoutingSuggestionAcceptReq): RoutingSuggestionAccepted => {
    const run = requireRun(runId);
    const suggestion = run.route.filter((route) => route.slot === slot)
      .flatMap((route) => route.adjustments)
      .find((item) => item.kind === 'data_driven' && item.mode === 'suggested'
        && item.slot === slot && seat && sameSeat(item.to, seat));
    const pinned = pins.get(runId);
    if (slot !== 'executor' || suggestion?.kind !== 'data_driven' || (pinned && !sameSeat(pinned, seat))) {
      return fail('INVALID_ARGUMENT', 'No matching route suggestion');
    }
    if (!pinned) {
      approvals.record('routing.suggestion_accepted', runId, 't1', 'succeeded',
        { runId, slot, from: suggestion.from, to: seat });
      pins.set(runId, { ...seat });
    }
    const appliesToSteps = run.steps
      .filter((s) => s.kind === 'execution' && s.state === 'pending' && s.spanId === null)
      .map((s) => s.id);
    return { runId, slot, seat, appliesToSteps };
  };
}
