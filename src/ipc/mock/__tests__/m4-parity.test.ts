import { afterEach, expect, it } from 'vitest';
import type { EventEnvelope, OrchestrationRunView } from '../../types';
import { createMockBackend, type MockBackend } from '../index';

let mock: MockBackend | undefined;
function fixture(stage: string): MockBackend {
  mock = createMockBackend({ search: `?stage=${stage}&drawer=audit`, latencyScale: 0 });
  return mock;
}
afterEach(() => mock?.dispose());

it.each(['orch-planning', 'canvas-live'])(
  'interrupts only subordinate spans in %s and audits both interrupt scopes',
  async (stage) => {
    const backend = fixture(stage);
    const run = [...backend.state.orchestrationRuns.values()][0];
    const original = await backend.invoke('orch_get', { runId: run.id });
    const events: EventEnvelope<OrchestrationRunView>[] = [];
    await backend.listen('orch:run', (event) =>
      events.push(event as EventEnvelope<OrchestrationRunView>),
    );
    await backend.invoke('orch_interrupt', { runId: run.id, scope: 'subordinates_only' });
    const paused = await backend.invoke('orch_get', { runId: run.id });
    expect(paused).toMatchObject({
      state: 'awaiting_decision',
      resumeState: original.state,
      rev: original.rev + 1,
    });
    expect(paused.decisions[0].kind).toBe('step_failure');
    expect(paused.decisions[0].options.map(({ choice }) => choice)).toEqual([
      'retry_step',
      'replan',
      'stop',
    ]);
    expect(paused.steps.filter(({ role }) => role === 'claude')).toEqual(
      original.steps.filter(({ role }) => role === 'claude'),
    );
    expect(
      paused.steps.some(
        ({ role, state }) => (role === 'gemini' || role === 'codex') && state === 'cancelled',
      ),
    ).toBe(true);
    await expect(
      backend.invoke('orch_interrupt', { runId: run.id, scope: 'subordinates_only' }),
    ).rejects.toMatchObject({ code: 'RUN_NOT_ACTIVE' });
    await backend.invoke('orch_interrupt', { runId: run.id, scope: 'whole_run' });
    expect(events.map(({ data }) => data.state)).toEqual(['awaiting_decision', 'cancelled']);
    expect(
      (await backend.invoke('project_write_lock_status', { projectId: run.projectId })).activeRunId,
    ).toBeNull();
    const log = await backend.invoke('audit_logs_query', {
      runId: run.id,
      projectId: run.projectId,
      actor: 'user',
    });
    expect(log.items.map(({ action }) => action)).toEqual([
      'interrupt_whole_run',
      'interrupt_subordinates',
    ]);
  },
);

it('seeds a guarded run and worktree, pages scoped audit history, and issues a deterministic export receipt', async () => {
  const backend = fixture('m4-guard');
  expect((await backend.invoke('app_info', undefined)).version).toBe('1.0.0');
  expect(backend.devHints?.drawer).toBe('audit');
  const [finished, guarded] = [...backend.state.orchestrationRuns.values()];
  expect(guarded).toMatchObject({
    state: 'awaiting_decision',
    decisions: [{ kind: 'step_failure', context: expect.stringContaining('D16') }],
  });
  expect(guarded.taskCards[0].outputs).toHaveLength(1);
  const scope = { projectId: guarded.projectId, limit: 20 };
  const first = await backend.invoke('audit_logs_query', scope);
  const second = await backend.invoke('audit_logs_query', { ...scope, offset: 20 });
  expect([first.total, first.items.length, second.total, second.items.length]).toEqual([
    23, 20, 23, 3,
  ]);
  expect(first.items.some(({ id }) => second.items.some((item) => item.id === id))).toBe(false);
  const guard = await backend.invoke('audit_logs_query', {
    runId: guarded.id,
    actor: 'guard',
    action: 'interrupt_guard_triggered',
  });
  expect(guard.total).toBe(1);
  expect(
    (await backend.invoke('audit_logs_query', { subjectId: guard.items[0].subjectId! })).items,
  ).toEqual(guard.items);
  expect((await backend.invoke('audit_logs_query', { projectId: 'unrelated' })).total).toBe(0);
  const target = { runId: guarded.id, outputPath: 'D:\\mock-replays\\guard.zip' };
  const receipt = await backend.invoke('orch_export_bundle', target);
  expect(receipt).toEqual({
    outputPath: target.outputPath,
    filesCount: 6,
    bytes: 4096,
    manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(await backend.invoke('orch_export_bundle', target)).toEqual(receipt);
  expect(
    (await backend.invoke('audit_logs_query', { runId: guarded.id, action: 'orch_export_bundle' }))
      .total,
  ).toBe(2);
  expect(
    await backend.invoke('project_worktree_list', { projectId: finished.projectId }),
  ).toMatchObject([
    { runId: finished.id, runState: 'completed', discardedAt: null },
    { runId: guarded.id, runState: 'awaiting_decision', discardedAt: null },
  ]);
});

it('requires confirmation for mock merges and discard, and records merge receipts in scoped audit history', async () => {
  const backend = fixture('m4-guard');
  const [finished] = [...backend.state.orchestrationRuns.values()];
  const [tree] = await backend.invoke('project_worktree_list', { projectId: finished.projectId });
  const sandbox = {
    runId: finished.id,
    taskCardId: finished.taskCards[0].id,
    attempt: 1,
    targetWorktreeId: tree.id,
  };
  const taskId = backend.state.isoRefs[0].remoteTaskId!;
  await expect(
    backend.invoke('sandbox_merge_outputs', { ...sandbox, confirmed: false }),
  ).rejects.toMatchObject({ code: 'BRIDGE_CONFIRM_REQUIRED' });
  await expect(
    backend.invoke('bridge_task_merge', { taskId, confirmed: false }),
  ).rejects.toMatchObject({ code: 'BRIDGE_CONFIRM_REQUIRED' });
  await expect(
    backend.invoke('project_worktree_discard', { worktreeId: tree.id, confirmed: false }),
  ).rejects.toMatchObject({ code: 'BRIDGE_CONFIRM_REQUIRED' });
  expect(
    await backend.invoke('sandbox_merge_outputs', { ...sandbox, confirmed: true }),
  ).toMatchObject({
    targetPath: tree.path,
    mergedFiles: [finished.taskCards[0].outputs[0].relPath],
    commitSha: null,
  });
  expect(await backend.invoke('bridge_task_merge', { taskId, confirmed: true })).toMatchObject({
    taskId,
    state: 'done',
  });
  await backend.invoke('project_worktree_discard', { worktreeId: tree.id, confirmed: true });
  expect(
    (await backend.invoke('project_worktree_list', { projectId: finished.projectId }))[0]
      .discardedAt,
  ).not.toBeNull();
  const audit = await backend.invoke('audit_logs_query', {
    runId: finished.id,
    projectId: finished.projectId,
    limit: 1,
  });
  expect(audit.items[0].action).toBe('sandbox_merge_outputs');
  expect((await backend.invoke('audit_logs_query', { subjectId: taskId })).items[0].action).toBe(
    'bridge_task_merge',
  );
});
