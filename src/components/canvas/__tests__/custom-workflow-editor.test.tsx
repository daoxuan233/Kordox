/**
 * V1.1 · 开放式自定义编排：画布模板工具栏、自定义拓扑与可视化编辑器测试。
 *
 * 覆盖：
 * - 从官方协作流程「复制定制」（官方流程只读 → 一键复制为我的流程后编辑；内联命名 → workflow_clone → 进入编辑态，
 *   编辑器按需加载）；
 * - 「新建空白流程」（3 节点草稿经 workflow_save 落库）→ 增加并行分支、增删节点与连线、条件连线约束、孤立节点校验 → 保存；
 * - 节点属性：写入权限切到「允许在隔离沙箱修改代码」显示安全护栏说明；绑定用户接入的自定义 CLI / 设备 / 模型；
 *   审阅门禁最大退回轮数 0（不限）–5 保护；保存后 workflow_save 的模板完整反映编辑结果；
 *   （耗尽策略 / 风险确认 / 旧版 continue 迁移的细节见 review-gate-config.test.tsx）
 * - 运行态：run 携带自定义 workflowTemplate 时按 step.workflowNodeId 点亮节点、活跃连线流光，回放时静止；
 * - 源码约束：新增文件零颜色字面量、编辑器只经 React.lazy 动态加载。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（内存模拟，不引用开发态 mock 目录，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { lazy } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUiExtensionsForTest, registerUiExtension, type UiExtension } from '../../../kernel/extensions';
import type { SlotExtensionProps, WorkflowDrawerSectionContext } from '../../../kernel/slotContexts';
import { resetKernelModulesStore, useKernelModulesStore } from '../../../state/kernelModules';
import {
  BUILTIN_WORKFLOW_ID,
  defaultReviewConfig,
  type CustomDriver,
  type NodeStatus,
  type OrchestrationRunView,
  type StepView,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowTemplateSpec,
} from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { resetCustomDriversStore } from '../../../state/customDrivers';
import { directWriteWorkflows, resetOrchestrationStore, useOrchestrationStore } from '../../../state/orchestration';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { resetReviewStore } from '../../../state/review';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { resetWorkflowsStore, useWorkflowsStore } from '../../../state/workflows';
import { resetOrchComposerStore } from '../../composer/orchComposerStore';
import { resetCanvasStore } from '../canvasStore';
import { TopologyCanvas } from '../TopologyCanvas';

const fake = vi.hoisted(() => ({
  db: new Map<string, unknown>(),
  serial: { value: 0 },
  ipc: {
    workflowList: vi.fn(),
    workflowSave: vi.fn(),
    workflowClone: vi.fn(),
    workflowDelete: vi.fn(),
    driverList: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    settingsUpdate: vi.fn(),
    verifyProfileGet: vi.fn(),
    exeCapsList: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

/* ───────────────────────── 夹具 ───────────────────────── */

const T = Date.UTC(2026, 11, 2, 3, 0, 0);
const SESSION_ID = 's-1';
const LAZY = { timeout: 5000 } as const;

function node(id: string, label: string, kind: WorkflowNode['kind'], y: number, patch: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id,
    label,
    kind,
    slot: null,
    writePermission: kind === 'execute' ? 'sandbox_write' : 'read_only',
    promptTemplate: `${label}的职责`,
    binding: null,
    x: patch.x ?? 0,
    y,
    ...patch,
  };
}

function edge(from: string, to: string, condition: WorkflowEdge['condition'] = null): WorkflowEdge {
  return { id: `${from}-${to}`, from, to, condition, label: null };
}

function template(id: string, name: string, nodes: WorkflowNode[], edges: WorkflowEdge[], builtin = false): WorkflowTemplateSpec {
  return {
    id,
    name,
    description: '',
    builtin,
    dispatcher: { enabled: true, summaryModel: null, effort: null },
    nodes,
    edges,
    gates: [],
    isolation: { execution: 'sandbox', writeIsolation: 'write_lock' },
    updatedAt: 0,
  };
}

/** 官方流程（只读）：画布仍渲染 6 节点黄金画板，这里只需要模板元数据。 */
const OFFICIAL = template(
  BUILTIN_WORKFLOW_ID,
  'Layout Design',
  [node('dispatcher', 'Dispatcher', 'triage', 0, { x: 380 }), node('summarize', 'Summarize', 'summarize', 150, { x: 380 })],
  [edge('dispatcher', 'summarize')],
  true,
);

/** 自建流水线：方案设计 → 交叉审阅 → 最终汇报。 */
const PIPELINE = template(
  'wf-pipe',
  '评审流水线',
  [node('design', '方案设计', 'proposal', 0), node('check', '交叉审阅', 'review', 150), node('report', '最终汇报', 'summarize', 300)],
  [edge('design', 'check'), edge('check', 'report', 'on_approve')],
);

const CUSTOM_DRIVER = {
  spec: { id: 'aider-custom', displayName: 'Aider' },
  enabled: true,
  createdAt: T,
  updatedAt: T,
} as unknown as CustomDriver;

const LOCAL_NODE: NodeStatus = {
  id: 'dev-box',
  display: 'Dev Box',
  runner: 'local',
  enabled: true,
  online: true,
  agents: ['agy', 'codex', 'aider-custom'],
  providers: ['google', 'openai'],
  runningSpans: 0,
  lastProbeAt: T,
  detail: null,
};

function installBackend(): void {
  fake.db.clear();
  fake.serial.value = 0;
  fake.ipc.workflowList.mockImplementation(async () => [...fake.db.values()]);
  fake.ipc.workflowSave.mockImplementation(async ({ template: next }: { template: WorkflowTemplateSpec }) => {
    const saved = { ...next, updatedAt: T };
    fake.db.set(saved.id, saved);
    return saved;
  });
  fake.ipc.workflowClone.mockImplementation(async ({ sourceId, name }: { sourceId: string; name: string }) => {
    const source = fake.db.get(sourceId) as WorkflowTemplateSpec | undefined;
    if (!source) throw { code: 'NOT_FOUND', message: 'Workflow template was not found', retryable: false };
    fake.serial.value += 1;
    const copy: WorkflowTemplateSpec = { ...source, id: `wf-clone-${fake.serial.value}`, name: name.trim(), builtin: false, updatedAt: T };
    fake.db.set(copy.id, copy);
    return copy;
  });
  fake.ipc.workflowDelete.mockImplementation(async ({ id }: { id: string }) => {
    fake.db.delete(id);
  });
  fake.ipc.driverList.mockImplementation(async () => [CUSTOM_DRIVER]);
}

function seedWorkflows(list: WorkflowTemplateSpec[], activeWorkflowId = BUILTIN_WORKFLOW_ID): void {
  for (const item of list) fake.db.set(item.id, item);
  useWorkflowsStore.setState({ status: 'ready', workflows: list, activeWorkflowId, error: null });
}

function lastSaved(): WorkflowTemplateSpec {
  const calls = fake.ipc.workflowSave.mock.calls;
  return (calls[calls.length - 1][0] as { template: WorkflowTemplateSpec }).template;
}

function toolbar(): HTMLElement {
  return screen.getByRole('toolbar', { name: '编排模板' });
}

async function openEditor(): Promise<HTMLElement> {
  return screen.findByRole('region', { name: '编辑流程' }, LAZY);
}

function select(scope: HTMLElement, name: string, value: string): void {
  fireEvent.change(within(scope).getByRole('combobox', { name }), { target: { value } });
}

function connect(editor: HTMLElement, from: string, to: string, condition = 'always'): void {
  select(editor, '上游节点', from);
  select(editor, '下游节点', to);
  select(editor, '流转条件', condition);
  fireEvent.click(within(editor).getByRole('button', { name: '添加连线' }));
}

function edgeItems(editor: HTMLElement): string[] {
  const list = within(editor).queryByRole('list', { name: '连线列表' });
  return list ? within(list).getAllByRole('listitem').map((item) => item.textContent ?? '') : [];
}

type DrawerSectionProps = SlotExtensionProps<'workflow-drawer.section'>;

/**
 * M1-F05：「写入与隔离 / 验证要求 / 评审多样性」三个小节改由功能模块（isolation / gates / smdp）经
 * 'workflow-drawer.section' 插槽注入，应用启动时由 src/main.tsx 的装配入口注册。宿主侧测试不得引用 src/modules/**
 * （模块边界规则），这里按第一方模块的同一注册形状（id / module / order / when / React.lazy）把同一批 F04
 * drawer-sections 组件装配到插槽，并标记三个模块已启用；本文件原有用例与断言保持不变。
 * 真实模块的注册形状与经宿主渲染的效果由 src/modules/modules.test.tsx 校验。
 * 扩展定义（含 React.lazy 组件）在模块作用域只创建一次：与改造前宿主内模块级懒加载的缓存语义一致。
 */
const DRAWER_SECTION_EXTENSIONS: ReadonlyArray<UiExtension<WorkflowDrawerSectionContext>> = [
  {
    id: 'isolation.write-isolation',
    module: 'isolation',
    slot: 'workflow-drawer.section',
    order: 10,
    when: (ctx) => ctx.enabledModules.includes('isolation'),
    Component: lazy(() =>
      import('../../drawer-sections/IsolationSection').then(({ default: IsolationSection }) => ({
        default: ({ ctx }: DrawerSectionProps) => (
          <IsolationSection
            node={ctx.node}
            onChange={ctx.applyPatch}
            isolation={ctx.isolation}
            onIsolationChange={ctx.readOnly ? undefined : ctx.onIsolationChange}
            direct={ctx.direct}
            onDirectChange={ctx.readOnly ? undefined : ctx.onDirectChange}
          />
        ),
      })),
    ),
  },
  {
    id: 'gates.verifier-settings',
    module: 'gates',
    slot: 'workflow-drawer.section',
    order: 20,
    when: (ctx) => ctx.enabledModules.includes('gates') && (ctx.node.kind === 'execute' || ctx.node.slot === 'verifier'),
    Component: lazy(() =>
      import('../../drawer-sections/VerifierSection').then(({ default: VerifierSection }) => ({
        default: ({ ctx }: DrawerSectionProps) => (
          <VerifierSection projectId={ctx.projectId === '' ? null : ctx.projectId} runId={ctx.runId} card={ctx.card} />
        ),
      })),
    ),
  },
  {
    id: 'smdp.independence-target',
    module: 'smdp',
    slot: 'workflow-drawer.section',
    order: 30,
    when: (ctx) => ctx.enabledModules.includes('smdp') && (ctx.node.kind === 'review' || ctx.node.kind === 'proposal'),
    Component: lazy(() =>
      import('../../drawer-sections/SmdpSection').then(({ default: SmdpSection }) => ({
        default: ({ ctx }: DrawerSectionProps) => (
          <SmdpSection smdp={ctx.smdpConfig} onSmdpChange={ctx.readOnly ? undefined : ctx.onSmdpChange} nodes={ctx.nodes} aliases={ctx.aliases} />
        ),
      })),
    ),
  },
];

function bootDrawerSectionModules(): void {
  for (const extension of DRAWER_SECTION_EXTENSIONS) registerUiExtension<WorkflowDrawerSectionContext>(extension);
  useKernelModulesStore.setState({ status: 'ready', enabledModules: ['isolation', 'gates', 'smdp'] });
}

beforeEach(() => {
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  bootDrawerSectionModules();
});

afterEach(() => {
  clearUiExtensionsForTest();
  resetKernelModulesStore();
});

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetUiStore({ search: '', storage: null });
  resetCliStatusStore();
  resetAliasesStore();
  resetOrchestrationStore();
  resetReviewStore();
  resetOrchComposerStore();
  resetCanvasStore();
  resetWorkspaceStore();
  resetWorkflowsStore();
  resetCustomDriversStore();
  installBackend();
  useWorkspaceStore.setState({ activeSessionId: SESSION_ID });
  useCliStatusStore.setState({ status: 'ready', cli: [], nodes: [LOCAL_NODE], cliError: null, nodesError: null });
});

afterEach(() => {
  cleanup();
  resetWorkflowsStore();
  resetCustomDriversStore();
  resetOrchestrationStore();
  resetCanvasStore();
});

/* ───────────────────────── 模板工具栏 ───────────────────────── */

describe('画布模板工具栏', () => {
  it('模板列表未就绪时不显示工具栏（画布与旧版一致）', () => {
    render(<TopologyCanvas />);
    expect(screen.queryByRole('toolbar', { name: '编排模板' })).toBeNull();
    expect(screen.getByRole('group', { name: '编排拓扑 · 6 个参数舱模块' })).toBeTruthy();
  });

  it('从官方协作流程复制定制：官方流程只读 → 内联命名 → workflow_clone → 进入编辑态（编辑器按需加载）', async () => {
    seedWorkflows([OFFICIAL]);
    render(<TopologyCanvas />);
    const bar = toolbar();
    const picker = within(bar).getByRole('combobox', { name: '编排模板' }) as HTMLSelectElement;
    expect(picker.value).toBe(BUILTIN_WORKFLOW_ID);
    expect(Array.from(picker.options).map((option) => option.textContent)).toEqual(['官方协作流程（默认）']);
    // 官方流程仍是 6 节点黄金画板；没有删除入口
    expect(screen.getByRole('group', { name: '编排拓扑 · 6 个参数舱模块' })).toBeTruthy();
    expect(within(bar).queryByRole('button', { name: '删除' })).toBeNull();
    expect(bar.textContent).not.toMatch(/builtin-layout-design|workflow_/);

    fireEvent.click(within(bar).getByRole('button', { name: '编辑流程' }));
    expect(within(bar).getByRole('note').textContent).toContain('官方协作流程不能直接修改');
    fireEvent.click(within(bar).getByRole('button', { name: '复制为我的流程后编辑' }));
    const input = within(bar).getByRole('textbox', { name: '新流程名称' }) as HTMLInputElement;
    expect(input.value).toBe('官方协作流程 副本');
    fireEvent.change(input, { target: { value: '我的评审流程' } });
    fireEvent.click(within(bar).getByRole('button', { name: '确认复制' }));

    await waitFor(() =>
      expect(fake.ipc.workflowClone).toHaveBeenCalledWith({ sourceId: BUILTIN_WORKFLOW_ID, name: '我的评审流程' }),
    );
    const editor = await openEditor();
    expect(document.querySelector('[data-canvas-mode="edit"]')).not.toBeNull();
    expect((within(editor).getByRole('textbox', { name: '流程名称' }) as HTMLInputElement).value).toBe('我的评审流程');
    expect(useWorkflowsStore.getState().activeWorkflowId).toBe('wf-clone-1');
    // 编辑中：复制 / 新建置灰，「编辑流程」变为「退出编辑」
    expect((within(toolbar()).getByRole('button', { name: '复制定制' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(toolbar()).getByRole('button', { name: '退出编辑' }));
    expect(screen.queryByRole('region', { name: '编辑流程' })).toBeNull();
    // 退出后蓝图按自定义流程渲染
    expect(screen.getByRole('group', { name: '自定义编排拓扑 · 2 个节点' })).toBeTruthy();
  });

  it('自建流程可删除（二次确认），删除后回落官方流程', async () => {
    seedWorkflows([OFFICIAL, PIPELINE], PIPELINE.id);
    render(<TopologyCanvas />);
    expect(screen.getByRole('group', { name: '自定义编排拓扑 · 3 个节点' })).toBeTruthy();
    fireEvent.click(within(toolbar()).getByRole('button', { name: '删除' }));
    expect(within(toolbar()).getByRole('alert').textContent).toContain('确定删除「评审流水线」');
    fireEvent.click(within(toolbar()).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(fake.ipc.workflowDelete).toHaveBeenCalledWith({ id: PIPELINE.id }));
    await waitFor(() => expect(useWorkflowsStore.getState().activeWorkflowId).toBe(BUILTIN_WORKFLOW_ID));
    expect(screen.getByRole('group', { name: '编排拓扑 · 6 个参数舱模块' })).toBeTruthy();
  });
});

/* ───────────────────────── 可视化编辑 ───────────────────────── */

describe('可视化编排编辑器', () => {
  it('新建空白流程 → 3 节点草稿落库；增加并行分支、增删节点与连线、条件与孤立节点校验 → 保存编排', async () => {
    seedWorkflows([OFFICIAL]);
    render(<TopologyCanvas />);
    fireEvent.click(within(toolbar()).getByRole('button', { name: '新建空白流程' }));
    await waitFor(() => expect(fake.ipc.workflowSave).toHaveBeenCalledTimes(1));
    const blank = lastSaved();
    expect(blank.builtin).toBe(false);
    expect(blank.name).toBe('我的流程 1');
    // 新建空白模板默认卡级隔离工作区（不再默认单写锁）
    expect(blank.isolation).toEqual({ execution: 'sandbox', writeIsolation: 'git_worktree' });
    expect(blank.nodes.map((item) => [item.id, item.kind])).toEqual([
      ['triage', 'triage'],
      ['proposal', 'proposal'],
      ['summarize', 'summarize'],
    ]);
    expect(blank.edges.map((item) => `${item.from}>${item.to}`)).toEqual(['triage>proposal', 'proposal>summarize']);

    const editor = await openEditor();
    expect(within(editor).getByRole('group', { name: '编辑画板 · 3 个节点' })).toBeTruthy();
    fireEvent.change(within(editor).getByRole('textbox', { name: '流程名称' }), { target: { value: '架构评审流水线' } });

    // 增加并行分支：第二个「方案设计」节点
    fireEvent.click(within(editor).getByRole('button', { name: '添加方案设计节点' }));
    expect(within(editor).getByRole('group', { name: '编辑画板 · 4 个节点' })).toBeTruthy();
    const drawer = within(editor).getByRole('complementary', { name: '节点属性' });
    expect(drawer.getAttribute('data-node-id')).toBe('proposal-2');
    fireEvent.change(within(drawer).getByRole('textbox', { name: '节点名称' }), { target: { value: '文档方案' } });

    connect(editor, 'triage', 'proposal-2');
    connect(editor, 'proposal-2', 'summarize');
    expect(edgeItems(editor)).toHaveLength(4);
    expect(edgeItems(editor)).toContain('需求分析 → 文档方案 · 始终流转');

    // 带条件的连线只能从交叉审阅节点出发；重复连线被拒绝
    connect(editor, 'triage', 'summarize', 'on_approve');
    expect(within(editor).getByRole('alert').textContent).toBe('带条件的连线只能从「交叉审阅」节点出发');
    connect(editor, 'triage', 'proposal-2');
    expect(within(editor).getByRole('alert').textContent).toBe('这条连线已经存在');
    expect(edgeItems(editor)).toHaveLength(4);

    // 删除连线后重新连接
    fireEvent.click(within(editor).getByRole('button', { name: '删除连线 需求分析 → 文档方案' }));
    expect(edgeItems(editor)).toHaveLength(3);
    connect(editor, 'triage', 'proposal-2');
    expect(edgeItems(editor)).toHaveLength(4);

    // 新增一个孤立节点：保存前校验拦截；删除节点后恢复
    fireEvent.click(within(editor).getByRole('button', { name: '添加交叉审阅节点' }));
    fireEvent.click(within(editor).getByRole('button', { name: '保存编排' }));
    expect(within(editor).getByRole('alert').textContent).toContain('没有任何连线');
    expect(fake.ipc.workflowSave).toHaveBeenCalledTimes(1);
    fireEvent.click(within(within(editor).getByRole('complementary', { name: '节点属性' })).getByRole('button', { name: '删除节点' }));
    expect(within(editor).getByRole('group', { name: '编辑画板 · 4 个节点' })).toBeTruthy();

    fireEvent.click(within(editor).getByRole('button', { name: '保存编排' }));
    await waitFor(() => expect(fake.ipc.workflowSave).toHaveBeenCalledTimes(2));
    const saved = lastSaved();
    expect(saved.id).toBe(blank.id);
    // 模板级评审多样性随保存落库（缺省时按后端默认值保存）；隔离默认值保持卡级隔离工作区
    expect((saved as WorkflowTemplateSpec & { smdp?: unknown }).smdp).toEqual({ mode: 'auto', layers: [], l3AutoDismiss: true });
    expect(saved.isolation.writeIsolation).toBe('git_worktree');
    expect(saved.name).toBe('架构评审流水线');
    expect(saved.nodes.map((item) => item.id)).toEqual(['triage', 'proposal', 'summarize', 'proposal-2']);
    expect(saved.nodes.find((item) => item.id === 'proposal-2')?.label).toBe('文档方案');
    expect(saved.edges.map((item) => `${item.from}>${item.to}`).sort()).toEqual(
      ['proposal-2>summarize', 'proposal>summarize', 'triage>proposal', 'triage>proposal-2'].sort(),
    );
    expect(await within(editor).findByText('已保存编排，下次「编排协作」将按此流程运行')).toBeTruthy();
    expect(editor.getAttribute('data-dirty')).toBe('false');
  });

  it('沙箱写入安全提示、绑定自定义 CLI 与设备、审阅门禁 0（不限）–5 轮保护，保存后模板完整落库', async () => {
    seedWorkflows([OFFICIAL, PIPELINE], PIPELINE.id);
    render(<TopologyCanvas />);
    fireEvent.click(within(toolbar()).getByRole('button', { name: '编辑流程' }));
    const editor = await openEditor();

    fireEvent.click(within(editor).getByRole('button', { name: '选择节点 方案设计' }));
    const drawer = within(editor).getByRole('complementary', { name: '节点属性' });
    expect(drawer.getAttribute('data-node-id')).toBe('design');
    expect(within(drawer).queryByTestId('sandbox-guard')).toBeNull();
    const writable = within(drawer).getByRole('radio', { name: '允许在隔离沙箱修改代码' });
    fireEvent.click(writable);
    expect(writable.getAttribute('aria-checked')).toBe('true');
    expect(within(drawer).getByTestId('sandbox-guard').textContent).toBe('仍受并发写锁与危险操作拦截保护');
    expect(within(editor).getByRole('img', { name: '允许在隔离沙箱修改代码' })).toBeTruthy();

    // 绑定用户接入的自定义 CLI（driver_list 读取后出现）+ 设备 + 模型
    // 自定义 CLI 同时出现在「执行器」与「添加执行席位」的可执行程序候选中
    await waitFor(() =>
      expect(within(within(drawer).getByRole('combobox', { name: '执行器' })).getByRole('option', { name: 'Aider（自定义）' })).toBeTruthy(),
    );
    expect(within(within(drawer).getByRole('combobox', { name: '席位可执行程序' })).getByRole('option', { name: 'Aider（自定义）' })).toBeTruthy();
    select(drawer, '执行器', 'aider-custom');
    select(drawer, '设备', 'dev-box');
    fireEvent.change(within(drawer).getByRole('textbox', { name: '模型' }), { target: { value: 'aider-pro' } });
    fireEvent.change(within(drawer).getByRole('textbox', { name: '职责提示词' }), { target: { value: '设计并实现改动。' } });
    expect(within(editor).getByRole('button', { name: '选择节点 方案设计' }).textContent).toContain(
      'Aider（自定义） · aider-pro @ dev-box',
    );

    // 审阅门禁：轮数夹在 0–5（0 = 不限，与后端一致）；负数夹到 0
    select(editor, '审阅节点', 'check');
    select(editor, '退回目标', 'design');
    const rounds = within(editor).getByRole('spinbutton', { name: '最大退回轮数' }) as HTMLInputElement;
    fireEvent.change(rounds, { target: { value: '9' } });
    expect(rounds.value).toBe('5');
    fireEvent.click(within(editor).getByRole('button', { name: '添加门禁' }));
    const gateRounds = within(editor).getByRole('spinbutton', { name: '「交叉审阅」退回「方案设计」的最大轮数' }) as HTMLInputElement;
    expect(gateRounds.value).toBe('5');
    fireEvent.change(gateRounds, { target: { value: '-3' } });
    expect(gateRounds.value).toBe('0');
    expect(within(editor).getByTestId('gate-unlimited').textContent).toBe('不限');
    expect(within(editor).getByTestId('gate-cost-note').textContent).toContain('高额调用成本');

    fireEvent.click(within(editor).getByRole('button', { name: '保存编排' }));
    await waitFor(() => expect(fake.ipc.workflowSave).toHaveBeenCalledTimes(1));
    const saved = lastSaved();
    const design = saved.nodes.find((item) => item.id === 'design');
    expect(design).toMatchObject({
      writePermission: 'sandbox_write',
      promptTemplate: '设计并实现改动。',
      binding: { driverId: 'aider-custom', deviceId: 'dev-box', modelId: 'aider-pro', effort: null, allowCrossVendorFallback: false, allowUnverifiedModels: false, seats: [] },
    });
    expect(saved.gates).toEqual([
      expect.objectContaining({ reviewNodeId: 'check', targetNodeId: 'design', maxRounds: 0, onExhausted: 'halt_for_user' }),
    ]);
    expect(saved.gates[0].riskAck).toBeUndefined();
    expect(saved.edges).toContainEqual(expect.objectContaining({ from: 'check', to: 'design', condition: 'on_reject' }));
  });

  it('真实上下文与模板级配置：验证要求按活跃项目预览；评审多样性 L0–L4、历史槽位迁移、隔离方式与直接写入随保存生效', async () => {
    const legacy = {
      ...template(
        'wf-legacy',
        '旧版流程',
        [
          node('n-plan', '规划方案', 'proposal', 0, { slot: 'lead' }),
          node('n-check', '审阅方案', 'review', 150, { slot: 'review' }),
          node('n-run', '执行改动', 'execute', 300, { slot: 'codex' }),
        ],
        [edge('n-plan', 'n-check'), edge('n-check', 'n-run', 'on_approve')],
      ),
      smdp: { mode: 'lightweight' as const, layers: [], l3AutoDismiss: true },
    };
    seedWorkflows([OFFICIAL, legacy], legacy.id);
    useWorkspaceStore.setState({ activeProjectId: 'p-1' });
    fake.ipc.verifyProfileGet.mockResolvedValue(null);
    fake.ipc.exeCapsList.mockResolvedValue({ entries: [], enabledModules: [] });
    render(<TopologyCanvas />);
    fireEvent.click(within(toolbar()).getByRole('button', { name: '编辑流程' }));
    const editor = await openEditor();

    // 历史槽位：只读显示来源并对应到新槽位
    fireEvent.click(within(editor).getByRole('button', { name: '选择节点 规划方案' }));
    const legacyNote = await within(editor).findByTestId('legacy-slot', {}, LAZY);
    expect(legacyNote.textContent).toContain('「主控」');
    expect(legacyNote.textContent).toContain('「规划」');

    // 评审多样性：受控绑定模板级 smdp，自定义模式下逐级开关 L0–L4
    fireEvent.click(within(editor).getByRole('button', { name: '选择节点 审阅方案' }));
    const lightweight = await within(editor).findByRole('radio', { name: '轻量' }, LAZY);
    expect(lightweight.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(editor).getByRole('radio', { name: '自定义' }));
    fireEvent.click(within(editor).getByRole('checkbox', { name: '层级 L1' }));
    fireEvent.click(within(editor).getByRole('checkbox', { name: '层级 L3' }));
    fireEvent.click(within(editor).getByRole('checkbox', { name: '复现核验不成立的评审意见自动撤销' }));

    // 执行节点：验证要求按当前活跃项目读取预览；改回卡级隔离工作区并选择直接写入工作区
    fireEvent.click(within(editor).getByRole('button', { name: '选择节点 执行改动' }));
    await waitFor(() => expect(fake.ipc.verifyProfileGet).toHaveBeenCalledWith({ projectId: 'p-1', runId: null }), LAZY);
    const singleLock = await within(editor).findByRole('radio', { name: '单写锁' }, LAZY);
    expect(singleLock.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(editor).getByRole('radio', { name: '卡级隔离工作区（默认）' }));
    fireEvent.click(within(editor).getByRole('checkbox', { name: '直接写入工作区（不经隔离）' }));
    expect(within(editor).getByTestId('unsandboxed-note')).toBeTruthy();
    expect(editor.getAttribute('data-dirty')).toBe('true');
    expect(directWriteWorkflows.has(legacy.id)).toBe(false);

    fireEvent.click(within(editor).getByRole('button', { name: '保存编排' }));
    await waitFor(() => expect(fake.ipc.workflowSave).toHaveBeenCalledTimes(1));
    const saved = lastSaved() as WorkflowTemplateSpec & { smdp?: unknown };
    expect(saved.nodes.map((item) => [item.id, item.slot])).toEqual([
      ['n-plan', 'planner'],
      ['n-check', 'reviewer'],
      ['n-run', 'executor'],
    ]);
    expect(saved.smdp).toEqual({ mode: 'custom', layers: ['L1', 'L3'], l3AutoDismiss: false });
    expect(saved.isolation).toEqual({ execution: 'sandbox', writeIsolation: 'git_worktree' });
    // 直接写入只在保存成功后登记：下次以该模板启动编排时附 isolation.mode = direct（由服务端签发确认）
    await waitFor(() => expect(directWriteWorkflows.has(legacy.id)).toBe(true));
    expect(editor.getAttribute('data-dirty')).toBe('false');
  });
});

/* ───────────────────────── 运行态（按 workflowNodeId 点亮） ───────────────────────── */

const LIVE_TEMPLATE = template(
  'wf-live',
  '并行测试与文档',
  [
    node('design', '架构设计', 'proposal', 0, { x: 240 }),
    node('test', '并行测试', 'execute', 150, { x: 0 }),
    node('docs', '文档整理', 'proposal', 150, { x: 480 }),
    node('report', '汇总输出', 'summarize', 300, { x: 240 }),
  ],
  [edge('design', 'test'), edge('design', 'docs'), edge('test', 'report'), edge('docs', 'report')],
);

function step(seq: number, workflowNodeId: string, state: StepView['state'], patch: Partial<StepView> = {}): StepView {
  return {
    workflowNodeId,
    id: `step-${seq}`,
    seq,
    phase: 'planning',
    kind: 'proposal',
    role: 'claude',
    round: 1,
    attempt: 1,
    taskCardId: null,
    subjectStepId: null,
    spanId: `sp-${seq}`,
    state,
    outputSummary: null,
    outputError: null,
    createdAt: T + seq * 1000,
    startedAt: state === 'pending' ? null : T + seq * 1000 + 100,
    endedAt: state === 'done' ? T + seq * 1000 + 900 : null,
    ...patch,
  };
}

function liveRun(): OrchestrationRunView {
  return {
    workflowId: LIVE_TEMPLATE.id,
    workflowTemplate: LIVE_TEMPLATE,
    id: 'run-wf',
    sessionId: SESSION_ID,
    turnId: 't-wf',
    projectId: 'p-1',
    state: 'execution',
    resumeState: null,
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: null,
    route: [],
    routeAdjustments: [],
    smdp: null,
    review: defaultReviewConfig(),
    aliasesRevision: 'rev-1',
    steps: [
      step(1, 'design', 'done'),
      step(2, 'test', 'running', { phase: 'execution', kind: 'execution', role: 'codex' }),
      step(3, 'docs', 'done'),
    ],
    taskCards: [],
    reviews: [],
    decisions: [],
    summarySpanId: null,
    replanCount: 0,
    queuedDecisionCount: 0,
    createdAt: T,
    updatedAt: T + 3000,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 4,
  };
}

describe('自定义流程运行态', () => {
  it('live：按 step.workflowNodeId 点亮节点状态与活跃连线；回放静态帧不播放流光', () => {
    const run = liveRun();
    useOrchestrationStore.setState({ runs: { [run.id]: run }, byTurn: { [run.turnId]: run.id } });
    render(<TopologyCanvas />);

    expect(screen.queryByRole('group', { name: '编排拓扑 · 6 个参数舱模块' })).toBeNull();
    const board = screen.getByRole('group', { name: '自定义编排拓扑 · 4 个节点' });
    expect(board.getAttribute('data-mode')).toBe('live');
    expect(board.getAttribute('data-workflow-id')).toBe('wf-live');
    const nodeEl = (id: string): HTMLElement => {
      const el = board.querySelector<HTMLElement>(`[data-node="${id}"]`);
      if (!el) throw new Error(`节点 ${id} 未渲染`);
      return el;
    };
    expect(nodeEl('test').classList.contains('running')).toBe(true);
    expect(nodeEl('design').classList.contains('running')).toBe(false);
    expect(nodeEl('test').querySelector('[data-node-state="test"]')?.textContent).toBe('在跑');
    expect(nodeEl('design').querySelector('[data-node-state="design"]')?.textContent).toBe('已完成');
    expect(nodeEl('report').querySelector('[data-node-state="report"]')?.textContent).toBe('本次未派发');
    expect(nodeEl('test').querySelector('.port.top')?.classList.contains('is-live')).toBe(true);
    const stepIds = new Set(run.steps.map((item) => item.id));
    for (const el of Array.from(board.querySelectorAll('[data-step-id]'))) {
      expect(stepIds.has(el.getAttribute('data-step-id') ?? '')).toBe(true);
    }

    const pathClass = (id: string): string[] => (board.querySelector(`path[data-edge="${id}"]`)?.getAttribute('class') ?? '').split(/\s+/);
    expect(pathClass('design-test')).toEqual(expect.arrayContaining(['edge-path', 'is-active', 'active-flow']));
    expect(pathClass('design-docs')).toContain('is-done');
    expect(pathClass('design-docs')).not.toContain('active-flow');
    expect(Array.from(document.querySelectorAll('.active-flow'))).toHaveLength(1);
    expect(screen.getByText(/本次按自定义流程「并行测试与文档」运行/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '回放上次编排' }));
    act(() => undefined);
    expect(screen.getByRole('group', { name: '自定义编排拓扑 · 4 个节点' }).getAttribute('data-mode')).toBe('replay');
    expect(document.querySelectorAll('.active-flow')).toHaveLength(0);
  });

  it('蓝图：自定义流程显示执行器绑定、逻辑槽位提示与沙箱读写护栏', () => {
    const bound = template(
      'wf-bound',
      '绑定示例',
      [
        node('design', '架构设计', 'proposal', 0, { slot: 'planner' }),
        node('build', '实现改动', 'execute', 150, {
          binding: { driverId: 'codex', deviceId: 'dev-box', modelId: null, effort: 'high', allowCrossVendorFallback: false, allowUnverifiedModels: false, seats: [] },
        }),
      ],
      [edge('design', 'build')],
    );
    seedWorkflows([OFFICIAL, bound], bound.id);
    render(<TopologyCanvas />);
    const board = screen.getByRole('group', { name: '自定义编排拓扑 · 2 个节点' });
    expect(board.getAttribute('data-mode')).toBe('blueprint');
    expect(board.querySelector('[data-binding="design"]')?.textContent).toBe('自动匹配');
    expect(board.querySelector('[data-binding="build"]')?.textContent).toBe('Codex @ dev-box');
    expect(board.querySelector('[data-slot="design"]')?.textContent).toBe('槽位：规划');
    expect(board.querySelector('[data-slot="design"]')?.getAttribute('title')).toContain('自动复用');
    expect(board.querySelector('[data-guard="build"]')?.getAttribute('title')).toBe('仍受并发写锁与危险操作拦截保护');
    expect(document.querySelectorAll('.active-flow')).toHaveLength(0);
  });
});

/* ───────────────────────── 源码约束 ───────────────────────── */

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** 与 m2-canvas.test.tsx 相同：node 内置模块以非字面量说明符动态导入（tsconfig 不引入 @types/node）。 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

const HEX_LITERAL = new RegExp('#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-z_-])', 'i');
const FUNC_LITERAL = new RegExp('\\b(?:rg' + 'ba?|hs' + 'la?)\\s*\\(', 'i');

const NEW_SOURCES: readonly string[] = [
  '../CustomDagView.tsx',
  '../WorkflowToolbar.tsx',
  '../WorkflowEditor.tsx',
  '../WorkflowNodeDrawer.tsx',
  '../workflowModel.ts',
  '../../../styles/workflow-editor.css',
  '../../../state/workflows.ts',
  '../../sidebar/CliStatusBar.tsx',
];

describe('自定义编排 · 源码约束', () => {
  it.each(NEW_SOURCES)('零颜色字面量、不 import ../board/**：%s', async (rel) => {
    const source = await readSource(rel);
    expect(source.length).toBeGreaterThan(500);
    expect(source.split(/\r?\n/).filter((line) => HEX_LITERAL.test(line) || FUNC_LITERAL.test(line))).toEqual([]);
    expect(source).not.toMatch(/from\s+['"](?:\.\.\/)+(?:components\/)?board\//);
  });

  it('编辑器只经 React.lazy 动态加载（不静态打进画布 chunk）', async () => {
    const canvas = await readSource('../TopologyCanvas.tsx');
    expect(canvas).toContain("lazy(() => import('./WorkflowEditor')");
    expect(canvas).not.toMatch(/from\s+['"]\.\/WorkflowEditor['"]/);
    expect(canvas).not.toMatch(/from\s+['"]\.\/WorkflowNodeDrawer['"]/);
    const toolbarSource = await readSource('../WorkflowToolbar.tsx');
    expect(toolbarSource).not.toMatch(/from\s+['"]\.\/WorkflowEditor['"]/);
  });
});

/* ───────────────────────── M1-F05 · 顶栏胶囊「更换审查席位」跳转（可编辑自定义模板） ───────────────────────── */

describe('M1-F05 · 席位定位请求 → 可编辑自定义模板的席位小节', () => {
  const originalScroll = Element.prototype.scrollIntoView;
  let scrolled: Element[] = [];

  beforeEach(() => {
    scrolled = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
      scrolled.push(this);
    };
    seedWorkflows([OFFICIAL, PIPELINE], PIPELINE.id);
  });

  afterEach(() => {
    Element.prototype.scrollIntoView = originalScroll;
  });

  /** 编辑器已展开、目标节点被选中、属性侧栏的席位小节滚动入视 + 获得焦点 + 带高亮标记，且请求已被消费。 */
  async function expectSeatLocated(nodeId: string): Promise<{ editor: HTMLElement; anchor: HTMLElement }> {
    const editor = await openEditor();
    const drawer = await within(editor).findByRole('complementary', { name: '节点属性' }, LAZY);
    await waitFor(() => expect(drawer.getAttribute('data-node-id')).toBe(nodeId), LAZY);
    const anchor = drawer.querySelector<HTMLElement>('[data-section="seat"]');
    if (!anchor) throw new Error('席位小节锚点未渲染');
    await waitFor(() => expect(document.activeElement).toBe(anchor), LAZY);
    expect(anchor.getAttribute('data-canvas-locate')).toBe('seat');
    expect(scrolled).toContain(anchor);
    expect(useUiStore.getState().seatSectionRequest).toBeNull();
    return { editor, anchor };
  }

  it('(a) 聊天页发起：切到画布 → 展开可编辑模板的编辑器 → 请求被消费一次 → 选中节点并定位到席位小节；重复渲染不重复跳转', async () => {
    expect(useUiStore.getState().view).toBe('chat');
    act(() => useUiStore.getState().openSeatSection({ templateId: PIPELINE.id, nodeId: 'check' }));
    expect(useUiStore.getState().view).toBe('canvas');
    expect(useUiStore.getState().seatSectionRequest).toEqual({ templateId: PIPELINE.id, nodeId: 'check' });

    // 视图切到画布后拓扑画布挂载（编辑器此前未挂载）
    const view = render(<TopologyCanvas />);
    const { editor, anchor } = await expectSeatLocated('check');
    expect(document.querySelector('[data-canvas-mode="edit"]')).not.toBeNull();

    // 重复渲染不重复跳转；选中其他节点再选回也不会再次定位
    anchor.blur();
    view.rerender(<TopologyCanvas />);
    expect(document.activeElement).not.toBe(anchor);
    fireEvent.click(within(editor).getByRole('button', { name: '选择节点 方案设计' }));
    fireEvent.click(within(editor).getByRole('button', { name: '选择节点 交叉审阅' }));
    const again = within(editor).getByRole('complementary', { name: '节点属性' });
    expect(again.getAttribute('data-node-id')).toBe('check');
    expect(again.querySelector('[data-section="seat"]')?.hasAttribute('data-canvas-locate')).toBe(false);
    expect(document.activeElement).not.toBe(again.querySelector('[data-section="seat"]'));
    expect(useUiStore.getState().seatSectionRequest).toBeNull();
  });

  it('(b) 画布查看态发起（编辑器未挂载）：同样展开编辑器并到达席位小节，请求只消费一次', async () => {
    act(() => useUiStore.getState().setView('canvas'));
    render(<TopologyCanvas />);
    expect(screen.queryByRole('region', { name: '编辑流程' })).toBeNull();
    act(() => useUiStore.getState().openSeatSection({ templateId: PIPELINE.id, nodeId: 'check' }));
    await expectSeatLocated('check');
    // 节点配置抽屉（内置模板回退路径）不参与
    expect(useUiStore.getState().drawer).toBeNull();
  });

  it('seatNodeOf：节点 id 优先；否则按任务卡经本模板最近一次运行的评审步骤解析；都无法确定时取第一个交叉审阅节点', async () => {
    const { seatNodeOf } = await import('../WorkflowEditor');
    const runOf = (id: string, createdAt: number, workflowNodeId: string) =>
      ({
        ...liveRun(),
        id,
        createdAt,
        workflowId: PIPELINE.id,
        workflowTemplate: PIPELINE,
        taskCards: [{ id: 'card-1', cardKey: 'TC-01' }],
        steps: [step(1, workflowNodeId, 'done', { kind: 'r1_review', taskCardId: 'card-1' })],
      }) as unknown as OrchestrationRunView;
    const runs = [runOf('run-old', T, 'design'), runOf('run-new', T + 1000, 'check')];
    expect(seatNodeOf({ templateId: PIPELINE.id, nodeId: 'report' }, PIPELINE, runs)).toBe('report');
    expect(seatNodeOf({ templateId: PIPELINE.id, cardKey: 'TC-01' }, PIPELINE, runs)).toBe('check');
    expect(seatNodeOf({ templateId: PIPELINE.id, nodeId: 'missing' }, PIPELINE, [])).toBe('check');
    expect(seatNodeOf({ templateId: PIPELINE.id }, { ...PIPELINE, nodes: PIPELINE.nodes.filter((item) => item.kind !== 'review') }, [])).toBeNull();
  });
});
