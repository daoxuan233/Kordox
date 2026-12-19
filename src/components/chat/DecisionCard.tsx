/**
 * DecisionCard（M2-FE-02 · m2-plan §1.5 / §1.6 / §3.2 · C-14 / C-17 · FA-07 / FA-15）：AwaitingDecision 决策卡。
 *
 * - 选项与 `DecisionView.options` **一一对应**（顺序、label、禁用原因全部来自后端；前端不自造、不隐藏选项）；
 *   推荐项为实心主按钮，`stop` 为危险按钮，其余为次级按钮；选项是语义化按钮组（role="group"）。
 * - `requiresConfirm` 的选项点击后先展开内联 ConfirmGate（role="alertdialog"，Esc / 「返回」取消），确认后才提交。
 * - 两段确认（ApprovalGuard）：`orch_decide` 返回 `CONFIRMATION_REQUIRED` 时，ConfirmGate 展示服务端档位、原因、
 *   短摘要与摘要前缀；用户确认后以**同一 requestId** 重发 `{ ...req, options: { ...options, confirm: gate } }`。
 *   挑战待确认期间批注与勾选项锁定（摘要绑定了选择、批注与 effortMax）；摘要不一致时作废挑战并提示重新发起。
 * - 批注 ≤ 2000 字（按 Unicode 码点，与后端 §0.7 一致）；IME 安全（FA-07）：组字期间（compositionstart~end、
 *   `isComposing`、keyCode 229）不截断、不响应任何提交快捷键；Ctrl/⌘ + Enter = 确认已展开的二次确认，或选择唯一推荐项。
 * - `DECISION_STALE` / `ORCH_INVALID_TRANSITION`：store 已用 orch_get 刷新快照；卡片显示「已由 <渠道 · 设备> 于 <时间> 处理」
 *   （优先取 DecisionView 的 resolvedBy*，回退到错误 detail 的 actor*），保留批注草稿并解除提交锁定。
 *   M1-F05·FIX（RQ-8）：两类错误分支分离——仅 `DECISION_STALE` 且 detail 严格符合 DecisionStaleDetail 九字段形状时，
 *   原始明细原样经 'decision-card.section' 的 ctx.stale 透传给扩展（形状不符为 null）；`ORCH_INVALID_TRANSITION` 恒为 null；
 *   提交成功后复位为 null。宿主自身的过期提示条与 Toast 行为不变。
 * - 已处理 / 已失效的卡只显示审计回执（选择、处理方、时间、批注、版本），不再有可点击的选项。
 * - R3 熔断卡标题：`Awaiting decision · R3 交付审查达 k/k 轮硬上限（已熔断）`。
 * - 远端步骤要求在承载端人工确认的失败卡：只给说明，**绝不**渲染任何 `--confirm` 类按钮（C-14）。
 * - Q-M2-07：远端步骤的「重试 / 恢复」须先勾选「我已核对远端旧任务」。
 * - 评审门禁（M0-F03）：D4 / R3 熔断卡的选项文案统一为自然中文（运行时下发的英文 label 按选项语义换成中文）；
 *   不可用选项（如「重新规划」已达上限）逐条列出中文原因与固定上限说明，并经 aria-describedby 关联到按钮；
 *   effort 升 max 只对 R3 熔断的「授权追加」生效，评审门禁（D4）的追加一轮不涉及 effort，故不显示该勾选项；
 *   「授权追加」不可用时 effort 勾选项一并禁用。评审门禁暂停时逐条说明各选项后果；
 *   关联任务卡带风险标记时卡头显示「带风险通过」徽标，并经 aria-describedby 关联一段视觉隐藏的逐条风险说明（R1 m2）。
 * - 新线值：沙箱不可用 / 超出预算 / 执行额度已用尽三类卡随详情分包解析 context JSON（解析失败只读降级）；
 *   「本次以弱隔离运行」的 T3 确认凭据只经顶层 confirm 补交（服务端拒绝该选择携带任何 options）；
 *   已决议为等待并续跑、且目标步骤仍停泊在锚定 span 上的容量 / 沙箱卡挂运行页「等待并续跑」（只由点击触发，无定时器）；
 *   结果返回后即使目标不再停泊也保留显示，直到用户关闭。
 */

import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type LazyExoticComponent,
} from 'react';
import { Gavel, History, ShieldAlert } from 'lucide-react';
import { Icon } from '../Icon';
import { toAppError, type AppError } from '../../ipc/errors';
import {
  LIMITS,
  type DecisionOption,
  type DecisionView,
  type OrchDecideOptions,
  type OrchDecideReq,
  type OrchestrationRunView,
  type SpanView,
  type TaskCardView,
} from '../../ipc/types';
import { useSlot } from '../../kernel/extensions';
import type { DecisionCardSectionContext } from '../../kernel/slotContexts';
import { useEnabledModules } from '../../state/kernelModules';
import { useOrchestrationStore } from '../../state/orchestration';
import { toast } from '../../state/toast';
import { MarkdownView } from './MarkdownView';
// M1-F01：决策卡专用规则在 decisionMeta.ts（随本卡 chunk 懒加载）；与入口共用的风险标记规则仍在 orchMeta.ts
import {
  CHOICE_LABEL,
  D4_GATE_CHOICE_NOTE,
  DECISION_KIND_LABEL,
  clipCodePoints,
  codePointLength,
  decisionHeadline,
  decisionOptionLabel,
  disabledReasonHint,
  disabledReasonText,
  hasResolver,
  isBlockedRemoteActionLabel,
  isConfirmRequiredDecision,
  mergeResolver,
  needsRemoteCheck,
  r3FuseRounds,
  resolverLabel,
  resolverOfDecision,
  resolverOfStaleDetail,
  type DecisionResolver,
} from './decisionMeta';
// M1-F05（M0·F07 R1 m5）：风险标记规则与「带风险通过」徽标改从轻量独立模块引用（不经 TaskFlowCard）
import { riskFlagItems, riskFlagsOf } from './riskFlags';
import { formatTurnTime } from './spanMeta';
import { RemoteJobPanel } from './RemoteJobPanel';
import { RiskPassBadge } from './RiskPassBadge';
import { ConfirmGate } from '../common/ConfirmGate';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { lazyChunk } from '../common/lazyChunk';
import { confirmationCopy, readConfirmChallenge, type ConfirmChallenge } from '../common/confirmationCopy';
import type { DecisionDetailsPolicy } from './DecisionDetails';
import type DecisionDetailsPanel from './DecisionDetails';
import { WaitAndResume } from '../run-insights/WaitAndResume';
import { useRunInsightsStore } from '../../state/runInsights';
import { waitResumeDecision } from '../../state/runInsightsModel';

const detailsChunk = lazyChunk(() => import('./DecisionDetails'));

/**
 * 详情分包的 React.lazy 实例。React.lazy 会永久缓存失败结果，因此导入失败时立即换一个新实例：卡片内的重试与
 * 之后挂载的卡片都会重新发起导入（lazyChunk 已在失败时清空缓存），不会卡在已缓存的失败结果上。
 */
function newDetailsAttempt(): LazyExoticComponent<typeof DecisionDetailsPanel> {
  const attempt: LazyExoticComponent<typeof DecisionDetailsPanel> = lazy(() =>
    detailsChunk.load().catch((error: unknown) => {
      if (detailsAttempt === attempt) detailsAttempt = newDetailsAttempt();
      throw error;
    }),
  );
  return attempt;
}

let detailsAttempt = newDetailsAttempt();

/**
 * 验证 / 收割 / 席位 4 类，以及沙箱不可用 / 超出预算 / 执行额度已用尽 3 类（context 为 JSON）决策卡：
 * 详情面板与前置安全规则随二级懒分包加载（新 kind 的 context 不再以原文渲染）。
 */
const DETAILED_KINDS: ReadonlySet<DecisionView['kind']> = new Set([
  'verify_failed',
  'verify_untrusted',
  'harvest_findings',
  'seat_confirm',
  'sandbox_unavailable',
  'budget_exceeded',
  'capacity_exhausted',
]);

/** 含任一汉字即视为后端已给出中文标题。 */
const HAN_CHAR = /\p{Script=Han}/u;

/**
 * 批注草稿（按运行 + 决策保存）：卡片因新版本、懒加载重试或列表重新挂载而重建时都不丢失；
 * 提交成功或决策已不再待处理时清除。
 */
const noteDrafts = new Map<string, string>();

export const DECISION_NOTE_MAX = LIMITS.decisionNoteMaxChars;

/** 远端步骤要求人工确认的决策卡的固定说明（不含任何可点击的 --confirm 操作）。 */
export const CONFIRM_REQUIRED_NOTE =
  '该远端步骤需要人工确认：请在承载该任务的远端处理后再重试该步骤。本卡不提供代替你补传确认参数的操作（C-14）。';

export const REMOTE_CHECK_LABEL = '我已核对远端旧任务';

/** effort 勾选项与二次确认中的风险提示（单测以此为准）。 */
export const EFFORT_MAX_LABEL = '授权追加时，执行席位下一次 attempt 的 effort 升为 max（需该别名 max 已实测）';
export const EFFORT_MAX_RISK = '执行席位下一次 attempt 的 effort 将升为 max（需该别名 max 已实测），调用成本更高。';
export const ACCEPT_BLOCKING_RISK = '审阅结论含阻塞级问题：采纳即带风险放行，请确认已人工复核这些问题；该选择随决策写入审计。';
const REMOTE_RETRY_RISK = '将新建一个远端任务；旧任务不会被自动取消，请确认已在远端核对其状态。';

/** 评审门禁耗尽暂停（D4 · DAG 运行时）专有的选项；出现其一即按门禁暂停卡说明各选项后果。 */
const GATE_PAUSE_CHOICES: ReadonlySet<DecisionOption['choice']> = new Set(['accept_current', 'authorize_extra_round', 'retry_step']);

function optionClass(option: DecisionOption): string {
  if (option.recommended) return 'btn-solid';
  if (option.choice === 'stop') return 'btn-danger';
  return 'btn-subtle';
}

function isoOf(ms: number | null): string | undefined {
  return ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** 「已由 桌面端 · 设备 dev-1 于 12:30 处理」的纯文本版本（Toast 用）。 */
function resolverSentence(resolver: DecisionResolver): string | null {
  if (!hasResolver(resolver) && resolver.resolvedAt === null) return null;
  const at = resolver.resolvedAt === null ? '' : ` 于 ${formatTurnTime(resolver.resolvedAt)}`;
  return `已由 ${resolverLabel(resolver)}${at} 处理`;
}

/* ── M1-F05·FIX（RQ-8）：DECISION_STALE 原始明细的严格形状校验（纯函数） ── */

/** 原始 STALE 明细（ipc/bindings 生成物 DecisionStaleDetail；经插槽 ctx 契约引用，仅类型、零运行时字节）。 */
type DecisionStaleDetail = NonNullable<DecisionCardSectionContext['stale']>;

type FieldCheck = (value: unknown) => boolean;

const STALE_STATES: Readonly<Record<DecisionStaleDetail['state'], true>> = {
  resolved: true,
  superseded: true,
  pending: true,
  missing: true,
};
const STALE_CHANNELS: Readonly<Record<NonNullable<DecisionStaleDetail['actorChannel']>, true>> = {
  desktop: true,
  companion_direct: true,
  companion_relay: true,
  system: true,
};
const STALE_PATHS: Readonly<Record<NonNullable<DecisionStaleDetail['actorPath']>, true>> = {
  desktop: true,
  lan: true,
  tailnet: true,
  relay: true,
  system: true,
};

const hasOwn = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);
const oneOf = (allowed: object): FieldCheck => (value) => typeof value === 'string' && hasOwn(allowed, value);
const orNull = (check: FieldCheck): FieldCheck => (value) => value === null || check(value);
const isText: FieldCheck = (value) => typeof value === 'string';
/** 安全整数（对齐 Rust 侧 i64 时间戳：小数、非有限数与超出 ±(2^53 − 1) 的值都不收）。 */
const isSafeInt: FieldCheck = (value) => typeof value === 'number' && Number.isSafeInteger(value);
/** 非负安全整数（对齐 Rust 侧 u64 版本号）。 */
const isRevision: FieldCheck = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isFlag: FieldCheck = (value) => typeof value === 'boolean';

/**
 * 九字段形状：键集合与生成物一一对应（生成物增删字段时这里编译失败，须同步校验规则）。数值字段按 Rust DTO 严格校验：
 * currentRev 为 u64（非负安全整数），resolvedAt 为 Option<i64>（null 或安全整数）。
 */
const STALE_DETAIL_SHAPE: { readonly [K in keyof DecisionStaleDetail]-?: FieldCheck } = {
  state: oneOf(STALE_STATES),
  currentRev: isRevision,
  actorChannel: orNull(oneOf(STALE_CHANNELS)),
  actorDeviceId: orNull(isText),
  actorDeviceName: orNull(isText),
  actorDeviceRevoked: isFlag,
  actorPath: orNull(oneOf(STALE_PATHS)),
  resolvedAt: orNull(isSafeInt),
  choice: orNull(isText),
};
const STALE_DETAIL_KEYS = Object.keys(STALE_DETAIL_SHAPE) as (keyof DecisionStaleDetail)[];

/**
 * `DECISION_STALE` 的 `detail` 严格符合 DecisionStaleDetail 九字段形状（恰好九个自有键，逐字段类型与枚举值相符）时
 * 原样返回同一对象（不复制、不修改）；缺字段、多字段、类型或枚举值不符、非对象 / 数组时返回 null。
 */
export function readDecisionStaleDetail(detail: unknown): DecisionStaleDetail | null {
  if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) return null;
  const record = detail as Readonly<Record<string, unknown>>;
  if (Object.keys(record).length !== STALE_DETAIL_KEYS.length) return null;
  const valid = STALE_DETAIL_KEYS.every((key) => hasOwn(record, key) && STALE_DETAIL_SHAPE[key](record[key]));
  return valid ? (detail as DecisionStaleDetail) : null;
}

interface StaleNotice {
  resolver: DecisionResolver;
  draft: string;
}

function DecisionStaleNotice({ notice, decision, interactive }: { notice: StaleNotice; decision: DecisionView; interactive: boolean }) {
  const resolver = mergeResolver(resolverOfDecision(decision), notice.resolver);
  const known = hasResolver(resolver) || resolver.resolvedAt !== null;
  const iso = isoOf(resolver.resolvedAt);
  return (
    <div className="dc-stale" role="status" data-testid="decision-stale">
      <Icon icon={History} size="xs" />
      <div className="dc-stale-body">
        <strong data-testid="decision-stale-actor">
          {known ? (
            <>
              已由 {resolverLabel(resolver)}
              {iso && resolver.resolvedAt !== null && (
                <>
                  {' 于 '}
                  <time dateTime={iso} title={iso}>
                    {formatTurnTime(resolver.resolvedAt)}
                  </time>
                </>
              )}{' '}
              处理
            </>
          ) : (
            '该决策已在别处更新'
          )}
        </strong>
        <span>{interactive ? '已刷新为最新版本，请按最新状态重新决策。' : '已刷新编排快照，本卡不再接受提交。'}</span>
        {notice.draft !== '' &&
          (interactive ? (
            <span className="dc-stale-draft">你的批注草稿已保留在下方输入框。</span>
          ) : (
            <span className="dc-stale-draft" data-testid="decision-stale-draft">
              你的批注草稿已保留：<q>{notice.draft}</q>
            </span>
          ))}
      </div>
    </div>
  );
}

/**
 * M1-F05 · 'decision-card.section' 渲染位：功能模块按 ctx（runId + 只读决策视图）补充的决策卡小节。
 * 没有注册、谓词为假或模块缺席时不渲染任何节点；单个扩展渲染失败只降级该小节，不影响决策卡本身的选项与安全规则。
 * `stale`：宿主校验通过的原始 STALE 明细（见 readDecisionStaleDetail），原样写入 ctx.stale。
 */
function DecisionCardSlot({ run, decision, card, stale }: {
  run: OrchestrationRunView;
  decision: DecisionView;
  card: TaskCardView | null;
  stale: DecisionStaleDetail | null;
}) {
  const enabledModules = useEnabledModules();
  const taskCardId = decision.taskCardId ?? card?.id ?? null;
  const ctx = useMemo<DecisionCardSectionContext>(
    () => ({ projectId: run.projectId, enabledModules, runId: run.id, decision, taskCardId, stale }),
    [run.projectId, run.id, enabledModules, decision, taskCardId, stale],
  );
  const extensions = useSlot('decision-card.section', ctx);
  if (extensions.length === 0) return null;
  return (
    <div className="dc-slot" data-slot="decision-card.section">
      {extensions.map(({ id, Component }) => (
        <ErrorBoundary key={id} name="决策卡补充信息">
          <Suspense fallback={null}>
            <Component ctx={ctx} />
          </Suspense>
        </ErrorBoundary>
      ))}
    </div>
  );
}

export interface DecisionCardProps {
  run: OrchestrationRunView;
  decision: DecisionView;
  card?: TaskCardView | null;
  /** 决策锚点 span（anchorSpanId 对应的 span；用于远端人工确认 / 远端核对判定）。 */
  anchor?: SpanView | null;
}

export const DecisionCard = memo(function DecisionCard(props: DecisionCardProps) {
  return <DecisionCardDraft key={JSON.stringify([props.run.id, props.decision.id])} {...props} />;
});

/**
 * 卡片级草稿与错误边界：新版本（rev / 上下文变化）只重建选项确认、勾选与服务端挑战等状态，批注草稿保留；
 * 渲染或详情分包加载异常只降级本卡（其余卡与主工作区不受影响），「重试渲染」会以新的懒加载实例重新导入详情。
 */
function DecisionCardDraft(props: DecisionCardProps) {
  const { run, decision } = props;
  const draftKey = JSON.stringify([run.id, decision.id]);
  const [note, setNoteState] = useState(() => noteDrafts.get(draftKey) ?? '');
  const [stale, setStale] = useState<StaleNotice | null>(null);
  // 原始 STALE 明细（ctx.stale）：与过期提示同级保存——刷新快照换新 rev 时卡体会重建，明细不随之丢失
  const [staleDetail, setStaleDetail] = useState<DecisionStaleDetail | null>(null);
  // 详情懒加载实例：保持稳定，避免 React 重试首次挂起渲染时换类型；重试时取最新的（失败后已自动换新）实例
  const [Details, setDetails] = useState(() => detailsAttempt);
  const snapshot = JSON.stringify([decision.rev, decision.context]);
  useEffect(() => {
    if (decision.state !== 'pending') noteDrafts.delete(draftKey);
  }, [decision.state, draftKey]);
  const setNote = (value: string): void => {
    if (value === '') noteDrafts.delete(draftKey);
    else noteDrafts.set(draftKey, value);
    setNoteState(value);
  };
  const bodyProps = {
    ...props,
    note,
    setNote,
    stale,
    setStale,
    staleDetail,
    setStaleDetail,
    onSubmitted: () => noteDrafts.delete(draftKey),
  };
  const detailed = DETAILED_KINDS.has(decision.kind);
  return (
    <ErrorBoundary name={detailed ? '决策详情' : '决策卡'} resetKeys={[snapshot]} onReset={() => setDetails(() => detailsAttempt)}>
      {detailed ? (
        <Suspense fallback={<p className="remedy-note" role="status">正在加载决策详情…</p>}>
          <Details key={snapshot} decision={decision} card={props.card ?? null} run={run}>
            {(details) => <DecisionCardBody {...bodyProps} details={details} />}
          </Details>
        </Suspense>
      ) : (
        <DecisionCardBody key={snapshot} {...bodyProps} />
      )}
    </ErrorBoundary>
  );
}

type DecisionDraftProps = DecisionCardProps & {
  note: string;
  setNote: (note: string) => void;
  stale: StaleNotice | null;
  setStale: (notice: StaleNotice | null) => void;
  /** 经 ctx.stale 透传给 'decision-card.section' 扩展的原始 STALE 明细（仅 DECISION_STALE 且形状校验通过时非空）。 */
  staleDetail: DecisionStaleDetail | null;
  setStaleDetail: (detail: DecisionStaleDetail | null) => void;
  onSubmitted: () => void;
};

/** 正式字段 `queuedDecisionCount`：排队等待激活的其余决策数（不含当前激活的待决卡）；缺失或非法时按 0 处理。 */
function queuedDecisionCount(run: OrchestrationRunView): number {
  const queued: unknown = run.queuedDecisionCount;
  return typeof queued === 'number' && Number.isSafeInteger(queued) && queued > 0 ? queued : 0;
}

function DecisionCardBody({
  run,
  decision,
  card = null,
  anchor = null,
  note,
  setNote,
  stale,
  setStale,
  staleDetail,
  setStaleDetail,
  onSubmitted,
  details,
}: DecisionDraftProps & {
  details?: DecisionDetailsPolicy;
}) {
  const noteId = useId();
  const hintId = useId();
  const headlineId = useId();
  const reasonsId = useId();
  const riskDescId = useId();
  const [armed, setArmed] = useState<DecisionOption | null>(null);
  const [challenge, setChallenge] = useState<ConfirmChallenge | null>(null);
  const [busy, setBusy] = useState(false);
  const [remoteChecked, setRemoteChecked] = useState(false);
  const [effortMax, setEffortMax] = useState(false);
  const composing = useRef(false);
  const busyRef = useRef(false);
  const lastRequest = useRef<{ key: string; id: string } | null>(null);
  /** 收到 CONFIRMATION_REQUIRED 的原始请求（确认后原样补上 options.confirm 重发）。 */
  const challengedReq = useRef<OrchDecideReq | null>(null);

  const interactive = decision.state === 'pending' && run.state === 'awaiting_decision';
  const queued = interactive ? queuedDecisionCount(run) : 0;
  // 运行页「等待并续跑」：只挂在当前停泊所对应的、已决议为 wait_and_resume 的容量 / 沙箱卡上；
  // 本卡发起的续跑结果按 run 保留，目标不再停泊（已续跑 / 重开待决卡）后仍显示结果，直到用户关闭——
  // 包括本卡自身被重开为待决（reopened）的情况：结果不随卡片状态隐藏，此时只显示结果、不提供触发
  const resumeEligible = !interactive && waitResumeDecision(run)?.id === decision.id;
  const resumeHeld = useRunInsightsStore((state) => state.resumes[run.id]?.decisionId === decision.id);
  const resumeHere = resumeEligible || resumeHeld;
  const fuseRounds = decision.kind === 'r3_fuse' ? r3FuseRounds(decision, card, run.reviews) : null;
  // 4 类详情卡：后端下发的中文标题原样保留（如「未配置验证」与「验证配置尚未信任」各有所指）；
  // 标题为空或不含中文时才回退为决策类别名，避免英文原文透出
  const title = details && !HAN_CHAR.test(decision.title) ? DECISION_KIND_LABEL[decision.kind] : decision.title;
  const headline = confirmationCopy(decisionHeadline({ ...decision, title }, fuseRounds));
  const confirmRequired = isConfirmRequiredDecision(decision, anchor);
  const guardTriggered = decision.kind === 'step_failure' && (
    decision.context.includes('D16') ||
    decision.context.includes('INTERRUPT_GUARD_TRIGGERED') ||
    anchor?.errorCode === 'INTERRUPT_GUARD_TRIGGERED' ||
    (interactive && run.errorCode === 'INTERRUPT_GUARD_TRIGGERED')
  );
  const needsCheck = decision.options.some((option) => needsRemoteCheck(option.choice, anchor));
  const extraRound = decision.options.find((option) => option.choice === 'authorize_extra_round') ?? null;
  // effort 升 max 只作用于 R3 熔断后执行席位的下一次 attempt；评审门禁（D4）的追加一轮由运行时忽略 effort
  const effortApplies = extraRound !== null && decision.kind !== 'd4_plan_dispute';
  const extraRoundReason = extraRound ? disabledReasonText(decision.kind, extraRound) : null;
  const gatePause = decision.kind === 'd4_plan_dispute' && decision.options.some((option) => GATE_PAUSE_CHOICES.has(option.choice));
  const riskFlags = riskFlagsOf(card);
  const riskItems = riskFlagItems(riskFlags);
  const noteLength = codePointLength(note);
  const locked = busy || challenge !== null;
  const remoteJobId = anchor && anchor.runner !== 'local' ? anchor.remoteJobId : null;

  const labelOf = (option: DecisionOption): string => decisionOptionLabel(decision.kind, option);
  const reasonDomId = (option: DecisionOption): string => `${reasonsId}-${option.choice}`;
  const noteOptions = gatePause
    ? decision.options.filter((option) => !isBlockedRemoteActionLabel(option.label) && D4_GATE_CHOICE_NOTE[option.choice])
    : [];

  const visibleReason = (option: DecisionOption): string | null => {
    const reasons = [disabledReasonText(decision.kind, option), details?.blockedReason(option.choice)].filter(Boolean);
    return reasons.length > 0 ? confirmationCopy(reasons.join(' ')) : null;
  };
  const reasonOptions = decision.options.filter(
    (option) => !isBlockedRemoteActionLabel(option.label) && visibleReason(option) !== null,
  );
  const blockedReason = (option: DecisionOption): string | null => {
    if (isBlockedRemoteActionLabel(option.label)) return '该操作不在此处提供';
    const disabled = visibleReason(option);
    if (disabled !== null) return disabled;
    if (needsRemoteCheck(option.choice, anchor) && !remoteChecked) return `请先勾选「${REMOTE_CHECK_LABEL}」`;
    return null;
  };

  /** 二次确认中的风险提示：远端重试 > 门禁带阻塞采纳 > effort 升 max。 */
  const confirmRisk = (option: DecisionOption): string | undefined => {
    if (needsRemoteCheck(option.choice, anchor)) return REMOTE_RETRY_RISK;
    if (gatePause && option.choice === 'accept_current' && option.requiresConfirm) return ACCEPT_BLOCKING_RISK;
    if (option.choice === 'authorize_extra_round' && effortApplies && effortMax) return EFFORT_MAX_RISK;
    return details?.risk(option.choice);
  };
  const requiresConfirmation = (option: DecisionOption) => option.requiresConfirm || details?.risk(option.choice) !== undefined;

  const closeGate = (): void => {
    challengedReq.current = null;
    setChallenge(null);
    setArmed(null);
  };

  const buildRequest = (option: DecisionOption): OrchDecideReq => {
    const trimmed = clipCodePoints(note, DECISION_NOTE_MAX).trim();
    const options: OrchDecideOptions = {};
    if (option.choice === 'authorize_extra_round' && effortApplies && effortMax) options.effortMax = true;
    // 后端既有参数（如「提高预算」的新上限）：只由详情策略给出，不新增载荷字段
    const extra = details?.requestOptions(option.choice);
    if (extra?.newMaxTokens !== undefined) options.newMaxTokens = extra.newMaxTokens;
    const key = JSON.stringify([run.id, decision.id, decision.rev, option.choice, options, trimmed]);
    if (lastRequest.current?.key !== key) lastRequest.current = { key, id: crypto.randomUUID() };
    return {
      requestId: lastRequest.current.id,
      runId: run.id,
      decisionId: decision.id,
      rev: decision.rev,
      choice: option.choice,
      ...(Object.keys(options).length > 0 ? { options } : {}),
      ...(trimmed !== '' ? { note: trimmed } : {}),
    };
  };

  /**
   * 宿主自身的过期提示（DECISION_STALE 与 ORCH_INVALID_TRANSITION 两个分支共用，行为与拆分前一致）：
   * 卡内提示条记录处理方并保留批注草稿，Toast 提示已刷新编排快照。
   */
  const noticeStale = (appError: AppError): void => {
    const resolver = resolverOfStaleDetail(appError.detail);
    setStale({ resolver, draft: clipCodePoints(note, DECISION_NOTE_MAX).trim() });
    // store 已在抛出前用 orch_get 刷新快照：与卡内提示一致，优先取最新决策视图上的处理方
    const latest = useOrchestrationStore.getState().runs[run.id]?.decisions.find((item) => item.id === decision.id);
    const sentence = resolverSentence(latest ? mergeResolver(resolverOfDecision(latest), resolver) : resolver);
    toast.warn('决策卡已过期，已刷新编排快照', {
      code: appError.code,
      message: sentence
        ? `${sentence}；请按最新状态重新决策（批注已保留）。`
        : '该决策已被处理、被替代或版本已变化；请按最新状态重新决策（批注已保留）。',
    });
  };

  /** 提交决策；`confirmation` 非空时把服务端挑战的确认凭据补到原请求上重发（同一 requestId）。 */
  const submit = async (option: DecisionOption, confirmation: ConfirmChallenge | null): Promise<void> => {
    if (busyRef.current || !interactive || blockedReason(option) !== null) return;
    const base = confirmation ? challengedReq.current : buildRequest(option);
    if (!base || base.choice !== option.choice) return;
    // 「本次以弱隔离运行」的 T3 确认只经顶层 confirm 提交（服务端对该选择拒绝任何 options）；其余沿用 options.confirm
    const req: OrchDecideReq = confirmation
      ? option.choice === 'run_weak_isolation'
        ? { ...base, confirm: confirmation.gate }
        : { ...base, options: { ...(base.options ?? {}), confirm: confirmation.gate } }
      : base;
    busyRef.current = true;
    setBusy(true);
    try {
      await useOrchestrationStore.getState().decide(req);
      onSubmitted();
      closeGate();
      setStale(null);
      setStaleDetail(null);
      toast.success('决策已提交', { message: `${labelOf(option)}（编排器按该选择继续）` });
    } catch (error) {
      const appError = toAppError(error);
      const next = readConfirmChallenge(appError, details?.challengeReason(option.choice));
      if (next) {
        // 服务端要求两段确认：保留原请求，展开 ConfirmGate 展示档位与摘要
        challengedReq.current = base;
        setChallenge(next);
        setArmed(option);
        return;
      }
      closeGate();
      if (appError.is('CONFIRM_DIGEST_MISMATCH')) {
        lastRequest.current = null;
        toast.warn('确认摘要已变化，请重新发起该选择', {
          code: appError.code,
          message: '服务端确认摘要与本次提交不一致（决策内容或状态已变化）；本次确认已作废，批注已保留。',
        });
      } else if (appError.is('DECISION_STALE')) {
        // 原始明细只在九字段形状严格相符时原样经 ctx.stale 透传给扩展，否则为 null
        setStaleDetail(readDecisionStaleDetail(appError.detail));
        noticeStale(appError);
      } else if (appError.is('ORCH_INVALID_TRANSITION')) {
        // 运行状态迁移冲突不携带 STALE 明细：即使 detail 带有形似字段也绝不透传给扩展
        setStaleDetail(null);
        noticeStale(appError);
      } else if (appError.is('GUARD_FORBIDDEN')) {
        // 服务端红线拒绝（如完整性红线、非桌面端信任验证命令）：不重发，给出自然中文原因
        toast.error('该选择被服务端安全守卫拒绝', {
          code: appError.code,
          message: details?.forbidden(option.choice) ?? appError.message,
        });
      } else {
        toast.error('决策提交失败', { code: appError.code, message: appError.message });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const choose = (option: DecisionOption): void => {
    if (busyRef.current || challenge !== null || blockedReason(option) !== null) return;
    if (requiresConfirmation(option)) {
      setArmed(option);
      return;
    }
    void submit(option, null);
  };

  const onNoteChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    const value = event.target.value;
    // 组字期间不截断（截断会打断输入法候选）；组字结束后再按码点裁剪
    setNote(composing.current ? value : clipCodePoints(value, DECISION_NOTE_MAX));
  };

  const onCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>): void => {
    composing.current = false;
    setNote(clipCodePoints(event.currentTarget.value, DECISION_NOTE_MAX));
  };

  const onNoteKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // FA-07：输入法组字期间的任何按键（含 Enter）都交给 IME，绝不提交
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && armed) {
      event.preventDefault();
      closeGate();
      return;
    }
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    if (armed) {
      // 服务端挑战只能在 ConfirmGate 内确认（T3 需逐项勾选），快捷键只确认纯前端二次确认
      if (challenge === null) void submit(armed, null);
      return;
    }
    const recommended = decision.options.filter((option) => option.recommended && !isBlockedRemoteActionLabel(option.label));
    if (recommended.length === 1) choose(recommended[0]);
  };

  const chosenOption = decision.choice ? decision.options.find((option) => option.choice === decision.choice) : undefined;
  const chosen = decision.choice ? (chosenOption ? labelOf(chosenOption) : CHOICE_LABEL[decision.choice]) : null;
  const resolvedIso = isoOf(decision.resolvedAt);
  const resolver = resolverOfDecision(decision);

  return (
    <article
      className={`decision-card kind-${decision.kind} state-${decision.state}${confirmRequired ? ' is-confirm-required' : ''}`}
      data-decision-id={decision.id}
      data-decision-kind={decision.kind}
      data-decision-state={decision.state}
      aria-labelledby={headlineId}
    >
      <header className="dc-head">
        <span className="dc-icon" aria-hidden="true">
          <Icon icon={Gavel} size="xs" />
        </span>
        <h4 className="dc-title" id={headlineId} data-testid="decision-title">
          {headline}
        </h4>
        <span className="dc-kind">{DECISION_KIND_LABEL[decision.kind]}</span>
        {card && <code className="dc-card">{card.cardKey}</code>}
        <RiskPassBadge flags={riskFlags} describedBy={riskItems.length > 0 ? riskDescId : undefined} />
        <span className={`pill-badge ${decision.state === 'pending' ? 'warn' : decision.state === 'resolved' ? 'ok' : ''}`}>
          {decision.state === 'pending' ? '等你拍板' : decision.state === 'resolved' ? '已处理' : '已失效'}
        </span>
      </header>
      {riskItems.length > 0 && (
        // 「带风险通过」徽标的无障碍描述段落（R1 m2）：视觉隐藏，逐条自然中文说明，经 aria-describedby 关联徽标
        <p id={riskDescId} className="sr-only" data-testid="decision-risk-desc">
          {`${card ? `关联任务卡 ${card.cardKey} ` : ''}带有风险标记，决策前请重点复核。${riskItems
            .map((item) => `${item.label}：${item.detail}`)
            .join(' ')}`}
        </p>
      )}

      {guardTriggered && (
        <div className="dc-guard" role={interactive ? 'alert' : undefined}>
          <Icon icon={ShieldAlert} size="sm" />
          <div>
            <strong>安全守卫已触发</strong>
            <p>安全守卫已实时中止涉及风险命令或路径的步骤。所有已落盘的有效沙箱产出均已保留，未回滚。</p>
            {interactive && <p>请核查产出，再从下方可用选项中选择重编、断点重试或全停。</p>}
          </div>
        </div>
      )}
      {queued > 0 && <p className="remedy-note is-boxed" role="status">还有 {queued} 项待处理</p>}
      {details?.panel(locked || !interactive)}
      {!details && decision.context.trim() !== '' && (
        <div className="dc-context">
          <MarkdownView source={confirmationCopy(decision.context)} />
        </div>
      )}
      <DecisionCardSlot run={run} decision={decision} card={card} stale={staleDetail} />

      {confirmRequired && (
        <p className="dc-blocked-note remedy-note is-boxed" data-testid="decision-confirm-required">
          <Icon icon={ShieldAlert} size="xs" />
          {CONFIRM_REQUIRED_NOTE}
        </p>
      )}
      {anchor && remoteJobId && (
        <RemoteJobPanel key={remoteJobId} taskId={remoteJobId} transportId={anchor.runner} allowReview={interactive && confirmRequired} />
      )}

      {stale && <DecisionStaleNotice notice={stale} decision={decision} interactive={interactive} />}

      {interactive ? (
        <>
          {(needsCheck || effortApplies) && (
            <div className="dc-checks">
              {needsCheck && (
                <label className="dc-check">
                  <input
                    type="checkbox"
                    checked={remoteChecked}
                    disabled={locked}
                    onChange={(event) => setRemoteChecked(event.target.checked)}
                  />
                  {REMOTE_CHECK_LABEL}
                  {anchor?.remoteJobId ? `（${anchor.remoteJobId}）` : ''}，同意新建一个远端任务
                </label>
              )}
              {effortApplies && (
                <label
                  className={`dc-check${extraRoundReason ? ' is-disabled' : ''}`}
                  title={extraRoundReason ? `「${extraRound ? labelOf(extraRound) : ''}」不可用：${confirmationCopy(extraRoundReason)}` : undefined}
                >
                  <input
                    type="checkbox"
                    checked={effortMax && extraRoundReason === null}
                    disabled={locked || extraRoundReason !== null}
                    aria-describedby={extraRound && extraRoundReason ? reasonDomId(extraRound) : undefined}
                    onChange={(event) => setEffortMax(event.target.checked)}
                  />
                  {EFFORT_MAX_LABEL}
                </label>
              )}
            </div>
          )}

          <div className="dc-options" role="group" aria-label="决策选项" aria-describedby={hintId}>
            {decision.options.map((option) => {
              if (isBlockedRemoteActionLabel(option.label)) {
                return (
                  <span key={option.choice} className="dc-option-blocked" data-choice={option.choice} role="note">
                    远端操作不在此处提供（C-14）
                  </span>
                );
              }
              const reason = blockedReason(option);
              return (
                <button
                  key={option.choice}
                  type="button"
                  className={`${optionClass(option)} dc-option`}
                  data-choice={option.choice}
                  data-recommended={option.recommended ? 'true' : 'false'}
                  data-requires-confirm={requiresConfirmation(option) ? 'true' : 'false'}
                  disabled={locked || reason !== null}
                  title={reason ?? (requiresConfirmation(option) ? '需要二次确认' : undefined)}
                  aria-pressed={armed?.choice === option.choice}
                  aria-describedby={reasonOptions.includes(option) ? reasonDomId(option) : undefined}
                  onClick={() => choose(option)}
                >
                  {labelOf(option)}
                  {option.recommended && <span className="dc-rec">推荐</span>}
                  {details?.badge(option.choice) && <span className="pill-badge warn">{details.badge(option.choice)}</span>}
                </button>
              );
            })}
          </div>
          {reasonOptions.length > 0 && (
            <ul className="dc-reasons" aria-label="不可用选项说明">
              {reasonOptions.map((option) => {
                const text = visibleReason(option);
                const hint = option.disabledReason ? disabledReasonHint(decision.kind, option.choice) : null;
                return (
                  <li key={option.choice} id={reasonDomId(option)} data-choice={option.choice}>
                    <span className="dc-reason-text">
                      {labelOf(option)}：{text}
                    </span>
                    {hint && hint !== text && <span className="dc-reason-hint">（{hint}）</span>}
                  </li>
                );
              })}
            </ul>
          )}
          {noteOptions.length > 0 && (
            <ul className="dc-option-notes" aria-label="选项说明" data-testid="decision-option-notes">
              {noteOptions.map((option) => (
                <li key={option.choice} data-choice={option.choice}>
                  <strong>{labelOf(option)}</strong>
                  <span>{D4_GATE_CHOICE_NOTE[option.choice]}</span>
                </li>
              ))}
            </ul>
          )}

          {armed && (
            <ConfirmGate
              // 新的服务端挑战重新挂载：重置核对项并把焦点放回安全默认
              key={challenge?.gate.digest ?? 'local'}
              className="dc-confirm"
              action={labelOf(armed)}
              target={`rev ${decision.rev}`}
              impact={
                challenge
                  ? '服务端要求对该选择再次确认；确认后以同一请求补交确认凭据，提交后不可撤回。'
                  : '将立即提交给编排器，提交后不可撤回。'
              }
              challenge={challenge}
              risk={confirmRisk(armed)}
              danger={armed.choice === 'stop'}
              busy={busy}
              confirmDisabled={blockedReason(armed) !== null}
              confirmLabel="确认提交"
              cancelLabel="返回"
              initialFocus={challenge ? 'cancel' : 'confirm'}
              onCancel={closeGate}
              onConfirm={() => submit(armed, challenge)}
            />
          )}

          <div className="dc-note-wrap">
            <label className="dc-note-label" htmlFor={noteId}>
              批注（可选，≤ {DECISION_NOTE_MAX.toLocaleString('en-US')} 字，随决策写入审计）
            </label>
            <textarea
              id={noteId}
              className="dc-note"
              rows={2}
              value={note}
              disabled={locked}
              placeholder="说明你的判断依据（会出现在中控汇报与审计回执中）"
              aria-describedby={hintId}
              onChange={onNoteChange}
              onCompositionStart={() => {
                composing.current = true;
              }}
              onCompositionEnd={onCompositionEnd}
              onKeyDown={onNoteKeyDown}
            />
            <div className="dc-note-foot" id={hintId}>
              <span>
                {challenge
                  ? '服务端确认待处理：批注与选项已锁定，返回后可修改'
                  : 'Ctrl/⌘ + Enter：确认已展开的二次确认，或选择唯一推荐项（输入法组字期间不触发）'}
              </span>
              <span className={`dc-note-count${noteLength >= DECISION_NOTE_MAX ? ' is-full' : ''}`} data-testid="decision-note-count">
                {noteLength.toLocaleString('en-US')} / {DECISION_NOTE_MAX.toLocaleString('en-US')}
              </span>
            </div>
          </div>
        </>
      ) : (
        <dl className="dc-receipt" data-testid="decision-receipt">
          <div>
            <dt>选择</dt>
            <dd>{chosen ? confirmationCopy(chosen) : decision.state === 'superseded' ? '未选择（已被替代：编排已取消或出现新决策）' : '未记录'}</dd>
          </div>
          {hasResolver(resolver) && (
            <div>
              <dt>处理方</dt>
              <dd data-testid="decision-resolver">{resolverLabel(resolver)}</dd>
            </div>
          )}
          <div>
            <dt>时间</dt>
            <dd>
              {resolvedIso ? (
                <time dateTime={resolvedIso} title={resolvedIso}>
                  {formatTurnTime(decision.resolvedAt ?? 0)}
                </time>
              ) : (
                <span className="unrecorded">未记录</span>
              )}
            </dd>
          </div>
          <div>
            <dt>批注</dt>
            <dd>{decision.note && decision.note.trim() !== '' ? decision.note : '（无）'}</dd>
          </div>
          <div>
            <dt>版本</dt>
            <dd>
              <code>rev {decision.rev}</code>
            </dd>
          </div>
        </dl>
      )}
      {resumeHere && <WaitAndResume key={decision.id} run={run} decision={decision} eligible={resumeEligible} />}
    </article>
  );
}
