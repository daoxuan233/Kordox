/**
 * 开发态 mock 的 URL 参数解析：`?theme=&stage=&sidebar=&drawer=`（CP §8.1；Edge headless 截图用）。
 *
 *   theme   = dark | light | system                         （默认 dark）
 *   stage   = 见 MOCK_STAGES                                 （默认 chat）
 *   sidebar = open | collapsed（亦接受 expanded/closed/1/0/true/false）（默认 open）
 *   drawer  = closed | artifact | files（亦接受 open/1 → artifact、none/0 → closed）（默认 closed）
 *
 * 无法识别的取值回落到默认值，并记录在 warnings 中（不抛错，保证截图脚本不中断）。
 */

import { M2_STAGE_VIEWS, type DevUiHints, type DrawerHint, type MockStage, type ThemePreference, type UiView } from '../types';

export const M2_MOCK_STAGES = [
  'orch-planning', 'orch-d4-off', 'orch-r2-returned', 'orch-r3-fuse', 'orch-done',
  'board-timeline', 'board-table', 'board-only-wait', 'canvas-live', 'canvas-gates-off', 'empty-illustrations',
] as const satisfies readonly (keyof typeof M2_STAGE_VIEWS)[];

export const MOCK_STAGES = [
  'chat',
  'empty',
  'running',
  'failed',
  'board',
  'canvas',
  'remote-running',
  'remote-unknown',
  'u01-locked',
  'm4-guard',
  ...M2_MOCK_STAGES,
  'onboarding',
  'no-plugins',
] as const satisfies readonly MockStage[];

export const MOCK_STAGES_EXHAUSTIVE: [Exclude<MockStage, (typeof MOCK_STAGES)[number]>] extends [
  never,
]
  ? true
  : never = true;

export interface StageSpec {
  view: UiView;
  openModal: 'nodes' | null;
  summary: string;
}

export const STAGE_SPECS: Record<MockStage, StageSpec> = {
  chat: { view: 'chat', openModal: null, summary: '默认：2 个项目，已完成的本机单轮对话' },
  empty: { view: 'chat', openModal: null, summary: '空态：尚未登记任何项目' },
  running: { view: 'chat', openModal: null, summary: '本机 controller · hydrogen · low 运行中' },
  failed: {
    view: 'chat',
    openModal: null,
    summary: 'agy 返回 FAILED_PRECONDITION → AGY_PROXY_PRECONDITION',
  },
  board: { view: 'board', openModal: null, summary: '工作看板 M1 子集（CLI 与节点状态矩阵）' },
  canvas: { view: 'canvas', openModal: null, summary: '编排画布空态（M2 启用）' },
  'remote-running': {
    view: 'chat',
    openModal: null,
    summary: 'Claude · opus · xhigh @ mac-1 远端执行中（已拿到 remoteTaskId）',
  },
  'remote-unknown': {
    view: 'chat',
    openModal: null,
    summary: '远端 span 超时：remoteState = unknown，可由用户手动取消远端任务',
  },
  'u01-locked': {
    view: 'chat',
    openModal: 'nodes',
    summary: 'U-01 锁定：本机 Claude 已禁用；本机运行 Claude 被 LOCAL_ANTHROPIC_FORBIDDEN 拒绝',
  },
  'orch-planning': { view: M2_STAGE_VIEWS['orch-planning'], openModal: null, summary: 'Claude / Gemini 双提案并行中' },
  'orch-d4-off': { view: M2_STAGE_VIEWS['orch-d4-off'], openModal: null, summary: '审阅总闸关闭，保留 Gemini 独立提案' },
  'orch-r2-returned': { view: M2_STAGE_VIEWS['orch-r2-returned'], openModal: null, summary: 'R2 退回，等待任务卡决策' },
  'orch-r3-fuse': { view: M2_STAGE_VIEWS['orch-r3-fuse'], openModal: null, summary: 'R3 两轮触顶，等待熔断决策' },
  'orch-done': { view: M2_STAGE_VIEWS['orch-done'], openModal: null, summary: '单出口汇报，附幕后原话和沙箱产出' },
  'm4-guard': { view: 'chat', openModal: null, summary: '安全守卫暂停、已归档沙箱产出与隔离工作树' },
  'board-timeline': { view: M2_STAGE_VIEWS['board-timeline'], openModal: null, summary: '时间轴：并行编排和单会话的对照' },
  'board-table': { view: M2_STAGE_VIEWS['board-table'], openModal: null, summary: '表格：工作分组和过程事件' },
  'board-only-wait': { view: M2_STAGE_VIEWS['board-only-wait'], openModal: null, summary: '只看等你：待决策编排和待确认 span' },
  'canvas-live': { view: M2_STAGE_VIEWS['canvas-live'], openModal: null, summary: '画布：并行提案、审阅与执行已派发' },
  'canvas-gates-off': { view: M2_STAGE_VIEWS['canvas-gates-off'], openModal: null, summary: '画布：总闸关闭，分项开关保留' },
  'empty-illustrations': { view: M2_STAGE_VIEWS['empty-illustrations'], openModal: null, summary: '空态插画：无项目、会话或工作组' },
  onboarding: {
    view: 'chat',
    openModal: null,
    summary: '首次启动：尚未授权扫描，自动弹出初始化向导；安全策略为标准模式',
  },
  'no-plugins': {
    view: 'chat',
    openModal: 'nodes',
    summary: '未安装可选远端插件：设备状态页优雅降级，本机 CLI 照常可用',
  },
};

const THEMES = ['dark', 'light', 'system'] as const satisfies readonly ThemePreference[];

export interface MockUrlParams {
  theme: ThemePreference;
  stage: MockStage;
  sidebarCollapsed: boolean;
  drawer: DrawerHint;
  warnings: string[];
}

function oneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

export function parseMockParams(search: string): MockUrlParams {
  const query = new URLSearchParams(search);
  const warnings: string[] = [];

  let theme: ThemePreference = 'dark';
  const rawTheme = query.get('theme');
  if (rawTheme !== null && rawTheme !== '') {
    const v = rawTheme.toLowerCase();
    if (oneOf(THEMES, v)) theme = v;
    else warnings.push(`theme=${rawTheme} 无法识别，已回落为 dark`);
  }

  let stage: MockStage = 'chat';
  const rawStage = query.get('stage');
  if (rawStage !== null && rawStage !== '') {
    const v = rawStage.trim().toLowerCase();
    if (oneOf(MOCK_STAGES, v)) stage = v;
    else warnings.push(`stage=${rawStage} 无法识别，已回落为 chat`);
  }

  let sidebarCollapsed = false;
  const rawSidebar = query.get('sidebar');
  if (rawSidebar !== null && rawSidebar !== '') {
    const v = rawSidebar.toLowerCase();
    if (['collapsed', 'closed', '0', 'false'].includes(v)) sidebarCollapsed = true;
    else if (['open', 'expanded', '1', 'true'].includes(v)) sidebarCollapsed = false;
    else warnings.push(`sidebar=${rawSidebar} 无法识别，已回落为 open`);
  }

  let drawer: DrawerHint = 'closed';
  const rawDrawer = query.get('drawer');
  if (rawDrawer !== null && rawDrawer !== '') {
    const v = rawDrawer.toLowerCase();
    if (['closed', 'none', '0', 'false'].includes(v)) drawer = 'closed';
    else if (['artifact', 'open', '1', 'true'].includes(v)) drawer = 'artifact';
    else if (v === 'files' || v === 'audit') drawer = v;
    else warnings.push(`drawer=${rawDrawer} 无法识别，已回落为 closed`);
  }

  return { theme, stage, sidebarCollapsed, drawer, warnings };
}

export function toDevUiHints(params: MockUrlParams, activeSessionId: string | null): DevUiHints {
  const spec = STAGE_SPECS[params.stage];
  return {
    theme: params.theme,
    stage: params.stage,
    view: spec.view,
    sidebarCollapsed: params.sidebarCollapsed,
    drawer: params.drawer,
    openModal: spec.openModal,
    activeSessionId,
    summary: spec.summary,
    warnings: [...params.warnings],
  };
}
