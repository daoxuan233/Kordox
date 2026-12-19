import type {
  ErrorCode, RaceReportGetReq, RaceReportGetResult, RaceWeeklyDto, RaceWeeklyGetReq,
} from '../types';

export function createRaceReportMock(
  enabled: () => boolean,
  fail: (code: ErrorCode, message: string) => never,
  reports: ReadonlyMap<string, Pick<RaceReportGetResult, 'report' | 'shareText'>> = new Map(),
) {
  return {
    race_report_get({ runId }: RaceReportGetReq): RaceReportGetResult {
      if (!runId?.trim()) fail('INVALID_ARGUMENT', 'Invalid runId');
      const stored = reports.get(runId);
      const on = enabled();
      return {
        report: structuredClone(stored?.report ?? null),
        reportState: on ? 'enabled' : 'disabled',
        shareText: on && stored?.report ? stored.shareText : null,
      };
    },
    race_weekly_get({ projectId, endMs = Date.now() }: RaceWeeklyGetReq): RaceWeeklyDto {
      if (!projectId?.trim()) fail('INVALID_ARGUMENT', 'Invalid projectId');
      const from = endMs - 7 * 86_400_000;
      if (!Number.isSafeInteger(endMs) || !Number.isSafeInteger(from)) fail('INVALID_ARGUMENT', 'Invalid endMs');
      return { from, to: endMs, races: 0, families: [], suggestions: [] };
    },
  };
}
