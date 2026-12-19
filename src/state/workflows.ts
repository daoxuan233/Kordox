/**
 * 编排模板（V1.1 · 开放式自定义编排 · workflow_*）的极简前端状态。
 *
 * 进入口包，因此只保存列表与当前选中的模板 ID：图校验、画布渲染与可视化编辑器都在画布懒加载 chunk 中（FA-13）。
 * - activeWorkflowId 缺省 = 内置黄金模板；被删除或列表中不存在时回落内置模板。
 * - 编排发送只在选中自定义模板时显式携带 workflowId（内置模板省略，与旧版请求完全一致）。
 * - 后端或测试替身未提供 workflow_* 时静默不可用（status = 'idle'），界面不显示模板切换。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import { BUILTIN_WORKFLOW_ID, type WorkflowSaveTemplate, type WorkflowTemplateSpec } from '../ipc/types';

export type WorkflowsStatus = 'idle' | 'loading' | 'ready' | 'error';
export type WorkflowResult = { ok: true; value: WorkflowTemplateSpec } | { ok: false; error: AppError };

export interface WorkflowsStore {
  status: WorkflowsStatus;
  workflows: WorkflowTemplateSpec[];
  activeWorkflowId: string;
  error: AppError | null;
  load(options?: { force?: boolean }): Promise<void>;
  selectWorkflow(id: string): void;
  cloneWorkflow(sourceId: string, name: string): Promise<WorkflowResult>;
  /** 保存模板（含模板级评审多样性 smdp；缺省时后端沿用默认值）。 */
  saveWorkflow(template: WorkflowSaveTemplate): Promise<WorkflowResult>;
  deleteWorkflow(id: string): Promise<AppError | null>;
}

/** 当前后端适配是否提供 workflow_* 命令（测试替身可能未提供）。 */
export function workflowsAvailable(): boolean {
  return typeof (ipc as Partial<typeof ipc>).workflowList === 'function';
}

function isTemplate(value: unknown): value is WorkflowTemplateSpec {
  const t = value as WorkflowTemplateSpec | null;
  return typeof t === 'object' && t !== null && typeof t.id === 'string' && Array.isArray(t.nodes) && Array.isArray(t.edges);
}

async function call<T>(fn: () => Promise<T>): Promise<T> {
  return fn();
}

function upsert(list: readonly WorkflowTemplateSpec[], template: WorkflowTemplateSpec): WorkflowTemplateSpec[] {
  const index = list.findIndex((item) => item.id === template.id);
  return index < 0 ? [...list, template] : list.map((item, i) => (i === index ? template : item));
}

let loading: Promise<void> | null = null;

export const useWorkflowsStore = create<WorkflowsStore>()((set, get) => {
  const mutate = async (fn: () => Promise<WorkflowTemplateSpec>, select: boolean): Promise<WorkflowResult> => {
    try {
      const value = await call(fn);
      if (!isTemplate(value)) throw new Error('编排模板返回了约定之外的形状');
      set((state) => ({
        workflows: upsert(state.workflows, value),
        activeWorkflowId: select ? value.id : state.activeWorkflowId,
      }));
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: toAppError(error) };
    }
  };

  return {
    status: 'idle',
    workflows: [],
    activeWorkflowId: BUILTIN_WORKFLOW_ID,
    error: null,

    load: ({ force = false } = {}) => {
      if (!workflowsAvailable()) return Promise.resolve();
      if (loading && !force) return loading;
      if (!force && get().status === 'ready') return Promise.resolve();
      set({ status: 'loading' });
      const promise = call(() => ipc.workflowList()).then(
        (list) => {
          if (loading !== promise) return;
          const workflows = Array.isArray(list) ? list.filter(isTemplate) : [];
          const active = get().activeWorkflowId;
          set({
            status: 'ready',
            error: null,
            workflows,
            activeWorkflowId: workflows.some((item) => item.id === active) ? active : BUILTIN_WORKFLOW_ID,
          });
        },
        (error: unknown) => {
          if (loading === promise) set({ status: 'error', error: toAppError(error) });
        },
      );
      loading = promise;
      return promise.finally(() => {
        if (loading === promise) loading = null;
      });
    },

    selectWorkflow: (id) => {
      if (id === get().activeWorkflowId) return;
      if (id === BUILTIN_WORKFLOW_ID || get().workflows.some((item) => item.id === id)) set({ activeWorkflowId: id });
    },

    cloneWorkflow: (sourceId, name) => mutate(() => ipc.workflowClone({ sourceId, name }), true),

    saveWorkflow: (template) => mutate(() => ipc.workflowSave({ template }), false),

    deleteWorkflow: async (id) => {
      try {
        await call(() => ipc.workflowDelete({ id }));
        set((state) => ({
          workflows: state.workflows.filter((item) => item.id !== id),
          activeWorkflowId: state.activeWorkflowId === id ? BUILTIN_WORKFLOW_ID : state.activeWorkflowId,
        }));
        return null;
      } catch (error) {
        return toAppError(error);
      }
    },
  };
});

/** 当前选中的模板对象（列表未就绪或已被删除时为 null）。 */
export function selectActiveWorkflow(state: Pick<WorkflowsStore, 'workflows' | 'activeWorkflowId'>): WorkflowTemplateSpec | null {
  return state.workflows.find((item) => item.id === state.activeWorkflowId) ?? null;
}

/** 编排请求中的 workflowId：选中自定义模板时显式携带；内置模板省略（与旧版请求一致）。 */
export function workflowIdForRequest(): string | undefined {
  const { activeWorkflowId, workflows } = useWorkflowsStore.getState();
  if (activeWorkflowId === BUILTIN_WORKFLOW_ID) return undefined;
  return workflows.some((item) => item.id === activeWorkflowId) ? activeWorkflowId : undefined;
}

/** 测试隔离。 */
export function resetWorkflowsStore(): void {
  loading = null;
  useWorkflowsStore.setState({ status: 'idle', workflows: [], activeWorkflowId: BUILTIN_WORKFLOW_ID, error: null });
}
