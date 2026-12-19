import {
  isActiveSpanState, isTerminalOrchestrationState,
  type DecisionKind, type DecisionOption, type DecisionView, type MockStage,
  type OrchStartReq, type OrchestrationRunView, type ReviewGate, type ReviewVerdict,
  type Role, type RouteEntryView, type RouteMode, type RoutePins, type SessionSummary, type SpanToolEvent,
  type StepView, type TaskCardView, type TranscriptLine, type TriagePreview, type WireSpanView, type WireTurnView,
  type WorkflowSlot,
} from '../types';
import { MOCK_TASK_PREFIX, T0, recomputeSession, seedSpan, sha256Hex, utf8Bytes, type MockState } from './fixtures';
import { LEGACY_ISO_REF_NAMESPACE } from './legacyNamespace';

export const SANDBOX_FIXTURE_PATH = 'docs/acceptance.md';
export const SANDBOX_FIXTURE_TEXT = '# Acceptance\n\n- IPC round-trip verified.\n';

/** 角色 → 六槽位（= effects.rs 中旧角色到 WorkflowSlot 的映射）。 */
const ROLE_SLOT: Readonly<Record<Role, WorkflowSlot>> = {
  controller: 'controller', claude: 'planner', gemini: 'reviewer', codex: 'executor',
};

export function mockTriage(state: MockState, prompt: string, refs: string[], mode: RouteMode, pins: RoutePins): TriagePreview {
  const length = Array.from(prompt.trim()).length;
  const scoreX10 = Math.min(100, 20 + Math.floor(length / 4) + refs.length * 12);
  const level = scoreX10 >= 75 ? 'L3' : scoreX10 >= 45 ? 'L2' : 'L1';
  const route: RouteEntryView[] = state.aliases.roles.map(({ id, default: entry }) => {
    const pin = mode === 'manual' ? pins[id] : undefined;
    const node = pin?.node ?? entry.node;
    const alias = pin?.alias ?? entry.alias;
    const effort = pin?.effort ?? entry.effort;
    return {
      // M1-B10：角色对应的六槽位与解析出的执行席位（mock 近似：可执行文件 ID 取角色名）
      slot: ROLE_SLOT[id], seat: { executableId: id, aliasId: alias, effort, deviceId: node }, adjustments: [],
      role: id, alias, effort, node,
      // V1.2：节点 runner 为传输 ID 字符串；bindings/RouteEntryView.runner 仍声明为字面量联合
      runner: (state.aliases.nodes.find(({ id }) => id === node)?.runner ?? 'local') as RouteEntryView['runner'],
      source: pin ? 'pin' : 'tier', adjustment: null,
    };
  });
  return {
    triage: {
      level, scoreX10, band: Math.abs(scoreX10 - 45) <= 3 || Math.abs(scoreX10 - 75) <= 3 ? 'boundary' : 'clear',
      reasons: [`Prompt: ${length} characters`, `References: ${refs.length}`], llmReviewed: false, llmSpanId: null,
    },
    route, issues: [],
  };
}

export function makeMockRun(
  state: MockState, session: SessionSummary, req: OrchStartReq, id: string, turnId: string, at: number,
): { run: OrchestrationRunView; turn: WireTurnView } {
  const { triage, route } = mockTriage(state, req.prompt, req.refs, req.mode, req.pins);
  const run: OrchestrationRunView = {
    id, turnId, sessionId: session.id, projectId: session.projectId, state: 'planning', resumeState: null,
    mode: req.mode, execution: req.execution, triage, route, routeAdjustments: [], smdp: null,
    writeIsolation: req.writeIsolation ?? state.settings.writeIsolation,
    review: { ...(req.review ?? state.settings.review) }, aliasesRevision: state.aliases.revision,
    steps: [], taskCards: [], reviews: [], decisions: [], queuedDecisionCount: 0, summarySpanId: null, replanCount: 0,
    createdAt: at, updatedAt: at, endedAt: null, errorCode: null, errorMessage: null, rev: 1,
  };
  const turns = state.turns.get(session.id) ?? [];
  const turn: WireTurnView = {
    id: turnId, seq: turns.length + 1, userPrompt: req.prompt, refs: req.refs, createdAt: at,
    replyText: null, replySpanId: null, orchestration: null, spans: [],
  };
  turns.push(turn);
  state.turns.set(session.id, turns);
  state.orchestrationRuns.set(id, run);
  syncMockTurn(run, turn);
  return { run, turn };
}

export function syncMockTurn(run: OrchestrationRunView, turn: WireTurnView): void {
  turn.orchestration = {
    runId: run.id, state: run.state, level: run.triage?.level ?? null,
    pendingDecisionId: run.decisions.find(({ state }) => state === 'pending')?.id ?? null,
  };
  if (run.summarySpanId !== null) {
    turn.replySpanId = run.summarySpanId;
    turn.replyText = turn.spans.find(({ id }) => id === run.summarySpanId)?.finalText ?? null;
  }
}

interface StepSeed {
  kind: StepView['kind'];
  phase: StepView['phase'];
  role: Role;
  at: number;
  state?: StepView['state'];
  text?: string;
  card?: TaskCardView;
  subject?: StepView;
  round?: number;
  attempt?: number;
  instantaneous?: boolean;
}

export function addMockStep(state: MockState, run: OrchestrationRunView, turn: WireTurnView, seed: StepSeed): StepView {
  const seq = run.steps.length + 1;
  const step: StepView = {
    id: `${run.id}-step-${seq}`, seq, phase: seed.phase, kind: seed.kind, role: seed.role,
    round: seed.round ?? 1, attempt: seed.attempt ?? 1, state: seed.state ?? 'done',
    taskCardId: seed.card?.id ?? null, subjectStepId: seed.subject?.id ?? null, spanId: null,
    outputSummary: seed.text ?? null, outputError: null, createdAt: seed.at, startedAt: null, endedAt: null,
  };
  run.steps.push(step);
  if (step.state === 'skipped' || step.state === 'pending') {
    if (step.state === 'skipped') step.endedAt = seed.at;
    return step;
  }

  const route = run.route.find(({ role }) => role === seed.role)!;
  const model = state.aliases.aliases.find(({ id }) => id === route.alias);
  const { span, lines } = seedSpan({
    id: `${step.id}-span`, sessionId: run.sessionId, turnId: run.turnId,
    role: seed.role, provider: model?.provider ?? 'google', executable: model?.executable ?? 'agy',
    modelAlias: route.alias, cliModel: model?.efforts.find(({ effort }) => effort === route.effort)?.cliModel
      ?? model?.cliModel ?? route.alias, effort: route.effort, execNode: route.node, runner: route.runner,
    state: step.state === 'cancelled' ? 'interrupted' : step.state, queuedAt: seed.at, finalText: seed.text,
    durationMs: seed.instantaneous ? 0 : 3_800, startDelayMs: seed.instantaneous ? 0 : 400,
    // 经远端传输（任意非本机 runner）派发的步骤才有远端任务
    remoteJobId: route.runner !== 'local' ? `${MOCK_TASK_PREFIX}${step.id}` : null,
    remoteState: route.runner !== 'local' ? (step.state === 'done' ? 'succeeded' : 'running') : null,
  });
  span.parentSpanId = seed.subject?.spanId ?? null;
  span.dispatchedAt = seed.at + (seed.instantaneous ? 0 : 180);
  span.step = {
    runId: run.id, stepId: step.id, kind: step.kind, phase: step.phase,
    round: step.round, attempt: step.attempt, taskCardKey: seed.card?.cardKey ?? null,
  };
  step.spanId = span.id;
  step.startedAt = span.startedAt;
  step.endedAt = span.endedAt;
  turn.spans.push(span);
  state.transcripts.set(span.id, lines);
  seedProcessEvents(state, span, lines);
  return step;
}

function seedProcessEvents(state: MockState, span: WireSpanView, logs: TranscriptLine[]): void {
  if (span.executable !== 'codex') return;
  const events: SpanToolEvent[] = [];
  for (const line of logs) {
    if (line.stream !== 'stdout') continue;
    const output = JSON.parse(line.text) as {
      item?: { type?: string; command?: string; exit_code?: number; aggregated_output?: string };
      usage?: { input_tokens: number; output_tokens: number };
    };
    if (output.item?.type === 'command_execution') {
      events.push({
        id: `${span.id}-event-${line.seq}`, spanId: span.id, shape: 'tool', title: 'command_execution',
        target: null, durationMs: null, tokensIn: null, tokensOut: null, ok: null, callId: null,
        sourceSeq: line.seq, occurredAt: line.receivedAt,
        detail: JSON.stringify({ callId: null, result: {
          command: output.item.command, exitCode: output.item.exit_code, output: output.item.aggregated_output,
        } }),
      });
    }
    if (output.usage && !isActiveSpanState(span.state)) {
      span.usage = {
        tokensIn: output.usage.input_tokens, tokensOut: output.usage.output_tokens, tokensCached: null,
        sourceSeq: line.seq, occurredAt: line.receivedAt,
      };
    }
  }
  state.toolEvents.set(span.id, events);
}

export function newTaskCard(run: OrchestrationRunView, at: number): TaskCardView {
  const card: TaskCardView = {
    id: `${run.id}-card-1`, cardKey: 'TC-01', seq: 1, revision: 1, title: '补齐契约回读验收',
    goal: '验证运行期和重载后的过程事件一致', writeScope: ['docs/'], acceptance: ['逐字段核对 IPC 负载'],
    dependsOn: [], effortHint: 'high', stage: 'issued', r2Result: null, r2Note: null, execState: 'pending',
    attempts: 0, r3Limit: run.review.r3Limit, r3ExtraRounds: 0, outputs: [], updatedAt: at, rev: 1,
  };
  run.taskCards.push(card);
  return card;
}

export function mockSandboxOutput(attempt: number): TaskCardView['outputs'][number] {
  return {
    relPath: SANDBOX_FIXTURE_PATH, changeKind: 'added', inScope: true,
    sha256: sha256Hex(SANDBOX_FIXTURE_TEXT), bytes: utf8Bytes(SANDBOX_FIXTURE_TEXT), attempt,
  };
}

export function pauseMockRun(
  run: OrchestrationRunView,
  step: StepView,
  at: number,
  context: string,
  confirmRemote: boolean,
): void {
  const pending = run.decisions.find(({ state }) => state === 'pending');
  if (pending) Object.assign(pending, { state: 'superseded', rev: pending.rev + 1 });
  const option = (choice: DecisionOption['choice'], label: string, requiresConfirm = false, disabledReason: string | null = null): DecisionOption =>
    ({ choice, label, recommended: false, requiresConfirm, disabledReason });
  run.resumeState = run.resumeState ?? run.state;
  run.state = 'awaiting_decision';
  run.decisions.push({
    id: `${run.id}-decision-${run.decisions.length + 1}`, kind: 'step_failure', state: 'pending',
    taskCardId: step.taskCardId, stepId: step.id, anchorSpanId: step.spanId,
    title: '步骤已中断', context,
    options: [
      option('retry_step', '检查并清理后从安全断点重试', confirmRemote),
      option('replan', '由 Claude 重编任务卡', false, run.replanCount >= 1 ? '已使用重新规划机会' : null),
      option('stop', '中控全停'),
    ],
    choice: null, note: null, createdAt: at, resolvedAt: null, rev: 1,
  });
}

function pendingDecision(run: OrchestrationRunView, kind: DecisionKind, card: TaskCardView, step: StepView, at: number): void {
  const fuse = kind === 'r3_fuse';
  const option = (choice: DecisionOption['choice'], label: string, recommended = false, requiresConfirm = false): DecisionOption =>
    ({ choice, label, recommended, requiresConfirm, disabledReason: null });
  const decision: DecisionView = {
    id: `${run.id}-decision-1`, kind, state: 'pending', taskCardId: card.id, stepId: step.id,
    anchorSpanId: step.spanId, title: fuse ? 'R3 交付审查达 2/2 轮硬上限（已熔断）' : 'R2 退回：确认下一步',
    context: fuse ? '第 2 轮仍缺少重载后的比对日志。' : '当前验收条件没有覆盖 webview 重载。',
    options: fuse
      ? [option('authorize_extra_round', '授权一轮', true, true), option('accept_current', '接受当前产出', false, true), option('stop', '停止')]
      : [option('revise_once', '修订一次', true), option('force_dispatch', '强制派发', false, true), option('stop', '停止')],
    choice: null, note: null, createdAt: at, resolvedAt: null, rev: 1,
  };
  run.resumeState = run.state;
  run.state = 'awaiting_decision';
  run.decisions.push(decision);
}

type Scenario = 'planning' | 'd4-off' | 'r2-returned' | 'r3-fuse' | 'done' | 'live' | 'gates-off';

function seedScenario(state: MockState, session: SessionSummary, scenario: Scenario, at: number): OrchestrationRunView {
  const gatesOff = scenario === 'd4-off' || scenario === 'gates-off';
  const review = { ...state.settings.review, master: !gatesOff };
  const id = `m2-${scenario}-${session.id}`;
  const { run, turn } = makeMockRun(state, session, {
    sessionId: session.id, prompt: '梳理 IPC 契约与过程事件回读，比较双提案并交付验收结果。',
    refs: ['docs/architecture.md'], mode: 'auto', pins: {}, review, execution: 'sandbox',
  }, id, `${id}-turn`, at);
  run.triage = { ...run.triage!, level: 'L3', scoreX10: 86, reasons: ['跨模块改动', '需要并行提案与验收'] };
  const planning = scenario === 'planning';
  const add = (seed: Omit<StepSeed, 'at'>, offset: number) => addMockStep(state, run, turn, { ...seed, at: at + offset });
  const claude = add({ kind: 'proposal', phase: 'planning', role: 'claude', state: planning ? 'running' : 'done',
    text: planning ? undefined : '先冻结 bindings，再逐命令比对请求和响应。' }, 100);
  const gemini = add({ kind: 'proposal', phase: 'planning', role: 'gemini', state: planning ? 'running' : 'done',
    text: planning ? undefined : '独立提案：从重载后的过程事件反向检查序列化。' }, 100);

  const addReview = (gate: ReviewGate, verdict: ReviewVerdict, subject: StepView, offset: number, card?: TaskCardView, round = 1) => {
    const reviewer = add({
      kind: gate === 'r1' ? 'r1_review' : gate === 'r2' ? 'r2_review' : 'r3_review',
      phase: gate === 'r1' ? 'planning' : gate === 'r2' ? 'assign_tasks' : 'execution',
      role: 'gemini', state: gatesOff ? 'skipped' : 'done', subject, card, round,
      text: gatesOff ? '总闸关闭，跳过审阅。' : verdict === 'pass' ? '已核对通过。' : '需补齐重载对照证据。',
    }, offset);
    if (!gatesOff) run.reviews.push({
      id: `${reviewer.id}-review`, gate, round, reviewerRole: reviewer.role, reviewerStepId: reviewer.id,
      subjectStepId: subject.id, taskCardId: card?.id ?? null, verdict,
      points: verdict === 'pass' ? [] : [{ severity: 'major', text: '补充重载前后的逐字段比对。', ref: SANDBOX_FIXTURE_PATH }],
      authorizedByDecisionId: null, createdAt: reviewer.createdAt, decidedAt: reviewer.endedAt,
    });
    return reviewer;
  };

  if (!planning) {
    addReview('r1', 'pass', claude, 4500);
    const synthesis = add({ kind: 'synthesis', phase: 'planning', role: 'claude', subject: gemini,
      text: gatesOff ? '采用 Claude 方案，同时保留 Gemini 独立提案。' : '合并契约冻结与重载验收的方案。' }, 9000);
    run.state = 'assign_tasks';
    if (scenario !== 'd4-off') {
      const card = newTaskCard(run, at + 13500);
      const returned = scenario === 'r2-returned';
      const r2 = addReview('r2', returned ? 'changes_requested' : 'pass', synthesis, 13600, card);
      Object.assign(card, { stage: 'r2_result', r2Result: gatesOff ? 'skipped' : returned ? 'returned' : 'passed',
        r2Note: r2.outputSummary });
      if (returned) pendingDecision(run, 'd4_taskcard_dispute', card, r2, at + 18000);
      else {
        run.state = 'execution';
        const active = scenario === 'live' || scenario === 'gates-off';
        const attempts = scenario === 'r3-fuse' ? 2 : 1;
        Object.assign(card, { stage: 'dispatched', attempts, execState: active ? 'running' : attempts === 2 ? 'fused' : 'passed' });
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          const execution = add({ kind: 'execution', phase: 'execution', role: 'codex', card, attempt,
            subject: r2, state: active ? 'running' : 'done', text: active ? undefined : '沙箱验收文档已归档。' }, 18000 + 9000 * (attempt - 1));
          if (active && !gatesOff) continue;
          if (!active) card.outputs.push(mockSandboxOutput(attempt));
          const r3 = addReview('r3', attempts === 2 ? 'changes_requested' : 'pass', execution, 22400 + 9000 * (attempt - 1), card, attempt);
          if (attempts === 2 && attempt === attempts) pendingDecision(run, 'r3_fuse', card, r3, at + 36000);
        }
      }
      if (scenario === 'done') {
        const summary = add({ kind: 'summary', phase: 'reporting', role: 'controller',
          text: '## 中控汇报\n\n双提案已融合，R2 与 R3 均通过。沙箱产出已归档，未修改项目。' }, 27500);
        run.summarySpanId = summary.spanId;
        run.state = 'completed';
        run.endedAt = summary.endedAt;
      }
    }
  }
  run.updatedAt = Math.max(at, ...run.steps.map((step) => step.endedAt ?? step.startedAt ?? step.createdAt),
    ...run.decisions.map((decision) => decision.createdAt));
  run.rev = run.steps.length + run.decisions.length + 1;
  syncMockTurn(run, turn);
  recomputeSession(state, session.id);
  return run;
}

export function seedM2Stage(state: MockState, stage: MockStage): void {
  const scenario: Partial<Record<MockStage, Scenario>> = {
    'orch-planning': 'planning', 'orch-d4-off': 'd4-off', 'orch-r2-returned': 'r2-returned',
    'orch-r3-fuse': 'r3-fuse', 'orch-done': 'done', 'canvas-live': 'live', 'canvas-gates-off': 'gates-off',
  };
  const first = state.sessions[0];
  if (!first) return;
  const fixture = scenario[stage];
  if (stage === 'm4-guard') {
    const finished = seedScenario(state, first, 'done', T0 - 150000);
    finished.writeIsolation = 'git_worktree';
    const guarded = seedScenario(state, first, 'live', T0 - 60000);
    guarded.writeIsolation = 'git_worktree';
    const execution = guarded.steps.find(({ kind }) => kind === 'execution')!;
    const turn = state.turns.get(guarded.sessionId)!.find(({ id }) => id === guarded.turnId)!;
    const span = turn.spans.find(({ id }) => id === execution.spanId)!;
    const at = T0 - 36000;
    const context = 'D16 安全守卫中止了越出写入范围的操作，已保留落盘文件。';
    Object.assign(execution, { state: 'failed', endedAt: at, outputError: context });
    Object.assign(span, { state: 'failed', endedAt: at, errorCode: 'INTERRUPT_GUARD_TRIGGERED', errorMessage: context });
    const card = guarded.taskCards[0];
    card.execState = 'failed';
    card.outputs.push(mockSandboxOutput(1));
    pauseMockRun(guarded, execution, at, context, false);
    guarded.rev += 1;
    guarded.updatedAt = at;
    syncMockTurn(guarded, turn);
    recomputeSession(state, first.id);
  } else if (fixture) {
    if (fixture === 'd4-off' || fixture === 'gates-off') state.settings.review.master = false;
    seedScenario(state, first, fixture, T0 - 60000);
  } else if (stage === 'board-timeline' || stage === 'board-table' || stage === 'board-only-wait') {
    seedScenario(state, first, 'r3-fuse', T0 - 60000);
    seedScenario(state, state.sessions[2], 'done', T0 - 150000);
    const waiting = state.sessions[1];
    const prior = state.turns.get(first.id)![0];
    const span = {
      ...prior.spans[0], id: 'm2-wait-span', turnId: 'm2-wait-turn', sessionId: waiting.id,
      state: 'waiting_user', queuedAt: T0 - 25000, dispatchedAt: T0 - 24500, startedAt: T0 - 24000,
      endedAt: null, finalText: null, exitCode: null, transcriptSha256: null, transcriptLines: 0,
    } as const;
    waiting.title = '待确认：导出配置';
    state.turns.set(waiting.id, [{
      ...prior, id: span.turnId, userPrompt: '核对导出配置', createdAt: span.queuedAt, replyText: null, spans: [span],
    }]);
    recomputeSession(state, waiting.id);
  }
  for (const turns of state.turns.values()) {
    for (const turn of turns) {
      for (const span of turn.spans) {
        if (span.step === null) seedProcessEvents(state, span, state.transcripts.get(span.id) ?? []);
      }
    }
  }
  const run = [...state.orchestrationRuns.values()].find(({ state }) => isTerminalOrchestrationState(state));
  const remote = run && state.turns.get(run.sessionId)?.find(({ id }) => id === run.turnId)?.spans.find(({ runner }) => runner !== 'local');
  if (run && remote) {
    const baseSha = 'a'.repeat(40);
    state.isoRefs.push({
      projectId: run.projectId, refName: `refs/heads/remote-iso/${remote.id}`, spanId: remote.id, baseSha, currentSha: baseSha,
      state: 'held', origin: 'recorded', remoteJobId: remote.remoteJobId, remoteState: remote.remoteState, reason: '',
    });
    state.legacyRefs.push({
      projectId: run.projectId, refName: `${LEGACY_ISO_REF_NAMESPACE}${remote.id}`, spanId: remote.id, baseSha, currentSha: baseSha,
      state: 'held', origin: 'recorded', remoteJobId: remote.remoteJobId, remoteState: remote.remoteState, reason: '',
    });
    if (stage === 'm4-guard') {
      remote.remoteState = 'review';
      state.isoRefs[state.isoRefs.length - 1].remoteState = 'review';
    }
  }
}
