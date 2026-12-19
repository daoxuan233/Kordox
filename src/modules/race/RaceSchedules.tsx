/**
 * race · 定时竞速（「竞速」页签内）。
 *
 * - 列表：race_schedule_list({ projectId })——状态、时间窗、下次触发、配置摘要与同意状态；本机无法防休眠
 *   （keepAwake === 'unavailable'）时给出明确警告。
 * - 编辑：race_schedule_upsert（新建 / 修改都保存为草稿，生成新摘要）。
 * - 同意：ConfirmGate 完整复述 scheduleDigest 与配置要点后调用 race_schedule_consent({ id, expectedDigest })，
 *   expectedDigest 取打开确认时复述的那一份；服务端判定摘要已变化时重新读取，旧确认作废，必须按新摘要重新同意。
 * - 状态：race_schedule_set_state（暂停 / 恢复 / 停用）；恢复要求当前配置已获同意。
 * - 触发记录：race_schedule_fires（已错过 / 已跳过 / 时间窗过短等），有运行的记录可跳到战绩。
 */

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ipc } from '../../ipc/client';
import { hasErrorCode, toAppError } from '../../ipc/errors';
import type { RaceScheduleFireView, RaceScheduleUpsertReq, RaceScheduleView } from '../../ipc/types';
import { ConfirmGate } from '../../components/common/ConfirmGate';
import { digestPreview } from '../../components/common/confirmationCopy';
import { BudgetFields, RaceSpecFields } from './RaceSpecFields';
import {
  DAY_LABELS,
  DEFAULT_BUDGET,
  SCHEDULE_STATE_LABEL,
  budgetText,
  budgetToDraft,
  buildBudget,
  buildSpec,
  consentText,
  daysText,
  emptySpecDraft,
  errorText,
  formatTime,
  minutesToTime,
  specToDraft,
  timeToMinutes,
  type BudgetDraft,
  type RaceRefreshRow,
  type SpecDraft,
} from './raceShared';

export const FIRE_STATE_LABEL: Readonly<Record<RaceScheduleFireView['state'], string>> = {
  claimed: '已占用时间窗，等待发起',
  fired: '已发起',
  missed: '已错过（到点时电脑未运行或处于睡眠）',
  skipped_budget: '已跳过：额度不足',
  skipped_consent: '已跳过：配置修改后尚未重新同意',
  window_too_short: '已跳过：剩余时间窗过短',
};

interface ScheduleDraft {
  id: string | null;
  spec: SpecDraft;
  days: number;
  start: string;
  end: string;
  timeZone: string;
  refresh: { provider: string; minute: string }[];
  budget: BudgetDraft;
}

interface ConsentState {
  schedule: RaceScheduleView;
  /** 打开确认时复述给用户的摘要；同意请求原样以它作为 expectedDigest。 */
  digest: string;
  invalidated: string | null;
  error: string | null;
}

interface FiresState {
  scheduleId: string;
  items: RaceScheduleFireView[];
  nextCursor: string | null;
  loading: boolean;
  error: string | null;
}

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function isTimeZone(value: string): boolean {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

function newDraft(): ScheduleDraft {
  return {
    id: null,
    spec: emptySpecDraft(),
    days: 0b0011111,
    start: '02:00',
    end: '06:00',
    timeZone: localTimeZone(),
    refresh: [],
    budget: { ...DEFAULT_BUDGET, maxTokens: '1000000', maxCostUsd: '20' },
  };
}

function draftFromView(view: RaceScheduleView): ScheduleDraft {
  return {
    id: view.id,
    spec: specToDraft(view.spec),
    days: view.daysMask,
    start: minutesToTime(view.windowStartMin),
    end: minutesToTime(view.windowEndMin),
    timeZone: view.timeZone,
    refresh: view.refresh.map((row) => ({ provider: row.provider, minute: minutesToTime(row.minute) })),
    budget: budgetToDraft(view.budget),
  };
}

function buildUpsert(projectId: string, draft: ScheduleDraft): { req: RaceScheduleUpsertReq } | { error: string } {
  const spec = buildSpec(projectId, draft.spec);
  if ('error' in spec) return spec;
  if (draft.days < 1 || draft.days > 127) return { error: '请至少选择一天。' };
  const start = timeToMinutes(draft.start);
  const end = timeToMinutes(draft.end);
  if (start === null || end === null) return { error: '请填写有效的开始与结束时间。' };
  if (start === end) return { error: '开始与结束时间不能相同。' };
  const timeZone = draft.timeZone.trim();
  if (!isTimeZone(timeZone)) return { error: '时区无效，请填写如 Asia/Shanghai 这样的时区名称。' };
  const refresh: RaceRefreshRow[] = [];
  for (const row of draft.refresh) {
    const provider = row.provider.trim();
    const minute = timeToMinutes(row.minute);
    if (!provider || minute === null) return { error: '额度刷新需要同时填写服务商与时间。' };
    refresh.push({ provider, minute });
  }
  const budget = buildBudget(draft.budget, '日程总预算');
  if ('error' in budget) return budget;
  return {
    req: {
      ...(draft.id ? { id: draft.id } : {}),
      projectId,
      spec: spec.spec,
      daysMask: draft.days,
      windowStartMin: start,
      windowEndMin: end,
      timeZone,
      refresh,
      budget: budget.budget,
    },
  };
}

export function RaceSchedules({ projectId, onViewReport }: { projectId: string; onViewReport: (runId: string) => void }) {
  const titleId = useId();
  const [schedules, setSchedules] = useState<RaceScheduleView[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editor, setEditor] = useState<ScheduleDraft | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [consent, setConsent] = useState<ConsentState | null>(null);
  const [retire, setRetire] = useState<RaceScheduleView | null>(null);
  const [fires, setFires] = useState<FiresState | null>(null);
  const firesGeneration = useRef(0);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);

  const load = useCallback(async (): Promise<RaceScheduleView[] | null> => {
    try {
      const list = await ipc.raceScheduleList({ projectId });
      if (mounted.current) {
        setSchedules(list);
        setLoadError(null);
      }
      return list;
    } catch (reason) {
      if (mounted.current) setLoadError(errorText(reason));
      return null;
    }
  }, [projectId]);

  useEffect(() => {
    mounted.current = true;
    setFires(null);
    void load();
    return () => {
      ++firesGeneration.current;
      mounted.current = false;
    };
  }, [load]);

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!editor || busy) return;
    const built = buildUpsert(projectId, editor);
    if ('error' in built) {
      setEditorError(built.error);
      return;
    }
    setBusy(true);
    setEditorError(null);
    try {
      const view = await ipc.raceScheduleUpsert(built.req);
      if (!mounted.current) return;
      setEditor(null);
      setNotice(
        view.consentedDigest === view.scheduleDigest
          ? '已保存。'
          : '已保存为草稿：需要你核对配置摘要并同意后，才会按时间窗自动发起。',
      );
      await load();
    } catch (reason) {
      if (mounted.current) setEditorError(errorText(reason));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const openConsent = (schedule: RaceScheduleView): void => {
    setNotice(null);
    setConsent({ schedule, digest: schedule.scheduleDigest, invalidated: null, error: null });
  };

  const confirmConsent = async (): Promise<void> => {
    if (!consent) return;
    const { schedule, digest } = consent;
    setBusy(true);
    try {
      await ipc.raceScheduleConsent({ id: schedule.id, expectedDigest: digest });
      if (!mounted.current) return;
      setConsent(null);
      setNotice('已同意，日程已按当前配置生效。');
      await load();
    } catch (reason) {
      if (!mounted.current) return;
      const error = toAppError(reason);
      if (hasErrorCode(error, 'CONFIRM_DIGEST_MISMATCH')) {
        // 配置已变化：旧确认作废，按最新摘要重新复述，必须再次同意
        const list = await load();
        if (!mounted.current) return;
        const fresh = list?.find((item) => item.id === schedule.id) ?? null;
        if (fresh && fresh.state !== 'retired') {
          setConsent({ schedule: fresh, digest: fresh.scheduleDigest, invalidated: '日程配置已变化', error: null });
        } else {
          setConsent(null);
          setNotice('日程已变化或已停用，请重新查看。');
        }
        return;
      }
      setConsent((current) => (current ? { ...current, error: errorText(error) } : current));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const changeState = async (schedule: RaceScheduleView, state: 'active' | 'paused' | 'retired'): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await ipc.raceScheduleSetState({ id: schedule.id, state });
      if (!mounted.current) return;
      setNotice(state === 'paused' ? '已暂停。' : state === 'active' ? '已恢复。' : '已停用。');
      setRetire(null);
    } catch (reason) {
      if (!mounted.current) return;
      const error = toAppError(reason);
      setNotice(
        hasErrorCode(error, 'RUN_STATE_STALE')
          ? '日程状态或配置已变化，已重新读取；如配置有修改，请先重新同意。'
          : errorText(error),
      );
      setRetire(null);
    } finally {
      await load();
      if (mounted.current) setBusy(false);
    }
  };

  const loadFires = async (scheduleId: string, cursor: string | null): Promise<void> => {
    const mine = ++firesGeneration.current;
    setFires((current) => ({
      scheduleId,
      items: cursor && current?.scheduleId === scheduleId ? current.items : [],
      nextCursor: null,
      loading: true,
      error: null,
    }));
    try {
      const page = await ipc.raceScheduleFires({ scheduleId, ...(cursor ? { cursor } : {}) });
      if (mine !== firesGeneration.current) return;
      setFires((current) => ({
        scheduleId,
        items: [...(current?.scheduleId === scheduleId ? current.items : []), ...page.items],
        nextCursor: page.nextCursor,
        loading: false,
        error: null,
      }));
    } catch (reason) {
      if (mine !== firesGeneration.current) return;
      setFires((current) => ({
        scheduleId,
        items: current?.scheduleId === scheduleId ? current.items : [],
        nextCursor: cursor,
        loading: false,
        error: errorText(reason),
      }));
    }
  };

  return (
    <section className="np-section rc-schedules" aria-labelledby={titleId} data-testid="race-schedules">
      <div className="np-section-head">
        <h3 id={titleId}>定时竞速</h3>
      </div>
      <p className="np-hint">在指定时间窗内自动发起竞速。每次修改配置都会生成新的配置摘要，需要你重新核对并同意后才会生效。</p>
      {notice && (
        <p className="remedy-note tone-info" role="status" data-testid="race-schedules-notice">
          {notice}
        </p>
      )}
      {loadError && (
        <p className="remedy-note tone-warn" role="alert">
          暂时无法读取定时竞速：{loadError}
        </p>
      )}
      {schedules === null && !loadError && (
        <p className="np-status" role="status">
          正在读取定时竞速…
        </p>
      )}
      {schedules && schedules.length === 0 && <p className="np-empty">还没有定时竞速。</p>}
      {schedules && schedules.length > 0 && (
        <ul className="rc-schedule-list" aria-label="定时竞速列表">
          {schedules.map((schedule) => {
            const consented = schedule.consentedDigest !== null && schedule.consentedDigest === schedule.scheduleDigest;
            const retired = schedule.state === 'retired';
            return (
              <li
                key={schedule.id}
                className="rc-schedule"
                data-testid={`race-schedule-${schedule.id}`}
                data-schedule-state={schedule.state}
              >
                <div className="rc-schedule-head">
                  <strong className="rc-schedule-title">{schedule.spec.prompt}</strong>
                  <span className="rc-state">{SCHEDULE_STATE_LABEL[schedule.state]}</span>
                </div>
                <p className="rc-meta">
                  {daysText(schedule.daysMask)} {minutesToTime(schedule.windowStartMin)}–{minutesToTime(schedule.windowEndMin)}（
                  {schedule.timeZone}）· 下次触发：{formatTime(schedule.nextFireAt)}
                </p>
                <p className="rc-meta">
                  配置摘要 <code title={schedule.scheduleDigest}>{digestPreview(schedule.scheduleDigest)}</code> · {consentText(schedule)}
                </p>
                {schedule.keepAwake === 'unavailable' && !retired && (
                  <p className="pol-warn" role="note" data-testid="race-keep-awake-warning">
                    无法阻止系统睡眠：本机当前不支持防休眠，到点时若电脑处于睡眠或关机，本次竞速会被记为「已错过」。
                  </p>
                )}
                <div className="rc-actions">
                  {!retired && !consented && (
                    <button type="button" className="btn-solid btn-sm" disabled={busy} onClick={() => openConsent(schedule)}>
                      核对并同意
                    </button>
                  )}
                  {schedule.state === 'active' && (
                    <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => void changeState(schedule, 'paused')}>
                      暂停
                    </button>
                  )}
                  {schedule.state === 'paused' && consented && (
                    <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => void changeState(schedule, 'active')}>
                      恢复
                    </button>
                  )}
                  {!retired && (
                    <button
                      type="button"
                      className="btn-subtle btn-sm"
                      disabled={busy}
                      onClick={() => {
                        setEditor(draftFromView(schedule));
                        setEditorError(null);
                      }}
                    >
                      编辑
                    </button>
                  )}
                  <button type="button" className="btn-subtle btn-sm" onClick={() => void loadFires(schedule.id, null)}>
                    触发记录
                  </button>
                  {!retired && (
                    <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => setRetire(schedule)}>
                      停用
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {consent && (
        <ConfirmGate
          action="同意定时竞速"
          target={consent.schedule.id}
          impact="同意后，将在下列时间窗内按此配置自动发起竞速并消耗额度；之后任何配置修改都需要重新同意。"
          invalidated={consent.invalidated}
          confirmLabel={consent.invalidated ? '按新摘要重新同意' : '同意并启用'}
          busy={busy}
          onCancel={() => setConsent(null)}
          onConfirm={confirmConsent}
        >
          <ScheduleFacts schedule={consent.schedule} digest={consent.digest} />
          {consent.error && (
            <p className="remedy-note tone-warn" role="alert">
              {consent.error}
            </p>
          )}
        </ConfirmGate>
      )}

      {retire && (
        <ConfirmGate
          action="停用定时竞速"
          target={retire.id}
          impact="停用后该日程不会再自动发起，也不能重新启用；已有的战绩与触发记录会保留。"
          danger
          busy={busy}
          onCancel={() => setRetire(null)}
          onConfirm={() => changeState(retire, 'retired')}
        />
      )}

      {fires && (
        <div className="rc-fires" data-testid="race-fires">
          <p className="rc-fires-head">
            <strong>触发记录</strong>
            <button type="button" className="btn-subtle btn-sm" onClick={() => {
              ++firesGeneration.current;
              setFires(null);
            }}>
              收起
            </button>
          </p>
          {fires.loading && fires.items.length === 0 && (
            <p className="np-status" role="status">
              正在读取触发记录…
            </p>
          )}
          {!fires.loading && fires.items.length === 0 && !fires.error && <p className="np-empty">暂无触发记录。</p>}
          {fires.items.length > 0 && (
            <ul className="m4-change-list" aria-label="触发记录">
              {fires.items.map((fire) => {
                const runId = fire.runId;
                return (
                  <li key={`${fire.scheduleId}-${fire.windowKey}`} data-fire-state={fire.state}>
                    {fire.windowKey} · {FIRE_STATE_LABEL[fire.state] ?? '其他状态'}
                    {fire.firedAt !== null && ` · ${formatTime(fire.firedAt)}`}
                    {runId && (
                      <button type="button" className="btn-subtle btn-sm" onClick={() => onViewReport(runId)}>
                        查看战绩
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {fires.error && (
            <p className="remedy-note tone-warn" role="alert">
              {fires.error}
            </p>
          )}
          {fires.nextCursor && !fires.loading && (
            <button type="button" className="btn-subtle btn-sm" onClick={() => void loadFires(fires.scheduleId, fires.nextCursor)}>
              加载更多
            </button>
          )}
        </div>
      )}

      {editor ? (
        <ScheduleEditor
          value={editor}
          disabled={busy}
          error={editorError}
          onChange={setEditor}
          onCancel={() => {
            setEditor(null);
            setEditorError(null);
          }}
          onSubmit={(event) => void save(event)}
        />
      ) : (
        <div className="rc-actions">
          <button
            type="button"
            className="btn-subtle btn-sm"
            onClick={() => {
              setEditor(newDraft());
              setEditorError(null);
            }}
          >
            新建定时竞速
          </button>
        </div>
      )}
    </section>
  );
}

function ScheduleFacts({ schedule, digest }: { schedule: RaceScheduleView; digest: string }) {
  return (
    <dl className="dd-facts rc-consent-facts" data-testid="race-consent-facts">
      <div>
        <dt>配置摘要</dt>
        <dd>
          <code className="rc-digest" data-testid="race-consent-digest">
            {digest}
          </code>
        </dd>
      </div>
      <div>
        <dt>时间窗</dt>
        <dd>
          {daysText(schedule.daysMask)} {minutesToTime(schedule.windowStartMin)}–{minutesToTime(schedule.windowEndMin)}（
          {schedule.timeZone}）
        </dd>
      </div>
      <div>
        <dt>任务</dt>
        <dd>{schedule.spec.prompt}</dd>
      </div>
      <div>
        <dt>席位</dt>
        <dd>{schedule.spec.seats.map((seat) => seat.model).join('、')}</dd>
      </div>
      <div>
        <dt>单次预算</dt>
        <dd>{budgetText(schedule.spec.budget)}</dd>
      </div>
      <div>
        <dt>日程预算</dt>
        <dd>{budgetText(schedule.budget)}</dd>
      </div>
      {schedule.refresh.length > 0 && (
        <div>
          <dt>额度刷新</dt>
          <dd>{schedule.refresh.map((row) => `${row.provider} ${minutesToTime(row.minute)}`).join('、')}</dd>
        </div>
      )}
    </dl>
  );
}

function ScheduleEditor({
  value,
  disabled,
  error,
  onChange,
  onCancel,
  onSubmit,
}: {
  value: ScheduleDraft;
  disabled: boolean;
  error: string | null;
  onChange: (next: ScheduleDraft) => void;
  onCancel: () => void;
  onSubmit: (event: FormEvent) => void;
}) {
  const setRefresh = (index: number, patch: Partial<ScheduleDraft['refresh'][number]>): void => {
    onChange({ ...value, refresh: value.refresh.map((row, i) => (i === index ? { ...row, ...patch } : row)) });
  };
  return (
    <form className="rc-editor" aria-label={value.id ? '编辑定时竞速' : '新建定时竞速'} onSubmit={onSubmit}>
      <RaceSpecFields value={value.spec} disabled={disabled} onChange={(spec) => onChange({ ...value, spec })} />
      <fieldset className="rc-fieldset rc-days">
        <legend>运行日期</legend>
        {DAY_LABELS.map((day, index) => (
          <label key={day} className="rc-day">
            <input
              type="checkbox"
              checked={(value.days & (1 << index)) !== 0}
              disabled={disabled}
              onChange={(event) =>
                onChange({ ...value, days: event.target.checked ? value.days | (1 << index) : value.days & ~(1 << index) })
              }
            />
            <span>周{day}</span>
          </label>
        ))}
      </fieldset>
      <fieldset className="rc-fieldset">
        <legend>时间窗</legend>
        <label className="rc-field">
          <span>开始时间</span>
          <input type="time" value={value.start} disabled={disabled} onChange={(event) => onChange({ ...value, start: event.target.value })} />
        </label>
        <label className="rc-field">
          <span>结束时间</span>
          <input type="time" value={value.end} disabled={disabled} onChange={(event) => onChange({ ...value, end: event.target.value })} />
        </label>
        <label className="rc-field">
          <span>时区</span>
          <input value={value.timeZone} disabled={disabled} onChange={(event) => onChange({ ...value, timeZone: event.target.value })} />
        </label>
      </fieldset>
      <fieldset className="rc-fieldset">
        <legend>额度刷新时间（可选）</legend>
        {value.refresh.map((row, index) => (
          <div className="rc-seat" key={index}>
            <label className="rc-field">
              <span>服务商</span>
              <input value={row.provider} disabled={disabled} onChange={(event) => setRefresh(index, { provider: event.target.value })} />
            </label>
            <label className="rc-field">
              <span>刷新时间</span>
              <input type="time" value={row.minute} disabled={disabled} onChange={(event) => setRefresh(index, { minute: event.target.value })} />
            </label>
            <button
              type="button"
              className="btn-subtle btn-sm"
              disabled={disabled}
              onClick={() => onChange({ ...value, refresh: value.refresh.filter((_, i) => i !== index) })}
            >
              移除
            </button>
          </div>
        ))}
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={disabled}
          onClick={() => onChange({ ...value, refresh: [...value.refresh, { provider: '', minute: '00:00' }] })}
        >
          添加刷新时间
        </button>
      </fieldset>
      <BudgetFields legend="日程总预算" value={value.budget} disabled={disabled} onChange={(budget) => onChange({ ...value, budget })} />
      {error && (
        <p className="remedy-note tone-warn" role="alert">
          {error}
        </p>
      )}
      <div className="rc-actions">
        <button type="button" className="btn-subtle btn-sm" disabled={disabled} onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="btn-solid btn-sm" disabled={disabled}>
          保存为草稿
        </button>
      </div>
    </form>
  );
}
