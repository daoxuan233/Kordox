import type {
  BudgetLimitsV2, ErrorCode, RaceSpecDto, RaceScheduleView, RaceScheduleUpsertReq, RaceStartReq,
  RaceScheduleConsentReq, RaceScheduleSetStateReq, RaceScheduleListReq, RaceScheduleFiresReq,
} from '../types';
import { canonical, type approvalHistory } from './approval';
import { sha256Hex } from './fixtures';

export function createRaceMock(
  fail: (code: ErrorCode, message: string, detail?: unknown) => never,
  approvals: ReturnType<typeof approvalHistory>,
) {
  const schedules = new Map<string, RaceScheduleView>();
  let runs = 0;
  const invalid = (path: string) => fail('INVALID_ARGUMENT', 'Invalid ' + path);
  const get = (id: string) => schedules.get(id) ?? fail('NOT_FOUND', 'Race schedule not found');
  const conflict = () => fail('RUN_STATE_STALE', 'Race schedule state changed');
  function budgetValid(b: BudgetLimitsV2, path: string) {
    if (b?.v !== 2 || ![b.maxTokens, b.maxCostMicros].every(n => Number.isSafeInteger(n) && n >= 0)
      || !(b.warnRatio >= 0 && b.warnRatio <= 1) || Math.round(b.warnRatio * 1e6) / 1e6 !== b.warnRatio) invalid(path);
  }
  function validate(spec: RaceSpecDto) {
    if (!spec?.projectId?.trim()) invalid('spec.projectId');
    if (!spec.prompt?.trim() || spec.prompt.includes('\0')) invalid('spec.prompt');
    const seats = spec.seats;
    if (!Array.isArray(seats) || seats.length < 2 || seats.length > 4
      || seats.some(s => !s.seatId?.trim() || !s.model?.trim())
      || new Set(seats.map(s => s.seatId.trim())).size !== seats.length) invalid('spec.seats');
    budgetValid(spec.budget, 'spec.budget');
    if (spec.adversarial?.enabled) fail('INVALID_ARGUMENT', 'spec.adversarial.enabled: adversarial_unavailable',
      { reason: 'adversarial_unavailable' });
  }
  return {
    race_start({ spec }: RaceStartReq) {
      validate(spec);
      const runId = 'race-' + ++runs;
      const raw = spec.seats.map(({ seatId, model }) => ({ seatId, model }));
      return {
        runId, workflowId: sha256Hex('kordox.race.v1\x1f' + JSON.stringify(raw)),
        seats: raw.map(({ seatId }, i) => ({ seatId, worktreeId: runId + '-tree-' + i })),
      };
    },
    race_schedule_list({ projectId }: RaceScheduleListReq) {
      return structuredClone([...schedules.values()].filter(s => s.projectId === projectId));
    },
    race_schedule_upsert(req: RaceScheduleUpsertReq) {
      const { projectId, spec, daysMask, timeZone, windowStartMin: startMin, windowEndMin: endMin, refresh, budget } = req;
      validate(spec);
      if (spec.projectId !== projectId) invalid('spec.projectId');
      budgetValid(budget, 'budget');
      if (!Number.isInteger(daysMask) || daysMask < 1 || daysMask > 127) invalid('daysMask');
      const minute = (n: number) => Number.isInteger(n) && n >= 0 && n < 1440;
      if (!minute(startMin)) invalid('windowStartMin');
      if (!minute(endMin) || startMin === endMin) invalid('windowEndMin');
      try { new Intl.DateTimeFormat('en', { timeZone }).format(); } catch { invalid('timeZone'); }
      if (!Array.isArray(refresh) || refresh.some(r => !r.provider?.trim() || !minute(r.minute))) invalid('refresh');
      const old = req.id == null ? null : get(req.id);
      if (old && (old.state === 'retired' || old.projectId !== projectId)) conflict();
      const id = req.id ?? 'schedule-' + (schedules.size + 1);
      const window = { daysMask, startMin, endMin, timeZone };
      const scheduleDigest = sha256Hex(canonical({ spec, window, refresh, budget, seats: spec.seats }));
      const view: RaceScheduleView = {
        ...structuredClone(req), id, scheduleDigest, consentedDigest: null, consentAuditSeq: null, state: 'draft',
        nextFireAt: null, createdAt: old?.createdAt ?? Date.now(), updatedAt: Date.now(), keepAwake: 'unavailable',
      };
      schedules.set(id, view);
      return structuredClone(view);
    },
    race_schedule_consent({ id, expectedDigest }: RaceScheduleConsentReq) {
      const view = get(id);
      if (view.state === 'retired') conflict();
      if (expectedDigest !== view.scheduleDigest) fail('CONFIRM_DIGEST_MISMATCH', 'Invalid expectedDigest');
      view.consentAuditSeq = approvals.record('race.schedule.consent', id, 't2', 'succeeded',
        { scheduleId: id, scheduleDigest: expectedDigest });
      view.consentedDigest = expectedDigest;
      view.state = 'active';
      view.updatedAt = Date.now();
      return structuredClone(view);
    },
    race_schedule_set_state({ id, state }: RaceScheduleSetStateReq) {
      const view = get(id);
      if (!['active', 'paused', 'retired'].includes(state)) invalid('state');
      if (view.state === 'retired' || (state === 'active' && view.scheduleDigest !== view.consentedDigest)) conflict();
      view.state = state;
      view.updatedAt = Date.now();
      return structuredClone(view);
    },
    race_schedule_fires({ scheduleId, cursor }: RaceScheduleFiresReq) {
      get(scheduleId);
      if (cursor != null && !/^\d{4}-\d{2}-\d{2}$/.test(cursor)) invalid('cursor');
      return { items: [], nextCursor: null };
    },
  };
}
