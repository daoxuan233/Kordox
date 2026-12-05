/**
 * V1.1 · 编排模板 store（src/state/workflows.ts）单测：workflow_list / clone / save / delete 与当前选中流程切换，
 * 以及编排请求中 workflowId 的携带规则（自定义模板显式携带，内置模板省略）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（内存模拟，不引用开发态 mock 目录，G0）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_WORKFLOW_ID, type WorkflowTemplateSpec } from '../../ipc/types';
import {
  resetWorkflowsStore,
  selectActiveWorkflow,
  useWorkflowsStore,
  workflowIdForRequest,
  workflowsAvailable,
} from '../workflows';

const fake = vi.hoisted(() => {
  const db = new Map<string, unknown>();
  let serial = 0;
  const reject = (code: string, message: string) => Promise.reject({ code, message, retryable: false });
  const ipc = {
    workflowList: vi.fn(),
    workflowGet: vi.fn(),
    workflowSave: vi.fn(),
    workflowClone: vi.fn(),
    workflowDelete: vi.fn(),
  };
  /** 内存后端（restoreMocks 会在每个用例前清空实现，因此在 beforeEach 中重新安装）。 */
  const install = (): void => {
    db.clear();
    serial = 0;
    ipc.workflowList.mockImplementation(async () => [...db.values()]);
    ipc.workflowGet.mockImplementation(async ({ id }: { id: string }) =>
      db.get(id) ?? reject('NOT_FOUND', 'Workflow template was not found'));
    ipc.workflowSave.mockImplementation(async ({ template }: { template: { id: string; builtin: boolean; name: string } }) => {
      if (template.builtin || template.id === 'builtin-layout-design') {
        return reject('INVALID_ARGUMENT', 'Built-in workflow templates are immutable.');
      }
      if (template.name.trim() === '') return reject('INVALID_ARGUMENT', 'A workflow requires a valid ID and a nonempty name');
      const saved = { ...template, updatedAt: 1000 + serial };
      db.set(template.id, saved);
      return saved;
    });
    ipc.workflowClone.mockImplementation(async ({ sourceId, name }: { sourceId: string; name: string }) => {
      const source = db.get(sourceId) as Record<string, unknown> | undefined;
      if (!source) return reject('NOT_FOUND', 'Workflow template was not found');
      serial += 1;
      const copy = { ...source, id: `wf-clone-${serial}`, name: name.trim(), builtin: false, updatedAt: 2000 + serial };
      db.set(copy.id, copy);
      return copy;
    });
    ipc.workflowDelete.mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'builtin-layout-design') return reject('INVALID_ARGUMENT', 'Built-in workflow templates are immutable.');
      if (!db.delete(id)) return reject('NOT_FOUND', 'Workflow template was not found');
      return undefined;
    });
  };
  return { db, ipc, install };
});

vi.mock('../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

function template(id: string, name: string, builtin = false): WorkflowTemplateSpec {
  return {
    id,
    name,
    description: '',
    builtin,
    dispatcher: { enabled: true, summaryModel: null, effort: null },
    nodes: [
      { id: 'design', label: '架构设计', kind: 'proposal', roleSlot: 'lead', writePermission: 'read_only', promptTemplate: '设计',
        binding: null, x: 0, y: 0 },
      { id: 'report', label: '汇总输出', kind: 'summarize', roleSlot: 'controller', writePermission: 'read_only',
        promptTemplate: '汇总', binding: null, x: 0, y: 150 },
    ],
    edges: [{ id: 'design-report', from: 'design', to: 'report', condition: null, label: null }],
    gates: [],
    isolation: { execution: 'sandbox', writeIsolation: 'write_lock' },
    updatedAt: 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.install();
  fake.db.set(BUILTIN_WORKFLOW_ID, template(BUILTIN_WORKFLOW_ID, 'Layout Design', true));
  resetWorkflowsStore();
});

afterEach(() => {
  resetWorkflowsStore();
});

describe('workflows store', () => {
  it('缺省选中内置官方流程；load = workflow_list，并发调用只请求一次', async () => {
    expect(workflowsAvailable()).toBe(true);
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe(BUILTIN_WORKFLOW_ID);
    expect(useWorkflowsStore.getState().status).toBe('idle');
    await Promise.all([useWorkflowsStore.getState().load(), useWorkflowsStore.getState().load()]);
    expect(fake.ipc.workflowList).toHaveBeenCalledTimes(1);
    const state = useWorkflowsStore.getState();
    expect(state.status).toBe('ready');
    expect(state.workflows.map((item) => item.id)).toEqual([BUILTIN_WORKFLOW_ID]);
    expect(selectActiveWorkflow(state)?.builtin).toBe(true);
    // 已就绪时不重复请求，force 才刷新
    await useWorkflowsStore.getState().load();
    expect(fake.ipc.workflowList).toHaveBeenCalledTimes(1);
    await useWorkflowsStore.getState().load({ force: true });
    expect(fake.ipc.workflowList).toHaveBeenCalledTimes(2);
  });

  it('workflow_clone：复制官方流程后自动选中副本；编排请求显式携带 workflowId', async () => {
    await useWorkflowsStore.getState().load();
    expect(workflowIdForRequest()).toBeUndefined();
    const result = await useWorkflowsStore.getState().cloneWorkflow(BUILTIN_WORKFLOW_ID, '  我的评审流程  ');
    expect(result.ok).toBe(true);
    expect(fake.ipc.workflowClone).toHaveBeenCalledWith({ sourceId: BUILTIN_WORKFLOW_ID, name: '  我的评审流程  ' });
    const state = useWorkflowsStore.getState();
    expect(state.activeWorkflowId).toBe('wf-clone-1');
    expect(selectActiveWorkflow(state)).toMatchObject({ id: 'wf-clone-1', name: '我的评审流程', builtin: false });
    expect(workflowIdForRequest()).toBe('wf-clone-1');

    const missing = await useWorkflowsStore.getState().cloneWorkflow('nope', 'x');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe('NOT_FOUND');
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe('wf-clone-1');
  });

  it('workflow_save：保存新建流程（不自动切换）与更新已有流程；内置模板保存被后端拒绝', async () => {
    await useWorkflowsStore.getState().load();
    const created = await useWorkflowsStore.getState().saveWorkflow(template('wf-pipeline', '三节点流水线'));
    expect(created.ok).toBe(true);
    expect(fake.ipc.workflowSave).toHaveBeenCalledWith({ template: template('wf-pipeline', '三节点流水线') });
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe(BUILTIN_WORKFLOW_ID);
    expect(useWorkflowsStore.getState().workflows.map((item) => item.id)).toEqual([BUILTIN_WORKFLOW_ID, 'wf-pipeline']);

    const renamed = await useWorkflowsStore.getState().saveWorkflow({ ...template('wf-pipeline', '改名后的流水线') });
    expect(renamed.ok).toBe(true);
    expect(useWorkflowsStore.getState().workflows.filter((item) => item.id === 'wf-pipeline').map((item) => item.name)).toEqual([
      '改名后的流水线',
    ]);

    const builtin = await useWorkflowsStore.getState().saveWorkflow(template(BUILTIN_WORKFLOW_ID, 'Layout Design', true));
    expect(builtin.ok).toBe(false);
    if (!builtin.ok) expect(builtin.error.code).toBe('INVALID_ARGUMENT');
  });

  it('selectWorkflow：只能切换到列表中存在的流程；workflow_delete 删除当前流程后回落官方流程', async () => {
    fake.db.set('wf-a', template('wf-a', '流程 A'));
    fake.db.set('wf-b', template('wf-b', '流程 B'));
    await useWorkflowsStore.getState().load();
    useWorkflowsStore.getState().selectWorkflow('unknown');
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe(BUILTIN_WORKFLOW_ID);
    useWorkflowsStore.getState().selectWorkflow('wf-b');
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe('wf-b');
    expect(workflowIdForRequest()).toBe('wf-b');

    expect(await useWorkflowsStore.getState().deleteWorkflow('wf-a')).toBeNull();
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe('wf-b');
    expect(await useWorkflowsStore.getState().deleteWorkflow('wf-b')).toBeNull();
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe(BUILTIN_WORKFLOW_ID);
    expect(useWorkflowsStore.getState().workflows.map((item) => item.id)).toEqual([BUILTIN_WORKFLOW_ID]);
    expect(workflowIdForRequest()).toBeUndefined();

    const protectedDelete = await useWorkflowsStore.getState().deleteWorkflow(BUILTIN_WORKFLOW_ID);
    expect(protectedDelete?.code).toBe('INVALID_ARGUMENT');
    expect(useWorkflowsStore.getState().workflows.map((item) => item.id)).toEqual([BUILTIN_WORKFLOW_ID]);
  });

  it('重新加载时选中的流程已不存在 → 回落官方流程；读取失败 → status = error', async () => {
    fake.db.set('wf-a', template('wf-a', '流程 A'));
    await useWorkflowsStore.getState().load();
    useWorkflowsStore.getState().selectWorkflow('wf-a');
    fake.db.delete('wf-a');
    await useWorkflowsStore.getState().load({ force: true });
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe(BUILTIN_WORKFLOW_ID);

    fake.ipc.workflowList.mockImplementationOnce(() => Promise.reject({ code: 'DB_ERROR', message: 'locked', retryable: true }));
    await useWorkflowsStore.getState().load({ force: true });
    expect(useWorkflowsStore.getState().status).toBe('error');
    expect(useWorkflowsStore.getState().error?.code).toBe('DB_ERROR');
  });
});
