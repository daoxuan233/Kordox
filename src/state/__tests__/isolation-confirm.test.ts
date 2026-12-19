/**
 * 编排启动的隔离覆写确认（approval/service.rs · IsolationRequest；orchestrator/mod.rs 消费嵌套票据 isolation.confirm）：
 * - 编辑器中选择「直接写入工作区」的自定义模板：启动时附 isolation = { mode: 'direct' }（显式传入的 isolation 不覆盖）。
 * - 服务端以 unsandboxed_write 挑战 → 确认后以冻结副本重发，票据写入 isolation.confirm（不写顶层 confirm），其余字段逐字不变。
 * - 携票重发遇 CONFIRM_DIGEST_MISMATCH → 转已失效，绝不自动发出无票请求；用户点击「重新提交」才以冻结副本不附票发送。
 * - 放置确认与隔离确认串联：放置票据保留在顶层 confirm，隔离票据写入 isolation.confirm。
 * - 与内置流程写入席位确认（WriteSeatRequest，同为 unsandboxed_write 但消费顶层 confirm）区分；仓库 Git 钩子（verify_trust）。
 *
 * 错误夹具逐字段取自真实后端形态：CONFIRMATION_REQUIRED.detail = { reason, tier, summary, digest }（confirm::require）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultReviewConfig,
  type OrchStartReq,
  type WorkflowNode,
  type WorkflowTemplateSpec,
  type WriteScope,
} from '../../ipc/types';
import {
  directWriteFor,
  directWriteWorkflows,
  resetOrchestrationStore,
  useOrchestrationStore,
  writeIsolationFor,
} from '../orchestration';
import { isolationChallenge, withTicket } from '../placementConfirmFlow';
import { orchestrationPreflightRequest } from '../preflight';
import { resetWorkspaceStore, useWorkspaceStore } from '../projects';
import { resetWorkflowsStore, useWorkflowsStore } from '../workflows';
import { resetWriteIsolationStore, useWriteIsolationStore } from '../writeIsolation';

const fake = vi.hoisted(() => ({
  ipc: {
    orchStart: vi.fn(),
    orchGet: vi.fn(),
    aliasesSnapshot: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
  },
}));

vi.mock('../../ipc/client', () => ({
  ipc: fake.ipc,
  captureIpcBackendGuard: () => () => true,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIRECT_SUMMARY = 'Allow direct writes to the project without isolation? The shadow snapshot covers tracked and unignored files only.';
const HOOKS_SUMMARY = 'Allow repository Git hooks to run during execution?';

function required(reason: string, digest: string, summary: string) {
  return { code: 'CONFIRMATION_REQUIRED', message: 'Confirmation required', retryable: false, detail: { reason, tier: 't3', summary, digest } };
}

const MISMATCH_PLAIN = { code: 'CONFIRM_DIGEST_MISMATCH', message: 'Confirmation digest mismatch', retryable: false, detail: null };

function orchRequest(patch: Partial<OrchStartReq> = {}): OrchStartReq {
  return {
    workflowId: 'wf-custom',
    sessionId: 's-1',
    prompt: '按自定义流程修改导出模块',
    refs: ['src/export.rs'],
    mode: 'auto',
    pins: {},
    execution: 'sandbox',
    review: defaultReviewConfig(),
    writeIsolation: 'git_worktree',
    ...patch,
  };
}

function sent(index: number): OrchStartReq {
  return fake.ipc.orchStart.mock.calls[index][0] as OrchStartReq;
}

const flush = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

async function confirmPending(): Promise<void> {
  const state = useOrchestrationStore.getState().placement?.state;
  if (!state) throw new Error('没有挂起的确认');
  await state.confirm();
}

function execNode(writePermission: WriteScope): WorkflowNode {
  return { id: 'exec', label: '执行', kind: 'execute', slot: null, writePermission, promptTemplate: '', binding: null, x: 0, y: 0 };
}

/** 已保存的自定义模板快照（directWriteFor 按它判定是否确实需要写入，与 dag_runtime.rs 一致）：缺省含一个允许修改代码的执行节点。 */
function workflowTemplate(id: string, patch: Partial<WorkflowTemplateSpec> = {}): WorkflowTemplateSpec {
  return {
    id,
    name: id,
    description: '',
    builtin: false,
    dispatcher: { enabled: true, summaryModel: null, effort: null },
    nodes: [execNode('sandbox_write')],
    edges: [],
    gates: [],
    isolation: { execution: 'sandbox', writeIsolation: 'git_worktree' },
    updatedAt: 0,
    ...patch,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  resetWorkspaceStore();
  resetOrchestrationStore();
  resetWorkflowsStore();
  useWorkspaceStore.setState({ activeProjectId: 'p-1', activeSessionId: 's-1' });
  // 直写模板夹具：编辑器登记的直写模板在 store 中都有已保存的快照（含允许修改代码的执行节点）
  useWorkflowsStore.setState({ workflows: [workflowTemplate('wf-custom'), workflowTemplate('wf-direct')] });
  fake.ipc.orchGet.mockRejectedValue({ code: 'NOT_FOUND', message: 'run not found', retryable: false });
  fake.ipc.cliStatus.mockResolvedValue([]);
  fake.ipc.nodeStatus.mockResolvedValue([]);
});

afterEach(() => {
  resetOrchestrationStore();
  resetWorkspaceStore();
  resetWriteIsolationStore();
  resetWorkflowsStore();
});

const DIGEST_C = 'c'.repeat(64);
const PLACEMENT_SUMMARY = 'Placement rule requires confirmation';
const PLACEMENT_EXPIRED = {
  code: 'CONFIRM_DIGEST_MISMATCH',
  message: 'Confirmation digest mismatch',
  retryable: false,
  detail: { reason: 'placement_confirm', diagnostic: 'expired' },
};

describe('放置确认 ↔ 隔离确认串联 · 重提后防卡死（NEW-M01）', () => {
  it('P → I → P 失效 → 重新提交 → P′ → 同一 digest 的 I：可再次确认并最终成功重发', async () => {
    directWriteWorkflows.add('wf-custom');
    fake.ipc.orchStart
      .mockRejectedValueOnce(required('placement_confirm', DIGEST_A, PLACEMENT_SUMMARY)) // 0 首发 → P
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY)) // 1 携 P → I
      .mockRejectedValueOnce(PLACEMENT_EXPIRED) // 2 携 P + I → P 已过期
      .mockRejectedValueOnce(required('placement_confirm', DIGEST_C, PLACEMENT_SUMMARY)) // 3 重新提交 → P′
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY)) // 4 携 P′ → 同一 digest 的 I
      .mockResolvedValueOnce({ runId: 'run-new', turnId: 't-new' }); // 5 携 P′ + I → 成功
    const onSent = vi.fn();
    await useOrchestrationStore.getState().start(orchRequest(), { onSent });
    await confirmPending(); // P
    await confirmPending(); // I（digest B 第一次）
    expect(useOrchestrationStore.getState().placement?.state.phase).toMatchObject({ kind: 'invalidated', expired: true });
    await flush();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(3);

    // 用户显式重新提交：冻结副本不附任何票据
    await useOrchestrationStore.getState().placement?.state.reissue();
    expect(sent(3)).toEqual(sent(0));
    expect(useOrchestrationStore.getState().placement?.state.phase).toMatchObject({
      kind: 'challenge',
      challenge: { gate: { reason: 'placement_confirm', digest: DIGEST_C } },
    });
    await confirmPending(); // P′
    expect(sent(4)).toEqual({ ...sent(0), confirm: { reason: 'placement_confirm', digest: DIGEST_C } });
    const isolation = useOrchestrationStore.getState().placement?.state;
    expect(isolation?.phase).toMatchObject({ kind: 'challenge', challenge: { gate: { digest: DIGEST_B }, scope: 'isolation' } });
    expect(isolation?.busy).toBe(false);

    // 同一 digest 的隔离确认不再被历史记录当成重复点击：确认后携 P′ + I 重发并成功
    await confirmPending();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(6);
    expect(sent(5)).toEqual({
      ...sent(0),
      confirm: { reason: 'placement_confirm', digest: DIGEST_C },
      isolation: { mode: 'direct', confirm: { reason: 'unsandboxed_write', digest: DIGEST_B } },
    });
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith({ runId: 'run-new', turnId: 't-new' }, false));
    expect(useOrchestrationStore.getState().placement).toBeNull();
  });

  it('跨挑战阶段（未重新提交）：I → 新放置确认 P′ → 同一 digest 的 I 同样可再次确认；同一挑战的重复点击仍只发一次', async () => {
    directWriteWorkflows.add('wf-custom');
    fake.ipc.orchStart
      .mockRejectedValueOnce(required('placement_confirm', DIGEST_A, PLACEMENT_SUMMARY))
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY))
      .mockRejectedValueOnce(required('placement_confirm', DIGEST_C, PLACEMENT_SUMMARY))
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY))
      .mockResolvedValueOnce({ runId: 'run-new', turnId: 't-new' });
    await useOrchestrationStore.getState().start(orchRequest());
    await confirmPending(); // P
    await confirmPending(); // I → P′
    await confirmPending(); // P′ → I（同一 digest）
    const state = useOrchestrationStore.getState().placement?.state;
    expect(state?.phase).toMatchObject({ kind: 'challenge', challenge: { gate: { digest: DIGEST_B }, scope: 'isolation' } });
    // 双击：同一发布上的两次确认只发出一次
    await Promise.all([state?.confirm(), state?.confirm()]);
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(5);
    expect(sent(4)).toEqual({
      ...sent(0),
      confirm: { reason: 'placement_confirm', digest: DIGEST_C },
      isolation: { mode: 'direct', confirm: { reason: 'unsandboxed_write', digest: DIGEST_B } },
    });
    expect(useOrchestrationStore.getState().placement).toBeNull();
  });

  it('R3 · M06：P → I → 放置票据失效（P_digest_mismatch）：失效态对照原放置挑战 P 及其原目标列表，而不是刚确认的隔离挑战 I', async () => {
    directWriteWorkflows.add('wf-custom');
    const targets = [
      { ruleId: 'rule-remote', provider: 'openai', executable: 'codex', model: 'gpt-5-codex', deviceId: 'mac-a', local: false, digest: 'd'.repeat(64) },
      { ruleId: 'rule-local', provider: null, executable: 'agy', model: null, deviceId: null, local: true, digest: 'e'.repeat(64) },
    ];
    const placementP = {
      code: 'CONFIRMATION_REQUIRED',
      message: 'Confirmation required',
      retryable: false,
      detail: { reason: 'placement_confirm', tier: 't2', summary: PLACEMENT_SUMMARY, digest: DIGEST_A, targets },
    };
    fake.ipc.orchStart
      .mockRejectedValueOnce(placementP) // 0 首发 → P（附结构化目标）
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY)) // 1 携 P → I
      .mockRejectedValueOnce(PLACEMENT_EXPIRED); // 2 携 P + I → 放置票据已过期
    await useOrchestrationStore.getState().start(orchRequest());
    await confirmPending(); // P
    expect(useOrchestrationStore.getState().placement?.state.phase).toMatchObject({ kind: 'challenge', challenge: { scope: 'isolation' } });
    await confirmPending(); // I

    const phase = useOrchestrationStore.getState().placement?.state.phase;
    if (phase?.kind !== 'invalidated') throw new Error('应进入已失效态');
    expect(phase.expired).toBe(true);
    expect(phase.previous.gate).toEqual({ reason: 'placement_confirm', digest: DIGEST_A });
    expect(phase.previous.scope).toBeUndefined();
    expect(phase.previous.targets).toEqual([
      { executable: 'codex', provider: 'openai', model: 'gpt-5-codex', deviceId: 'mac-a', local: false },
      { executable: 'agy', provider: null, model: null, deviceId: null, local: true },
    ]);
    await flush();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(3);
  });

  it('R3 · M06：P → I → 隔离票据失效（reason = unsandboxed_write）：失效态对照隔离挑战 I；未注明原因且只签发过隔离挑战时同样回落 I', async () => {
    directWriteWorkflows.add('wf-custom');
    const isolationMismatch = { ...MISMATCH_PLAIN, detail: { reason: 'unsandboxed_write' } };
    fake.ipc.orchStart
      .mockRejectedValueOnce(required('placement_confirm', DIGEST_A, PLACEMENT_SUMMARY))
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY))
      .mockRejectedValueOnce(isolationMismatch);
    await useOrchestrationStore.getState().start(orchRequest());
    await confirmPending(); // P
    await confirmPending(); // I
    expect(useOrchestrationStore.getState().placement?.state.phase).toMatchObject({
      kind: 'invalidated',
      previous: { gate: { reason: 'unsandboxed_write', digest: DIGEST_B }, scope: 'isolation' },
    });

    // 只有隔离挑战（无放置确认）：未注明原因的失配回落到刚确认的隔离挑战
    resetOrchestrationStore();
    directWriteWorkflows.add('wf-custom');
    fake.ipc.orchStart.mockReset();
    fake.ipc.orchStart.mockRejectedValueOnce(required('unsandboxed_write', DIGEST_C, DIRECT_SUMMARY)).mockRejectedValueOnce(MISMATCH_PLAIN);
    await useOrchestrationStore.getState().start(orchRequest());
    await confirmPending();
    expect(useOrchestrationStore.getState().placement?.state.phase).toMatchObject({
      kind: 'invalidated',
      previous: { gate: { reason: 'unsandboxed_write', digest: DIGEST_C }, scope: 'isolation' },
    });
  });

  it('R4 · M06：P → I → 真实后端无 detail 的摘要失配（confirm.rs · detail = null / 缺省 / 未知原因）：失效态对照刚确认的隔离挑战 I，不回落 P；带 placement_confirm 原因或结构化 targets 时仍对照 P', async () => {
    const isolationI = { gate: { reason: 'unsandboxed_write', digest: DIGEST_B }, scope: 'isolation' };
    const placementP = { gate: { reason: 'placement_confirm', digest: DIGEST_A } };
    const cases: ReadonlyArray<readonly [string, object, object]> = [
      ['detail = null', MISMATCH_PLAIN, isolationI],
      ['detail 缺省', { code: 'CONFIRM_DIGEST_MISMATCH', message: 'Confirmation digest mismatch', retryable: false }, isolationI],
      ['未知原因', { ...MISMATCH_PLAIN, detail: { diagnostic: 'scope_or_targets_changed' } }, isolationI],
      ['placement_confirm', { ...MISMATCH_PLAIN, detail: { reason: 'placement_confirm', diagnostic: 'scope_or_targets_changed' } }, placementP],
      ['结构化 targets（未注明原因）', { ...MISMATCH_PLAIN, detail: { targets: [] } }, placementP],
    ];
    for (const [label, mismatch, previous] of cases) {
      resetOrchestrationStore();
      directWriteWorkflows.add('wf-custom');
      fake.ipc.orchStart.mockReset();
      fake.ipc.orchStart
        .mockRejectedValueOnce(required('placement_confirm', DIGEST_A, PLACEMENT_SUMMARY)) // 0 首发 → P
        .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY)) // 1 携 P → I
        .mockRejectedValueOnce(mismatch); // 2 携 P + I → 摘要失配
      await useOrchestrationStore.getState().start(orchRequest());
      await confirmPending(); // P
      await confirmPending(); // I
      const phase = useOrchestrationStore.getState().placement?.state.phase;
      expect(phase?.kind, label).toBe('invalidated');
      expect(phase, label).toMatchObject({ expired: false, previous });
      if (phase?.kind === 'invalidated' && previous === placementP) expect(phase.previous.scope, label).toBeUndefined();
      // 绝不自动重发
      await flush();
      expect(fake.ipc.orchStart, label).toHaveBeenCalledTimes(3);
    }
  });
});

describe('编排启动 · 写隔离参数与服务端实际生效值对齐（M07 · DEC-03）', () => {
  it('选用自定义模板且未显式传入写隔离：不再用全局设置覆盖（交由服务端取模板设置）；内置流程沿用全局设置', async () => {
    useWriteIsolationStore.setState({ writeIsolation: 'git_worktree' });
    fake.ipc.orchStart.mockResolvedValue({ runId: 'run-1', turnId: 't-1' });
    await useOrchestrationStore.getState().start(orchRequest({ writeIsolation: undefined }));
    expect(sent(0).workflowId).toBe('wf-custom');
    expect(sent(0).writeIsolation).toBeUndefined();
    expect(sent(0)).not.toHaveProperty('isolation');

    // 内置流程（不带 workflowId）：回落全局写隔离设置
    await useOrchestrationStore.getState().start(orchRequest({ workflowId: undefined, writeIsolation: undefined }));
    expect(sent(1).writeIsolation).toBe('git_worktree');
    // 显式传入时原样保留
    await useOrchestrationStore.getState().start(orchRequest({ writeIsolation: 'write_lock' }));
    expect(sent(2).writeIsolation).toBe('write_lock');
  });

  it('直写模板：需要写入时附 isolation.mode = direct 且写隔离为 write_lock；仅规划绝不附 isolation.mode = direct', async () => {
    useWriteIsolationStore.setState({ writeIsolation: 'git_worktree' });
    directWriteWorkflows.add('wf-custom');
    fake.ipc.orchStart.mockResolvedValue({ runId: 'run-1', turnId: 't-1' });
    await useOrchestrationStore.getState().start(orchRequest({ writeIsolation: undefined }));
    expect(sent(0).isolation).toEqual({ mode: 'direct' });
    expect(sent(0).writeIsolation).toBe('write_lock');

    await useOrchestrationStore.getState().start(orchRequest({ writeIsolation: undefined, execution: 'plan_only' }));
    expect(sent(1)).not.toHaveProperty('isolation');
    expect(sent(1).writeIsolation).toBeUndefined();
  });

  it('预检与启动共用同一判定：directWriteFor / writeIsolationFor', () => {
    useWriteIsolationStore.setState({ writeIsolation: 'git_worktree' });
    directWriteWorkflows.add('wf-direct');
    expect(directWriteFor('wf-direct', 'sandbox')).toBe(true);
    expect(directWriteFor('wf-direct', 'plan_only')).toBe(false);
    expect(directWriteFor('wf-other', 'sandbox')).toBe(false);
    expect(directWriteFor(undefined, 'sandbox')).toBe(false);
    expect(writeIsolationFor('wf-direct', 'sandbox')).toBe('write_lock');
    expect(writeIsolationFor('wf-direct', 'plan_only')).toBeUndefined();
    expect(writeIsolationFor('wf-other', 'sandbox')).toBeUndefined();
    expect(writeIsolationFor(undefined, 'sandbox')).toBe('git_worktree');
  });

  it('R3 · M07：已登记直写的模板按已保存的模板快照判定——节点全改只读 / 模板仅规划 / 快照缺失：不按直写启动（不附 isolation.mode = direct），预检不带 write_lock', async () => {
    useWriteIsolationStore.setState({ writeIsolation: 'git_worktree' });
    directWriteWorkflows.add('wf-custom');
    fake.ipc.orchStart.mockResolvedValue({ runId: 'run-1', turnId: 't-1' });
    // 基线：快照含允许修改代码的执行节点 → 直写
    expect(directWriteFor('wf-custom', 'sandbox')).toBe(true);
    expect(writeIsolationFor('wf-custom', 'sandbox')).toBe('write_lock');

    const variants: ReadonlyArray<readonly [string, WorkflowTemplateSpec[]]> = [
      ['执行节点全部改回只读', [workflowTemplate('wf-custom', { nodes: [execNode('read_only'), { ...execNode('read_only'), id: 'review', kind: 'review' }] })]],
      ['模板自身为仅规划', [workflowTemplate('wf-custom', { isolation: { execution: 'plan_only', writeIsolation: 'write_lock' } })]],
      ['模板快照缺失', []],
    ];
    for (const [label, workflows] of variants) {
      useWorkflowsStore.setState({ workflows });
      expect(directWriteFor('wf-custom', 'sandbox'), label).toBe(false);
      // 自定义模板：不按直写时省略写隔离，交由服务端按模板配置执行
      expect(writeIsolationFor('wf-custom', 'sandbox'), label).toBeUndefined();
      expect(orchestrationPreflightRequest('p-1', 'sandbox', writeIsolationFor('wf-custom', 'sandbox'), 'wf-custom'), label).toEqual({
        projectId: 'p-1',
        executionMode: 'sandbox',
        writeIsolation: null,
        workflowId: 'wf-custom',
      });
      const index = fake.ipc.orchStart.mock.calls.length;
      await useOrchestrationStore.getState().start(orchRequest({ writeIsolation: undefined }));
      expect(sent(index), label).not.toHaveProperty('isolation');
      expect(sent(index).writeIsolation, label).toBeUndefined();
    }
    expect(directWriteWorkflows.has('wf-custom')).toBe(true);
  });
});

describe('编排启动 · 直接写入工作区（isolation.mode = direct）', () => {
  it('编辑器选择直写的自定义模板启动时附 isolation.mode = direct；未选择 / 显式传入时不改动', async () => {
    fake.ipc.orchStart.mockResolvedValue({ runId: 'run-1', turnId: 't-1' });
    await useOrchestrationStore.getState().start(orchRequest());
    expect(sent(0)).not.toHaveProperty('isolation');

    directWriteWorkflows.add('wf-custom');
    await useOrchestrationStore.getState().start(orchRequest());
    expect(sent(1)).toEqual({ ...orchRequest(), isolation: { mode: 'direct' } });

    await useOrchestrationStore.getState().start(orchRequest({ isolation: { mode: 'worktree' } }));
    expect(sent(2).isolation).toEqual({ mode: 'worktree' });

    // 重置编排状态时一并清除（本次打开应用期间有效）
    resetOrchestrationStore();
    expect(directWriteWorkflows.has('wf-custom')).toBe(false);
  });

  it('unsandboxed_write 挑战经确认后重发：票据写入 isolation.confirm，不写顶层 confirm，其余字段逐字不变', async () => {
    directWriteWorkflows.add('wf-custom');
    fake.ipc.orchStart
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_A, DIRECT_SUMMARY))
      .mockResolvedValueOnce({ runId: 'run-new', turnId: 't-new' });
    const onSent = vi.fn();
    const req = orchRequest();
    const started = await useOrchestrationStore.getState().start(req, { onSent });
    expect(started).toBeNull();
    const phase = useOrchestrationStore.getState().placement?.state.phase;
    expect(phase).toMatchObject({ kind: 'challenge', challenge: { gate: { reason: 'unsandboxed_write', digest: DIGEST_A }, scope: 'isolation' } });

    // 冻结后改原请求不影响重发体
    req.prompt = '改过的提示词';
    req.refs.push('src/other.rs');

    await confirmPending();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(2);
    const first = sent(0);
    const resend = sent(1);
    expect(first).toEqual({ ...orchRequest(), isolation: { mode: 'direct' } });
    expect(resend).toEqual({ ...orchRequest(), isolation: { mode: 'direct', confirm: { reason: 'unsandboxed_write', digest: DIGEST_A } } });
    expect(resend).not.toHaveProperty('confirm');
    expect(Object.keys(resend).sort()).toEqual(Object.keys(first).sort());
    await vi.waitFor(() => expect(onSent).toHaveBeenCalledWith({ runId: 'run-new', turnId: 't-new' }, false));
    expect(useOrchestrationStore.getState().placement).toBeNull();
  });

  it('携票重发遇 CONFIRM_DIGEST_MISMATCH：转已失效、不自动重发；重新提交以冻结副本不附票发送 → 新挑战 → 附新票重发', async () => {
    directWriteWorkflows.add('wf-custom');
    fake.ipc.orchStart
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_A, DIRECT_SUMMARY))
      .mockRejectedValueOnce(MISMATCH_PLAIN)
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY))
      .mockResolvedValueOnce({ runId: 'run-new', turnId: 't-new' });
    await useOrchestrationStore.getState().start(orchRequest());
    await confirmPending();
    expect(useOrchestrationStore.getState().placement?.state.phase).toMatchObject({ kind: 'invalidated', expired: false });
    await flush();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(2);

    await useOrchestrationStore.getState().placement?.state.reissue();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(3);
    expect(sent(2)).toEqual(sent(0));
    expect(sent(2).isolation).toEqual({ mode: 'direct' });

    await confirmPending();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(4);
    expect(sent(3)).toEqual({ ...sent(0), isolation: { mode: 'direct', confirm: { reason: 'unsandboxed_write', digest: DIGEST_B } } });
    expect(sent(3)).not.toHaveProperty('confirm');
  });

  it('放置确认与隔离确认串联：放置票据保留在顶层 confirm，隔离票据写入 isolation.confirm', async () => {
    directWriteWorkflows.add('wf-custom');
    fake.ipc.orchStart
      .mockRejectedValueOnce(required('placement_confirm', DIGEST_A, 'Placement rule requires confirmation'))
      .mockRejectedValueOnce(required('unsandboxed_write', DIGEST_B, DIRECT_SUMMARY))
      .mockResolvedValueOnce({ runId: 'run-new', turnId: 't-new' });
    await useOrchestrationStore.getState().start(orchRequest());
    await confirmPending();
    expect(sent(1)).toEqual({ ...sent(0), confirm: { reason: 'placement_confirm', digest: DIGEST_A } });
    expect(useOrchestrationStore.getState().placement?.state.phase).toMatchObject({
      kind: 'challenge',
      challenge: { gate: { reason: 'unsandboxed_write', digest: DIGEST_B }, scope: 'isolation' },
    });
    await flush();
    expect(fake.ipc.orchStart).toHaveBeenCalledTimes(2);

    await confirmPending();
    expect(sent(2)).toEqual({
      ...sent(0),
      confirm: { reason: 'placement_confirm', digest: DIGEST_A },
      isolation: { mode: 'direct', confirm: { reason: 'unsandboxed_write', digest: DIGEST_B } },
    });
  });
});

describe('隔离确认的识别与票据位置', () => {
  it('与内置流程的写入席位确认区分：无自定义模板且摘要不是直接写入时不接管', () => {
    const builtin = { sessionId: 's-1', isolation: { mode: 'direct' } };
    const seat = required('unsandboxed_write', DIGEST_A, 'Writer seat requires confirmation');
    expect(isolationChallenge(seat, builtin)).toBeNull();
    expect(isolationChallenge(required('unsandboxed_write', DIGEST_A, DIRECT_SUMMARY), builtin)).toMatchObject({ scope: 'isolation' });
    expect(isolationChallenge(seat, { ...builtin, workflowId: 'wf-custom' })).toMatchObject({ scope: 'isolation' });
    // 没有直写 / 钩子请求时不接管
    expect(isolationChallenge(required('unsandboxed_write', DIGEST_A, DIRECT_SUMMARY), { sessionId: 's-1' })).toBeNull();
  });

  it('仓库 Git 钩子（verify_trust）：只认钩子摘要，票据同样写入 isolation.confirm', () => {
    const request = { sessionId: 's-1', isolation: { mode: 'worktree' as const, allowRepoHooks: true } };
    expect(isolationChallenge(required('verify_trust', DIGEST_A, 'Trust verify profile'), request)).toBeNull();
    const challenge = isolationChallenge(required('verify_trust', DIGEST_A, HOOKS_SUMMARY), request);
    expect(challenge).toMatchObject({ gate: { reason: 'verify_trust', digest: DIGEST_A }, scope: 'isolation' });
    if (!challenge) throw new Error('应识别为隔离确认');
    expect(withTicket(request, challenge)).toEqual({
      sessionId: 's-1',
      isolation: { mode: 'worktree', allowRepoHooks: true, confirm: { reason: 'verify_trust', digest: DIGEST_A } },
    });
  });
});
