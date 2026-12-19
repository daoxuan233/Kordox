/**
 * race · 定时竞速：以后端卡交付的 m4Race mock 驱动。
 *
 * - 同意前完整复述 scheduleDigest，race_schedule_consent 以复述的摘要作为 expectedDigest；
 * - 摘要已变化（配置被修改）时旧确认作废，按新摘要复述，必须再次同意；
 * - 本机无法防休眠（keepAwake === 'unavailable'）时给出明确警告；
 * - 触发记录展示已错过 / 已跳过 / 时间窗过短；
 * - 新建日程保存为草稿（星期掩码 bit0 = 周一）。
 */

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipc } from '../../../ipc/client';
import type { RaceScheduleUpsertReq } from '../../../ipc/types';
import { RaceSchedules } from '../RaceSchedules';

type RaceMock = ReturnType<typeof import('../../../ipc/mock/m4Race').createRaceMock>;

const fail = (code: string, message: string, detail?: unknown): never => {
  throw { code, message, detail, retryable: false };
};

async function installBackend(): Promise<RaceMock> {
  const { createRaceMock } = await vi.importActual<typeof import('../../../ipc/mock/m4Race')>('../../../ipc/mock/m4Race');
  const { approvalHistory } = await vi.importActual<typeof import('../../../ipc/mock/approval')>('../../../ipc/mock/approval');
  const race = createRaceMock(fail, approvalHistory());
  vi.spyOn(ipc, 'raceScheduleList').mockImplementation(async (req) => race.race_schedule_list(req));
  vi.spyOn(ipc, 'raceScheduleUpsert').mockImplementation(async (req) => race.race_schedule_upsert(req));
  vi.spyOn(ipc, 'raceScheduleConsent').mockImplementation(async (req) => race.race_schedule_consent(req));
  vi.spyOn(ipc, 'raceScheduleSetState').mockImplementation(async (req) => race.race_schedule_set_state(req));
  vi.spyOn(ipc, 'raceScheduleFires').mockImplementation(async (req) => race.race_schedule_fires(req));
  return race;
}

const BUDGET = { v: 2, maxTokens: 100_000, maxCostMicros: 2_000_000, warnRatio: 0.8 };

function upsertReq(prompt: string, id?: string): RaceScheduleUpsertReq {
  return {
    ...(id ? { id } : {}),
    projectId: 'p-1',
    spec: {
      projectId: 'p-1',
      prompt,
      refs: [],
      seats: [
        { seatId: 'seat-1', model: 'model-a' },
        { seatId: 'seat-2', model: 'model-b' },
      ],
      budget: BUDGET,
      adversarial: { enabled: false, testsDir: '' },
    },
    daysMask: 0b0011111,
    windowStartMin: 120,
    windowEndMin: 360,
    timeZone: 'UTC',
    refresh: [],
    budget: { ...BUDGET, maxTokens: 500_000 },
  };
}

afterEach(() => {
  cleanup();
});

describe('定时竞速 · 同意', () => {
  it('复述 scheduleDigest 后以其作为 expectedDigest 同意；摘要变化时旧确认作废，须按新摘要再次同意', async () => {
    const race = await installBackend();
    const draft = race.race_schedule_upsert(upsertReq('夜间回归竞速'));
    const consent = vi.mocked(ipc.raceScheduleConsent);
    const user = userEvent.setup();
    render(<RaceSchedules projectId="p-1" onViewReport={vi.fn()} />);

    const row = await screen.findByTestId(`race-schedule-${draft.id}`);
    expect(row.textContent).toContain('尚未同意');
    // 本机无法防休眠：明确警告
    expect(within(row).getByTestId('race-keep-awake-warning').textContent).toContain('无法阻止系统睡眠');

    await user.click(within(row).getByRole('button', { name: '核对并同意' }));
    const gate = screen.getByRole('alertdialog');
    expect(within(gate).getByTestId('race-consent-digest').textContent).toBe(draft.scheduleDigest);

    // 复述之后配置被修改：摘要变化
    const changed = race.race_schedule_upsert(upsertReq('夜间回归竞速（扩大范围）', draft.id));
    expect(changed.scheduleDigest).not.toBe(draft.scheduleDigest);

    await user.click(within(gate).getByRole('button', { name: '同意并启用' }));
    expect(consent).toHaveBeenNthCalledWith(1, { id: draft.id, expectedDigest: draft.scheduleDigest });
    const regate = await screen.findByTestId('confirm-gate-invalidated');
    expect(regate.textContent).toContain('日程配置已变化');
    const digest = await screen.findByTestId('race-consent-digest');
    await vi.waitFor(() => expect(digest.textContent).toBe(changed.scheduleDigest));

    await user.click(screen.getByRole('button', { name: '按新摘要重新同意' }));
    expect(consent).toHaveBeenNthCalledWith(2, { id: draft.id, expectedDigest: changed.scheduleDigest });
    expect((await screen.findByTestId('race-schedules-notice')).textContent).toContain('已同意');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await vi.waitFor(() =>
      expect(screen.getByTestId(`race-schedule-${draft.id}`).getAttribute('data-schedule-state')).toBe('active'),
    );
    expect(race.race_schedule_list({ projectId: 'p-1' })[0].consentedDigest).toBe(changed.scheduleDigest);
  });

  it('已同意的日程被修改后需要重新同意：恢复入口消失，改为「核对并同意」', async () => {
    const race = await installBackend();
    const draft = race.race_schedule_upsert(upsertReq('午间竞速'));
    race.race_schedule_consent({ id: draft.id, expectedDigest: draft.scheduleDigest });
    race.race_schedule_set_state({ id: draft.id, state: 'paused' });
    const changed = race.race_schedule_upsert(upsertReq('午间竞速 · 调整席位', draft.id));
    render(<RaceSchedules projectId="p-1" onViewReport={vi.fn()} />);

    const row = await screen.findByTestId(`race-schedule-${changed.id}`);
    expect(row.textContent).toContain('尚未同意');
    expect(within(row).queryByRole('button', { name: '恢复' })).toBeNull();
    expect(within(row).getByRole('button', { name: '核对并同意' })).toBeTruthy();
  });
});

describe('定时竞速 · 触发记录与新建', () => {
  it('触发记录展示已错过 / 已跳过 / 时间窗过短，有运行的记录可跳到战绩', async () => {
    const race = await installBackend();
    const draft = race.race_schedule_upsert(upsertReq('触发记录'));
    vi.mocked(ipc.raceScheduleFires).mockImplementation(async (req) => {
      race.race_schedule_fires(req);
      const base = { scheduleId: req.scheduleId, scheduleDigest: draft.scheduleDigest, createdAt: 1, firedAt: null, runId: null };
      return {
        items: [
          { ...base, windowKey: '2026-12-15', state: 'missed' as const },
          { ...base, windowKey: '2026-12-16', state: 'skipped_budget' as const },
          { ...base, windowKey: '2026-12-17', state: 'window_too_short' as const },
          { ...base, windowKey: '2026-12-18', state: 'fired' as const, runId: 'race-9', firedAt: 2 },
        ],
        nextCursor: null,
      };
    });
    const onViewReport = vi.fn();
    const user = userEvent.setup();
    render(<RaceSchedules projectId="p-1" onViewReport={onViewReport} />);

    const row = await screen.findByTestId(`race-schedule-${draft.id}`);
    await user.click(within(row).getByRole('button', { name: '触发记录' }));
    const fires = await screen.findByTestId('race-fires');
    await vi.waitFor(() => expect(fires.textContent).toContain('已错过'));
    expect(fires.textContent).toContain('已跳过：额度不足');
    expect(fires.textContent).toContain('已跳过：剩余时间窗过短');
    await user.click(within(fires).getByRole('button', { name: '查看战绩' }));
    expect(onViewReport).toHaveBeenCalledWith('race-9');
  });

  it('新建定时竞速：保存为草稿（默认周一至周五 02:00–06:00），提示需要同意后才生效', async () => {
    await installBackend();
    const upsert = vi.mocked(ipc.raceScheduleUpsert);
    const user = userEvent.setup();
    render(<RaceSchedules projectId="p-1" onViewReport={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: '新建定时竞速' }));
    await user.type(screen.getByLabelText('任务描述'), '每日回归竞速');
    await user.type(screen.getByLabelText('席位 1 模型'), 'model-a');
    await user.type(screen.getByLabelText('席位 2 模型'), 'model-b');
    await user.click(screen.getByRole('button', { name: '保存为草稿' }));

    expect((await screen.findByTestId('race-schedules-notice')).textContent).toContain('需要你核对配置摘要并同意');
    expect(upsert).toHaveBeenCalledTimes(1);
    const req = upsert.mock.calls[0][0];
    expect(req).toMatchObject({ projectId: 'p-1', daysMask: 0b0011111, windowStartMin: 120, windowEndMin: 360 });
    expect(req.spec.seats).toEqual([
      { seatId: 'seat-1', model: 'model-a' },
      { seatId: 'seat-2', model: 'model-b' },
    ]);
    expect(req.spec.adversarial.enabled).toBe(false);
    expect(req.budget.v).toBe(2);
    expect(req).not.toHaveProperty('id');
  });
});
