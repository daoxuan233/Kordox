/**
 * Composer 编排工具栏（M2-FE-03 · m2-plan §3.3；V1.1 M0 降噪）。
 *
 *   [编排协作 | 快速直答]   [仅规划 | 沙箱执行]   [⚙ 高级]
 *                                                   └ 高级参数弹出层：写隔离 [单写锁 | GitWorktree] ·
 *                                                     路由 [自动 | 手动] · [🛡 对抗审查 n/3]（ReviewPopover）
 *   sandbox-write 未达实测时，显示锁定原因；手动路由时显示锁定摘要与「去编排画布」。
 *
 * - 发送方式：编排协作（默认）/ 快速直答（中控单轮回答；debugDirectTarget 时保留调试直连）。
 *   后端设置不含编排字段（旧版形状）时「编排协作」置灰并说明原因，Composer 行为与旧版完全一致。
 * - 执行方式：codex `sandbox-write` 未达 live 时「沙箱执行」置灰（原生 disabled + 可见原因，aria-describedby 关联）。
 * - 高级参数（齿轮）：把写隔离 / 路由模式 / 审查开关收纳进紧凑的弹出层，内部状态与存储（writeIsolation store、
 *   orchComposerStore、review store）完全不变；点击外部或 Esc 关闭并把焦点交还齿轮按钮。
 * - 所有悬停提示使用自然语言，不出现命令名或内部代号。
 */

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Lock, Pin, Settings, Workflow } from 'lucide-react';
import { Icon } from '../Icon';
import { BUILTIN_WORKFLOW_ID, type ExecutionMode, type RouteMode, type RoutePins, type WriteIsolationMode } from '../../ipc/types';
import { refreshProjectWriteLock, useProjectWriteLockStore } from '../../state/projectWriteLock';
import { useReviewStore } from '../../state/review';
import { useBootReady } from '../../state/shell';
import { useWorkflowsStore } from '../../state/workflows';
import { useWriteIsolationStore } from '../../state/writeIsolation';
import { roleTone } from '../chat/spanMeta';
import {
  EXECUTION_LABEL,
  ORCH_UNSUPPORTED_REASON,
  ROUTE_MODE_LABEL,
  SANDBOX_BLOCK_REASON,
  SEND_MODE_LABEL,
  pinChips,
  reviewTriggerLabel,
  type SandboxWriteStatus,
  type SendMode,
} from './orchestrationModel';
import { ReviewPopover } from './ReviewPopover';
import { Segmented } from './Segmented';

export interface OrchestrationBarProps {
  /** 后端是否支持编排（旧版形状设置 = false）。 */
  supported: boolean;
  sendMode: SendMode;
  onSendMode: (mode: SendMode) => void;
  execution: ExecutionMode;
  sandbox: SandboxWriteStatus;
  onExecution: (mode: ExecutionMode) => void;
  routeMode: RouteMode;
  routePins: RoutePins;
  routeSaving: boolean;
  onRouteMode: (mode: RouteMode) => void;
  projectId?: string | null;
  sessionId?: string | null;
  /** 发送中：暂不允许切换发送方式。 */
  locked: boolean;
  onOpenCanvas: () => void;
}

const WRITE_ISOLATION_LABEL: Readonly<Record<WriteIsolationMode, string>> = {
  write_lock: '单写锁',
  git_worktree: 'GitWorktree',
};

interface AdvancedPopoverProps {
  planOnly: boolean;
  locked: boolean;
  routeMode: RouteMode;
  routeSaving: boolean;
  onRouteMode: (mode: RouteMode) => void;
}

/** 高级参数弹出层：写隔离 / 路由 / 审查开关（齿轮触发）。 */
function AdvancedPopover({ planOnly, locked, routeMode, routeSaving, onRouteMode }: AdvancedPopoverProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();
  const isolationNoteId = useId();
  const writeIsolation = useWriteIsolationStore((state) => state.writeIsolation);
  const setWriteIsolation = useWriteIsolationStore((state) => state.setWriteIsolation);
  const review = useReviewStore((state) => state.review);

  // 点击弹出层外部关闭
  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event: MouseEvent): void => {
      if (wrapRef.current && event.target instanceof Node && !wrapRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open]);

  const onPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault(); // 不让全局 Esc 顺带关闭抽屉
    event.stopPropagation();
    setOpen(false);
    triggerRef.current?.focus();
  };

  const summary = `写隔离：${WRITE_ISOLATION_LABEL[writeIsolation]} · 路由：${ROUTE_MODE_LABEL[routeMode]} · ${reviewTriggerLabel(review)}`;

  return (
    <div className="cmp-adv-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`cmp-adv-trigger${open ? ' is-open' : ''}`}
        aria-label="高级参数"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title={`高级参数（${summary}）`}
        data-testid="composer-advanced-trigger"
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={Settings} size="xs" />
        <span className="cmp-adv-label" aria-hidden="true">
          高级
        </span>
      </button>

      {open && (
        <div
          id={panelId}
          className="cmp-adv-pop"
          role="dialog"
          aria-modal="false"
          aria-label="高级参数"
          data-testid="composer-advanced-pop"
          onKeyDown={onPanelKeyDown}
        >
          <div className="cmp-adv-row">
            <span className="cmp-orch-cap" aria-hidden="true">
              写隔离
            </span>
            <Segmented<WriteIsolationMode>
              label="写隔离"
              value={writeIsolation}
              disabled={locked || planOnly}
              testId="composer-write-isolation"
              onChange={setWriteIsolation}
              options={[
                {
                  value: 'write_lock',
                  label: WRITE_ISOLATION_LABEL.write_lock,
                  title: '单写锁：同一项目同一时间只允许一个写入任务',
                  describedBy: planOnly ? isolationNoteId : undefined,
                },
                {
                  value: 'git_worktree',
                  label: WRITE_ISOLATION_LABEL.git_worktree,
                  title: 'GitWorktree：在独立的工作树中并行写入，互不干扰',
                  describedBy: planOnly ? isolationNoteId : undefined,
                },
              ]}
            />
          </div>
          {planOnly && (
            <p className="cmp-orch-note" id={isolationNoteId}>
              仅规划模式不写入文件，不受写锁限制
            </p>
          )}

          <div className="cmp-adv-row">
            <span className="cmp-orch-cap" aria-hidden="true">
              路由
            </span>
            <Segmented<RouteMode>
              label="路由模式"
              value={routeMode}
              testId="composer-route-mode"
              className={routeSaving ? 'is-saving' : undefined}
              onChange={onRouteMode}
              options={[
                { value: 'auto', label: ROUTE_MODE_LABEL.auto, title: '自动：由中控按任务难度为每个角色挑选模型' },
                { value: 'manual', label: ROUTE_MODE_LABEL.manual, title: '手动：使用你在编排画布中为角色锁定的模型' },
              ]}
            />
          </div>

          <div className="cmp-adv-row">
            <span className="cmp-orch-cap" aria-hidden="true">
              审查
            </span>
            <ReviewPopover />
          </div>
        </div>
      )}
    </div>
  );
}

/** 内置官方流程在输入区中的名称。 */
export const STANDARD_WORKFLOW_LABEL = '标准协作流程';

/** 协作流程快捷切换（模板列表就绪后才出现；编辑 / 新建在编排画布中进行）。 */
function WorkflowPicker() {
  const status = useWorkflowsStore((state) => state.status);
  const workflows = useWorkflowsStore((state) => state.workflows);
  const active = useWorkflowsStore((state) => state.activeWorkflowId);
  const select = useWorkflowsStore((state) => state.selectWorkflow);
  const bootReady = useBootReady();

  useEffect(() => {
    if (bootReady) void useWorkflowsStore.getState().load();
  }, [bootReady]);

  if (status !== 'ready') return null;
  return (
    <label className="cmp-wf" title="选择本次编排协作使用的流程；可在编排画布中复制定制或新建流程">
      <Icon icon={Workflow} size="xs" />
      <select
        className="cmp-wf-select"
        aria-label="协作流程"
        data-testid="composer-workflow"
        value={active}
        onChange={(event) => select(event.target.value)}
      >
        <option value={BUILTIN_WORKFLOW_ID}>{STANDARD_WORKFLOW_LABEL}</option>
        {workflows
          .filter((item) => !item.builtin)
          .map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
      </select>
    </label>
  );
}

export function OrchestrationBar({
  supported,
  sendMode,
  onSendMode,
  execution,
  sandbox,
  onExecution,
  routeMode,
  routePins,
  routeSaving,
  onRouteMode,
  projectId,
  sessionId,
  locked,
  onOpenCanvas,
}: OrchestrationBarProps) {
  const unsupportedId = useId();
  const sandboxNoteId = useId();
  const orchestrate = sendMode === 'orchestrate';
  const planOnly = execution === 'plan_only';
  const activeRunId = useProjectWriteLockStore((state) => (projectId ? state.owners[projectId] : null));
  const chips = pinChips(routePins);

  useEffect(() => {
    if (orchestrate && projectId) void refreshProjectWriteLock(projectId);
  }, [orchestrate, projectId, sessionId]);

  return (
    <div
      className={`cmp-orch is-${sendMode}`}
      role="group"
      aria-label="发送与编排选项"
      data-testid="composer-orch"
      data-send-mode={sendMode}
    >
      <div className="cmp-orch-row">
        <Segmented<SendMode>
          label="发送方式"
          value={sendMode}
          disabled={locked}
          testId="composer-send-mode"
          onChange={onSendMode}
          options={[
            {
              value: 'orchestrate',
              label: SEND_MODE_LABEL.orchestrate,
              disabled: !supported,
              describedBy: supported ? undefined : unsupportedId,
              title: supported
                ? '编排协作：中控评估难度后，由多个模型分工提案、互相审查并执行，最后由中控统一汇报'
                : ORCH_UNSUPPORTED_REASON,
            },
            {
              value: 'direct',
              label: SEND_MODE_LABEL.direct,
              title: '快速直答：中控直接回答，不经过多模型协作与审查',
            },
          ]}
        />

        {orchestrate ? (
          <>
            <Segmented<ExecutionMode>
              label="执行方式"
              value={execution}
              testId="composer-execution"
              onChange={onExecution}
              options={[
                {
                  value: 'plan_only',
                  label: EXECUTION_LABEL.plan_only,
                  title: '仅规划：只产出方案与任务卡，不修改任何文件',
                },
                {
                  value: 'sandbox',
                  label: EXECUTION_LABEL.sandbox,
                  disabled: !sandbox.live,
                  describedBy: sandbox.live ? undefined : sandboxNoteId,
                  title: sandbox.live
                    ? '沙箱执行：在隔离的副本中修改代码，不直接改动你的项目'
                    : SANDBOX_BLOCK_REASON,
                },
              ]}
            />
            <WorkflowPicker />
            <AdvancedPopover
              planOnly={planOnly}
              locked={locked}
              routeMode={routeMode}
              routeSaving={routeSaving}
              onRouteMode={onRouteMode}
            />
          </>
        ) : (
          supported && <span className="cmp-orch-hint">快速直答：中控直接回答，不经过多模型协作与审查</span>
        )}
      </div>

      {!supported && (
        <p className="cmp-orch-note" id={unsupportedId} data-testid="composer-orch-unsupported">
          <Icon icon={Lock} size="xs" />
          <span>{ORCH_UNSUPPORTED_REASON}</span>
        </p>
      )}

      {orchestrate && activeRunId && (
        <p
          className="cmp-orch-note is-lock cmp-write-lock"
          role="status"
          data-run-id={activeRunId}
          title={`占用写入的运行：${activeRunId}`}
        >
          <Icon icon={Lock} size="xs" />
          <span>同项目已有写入任务在运行 · 可在高级参数中改用 GitWorktree 并行</span>
        </p>
      )}

      {orchestrate && !sandbox.live && (
        <p className="cmp-orch-note is-lock" id={sandboxNoteId} data-testid="composer-sandbox-note">
          <Icon icon={Lock} size="xs" />
          <span className="cmp-orch-note-main">{SANDBOX_BLOCK_REASON}</span>
          <span className="cmp-orch-note-detail">{sandbox.detail}</span>
        </p>
      )}

      {orchestrate && routeMode === 'manual' && (
        <div className="cmp-pins" role="group" aria-label="手动锁定摘要" data-testid="composer-pins">
          <span className="cmp-pins-label">
            <Icon icon={Pin} size="xs" />
            手动锁定
          </span>
          {chips.length === 0 ? (
            <span className="cmp-pin is-empty">尚未锁定任何节点：各角色取角色默认值</span>
          ) : (
            chips.map((chip) => (
              <span
                key={chip.role}
                className={`cmp-pin r-${roleTone(chip.role)}`}
                title={chip.title}
                data-role={chip.role}
              >
                {chip.label}
              </span>
            ))
          )}
          <span className="cmp-pins-hint">具体节点 / 别名参数请在「编排画布」节点抽屉中配置</span>
          <button type="button" className="btn-subtle btn-sm cmp-pins-jump" onClick={onOpenCanvas}>
            <Icon icon={Workflow} size="xs" />
            去编排画布
          </button>
        </div>
      )}
    </div>
  );
}
