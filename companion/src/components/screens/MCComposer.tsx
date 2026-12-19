// 下发：已授权项目、四种执行形态（只读快问 / 仅出规划卡 / 沙箱交付 / 并行赛马 2..=4 席位）、任务说明与 @ 引用、
// 单次预算滑块（上限 = 本设备封顶）。@ 引用胶囊只来自文件搜索结果；同模型席位温和提示「独立性：低」（不阻断）；
// 「直接写入」只在本设备持有对应授权时出现在「高级」并附风险说明；没有开始时间输入；
// 电脑端关闭下发开关时整屏置灰并说明需在电脑上开启。
// live 模式（已配对）：项目来自 project.list（与本设备授权范围求交）、会话来自 session.list、@ 引用只来自
// project.files.search 结果；只读快问走 T1 run.start，仅出规划 / 沙箱交付 / 并行赛马 / 直接写入一律经统一签批流
// 提交 orch.start（网关要求确认时进入所见即所签）；赛马席位模型由用户逐席填写；没有开始时间输入。

import { DEMO_FILE_SEARCH, DEMO_PROJECTS, DEMO_RACE_SEATS } from '../../app/demo';
import {
  liveIssueText,
  liveSigned,
  onSessionScrub,
  runConfirmable,
  runLiveQuery,
  useLiveDevice,
  useLiveMode,
  useLiveQuery,
} from '../../app/live-ui';
import { go } from '../../app/router';
import { createStore, useStore } from '../../app/store';
import { composeStore, prepareSign, sessionStore, showToast, type ComposeMode } from '../../app/ui-state';
import type { TierLevel } from '../../app/view';
import type { ProjectFilesSearchResult } from '../../ccp/bindings/ProjectFilesSearchResult';
import type { ProjectListResult } from '../../ccp/bindings/ProjectListResult';
import type { SessionListResult } from '../../ccp/bindings/SessionListResult';
import type { UnsignedParams } from '../../ccp/client';
import { useEffect } from '../../ui/runtime';
import { FlowBanner, useFlowBusy } from '../ui/LiveBits';
import { formatNumber, seatLabel } from '../ui/labels';
import { Screen } from '../ui/Screen';
import { SlideConfirm } from '../ui/SlideConfirm';
import { TierBadge } from '../ui/TierBadge';

interface ModeOption {
  readonly id: ComposeMode;
  readonly title: string;
  readonly hint: string;
  readonly tier: TierLevel;
}

const MODES: readonly ModeOption[] = [
  { id: 'quick', title: '只读快问', hint: '不写文件，快速追问当前会话', tier: 't1' },
  { id: 'plan', title: '仅出规划卡', hint: '先出方案，等你拍板后再执行', tier: 't1' },
  { id: 'sandbox', title: '沙箱交付', hint: '独立工作树内编码，并附验证证据', tier: 't2' },
  { id: 'race', title: '并行赛马', hint: '多个席位并行完成同一任务', tier: 't2' },
];

const DIRECT_MODE: ModeOption = {
  id: 'direct',
  title: '直接写入',
  hint: '不经沙箱，直接改动电脑上的工作区',
  tier: 't3',
};

const BUDGET_STEP = 10_000;
const MIN_SEATS = 2;
const MAX_SEATS = 4;
const DIRECT_GRANT = 'direct_write';

const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

function modeOf(id: ComposeMode): ModeOption {
  return id === 'direct' ? DIRECT_MODE : (MODES.find((mode) => mode.id === id) ?? MODES[0]);
}

export function MCComposer() {
  return useLiveMode() ? <LiveComposer /> : <DemoComposer />;
}

function DemoComposer() {
  const device = useStore(sessionStore, (state) => state.device);
  const compose = useStore(composeStore, (state) => state);
  const mode = modeOf(compose.mode);
  const projects = DEMO_PROJECTS.projects.filter((project) => device.scopes.includes(project.projectId));
  const canDirect = device.grants.includes(DIRECT_GRANT);
  const budgetMax = device.maxTaskBudgetTokens;
  const budget = Math.min(compose.budget, budgetMax);
  const seatModels = compose.seats.map((seatId) => DEMO_RACE_SEATS.find((seat) => seat.seatId === seatId)?.model);
  const lowIndependence = new Set(seatModels).size < seatModels.length;
  const query = compose.query.trim().toLowerCase();
  const results = DEMO_FILE_SEARCH.paths.filter(
    (path) => !compose.refs.includes(path) && (query === '' || path.toLowerCase().includes(query)),
  );

  const update = (patch: Partial<typeof compose>): void => composeStore.update((state) => ({ ...state, ...patch }));
  const toggleSeat = (seatId: string): void => {
    const selected = compose.seats.includes(seatId);
    if (selected && compose.seats.length <= MIN_SEATS) return;
    if (!selected && compose.seats.length >= MAX_SEATS) return;
    update({ seats: selected ? compose.seats.filter((id) => id !== seatId) : [...compose.seats, seatId] });
  };
  const sendReadOnly = (): void => {
    update({ sent: true });
    showToast(`已下发「${mode.title}」，电脑开始处理`);
    go('today');
  };
  const sendSigned = (): void => {
    prepareSign('dispatch');
    go('sign');
  };

  return (
    <Screen id="compose">
      {!device.allowTaskDispatch && (
        <section class="card card-danger" role="note">
          <strong>下发开关已关闭</strong>
          <p class="muted">电脑端关闭了手机下发任务，请在电脑上开启后再试。</p>
        </section>
      )}
      <fieldset class={device.allowTaskDispatch ? 'compose' : 'compose greyed'} disabled={!device.allowTaskDispatch}>
        <section class="card" aria-label="已授权项目">
          <h2 class="card-title">已授权项目</h2>
          <div class="chips">
            {projects.map((project) => (
              <button
                key={project.projectId}
                type="button"
                class="chip"
                aria-pressed={project.projectId === compose.projectId}
                onClick={() => update({ projectId: project.projectId })}
              >
                {project.projectId}
              </button>
            ))}
          </div>
        </section>

        <section class="card" aria-label="执行形态">
          <div class="row">
            <h2 class="card-title">执行形态</h2>
            <TierBadge tier={mode.tier} />
          </div>
          <div class="mode-grid">
            {MODES.map((option) => (
              <button
                key={option.id}
                type="button"
                class="mode-tile"
                aria-pressed={option.id === compose.mode}
                onClick={() => update({ mode: option.id })}
              >
                <strong>{option.title}</strong>
                <span class="muted small">{option.hint}</span>
              </button>
            ))}
          </div>
          {compose.mode === 'race' && (
            <div class="race" aria-label="赛马席位">
              <p class="muted small">选择二到四个席位；评分功能后续版本启用。</p>
              <div class="chips">
                {DEMO_RACE_SEATS.map((seat) => (
                  <button
                    key={seat.seatId}
                    type="button"
                    class="chip"
                    aria-pressed={compose.seats.includes(seat.seatId)}
                    onClick={() => toggleSeat(seat.seatId)}
                  >
                    {seatLabel(seat.seatId)} · {seat.model}
                  </button>
                ))}
              </div>
              <p class="muted small">已选 {compose.seats.length} 个席位</p>
              {lowIndependence && (
                <p class="hint" role="note">
                  独立性：低。所选席位中有相同模型，交叉验证的说服力会打折扣（不影响下发）。
                </p>
              )}
            </div>
          )}
          {canDirect && (
            <div class="advanced">
              <button
                type="button"
                class="btn btn-ghost"
                aria-expanded={compose.advanced}
                onClick={() => update({ advanced: !compose.advanced })}
              >
                {compose.advanced ? '收起高级选项' : '高级选项'}
              </button>
              {compose.advanced && (
                <div class="mode-grid">
                  <button
                    type="button"
                    class="mode-tile"
                    aria-pressed={compose.mode === 'direct'}
                    onClick={() => update({ mode: 'direct' })}
                  >
                    <strong>{DIRECT_MODE.title}</strong>
                    <span class="muted small">{DIRECT_MODE.hint}</span>
                  </button>
                  <p class="hint risk" role="note">
                    风险提示：直接写入会绕过工作树隔离，改动立即落在电脑上的项目中，请确认已提交或备份。
                  </p>
                </div>
              )}
            </div>
          )}
        </section>

        <section class="card" aria-label="任务说明">
          <label class="form-field">
            <span>任务说明</span>
            <textarea
              rows={3}
              value={compose.prompt}
              onInput={(event) => update({ prompt: event.currentTarget.value })}
            />
          </label>
          <div class="chips" aria-label="引用文件">
            {compose.refs.map((path) => (
              <button
                key={path}
                type="button"
                class="chip"
                aria-label={`移除引用 ${fileName(path)}`}
                onClick={() => update({ refs: compose.refs.filter((ref) => ref !== path) })}
              >
                @{fileName(path)} ✕
              </button>
            ))}
            <button
              type="button"
              class="chip"
              aria-expanded={compose.searching}
              onClick={() => update({ searching: !compose.searching, query: '' })}
            >
              ＋ @ 引用文件
            </button>
          </div>
          {compose.searching && (
            <div class="search">
              <input
                type="search"
                aria-label="搜索项目文件"
                placeholder="输入文件名搜索"
                value={compose.query}
                onInput={(event) => update({ query: event.currentTarget.value })}
              />
              <ul class="results">
                {results.map((path) => (
                  <li key={path}>
                    <button
                      type="button"
                      class="link-row mono"
                      onClick={() => update({ refs: [...compose.refs, path], searching: false, query: '' })}
                    >
                      {path}
                    </button>
                  </li>
                ))}
              </ul>
              {results.length === 0 && <p class="muted small">没有匹配的文件</p>}
            </div>
          )}
        </section>

        <section class="card" aria-label="单次预算">
          <label class="form-field">
            <span class="row">
              <span>单次预算（超出后自动挂起）</span>
              <span class="budget-value">
                {formatNumber(budget)} / 封顶 {formatNumber(budgetMax)}
              </span>
            </span>
            <input
              type="range"
              aria-label="单次预算"
              min={BUDGET_STEP}
              max={budgetMax}
              step={BUDGET_STEP}
              value={budget}
              onInput={(event) => update({ budget: Number(event.currentTarget.value) })}
            />
          </label>
        </section>

        {compose.mode === 'direct' ? (
          <p class="desk-note" role="note">
            直接写入的手机端签名后续版本启用，请在电脑上发起。
          </p>
        ) : mode.tier === 't1' ? (
          <SlideConfirm label={`滑动下发${mode.title}`} onConfirm={sendReadOnly} disabled={!device.allowTaskDispatch} />
        ) : (
          <div class="actions">
            <button type="button" class="btn btn-primary" onClick={sendSigned}>
              生物识别签名并下发
            </button>
            <p class="muted small">写入类任务一律在独立工作树中执行，签名前会逐字段展示待签内容。</p>
          </div>
        )}
      </fieldset>
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

/** 直接写入下发只对持有该授予的设备出现在「高级」中（并附 T3 风险说明）。 */
const DIRECT_DISPATCH_GRANT = 'direct_write_dispatch';
const SEARCH_LIMIT = 20;

interface LiveSeat {
  readonly seatId: string;
  readonly model: string;
}

interface LiveComposeState {
  readonly mode: ComposeMode;
  readonly projectId: string | null;
  readonly sessionId: string | null;
  readonly prompt: string;
  readonly refs: readonly string[];
  readonly query: string;
  readonly budget: number | null;
  readonly seats: readonly LiveSeat[];
  readonly advanced: boolean;
  readonly sending: boolean;
  readonly message: string | null;
}

const INITIAL_LIVE: LiveComposeState = {
  mode: 'sandbox',
  projectId: null,
  sessionId: null,
  prompt: '',
  refs: [],
  query: '',
  budget: null,
  seats: [
    { seatId: 'seat-1', model: '' },
    { seatId: 'seat-2', model: '' },
  ],
  advanced: false,
  sending: false,
  message: null,
};

const liveComposeStore = createStore<LiveComposeState>(INITIAL_LIVE);
// 撤权 / 自吊销：任务说明、@ 引用、搜索词、席位与结果态随统一清理入口同步清空（重新配对后不残留上一会话输入）。
onSessionScrub(() => liveComposeStore.set(INITIAL_LIVE));

interface SessionsData {
  readonly projectId: string;
  readonly result: SessionListResult;
}

interface FilesData {
  readonly projectId: string;
  readonly result: ProjectFilesSearchResult;
}

function orchParams(state: LiveComposeState, projectId: string, budget: number): UnsignedParams<'orch.start'> {
  const task = {
    projectId,
    sessionId: null,
    templateId: null,
    prompt: state.prompt.trim(),
    refs: [...state.refs],
    maxBudgetTokens: budget,
  };
  switch (state.mode) {
    case 'plan':
      return { mode: 'plan_only', ...task };
    case 'race':
      return { mode: 'race', ...task, seats: state.seats.map((seat) => ({ seatId: seat.seatId, model: seat.model.trim() })) };
    case 'direct':
      return { mode: 'direct', ...task };
    default:
      return { mode: 'sandbox_write', ...task };
  }
}

function LiveComposer() {
  const device = useLiveDevice();
  const state = useStore(liveComposeStore, (value) => value);
  const projectsQuery = useLiveQuery<ProjectListResult>('mc.projects');
  const sessionsQuery = useLiveQuery<SessionsData>('mc.sessions');
  const filesQuery = useLiveQuery<FilesData>('mc.files');
  const busy = useFlowBusy('compose') || state.sending;
  const update = (patch: Partial<LiveComposeState>): void => liveComposeStore.update((current) => ({ ...current, ...patch }));

  useEffect(() => {
    void runLiveQuery('mc.projects', (runtime) => runtime.call('project.list', {}));
  }, []);

  const scopes = device?.scopes ?? [];
  const projects =
    projectsQuery.status === 'ready' ? projectsQuery.data.projects.filter((project) => scopes.includes(project.projectId)) : [];
  const projectId = state.projectId !== null && projects.some((p) => p.projectId === state.projectId) ? state.projectId : null;

  useEffect(() => {
    if (projectId === null || state.mode !== 'quick') return;
    void runLiveQuery('mc.sessions', async (runtime) => ({
      projectId,
      result: await runtime.call('session.list', { projectId }),
    }));
  }, [projectId, state.mode]);

  const allowed = device?.allowTaskDispatch === true;
  const canDirect = device?.grants.includes(DIRECT_DISPATCH_GRANT) === true;
  const mode = modeOf(state.mode === 'direct' && !canDirect ? 'sandbox' : state.mode);
  const budgetMax = device?.maxTaskBudgetTokens ?? 0;
  const budget = Math.min(budgetMax, Math.max(BUDGET_STEP, state.budget ?? budgetMax));
  const sessions =
    sessionsQuery.status === 'ready' && sessionsQuery.data.projectId === projectId ? sessionsQuery.data.result.sessions : [];
  const files = filesQuery.status === 'ready' && filesQuery.data.projectId === projectId ? filesQuery.data.result : null;
  const results = files ? files.paths.filter((path) => !state.refs.includes(path)) : [];
  const seatModels = state.seats.map((seat) => seat.model.trim());
  const lowIndependence = seatModels.every((model) => model !== '') && new Set(seatModels).size < seatModels.length;
  const seatsReady = mode.id !== 'race' || seatModels.every((model) => model !== '');
  const ready = allowed && projectId !== null && state.prompt.trim() !== '' && seatsReady && (mode.id === 'quick' || budgetMax >= BUDGET_STEP);

  const search = (): void => {
    if (projectId === null || state.query.trim() === '') return;
    const query = state.query.trim();
    void runLiveQuery('mc.files', async (runtime) => ({
      projectId,
      result: await runtime.call('project.files.search', { projectId, query, limit: SEARCH_LIMIT }),
    }));
  };

  const sent = (): void => {
    liveComposeStore.set({ ...INITIAL_LIVE, projectId, mode: state.mode });
    showToast(`已下发「${mode.title}」，电脑开始处理`);
    go('today');
  };

  const send = async (): Promise<void> => {
    if (!ready || projectId === null) return;
    if (mode.id === 'quick') {
      update({ sending: true, message: null });
      try {
        await liveSigned('run.start', {
          projectId,
          ...(state.sessionId === null ? {} : { sessionId: state.sessionId }),
          prompt: state.prompt.trim(),
          refs: [...state.refs],
        });
        update({ sending: false });
        sent();
      } catch (error) {
        update({ sending: false, message: liveIssueText(error) });
      }
      return;
    }
    const result = await runConfirmable('orch.start', orchParams({ ...state, mode: mode.id }, projectId, budget), {
      title: `下发：${mode.title}`,
      returnTo: 'compose',
    });
    if (result !== null) sent();
  };

  return (
    <Screen id="compose">
      {!allowed && (
        <section class="card card-danger" role="note">
          <strong>下发开关已关闭</strong>
          <p class="muted">电脑端关闭了手机下发任务，请在电脑上开启后再试。</p>
        </section>
      )}
      <fieldset class={allowed ? 'compose' : 'compose greyed'} disabled={!allowed || busy}>
        <section class="card" aria-label="已授权项目">
          <h2 class="card-title">已授权项目</h2>
          {projectsQuery.status === 'error' && (
            <p class="hint risk" role="alert">
              {projectsQuery.message}
            </p>
          )}
          <div class="chips">
            {projects.map((project) => (
              <button
                key={project.projectId}
                type="button"
                class="chip"
                aria-pressed={project.projectId === projectId}
                onClick={() => update({ projectId: project.projectId, sessionId: null, refs: [] })}
              >
                {project.projectId}
              </button>
            ))}
          </div>
          {projectsQuery.status === 'ready' && projects.length === 0 && (
            <p class="muted small">本设备暂无已授权项目，请在电脑上授权。</p>
          )}
        </section>

        <section class="card" aria-label="执行形态">
          <div class="row">
            <h2 class="card-title">执行形态</h2>
            <TierBadge tier={mode.tier} />
          </div>
          <div class="mode-grid">
            {MODES.map((option) => (
              <button
                key={option.id}
                type="button"
                class="mode-tile"
                aria-pressed={option.id === mode.id}
                onClick={() => update({ mode: option.id })}
              >
                <strong>{option.title}</strong>
                <span class="muted small">{option.hint}</span>
              </button>
            ))}
          </div>
          {mode.id === 'quick' && sessions.length > 0 && (
            <div class="chips" aria-label="追问会话">
              {sessions.map((session) => (
                <button
                  key={session.sessionId}
                  type="button"
                  class="chip mono"
                  aria-pressed={session.sessionId === state.sessionId}
                  onClick={() =>
                    update({ sessionId: session.sessionId === state.sessionId ? null : session.sessionId })
                  }
                >
                  {session.sessionId.slice(0, 8)}
                </button>
              ))}
            </div>
          )}
          {mode.id === 'race' && (
            <div class="race" aria-label="赛马席位">
              <p class="muted small">二到四个席位，逐席填写电脑上可用的模型。</p>
              {state.seats.map((seat, index) => (
                <label key={seat.seatId} class="form-field">
                  <span>{seatLabel(seat.seatId)} 模型</span>
                  <input
                    value={seat.model}
                    onInput={(event) => {
                      const model = event.currentTarget.value;
                      update({ seats: state.seats.map((item, i) => (i === index ? { ...item, model } : item)) });
                    }}
                  />
                </label>
              ))}
              <div class="row">
                <button
                  type="button"
                  class="btn btn-ghost"
                  disabled={state.seats.length >= MAX_SEATS}
                  onClick={() => update({ seats: [...state.seats, { seatId: `seat-${state.seats.length + 1}`, model: '' }] })}
                >
                  添加席位
                </button>
                <button
                  type="button"
                  class="btn btn-ghost"
                  disabled={state.seats.length <= MIN_SEATS}
                  onClick={() => update({ seats: state.seats.slice(0, -1) })}
                >
                  移除席位
                </button>
              </div>
              {lowIndependence && (
                <p class="hint" role="note">
                  独立性：低。所选席位中有相同模型，交叉验证的说服力会打折扣（不影响下发）。
                </p>
              )}
            </div>
          )}
          {canDirect && (
            <div class="advanced">
              <button
                type="button"
                class="btn btn-ghost"
                aria-expanded={state.advanced}
                onClick={() => update({ advanced: !state.advanced })}
              >
                {state.advanced ? '收起高级选项' : '高级选项'}
              </button>
              {state.advanced && (
                <div class="mode-grid">
                  <button
                    type="button"
                    class="mode-tile"
                    aria-pressed={mode.id === 'direct'}
                    onClick={() => update({ mode: 'direct' })}
                  >
                    <strong>{DIRECT_MODE.title}</strong>
                    <span class="muted small">{DIRECT_MODE.hint}</span>
                  </button>
                  <p class="hint risk" role="note">
                    风险提示：直接写入会绕过工作树隔离，改动立即落在电脑上的项目中，请确认已提交或备份。
                  </p>
                </div>
              )}
            </div>
          )}
        </section>

        <section class="card" aria-label="任务说明">
          <label class="form-field">
            <span>任务说明</span>
            <textarea rows={3} value={state.prompt} onInput={(event) => update({ prompt: event.currentTarget.value })} />
          </label>
          <div class="chips" aria-label="引用文件">
            {state.refs.map((path) => (
              <button
                key={path}
                type="button"
                class="chip"
                aria-label={`移除引用 ${fileName(path)}`}
                onClick={() => update({ refs: state.refs.filter((ref) => ref !== path) })}
              >
                @{fileName(path)} ✕
              </button>
            ))}
          </div>
          <div class="search">
            <input
              type="search"
              aria-label="搜索项目文件"
              placeholder={projectId === null ? '先选择项目' : '输入文件名搜索'}
              value={state.query}
              disabled={projectId === null}
              onInput={(event) => update({ query: event.currentTarget.value })}
            />
            <button type="button" class="btn btn-ghost" disabled={projectId === null} onClick={search}>
              ＋ @ 引用文件
            </button>
            {filesQuery.status === 'error' && (
              <p class="hint risk" role="alert">
                {filesQuery.message}
              </p>
            )}
            {files && (
              <>
                <ul class="results">
                  {results.map((path) => (
                    <li key={path}>
                      <button
                        type="button"
                        class="link-row mono"
                        onClick={() => update({ refs: [...state.refs, path] })}
                      >
                        {path}
                      </button>
                    </li>
                  ))}
                </ul>
                {results.length === 0 && <p class="muted small">没有匹配的文件</p>}
                {files.truncated && <p class="muted small">结果较多，只显示前 {SEARCH_LIMIT} 条，请输入更具体的文件名。</p>}
              </>
            )}
          </div>
        </section>

        {mode.id !== 'quick' && (
          <section class="card" aria-label="单次预算">
            <label class="form-field">
              <span class="row">
                <span>单次预算（超出后自动挂起）</span>
                <span class="budget-value">
                  {formatNumber(budget)} / 封顶 {formatNumber(budgetMax)}
                </span>
              </span>
              <input
                type="range"
                aria-label="单次预算"
                min={BUDGET_STEP}
                max={budgetMax}
                step={BUDGET_STEP}
                value={budget}
                onInput={(event) => update({ budget: Number(event.currentTarget.value) })}
              />
            </label>
          </section>
        )}

        <FlowBanner route="compose" />
        {state.message && (
          <p class="hint risk" role="alert">
            {state.message}
          </p>
        )}

        {mode.tier === 't1' ? (
          <SlideConfirm
            key={`send-${mode.id}-${busy ? 'busy' : 'idle'}`}
            label={`滑动下发${mode.title}`}
            onConfirm={() => {
              void send();
            }}
            disabled={!ready || busy}
          />
        ) : (
          <div class="actions">
            <button
              type="button"
              class="btn btn-primary"
              disabled={!ready || busy}
              onClick={() => {
                void send();
              }}
            >
              {busy ? '正在提交…' : '生物识别签名并下发'}
            </button>
            <p class="muted small">写入类任务一律在独立工作树中执行，签名前会逐字段展示待签内容。</p>
          </div>
        )}
      </fieldset>
    </Screen>
  );
}
