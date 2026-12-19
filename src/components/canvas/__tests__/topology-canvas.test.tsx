/**
 * TopologyCanvas 蓝图常态（V1.1 M0 · 画布正名）与 FA-01 双主题零颜色字面量测试。
 *
 * 覆盖：
 * - 没有编排运行时直接渲染 6 节点蓝图画板（DagBoard mode="blueprint"）：标题「编排画布 · 蓝图」、模块卡抬头为
 *   「角色 · 职责」标签（不含 MOD-00 / DISPATCHER 等内部代号）、R1 / R2 / R3 审查开关；静态空态占位
 *   （就绪通道 / 区域标签）已删除；不渲染任何启用本机 Claude 的入口。
 * - 模块卡状态胶囊来自 cliStatus store（与侧栏胶囊同口径；Claude 卡 = 远端算力池胶囊 `claude@remote`），数据未到时为
 *   「读取中…」，别名快照未就绪时没有「配置」入口。
 * - 底部快速开始：返回对话工作台 / 打开设备与模型的回调与缺省动作（ui.view = chat、ui.modal = nodes）。
 * - 不限轮评审门（M0-F03 · F03 R1 m1）：自定义流程中审阅门 `maxRounds === 0` 时，CustomDagView 在该审阅节点卡头渲染
 *   不限轮警示徽标（`data-unlimited-rounds="true"`），画板上方常驻 `cdag-unlimited-note` 成本 / 人工监督提醒（蓝图与实时均显示）。
 * - FA-01：暗 / 亮双主题下渲染看板与画布，DOM 中没有任何内联颜色字面量；涉及的源文件零颜色字面量。
 *
 * 设备 / 传输样本为中立值（本机 local、远端 remote-mac-a、缺省远端传输 ssh；与 src/ipc/mock/fixtures.ts 同口径）。
 * IPC 经 vi.mock 替换 src/ipc/client 与 src/ipc/events（不引用开发态 mock 目录，G0）。
 */

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CliStatus,
  NodeStatus,
  ReviewGateSpec,
  StepView,
  WorkflowEdge,
  WorkflowNode,
  WorkflowTemplateSpec,
} from '../../../ipc/types';
import { resetChatStore } from '../../../state/chat';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { POLICY_DENIED_REASON } from '../../../state/nodes';
import { readInitialWorkspace, useWorkspaceStore } from '../../../state/projects';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { WorkBoard } from '../../board/WorkBoard';
import { CustomDagView, UNLIMITED_ROUNDS_BADGE } from '../CustomDagView';
import * as canvasModule from '../TopologyCanvas';
import { BLUEPRINT_QUICKSTART, TopologyCanvas } from '../TopologyCanvas';
import { GATE_UNLIMITED_NOTE } from '../workflowModel';

vi.mock('../../../ipc/client', () => ({
  ipc: { cliStatus: vi.fn(), nodeStatus: vi.fn() },
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('../../../ipc/events', () => ({
  useIpcEvent: () => undefined,
}));

const T = Date.UTC(2026, 10, 25, 3, 0, 0);

function cliRow(executable: string, patch: Partial<CliStatus> = {}): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: `D:\\bin\\${executable}.exe`,
    programKind: 'exe',
    version: `${executable} 1.0`,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...patch,
  };
}

const CLI: CliStatus[] = [
  cliRow('agy'),
  cliRow('codex', { runningSpans: 1 }),
  cliRow('claude', { localEnabled: false, disabledReason: POLICY_DENIED_REASON, state: 'unknown', version: null, lastProbeAt: null }),
  // 缺省远端传输在 cli_status 中的通道行（executable = 传输 ID）
  cliRow('ssh'),
];

const NODES: NodeStatus[] = [
  {
    id: 'local',
    display: 'Local',
    runner: 'local',
    enabled: true,
    online: true,
    agents: ['agy', 'codex'],
    providers: ['google', 'openai'],
    runningSpans: 1,
    lastProbeAt: T,
    detail: null,
  },
  {
    id: 'remote-mac-a',
    display: 'remote-mac-a',
    runner: 'ssh',
    enabled: true,
    online: true,
    agents: ['claude'],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
  },
];

function nodeEl(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.dag-board [data-node="${id}"]`);
  if (!el) throw new Error(`模块卡 ${id} 未渲染`);
  return el;
}

function nodeState(id: string): string | null {
  return nodeEl(id).querySelector(`[data-node-state="${id}"]`)?.textContent ?? null;
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  resetUiStore({ search: '', storage: null });
  resetCliStatusStore();
  resetChatStore();
  useWorkspaceStore.setState(readInitialWorkspace({ search: '', storage: null }));
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-theme');
});

describe('TopologyCanvas · 蓝图常态（无编排运行）', () => {
  it('标题「编排画布 · 蓝图」+ 6 节点画板（角色 · 职责标签）+ R1 / R2 / R3 开关 + 底部快速开始', () => {
    useCliStatusStore.setState({ status: 'ready', cli: CLI, nodes: NODES });
    render(<TopologyCanvas />);
    expect(document.querySelector('[data-canvas-mode="blueprint"]')).not.toBeNull();
    const region = screen.getByRole('region', { name: '编排画布 · 蓝图' });
    expect(within(region).getByRole('heading', { level: 2, name: '编排画布 · 蓝图' })).toBeTruthy();

    const board = within(region).getByRole('group', { name: '编排拓扑 · 6 个参数舱模块' });
    expect(board.getAttribute('data-mode')).toBe('blueprint');
    expect(board.getAttribute('data-live')).toBe('false');
    const nodes = Array.from(board.querySelectorAll<HTMLElement>('.dag-node'));
    expect(nodes.map((el) => el.getAttribute('data-node'))).toEqual(['controller', 'claude', 'gemini', 'assign', 'codex', 'guard']);
    expect(nodes.map((el) => el.querySelector('.node-mod-id')?.textContent)).toEqual([
      '中控 · 调度与汇报',
      '主控 · 架构与综合',
      '协同 · 独立互审',
      '派发 · 任务流转',
      '执行 · 沙箱实现',
      '护栏 · 交付审查',
    ]);
    expect(board.textContent).not.toMatch(/MOD-0\d|DISPATCHER|PRIMARY LEAD|CO-REVIEWER|ASSIGN TASKS|R3 FUSE/);

    // 模块卡状态胶囊与侧栏 CLI 胶囊同源（Claude 卡 = 远端算力池胶囊：唯一的远端节点在线）
    expect(nodeState('controller')).toBe('就绪');
    expect(nodeState('claude')).toBe('在线');
    expect(nodeState('codex')).toBe('运行 1');
    expect(nodeState('assign')).toBe('等待签发');
    expect(nodeState('guard')).toBe('上限 2 轮');

    // 审查开关：蓝图常态即可切换（按当前审查配置，没有「下次生效」标注）
    const switches = within(board).getAllByRole('switch');
    expect(switches.map((el) => el.getAttribute('data-gate')).sort()).toEqual(['r1', 'r2', 'r3']);
    expect(switches.map((el) => el.getAttribute('aria-checked'))).toEqual(['true', 'true', 'true']);
    expect(within(board).queryByText('下次生效')).toBeNull();

    // 静态占位已删除：没有就绪通道 / 区域标签 / M2 字样
    expect(document.querySelector('[data-channel]')).toBeNull();
    expect(screen.queryByText(/M1 就绪通道|M2 启用|编排拓扑画布/)).toBeNull();
    expect(canvasModule).not.toHaveProperty('TOPOLOGY_CHANNELS');
    expect(canvasModule).not.toHaveProperty('M2_ZONES');

    const foot = screen.getByRole('group', { name: '快速开始' });
    expect(within(foot).getByText(BLUEPRINT_QUICKSTART)).toBeTruthy();
    expect(within(foot).getAllByRole('button').map((b) => b.textContent)).toEqual(['返回对话工作台', '打开设备与模型']);
    expect(foot.querySelector('[data-scene="canvas-idle"]')).not.toBeNull();
    // 蓝图不显示回放控制岛
    expect(screen.queryByRole('group', { name: '画布控制岛' })).toBeNull();
  });

  it('数据未到：模块卡状态为「读取中…」；别名快照未就绪时没有「配置」入口；没有任何启用本机 Claude 的入口', () => {
    render(<TopologyCanvas />);
    expect(nodeState('controller')).toBe('读取中…');
    expect(nodeState('claude')).toBe('读取中…');
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: /启用/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^配置 / })).toBeNull();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['返回对话工作台', '打开设备与模型']);
  });

  it('跳转回调：返回对话工作台 / 打开设备与模型', () => {
    const onBack = vi.fn();
    const onOpen = vi.fn();
    render(<TopologyCanvas onBackToChat={onBack} onOpenNodes={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: /返回对话工作台/ }));
    fireEvent.click(screen.getByRole('button', { name: /打开设备与模型/ }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().modal).toBeNull(); // 传入回调时不走缺省动作
  });

  it('缺省动作：打开设备与模型 → ui.modal = nodes；返回 → ui.view = chat', () => {
    useUiStore.setState({ view: 'canvas' });
    render(<TopologyCanvas />);
    fireEvent.click(screen.getByRole('button', { name: /打开设备与模型/ }));
    expect(useUiStore.getState().modal).toBe('nodes');
    fireEvent.click(screen.getByRole('button', { name: /返回对话工作台/ }));
    expect(useUiStore.getState().view).toBe('chat');
  });
});

/* ───────────────────────── 不限轮评审门（M0-F03 · F03 R1 m1） ───────────────────────── */

function flowNode(id: string, label: string, kind: WorkflowNode['kind'], y: number): WorkflowNode {
  return {
    id,
    label,
    kind,
    slot: null,
    writePermission: kind === 'execute' ? 'sandbox_write' : 'read_only',
    promptTemplate: `${label}的职责`,
    binding: null,
    x: 0,
    y,
  };
}

function flowEdge(from: string, to: string, condition: WorkflowEdge['condition'] = null): WorkflowEdge {
  return { id: `${from}-${to}${condition === 'on_reject' ? '-reject' : ''}`, from, to, condition, label: null };
}

/** 方案设计 → 交叉审阅 → 最终汇报；交叉审阅不通过时退回方案设计（门禁最多 maxRounds 轮，0 = 不限）。 */
function reviewFlow(maxRounds: number): WorkflowTemplateSpec {
  const gate: ReviewGateSpec = {
    id: 'check-design',
    label: '交叉审阅',
    reviewNodeId: 'check',
    targetNodeId: 'design',
    maxRounds,
    onExhausted: 'halt_for_user',
  };
  return {
    id: `wf-review-${maxRounds}`,
    name: '评审流程',
    description: '',
    builtin: false,
    dispatcher: { enabled: true, summaryModel: null, effort: null },
    nodes: [
      flowNode('design', '方案设计', 'proposal', 0),
      flowNode('check', '交叉审阅', 'review', 150),
      flowNode('report', '最终汇报', 'summarize', 300),
    ],
    edges: [flowEdge('design', 'check'), flowEdge('check', 'report', 'on_approve'), flowEdge('check', 'design', 'on_reject')],
    gates: [gate],
    isolation: { execution: 'sandbox', writeIsolation: 'write_lock' },
    updatedAt: 0,
  };
}

function flowStep(seq: number, workflowNodeId: string, state: StepView['state']): StepView {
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
  };
}

function cdagNode(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.cdag-board [data-node="${id}"]`);
  if (!el) throw new Error(`自定义流程节点 ${id} 未渲染`);
  return el;
}

/** 不限轮门禁的完整提醒（节点徽标的悬停 / 无障碍描述）。 */
const UNLIMITED_TITLE = `${UNLIMITED_ROUNDS_BADGE}：${GATE_UNLIMITED_NOTE}`;

describe('CustomDagView · 不限轮评审门（F03 R1 m1）', () => {
  it('maxRounds === 0（蓝图）：审阅节点 data-unlimited-rounds="true" + 不限轮徽标；画板上方常驻 cdag-unlimited-note 成本 / 人工监督警示', () => {
    expect(UNLIMITED_ROUNDS_BADGE).toBe('不限轮数 · 注意调用成本 / 需人工监督');
    expect(GATE_UNLIMITED_NOTE).toContain('成本');
    expect(GATE_UNLIMITED_NOTE).toContain('人工监督');

    render(<CustomDagView template={reviewFlow(0)} mode="blueprint" />);
    const check = cdagNode('check');
    expect(check.getAttribute('data-unlimited-rounds')).toBe('true');
    for (const id of ['design', 'report']) expect(cdagNode(id).hasAttribute('data-unlimited-rounds')).toBe(false);
    expect(document.querySelectorAll('[data-unlimited-rounds="true"]')).toHaveLength(1);

    // 卡头警示徽标：没有其他徽标时显示短句，完整提醒在悬停与无障碍描述
    const badge = check.querySelector<HTMLElement>('[data-unlimited="check"]');
    expect(badge).not.toBeNull();
    expect(badge?.getAttribute('role')).toBe('note');
    expect(badge?.classList.contains('cdag-unlimited')).toBe(true);
    expect(badge?.closest('.node-strip')).not.toBeNull();
    expect(badge?.textContent).toBe('不限轮 · 注意成本');
    expect(badge?.getAttribute('title')).toBe(UNLIMITED_TITLE);
    expect(badge?.getAttribute('aria-label')).toBe(UNLIMITED_TITLE);

    // 常驻提示：列出不限轮门禁所在的审阅节点，并附成本与人工监督提醒
    const note = screen.getByTestId('cdag-unlimited-note');
    expect(note.getAttribute('role')).toBe('note');
    expect(note.classList.contains('cdag-unlimited-note')).toBe(true);
    expect(note.querySelector('strong')?.textContent).toBe(UNLIMITED_ROUNDS_BADGE);
    expect(note.textContent).toContain(`${UNLIMITED_ROUNDS_BADGE}：交叉审阅的审阅门禁不限退回轮数。${GATE_UNLIMITED_NOTE}`);

    // 门禁徽章同步标注不限
    const gateBadge = document.querySelector<HTMLElement>('[data-gate-id="check-design"]');
    expect(gateBadge?.getAttribute('data-max-rounds')).toBe('0');
    expect(gateBadge?.classList.contains('is-unlimited')).toBe(true);
  });

  it('实时跟随：不限轮提示仍常驻；卡头已有状态胶囊时徽标收为「不限」，完整提醒保留在悬停 / 无障碍描述', () => {
    render(
      <CustomDagView
        template={reviewFlow(0)}
        mode="live"
        steps={[flowStep(1, 'design', 'done'), flowStep(2, 'check', 'running')]}
      />,
    );
    const check = cdagNode('check');
    expect(check.getAttribute('data-unlimited-rounds')).toBe('true');
    expect(check.querySelector('[data-node-state="check"]')).not.toBeNull();
    const badge = check.querySelector<HTMLElement>('[data-unlimited="check"]');
    expect(badge?.textContent).toBe('不限');
    expect(badge?.getAttribute('aria-label')).toBe(UNLIMITED_TITLE);
    expect(screen.getByTestId('cdag-unlimited-note').textContent).toContain(GATE_UNLIMITED_NOTE);
  });

  it('对照：maxRounds > 0 时不渲染不限轮徽标、data-unlimited-rounds 与常驻提示', () => {
    render(<CustomDagView template={reviewFlow(2)} mode="blueprint" />);
    expect(screen.queryByTestId('cdag-unlimited-note')).toBeNull();
    expect(document.querySelector('[data-unlimited-rounds]')).toBeNull();
    expect(document.querySelector('[data-unlimited]')).toBeNull();
    expect(document.querySelector('[data-gate-id="check-design"]')?.classList.contains('is-unlimited')).toBe(false);
  });
});

/* ───────────────────────── FA-01：双主题零颜色字面量 ───────────────────────── */

// 用字符串拼接构造模式，避免本测试源码自身被 fe-lint-tokens 当成颜色字面量
const HEX_LITERAL = new RegExp('#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-z_-])', 'i');
const FUNC_LITERAL = new RegExp('\\b(?:rg' + 'ba?|hs' + 'la?)\\s*\\(', 'i');

function hasColorLiteral(text: string): boolean {
  return HEX_LITERAL.test(text) || FUNC_LITERAL.test(text);
}

/** FE-08 新增 / 改动的源文件（相对本测试文件）。 */
const FE08_SOURCES: readonly string[] = [
  '../../../styles/board.css',
  '../../../styles/layout.css',
  '../TopologyCanvas.tsx',
  '../../board/WorkBoard.tsx',
  '../../board/boardModel.ts',
  '../../common/Unrecorded.tsx',
  '../../layout/MainStage.tsx',
];

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/**
 * 读取源文件原文。tsconfig 只加载 vite/client 类型（不引入 @types/node，避免改变全局 setTimeout 等类型），
 * 因此 node 内置模块以非字面量说明符动态导入（vitest 运行在 Node 中，可直接加载内置模块）。
 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

describe('FA-01 · 暗 / 亮双主题零颜色字面量', () => {
  it('自检：检测模式能识别颜色字面量', () => {
    expect(hasColorLiteral('color: #' + 'fff;')).toBe(true);
    expect(hasColorLiteral('background: ' + 'rg' + 'ba(0, 0, 0, 0.4)')).toBe(true);
    expect(hasColorLiteral('color: var(--text-muted); background: color-mix(in srgb, var(--signal) 5%, transparent)')).toBe(
      false,
    );
    expect(hasColorLiteral('#app-root')).toBe(false);
  });

  it.each(['dark', 'light'])('%s 主题：看板与画布的 DOM 不含任何内联颜色字面量', (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    useCliStatusStore.setState({ status: 'ready', cli: CLI, nodes: NODES });
    const { container } = render(
      <>
        <WorkBoard />
        <TopologyCanvas />
      </>,
    );
    expect(document.documentElement.getAttribute('data-theme')).toBe(theme);
    const elements = Array.from(container.querySelectorAll('*'));
    expect(elements.length).toBeGreaterThan(50);
    for (const el of elements) {
      const style = el.getAttribute('style');
      if (style) expect(hasColorLiteral(style), `${el.tagName} style="${style}"`).toBe(false);
      for (const attr of ['fill', 'stroke', 'color', 'bgcolor']) {
        const value = el.getAttribute(attr);
        if (value !== null) expect(['none', 'currentColor']).toContain(value);
      }
    }
  });

  it.each(FE08_SOURCES)('源文件零颜色字面量：%s', async (rel) => {
    const source = await readSource(rel);
    expect(source.length).toBeGreaterThan(500); // 防止读到空内容而误判通过
    const hits = source.split(/\r?\n/).filter((line) => hasColorLiteral(line));
    expect(hits).toEqual([]);
  });
});
