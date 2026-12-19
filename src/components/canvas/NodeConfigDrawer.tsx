/**
 * 节点配置抽屉（M2-FE-05 · §3.5「节点配置抽屉」· prototype openNodeDrawer）。
 *
 * 经 registerDrawerPanel('node', NodeConfigDrawer) 注册（TopologyCanvas chunk 加载时），由壳层 DrawerSlot 渲染；
 * 当前配置哪个角色取自 canvasStore.selectedRole（画布点击模块卡写入）。
 *
 *   ┌ 主控 · 架构与综合 · 规划 · 参数配置（角色显示中立槽位名，Q5 = A）
 *   ├ 当前运行路由（run.route）/ 下次编排（roles.*.default + routePins）
 *   ├ 别名（alias · display）     — 禁用 / 只能在本机运行却被本机锁定的别名置灰并说明原因
 *   ├ Effort                       — 别名缺档、verified = pending 的档位置灰并说明原因
 *   ├ 节点                         — 只列同厂商节点；别名的工具在本机被锁定（放置规则禁止 / 后端禁用）时不含本机节点；
 *   │                                未启用 / 离线置灰
 *   ├ 底层派发指令预览             — aliases_preview（运行期占位符原样显示）
 *   └ 保存为手动锁定（settings_update{ routeMode: 'manual', routePins }）· 清除此角色锁定
 *
 * 本机判定按别名级放置目标 (provider, executable, cliModel, deviceId) 求值（nodeConfigModel · 放置规则取 policy_get，
 * 未就绪时回落别名快照投影），不写死任何厂商、传输或节点 ID；本机节点因锁定被排除时，表单顶部给出锁定说明
 * （nodeConfigModel.localLockNote）。以后端预检为准：当前别名在本机的放置目标会向后端预检核对一次，离线预估与后端结论
 * 不一致时以后端覆盖并显示覆盖提示。核对与计数上报（state/placementOverrides）经 state/preflight · loadPlacementFlow
 * 加载 placementConfirmFlow · verifyPlacement 按需执行（AD-20：不静态打进画布 chunk；与入口共用同一处动态导入）。
 */

import { Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Lock, RotateCcw, Save, TriangleAlert } from 'lucide-react';
import { Icon } from '../Icon';
import type {
  AliasSnapshot,
  Effort,
  OrchestrationRunView,
  PlacementEffect,
  PlacementRule,
  Role,
  RoleView,
  StepKind,
} from '../../ipc/types';
import { useSlot } from '../../kernel/extensions';
import type { WorkflowDrawerSectionContext } from '../../kernel/slotContexts';
import {
  formatCommandLine,
  toPreviewRequest,
  useAliasesPreview,
  useAliasesStore,
  type PreviewSelection,
} from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import type { DrawerPanelProps } from '../../state/drawerRegistry';
import { useEnabledModules } from '../../state/kernelModules';
import { useOrchestrationStore } from '../../state/orchestration';
import { usePolicyStore } from '../../state/policy';
import { loadPlacementFlow } from '../../state/preflight';
import { useWorkspaceStore } from '../../state/projects';
import { toast } from '../../state/toast';
import { useUiStore, type SeatSectionRequest } from '../../state/ui';
import { useWorkflowsStore } from '../../state/workflows';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { useOrchComposerStore } from '../composer/orchComposerStore';
import {
  BAY_MODE_LABEL,
  NODE_SPECS,
  ROLE_DOT,
  bayFromDefaults,
  bayFromRun,
  isPinned,
  pickCanvasRuns,
  type CanvasNodeId,
  type RoleBay,
} from './canvasModel';
import { useCanvasStore } from './canvasStore';
import {
  aliasChoices,
  effortChoices,
  findRoleView,
  initialDraft,
  isSelectable,
  judgePlacement,
  localLockNote,
  localPlacementOf,
  nodeChoices,
  pinsWith,
  pinsWithout,
  placementKey,
  placementOverrideNote,
  reconcileDraft,
  samePin,
  type ChoiceOption,
  type PlacementAccess,
} from './nodeConfigModel';
import { saveRouteSettings } from './routeSettings';

/* ───────────────────────── M1-F05 · 席位定位（顶栏模型独立性胶囊「更换审查席位」） ───────────────────────── */

const SEAT_REVIEW_KINDS: ReadonlySet<StepKind> = new Set<StepKind>(['r1_review', 'r2_review', 'r3_review']);
/** 与 canvasStore「定位待决策」同一描边样式（canvas.css `[data-canvas-locate]`）。 */
const LOCATE_ATTR = 'data-canvas-locate';
const LOCATE_HIGHLIGHT_MS = 2400;

/**
 * 席位定位请求 → 目标节点的角色（内置模板 / 无可编辑目标时的回退路径）：取请求中的节点，或由任务卡经所展示运行中
 * 该卡最近一次评审步骤解析出的节点，再经 NODE_SPECS 映射为 Role；无法解析、或节点没有席位（任务派发 / 安全护栏）
 * 时为 null。
 */
export function seatRoleOf(
  request: SeatSectionRequest,
  run: Pick<OrchestrationRunView, 'taskCards' | 'steps'> | null,
): Role | null {
  let nodeId: string | null = request.nodeId ?? null;
  if (nodeId === null && request.cardKey && run) {
    const card = run.taskCards.find((item) => item.cardKey === request.cardKey);
    const step = card
      ? [...run.steps].reverse().find((item) => item.taskCardId === card.id && SEAT_REVIEW_KINDS.has(item.kind))
      : undefined;
    nodeId = step ? (step.workflowNodeId ?? step.role) : null;
  }
  return nodeId !== null && Object.hasOwn(NODE_SPECS, nodeId) ? NODE_SPECS[nodeId as CanvasNodeId].role : null;
}

/** 请求目标是否为可编辑的自定义模板（是则交给流程编辑器定位，节点配置抽屉不消费）。 */
export function targetsEditableTemplate(
  request: SeatSectionRequest,
  workflows: readonly { id: string; builtin: boolean }[],
): boolean {
  return request.templateId !== undefined && workflows.some((item) => item.id === request.templateId && !item.builtin);
}

/**
 * 以后端预检为准：当前别名在本机的放置目标向后端预检核对（同一作用域 + 目标只核对一次，作用域 = 项目 · 别名快照修订 ·
 * 规则表）；离线预估与后端结论不一致时以后端覆盖并计数上报。没有活动项目或后端无法核对时沿用离线预估。
 */
function usePlacementAccess(
  snapshot: AliasSnapshot,
  roleView: RoleView,
  aliasId: string,
  effort: Effort,
  rules: readonly PlacementRule[] | null,
): PlacementAccess {
  const projectId = useWorkspaceStore((state) => state.activeProjectId);
  const [verdicts, setVerdicts] = useState<Readonly<Record<string, Readonly<Record<string, PlacementEffect>>>>>({});
  const requested = useRef(new Set<string>());
  const scope = JSON.stringify([projectId, snapshot.revision, rules]);
  // 目标的实际模型按所选思考强度求值：切换档位后对新模型重新核对
  const target = localPlacementOf(snapshot, roleView, aliasId, effort);

  // 每次提交后检查（已核对的作用域 + 目标直接跳过）；核对与覆盖上报在按需模块中执行，加载失败 / 后端无法核对时沿用离线预估，
  // 并撤销本次登记（NEW-m01）：之后再次选中 / 切回同一目标时重新核对，不会永久停在待核对
  useEffect(() => {
    if (target === null || projectId === null) return;
    const key = placementKey(target);
    const id = scope + key;
    if (requested.current.has(id)) return;
    requested.current.add(id);
    const retry = (): void => void requested.current.delete(id);
    void loadPlacementFlow()
      .then((flow) => flow.verifyPlacement(projectId, target, key, judgePlacement(target, { rules }).offline))
      .then((effect) => {
        // 结果记在发起时的作用域下：作用域已切换时不会被读取
        if (effect) setVerdicts((current) => ({ ...current, [scope]: { ...current[scope], [key]: effect } }));
        else retry();
      }, retry);
  });

  return useMemo(() => ({ rules, backend: verdicts[scope] ?? {} }), [rules, verdicts, scope]);
}

function bayLine(bay: RoleBay): string {
  if (bay.status !== 'ready') return bay.status === 'loading' ? '读取中…' : '未记录';
  const mode = bay.mode ? ` · ${BAY_MODE_LABEL[bay.mode]}` : '';
  return `${bay.alias} · ${bay.effort} @ ${bay.location ?? bay.node}${mode}`;
}

interface ChoiceGroupProps<V extends string> {
  name: string;
  label: string;
  options: readonly ChoiceOption<V>[];
  value: string;
  onChange: (value: V) => void;
}

function ChoiceGroup<V extends string>({ name, label, options, value, onChange }: ChoiceGroupProps<V>) {
  const labelId = useId();
  const reasonsId = useId();
  const disabled = options.filter((option) => option.disabled);
  const current = options.find((option) => option.value === value) ?? null;
  return (
    <div className="nd-field" data-field={name}>
      <div className="nd-label" id={labelId}>
        {label}
      </div>
      <div className="choice-grid" role="group" aria-labelledby={labelId} data-choice={name}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className={`choice-btn${option.value === value ? ' active' : ''}`}
            aria-pressed={option.value === value}
            disabled={option.disabled}
            data-value={option.value}
            title={option.reason ?? option.note ?? undefined}
            aria-describedby={option.disabled ? reasonsId : undefined}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
        {options.length === 0 && <span className="nd-empty">没有可选项</span>}
      </div>
      {current?.disabled ? (
        <p className="nd-note is-warn" role="note">
          <Icon icon={TriangleAlert} size="xs" />
          当前取值不可用：{current.reason}
        </p>
      ) : (
        current?.note && <p className="nd-note">{current.note}</p>
      )}
      {disabled.length > 0 && (
        <ul className="nd-reasons" id={reasonsId} aria-label={`${label} · 置灰原因`}>
          {disabled.map((option) => (
            <li key={option.value} data-value={option.value}>
              <code>{option.value}</code>
              <span>{option.reason}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RunExecutorSections({ run }: { run: OrchestrationRunView }) {
  const enabledModules = useEnabledModules();
  const ctx = useMemo<WorkflowDrawerSectionContext>(() => ({
    projectId: run.projectId,
    enabledModules,
    templateId: run.workflowTemplate?.id ?? '',
    nodeId: 'codex',
    node: {
      id: 'codex', label: NODE_SPECS.codex.title, kind: 'execute', slot: 'executor',
      writePermission: 'sandbox_write', promptTemplate: '', binding: null, x: 0, y: 0,
    },
    readOnly: true,
    applyPatch: () => undefined,
    nodes: [],
    aliases: [],
    runId: run.id,
    card: null,
    isolation: null,
    direct: false,
    smdpConfig: null,
  }), [enabledModules, run.id, run.projectId, run.workflowTemplate?.id]);
  const sections = useSlot('workflow-drawer.section', ctx);
  return sections.map(({ id, Component }) => (
    <ErrorBoundary key={id} name="节点属性 · 扩展小节">
      <Suspense fallback={null}>
        <Component ctx={ctx} />
      </Suspense>
    </ErrorBoundary>
  ));
}

interface NodeConfigFormProps {
  role: Role;
  roleView: RoleView;
  snapshot: AliasSnapshot;
}

function NodeConfigForm({ role, roleView, snapshot }: NodeConfigFormProps) {
  const statuses = useCliStatusStore((state) => state.nodes);
  // 放置规则表：policy_get 优先，未就绪时回落别名快照投影；都没有 → null（只看后端报告）
  const policyRules = usePolicyStore((state) => state.profile?.rules?.placementRules);
  const rules: readonly PlacementRule[] | null = policyRules ?? snapshot.policies?.placementRules ?? null;
  const routeMode = useOrchComposerStore((state) => state.routeMode);
  const pins = useOrchComposerStore((state) => state.routePins);
  const sessionId = useWorkspaceStore((state) => state.activeSessionId);
  const runs = useOrchestrationStore((state) => state.runs);
  const pin = pins[role];
  // 初始草稿先按离线预估（规则表）归一化；当前别名的后端预检结论到达后再以服务端结论覆盖
  const [draft, setDraft] = useState<PreviewSelection>(() => initialDraft(snapshot, roleView, pin, statuses, { rules }));
  const access = usePlacementAccess(snapshot, roleView, draft.alias, draft.effort, rules);
  const [settledAccess, setSettledAccess] = useState<PlacementAccess>(access);
  if (settledAccess !== access) {
    // 放置判定变化（后端结论到达 / 规则表更新）：保留所选别名，节点按新判定回落（例如服务端判定本机被锁定时改选可用的
    // 远端节点）；所选别名本身被判定不可用时保持原值，由「当前取值不可用」与覆盖提示说明原因，不静默换别名
    setSettledAccess(access);
    const next = reconcileDraft(snapshot, roleView, draft, statuses, access);
    if (next.alias === draft.alias && next.node !== draft.node) setDraft(next);
  }
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const previewTitleId = useId();

  // 选项与说明都是小规模纯计算，每次渲染直接求值
  const aliases = aliasChoices(snapshot, roleView, access, draft.effort);
  const efforts = effortChoices(snapshot, roleView, draft.alias);
  const nodes = nodeChoices(snapshot, roleView, draft.alias, statuses, access, draft.effort);
  const lockNote = localLockNote(snapshot, roleView, draft.alias, access, draft.effort);
  // 后端预检推翻离线预估时的覆盖提示（计数上报在按需模块中按目标发生一次）
  const overrideNote = placementOverrideNote(snapshot, roleView, draft.alias, access, draft.effort);
  const valid =
    isSelectable(aliases, draft.alias) && isSelectable(efforts, draft.effort) && isSelectable(nodes, draft.node);
  const unchanged = routeMode === 'manual' && samePin(pin, draft);
  const preview = useAliasesPreview(valid ? toPreviewRequest(draft) : null);

  const run = useMemo(() => {
    const picked = pickCanvasRuns(runs, sessionId);
    return picked.current ?? picked.latest;
  }, [runs, sessionId]);
  const runBay = run ? bayFromRun(run, role, snapshot) : null;
  const nextBay = bayFromDefaults(snapshot, false, role, routeMode, pins);

  // M1-F05：席位定位请求（内置模板 / 无可编辑目标的回退路径）——目标角色就是本抽屉的角色时，把席位选择组锚点滚动入视、
  // 聚焦并限时描边，随后消费请求一次；可编辑自定义模板的请求留给流程编辑器。表单只在别名快照就绪后挂载，因此快照
  // 读取中 / 失败时自然延至表单挂载后再定位。
  const seatRef = useRef<HTMLDivElement>(null);
  const locateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seatRequest = useUiStore((state) => state.seatSectionRequest);
  const workflows = useWorkflowsStore((state) => state.workflows);
  useEffect(
    () => () => {
      if (locateTimer.current !== null) clearTimeout(locateTimer.current);
    },
    [],
  );
  useEffect(() => {
    const anchor = seatRef.current;
    if (seatRequest === null || anchor === null) return;
    if (targetsEditableTemplate(seatRequest, workflows) || seatRoleOf(seatRequest, run) !== role) return;
    if (typeof anchor.scrollIntoView === 'function') anchor.scrollIntoView({ block: 'center' });
    anchor.focus({ preventScroll: true });
    anchor.setAttribute(LOCATE_ATTR, 'seat');
    if (locateTimer.current !== null) clearTimeout(locateTimer.current);
    locateTimer.current = setTimeout(() => anchor.removeAttribute(LOCATE_ATTR), LOCATE_HIGHLIGHT_MS);
    useUiStore.getState().consumeSeatSectionRequest();
  }, [seatRequest, workflows, run, role]);

  /** 写入路由设置：成功执行 onSaved，失败给出错误码与原因。 */
  const persist = async (req: Parameters<typeof saveRouteSettings>[0], onSaved: () => void, failTitle: string): Promise<void> => {
    setSaving(true);
    setSaveError(null);
    const result = await saveRouteSettings(req);
    setSaving(false);
    if (result.ok) {
      onSaved();
    } else {
      setSaveError(`${result.error.code} · ${result.error.message}`);
      toast.error(failTitle, { message: result.error.message, code: result.error.code });
    }
  };

  const save = (): void => {
    if (!valid || saving) return;
    const selection = draft;
    const routePins = pinsWith(useOrchComposerStore.getState().routePins, selection);
    void persist(
      { routeMode: 'manual', routePins },
      () =>
        toast.success(`${NODE_SPECS[role].title} 已手动锁定`, {
          message: `${selection.alias} · ${selection.effort} @ ${selection.node}（下次编排生效）`,
        }),
      '节点锁定未保存',
    );
  };

  const clearPin = (): void => {
    if (saving) return;
    const current = useOrchComposerStore.getState();
    void persist(
      { routeMode: current.routeMode, routePins: pinsWithout(current.routePins, role) },
      () => toast.success(`已清除 ${NODE_SPECS[role].title} 的锁定`, { message: '恢复按路由模式取值（下次编排生效）' }),
      '清除锁定失败',
    );
  };

  return (
    <>
      <dl className="nd-summary">
        {runBay && (
          <div>
            <dt>本次运行</dt>
            <dd data-field="run-route">{bayLine(runBay)}</dd>
          </div>
        )}
        <div>
          <dt>下次编排</dt>
          <dd data-field="next-route">{bayLine(nextBay)}</dd>
        </div>
      </dl>

      {lockNote && (
        <p className="nd-lock" data-field="local-lock">
          <Icon icon={Lock} size="xs" />
          {lockNote}
        </p>
      )}
      {overrideNote && (
        <p className="nd-note is-warn" role="status" data-field="placement-override">
          <Icon icon={TriangleAlert} size="xs" />
          {overrideNote}
        </p>
      )}

      {/* M1-F05：席位选择组的定位锚点（三组的内容、顺序与选项逻辑不变） */}
      <div className="nd-seat" ref={seatRef} data-section="seat" tabIndex={-1}>
        <ChoiceGroup
          name="alias"
          label="别名（alias · display）"
          options={aliases}
          value={draft.alias}
          onChange={(alias) => setDraft((prev) => reconcileDraft(snapshot, roleView, { ...prev, alias }, statuses, access))}
        />
        <ChoiceGroup<Effort>
          name="effort"
          label="Effort"
          options={efforts}
          value={draft.effort}
          onChange={(effort) =>
            setDraft((prev) => {
              // 切换档位：按该档位实际模型的放置判定回落节点（随后对新模型向服务端预检核对）；不静默换别名
              const next = reconcileDraft(snapshot, roleView, { ...prev, effort }, statuses, access);
              return next.alias === prev.alias ? next : { ...prev, effort };
            })
          }
        />
        <ChoiceGroup
          name="node"
          label="节点（只列同厂商节点）"
          options={nodes}
          value={draft.node}
          onChange={(node) => setDraft((prev) => ({ ...prev, node }))}
        />
      </div>

      {run !== null && role === 'codex' && <RunExecutorSections key={run.id} run={run} />}

      <section className="nd-preview" aria-labelledby={previewTitleId}>
        <div className="nd-label" id={previewTitleId}>
          底层派发指令预览
        </div>
        {!valid ? (
          <p className="nd-status">当前选择含置灰项，无法生成预览。</p>
        ) : preview.status === 'error' ? (
          <p className="nd-status is-err" role="alert">
            预览失败（{preview.error?.code ?? '未记录'}）：{preview.error?.message ?? ''}
          </p>
        ) : preview.preview ? (
          <>
            <pre className="code-box" data-testid="node-command-preview" aria-busy={preview.status === 'loading'}>
              {formatCommandLine(preview.preview)}
            </pre>
            <dl className="nd-preview-meta">
              <div>
                <dt>prompt 投递</dt>
                <dd>{preview.preview.promptDelivery}</dd>
              </div>
              <div>
                <dt>可执行</dt>
                <dd>{preview.preview.resolvedPath ?? '未记录'}</dd>
              </div>
              <div>
                <dt>剥离环境变量</dt>
                <dd>{preview.preview.envRemoved.length}</dd>
              </div>
            </dl>
            {preview.preview.warnings.length > 0 && (
              <ul className="nd-warnings">
                {preview.preview.warnings.map((warning) => (
                  <li key={warning}>
                    <Icon icon={TriangleAlert} size="xs" />
                    {warning}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p className="nd-status" aria-busy="true">
            正在生成预览…
          </p>
        )}
      </section>

      <div className="nd-actions">
        <button
          type="button"
          className="btn-solid btn-sm"
          disabled={!valid || saving || unchanged}
          title={unchanged ? '与当前锁定一致' : '保存本角色的锁定选择并切换为手动路由'}
          onClick={save}
        >
          <Icon icon={Save} size="xs" />
          {saving ? '保存中…' : '保存为手动锁定'}
        </button>
        {isPinned(pin) && (
          <button type="button" className="btn-subtle btn-sm" disabled={saving} onClick={clearPin}>
            <Icon icon={RotateCcw} size="xs" />
            清除此角色锁定
          </button>
        )}
      </div>
      {saveError && (
        <p className="nd-status is-err" role="alert">
          保存失败：{saveError}
        </p>
      )}
      <p className="nd-foot">锁定保存到应用设置（切换为手动路由并记录本角色的锁定选择），下次编排生效，不影响当前运行。</p>
    </>
  );
}

export function NodeConfigDrawer({ close }: DrawerPanelProps) {
  const role = useCanvasStore((state) => state.selectedRole);
  const status = useAliasesStore((state) => state.status);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const error = useAliasesStore((state) => state.error);
  const titleId = useId();

  useEffect(() => {
    void useAliasesStore.getState().load();
  }, []);

  if (role === null) {
    return (
      <div className="node-drawer is-empty" data-testid="node-config-drawer">
        <div className="drawer-empty">
          <strong>未选择节点</strong>
          <p>点击画布上的角色模块卡，配置模型、思考强度与设备。</p>
          <button type="button" className="btn-subtle btn-sm" onClick={close}>
            关闭
          </button>
        </div>
      </div>
    );
  }

  const spec = NODE_SPECS[role];
  const roleView = snapshot ? findRoleView(snapshot, role) : null;
  return (
    <section className="node-drawer" aria-labelledby={titleId} data-role={role} data-testid="node-config-drawer">
      <header className="nd-head">
        <h3 id={titleId}>
          <span className={`dot ${ROLE_DOT[role]}`} aria-hidden="true" />
          <span>
            {spec.modId} · {spec.title} · 参数配置
          </span>
        </h3>
        <p className="nd-sub">{spec.desc}</p>
      </header>
      {snapshot === null ? (
        <p className="nd-status" aria-busy={status === 'loading' || status === 'idle'}>
          {error ? `别名快照读取失败（${error.code}）：${error.message}` : '正在读取别名快照…'}
        </p>
      ) : roleView === null ? (
        <p className="nd-status">别名快照中没有「{spec.title}」角色的配置（未记录）。</p>
      ) : (
        <NodeConfigForm key={`${role}:${snapshot.revision}`} role={role} roleView={roleView} snapshot={snapshot} />
      )}
    </section>
  );
}
