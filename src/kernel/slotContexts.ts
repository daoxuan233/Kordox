/**
 * M1-F05 · 6 个标准 UI 插槽的只读上下文（ctx）契约。
 *
 * 宿主（src/components/**）在挂载点以 `useSlot(slot, ctx)` 读取扩展并把同一个 ctx 传给扩展组件；功能模块
 * （src/modules/<id>/**）经本文件引用同一份类型。本文件只导出类型（零运行时代码），不修改 src/kernel/extensions.ts
 * 的插槽集合、UiExtension 字段与注册校验语义。
 *
 * 约定：
 * - 所有 ctx 都含公共字段 `projectId`（无活动项目时为空串）与 `enabledModules`（exe_caps_list 的已启用模块，
 *   未就绪 / 读取失败时为空数组，即「模块缺席」）；各模块的 `when` 统一以 `ctx.enabledModules.includes('<module>')`
 *   为前置条件。
 * - ctx 是只读快照：宿主以 useMemo 构造，内容变化时换新引用（when 随之重新求值）。扩展组件只能经 ctx 中的回调
 *   请求宿主改变状态，不得自行操作路由或直接写宿主的 store。
 */

import type { DecisionStaleDetail } from '../ipc/bindings/DecisionStaleDetail';
import type {
  AliasView,
  DecisionView,
  IsolationDefaults,
  SandboxMergePreviewRes,
  SandboxMergeRes,
  SmdpConfig,
  SmdpView,
  WorkflowNode,
} from '../ipc/types';
import type { UiExtensionProps, UiSlot } from './extensions';

/** 既有合入回执（合入预览 `alreadyApplied` 的非空形状；与 ipc/client 导出的 MergeReceiptView 同一类型）。 */
type MergeReceiptView = NonNullable<SandboxMergePreviewRes['alreadyApplied']>;

/** 全部插槽共用的上下文字段。 */
export interface SlotContextBase {
  /** 当前活动项目（无活动项目时为空串）。 */
  readonly projectId: string;
  /** 已启用的后端模块（exe_caps_list.enabledModules；未就绪 / 读取失败时为空数组）。 */
  readonly enabledModules: readonly string[];
}

/** 'decision-card.section'（宿主：DecisionCard）。 */
export interface DecisionCardSectionContext extends SlotContextBase {
  readonly runId: string;
  /** 只读决策视图。 */
  readonly decision: Readonly<DecisionView>;
  /** 决策关联的任务卡（决策未关联任务卡时为 null）。 */
  readonly taskCardId: string | null;
  /**
   * 最近一次提交被 `DECISION_STALE` 拒绝时服务端下发的原始明细（宿主已按九字段形状校验，原样透传）。
   * 未发生过期、明细形状不符，或拒绝来自运行状态迁移冲突（`ORCH_INVALID_TRANSITION`）时恒为 null；提交成功后复位为 null。
   */
  readonly stale: DecisionStaleDetail | null;
}

/** 'nodes-modal.tab' 的渲染部位：页签栏中的标题 / 内容区中的面板。 */
export type NodesModalTabPart = 'label' | 'panel';

/** 'nodes-modal.tab'（宿主：NodesModal）。 */
export interface NodesModalTabContext extends SlotContextBase {
  readonly part: NodesModalTabPart;
  /** 当前激活的页签 id（内置页签 id 或扩展 id）。 */
  readonly activeTabId: string;
  readonly selectTab: (id: string) => void;
  /** 宿主维护的设备选中项（与扩展页内的选中保持同一份）。 */
  readonly selectedDeviceId: string | null;
  readonly selectDevice: (id: string | null) => void;
}

/** 'topbar.capsule'（宿主：TopBar）。 */
export interface TopbarCapsuleContext extends SlotContextBase {
  /** 当前会话中正在展示的编排运行（没有运行时为 null）。 */
  readonly activeRunId: string | null;
  /** 该运行的模型独立性评估（未产出时为 null）。 */
  readonly smdp: Readonly<SmdpView> | null;
  /** 请求宿主切到画布并定位到对应节点的席位小节（可选：按任务卡定位）。 */
  readonly openSeatSection: (cardKey?: string) => void;
}

/**
 * 'merge-review.panel'（宿主：SandboxMergeReview 合入审阅面板；TaskFlowCard 已合入回执处——审阅面板在合入成功后
 * 卸载，回执处另挂同一插槽，使已合入卡仍有扩展入口）。
 *
 * `attempt` / `worktreeRef` / `receipt` 三者始终描述同一次合入：审阅面板内为当前所选的执行次数与合入目标（及其
 * 当前有效预览的既有合入记录）；已合入回执处为该次实际合入的执行次数、目标与回执（不随之后重开面板的选择变化）。
 */
export interface MergeReviewPanelContext extends SlotContextBase {
  readonly runId: string;
  readonly cardKey: string;
  /** 任务卡 id（卡级工作区查询键）。 */
  readonly taskCardId: string;
  /**
   * 执行次数：审阅面板内为当前所选的执行次数；已合入回执处为该次实际合入的执行次数。宿主无法确定时为 null。
   */
  readonly attempt: number | null;
  /**
   * 合入目标（工作树 id）；合入项目主目录时为 null。审阅面板内为当前所选目标；已合入回执处透传该次实际合入的
   * 目标工作树 id（合入项目主目录时为 null）。
   */
  readonly worktreeRef: string | null;
  /**
   * 有效合入回执：已合入回执处为该次合入成功返回的回执（原样透传）；审阅面板内为「当前有效预览」返回的既有合入
   * 记录（`alreadyApplied`）——预览刷新在途或刷新失败时为 null，不沿用旧预览的记录；两者皆无时为 null。只读，
   * 扩展不得据此推算服务端未下发的字段。
   */
  readonly receipt: Readonly<MergeReceiptView | SandboxMergeRes> | null;
}

/** 运行中任务卡（验证要求覆写的目标）。 */
export interface DrawerCardTarget {
  readonly runId: string;
  readonly taskCardId: string;
  readonly rev: number;
}

/** 'workflow-drawer.section'（宿主：WorkflowNodeDrawer）。 */
export interface WorkflowDrawerSectionContext extends SlotContextBase {
  readonly templateId: string;
  readonly nodeId: string;
  /** 节点只读快照。 */
  readonly node: Readonly<WorkflowNode>;
  /** true 时扩展只展示、不提供修改入口。 */
  readonly readOnly: boolean;
  /** 请求宿主修改该节点（宿主合并补丁并标记未保存）。 */
  readonly applyPatch: (patch: Partial<WorkflowNode>) => void;
  /** 同一模板内的全部节点（只读，用于同模型系列提示）。 */
  readonly nodes: readonly WorkflowNode[];
  /** 别名快照中的模型别名（只读）。 */
  readonly aliases: readonly AliasView[];
  /** 当前运行与运行中的任务卡（验证要求预览 / 覆写目标；模板编辑中为 null）。 */
  readonly runId: string | null;
  readonly card: DrawerCardTarget | null;
  /** 模板级隔离默认值与修改回调（未提供回调时只读）。 */
  readonly isolation: IsolationDefaults | null;
  readonly onIsolationChange?: (next: IsolationDefaults) => void;
  /** 启动时是否直接写入工作区（未提供回调时只读）。 */
  readonly direct: boolean;
  readonly onDirectChange?: (next: boolean) => void;
  /** 模板级评审多样性（独立性目标）与修改回调（未提供回调时只读）。 */
  readonly smdpConfig: SmdpConfig | null;
  readonly onSmdpChange?: (next: SmdpConfig) => void;
}

/** 'settings.section'（宿主：设置页签 · PolicySettingsTab 尾部）。 */
export interface SettingsSectionContext extends SlotContextBase {
  readonly readOnly: boolean;
}

/** 插槽 → ctx 类型。 */
export interface SlotContextMap {
  readonly 'decision-card.section': DecisionCardSectionContext;
  readonly 'nodes-modal.tab': NodesModalTabContext;
  readonly 'topbar.capsule': TopbarCapsuleContext;
  readonly 'merge-review.panel': MergeReviewPanelContext;
  readonly 'workflow-drawer.section': WorkflowDrawerSectionContext;
  readonly 'settings.section': SettingsSectionContext;
}

/** 编译期断言：SlotContextMap 恰好覆盖 6 个标准插槽。 */
export type SlotContextMapExhaustive = [Exclude<UiSlot, keyof SlotContextMap>] extends [never]
  ? [Exclude<keyof SlotContextMap, UiSlot>] extends [never]
    ? true
    : never
  : never;

export type SlotContextOf<S extends UiSlot> = SlotContextMap[S];

/** 某插槽的扩展组件 props。 */
export type SlotExtensionProps<S extends UiSlot> = UiExtensionProps<SlotContextOf<S>>;
