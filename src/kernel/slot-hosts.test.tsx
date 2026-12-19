/**
 * M1-F05 · 6 个 UI 插槽宿主集成测试（以测试扩展验证宿主行为，不依赖第一方模块）。
 *
 * 每个宿主：已注册且谓词为真 → 渲染（并核对宿主注入的 ctx 契约字段）；未注册或谓词为假 → 不渲染；
 * enabledModules 缺该模块 → 不渲染。'nodes-modal.tab' 另测：页签标题与面板分别以 part 渲染、selectTab 切换、
 * 设备选中双向联动、激活页签被注销 / 所属模块卸载 / when 变假三种情形回落到第一个内置页签且不抛错、
 * 经 openNodesTab 以扩展页签 id 发起的导航请求可被消费。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_WORKFLOW_ID,
  type DecisionView,
  type OrchestrationRunView,
  type SandboxMergePreviewRes,
  type SmdpView,
  type TaskCardView,
  type WorkflowNode,
} from '../ipc/types';
import { clearUiExtensionsForTest, registerUiExtension, unregisterUiExtension } from './extensions';
import type {
  DecisionCardSectionContext,
  MergeReviewPanelContext,
  NodesModalTabContext,
  SettingsSectionContext,
  SlotExtensionProps,
  TopbarCapsuleContext,
  WorkflowDrawerSectionContext,
} from './slotContexts';
import { WorkflowNodeDrawer } from '../components/canvas/WorkflowNodeDrawer';
import { DecisionCard } from '../components/chat/DecisionCard';
import { SandboxMergeReview } from '../components/chat/SandboxMergeReview';
import { TopBar } from '../components/layout/TopBar';
import { NodesModal } from '../components/nodes/NodesModal';
import { PolicySettingsTab } from '../components/nodes/PolicySettingsTab';
import { resetKernelModulesStore, useKernelModulesStore } from '../state/kernelModules';
import { consumeNodesTabRequest, openNodesTab, resetNodesNavStore } from '../state/nodesNav';
import { resetOrchestrationStore, useOrchestrationStore } from '../state/orchestration';
import { resetPolicyStore, usePolicyStore } from '../state/policy';
import { resetWorkspaceStore, useWorkspaceStore } from '../state/projects';
import { resetUiStore, useUiStore } from '../state/ui';

const fake = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {};
  // 未设定的 IPC 调用一律挂起（宿主停在加载态），不触发网络或后端
  const ipc = new Proxy(fns, {
    get(target, key: string) {
      if (!(key in target)) target[key] = vi.fn(() => new Promise(() => undefined));
      return target[key];
    },
  });
  return { ipc };
});

vi.mock('../ipc/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc/client')>()),
  ipc: fake.ipc,
  invokeGuardedCommand: () => new Promise(() => undefined),
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('../ipc/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc/events')>()),
  useIpcEvent: () => undefined,
}));

/* ───────────────────────── 夹具 ───────────────────────── */

const T0 = Date.UTC(2026, 11, 12, 2, 0, 0);
const PROBE = 'probe';
const PROJECT_ID = 'p-slots';
const SESSION_ID = 's-slots';
const RUN_ID = 'run-slots';

const SMDP: SmdpView = {
  mode: 'auto',
  level: 'L0',
  layers: ['L0', 'L2'],
  familyCount: 1,
  sameFamily: true,
  reason: '评审与执行同属一个模型族',
  warnings: [],
};

function card(overrides: Partial<TaskCardView> = {}): TaskCardView {
  return {
    id: 'card-1',
    cardKey: 'TC-01',
    seq: 1,
    revision: 1,
    title: '插槽宿主验收',
    goal: '验证插槽宿主',
    writeScope: ['docs/'],
    acceptance: ['宿主渲染扩展'],
    dependsOn: [],
    effortHint: 'high',
    stage: 'dispatched',
    r2Result: 'passed',
    r2Note: null,
    execState: 'passed',
    attempts: 1,
    r3Limit: 2,
    r3ExtraRounds: 0,
    outputs: [{ relPath: 'docs/a.md', changeKind: 'added', inScope: true, sha256: 'a'.repeat(64), bytes: 3, attempt: 1 }],
    updatedAt: T0,
    rev: 1,
    ...overrides,
  };
}

function decision(overrides: Partial<DecisionView> = {}): DecisionView {
  return {
    id: 'dec-slots',
    kind: 'd4_plan_dispute',
    state: 'pending',
    taskCardId: 'card-1',
    stepId: null,
    anchorSpanId: null,
    title: '评审门禁已达退回上限',
    context: '审阅仍要求修改。',
    options: [{ choice: 'stop', label: 'Stop', recommended: false, requiresConfirm: true, disabledReason: null }],
    choice: null,
    note: null,
    createdAt: T0,
    resolvedAt: null,
    rev: 1,
    ...overrides,
  };
}

function run(overrides: Partial<OrchestrationRunView> = {}): OrchestrationRunView {
  return {
    id: RUN_ID,
    sessionId: SESSION_ID,
    turnId: 't-slots',
    projectId: PROJECT_ID,
    state: 'awaiting_decision',
    resumeState: 'execution',
    mode: 'auto',
    execution: 'sandbox',
    writeIsolation: 'write_lock',
    triage: { level: 'L3', scoreX10: 80, reasons: ['跨模块改动'], band: 'clear', llmReviewed: false, llmSpanId: null },
    route: [],
    routeAdjustments: [],
    smdp: SMDP,
    review: { master: true, r1: true, r2: true, r3: true, r3Limit: 2 },
    aliasesRevision: 'rev-1',
    steps: [],
    taskCards: [card()],
    reviews: [],
    decisions: [decision()],
    summarySpanId: null,
    replanCount: 0,
    queuedDecisionCount: 0,
    createdAt: T0,
    updatedAt: T0,
    endedAt: null,
    errorCode: null,
    errorMessage: null,
    rev: 1,
    ...overrides,
  };
}

const NODE: WorkflowNode = {
  id: 'n-exec',
  label: '执行改动',
  kind: 'execute',
  slot: null,
  writePermission: 'sandbox_write',
  promptTemplate: '实现改动。',
  binding: null,
  x: 0,
  y: 0,
};

function enable(...modules: string[]): void {
  act(() => useKernelModulesStore.setState({ status: 'ready', enabledModules: modules }));
}

/** 只在 enabledModules 含 probe 时出现的测试扩展（与第一方模块同一谓词口径）。 */
function probeWhen<C extends { enabledModules: readonly string[] }>(extra: (ctx: C) => boolean = () => true) {
  return (ctx: C) => ctx.enabledModules.includes(PROBE) && extra(ctx);
}

beforeEach(() => {
  vi.clearAllMocks();
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  resetUiStore({ search: '', storage: null });
  resetNodesNavStore();
  resetOrchestrationStore();
  resetWorkspaceStore();
  resetPolicyStore();
  useWorkspaceStore.setState({ activeProjectId: PROJECT_ID, activeSessionId: SESSION_ID });
});

afterEach(() => {
  cleanup();
  clearUiExtensionsForTest();
  resetKernelModulesStore();
  resetOrchestrationStore();
  resetWorkspaceStore();
  resetPolicyStore();
});

/* ───────────────────────── workflow-drawer.section ───────────────────────── */

describe("'workflow-drawer.section' · WorkflowNodeDrawer", () => {
  function Probe({ ctx }: SlotExtensionProps<'workflow-drawer.section'>) {
    return (
      <section data-testid="probe-drawer" data-template={ctx.templateId} data-node={ctx.nodeId} data-readonly={String(ctx.readOnly)}>
        <button type="button" onClick={() => ctx.applyPatch({ promptTemplate: '经插槽修改' })}>
          插槽修改
        </button>
      </section>
    );
  }

  function renderDrawer(onChange = vi.fn()) {
    render(<WorkflowNodeDrawer node={NODE} drivers={[]} devices={[]} onChange={onChange} onDelete={vi.fn()} templateId="wf-1" projectId={PROJECT_ID} />);
    return onChange;
  }

  it('已注册且谓词为真 → 渲染，ctx 携带模板 / 节点 / 修改回调', () => {
    registerUiExtension<WorkflowDrawerSectionContext>({ id: 'probe.drawer', module: PROBE, slot: 'workflow-drawer.section', order: 1, when: probeWhen(), Component: Probe });
    enable(PROBE);
    const onChange = renderDrawer();
    const probe = screen.getByTestId('probe-drawer');
    expect(probe.dataset).toMatchObject({ template: 'wf-1', node: 'n-exec', readonly: 'false' });
    fireEvent.click(within(probe).getByRole('button', { name: '插槽修改' }));
    expect(onChange).toHaveBeenCalledWith({ promptTemplate: '经插槽修改' });
  });

  it('未注册 / 谓词为假 / enabledModules 缺该模块 → 不渲染', () => {
    enable(PROBE);
    renderDrawer();
    expect(screen.queryByTestId('probe-drawer')).toBeNull();
    cleanup();

    registerUiExtension<WorkflowDrawerSectionContext>({
      id: 'probe.drawer',
      module: PROBE,
      slot: 'workflow-drawer.section',
      order: 1,
      when: probeWhen((ctx) => ctx.node.kind === 'review'),
      Component: Probe,
    });
    renderDrawer();
    expect(screen.queryByTestId('probe-drawer')).toBeNull();
    cleanup();

    unregisterUiExtension('probe.drawer');
    registerUiExtension<WorkflowDrawerSectionContext>({ id: 'probe.drawer', module: PROBE, slot: 'workflow-drawer.section', order: 1, when: probeWhen(), Component: Probe });
    enable('gates');
    renderDrawer();
    expect(screen.queryByTestId('probe-drawer')).toBeNull();
  });
});

/* ───────────────────────── decision-card.section ───────────────────────── */

describe("'decision-card.section' · DecisionCard", () => {
  function Probe({ ctx }: SlotExtensionProps<'decision-card.section'>) {
    return <p data-testid="probe-decision" data-run={ctx.runId} data-decision={ctx.decision.id} data-card={ctx.taskCardId ?? ''} />;
  }

  function renderCard() {
    const current = run();
    render(<DecisionCard run={current} decision={current.decisions[0]} card={current.taskCards[0]} />);
  }

  it('已注册且谓词为真 → 渲染在决策卡内，ctx 携带 runId / 只读决策 / 任务卡', () => {
    registerUiExtension<DecisionCardSectionContext>({ id: 'probe.decision', module: PROBE, slot: 'decision-card.section', order: 1, when: probeWhen(), Component: Probe });
    enable(PROBE);
    renderCard();
    const probe = screen.getByTestId('probe-decision');
    expect(probe.closest('.decision-card')).not.toBeNull();
    expect(probe.dataset).toMatchObject({ run: RUN_ID, decision: 'dec-slots', card: 'card-1' });
    // 决策卡自身的选项不受影响
    expect(screen.getByRole('group', { name: '决策选项' })).toBeTruthy();
  });

  it('未注册 / 谓词为假 / enabledModules 缺该模块 → 不渲染（不留空容器）', () => {
    enable(PROBE);
    renderCard();
    expect(document.querySelector('[data-slot="decision-card.section"]')).toBeNull();
    cleanup();

    registerUiExtension<DecisionCardSectionContext>({
      id: 'probe.decision',
      module: PROBE,
      slot: 'decision-card.section',
      order: 1,
      when: probeWhen((ctx) => ctx.decision.kind === 'verify_failed'),
      Component: Probe,
    });
    renderCard();
    expect(screen.queryByTestId('probe-decision')).toBeNull();
    cleanup();

    unregisterUiExtension('probe.decision');
    registerUiExtension<DecisionCardSectionContext>({ id: 'probe.decision', module: PROBE, slot: 'decision-card.section', order: 1, when: probeWhen(), Component: Probe });
    enable();
    renderCard();
    expect(screen.queryByTestId('probe-decision')).toBeNull();
    expect(document.querySelector('[data-slot="decision-card.section"]')).toBeNull();
  });
});

/* ───────────────────────── merge-review.panel ───────────────────────── */

describe("'merge-review.panel' · SandboxMergeReview", () => {
  function Probe({ ctx }: SlotExtensionProps<'merge-review.panel'>) {
    return <p data-testid="probe-merge" data-run={ctx.runId} data-card-key={ctx.cardKey} data-card={ctx.taskCardId} data-target={ctx.worktreeRef ?? 'project'} />;
  }

  const PREVIEW: SandboxMergePreviewRes = {
    outputsDigest: '1'.repeat(64),
    targetHead: 'NON_GIT',
    targetState: '2'.repeat(64),
    files: card().outputs,
    outOfScopePaths: [],
    nonOverridablePaths: [],
    alreadyApplied: null,
    confirm: { reason: 'sandbox_merge', digest: '3'.repeat(64) },
  };

  async function renderReview() {
    fake.ipc.sandboxMergePreview.mockResolvedValue(PREVIEW);
    fake.ipc.projectWorktreeList.mockResolvedValue([]);
    fake.ipc.projectWriteLockStatus.mockResolvedValue({ projectId: PROJECT_ID, activeRunId: null });
    const current = run({ state: 'completed', resumeState: null, decisions: [] });
    render(<SandboxMergeReview run={current} card={current.taskCards[0]} outputs={current.taskCards[0].outputs} onCancel={vi.fn()} onMerged={vi.fn()} />);
    const dialog = screen.getByRole('alertdialog', { name: /合入沙箱产出/ });
    await waitFor(() => expect(fake.ipc.sandboxMergePreview).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return dialog;
  }

  it('已注册且谓词为真 → 预览就绪后渲染在合入审阅内，ctx 携带 runId / cardKey / 当前合入目标', async () => {
    registerUiExtension<MergeReviewPanelContext>({ id: 'probe.merge', module: PROBE, slot: 'merge-review.panel', order: 1, when: probeWhen(), Component: Probe });
    enable(PROBE);
    const dialog = await renderReview();
    const probe = await within(dialog).findByTestId('probe-merge');
    expect(probe.dataset).toMatchObject({ run: RUN_ID, cardKey: 'TC-01', card: 'card-1', target: 'project' });
  });

  it('未注册 / 谓词为假 / enabledModules 缺该模块 → 不渲染', async () => {
    enable(PROBE);
    let dialog = await renderReview();
    expect(dialog.querySelector('[data-slot="merge-review.panel"]')).toBeNull();
    cleanup();

    registerUiExtension<MergeReviewPanelContext>({
      id: 'probe.merge',
      module: PROBE,
      slot: 'merge-review.panel',
      order: 1,
      when: probeWhen((ctx) => ctx.worktreeRef !== null),
      Component: Probe,
    });
    dialog = await renderReview();
    expect(within(dialog).queryByTestId('probe-merge')).toBeNull();
    cleanup();

    unregisterUiExtension('probe.merge');
    registerUiExtension<MergeReviewPanelContext>({ id: 'probe.merge', module: PROBE, slot: 'merge-review.panel', order: 1, when: probeWhen(), Component: Probe });
    enable('isolation');
    dialog = await renderReview();
    expect(within(dialog).queryByTestId('probe-merge')).toBeNull();
  });
});

/* ───────────────────────── settings.section ───────────────────────── */

describe("'settings.section' · 设置页签（PolicySettingsTab 尾部）", () => {
  function Probe({ ctx }: SlotExtensionProps<'settings.section'>) {
    return <section data-testid="probe-settings" data-readonly={String(ctx.readOnly)} data-project={ctx.projectId} />;
  }

  function renderSettings() {
    act(() =>
      usePolicyStore.setState({
        status: 'ready',
        profile: { id: 'standard', active: true, rules: { placementRules: [] }, passthroughAllowlist: {}, updatedAt: T0 },
        error: null,
      }),
    );
    return render(<PolicySettingsTab />);
  }

  it('已注册且谓词为真 → 渲染在设置页签尾部，ctx 携带 readOnly / projectId', () => {
    registerUiExtension<SettingsSectionContext>({ id: 'probe.settings', module: PROBE, slot: 'settings.section', order: 1, when: probeWhen(), Component: Probe });
    enable(PROBE);
    const { container } = renderSettings();
    const probe = screen.getByTestId('probe-settings');
    expect(probe.dataset).toMatchObject({ readonly: 'false', project: PROJECT_ID });
    const tab = container.querySelector('.pol-tab');
    expect(tab?.lastElementChild?.contains(probe)).toBe(true);
  });

  it('未注册 / 谓词为假 / enabledModules 缺该模块 → 不渲染', () => {
    enable(PROBE);
    renderSettings();
    expect(document.querySelector('[data-slot="settings.section"]')).toBeNull();
    cleanup();

    registerUiExtension<SettingsSectionContext>({ id: 'probe.settings', module: PROBE, slot: 'settings.section', order: 1, when: probeWhen((ctx) => ctx.readOnly), Component: Probe });
    renderSettings();
    expect(screen.queryByTestId('probe-settings')).toBeNull();
    cleanup();

    unregisterUiExtension('probe.settings');
    registerUiExtension<SettingsSectionContext>({ id: 'probe.settings', module: PROBE, slot: 'settings.section', order: 1, when: probeWhen(), Component: Probe });
    enable('context');
    renderSettings();
    expect(screen.queryByTestId('probe-settings')).toBeNull();
  });
});

/* ───────────────────────── topbar.capsule ───────────────────────── */

describe("'topbar.capsule' · TopBar", () => {
  function Probe({ ctx }: SlotExtensionProps<'topbar.capsule'>) {
    return (
      <button type="button" data-testid="probe-capsule" data-run={ctx.activeRunId ?? ''} data-reason={ctx.smdp?.reason ?? ''} onClick={() => ctx.openSeatSection('TC-01')}>
        探针胶囊
      </button>
    );
  }

  function seedRun(patch: Partial<OrchestrationRunView> = {}): void {
    act(() => useOrchestrationStore.getState().applyRunEvent(run(patch)));
  }

  /** 顶栏插槽宿主是懒加载 chunk：等它加载并完成首轮渲染。 */
  async function settleCapsuleHost(): Promise<void> {
    await act(async () => {
      await import('../components/layout/TopbarCapsules');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('已注册且谓词为真 → 渲染在顶栏右区，ctx 携带当前运行与独立性评估；openSeatSection 写入一次性请求并切到画布', async () => {
    registerUiExtension<TopbarCapsuleContext>({
      id: 'probe.capsule',
      module: PROBE,
      slot: 'topbar.capsule',
      order: 1,
      when: probeWhen((ctx) => ctx.activeRunId !== null && ctx.smdp !== null),
      Component: Probe,
    });
    enable(PROBE);
    seedRun();
    render(<TopBar />);
    const probe = await screen.findByTestId('probe-capsule', {}, { timeout: 5000 });
    expect(probe.closest('.tb-right')).not.toBeNull();
    expect(probe.dataset).toMatchObject({ run: RUN_ID, reason: '评审与执行同属一个模型族' });
    expect(useUiStore.getState().view).toBe('chat');
    fireEvent.click(probe);
    expect(useUiStore.getState().view).toBe('canvas');
    expect(useUiStore.getState().seatSectionRequest).toEqual({ templateId: BUILTIN_WORKFLOW_ID, cardKey: 'TC-01' });
    // 胶囊不阻断顶栏其余操作
    for (const button of screen.getByTestId('topbar').querySelectorAll('button')) expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it('未注册 / 谓词为假（无运行、未产出评估）/ enabledModules 缺该模块 → 不渲染', async () => {
    enable(PROBE);
    seedRun();
    render(<TopBar />);
    await settleCapsuleHost();
    expect(document.querySelector('[data-slot="topbar.capsule"]')).toBeNull();
    cleanup();

    registerUiExtension<TopbarCapsuleContext>({
      id: 'probe.capsule',
      module: PROBE,
      slot: 'topbar.capsule',
      order: 1,
      when: probeWhen((ctx) => ctx.activeRunId !== null && ctx.smdp !== null),
      Component: Probe,
    });
    act(() => resetOrchestrationStore());
    render(<TopBar />);
    await settleCapsuleHost();
    expect(screen.queryByTestId('probe-capsule')).toBeNull();
    cleanup();

    seedRun({ smdp: null });
    render(<TopBar />);
    await settleCapsuleHost();
    expect(screen.queryByTestId('probe-capsule')).toBeNull();
    cleanup();

    seedRun();
    enable('smdp');
    render(<TopBar />);
    await settleCapsuleHost();
    expect(screen.queryByTestId('probe-capsule')).toBeNull();
  });
});

/* ───────────────────────── nodes-modal.tab ───────────────────────── */

describe("'nodes-modal.tab' · NodesModal", () => {
  const TAB_ID = 'probe.tab';
  const hidden = { value: false };

  function ProbeTab({ ctx }: SlotExtensionProps<'nodes-modal.tab'>) {
    if (ctx.part === 'label') return <span data-testid="probe-label" data-active={ctx.activeTabId}>探针页</span>;
    return (
      <div data-testid="probe-panel" data-part={ctx.part} data-active={ctx.activeTabId} data-device={ctx.selectedDeviceId ?? ''}>
        <button type="button" onClick={() => ctx.selectDevice('dev-2')}>
          选择设备 dev-2
        </button>
        <button type="button" onClick={() => ctx.selectDevice(null)}>
          全部设备
        </button>
        <button type="button" onClick={() => ctx.selectTab('aliases')}>
          前往模型映射
        </button>
      </div>
    );
  }

  function registerProbe(): () => void {
    return registerUiExtension<NodesModalTabContext>({
      id: TAB_ID,
      module: PROBE,
      slot: 'nodes-modal.tab',
      order: 1,
      when: probeWhen((ctx) => ctx.projectId !== 'p-hidden' && !hidden.value),
      Component: ProbeTab,
    });
  }

  function dialog(): HTMLElement {
    return screen.getByRole('dialog');
  }

  function activeTab(): string | null {
    return dialog().getAttribute('data-nodes-tab');
  }

  function probeTab(): HTMLElement {
    return within(dialog()).getByRole('tab', { name: '探针页' });
  }

  beforeEach(() => {
    hidden.value = false;
  });

  it('已注册且谓词为真：页签栏以 part = label 渲染标题，内容区只对当前页签以 part = panel 渲染；selectTab 切换', () => {
    registerProbe();
    enable(PROBE);
    render(<NodesModal />);
    expect(activeTab()).toBe('pool');
    const label = screen.getByTestId('probe-label');
    expect(probeTab().contains(label)).toBe(true);
    expect(probeTab().getAttribute('aria-selected')).toBe('false');
    expect(screen.queryByTestId('probe-panel')).toBeNull();

    fireEvent.click(probeTab());
    expect(activeTab()).toBe(TAB_ID);
    expect(probeTab().getAttribute('aria-selected')).toBe('true');
    const panel = screen.getByTestId('probe-panel');
    expect(panel.dataset).toMatchObject({ part: 'panel', active: TAB_ID });
    expect(screen.getByTestId('probe-label').dataset.active).toBe(TAB_ID);
    expect(panel.closest('[role="tabpanel"]')?.getAttribute('aria-labelledby')).toBe(probeTab().id);

    fireEvent.click(within(panel).getByRole('button', { name: '前往模型映射' }));
    expect(activeTab()).toBe('aliases');
    expect(screen.queryByTestId('probe-panel')).toBeNull();
  });

  it('设备选中双向联动：扩展页选择设备回写宿主，宿主状态在切换页签后仍是同一选中', () => {
    registerProbe();
    enable(PROBE);
    render(<NodesModal initialTab={TAB_ID} />);
    expect(activeTab()).toBe(TAB_ID);
    expect(dialog().hasAttribute('data-selected-device')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '选择设备 dev-2' }));
    expect(dialog().getAttribute('data-selected-device')).toBe('dev-2');
    expect(screen.getByTestId('probe-panel').dataset.device).toBe('dev-2');

    fireEvent.click(within(dialog()).getByRole('tab', { name: '设备状态' }));
    expect(activeTab()).toBe('pool');
    expect(dialog().getAttribute('data-selected-device')).toBe('dev-2');
    fireEvent.click(probeTab());
    expect(screen.getByTestId('probe-panel').dataset.device).toBe('dev-2');
    fireEvent.click(screen.getByRole('button', { name: '全部设备' }));
    expect(dialog().hasAttribute('data-selected-device')).toBe(false);
  });

  it('激活的扩展页签被注销 → 回落到第一个内置页签且不抛错', () => {
    const unregister = registerProbe();
    enable(PROBE);
    render(<NodesModal initialTab={TAB_ID} />);
    expect(activeTab()).toBe(TAB_ID);
    act(() => unregister());
    expect(activeTab()).toBe('pool');
    expect(within(dialog()).queryByRole('tab', { name: '探针页' })).toBeNull();
    expect(within(dialog()).getByRole('tab', { name: '设备状态' }).getAttribute('aria-selected')).toBe('true');
  });

  it('所属模块卸载（enabledModules 不再含该模块）→ 回落到第一个内置页签且不抛错', () => {
    registerProbe();
    enable(PROBE);
    render(<NodesModal initialTab={TAB_ID} />);
    expect(activeTab()).toBe(TAB_ID);
    enable('drivers');
    expect(activeTab()).toBe('pool');
    expect(within(dialog()).queryByRole('tab', { name: '探针页' })).toBeNull();
  });

  it('when 变假 → 回落到第一个内置页签且不抛错', () => {
    registerProbe();
    enable(PROBE);
    render(<NodesModal initialTab={TAB_ID} />);
    expect(activeTab()).toBe(TAB_ID);
    act(() => useWorkspaceStore.setState({ activeProjectId: 'p-hidden' }));
    expect(activeTab()).toBe('pool');
    expect(within(dialog()).queryByRole('tab', { name: '探针页' })).toBeNull();
  });

  it('未注册 / enabledModules 缺该模块 → 不出现扩展页签', () => {
    enable(PROBE);
    render(<NodesModal />);
    expect(within(dialog()).queryByRole('tab', { name: '探针页' })).toBeNull();
    cleanup();
    registerProbe();
    enable('drivers');
    render(<NodesModal />);
    expect(within(dialog()).queryByRole('tab', { name: '探针页' })).toBeNull();
    expect(within(dialog()).getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['设备状态', '角色与席位', '安全策略']);
  });

  it('经 openNodesTab 以扩展页签 id 发起的导航请求可被消费（模态已打开时原地切换；未打开时随打开生效）', () => {
    registerProbe();
    enable(PROBE);
    render(<NodesModal />);
    expect(activeTab()).toBe('pool');
    act(() => openNodesTab(TAB_ID));
    expect(activeTab()).toBe(TAB_ID);
    expect(consumeNodesTabRequest()).toBeNull();
    cleanup();

    act(() => openNodesTab(TAB_ID));
    expect(useUiStore.getState().modal).toBe('nodes');
    render(<NodesModal />);
    expect(activeTab()).toBe(TAB_ID);
    expect(consumeNodesTabRequest()).toBeNull();
  });
});

/* ───────────────────────── 顶栏宿主的纯函数 ───────────────────────── */

describe('顶栏胶囊宿主 · 运行选择与席位定位目标', () => {
  it('pickTopbarRun：当前会话中最近的进行中运行；没有进行中的运行时取最近一次运行；无会话为 null', async () => {
    const { pickTopbarRun } = await import('../components/layout/TopbarCapsules');
    const done = run({ id: 'run-done', state: 'completed', createdAt: T0 + 3000 });
    const active = run({ id: 'run-active', state: 'execution', createdAt: T0 + 1000 });
    const other = run({ id: 'run-other', sessionId: 's-other', state: 'execution', createdAt: T0 + 9000 });
    const runs = { [done.id]: done, [active.id]: active, [other.id]: other };
    expect(pickTopbarRun(runs, SESSION_ID)?.id).toBe('run-active');
    expect(pickTopbarRun({ [done.id]: done }, SESSION_ID)?.id).toBe('run-done');
    expect(pickTopbarRun(runs, null)).toBeNull();
    expect(pickTopbarRun(runs, 's-none')).toBeNull();
  });

  it('seatTargetOfRun：模板 + 最近评审步骤的节点；指定任务卡时交给画布按该卡解析；自定义流程无评审步骤时取第一个交叉审阅节点', async () => {
    const { seatTargetOfRun, smdpOfRun } = await import('../components/layout/TopbarCapsules');
    const steps = [
      { kind: 'r1_review', role: 'claude', workflowNodeId: null },
      { kind: 'execute', role: 'codex', workflowNodeId: null },
      { kind: 'r2_review', role: 'gemini', workflowNodeId: null },
    ] as unknown as OrchestrationRunView['steps'];
    expect(seatTargetOfRun(run({ steps }))).toEqual({ templateId: BUILTIN_WORKFLOW_ID, nodeId: 'gemini' });
    expect(seatTargetOfRun(run({ steps }), 'TC-01')).toEqual({ templateId: BUILTIN_WORKFLOW_ID, cardKey: 'TC-01' });
    const template = {
      id: 'wf-mine',
      builtin: false,
      nodes: [
        { id: 'plan', kind: 'proposal' },
        { id: 'check', kind: 'review' },
      ],
    } as unknown as NonNullable<OrchestrationRunView['workflowTemplate']>;
    expect(seatTargetOfRun(run({ workflowId: 'wf-mine', workflowTemplate: template }))).toEqual({ templateId: 'wf-mine', nodeId: 'check' });
    // 独立性评估：同一运行的事件优先于运行快照
    const evented = run({ smdpEvent: { runId: RUN_ID, smdp: { ...SMDP, sameFamily: false, familyCount: 2 } } } as Partial<OrchestrationRunView>);
    expect(smdpOfRun(evented)?.familyCount).toBe(2);
    expect(smdpOfRun(run())?.familyCount).toBe(1);
    expect(smdpOfRun(null)).toBeNull();
  });
});

/* ───────────────────────── 内核插槽注册表零改动 ───────────────────────── */

describe('M1-F05 · src/kernel/extensions.ts 零改动', () => {
  it('内容与 W4 闸门基线（385f371）逐字一致：插槽集合、UiExtension 字段与注册校验语义均未改动', async () => {
    const fsSpec = 'node:fs';
    const urlSpec = 'node:url';
    const cryptoSpec = 'node:crypto';
    const fs = (await import(/* @vite-ignore */ fsSpec)) as { readFileSync(path: string, encoding: 'utf8'): string };
    const url = (await import(/* @vite-ignore */ urlSpec)) as { fileURLToPath(url: string): string };
    const crypto = (await import(/* @vite-ignore */ cryptoSpec)) as {
      createHash(algorithm: 'sha256'): { update(text: string): { digest(encoding: 'hex'): string } };
    };
    const rel = './extensions.ts';
    const source = fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8').replace(/\r\n/g, '\n');
    expect(crypto.createHash('sha256').update(source).digest('hex')).toBe('0e46c6af6c5d3c40fd4f7b233d659f526ad27870759fae2507ef5f14631d0e8b');
  });
});
