/**
 * 放置确认冻结重发（AD-19 两段确认 · placement_confirm）状态层测试：
 * - 冻结引擎 sendWithPlacement：首发 structuredClone + 深冻结；确认后只用冻结副本附服务端 confirm 重发（逐字段深比较
 *   一致、仅多 confirm）；同一挑战重复确认只发一次；携票重发返回 CONFIRMATION_REQUIRED（新 digest）→ 旧票作废、以新挑战
 *   重开；返回 CONFIRM_DIGEST_MISMATCH（detail = null / placement_confirm · expired / scope_or_targets_changed）→ 转
 *   「已失效」，绝不自动发出无票请求，只有用户点击「重新提交」才以冻结副本无票发送一次（新挑战 / 策略收敛两条分支）；
 *   放弃后零请求；全程不建立任何本地计时。
 * - 四个入口：发送对话（state/composer · run_start）、启动编排（state/orchestration · orch_start）、实时探针
 *   （state/nodes · cli_probe）、自定义工具探针（state/customDrivers · driver_probe，确认类错误不进入 probeErrors）。
 * - 作用域切换失效：切换项目 / 会话 / 运行，或自定义工具配置修订后，挂起的确认立即失效、确认回调丢弃、零 IPC；
 *   携票重发在途时切换作用域，迟到的结果同样被丢弃。
 *
 * 错误夹具逐字段取自真实后端形态：CONFIRMATION_REQUIRED.detail = { reason, tier, summary, digest }（confirm::require）；
 * CONFIRM_DIGEST_MISMATCH.detail = null（confirm::require）或 { reason: 'placement_confirm', diagnostic }
 * （placement::verify），两者都不附新挑战。IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录，G0）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppError } from '../../ipc/errors';
import {
  defaultReviewConfig,
  type CliProbeReq,
  type CliProbeResult,
  type ConfirmGate,
  type CustomDriver,
  type DriverProbeReq,
  type DriverProbeResult,
  type DriverUpsertReq,
  type OrchStartReq,
  type OrchestrationRunView,
  type RunStartReq,
} from '../../ipc/types';
import { resetChatStore } from '../chat';
import { REMOTE_CLAUDE_TARGET_ID, resetComposerStore, useComposerStore } from '../composer';
import {
  draftToSpec,
  emptyDraft,
  resetCustomDriversStore,
  revokeProbePlacement,
  useCustomDriversStore,
} from '../customDrivers';
import { resetProbeStore, useProbeStore } from '../nodes';
import { resetOrchestrationStore, useOrchestrationStore } from '../orchestration';
import {
  freezeRequest,
  placementOwner,
  sendWithPlacement,
  type PlacementConfirmState,
  type PlacementFlowOptions,
  type PlacementScope,
} from '../preflight';
import { resetWorkspaceStore, useWorkspaceStore } from '../projects';

const fake = vi.hoisted(() => ({
  ipc: {
    runStart: vi.fn(),
    runCancel: vi.fn(),
    sessionDetail: vi.fn(),
    aliasesSnapshot: vi.fn(),
    orchStart: vi.fn(),
    orchGet: vi.fn(),
    cliProbe: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    driverProbe: vi.fn(),
    driverUpsert: vi.fn(),
    driverDelete: vi.fn(),
  },
}));

vi.mock('../../ipc/client', () => ({
  ipc: fake.ipc,
  captureIpcBackendGuard: () => () => true,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

/* ───────────────────────── 夹具（逐字段取自真实后端形态） ───────────────────────── */

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_C = 'c'.repeat(64);
const T = Date.UTC(2026, 11, 9, 8, 0, 0);

/** 未附票 → CONFIRMATION_REQUIRED，detail 携服务端签发的新挑战（扁平形状）。 */
function challenge(digest: string) {
  return {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Confirmation required',
    retryable: false,
    detail: { reason: 'placement_confirm', tier: 't2', summary: 'Placement rule requires confirmation', digest },
  };
}

/** 附票但与服务端重算的摘要不符（confirm::require 形态）：detail = null，不附新挑战。 */
const MISMATCH_PLAIN = {
  code: 'CONFIRM_DIGEST_MISMATCH',
  message: 'Confirmation digest mismatch',
  retryable: false,
  detail: null,
};

/** placement::verify 形态：detail = { reason: 'placement_confirm', diagnostic }，同样不附新挑战。 */
function placementMismatch(diagnostic: 'expired' | 'scope_or_targets_changed') {
  return {
    code: 'CONFIRM_DIGEST_MISMATCH',
    message: diagnostic === 'expired' ? 'Placement confirmation expired' : 'Placement scope or targets changed',
    retryable: false,
    detail: { reason: 'placement_confirm', diagnostic },
  };
}

function ticket(digest: string): ConfirmGate {
  return { reason: 'placement_confirm', digest };
}

/** 去掉 confirm 后的其余字段（重发体 = 冻结副本 + confirm）。 */
function withoutConfirm(body: object): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...body };
  delete rest.confirm;
  return rest;
}

function confirmOf(body: object): unknown {
  return (body as { confirm?: unknown }).confirm;
}

function hasConfirm(body: object): boolean {
  return Object.prototype.hasOwnProperty.call(body, 'confirm');
}

async function confirmNow(state: PlacementConfirmState | null | undefined): Promise<void> {
  if (!state) throw new Error('没有挂起的放置确认');
  await state.confirm();
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flush = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

/** 引擎测试桩：收集发布的确认状态与确认后的结果回调。 */
function harness<Req extends object, Res>(send: (req: Req) => Promise<Res>) {
  const box: { state: PlacementConfirmState | null; sent: Array<[Res, boolean]>; failed: AppError[] } = {
    state: null,
    sent: [],
    failed: [],
  };
  const options: PlacementFlowOptions<Req, Res> = {
    send,
    publish: (next) => {
      box.state = next;
    },
    onSent: (value, converged) => {
      box.sent.push([value, converged]);
    },
    onFailed: (error) => {
      box.failed.push(error);
    },
  };
  const panel = (): PlacementConfirmState => {
    if (box.state === null) throw new Error('没有挂起的放置确认');
    return box.state;
  };
  return { box, options, panel };
}

interface ProbeBody {
  id: string;
  live: boolean;
  model: string;
  nested: { args: string[] };
  confirm?: ConfirmGate;
}

function probeBody(): ProbeBody {
  return { id: 'tool-a', live: true, model: 'model-a', nested: { args: ['--first'] } };
}

const DRIVER_ID = 'my-aider';
const DRIVER_SPEC = draftToSpec({ ...emptyDraft(), displayName: 'My Aider', id: DRIVER_ID, command: 'aider' });

function driverResult(req: DriverProbeReq): DriverProbeResult {
  return {
    id: req.id,
    resolvedPath: 'C:\\tools\\aider.exe',
    version: 'aider 0.80.0',
    models: ['aider-pro'],
    authenticated: null,
    liveOk: req.live ? true : null,
    error: null,
    probedAt: T,
  };
}

function cliRow(executable: string): CliProbeResult {
  return {
    executable,
    ok: true,
    live: true,
    version: `${executable} 1.0`,
    resolvedPath: `D:\\bin\\${executable}.exe`,
    programKind: null,
    errorCode: null,
    detail: null,
    durationMs: 120,
    probedAt: T,
  };
}

/** 只含 activeRunForSession 读取的字段（会话 · 状态 · 创建时间）的运行快照。 */
function liveRun(id: string, sessionId: string): OrchestrationRunView {
  return { id, sessionId, turnId: `t-${id}`, state: 'execution', createdAt: T, rev: 1 } as unknown as OrchestrationRunView;
}

function orchRequest(): OrchStartReq {
  return {
    sessionId: 's-1',
    prompt: '编排首发内容',
    refs: ['src/export.rs'],
    mode: 'manual',
    pins: { claude: { alias: 'opus', effort: 'xhigh', node: 'remote-mac-a' } },
    execution: 'plan_only',
    review: defaultReviewConfig(),
    writeIsolation: 'write_lock',
  };
}

beforeEach(() => {
  // 连同排队的 *Once 实现一起清掉，避免用例之间串扰
  vi.resetAllMocks();
  resetComposerStore();
  resetChatStore();
  resetWorkspaceStore();
  resetOrchestrationStore();
  resetProbeStore();
  resetCustomDriversStore();
  useWorkspaceStore.setState({ activeProjectId: 'p-1', activeSessionId: 's-1' });
  fake.ipc.orchGet.mockRejectedValue({ code: 'NOT_FOUND', message: 'run not found', retryable: false });
  fake.ipc.cliStatus.mockResolvedValue([]);
  fake.ipc.nodeStatus.mockResolvedValue([]);
  fake.ipc.driverUpsert.mockImplementation((req: DriverUpsertReq) =>
    Promise.resolve({ spec: req.spec, enabled: req.enabled ?? true, createdAt: T, updatedAt: T } satisfies CustomDriver),
  );
});

afterEach(() => {
  vi.useRealTimers();
  resetComposerStore();
  resetOrchestrationStore();
  resetProbeStore();
  resetCustomDriversStore();
  resetWorkspaceStore();
});

/* ───────────────────────── 冻结引擎 ───────────────────────── */

describe('放置确认 · 冻结引擎（sendWithPlacement）', () => {
  it('freezeRequest：structuredClone + 深冻结，原请求之后的修改不会混入冻结副本', () => {
    const original = probeBody();
    const frozen = freezeRequest(original);
    expect(frozen).toEqual(original);
    expect(frozen).not.toBe(original);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.nested)).toBe(true);
    expect(Object.isFrozen(frozen.nested.args)).toBe(true);
    original.model = 'model-b';
    original.nested.args.push('--second');
    expect(frozen.model).toBe('model-a');
    expect(frozen.nested.args).toEqual(['--first']);
  });

  it('确认后只用冻结副本附服务端 confirm 重发：逐字段深比较一致、仅多 confirm；冻结后改原请求不影响；重复确认只发一次', async () => {
    const send = vi.fn<(req: ProbeBody) => Promise<string>>();
    send.mockRejectedValueOnce(challenge(DIGEST_A)).mockResolvedValueOnce('done');
    const h = harness(send);
    const request = probeBody();

    const first = await sendWithPlacement(request, h.options);
    expect(first.kind).toBe('challenge');
    expect(h.panel().phase).toMatchObject({ kind: 'challenge', challenge: { gate: ticket(DIGEST_A) } });

    // 冻结后编辑（相当于改输入框 / 切换别名）：不得混入重发体
    request.model = 'model-b';
    request.nested.args.push('--second');

    const panel = h.panel();
    await Promise.all([panel.confirm(), panel.confirm(), h.panel().confirm()]);
    expect(send).toHaveBeenCalledTimes(2);

    const [firstBody] = send.mock.calls[0];
    const [resendBody] = send.mock.calls[1];
    expect(firstBody).toEqual({ id: 'tool-a', live: true, model: 'model-a', nested: { args: ['--first'] } });
    expect(hasConfirm(firstBody)).toBe(false);
    expect(withoutConfirm(resendBody)).toEqual(firstBody);
    expect(resendBody.confirm).toEqual(ticket(DIGEST_A));
    expect(Object.keys(resendBody).sort()).toEqual([...Object.keys(firstBody), 'confirm'].sort());
    expect(h.box.sent).toEqual([['done', false]]);
    expect(h.box.state).toBeNull();

    // 已用过的挑战：迟到的再次点击不会再发
    await panel.confirm();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('携票重发返回 CONFIRMATION_REQUIRED（新 digest）：旧票立即作废，以新挑战重开；再次确认后以同一冻结副本 + 新票据重发', async () => {
    const send = vi.fn<(req: ProbeBody) => Promise<string>>();
    send
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(challenge(DIGEST_B))
      .mockResolvedValueOnce('done');
    const h = harness(send);
    await sendWithPlacement(probeBody(), h.options);

    await h.panel().confirm();
    expect(send).toHaveBeenCalledTimes(2);
    // 不自动以新 digest 组票重发：等待用户再次确认
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.panel().phase).toMatchObject({ kind: 'challenge', challenge: { gate: ticket(DIGEST_B) } });
    expect(h.panel().stale).toBe(false);

    await h.panel().confirm();
    expect(send).toHaveBeenCalledTimes(3);
    const bodies = send.mock.calls.map(([body]) => body);
    expect(bodies.map(confirmOf)).toEqual([undefined, ticket(DIGEST_A), ticket(DIGEST_B)]);
    for (const body of bodies) expect(withoutConfirm(body)).toEqual(bodies[0]);
    // 旧票据不再出现在任何后续请求中
    expect(bodies.slice(2).some((body) => body.confirm?.digest === DIGEST_A)).toBe(false);
    expect(h.box.sent).toEqual([['done', false]]);
  });

  it('CONFIRM_DIGEST_MISMATCH（detail = null）：转已失效、绝不自动发无票请求；用户点击重新提交 → 冻结副本无票发送一次 → 新挑战 → 再确认以新票重发', async () => {
    const send = vi.fn<(req: ProbeBody) => Promise<string>>();
    send
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(MISMATCH_PLAIN)
      .mockRejectedValueOnce(challenge(DIGEST_C))
      .mockResolvedValueOnce('done');
    const h = harness(send);
    await sendWithPlacement(probeBody(), h.options);
    await h.panel().confirm();

    const phase = h.panel().phase;
    expect(phase.kind).toBe('invalidated');
    if (phase.kind !== 'invalidated') throw new Error('应进入已失效态');
    expect(phase.expired).toBe(false);
    expect(phase.previous.gate).toEqual(ticket(DIGEST_A));

    // 绝不自动发送：等待之后仍只有首发 + 携票重发两次；失效态下的「确认」无效
    await flush();
    await h.panel().confirm();
    expect(send).toHaveBeenCalledTimes(2);

    await h.panel().reissue();
    expect(send).toHaveBeenCalledTimes(3);
    const [reissued] = send.mock.calls[2];
    expect(hasConfirm(reissued)).toBe(false);
    expect(reissued).toEqual(send.mock.calls[0][0]);
    expect(h.panel().phase).toMatchObject({ kind: 'challenge', challenge: { gate: ticket(DIGEST_C) } });

    await h.panel().confirm();
    expect(send).toHaveBeenCalledTimes(4);
    const [resent] = send.mock.calls[3];
    expect(withoutConfirm(resent)).toEqual(send.mock.calls[0][0]);
    expect(resent.confirm).toEqual(ticket(DIGEST_C));
    expect(send.mock.calls.slice(2).some(([body]) => body.confirm?.digest === DIGEST_A)).toBe(false);
    expect(h.box.sent).toEqual([['done', false]]);
  });

  it('CONFIRM_DIGEST_MISMATCH（placement_confirm · expired）：标记已过期；重新提交后策略已收敛直接成功 → converged（onSent 标记 converged）', async () => {
    const send = vi.fn<(req: ProbeBody) => Promise<string>>();
    send
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(placementMismatch('expired'))
      .mockResolvedValueOnce('ran');
    const h = harness(send);
    await sendWithPlacement(probeBody(), h.options);
    await h.panel().confirm();
    expect(h.panel().phase).toMatchObject({ kind: 'invalidated', expired: true, previous: { gate: ticket(DIGEST_A) } });
    expect(send).toHaveBeenCalledTimes(2);

    await h.panel().reissue();
    expect(send).toHaveBeenCalledTimes(3);
    expect(hasConfirm(send.mock.calls[2][0])).toBe(false);
    expect(h.panel().phase).toEqual({ kind: 'converged' });
    expect(h.box.sent).toEqual([['ran', true]]);

    h.panel().dismiss();
    expect(h.box.state).toBeNull();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('CONFIRM_DIGEST_MISMATCH（scope_or_targets_changed）：内容已变化；不建立任何本地计时，时间流逝不触发请求；放弃后零请求', async () => {
    vi.useFakeTimers();
    const send = vi.fn<(req: ProbeBody) => Promise<string>>();
    send.mockRejectedValueOnce(challenge(DIGEST_A)).mockRejectedValueOnce(placementMismatch('scope_or_targets_changed'));
    const h = harness(send);
    await sendWithPlacement(probeBody(), h.options);
    await h.panel().confirm();
    expect(h.panel().phase).toMatchObject({ kind: 'invalidated', expired: false });

    // 无本地 TTL：没有任何计时器，时间流逝也不会自动重发或改变状态
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.panel().phase.kind).toBe('invalidated');

    const dismissed = h.panel();
    dismissed.dismiss();
    expect(h.box.state).toBeNull();
    await dismissed.reissue();
    await dismissed.confirm();
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.box.sent).toEqual([]);
    expect(h.box.failed).toEqual([]);
  });
});

/* ───────────────────────── 四个入口 ───────────────────────── */

describe('放置确认 · 四个入口（状态层）', () => {
  it('发送对话（run_start）：首发冻结并挂起确认（草稿保留）；确认期间编辑草稿 / 切换目标不影响重发体', async () => {
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockResolvedValueOnce({ turnId: 't-1', spanId: 'sp-1' });
    useComposerStore.getState().setText('s-1', '首发内容');
    const outcome = await useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    expect(outcome).toEqual({ status: 'confirm' });

    const slot = useComposerStore.getState().placement;
    expect(slot?.sessionId).toBe('s-1');
    expect(slot?.state.phase.kind).toBe('challenge');
    expect(useComposerStore.getState().sending['s-1']).toBeUndefined();
    expect(useComposerStore.getState().errors['s-1']).toBeUndefined();
    expect(useComposerStore.getState().drafts['s-1']?.text).toBe('首发内容');

    // 冻结后：改输入框、切换目标
    useComposerStore.getState().setText('s-1', '确认期间改过的内容');
    useComposerStore.getState().setTarget(REMOTE_CLAUDE_TARGET_ID);

    await confirmNow(useComposerStore.getState().placement?.state);
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);
    const first = fake.ipc.runStart.mock.calls[0][0] as RunStartReq;
    const resend = fake.ipc.runStart.mock.calls[1][0] as RunStartReq;
    expect(first).toEqual({ sessionId: 's-1', prompt: '首发内容', refs: [], target: { role: 'controller' } });
    expect(withoutConfirm(resend)).toEqual(first);
    expect(resend.confirm).toEqual(ticket(DIGEST_A));

    // 确认后的成功：登记运行中 span；确认期间的新编辑保留
    expect(useComposerStore.getState().pending['s-1']).toMatchObject({ spanId: 'sp-1', turnId: 't-1' });
    expect(useComposerStore.getState().drafts['s-1']?.text).toBe('确认期间改过的内容');
    expect(useComposerStore.getState().placement).toBeNull();
  });

  it('启动编排（orch_start）：挂起确认时返回 null；修改原请求对象不影响重发体；确认后的结果经 hooks 回调', async () => {
    fake.ipc.orchStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockResolvedValueOnce({ runId: 'run-new', turnId: 't-new' });
    const onSent = vi.fn();
    const req = orchRequest();
    const started = await useOrchestrationStore.getState().start(req, { onSent });
    expect(started).toBeNull();
    expect(useOrchestrationStore.getState().placement?.sessionId).toBe('s-1');

    req.prompt = '改过的提示词';
    req.refs.push('src/other.rs');
    req.pins = {};

    await confirmNow(useOrchestrationStore.getState().placement?.state);
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(2);
    const first = fake.ipc.orchStart.mock.calls[0][0] as OrchStartReq;
    const resend = fake.ipc.orchStart.mock.calls[1][0] as OrchStartReq;
    expect(first).toEqual(orchRequest());
    expect(withoutConfirm(resend)).toEqual(first);
    expect(resend.confirm).toEqual(ticket(DIGEST_A));
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith({ runId: 'run-new', turnId: 't-new' }, false));
    expect(useOrchestrationStore.getState().placement).toBeNull();
  });

  it('启动编排（orch_start）：携票重发返回 CONFIRM_DIGEST_MISMATCH（detail = null）后不自动重发；重新提交即成功时 hooks 收到 converged', async () => {
    fake.ipc.orchStart
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(MISMATCH_PLAIN)
      .mockResolvedValueOnce({ runId: 'run-new', turnId: 't-new' });
    const onSent = vi.fn();
    await useOrchestrationStore.getState().start(orchRequest(), { onSent });
    await confirmNow(useOrchestrationStore.getState().placement?.state);

    expect(useOrchestrationStore.getState().placement?.state.phase).toMatchObject({ kind: 'invalidated', expired: false });
    await flush();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(2);
    expect(onSent).not.toHaveBeenCalled();

    await useOrchestrationStore.getState().placement?.state.reissue();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(3);
    const reissued = fake.ipc.orchStart.mock.calls[2][0] as OrchStartReq;
    expect(hasConfirm(reissued)).toBe(false);
    expect(reissued).toEqual(orchRequest());
    expect(useOrchestrationStore.getState().placement?.state.phase).toEqual({ kind: 'converged' });
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith({ runId: 'run-new', turnId: 't-new' }, true));
  });

  it('实时探针（cli_probe · live）：挑战挂到 placement（附探测方式）；确认后冻结副本 + confirm 重发并落定结果', async () => {
    fake.ipc.cliProbe.mockRejectedValueOnce(challenge(DIGEST_A)).mockResolvedValueOnce([cliRow('agy'), cliRow('codex')]);
    const ok = await useProbeStore.getState().probeLive('local', ['agy', 'codex']);
    expect(ok).toBe(false);
    const placement = useProbeStore.getState().placement;
    expect(placement?.mode).toBe('live-local');
    expect(placement?.phase.kind).toBe('challenge');
    expect(useProbeStore.getState().running).toBeNull();

    await confirmNow(placement);
    expect(fake.ipc.cliProbe).toHaveBeenCalledTimes(2);
    const first = fake.ipc.cliProbe.mock.calls[0][0] as CliProbeReq;
    const resend = fake.ipc.cliProbe.mock.calls[1][0] as CliProbeReq;
    expect(first).toEqual({ live: true, executables: ['agy', 'codex'] });
    expect(withoutConfirm(resend)).toEqual(first);
    expect(resend.confirm).toEqual(ticket(DIGEST_A));
    expect(useProbeStore.getState().last?.results.map((row) => row.executable)).toEqual(['agy', 'codex']);
    expect(useProbeStore.getState().error).toBeNull();
    expect(useProbeStore.getState().placement).toBeNull();
  });

  it('自定义工具探针（driver_probe）：确认类错误不进入 probeErrors 普通错误列表；确认后冻结副本 + confirm 重发', async () => {
    fake.ipc.driverProbe
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockImplementationOnce((req: DriverProbeReq) => Promise.resolve(driverResult(req)));
    const result = await useCustomDriversStore.getState().probe(DRIVER_ID, { live: true, model: 'aider-pro' });
    expect(result).toBeNull();

    const snapshot = useCustomDriversStore.getState();
    expect(snapshot.probeErrors).toEqual({});
    expect(snapshot.probing).toEqual({});
    expect(snapshot.placements[DRIVER_ID]).toMatchObject({ kind: 'live', busy: false, stale: false, phase: { kind: 'challenge' } });

    await confirmNow(snapshot.placements[DRIVER_ID]);
    expect(fake.ipc.driverProbe).toHaveBeenCalledTimes(2);
    const first = fake.ipc.driverProbe.mock.calls[0][0] as DriverProbeReq;
    const resend = fake.ipc.driverProbe.mock.calls[1][0] as DriverProbeReq;
    expect(first).toEqual({ id: DRIVER_ID, live: true, model: 'aider-pro' });
    expect(withoutConfirm(resend)).toEqual(first);
    expect(resend.confirm).toEqual(ticket(DIGEST_A));

    const after = useCustomDriversStore.getState();
    expect(after.probes[DRIVER_ID]).toMatchObject({ liveOk: true, version: 'aider 0.80.0' });
    expect(after.probeErrors).toEqual({});
    expect(after.placements).toEqual({});
  });
});

/* ───────────────────────── 作用域切换失效 ───────────────────────── */

describe('放置确认 · 作用域切换失效（零 IPC）', () => {
  it('切换项目：发送对话的挂起确认立即失效，新旧引用上的确认 / 重新提交全部丢弃；切回原项目也不复活', async () => {
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_A));
    useComposerStore.getState().setText('s-1', '首发内容');
    await useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    const before = useComposerStore.getState().placement?.state;
    expect(before?.stale).toBe(false);

    useWorkspaceStore.setState({ activeProjectId: 'p-2' });
    const after = useComposerStore.getState().placement?.state;
    expect(after?.stale).toBe(true);

    await before?.confirm();
    await after?.confirm();
    await after?.reissue();
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    await useComposerStore.getState().placement?.state.confirm();

    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
    expect(useComposerStore.getState().placement?.state.stale).toBe(true);
    expect(useComposerStore.getState().pending['s-1']).toBeUndefined();
  });

  it('切换会话：编排（orch_start）的挂起确认立即失效，确认回调丢弃、零 IPC', async () => {
    fake.ipc.orchStart.mockRejectedValueOnce(challenge(DIGEST_A));
    const onSent = vi.fn();
    await useOrchestrationStore.getState().start(orchRequest(), { onSent });
    const pending = useOrchestrationStore.getState().placement?.state;
    expect(pending?.stale).toBe(false);

    useWorkspaceStore.setState({ activeSessionId: 's-2' });
    expect(useOrchestrationStore.getState().placement?.state.stale).toBe(true);

    await pending?.confirm();
    await useOrchestrationStore.getState().placement?.state.confirm();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(1);
    expect(onSent).not.toHaveBeenCalled();
  });

  it('切换运行：当前会话出现新的活跃运行后，挂起确认立即失效、零 IPC', async () => {
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_A));
    useComposerStore.getState().setText('s-1', '首发内容');
    await useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    const pending = useComposerStore.getState().placement?.state;
    expect(pending?.stale).toBe(false);

    useOrchestrationStore.setState({ runs: { 'run-other': liveRun('run-other', 's-1') } });
    expect(useOrchestrationStore.getState().activeRunForSession('s-1')?.id).toBe('run-other');
    expect(useComposerStore.getState().placement?.state.stale).toBe(true);

    await pending?.confirm();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
  });

  it('自定义工具配置修订（重新保存）：挂起的体检确认立即失效、零 IPC，且不写入 probeErrors', async () => {
    fake.ipc.driverProbe.mockRejectedValueOnce(challenge(DIGEST_A));
    await useCustomDriversStore.getState().probe(DRIVER_ID, { live: false });
    const pending = useCustomDriversStore.getState().placements[DRIVER_ID];
    expect(pending?.stale).toBe(false);

    const saved = await useCustomDriversStore.getState().upsert(DRIVER_SPEC, true);
    expect(saved.ok).toBe(true);
    expect(useCustomDriversStore.getState().placements[DRIVER_ID]?.stale).toBe(true);

    await pending?.confirm();
    await useCustomDriversStore.getState().placements[DRIVER_ID]?.confirm();
    expect(fake.ipc.driverProbe).toHaveBeenCalledTimes(1);
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});
  });

  it('携票重发在途时切换项目：迟到的成功结果被丢弃（不登记运行中 span、不清草稿），确认态转为失效', async () => {
    const late = deferred<{ turnId: string; spanId: string }>();
    fake.ipc.runStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockImplementationOnce(() => late.promise);
    useComposerStore.getState().setText('s-1', '首发内容');
    await useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });

    const confirming = confirmNow(useComposerStore.getState().placement?.state);
    expect(useComposerStore.getState().placement?.state.busy).toBe(true);
    useWorkspaceStore.setState({ activeProjectId: 'p-2' });
    expect(useComposerStore.getState().placement?.state.stale).toBe(true);

    late.resolve({ turnId: 't-late', spanId: 'sp-late' });
    await confirming;
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);
    expect(useComposerStore.getState().pending['s-1']).toBeUndefined();
    expect(useComposerStore.getState().drafts['s-1']?.text).toBe('首发内容');
    expect(useComposerStore.getState().placement?.state.stale).toBe(true);
  });
});

/* ───────────────────────── R1 审查点名回归（M03 时序 / M04 句柄世代） ───────────────────────── */

/** 可手动切换、可订阅的作用域（引擎级时序用例）。 */
function movableScope(projectId = 'p-1') {
  const listeners = new Set<() => void>();
  let current: PlacementScope = { projectId, sessionId: 's-1', runId: null };
  return {
    listeners,
    read: (): PlacementScope => current,
    watch: (onChange: () => void): (() => void) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    move(next: string): void {
      current = { ...current, projectId: next };
      for (const listener of [...listeners]) listener();
    },
  };
}

/** 首发挂起、由用例决定何时以何种结果返回的 send 实现。 */
function heldReply<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('放置确认 · M03 时序（首发在途）', () => {
  it('首发在途期间作用域 A→B→A 往返：挑战到达即呈失效态，确认 / 重新提交零请求，且停止监听', async () => {
    const held = heldReply<string>();
    const send = vi.fn<(req: ProbeBody) => Promise<string>>().mockImplementationOnce(() => held.promise);
    const h = harness(send);
    const scope = movableScope();
    const pending = sendWithPlacement(probeBody(), { ...h.options, scope: scope.read, watch: scope.watch });
    expect(send).toHaveBeenCalledTimes(1);

    scope.move('p-2');
    scope.move('p-1'); // 回到原项目：曾偏离过即永久失效
    held.reject(challenge(DIGEST_A));
    const first = await pending;

    expect(first.kind).toBe('challenge');
    expect(h.panel().stale).toBe(true);
    expect(h.panel().phase).toMatchObject({ kind: 'challenge', challenge: { gate: ticket(DIGEST_A) } });
    await h.panel().confirm();
    await h.panel().reissue();
    expect(send).toHaveBeenCalledTimes(1);
    expect(scope.listeners.size).toBe(0);
  });

  it('首发在途期间 A→B→A（发送对话入口 · 真实 store）：挑战到达后直接失效，不发确认请求', async () => {
    const held = heldReply<{ turnId: string; spanId: string }>();
    fake.ipc.runStart.mockImplementationOnce(() => held.promise);
    useComposerStore.getState().setText('s-1', '首发内容');
    const sending = useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    await vi.waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));

    useWorkspaceStore.setState({ activeProjectId: 'p-2' });
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    held.reject(challenge(DIGEST_A));
    await sending;

    const slot = useComposerStore.getState().placement;
    expect(slot?.sessionId).toBe('s-1');
    expect(slot?.state.stale).toBe(true);
    await slot?.state.confirm();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
  });

  it('宿主卸载（owner.revoke）发生于首发未返回期间：迟到的挑战静默丢弃，既不发布也不清理他人的槽位', async () => {
    const owner = placementOwner();
    const held = heldReply<string>();
    const send = vi.fn<(req: ProbeBody) => Promise<string>>().mockImplementationOnce(() => held.promise);
    const published: Array<PlacementConfirmState | null> = [];
    const h = harness(send);
    const pending = sendWithPlacement(probeBody(), {
      ...h.options,
      owner,
      publish: (state) => {
        published.push(state);
      },
    });
    owner.revoke();
    // 槽位此后归其他流程：迟到的结果不得触碰
    const next = owner.claim();
    held.reject(challenge(DIGEST_A));
    const first = await pending;

    expect(first.kind).toBe('challenge');
    expect(published).toEqual([]);
    expect(next()).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('宿主卸载后首发迟到成功 / 迟到失败：同样不发布 null（不清空新流程的确认状态）', async () => {
    for (const outcome of ['resolve', 'reject'] as const) {
      const owner = placementOwner();
      const held = heldReply<string>();
      const send = vi.fn<(req: ProbeBody) => Promise<string>>().mockImplementationOnce(() => held.promise);
      const publish = vi.fn();
      const pending = sendWithPlacement(probeBody(), { ...harness(send).options, owner, publish });
      owner.revoke();
      if (outcome === 'resolve') held.resolve('late');
      else held.reject({ code: 'INTERNAL', message: 'boom', retryable: false });
      const first = await pending;
      expect(first.kind).toBe(outcome === 'resolve' ? 'sent' : 'failed');
      expect(publish).not.toHaveBeenCalled();
    }
  });

  it('实时探针：首发在途时重置探针 store（宿主卸载）→ 迟到挑战不写入 placement', async () => {
    const held = heldReply<CliProbeResult[]>();
    fake.ipc.cliProbe.mockImplementationOnce(() => held.promise);
    const probing = useProbeStore.getState().probeLive('local', ['agy']);
    expect(fake.ipc.cliProbe).toHaveBeenCalledTimes(1);
    resetProbeStore();
    held.reject(challenge(DIGEST_A));
    expect(await probing).toBe(false);
    await flush();
    expect(useProbeStore.getState().placement).toBeNull();
    expect(useProbeStore.getState().running).toBeNull();
  });

  it('composer：会话 A 首发在途时切到会话 B 并挂起确认，A 的迟到挑战既不覆盖也不清空 B 的 placement', async () => {
    const heldA = heldReply<{ turnId: string; spanId: string }>();
    fake.ipc.runStart.mockImplementationOnce(() => heldA.promise).mockRejectedValueOnce(challenge(DIGEST_B));
    useComposerStore.getState().setText('s-1', 'A 的内容');
    const sendingA = useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    await vi.waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));

    useWorkspaceStore.setState({ activeSessionId: 's-2' });
    useComposerStore.getState().setText('s-2', 'B 的内容');
    await useComposerStore.getState().send({ sessionId: 's-2', target: 'controller' });
    const slotB = useComposerStore.getState().placement;
    expect(slotB?.sessionId).toBe('s-2');
    expect(slotB?.state.stale).toBe(false);
    expect(slotB?.state.phase).toMatchObject({ kind: 'challenge', challenge: { gate: ticket(DIGEST_B) } });

    heldA.reject(challenge(DIGEST_A));
    await sendingA;
    await flush();
    expect(useComposerStore.getState().placement).toBe(slotB);
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(2);
  });

  it('composer：会话 A 的迟到成功同样不清空会话 B 挂起的 placement', async () => {
    const heldA = heldReply<{ turnId: string; spanId: string }>();
    fake.ipc.runStart.mockImplementationOnce(() => heldA.promise).mockRejectedValueOnce(challenge(DIGEST_B));
    useComposerStore.getState().setText('s-1', 'A 的内容');
    const sendingA = useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    await vi.waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));

    useWorkspaceStore.setState({ activeSessionId: 's-2' });
    useComposerStore.getState().setText('s-2', 'B 的内容');
    await useComposerStore.getState().send({ sessionId: 's-2', target: 'controller' });
    const slotB = useComposerStore.getState().placement;
    expect(slotB?.sessionId).toBe('s-2');

    heldA.resolve({ turnId: 't-a', spanId: 'sp-a' });
    await sendingA;
    await flush();
    expect(useComposerStore.getState().placement).toBe(slotB);
  });
});

describe('放置确认 · M04 旧挑战句柄跨代失效', () => {
  it('挑战 A 的 confirm / reissue / dismiss 在重发换来挑战 B 后全部空操作：零 IPC、不提交 B 的票据、不清除 B', async () => {
    const send = vi.fn<(req: ProbeBody) => Promise<string>>();
    send
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(challenge(DIGEST_B))
      .mockResolvedValueOnce('done');
    const h = harness(send);
    await sendWithPlacement(probeBody(), h.options);
    const stateA = h.panel();
    const { confirm: confirmA, reissue: reissueA, dismiss: dismissA } = stateA;

    await confirmA();
    expect(send).toHaveBeenCalledTimes(2);
    const stateB = h.panel();
    expect(stateB).not.toBe(stateA);
    expect(stateB.phase).toMatchObject({
      kind: 'challenge',
      challenge: { gate: ticket(DIGEST_B) },
      previous: { gate: ticket(DIGEST_A) },
    });

    await confirmA();
    await reissueA();
    dismissA();
    await stateA.confirm();
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.box.state).toBe(stateB);
    expect(h.box.sent).toEqual([]);

    // 只有挑战 B 自己的句柄才提交 B 的票据
    await stateB.confirm();
    expect(send).toHaveBeenCalledTimes(3);
    expect(confirmOf(send.mock.calls[2][0])).toEqual(ticket(DIGEST_B));
    expect(h.box.sent).toEqual([['done', false]]);
  });

  it('已失效态的旧句柄：重新提交换来新挑战后再调用旧 reissue / confirm / dismiss 均为空操作', async () => {
    const send = vi.fn<(req: ProbeBody) => Promise<string>>();
    send
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(MISMATCH_PLAIN)
      .mockRejectedValueOnce(challenge(DIGEST_C))
      .mockResolvedValueOnce('done');
    const h = harness(send);
    await sendWithPlacement(probeBody(), h.options);
    await h.panel().confirm();
    const invalid = h.panel();
    expect(invalid.phase.kind).toBe('invalidated');

    await invalid.reissue();
    expect(send).toHaveBeenCalledTimes(3);
    const fresh = h.panel();
    expect(fresh.phase).toMatchObject({ kind: 'challenge', challenge: { gate: ticket(DIGEST_C) } });

    await invalid.reissue();
    await invalid.confirm();
    invalid.dismiss();
    expect(send).toHaveBeenCalledTimes(3);
    expect(h.box.state).toBe(fresh);
    expect(hasConfirm(send.mock.calls[2][0])).toBe(false);
  });
});

/* ───────────────────────── R2 审查点名回归（M03 剩余首发 / 卸载竞态） ───────────────────────── */

describe('放置确认 · M03 剩余竞态（R2）', () => {
  it('首发在途期间运行 A→B→A 往返（首发期纳入运行比较）：挑战到达即失效，确认 / 重新提交零请求，且停止监听', async () => {
    const held = heldReply<string>();
    const send = vi.fn<(req: ProbeBody) => Promise<string>>().mockImplementationOnce(() => held.promise);
    const h = harness(send);
    const listeners = new Set<() => void>();
    let current: PlacementScope = { projectId: 'p-1', sessionId: 's-1', runId: 'run-a' };
    const moveRun = (runId: string): void => {
      current = { ...current, runId };
      for (const listener of [...listeners]) listener();
    };
    const pending = sendWithPlacement(probeBody(), {
      ...h.options,
      scope: () => current,
      watch: (onChange) => {
        listeners.add(onChange);
        return () => {
          listeners.delete(onChange);
        };
      },
    });
    moveRun('run-b');
    moveRun('run-a'); // 回到原运行：曾偏离过即永久失效
    held.reject(challenge(DIGEST_A));
    expect((await pending).kind).toBe('challenge');

    expect(h.panel().stale).toBe(true);
    await h.panel().confirm();
    await h.panel().reissue();
    expect(send).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it('首发在途期间当前会话运行 无→run-x→无 往返（发送对话入口 · 真实 store）：挑战到达即失效、零确认请求', async () => {
    const held = heldReply<{ turnId: string; spanId: string }>();
    fake.ipc.runStart.mockImplementationOnce(() => held.promise);
    useComposerStore.getState().setText('s-1', '首发内容');
    const sending = useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    await vi.waitFor(() => expect(fake.ipc.runStart).toHaveBeenCalledTimes(1));

    useOrchestrationStore.setState({ runs: { 'run-x': liveRun('run-x', 's-1') } });
    useOrchestrationStore.setState({ runs: {} });
    held.reject(challenge(DIGEST_A));
    await sending;

    const slot = useComposerStore.getState().placement;
    expect(slot?.state.stale).toBe(true);
    await slot?.state.confirm();
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
  });

  it('携票重发在途期间产生新的运行（本次编排成功）：不误判失效，成功结果照常回调（运行只在挂起时比较）', async () => {
    const late = deferred<{ runId: string; turnId: string }>();
    fake.ipc.orchStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockImplementationOnce(() => late.promise);
    const onSent = vi.fn();
    await useOrchestrationStore.getState().start(orchRequest(), { onSent });
    const confirming = confirmNow(useOrchestrationStore.getState().placement?.state);
    expect(useOrchestrationStore.getState().placement?.state.busy).toBe(true);

    useOrchestrationStore.setState({ runs: { 'run-new': liveRun('run-new', 's-1') } });
    expect(useOrchestrationStore.getState().placement?.state.stale).toBe(false);
    late.resolve({ runId: 'run-new', turnId: 't-run-new' });
    await confirming;
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith({ runId: 'run-new', turnId: 't-run-new' }, false));
    expect(useOrchestrationStore.getState().placement).toBeNull();
  });

  it('实时探针：向导关闭（重置）后算力池立即发起新探测，旧探测迟到的结果不覆盖新探测的 running / 结果', async () => {
    const heldOld = heldReply<CliProbeResult[]>();
    const heldNew = heldReply<CliProbeResult[]>();
    fake.ipc.cliProbe.mockImplementationOnce(() => heldOld.promise).mockImplementationOnce(() => heldNew.promise);
    const oldRun = useProbeStore.getState().probeLive('local', ['agy']);
    resetProbeStore(); // 初始化向导关闭
    const newRun = useProbeStore.getState().probePassive();
    expect(useProbeStore.getState().running).toBe('passive');

    heldOld.resolve([cliRow('agy')]);
    expect(await oldRun).toBe(false);
    expect(useProbeStore.getState().running).toBe('passive');
    expect(useProbeStore.getState().last).toBeNull();
    expect(useProbeStore.getState().error).toBeNull();

    heldNew.resolve([cliRow('codex')]);
    expect(await newRun).toBe(true);
    expect(useProbeStore.getState().running).toBeNull();
    expect(useProbeStore.getState().last?.mode).toBe('passive');
    expect(useProbeStore.getState().last?.results.map((row) => row.executable)).toEqual(['codex']);
    expect(fake.ipc.cliProbe).toHaveBeenCalledTimes(2);
  });

  it('实时探针：重置后旧探测迟到失败，同样不写错误、不清除新探测的 running', async () => {
    const heldOld = heldReply<CliProbeResult[]>();
    const heldNew = heldReply<CliProbeResult[]>();
    fake.ipc.cliProbe.mockImplementationOnce(() => heldOld.promise).mockImplementationOnce(() => heldNew.promise);
    const oldRun = useProbeStore.getState().probeLive('local', ['agy']);
    resetProbeStore();
    const newRun = useProbeStore.getState().probeLive('local', ['codex']);
    expect(useProbeStore.getState().running).toBe('live-local');

    heldOld.reject({ code: 'PROCESS_TIMEOUT', message: 'late timeout', retryable: true });
    expect(await oldRun).toBe(false);
    expect(useProbeStore.getState().running).toBe('live-local');
    expect(useProbeStore.getState().error).toBeNull();
    expect(useProbeStore.getState().errorMode).toBeNull();

    heldNew.resolve([cliRow('codex')]);
    expect(await newRun).toBe(true);
    expect(useProbeStore.getState().last?.mode).toBe('live-local');
  });

  it('自定义工具：revokeProbePlacement 撤销槽位后立即发起新体检，旧体检迟到的结果不写入、不清除新体检的在途标记', async () => {
    const heldOld = heldReply<DriverProbeResult>();
    const heldNew = heldReply<DriverProbeResult>();
    fake.ipc.driverProbe.mockImplementationOnce(() => heldOld.promise).mockImplementationOnce(() => heldNew.promise);
    const oldProbe = useCustomDriversStore.getState().probe(DRIVER_ID, { live: false });
    expect(useCustomDriversStore.getState().probing[DRIVER_ID]).toBe('passive');

    revokeProbePlacement(DRIVER_ID);
    expect(useCustomDriversStore.getState().probing[DRIVER_ID]).toBeUndefined();
    const newProbe = useCustomDriversStore.getState().probe(DRIVER_ID, { live: true });
    expect(useCustomDriversStore.getState().probing[DRIVER_ID]).toBe('live');

    heldOld.resolve(driverResult({ id: DRIVER_ID, live: false }));
    expect(await oldProbe).toBeNull();
    expect(useCustomDriversStore.getState().probing[DRIVER_ID]).toBe('live');
    expect(useCustomDriversStore.getState().probes[DRIVER_ID]).toBeUndefined();

    heldNew.resolve(driverResult({ id: DRIVER_ID, live: true }));
    expect((await newProbe)?.liveOk).toBe(true);
    expect(useCustomDriversStore.getState().probes[DRIVER_ID]?.liveOk).toBe(true);
    expect(useCustomDriversStore.getState().probing).toEqual({});
  });

  it('自定义工具：挂起的确认被 revokeProbePlacement 撤销后清空，旧句柄确认零请求', async () => {
    fake.ipc.driverProbe.mockRejectedValueOnce(challenge(DIGEST_A));
    await useCustomDriversStore.getState().probe(DRIVER_ID, { live: false });
    const pending = useCustomDriversStore.getState().placements[DRIVER_ID];
    expect(pending?.phase.kind).toBe('challenge');

    revokeProbePlacement(DRIVER_ID);
    expect(useCustomDriversStore.getState().placements[DRIVER_ID]).toBeUndefined();
    await pending?.confirm();
    await flush();
    expect(fake.ipc.driverProbe).toHaveBeenCalledTimes(1);
    expect(useCustomDriversStore.getState().placements[DRIVER_ID]).toBeUndefined();
  });
});

/* ───────────────────────── R3 审查点名回归（M03 运行往返 · MINOR-1 删除在途体检） ───────────────────────── */

describe('放置确认 · R3 · 运行变化全程粘滞（只豁免 orch_start 携票重发成功启动的新运行）', () => {
  it('① 实时探针（未开启 allowStartedRunOnSuccess）携票在途期间运行 无→X→无：返回摘要失配后 stale === true，不能继续确认 / 重新提交', async () => {
    const late = heldReply<CliProbeResult[]>();
    fake.ipc.cliProbe.mockRejectedValueOnce(challenge(DIGEST_A)).mockImplementationOnce(() => late.promise);
    expect(await useProbeStore.getState().probeLive('local', ['agy'])).toBe(false);
    const pending = useProbeStore.getState().placement;
    expect(pending?.phase.kind).toBe('challenge');

    const confirming = confirmNow(pending);
    expect(useProbeStore.getState().placement?.busy).toBe(true);
    useOrchestrationStore.setState({ runs: { 'run-x': liveRun('run-x', 's-1') } });
    useOrchestrationStore.setState({ runs: {} }); // 回到「无」：在途期间变化过即失效
    expect(useProbeStore.getState().placement?.stale).toBe(true);

    late.reject(MISMATCH_PLAIN);
    await confirming;
    const after = useProbeStore.getState().placement;
    expect(after?.stale).toBe(true);
    expect(after?.phase.kind).not.toBe('invalidated');
    await after?.confirm();
    await after?.reissue();
    await flush();
    expect(fake.ipc.cliProbe).toHaveBeenCalledTimes(2);
    expect(useProbeStore.getState().placement?.stale).toBe(true);
  });

  it('① 变体：自定义工具体检（非编排请求）携票在途期间运行 无→X→无，迟到的成功结果被丢弃（不写入体检结果）', async () => {
    const late = heldReply<DriverProbeResult>();
    fake.ipc.driverProbe.mockRejectedValueOnce(challenge(DIGEST_A)).mockImplementationOnce(() => late.promise);
    await useCustomDriversStore.getState().probe(DRIVER_ID, { live: false });
    const confirming = confirmNow(useCustomDriversStore.getState().placements[DRIVER_ID]);
    useOrchestrationStore.setState({ runs: { 'run-x': liveRun('run-x', 's-1') } });
    useOrchestrationStore.setState({ runs: {} });
    expect(useCustomDriversStore.getState().placements[DRIVER_ID]?.stale).toBe(true);

    late.resolve(driverResult({ id: DRIVER_ID, live: false }));
    await confirming;
    expect(useCustomDriversStore.getState().probes[DRIVER_ID]).toBeUndefined();
    expect(useCustomDriversStore.getState().placements[DRIVER_ID]?.stale).toBe(true);
    expect(fake.ipc.driverProbe).toHaveBeenCalledTimes(2);
  });

  it('② orch_start 重新提交（reissue）在途期间运行 无→X→无：取得新挑战后 stale === true，确认零请求、不回调', async () => {
    const late = heldReply<{ runId: string; turnId: string }>();
    fake.ipc.orchStart
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(MISMATCH_PLAIN)
      .mockImplementationOnce(() => late.promise);
    const onSent = vi.fn();
    const onFailed = vi.fn();
    await useOrchestrationStore.getState().start(orchRequest(), { onSent, onFailed });
    await confirmNow(useOrchestrationStore.getState().placement?.state);
    expect(useOrchestrationStore.getState().placement?.state.phase.kind).toBe('invalidated');

    const reissuing = useOrchestrationStore.getState().placement?.state.reissue();
    expect(useOrchestrationStore.getState().placement?.state.busy).toBe(true);
    useOrchestrationStore.setState({ runs: { 'run-x': liveRun('run-x', 's-1') } });
    useOrchestrationStore.setState({ runs: {} });
    late.reject(challenge(DIGEST_B));
    await reissuing;

    const after = useOrchestrationStore.getState().placement?.state;
    expect(after?.stale).toBe(true);
    await after?.confirm();
    await after?.reissue();
    await flush();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(3);
    expect(onSent).not.toHaveBeenCalled();
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('② 变体：orch_start 重新提交在途期间出现新运行、随后收敛成功：重新提交不享受启动豁免 → 失效、不回调', async () => {
    const late = heldReply<{ runId: string; turnId: string }>();
    fake.ipc.orchStart
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(MISMATCH_PLAIN)
      .mockImplementationOnce(() => late.promise);
    const onSent = vi.fn();
    await useOrchestrationStore.getState().start(orchRequest(), { onSent });
    await confirmNow(useOrchestrationStore.getState().placement?.state);
    const reissuing = useOrchestrationStore.getState().placement?.state.reissue();
    useOrchestrationStore.setState({ runs: { 'run-new': liveRun('run-new', 's-1') } });
    expect(useOrchestrationStore.getState().placement?.state.stale).toBe(true);
    late.resolve({ runId: 'run-new', turnId: 't-run-new' });
    await reissuing;
    await flush();
    expect(onSent).not.toHaveBeenCalled();
    expect(useOrchestrationStore.getState().placement?.state.stale).toBe(true);
  });

  it('orch_start 携票重发在途：运行 无→X→无 往返后成功 / 切到另一运行后成功 / 运行变化后换来新挑战——均失效、不回调', async () => {
    for (const scenario of ['round-trip', 'foreign', 'challenge'] as const) {
      resetOrchestrationStore();
      fake.ipc.orchStart.mockReset();
      const late = heldReply<{ runId: string; turnId: string }>();
      fake.ipc.orchStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockImplementationOnce(() => late.promise);
      const onSent = vi.fn();
      const onFailed = vi.fn();
      await useOrchestrationStore.getState().start(orchRequest(), { onSent, onFailed });
      const confirming = confirmNow(useOrchestrationStore.getState().placement?.state);
      if (scenario === 'round-trip') {
        useOrchestrationStore.setState({ runs: { 'run-new': liveRun('run-new', 's-1') } });
        useOrchestrationStore.setState({ runs: {} });
      } else {
        useOrchestrationStore.setState({ runs: { 'run-other': liveRun('run-other', 's-1') } });
      }
      // 暂缓窗口：运行变化先不判定，等结果到达
      expect(useOrchestrationStore.getState().placement?.state.stale, scenario).toBe(false);
      if (scenario === 'challenge') late.reject(challenge(DIGEST_B));
      else late.resolve({ runId: 'run-new', turnId: 't-run-new' });
      await confirming;
      await flush();
      expect(useOrchestrationStore.getState().placement?.state.stale, scenario).toBe(true);
      expect(onSent, scenario).not.toHaveBeenCalled();
      expect(onFailed, scenario).not.toHaveBeenCalled();
      expect(fake.ipc.orchStart, scenario).toHaveBeenCalledTimes(2);
    }
  });

  it('③ orch_start 携票重发成功并写入新运行（运行恰由「无」切到本次启动的 run-new 一次）：不误判失效，成功照常回调', async () => {
    const late = deferred<{ runId: string; turnId: string }>();
    fake.ipc.orchStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockImplementationOnce(() => late.promise);
    const onSent = vi.fn();
    await useOrchestrationStore.getState().start(orchRequest(), { onSent });
    const confirming = confirmNow(useOrchestrationStore.getState().placement?.state);
    useOrchestrationStore.setState({ runs: { 'run-new': liveRun('run-new', 's-1') } });
    expect(useOrchestrationStore.getState().placement?.state.stale).toBe(false);
    late.resolve({ runId: 'run-new', turnId: 't-run-new' });
    await confirming;
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith({ runId: 'run-new', turnId: 't-run-new' }, false));
    expect(useOrchestrationStore.getState().placement).toBeNull();
  });
});

describe('放置确认 · R4 · 启动豁免严格要求结果携带与当前运行一致的 runId（M03）', () => {
  it('orch_start 携票重发成功但返回体缺失 runId（或非字符串），在途期间运行切到 run-x：不豁免 → 失效、不回调', async () => {
    const replies: ReadonlyArray<readonly [string, object]> = [
      ['缺失 runId', { turnId: 't-run-x' }],
      ['runId 非字符串', { runId: null, turnId: 't-run-x' }],
    ];
    for (const [label, reply] of replies) {
      resetOrchestrationStore();
      fake.ipc.orchStart.mockReset();
      const late = heldReply<object>();
      fake.ipc.orchStart.mockRejectedValueOnce(challenge(DIGEST_A)).mockImplementationOnce(() => late.promise);
      const onSent = vi.fn();
      const onFailed = vi.fn();
      await useOrchestrationStore.getState().start(orchRequest(), { onSent, onFailed });
      const confirming = confirmNow(useOrchestrationStore.getState().placement?.state);
      useOrchestrationStore.setState({ runs: { 'run-x': liveRun('run-x', 's-1') } });
      // 暂缓窗口：运行变化先不判定，等结果到达
      expect(useOrchestrationStore.getState().placement?.state.stale, label).toBe(false);
      late.resolve(reply);
      await confirming;
      await flush();
      expect(useOrchestrationStore.getState().placement?.state.stale, label).toBe(true);
      expect(onSent, label).not.toHaveBeenCalled();
      expect(onFailed, label).not.toHaveBeenCalled();
      expect(fake.ipc.orchStart, label).toHaveBeenCalledTimes(2);
    }
  });
});

describe('自定义工具 · 体检在途时删除（R3 · MINOR-1）', () => {
  it("probe('demo') 在途时 remove('demo') → 在途标记与槽位同步清除；迟到响应不写回，同一 ID 再次体检正常发出请求", async () => {
    const held = heldReply<DriverProbeResult>();
    fake.ipc.driverProbe.mockImplementationOnce(() => held.promise);
    fake.ipc.driverDelete.mockResolvedValueOnce(null);
    const stale = useCustomDriversStore.getState().probe('demo', { live: false });
    expect(useCustomDriversStore.getState().probing.demo).toBe('passive');

    const removed = await useCustomDriversStore.getState().remove('demo');
    expect(removed.ok).toBe(true);
    expect(fake.ipc.driverDelete).toHaveBeenCalledWith({ id: 'demo' });
    expect(useCustomDriversStore.getState().probing.demo).toBeUndefined();

    held.resolve(driverResult({ id: 'demo', live: false }));
    expect(await stale).toBeNull();
    await flush();
    expect(useCustomDriversStore.getState().probes.demo).toBeUndefined();
    expect(useCustomDriversStore.getState().probing).toEqual({});
    expect(useCustomDriversStore.getState().placements).toEqual({});

    let next = 0;
    fake.ipc.driverProbe.mockImplementationOnce((req: DriverProbeReq) => {
      next += 1;
      return Promise.resolve(driverResult(req));
    });
    const again = await useCustomDriversStore.getState().probe('demo', { live: false });
    expect(next).toBe(1);
    expect(again?.id).toBe('demo');
    expect(useCustomDriversStore.getState().probes.demo?.version).toBe('aider 0.80.0');
    expect(useCustomDriversStore.getState().probing).toEqual({});
    expect(fake.ipc.driverProbe).toHaveBeenCalledTimes(2);
  });
});
