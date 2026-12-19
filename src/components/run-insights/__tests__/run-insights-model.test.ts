/**
 * 运行洞察纯函数模型单测（夹具一律按生成绑定类型构造：RunEventView / SpanView / OrchestrationRunView / EvalReportView）。
 *
 * 覆盖：时间线按 step 分组与未知 kind；隔离等级未知不显示 Strong；节点来源只显示通过安全校验的化名（账号 / 节点 ID /
 * 设备标识 / 主机路径一律拒绝）；预算「成本未知」与「本次不限」「未设上限」相互独立（令牌维解除不连带成本维）；
 * step.failed 两行记录的逐步归因（并发交错时不抢类别）；切流提示的方式 / 会话（只认摘要中已上报的类型化取值）/ 失败类别；
 * 等待并续跑显示条件（目标步骤仍停泊）与结果三态（只按本次目标判定重开）；沙箱 / 容量 context 严格校验；
 * trace 头部守卫；Eval 差值。
 */

import { describe, expect, it } from 'vitest';
import type { DecisionView, EvalMetrics, NodeStatus, OrchestrationRunView, RunEventView, SpanView, StepView } from '../../../ipc/types';
import {
  attributeFailures,
  budgetAmountText,
  budgetStatusText,
  budgetView,
  classifyResume,
  describeSeatSwitch,
  groupRunEvents,
  isolationLevelOf,
  mergeRunEvents,
  nodeSourceLabel,
  reopenedDecisionOf,
  safeNodeAlias,
  seatSwitchMessage,
  seatSwitchesOf,
  unlimitedDimsOf,
  waitResumeDecision,
  type BudgetSummary,
} from '../../../state/runInsightsModel';
import { readCapacityTarget, readSandboxRequest } from '../../chat/decisionPayload';
import { evalNotes, evalRows, isEvalReport } from '../evalModel';
import { eventDetail, eventKindLabel } from '../timelineFormat';
import { parseTrace, readTraceHeader } from '../traceModel';

const T0 = Date.UTC(2026, 11, 16, 8, 0, 0);

function ev(seq: number, kind: string, summary: Record<string, unknown> = {}): RunEventView {
  return { seq, kind, schemaVersion: 1, createdAt: T0 + seq * 1000, summary };
}

function step(seq: number, overrides: Partial<StepView> = {}): StepView {
  return {
    workflowNodeId: 'exec',
    id: `step-${seq}`,
    seq,
    phase: 'execution',
    kind: 'execution',
    role: 'codex',
    slot: 'executor',
    round: 1,
    attempt: 1,
    taskCardId: null,
    subjectStepId: null,
    spanId: `span-${seq}`,
    state: 'done',
    outputSummary: null,
    outputError: null,
    createdAt: T0,
    startedAt: T0,
    endedAt: T0,
    ...overrides,
  };
}

function span(id: string, overrides: Partial<SpanView> = {}): SpanView {
  return {
    id,
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'codex',
    provider: 'openai',
    executable: 'codex',
    modelAlias: 'gpt-codex',
    cliModel: 'gpt-codex',
    effort: 'high',
    execNode: 'local',
    runner: 'local',
    state: 'done',
    queuedAt: T0,
    startedAt: T0,
    endedAt: T0,
    exitCode: 0,
    errorCode: null,
    errorMessage: null,
    finalText: null,
    transcriptLines: 0,
    transcriptSha256: null,
    parserCaps: { file: false, mcp: false, skill: false, usage: false, duration: false },
    remoteJobId: null,
    remoteState: null,
    rev: 1,
    ...overrides,
  };
}

function decision(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec-1',
    kind: 'capacity_exhausted',
    state: 'resolved',
    taskCardId: null,
    stepId: null,
    anchorSpanId: null,
    title: 'Execution capacity exhausted',
    context: '{}',
    options: [],
    choice: 'wait_and_resume',
    note: null,
    createdAt: T0,
    resolvedAt: T0 + 1000,
    rev: 2,
    ...overrides,
  };
}

function run(overrides: Partial<OrchestrationRunView> = {}): OrchestrationRunView {
  return {
    id: 'run-1',
    sessionId: 's-1',
    turnId: 't-1',
    projectId: 'p-1',
    smdp: null,
    state: 'execution',
    resumeState: null,
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: null,
    route: [],
    routeAdjustments: [],
    review: { master: true, r1: true, r2: true, r3: true, r3Limit: 2 },
    aliasesRevision: 'rev-1',
    steps: [],
    taskCards: [],
    reviews: [],
    decisions: [],
    queuedDecisionCount: 0,
    summarySpanId: null,
    replanCount: 0,
    createdAt: T0,
    updatedAt: T0,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 7,
    ...overrides,
  };
}

function node(id: string, display: string): NodeStatus {
  return {
    id,
    display,
    runner: 'asnode',
    enabled: true,
    online: true,
    agents: [],
    providers: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    maxConcurrent: 1,
  } as NodeStatus;
}

function summary(overrides: Partial<BudgetSummary> = {}): BudgetSummary {
  return {
    dims: ['tokens', 'cost'],
    used: { tokens: 900, costNanos: 2_500_000_000, costUnknown: false },
    limits: { maxTokens: 1000, maxCostMicros: 5_000_000, warnRatio: 0.8 },
    exceededDims: [],
    pricingVersion: '2026-11',
    ...overrides,
  };
}

describe('run_events 时间线', () => {
  it('按 step 分组、组内 seq 升序；未知 kind 保留为通用行；切流归入失败步骤', () => {
    const events = mergeRunEvents([], [
      ev(5, 'seat.switched', { fromProvider: 'openai', toProvider: 'anthropic', latency_ms: 1200 }),
      ev(1, 'run.started', { state: 'execution' }),
      ev(3, 'step.failed', { seq: 2, attempt: 1, failure_class: 'rate_limited' }),
      ev(2, 'step.dispatched', { seq: 2, attempt: 1 }),
      ev(4, 'custom.future', {}),
      { seq: 'bad' },
      ev(6, 'step.dispatched', { seq: 3, attempt: 2 }),
    ]);
    expect(events.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    const groups = groupRunEvents(events);
    expect(groups.map((group) => group.key)).toEqual(['run', 'step:2', 'step:3']);
    expect(groups[0].events.map((item) => item.kind)).toEqual(['run.started', 'custom.future']);
    expect(groups[1].events.map((item) => item.kind)).toEqual(['step.dispatched', 'step.failed', 'seat.switched']);
    expect(eventKindLabel('custom.future')).toBe('未知事件：custom.future');
    expect(eventDetail(events[2])).toContain('限流');
    expect(eventDetail(events[2])).toContain('来源：步骤失败记录');
  });

  it('合并按 seq 去重（已提交事件不可变）', () => {
    const merged = mergeRunEvents([ev(1, 'run.started')], [ev(1, 'run.changed'), ev(2, 'run.finished')]);
    expect(merged.map((item) => `${item.seq}:${item.kind}`)).toEqual(['1:run.started', '2:run.finished']);
  });
});

describe('隔离等级徽标与节点来源标签', () => {
  it('未知 / 缺失 / 非法取值一律 unknown，绝不默认 Strong', () => {
    expect(isolationLevelOf(null)).toBe('unknown');
    expect(isolationLevelOf(span('a'))).toBe('unknown');
    expect(isolationLevelOf(span('a', { sandbox: { strength: 'Extreme' as 'Strong', ticketSha256: 'x' } }))).toBe('unknown');
    expect(isolationLevelOf(span('a', { sandbox: { strength: 'Weak', ticketSha256: 'x' } }))).toBe('Weak');
  });

  it('节点来源只显示本机或控制端化名，绝不回退为设备 ID', () => {
    const nodes = [node('dev-7f3a', 'studio-mac'), node('dev-raw', 'dev-raw'), node('dev-mail', 'someone@example.com')];
    expect(nodeSourceLabel('local', nodes)).toBe('本机');
    expect(nodeSourceLabel('dev-7f3a', nodes)).toBe('远端节点 studio-mac');
    expect(nodeSourceLabel('dev-raw', nodes)).toBe('远端节点（未命名）');
    expect(nodeSourceLabel('dev-mail', nodes)).toBe('远端节点（未命名）');
    expect(nodeSourceLabel('dev-unknown', nodes)).toBe('远端节点（未命名）');
    for (const label of [nodeSourceLabel('dev-raw', nodes), nodeSourceLabel('dev-unknown', null)]) {
      expect(label).not.toContain('dev-');
    }
  });

  it('不假设 display 已脱敏：账号、节点 ID 原文、UUID / 十六进制 / MAC / IP、Windows 与 POSIX 路径一律拒绝', () => {
    const unsafe = [
      'ops@studio',
      'studio-dev-7f3a',
      'DEV-7F3A-box',
      '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      '3F2504E04F8911D39A0C0305E82C3301',
      'mac a1b2c3d4e5f6a7b8',
      'aa:bb:cc:dd:ee:ff',
      'aa-bb-cc-dd-ee-ff',
      'box 192.168.1.20',
      ['', 'Users', 'alice', 'studio'].join('/'),
      ['', 'home', 'bob'].join('/'),
      ['C:', 'Users', 'carol'].join('\\'),
      'D:relative',
      '\\\\fileserver\\share',
      'studio/mac',
      '~/studio',
      'line\nbreak',
      'x'.repeat(65),
    ];
    for (const display of unsafe) {
      const label = nodeSourceLabel('dev-7f3a', [node('dev-7f3a', display)]);
      expect(label, display).toBe('远端节点（未命名）');
    }
    expect(nodeSourceLabel('dev-7f3a', [node('dev-7f3a', '  Build Box 2  ')])).toBe('远端节点 Build Box 2');
    expect(nodeSourceLabel('dev-7f3a', [node('dev-7f3a', '工作室主机')])).toBe('远端节点 工作室主机');
    expect(safeNodeAlias(42, 'dev-7f3a')).toBeNull();
  });

  it('控制字符在 trim 之前校验：首尾的换行 / 回车 / 制表符同样拒绝，不会被 trim 洗掉', () => {
    // 行分隔符与双向文本控制符按码点构造，源码中不出现不可见字符
    const ch = (code: number) => String.fromCharCode(code);
    const padded = ['\nstudio-mac', 'studio-mac\n', '\r\nBuild Box', 'Build Box\t', '\tstudio', ' studio\r ', 'studio\u0000', 'studio\u007f', `studio${ch(0x2028)}`, `${ch(0x202e)}studio`, `studio${ch(0x200e)}`, `${ch(0x2066)}studio`];
    for (const display of padded) {
      expect(safeNodeAlias(display, 'dev-7f3a'), JSON.stringify(display)).toBeNull();
      expect(nodeSourceLabel('dev-7f3a', [node('dev-7f3a', display)])).toBe('远端节点（未命名）');
    }
    // 普通空格的首尾留白照常裁掉
    expect(safeNodeAlias('  studio-mac  ', 'dev-7f3a')).toBe('studio-mac');
  });

  it('任意位置的盘符相对路径与紧贴字母数字的 IPv4 地址一律拒绝', () => {
    const embedded = ['box C:foo', 'studio-C:foo', 'mac (D:tmp)', 'host192.168.1.1box', 'node10.0.0.7', 'gw-172.16.0.1-east', '10.1.2.3'];
    for (const display of embedded) {
      expect(safeNodeAlias(display, 'dev-7f3a'), display).toBeNull();
    }
    expect(safeNodeAlias('Build Box 2', 'dev-7f3a')).toBe('Build Box 2');
    expect(safeNodeAlias('studio-mac-v1.2', 'dev-7f3a')).toBe('studio-mac-v1.2');
  });
});

describe('预算 v2', () => {
  it('成本未知如实显示，不画进度、不推测成本', () => {
    const view = budgetView(summary({ used: { tokens: 100, costNanos: 1_000_000, costUnknown: true } }), new Set());
    const cost = view.dims.find((dim) => dim.dim === 'cost');
    expect(cost?.status).toBe('cost_unknown');
    expect(cost?.percent).toBeNull();
    expect(view.pricingVersion).toBe('2026-11');
  });

  it('令牌维「本次不限」不连带成本维；上限为 0 的维显示未设上限', () => {
    const lifted = decision({
      kind: 'budget_exceeded',
      choice: 'unlimited_this_run',
      context: JSON.stringify({ exceededDims: ['tokens'], reason: 'budget' }),
    });
    const dims = unlimitedDimsOf([lifted]);
    expect([...dims]).toEqual(['tokens']);
    const view = budgetView(summary(), dims);
    expect(view.dims.map((dim) => [dim.dim, dim.status])).toEqual([
      ['tokens', 'unlimited'],
      ['cost', 'metered'],
    ]);
    const unset = budgetView(summary({ limits: { maxTokens: 0, maxCostMicros: 5_000_000, warnRatio: 0.8 } }), new Set());
    expect(unset.dims[0].status).toBe('unset');
  });

  it('成本未知与上限状态无关：未设上限 / 本次不限时同样标注「成本未知」，已耗只写已知部分下限', () => {
    const unknownUsed = { tokens: 100, costNanos: 1_500_000_000, costUnknown: true };
    const unset = budgetView(summary({ used: unknownUsed, limits: { maxTokens: 1000, maxCostMicros: 0, warnRatio: 0.8 } }), new Set());
    const unsetCost = unset.dims[1];
    expect(unsetCost.status).toBe('unset');
    expect(unsetCost.costUnknown).toBe(true);
    expect(budgetStatusText(unsetCost)).toBe('成本未知 · 未设上限');
    expect(budgetAmountText(unsetCost)).toBe('已知部分至少 $1.50');
    expect(budgetAmountText(unsetCost)).not.toContain('已耗');

    const lifted = budgetView(summary({ used: unknownUsed }), new Set(['cost'] as const));
    expect(lifted.dims[1].status).toBe('unlimited');
    expect(budgetStatusText(lifted.dims[1])).toBe('成本未知 · 本次不限');
    expect(budgetAmountText(lifted.dims[1])).toBe('已知部分至少 $1.50');

    const capped = budgetView(summary({ used: unknownUsed }), new Set());
    expect(budgetStatusText(capped.dims[1])).toBe('成本未知');
    expect(budgetAmountText(capped.dims[1])).toBe('已知部分至少 $1.50，上限 $5.00');
    // 令牌维不受成本未知影响
    expect(capped.dims[0].costUnknown).toBe(false);
    expect(budgetStatusText(capped.dims[0])).toBe('10%');
  });

  it('百分比、预警刻度（非法比例回落 80%）与超限判定', () => {
    const view = budgetView(summary({ limits: { maxTokens: 1000, maxCostMicros: 5_000_000, warnRatio: 7 }, exceededDims: ['tokens'] }), new Set());
    const tokens = view.dims[0];
    expect(tokens.percent).toBe(90);
    expect(tokens.warnPercent).toBe(80);
    expect(tokens.warned).toBe(true);
    expect(tokens.exceeded).toBe(true);
    expect(view.dims[1].usedText).toBe('$2.50');
    expect(view.dims[1].limitText).toBe('$5.00');
  });
});

describe('切流提示', () => {
  const events = [
    ev(1, 'step.dispatched', { seq: 1, attempt: 1 }),
    ev(2, 'step.failed', { seq: 1, attempt: 1, failure_class: 'quota_exhausted' }),
    ev(3, 'step.dispatched', { seq: 2, attempt: 2 }),
    ev(4, 'seat.switched', { fromProvider: 'openai', toProvider: 'anthropic', latency_ms: 2300 }),
  ];

  it('跨节点：新会话 + 接续包；显示原 / 新 Slot × Seat、节点化名、失败类别与用时', () => {
    const [sw] = seatSwitchesOf(events);
    expect(sw.failureClass).toBe('quota_exhausted');
    const spans: Record<string, SpanView> = {
      'span-1': span('span-1', { modelAlias: 'gpt-codex', execNode: 'local' }),
      'span-2': span('span-2', { modelAlias: 'claude-exec', execNode: 'dev-7f3a', runner: 'asnode' }),
    };
    const view = describeSeatSwitch(sw, {
      run: run({ steps: [step(1, { state: 'failed' }), step(2, { attempt: 2 })] }),
      spanOf: (id) => spans[id],
      nodes: [node('dev-7f3a', 'studio-mac')],
    });
    expect(view.from).toBe('执行 × gpt-codex（OpenAI）');
    expect(view.to).toBe('执行 × claude-exec（Anthropic）');
    expect(view.mode).toBe('cross_node');
    expect(view.nodeLabel).toBe('远端节点 studio-mac');
    expect(view.sessionLabel).toBe('新会话 + 接续包');
    const message = seatSwitchMessage(view);
    expect(message).toContain('原因：额度用尽（来源：步骤失败记录）');
    expect(message).toContain('用时 2.3 秒');
    expect(message).not.toContain('dev-7f3a');
  });

  it('同为本机：本机不同作用域；会话方式未上报时如实写未记录', () => {
    const [sw] = seatSwitchesOf(events);
    const spans: Record<string, SpanView> = { 'span-1': span('span-1'), 'span-2': span('span-2', { modelAlias: 'gpt-codex-b' }) };
    const view = describeSeatSwitch(sw, { run: run({ steps: [step(1), step(2)] }), spanOf: (id) => spans[id], nodes: null });
    expect(view.modeLabel).toBe('本机不同作用域');
    expect(view.sessionLabel).toBe('会话方式未记录');
  });

  it('只采用摘要中已上报的类型化 sessionMode / switchMode；未知取值视为未上报；跨节点恒为「新会话 + 接续包」', () => {
    const spans: Record<string, SpanView> = { 'span-1': span('span-1'), 'span-2': span('span-2', { modelAlias: 'gpt-codex-b' }) };
    const ctx = { run: run({ steps: [step(1), step(2)] }), spanOf: (id: string) => spans[id], nodes: null };
    const withSummary = (extra: Record<string, unknown>) =>
      seatSwitchesOf([...events.slice(0, 3), ev(4, 'seat.switched', { fromProvider: 'openai', toProvider: 'anthropic', ...extra })])[0];
    expect(describeSeatSwitch(withSummary({ sessionMode: 'resumed' }), ctx).sessionLabel).toBe('续用原会话');
    expect(describeSeatSwitch(withSummary({ sessionMode: 'new' }), ctx).sessionLabel).toBe('新会话');
    expect(describeSeatSwitch(withSummary({ sessionMode: 'guess-me' }), ctx).sessionLabel).toBe('会话方式未记录');
    // 摘要上报跨节点：即使 span 未加载也按跨节点显示，且会话方式恒为新会话 + 接续包（不采用矛盾的 sessionMode）
    const cross = describeSeatSwitch(withSummary({ switchMode: 'cross_node', sessionMode: 'resumed' }), { ...ctx, spanOf: () => undefined });
    expect(cross.mode).toBe('cross_node');
    expect(cross.sessionLabel).toBe('新会话 + 接续包');
    expect(describeSeatSwitch(withSummary({ switchMode: 'sideways' }), { ...ctx, spanOf: () => undefined }).mode).toBeNull();
  });
});

describe('step.failed 两行记录的逐步归因（span 行带类别、步骤行带 seq）', () => {
  const switched = (seq: number) => ev(seq, 'seat.switched', { fromProvider: 'openai', toProvider: 'anthropic', latency_ms: 900 });

  it('span 行在前、步骤行在后：类别归入该步骤；span 行与切流都进同一步骤组', () => {
    const events = [
      ev(1, 'step.dispatched', { seq: 1, attempt: 1 }),
      ev(2, 'step.failed', { failure_class: 'quota_exhausted' }),
      ev(3, 'quota.cooled', {}),
      ev(4, 'step.checkpointed', {}),
      ev(5, 'step.failed', { seq: 1, attempt: 1 }),
      ev(6, 'step.queued', { seq: 2, attempt: 2 }),
      switched(7),
    ];
    const { failures, stepOfEvent } = attributeFailures(events);
    expect(failures).toEqual([{ eventSeq: 5, stepSeq: 1, failureClass: 'quota_exhausted' }]);
    expect(stepOfEvent.get(2)).toBe(1);
    const [sw] = seatSwitchesOf(events);
    expect(sw.failureClass).toBe('quota_exhausted');
    expect(sw.failedStepSeq).toBe(1);
    const groups = groupRunEvents(events);
    const step1 = groups.find((group) => group.key === 'step:1');
    expect(step1?.events.map((item) => item.seq)).toEqual([1, 2, 5, 7]);
  });

  it('后到的无关 span 失败行不会抹掉或抢走已归因步骤的类别', () => {
    const events = [
      ev(1, 'step.failed', { failure_class: 'rate_limited' }),
      ev(2, 'step.failed', { seq: 1, attempt: 1 }),
      // 另一个并发步骤的 span 失败行先到（其步骤行尚未写入）
      ev(3, 'step.failed', { failure_class: 'tool_error' }),
      switched(4),
    ];
    const [sw] = seatSwitchesOf(events);
    expect(sw.failedStepSeq).toBe(1);
    expect(sw.failureClass).toBe('rate_limited');
    // 未配对的 span 行留在运行级
    expect(groupRunEvents(events).find((group) => group.key === 'run')?.events.map((item) => item.seq)).toEqual([3]);
  });

  it('并发步骤交错（两条 span 行相邻）：无法判断归属，宁缺毋滥，不借用其他步骤的类别', () => {
    const events = [
      ev(1, 'step.failed', { failure_class: 'rate_limited' }),
      ev(2, 'step.failed', { failure_class: 'tool_error' }),
      ev(3, 'step.failed', { seq: 1, attempt: 1 }),
      ev(4, 'step.failed', { seq: 2, attempt: 1 }),
      switched(5),
    ];
    const { failures } = attributeFailures(events);
    expect(failures.map((item) => item.failureClass)).toEqual([null, null]);
    const [sw] = seatSwitchesOf(events);
    expect(sw.failureClass).toBeNull();
    expect(describeSeatSwitch(sw, { run: null, spanOf: () => undefined, nodes: null }).failureLabel).toBeNull();
  });

  it('切流跳过不会触发切流的明确类别，归因到最近的限流 / 额度失败；每次失败至多归因一次', () => {
    const events = [
      ev(1, 'step.failed', { failure_class: 'quota_exhausted' }),
      ev(2, 'step.failed', { seq: 1, attempt: 1 }),
      ev(3, 'step.failed', { failure_class: 'tool_error' }),
      ev(4, 'step.failed', { seq: 2, attempt: 1 }),
      switched(5),
      switched(6),
    ];
    const [first, second] = seatSwitchesOf(events);
    expect([first.failedStepSeq, first.failureClass]).toEqual([1, 'quota_exhausted']);
    // 第二次切流没有可用的触发类失败：退回到剩余最近的一次失败，但不重复占用步骤 1
    expect(second.failedStepSeq).toBe(2);
  });

  it('同一行同时带 seq 与 failure_class（合并行）时直接采用', () => {
    const { failures } = attributeFailures([ev(1, 'step.failed', { seq: 4, attempt: 2, failure_class: 'timeout' })]);
    expect(failures).toEqual([{ eventSeq: 1, stepSeq: 4, failureClass: 'timeout' }]);
  });

  it('按原始事件序列判断紧邻：中间夹着其他步骤级事件时不配对（不先过滤 step.failed 再看相邻）', () => {
    const interleavings: RunEventView[][] = [
      // 另一个步骤的派发事件夹在中间
      [ev(1, 'step.failed', { failure_class: 'rate_limited' }), ev(2, 'step.dispatched', { seq: 2, attempt: 1 }), ev(3, 'step.failed', { seq: 1, attempt: 1 })],
      // 另一个步骤的完成状态行夹在中间
      [ev(1, 'step.failed', { failure_class: 'rate_limited' }), ev(2, 'step.completed', { seq: 2, attempt: 1 }), ev(3, 'step.failed', { seq: 1, attempt: 1 })],
      // 另一个 span 的完成行 / 排队行 / 会话绑定行（无 seq）夹在中间
      [ev(1, 'step.failed', { failure_class: 'rate_limited' }), ev(2, 'step.completed', {}), ev(3, 'step.failed', { seq: 1, attempt: 1 })],
      [ev(1, 'step.failed', { failure_class: 'rate_limited' }), ev(2, 'step.queued', {}), ev(3, 'step.failed', { seq: 1, attempt: 1 })],
      [ev(1, 'step.failed', { failure_class: 'rate_limited' }), ev(2, 'step.session_bound', {}), ev(3, 'step.failed', { seq: 1, attempt: 1 })],
    ];
    for (const events of interleavings) {
      const { failures, stepOfEvent } = attributeFailures(events);
      expect(failures, events[1].kind).toEqual([{ eventSeq: 3, stepSeq: 1, failureClass: null }]);
      // span 失败行未配对，留在运行级
      expect(stepOfEvent.has(1)).toBe(false);
      expect(groupRunEvents(events).find((group) => group.key === 'run')?.events.map((item) => item.seq)).toContain(1);
    }
  });

  it('同一失败事务的伴随事件（冷却 / 检查点）与非步骤级事件不打断配对', () => {
    const events = [
      ev(1, 'step.failed', { failure_class: 'rate_limited' }),
      ev(2, 'quota.cooled', {}),
      ev(3, 'step.checkpointed', {}),
      ev(4, 'snapshot', {}),
      ev(5, 'decision.opened', { kind: 'capacity_exhausted' }),
      ev(6, 'step.failed', { seq: 3, attempt: 1 }),
    ];
    expect(attributeFailures(events).failures).toEqual([{ eventSeq: 6, stepSeq: 3, failureClass: 'rate_limited' }]);
  });

  it('没有合法 failure_class 的 span 行不算类别证据，且与相邻 span 行一起构成歧义', () => {
    const missing = attributeFailures([ev(1, 'step.failed', {}), ev(2, 'step.failed', { seq: 1, attempt: 1 })]);
    expect(missing.failures).toEqual([{ eventSeq: 2, stepSeq: 1, failureClass: null }]);
    expect(missing.stepOfEvent.has(1)).toBe(false);
    const bogus = attributeFailures([ev(1, 'step.failed', { failure_class: 'made_up' }), ev(2, 'step.failed', { seq: 1, attempt: 1 })]);
    expect(bogus.failures[0].failureClass).toBeNull();
    // 无类别的 span 行 + 有类别的 span 行 → 无法判断步骤行属于哪一个 span，宁缺毋滥
    const ambiguous = attributeFailures([
      ev(1, 'step.failed', {}),
      ev(2, 'step.failed', { failure_class: 'quota_exhausted' }),
      ev(3, 'step.failed', { seq: 1, attempt: 1 }),
    ]);
    expect(ambiguous.failures[0].failureClass).toBeNull();
    // 步骤行自带无法识别的类别：不借用相邻 span 行的类别
    const ownBogus = attributeFailures([
      ev(1, 'step.failed', { failure_class: 'rate_limited' }),
      ev(2, 'step.failed', { seq: 1, attempt: 1, failure_class: 'made_up' }),
    ]);
    expect(ownBogus.failures[0].failureClass).toBeNull();
  });
});

describe('等待并续跑', () => {
  /** 停泊夹具：步骤 #3 仍停在决策锚定的 span-3 上（pending，未重新派发）。 */
  const parkedStep = () => step(3, { state: 'pending', spanId: 'span-3', startedAt: null, endedAt: null });
  const target = (overrides: Partial<DecisionView> = {}) => decision({ stepId: 'step-3', anchorSpanId: 'span-3', ...overrides });

  it('显示条件：已决议为 wait_and_resume、无待决卡、运行未结束，且目标步骤仍停泊在锚定 span 上', () => {
    const parked = run({ steps: [parkedStep()], decisions: [target()] });
    expect(waitResumeDecision(parked)?.id).toBe('dec-1');
    // 失败后停泊（failed）同样可以续跑
    expect(waitResumeDecision(run({ steps: [step(3, { state: 'failed', spanId: 'span-3' })], decisions: [target()] }))?.id).toBe('dec-1');
    expect(waitResumeDecision(run({ state: 'completed', steps: [parkedStep()], decisions: [target()] }))).toBeNull();
    expect(
      waitResumeDecision(
        run({ steps: [parkedStep()], decisions: [target(), decision({ id: 'dec-2', kind: 'step_failure', state: 'pending', choice: null })] }),
      ),
    ).toBeNull();
    expect(waitResumeDecision(run({ steps: [parkedStep()], decisions: [target({ choice: 'stop' })] }))).toBeNull();
  });

  it('目标已重新派发（换了新 span / 正在执行）或不存在时不显示', () => {
    // 续跑成功：步骤换了新 span 并进入 running
    expect(waitResumeDecision(run({ steps: [step(3, { state: 'running', spanId: 'span-3b' })], decisions: [target()] }))).toBeNull();
    // 同一 span 但已在执行
    expect(waitResumeDecision(run({ steps: [step(3, { state: 'running', spanId: 'span-3' })], decisions: [target()] }))).toBeNull();
    // 已完成
    expect(waitResumeDecision(run({ steps: [step(3, { state: 'done', spanId: 'span-3' })], decisions: [target()] }))).toBeNull();
    // 只有决策历史、没有对应步骤 / 没有锚点
    expect(waitResumeDecision(run({ steps: [], decisions: [target()] }))).toBeNull();
    expect(waitResumeDecision(run({ steps: [parkedStep()], decisions: [target({ anchorSpanId: null })] }))).toBeNull();
    // 沙箱卡的 stepId 与锚定步骤不符
    expect(
      waitResumeDecision(run({ steps: [parkedStep()], decisions: [target({ kind: 'sandbox_unavailable', stepId: 'step-9' })] })),
    ).toBeNull();
  });

  it('续跑后同一谱系的新尝试已开始运行：旧的失败尝试行不再保持「等待并续跑」可用', () => {
    const oldFailed = step(3, { state: 'failed', spanId: 'span-3', attempt: 1, taskCardId: 'card-a' });
    const retry = (overrides: Partial<StepView>) =>
      step(4, { spanId: 'span-4', attempt: 2, taskCardId: 'card-a', startedAt: null, endedAt: null, ...overrides });
    // 新尝试（新 stepId / 新 span / 更大的 attempt）已派发运行、已完成或已有自己的失败结果 → 旧失败行被取代
    for (const state of ['running', 'done', 'failed'] as const) {
      expect(waitResumeDecision(run({ steps: [oldFailed, retry({ state, startedAt: T0 })], decisions: [target()] })), state).toBeNull();
    }
    // 同一谱系的新尝试仍在排队（被停泊扣住）：目标仍停泊，照常可续跑
    expect(waitResumeDecision(run({ steps: [oldFailed, retry({ state: 'pending' })], decisions: [target()] }))?.id).toBe('dec-1');
    // 其他任务卡 / 其他工作流节点上的步骤在运行，不算取代
    expect(
      waitResumeDecision(run({ steps: [oldFailed, retry({ state: 'running', taskCardId: 'card-b' })], decisions: [target()] }))?.id,
    ).toBe('dec-1');
    expect(
      waitResumeDecision(run({ steps: [oldFailed, retry({ state: 'running', workflowNodeId: 'review' })], decisions: [target()] }))?.id,
    ).toBe('dec-1');
  });

  it('沙箱卡须带合法非空 stepId，且 context 必须可解析并记录与锚定步骤一致的非空 stepId / step_id（缺失时不回退到顶层 stepId）', () => {
    const sandboxContext = JSON.stringify({ stepId: 'step-3', attempt: 1, minFs: 'Standard', network: 'ProxyOnly' });
    const sandbox = (overrides: Partial<DecisionView>) => target({ kind: 'sandbox_unavailable', context: sandboxContext, ...overrides });
    const resumable = (overrides: Partial<DecisionView>) => waitResumeDecision(run({ steps: [parkedStep()], decisions: [sandbox(overrides)] }));
    expect(resumable({})?.id).toBe('dec-1');
    expect(resumable({ context: JSON.stringify({ step_id: 'step-3' }) })?.id).toBe('dec-1');
    expect(resumable({ context: JSON.stringify({ stepId: 'step-3', step_id: 'step-3' }) })?.id).toBe('dec-1');
    for (const stepId of [null, '', '   ']) {
      expect(resumable({ stepId }), JSON.stringify(stepId)).toBeNull();
    }
    // context 缺失 / 为 null / 无法解析 / 不是 JSON 对象 / 未记录目标步骤：顶层 stepId 再正确也不认领
    const unrecorded: unknown[] = [
      '{}',
      '',
      'not json',
      'null',
      '[]',
      JSON.stringify('step-3'),
      JSON.stringify({ stepId: null }),
      JSON.stringify({ step_id: null }),
      JSON.stringify({ attempt: 1, minFs: 'Standard', network: 'ProxyOnly' }),
      null,
      undefined,
    ];
    for (const context of unrecorded) {
      expect(resumable({ context: context as string }), String(context)).toBeNull();
    }
    // context 记录的目标步骤为空 / 非字符串 / 与锚定步骤不符，或两种拼写互相矛盾
    const mismatched = [
      { stepId: '' },
      { stepId: '   ' },
      { stepId: 3 },
      { stepId: 'step-9' },
      { step_id: 'step-9' },
      { stepId: 'step-3', step_id: 'step-9' },
      { stepId: 'step-9', step_id: 'step-3' },
      { stepId: 'step-3', step_id: '' },
    ];
    for (const recorded of mismatched) {
      expect(resumable({ context: JSON.stringify(recorded) }), JSON.stringify(recorded)).toBeNull();
    }
    // 容量卡的 stepId 可缺省（后端以锚定 span 定位），但出现时不得为空
    expect(waitResumeDecision(run({ steps: [parkedStep()], decisions: [target({ stepId: null })] }))?.id).toBe('dec-1');
    expect(waitResumeDecision(run({ steps: [parkedStep()], decisions: [target({ stepId: '' })] }))).toBeNull();
    // 容量卡 context 中的目标步骤（若有）须相符；未记录时照常以锚定 span 定位
    const withContext = (context: Record<string, unknown>) =>
      waitResumeDecision(run({ steps: [parkedStep()], decisions: [target({ stepId: null, context: JSON.stringify(context) })] }));
    expect(withContext({ step_id: 'step-3', span_id: 'span-3' })?.id).toBe('dec-1');
    expect(withContext({ span_id: 'span-3' })?.id).toBe('dec-1');
    expect(withContext({ step_id: 'step-9', span_id: 'span-3' })).toBeNull();
    expect(withContext({ step_id: '' })).toBeNull();
    expect(withContext({ step_id: 'step-3', stepId: 'step-9' })).toBeNull();
  });

  it('同一锚点以最近一次决议为准；多个停泊目标取最近决议的一张', () => {
    const later = target({ id: 'dec-2', choice: 'switch_seat', resolvedAt: T0 + 5000 });
    expect(waitResumeDecision(run({ steps: [parkedStep()], decisions: [target(), later] }))).toBeNull();
    const other = decision({ id: 'dec-9', stepId: 'step-4', anchorSpanId: 'span-4', resolvedAt: T0 + 9000 });
    const both = run({ steps: [parkedStep(), step(4, { state: 'pending', spanId: 'span-4' })], decisions: [target(), other] });
    expect(waitResumeDecision(both)?.id).toBe('dec-9');
  });

  it('结果三态：为本次目标重开同类待决卡 = 被拒绝；版本前进 = 已续跑；否则仍停泊', () => {
    const goal = target();
    // 同一张卡重新打开
    expect(classifyResume(7, run({ rev: 8, decisions: [target({ state: 'pending', choice: null })] }), goal)).toBe('reopened');
    // 同一锚点上新开的同类卡
    const reopened = decision({ id: 'dec-new', state: 'pending', choice: null, anchorSpanId: 'span-3', stepId: null });
    expect(classifyResume(7, run({ rev: 8, decisions: [target(), reopened] }), goal)).toBe('reopened');
    expect(classifyResume(7, run({ rev: 8 }), goal)).toBe('resumed');
    expect(classifyResume(7, run({ rev: 7 }), goal)).toBe('parked');
  });

  it('其他位置无关的待决卡不会把成功续跑误判为「被拒绝」', () => {
    const goal = target();
    const unrelated = [
      decision({ id: 'dec-x', kind: 'step_failure', state: 'pending', choice: null, anchorSpanId: 'span-3' }),
      decision({ id: 'dec-y', kind: 'capacity_exhausted', state: 'pending', choice: null, stepId: 'step-8', anchorSpanId: 'span-8' }),
      decision({ id: 'dec-z', kind: 'sandbox_unavailable', state: 'pending', choice: null, stepId: 'step-3', anchorSpanId: 'span-3' }),
    ];
    const after = run({ rev: 8, state: 'awaiting_decision', steps: [step(3, { state: 'running', spanId: 'span-3b' })], decisions: [target(), ...unrelated] });
    expect(classifyResume(7, after, goal)).toBe('resumed');
    expect(classifyResume(8, after, goal)).toBe('parked');
  });

  it('同类待决卡只共享 stepId、锚点缺失或与目标冲突时不能冒充「被拒绝」；锚点相同但 stepId 冲突同样不算；同一张卡位置冲突也不算', () => {
    const goal = target();
    const spoofs = [
      decision({ id: 'dec-a', state: 'pending', choice: null, stepId: 'step-3', anchorSpanId: 'span-other' }),
      decision({ id: 'dec-b', state: 'pending', choice: null, stepId: 'step-3', anchorSpanId: null }),
      decision({ id: 'dec-c', state: 'pending', choice: null, stepId: 'step-9', anchorSpanId: 'span-3' }),
    ];
    for (const spoof of spoofs) {
      const after = run({ rev: 8, state: 'awaiting_decision', decisions: [target(), spoof] });
      expect(classifyResume(7, after, goal), spoof.id).toBe('resumed');
      expect(classifyResume(8, after, goal), spoof.id).toBe('parked');
    }
    // 同一张卡（决策 ID 相同）但快照中的锚点与目标冲突：位置冲突先于身份判定，不算重开
    const moved = target({ state: 'pending', choice: null, anchorSpanId: 'span-3c' });
    expect(reopenedDecisionOf(run({ rev: 8, decisions: [moved] }), goal)).toBeNull();
    expect(classifyResume(7, run({ rev: 8, decisions: [moved] }), goal)).not.toBe('reopened');
    expect(classifyResume(7, run({ rev: 8, decisions: [moved] }), goal)).toBe('resumed');
    expect(classifyResume(7, run({ rev: 7, decisions: [moved] }), goal)).toBe('parked');
    // 同一张卡、锚点相同但 stepId 与目标冲突：同样不算
    const restepped = target({ state: 'pending', choice: null, stepId: 'step-9' });
    expect(classifyResume(7, run({ rev: 8, decisions: [restepped] }), goal)).toBe('resumed');
    // 同一张卡、位置无冲突（锚点 / stepId 相同，或快照中缺省）：按身份判定为重开
    expect(classifyResume(7, run({ rev: 8, decisions: [target({ state: 'pending', choice: null })] }), goal)).toBe('reopened');
    const unanchored = target({ state: 'pending', choice: null, anchorSpanId: null, stepId: null });
    expect(classifyResume(7, run({ rev: 8, decisions: [unanchored] }), goal)).toBe('reopened');
    // 锚定同一 span、stepId 一致的新卡 = 为本次目标重开
    const fresh = decision({ id: 'dec-new', state: 'pending', choice: null, stepId: 'step-3', anchorSpanId: 'span-3' });
    expect(classifyResume(7, run({ rev: 8, decisions: [target(), fresh] }), goal)).toBe('reopened');
  });

  it('同一张卡的锚点 / stepId 为空串时仍按存在的值比较：与目标的非空值冲突，不算重开（空串不当作缺失）', () => {
    const goal = target();
    expect(goal.anchorSpanId).toBe('span-3');
    const emptyAnchor = target({ state: 'pending', choice: null, anchorSpanId: '' });
    expect(reopenedDecisionOf(run({ rev: 8, decisions: [emptyAnchor] }), goal)).toBeNull();
    expect(classifyResume(7, run({ rev: 8, decisions: [emptyAnchor] }), goal)).not.toBe('reopened');
    expect(classifyResume(7, run({ rev: 8, decisions: [emptyAnchor] }), goal)).toBe('resumed');
    // 反向：目标锚点为空串、快照中为非空锚点，同样冲突
    const pendingSame = target({ state: 'pending', choice: null });
    expect(reopenedDecisionOf(run({ rev: 8, decisions: [pendingSame] }), target({ anchorSpanId: '' }))).toBeNull();
    // stepId 为空串同理
    const emptyStep = target({ state: 'pending', choice: null, stepId: '' });
    expect(reopenedDecisionOf(run({ rev: 8, decisions: [emptyStep] }), goal)).toBeNull();
    // 只有 null 才算缺失而跳过比较：仍按身份判定为重开
    const nullAnchor = target({ state: 'pending', choice: null, anchorSpanId: null });
    expect(reopenedDecisionOf(run({ rev: 8, decisions: [nullAnchor] }), goal)?.id).toBe(goal.id);
  });
});

describe('沙箱 / 容量决策 context 的严格校验', () => {
  const sandbox = { stepId: 'step-2', attempt: 2, minFs: 'Standard', network: 'ProxyOnly' };

  it('sandbox_unavailable：四个字段全部可识别才解析，否则只读降级（未知网络策略绝不原样保留）', () => {
    expect(readSandboxRequest(JSON.stringify(sandbox))).toEqual(sandbox);
    const malformed = [
      { stepId: 'step-2' },
      { ...sandbox, network: 'Internet-Direct' },
      { ...sandbox, network: 7 },
      { ...sandbox, minFs: 'Extreme' },
      { ...sandbox, attempt: 0 },
      { ...sandbox, attempt: '2' },
      { ...sandbox, stepId: '' },
      { ...sandbox, stepId: ['C:', 'Users', 'x'].join('\\') },
      { attempt: 2, minFs: 'Standard', network: 'ProxyOnly' },
    ];
    for (const context of malformed) expect(readSandboxRequest(JSON.stringify(context)), JSON.stringify(context)).toBeNull();
    expect(readSandboxRequest('not json')).toBeNull();
  });

  it('capacity_exhausted：工具 / 别名须为安全化名；可选字段类型不符同样降级', () => {
    const seat = { executableId: 'codex', aliasId: 'gpt-codex', effort: 'high', deviceId: 'dev-secret-7' };
    const valid = { seat, exec_node: 'dev-secret-7', until_ms: null, unknown_reset: true };
    expect(readCapacityTarget(JSON.stringify(valid))).toEqual({
      tool: 'codex',
      alias: 'gpt-codex',
      execNode: 'dev-secret-7',
      untilMs: null,
      unknownReset: true,
    });
    const malformed = [
      { seat: { executableId: 'codex' } },
      { seat: { aliasId: 'gpt-codex' } },
      { seat: { ...seat, aliasId: 'someone@example.com' } },
      { seat: { ...seat, aliasId: ['', 'Users', 'alice', 'model'].join('/') } },
      { seat: { ...seat, executableId: 'C:\\tools\\codex.exe' } },
      { seat: { ...seat, aliasId: 'gpt codex' } },
      { seat: { ...seat, aliasId: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' } },
      { seat: { ...seat, aliasId: 'x'.repeat(80) } },
      { ...valid, until_ms: 'soon' },
      { ...valid, until_ms: -5 },
      { ...valid, unknown_reset: 'yes' },
      { ...valid, exec_node: 42 },
      { exec_node: 'dev-secret-7' },
    ];
    for (const context of malformed) expect(readCapacityTarget(JSON.stringify(context)), JSON.stringify(context)).toBeNull();
  });

  it('capacity_exhausted：席位化名含设备标识原文（席位 deviceId 或执行节点，不区分大小写）时降级为 null', () => {
    const seat = { executableId: 'codex', aliasId: 'gpt-codex', deviceId: 'mac-mini-7' };
    const base = { seat, exec_node: 'node-west-2', until_ms: null, unknown_reset: false };
    expect(readCapacityTarget(JSON.stringify(base))?.alias).toBe('gpt-codex');
    const leaks = [
      { ...base, seat: { ...seat, aliasId: 'gpt-mac-mini-7' } },
      { ...base, seat: { ...seat, executableId: 'MAC-MINI-7' } },
      { ...base, seat: { ...seat, device_id: 'box9', deviceId: undefined, aliasId: 'box9-model' } },
      { ...base, seat: { ...seat, aliasId: 'codex-node-west-2' } },
      { ...base, execNode: 'node-east-1', exec_node: undefined, seat: { ...seat, executableId: 'node-east-1' } },
      // 设备标识形态（MAC / IPv4）即使与已知设备 ID 不同也不原样显示
      { ...base, seat: { ...seat, aliasId: 'aa-bb-cc-dd-ee-ff' } },
      { ...base, seat: { ...seat, executableId: '10.0.0.7' } },
      { ...base, seat: { ...seat, aliasId: 'gpt-192.168.1.20' } },
    ];
    for (const context of leaks) expect(readCapacityTarget(JSON.stringify(context)), JSON.stringify(context)).toBeNull();
    // 混用拼写：次选字段（execNode / device_id）里的原始 ID 同样参与比对，不因首选字段是本机保留名而漏检
    const mixed = [
      { exec_node: 'local', execNode: 'node-west', seat: { executableId: 'codex', aliasId: 'node-west-model' } },
      { exec_node: 'local', execNode: 'node-west', seat: { executableId: 'NODE-WEST', aliasId: 'gpt-codex' } },
      { execNode: 'local', exec_node: 'node-west', seat: { executableId: 'codex', aliasId: 'node-west-model' } },
      { exec_node: 'local', seat: { executableId: 'codex', aliasId: 'box9-model', deviceId: 'mac-mini-7', device_id: 'box9' } },
      { exec_node: 'local', seat: { executableId: 'mac-mini-7-cli', aliasId: 'gpt-codex', deviceId: 'mac-mini-7', device_id: 'box9' } },
      // 两种拼写互相矛盾（即使化名未含原文）或次选拼写类型不符：无法判断真实节点，只读降级
      { exec_node: 'local', execNode: 'node-west', seat: { executableId: 'codex', aliasId: 'gpt-codex' } },
      { exec_node: 'local', execNode: 42, seat: { executableId: 'codex', aliasId: 'gpt-codex' } },
      { exec_node: 'local', execNode: '', seat: { executableId: 'codex', aliasId: 'gpt-codex' } },
    ];
    for (const context of mixed) {
      expect(readCapacityTarget(JSON.stringify(context)), JSON.stringify(context)).toBeNull();
    }
    // 两种拼写一致时照常解析
    expect(
      readCapacityTarget(JSON.stringify({ exec_node: 'node-west', execNode: 'node-west', seat: { executableId: 'codex', aliasId: 'gpt-codex' } })),
    ).toEqual({ tool: 'codex', alias: 'gpt-codex', execNode: 'node-west', untilMs: null, unknownReset: false });
    // 本机保留名不是设备标识：别名里出现 local 照常解析
    expect(readCapacityTarget(JSON.stringify({ ...base, exec_node: 'local', seat: { ...seat, aliasId: 'local-llm' } }))?.alias).toBe('local-llm');
  });

  it('capacity_exhausted：until_ms 必须是能格式化为有效日期的正安全整数（年份 ≤ 9999），否则降级为 null', () => {
    const seat = { executableId: 'codex', aliasId: 'gpt-codex', deviceId: 'dev-secret-7' };
    const at = (until: unknown) => readCapacityTarget(JSON.stringify({ seat, exec_node: 'local', until_ms: until, unknown_reset: false }));
    const valid = Date.UTC(2026, 11, 16, 12, 0, 0);
    expect(at(valid)?.untilMs).toBe(valid);
    expect(at(Date.UTC(9999, 11, 31, 23, 59, 59))?.untilMs).toBe(Date.UTC(9999, 11, 31, 23, 59, 59));
    const outOfRange = [0, -1, 1.5, 253_402_300_800_000, 8_640_000_000_000_000, 8_640_000_000_000_001, Number.MAX_SAFE_INTEGER, 1e300, '1700000000000', true];
    for (const until of outOfRange) {
      expect(at(until), String(until)).toBeNull();
    }
    // 驼峰写法同样校验
    expect(readCapacityTarget(JSON.stringify({ seat, untilMs: 9e15 }))).toBeNull();
  });
});

describe('trace 检查（kordox-rollout/v1）', () => {
  const header = {
    format: 'kordox-rollout/v1',
    redaction: 1,
    kordox: '0.2.0-public',
    template: { id: 'builtin-standard', sha256: 'a'.repeat(64), builtin: true },
    engine: 'standard',
    drivers: [{ id: 'codex', version: '1.2.0' }],
    modelAliases: ['gpt-codex'],
    createdAt: 0,
  };

  it('只读取头部公开字段与事件行（载荷与其他行只计数）', () => {
    const text = [
      JSON.stringify(header),
      JSON.stringify({ t: 'event', seq: 1, kind: 'run.started', schemaVersion: 1, payload: { secret: 'x' } }),
      JSON.stringify({ t: 'prompt', sha256: 'b'.repeat(64), text: 'hidden' }),
      'not json',
      JSON.stringify({ t: 'event', seq: 2, kind: 'run.finished', schemaVersion: 1, payload: {} }),
    ].join('\n');
    const trace = parseTrace(text);
    expect(trace.header?.template).toEqual({ id: 'builtin-standard', sha256: 'a'.repeat(64), builtin: true });
    expect(trace.header?.drivers).toEqual([{ id: 'codex', version: '1.2.0' }]);
    expect(trace.events).toEqual([
      { seq: 1, kind: 'run.started', schemaVersion: 1 },
      { seq: 2, kind: 'run.finished', schemaVersion: 1 },
    ]);
    expect(trace.otherRows).toBe(1);
    expect(trace.invalidRows).toBe(1);
    expect(JSON.stringify(trace)).not.toContain('hidden');
    expect(JSON.stringify(trace)).not.toContain('secret');
  });

  it('头部不符合 v1 契约时失败即关闭', () => {
    expect(readTraceHeader({ ...header, format: 'other/v2' })).toBeNull();
    expect(readTraceHeader({ ...header, template: { id: 'x', sha256: 'short', builtin: true } })).toBeNull();
    expect(readTraceHeader({ ...header, drivers: [{ id: 'codex' }] })).toBeNull();
  });
});

describe('本地 Eval 报告', () => {
  const metrics = (patch: Partial<EvalMetrics> = {}): EvalMetrics => ({
    engineKnown: true,
    passRate: 0.75,
    completedRuns: 4,
    passedRuns: 3,
    reviewRounds: 6,
    decisions: 2,
    usageEvents: 8,
    inputTokens: 4100,
    outputTokens: 900,
    totalTokens: 5000,
    costMicros: 12000,
    elapsedMs: 48000,
    eventKinds: { 'run.finished': 4 },
    unknownEventKinds: {},
    unknownRowTypes: {},
    newerSchemaEvents: 0,
    ...patch,
  });

  it('A / B 指标与 B − A 差值；缺失侧不可比', () => {
    const report = { reportId: 'latest', comparisonSetVersion: 'set-1', a: metrics(), b: metrics({ passRate: 1, passedRuns: 4, totalTokens: 5600, elapsedMs: null }) };
    expect(isEvalReport(report)).toBe(true);
    const rows = Object.fromEntries(evalRows(report).map((row) => [row.key, row]));
    expect(rows.passRate.a).toBe('75.0%（3/4）');
    expect(rows.passRate.delta).toBe('+25.0 个百分点');
    expect(rows.totalTokens.delta).toBe('+600');
    expect(rows.reviewRounds.delta).toBe('持平');
    expect(rows.elapsed.b).toBe('未上报');
    expect(rows.elapsed.delta).toBeNull();
  });

  it('未识别事件 / 引擎未知如实说明；形状不符的报告被拒绝', () => {
    expect(evalNotes(metrics({ engineKnown: false, unknownEventKinds: { 'x.y': 2 }, newerSchemaEvents: 1 }))).toEqual([
      '引擎未知：指标仅供参考',
      '2 条未识别事件未计入指标',
      '1 条更新版本事件未计入指标',
    ]);
    expect(isEvalReport({ reportId: 'latest', comparisonSetVersion: null, a: { ...metrics(), passRate: 2 }, b: null })).toBe(false);
  });
});
