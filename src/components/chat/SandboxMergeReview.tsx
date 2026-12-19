/**
 * SandboxMergeReview：沙箱产出合入审阅（经 ConfirmGate 二次确认）。
 *
 * - 预览与提交彻底分离：打开时、切换执行次数 / 合入目标、或点击「刷新预览」时调用只读的合入预览命令，
 *   展示服务端权威摘要（产出摘要、目标版本、目标状态、文件、越界 / 不可覆写路径、既有合入回执与确认凭据）。
 *   提交只针对「当前这份」预览：预览加载中或已过期时提交按钮保持禁用。
 * - 幂等键（UUIDv7，单调时间有序）的生命周期：同一份预览上的重试（网络超时、临时错误、合入冲突处理后）沿用
 *   同一个键，服务端按「同键同载荷」幂等重放；每份新预览（手动刷新、漂移后自动刷新、切换执行次数 / 目标）以及
 *   切换「再次合入」（参与服务端载荷摘要）都会换新键。
 * - 确认凭据：提交时原样回传预览下发的 `confirm`（有越界文件时为 T3 越界合入），前端绝不自行构造摘要。
 * - 错误分流：前置状态陈旧按 `detail.reason` 区分——普通漂移自动刷新预览并换键；「写入中断」进入阻断级恢复保护
 *   （不自动刷新、禁用提交，防止循环重提）；「上次失败」提示后刷新换键。已有合入回执（预览返回或提交被拒）时
 *   须勾选「再次合入」才可提交；合入冲突无法在只读预览阶段提前发现，提交失败时说明原因并保留同键重试。
 * - 越界：不可覆写路径（Git 内部文件、符号链接 / 目录联接等）只读列出、不提供勾选框并直接禁用提交；其余越界路径
 *   须逐项全部勾选并输入确认短语，才携带完整的已核对路径数组提交。
 * - 作用域：预览查询与中断恢复确认共用一个可主动失效的作用域（适配器世代、项目、会话、run、任务卡、目标工作树、
 *   执行次数与刷新次数）。任一维度变化即令在途请求立即中止、撤下打开中的恢复确认；被动失效时自动换新作用域并
 *   重新获取预览，界面不会停在加载态。
 */

import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { RefreshCw } from 'lucide-react';
import { Icon } from '../Icon';
import {
  createIpcScope,
  getIpcBackendEpoch,
  invokeGuardedCommand,
  ipc,
  subscribeIpcBackendEpoch,
  type IpcScope,
  type MergeReceiptView,
  type SandboxMergePreviewRes,
  type SandboxMergeRes,
} from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { OrchestrationRunView, SandboxOutputView, TaskCardView } from '../../ipc/types';
import { useSlot } from '../../kernel/extensions';
import type { MergeReviewPanelContext } from '../../kernel/slotContexts';
import { useEnabledModules } from '../../state/kernelModules';
import { refreshAfterWriteLockConflict } from '../../state/projectWriteLock';
import { useWorkspaceStore } from '../../state/projects';
import { ConfirmGate } from '../common/ConfirmGate';
import { digestPreview, readConfirmChallenge, type ConfirmChallenge } from '../common/confirmationCopy';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { ErrorCard } from '../common/ErrorCard';
import { isFinishedWorktree, useProjectWorktrees } from '../drawer/useProjectWorktrees';
import { CHANGE_KIND_LABEL } from './orchMeta';

/** 越界文件强制合入的确认短语（须逐字输入）。 */
export const FORCE_MERGE_PHRASE = '确认强制合入';

/** 合入审阅文案（单测与截图核对以此为准）。 */
export const MERGE_REVIEW_TEXT = {
  remerge: '再次合入（允许覆写前次合入）',
  nonOverridable: '不可通过界面覆写（需在沙箱或项目外手动处理）',
  drift: '目标状态或产出已变化，已自动刷新预览，请核对后再确认',
  previouslyFailed: '使用同一幂等键的上次合入未能完成（已失败）；已重新获取预览并更换幂等键，请核对后再确认',
  duplicate: '该执行次数已合入过所选目标；如确需再次合入，请勾选「再次合入（允许覆写前次合入）」后再确认',
  reissued: '服务端确认凭据或幂等键已失效，已重新获取预览并更换幂等键，请核对后再确认',
  interrupted: '上次合入在写入阶段中断，当前处于恢复保护状态，不能直接重新提交',
  mergeConflict:
    '目标中存在已暂存（git add）的修改，或目标文件已偏离沙箱基线；这类冲突无法在只读预览阶段提前发现。请先处理目标中的冲突，再重试合入。',
  retryHint: '可直接再次确认重试：将沿用同一幂等键，服务端对同一次合入最多执行一次。',
} as const;

/* ───────────────────────── UUIDv7 幂等键 ───────────────────────── */

let lastKeyMs = -1;
let keySeq = 0;

function randomSeq(): number {
  const seed = new Uint16Array(1);
  crypto.getRandomValues(seed);
  // 10 位随机起点：同一毫秒内至少还能递增 3072 次
  return seed[0] & 0x3ff;
}

/**
 * 生成 RFC 9562 UUIDv7（36 字符小写十六进制 + 连字符）：48 位毫秒时间戳 + 12 位单调计数 + 62 位随机数。
 * 同一毫秒内计数递增；计数溢出或系统时钟回拨时借用下一毫秒——字典序始终与生成顺序一致。
 */
export function newIdempotencyKey(now: number = Date.now()): string {
  let ms = Math.max(Math.floor(now), lastKeyMs);
  if (ms === lastKeyMs) {
    keySeq += 1;
    if (keySeq > 0xfff) {
      ms += 1;
      keySeq = randomSeq();
    }
  } else {
    keySeq = randomSeq();
  }
  lastKeyMs = ms;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let rest = ms;
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  bytes[6] = 0x70 | (keySeq >> 8);
  bytes[7] = keySeq & 0xff;
  bytes[8] = 0x80 | (bytes[8] & 0x3f);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/* ───────────────────────── 组件 ───────────────────────── */

/** 一份预览及其恢复确认共用的作用域：覆盖适配器世代、项目、会话、run、任务卡、执行次数、合入目标与刷新次数。 */
type ReviewScope = IpcScope & { selection: string };

interface Activity {
  scope: ReviewScope;
  merging: boolean;
}

interface PreviewSnapshot {
  data: SandboxMergePreviewRes;
  scope: ReviewScope;
}

interface Failure {
  error: AppError;
  /** true = 保留同一幂等键（再次确认即同键重试）；false = 已刷新预览并换键。 */
  sameKey: boolean;
  recovery?: boolean;
}

interface Notice {
  tone: 'warn' | 'info';
  text: string;
}

const TARGET_HEAD_LABEL: ReadonlyMap<string, string> = new Map([
  ['NON_GIT', '非 Git 目录'],
  ['TARGET_MISSING', '目标目录不存在'],
  ['TARGET_UNAVAILABLE', '无法读取目标目录'],
  ['ARCHIVE_UNAVAILABLE', '无法读取沙箱存档'],
]);

function staleReason(error: AppError): string | null {
  const detail: unknown = error.detail;
  if (typeof detail !== 'object' || detail === null) return null;
  const reason = (detail as { reason?: unknown }).reason;
  return typeof reason === 'string' ? reason : null;
}

function interruptedMergeId(error: AppError): string | null {
  const detail = error.detail;
  if (typeof detail !== 'object' || detail === null) return null;
  const id = (detail as { interruptedMergeId?: unknown }).interruptedMergeId;
  return typeof id === 'string' && id !== '' ? id : null;
}

function selectionOf(attempt: number, target: string): string {
  return JSON.stringify([attempt, target]);
}

export interface MergeReviewSlotProps {
  run: OrchestrationRunView;
  card: TaskCardView;
  /** 合入目标（工作树 id）；空串 = 项目主目录（ctx.worktreeRef 为 null）。 */
  target: string;
  /** 执行次数，原样写入 ctx.attempt（缺省 null；两个宿主均显式传入）。 */
  attempt?: number | null;
  /** 有效合入回执，原样写入 ctx.receipt（缺省 null）。 */
  receipt?: MergeReceiptView | SandboxMergeRes | null;
}

/**
 * M1-F05 · 'merge-review.panel' 渲染位：功能模块按 ctx（runId / cardKey / 执行次数 / 合入目标 / 有效回执）补充的只读
 * 面板（如卡级隔离工作区与收割引用）。没有注册、谓词为假或模块缺席时不渲染；不参与合入预览、确认与提交。
 * M1-F05·FIX（RQ-7）：审阅面板内传入当前所选的执行次数 / 目标与「当前有效预览」返回的既有合入记录（alreadyApplied；
 * 刷新在途或失败时为 null）；合入成功后审阅面板卸载，TaskFlowCard 的已合入回执处经懒加载复用本组件（与审阅面板同一
 * chunk，插槽注册表不进入口），传入该次实际合入的执行次数、目标与回执。
 */
export function MergeReviewSlot({ run, card, target, attempt = null, receipt = null }: MergeReviewSlotProps) {
  const enabledModules = useEnabledModules();
  const worktreeRef = target === '' ? null : target;
  const ctx = useMemo<MergeReviewPanelContext>(
    () => ({
      projectId: run.projectId,
      enabledModules,
      runId: run.id,
      cardKey: card.cardKey,
      taskCardId: card.id,
      attempt,
      worktreeRef,
      receipt,
    }),
    [run.projectId, run.id, enabledModules, card.cardKey, card.id, attempt, worktreeRef, receipt],
  );
  const extensions = useSlot('merge-review.panel', ctx);
  if (extensions.length === 0) return null;
  return (
    <div className="smr-slot" data-slot="merge-review.panel">
      {extensions.map(({ id, Component }) => (
        <ErrorBoundary key={id} name="合入审阅补充信息">
          <Suspense fallback={null}>
            <Component ctx={ctx} />
          </Suspense>
        </ErrorBoundary>
      ))}
    </div>
  );
}

/** 一次成功合入：服务端回执（原样，不复制）与该次实际合入的执行次数 / 合入目标（空串 = 项目主目录）。 */
export interface MergeApplied {
  readonly receipt: SandboxMergeRes;
  readonly attempt: number;
  readonly target: string;
}

interface SandboxMergeReviewProps {
  run: OrchestrationRunView;
  card: TaskCardView;
  outputs: SandboxOutputView[];
  onCancel: () => void;
  /** 合入成功：实参只有服务端回执本身（既有调用方与断言不变）。 */
  onMerged: (receipt: SandboxMergeRes) => void;
  /**
   * M1-F05·FIX R2（RQ-7）：合入成功时先于 onMerged、在同一次回调内回报该次实际合入的回执、执行次数与目标——
   * 已合入回执处的 'merge-review.panel' 据此透传 ctx.attempt / ctx.worktreeRef（不写死项目主目录或最近一次执行）。
   * 可选；回执与 onMerged 收到的是同一对象。
   */
  onApplied?: (applied: MergeApplied) => void;
}

export function SandboxMergeReview(props: SandboxMergeReviewProps) {
  const { run, card } = props;
  const projectId = useWorkspaceStore((state) => state.activeProjectId);
  const sessionId = useWorkspaceStore((state) => state.activeSessionId);
  const [workspaceRev, bumpWorkspaceRev] = useState(0);
  useLayoutEffect(() => useWorkspaceStore.subscribe((state, previous) => {
    if (state.activeProjectId !== previous.activeProjectId || state.activeSessionId !== previous.activeSessionId) {
      bumpWorkspaceRev((rev) => rev + 1);
    }
  }), []);
  if (projectId !== run.projectId || sessionId !== run.sessionId) return null;
  return <MergeSelection key={JSON.stringify([workspaceRev, projectId, sessionId, run.id, card.id])} {...props} />;
}

interface Selection {
  attempt: number;
  target: string;
}

function MergeSelection(props: SandboxMergeReviewProps) {
  const epoch = useSyncExternalStore(subscribeIpcBackendEpoch, getIpcBackendEpoch);
  const attempts = [...new Set(props.outputs.map(({ attempt }) => attempt))].sort((a, b) => b - a);
  const [selection, setSelection] = useState<Selection>({ attempt: attempts[0], target: '' });
  if (attempts.length === 0) return null;
  const fallbackAttempt = attempts.includes(selection.attempt) ? null : attempts[0];
  return <MergeReview key={JSON.stringify([epoch, fallbackAttempt])} {...props} {...selection}
    attempt={fallbackAttempt ?? selection.attempt} attempts={attempts} epoch={epoch} onSelect={setSelection} />;
}

function MergeReview({ run, card, onCancel, onMerged, onApplied, attempt, target, attempts, epoch, onSelect }: SandboxMergeReviewProps & Selection & {
  attempts: number[];
  epoch: number;
  onSelect: (selection: Selection) => void;
}) {
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<PreviewSnapshot | null>(null);
  const [previewError, setPreviewError] = useState<{ scope: ReviewScope; error: AppError } | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => newIdempotencyKey());
  const [allowRemerge, setAllowRemerge] = useState(false);
  const [approved, setApproved] = useState<readonly string[]>([]);
  const [phrase, setPhrase] = useState('');
  const [operation, setOperation] = useState<Activity | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [interrupted, setInterrupted] = useState<{ selection: string; mergeId: string | null } | null>(null);
  const [recovery, setRecovery] = useState<{
    mergeId: string;
    challenge: ConfirmChallenge;
    scope: ReviewScope;
  } | null>(null);
  const [duplicate, setDuplicate] = useState<string | null>(null);
  /** 作用域被动失效（切换项目 / 会话、后端重置等）时递增：换新作用域并自动重新获取预览，不停留在加载态。 */
  const [generation, setGeneration] = useState(0);
  const [reviewScope, setReviewScope] = useState<ReviewScope | null>(null);
  const scopeRef = useRef<ReviewScope | null>(null);
  const activity = useRef<Activity | null>(null);
  const worktrees = useProjectWorktrees(run.projectId);
  const targets = worktrees.trees.filter(isFinishedWorktree);
  const selectedTree = targets.find(({ id }) => id === target);
  const selectionKey = selectionOf(attempt, target);
  /** 目标工作树的身份（路径）；所选工作树消失或换了路径都会令当前作用域失效。 */
  const targetPath = target === '' ? '' : (selectedTree?.path ?? null);
  const busy = operation !== null && operation.scope === reviewScope && reviewScope.current();
  const merging = busy && operation.merging;

  useLayoutEffect(() => {
    let disposed = false;
    const matches = () => {
      const state = useWorkspaceStore.getState();
      return state.activeProjectId === run.projectId && state.activeSessionId === run.sessionId;
    };
    const scope: ReviewScope = Object.assign(
      createIpcScope(() => epoch === getIpcBackendEpoch() && matches()),
      { selection: selectionKey },
    );
    // 任何失效都立即撤下打开中的恢复确认并换新作用域（随后自动重新获取预览）。
    scope.onInvalidate(() => {
      if (disposed) return;
      setRecovery(null);
      setGeneration((value) => value + 1);
    });
    scopeRef.current = scope;
    setReviewScope(scope);
    // Invalidate even if a switch away and back is batched into one React render.
    const offStore = useWorkspaceStore.subscribe((state, previous) => {
      if (state.activeProjectId !== previous.activeProjectId || state.activeSessionId !== previous.activeSessionId) {
        scope.invalidate();
      }
    });
    const offEpoch = subscribeIpcBackendEpoch(() => scope.invalidate());
    return () => {
      disposed = true;
      scope.invalidate();
      offStore();
      offEpoch();
    };
  }, [epoch, run.projectId, run.sessionId, run.id, card.id, selectionKey, targetPath, revision, generation]);

  // 只读预览：挂载、切换执行次数 / 目标、手动或自动刷新、作用域换新时重新获取；每份新预览都换新幂等键。
  // 所选工作树身份未确定（目标列表加载中、读取失败或已不存在）时不派发：身份一确定作用域就会换新，提前发出的请求注定作废。
  useEffect(() => {
    const scope = reviewScope;
    if (!scope?.current() || targetPath === null) return;
    void ipc
      .sandboxMergePreview({
        runId: run.id,
        taskCardId: card.id,
        attempt,
        ...(target !== '' ? { targetWorktreeId: target } : {}),
      }, scope)
      .then(
        (data) => {
          if (!scope.current()) return;
          setPreview({ data, scope });
          // A successful refresh supersedes a write-time interruption report.
          setInterrupted(null);
          setPreviewError(null);
          setIdempotencyKey(newIdempotencyKey());
          setApproved([]);
          setPhrase('');
        },
        (error: unknown) => {
          if (scope.current()) setPreviewError({ scope, error: toAppError(error) });
        },
      );
  }, [reviewScope, run.id, card.id, attempt, target, targetPath]);

  const isFresh = (scope: ReviewScope) => scope === reviewScope && scope.current();
  const fresh = preview && isFresh(preview.scope) ? preview.data : null;
  const shown = preview?.scope.selection === selectionKey ? preview.data : null;
  const loadError = previewError && isFresh(previewError.scope) ? previewError.error : null;
  /** 目标身份未确定时不派发预览，也就不显示「正在读取服务端合入预览」（目标工作树自身的加载 / 错误另有提示）。 */
  const loading = targetPath !== null && fresh === null && loadError === null;
  const files = shown?.files ?? [];
  const targetHeadLabel = shown ? TARGET_HEAD_LABEL.get(shown.targetHead) : undefined;
  const nonOverridable = shown?.nonOverridablePaths ?? [];
  const overridable = (shown?.outOfScopePaths ?? []).filter((path) => !nonOverridable.includes(path));
  const approvedPaths = overridable.filter((path) => approved.includes(path));
  const forcing = overridable.length > 0;
  const forceReady = !forcing || (approvedPaths.length === overridable.length && phrase.trim() === FORCE_MERGE_PHRASE);
  const alreadyApplied = shown?.alreadyApplied ?? null;
  const duplicated = alreadyApplied !== null || duplicate === selectionKey;
  const writeInterruption = interrupted?.selection === selectionKey ? interrupted : null;
  const blocked = writeInterruption !== null || Boolean(shown?.interruptedMergeId);
  const mergeId = writeInterruption?.mergeId ?? fresh?.interruptedMergeId ?? null;
  const invalidTarget =
    target !== '' && (worktrees.loading || worktrees.error !== null || !selectedTree);
  const pendingRecovery =
    !invalidTarget && fresh !== null && reviewScope !== null && recovery?.scope === reviewScope ? recovery : null;
  const confirmDisabled =
    fresh === null ||
    files.length === 0 ||
    invalidTarget ||
    blocked ||
    nonOverridable.length > 0 ||
    !forceReady ||
    (duplicated && !allowRemerge);
  const challenge: ConfirmChallenge | null = fresh
    ? { gate: fresh.confirm, tier: fresh.confirm.reason === 'out_of_scope_merge' ? 't3' : 't2', summary: null }
    : null;

  function reloadPreview(): void {
    scopeRef.current?.invalidate();
    activity.current = null;
    setOperation(null);
    setRecovery(null);
    setRevision((value) => value + 1);
  }

  function refreshPreview(): void {
    if (activity.current?.merging && activity.current.scope.current()) return;
    setNotice(null);
    setFailure(null);
    reloadPreview();
  }

  function select(next: Selection): void {
    if (activity.current?.merging && activity.current.scope.current()) return;
    reloadPreview();
    onSelect(next);
    setAllowRemerge(false);
    setApproved([]);
    setPhrase('');
    setNotice(null);
    setFailure(null);
  }

  function toggleRemerge(checked: boolean): void {
    setAllowRemerge(checked);
    // allowRemerge 参与服务端载荷摘要：切换即换新幂等键，避免「同键不同载荷」冲突
    setIdempotencyKey(newIdempotencyKey());
    setFailure(null);
  }

  function toggleApproved(path: string, checked: boolean): void {
    setApproved((previous) => {
      const rest = previous.filter((item) => item !== path);
      return checked ? [...rest, path] : rest;
    });
  }

  function recover(error: AppError, selection: string): void {
    if (error.is('SANDBOX_MERGE_STALE')) {
      const reason = staleReason(error);
      if (reason === 'interrupted_applying') {
        // 阻断级：服务端仍有「写入中」记录。不自动刷新预览（防止循环重提），本次选择内禁用提交
        setInterrupted({ selection, mergeId: interruptedMergeId(error) });
        return;
      }
      setNotice({
        tone: 'warn',
        text: reason === 'previously_failed' ? MERGE_REVIEW_TEXT.previouslyFailed : MERGE_REVIEW_TEXT.drift,
      });
      reloadPreview();
      return;
    }
    if (error.is('SANDBOX_MERGE_DUPLICATE')) {
      setDuplicate(selection);
      setAllowRemerge(false);
      setNotice({ tone: 'info', text: MERGE_REVIEW_TEXT.duplicate });
      reloadPreview();
      return;
    }
    if (error.is('IDEMPOTENCY_CONFLICT', 'CONFIRM_DIGEST_MISMATCH', 'CONFIRMATION_REQUIRED')) {
      setNotice({ tone: 'warn', text: MERGE_REVIEW_TEXT.reissued });
      setFailure({ error, sameKey: false });
      reloadPreview();
      return;
    }
    if (error.is('SANDBOX_VIOLATION')) {
      // 越界集合或不可覆写路径与已审阅的预览不一致：展示原因并重新获取预览
      setFailure({ error, sameKey: false });
      reloadPreview();
      return;
    }
    // 网络超时 / 临时错误 / 合入冲突 / 写入锁等：保留同一幂等键，再次确认即同键重试
    setFailure({ error, sameKey: true });
  }

  async function merge(): Promise<void> {
    const reviewed = fresh;
    if (activity.current?.scope.current() || confirmDisabled || reviewed === null || !preview?.scope.current()) return;
    const scope = preview.scope;
    const selection = selectionKey;
    const ticket = { scope, merging: true };
    activity.current = ticket;
    setOperation(ticket);
    setFailure(null);
    setNotice(null);
    try {
      const receipt = await invokeGuardedCommand('sandbox_merge_outputs', {
        runId: run.id,
        taskCardId: card.id,
        attempt,
        ...(target !== '' ? { targetWorktreeId: target } : {}),
        expectedOutputsDigest: reviewed.outputsDigest,
        expectedTargetHead: reviewed.targetHead,
        expectedTargetState: reviewed.targetState,
        idempotencyKey,
        confirm: reviewed.confirm,
        approvedOutOfScopePaths: approvedPaths,
        allowRemerge,
      }, scope.current);
      if (scope.current()) {
        // attempt / target 取自本次提交发出时的选择（合入在途期间选择控件禁用，select() 亦拒绝切换）
        onApplied?.({ receipt, attempt, target });
        onMerged(receipt);
      }
    } catch (error) {
      if (!scope.current()) return;
      const appError = toAppError(error);
      refreshAfterWriteLockConflict(appError, run.projectId);
      recover(appError, selection);
    } finally {
      finish(ticket);
    }
  }

  async function recoverInterrupted(confirmation: typeof recovery = null): Promise<void> {
    if (activity.current?.scope.current() || !mergeId || invalidTarget || fresh === null || !preview || !isFresh(preview.scope) ||
      (confirmation && (confirmation.mergeId !== mergeId || confirmation.scope !== preview.scope))) return;
    const scope = preview.scope;
    const ticket = { scope, merging: false };
    activity.current = ticket;
    setOperation(ticket);
    setFailure(null);
    setNotice(null);
    try {
      await ipc.sandboxMergeRecover({ mergeId, ...(confirmation ? { confirm: confirmation.challenge.gate } : {}) }, scope);
      if (!scope.current()) return;
      setInterrupted(null);
      setPreview(null);
      setAllowRemerge(false);
      setNotice({ tone: 'info', text: '中断记录已标记为失败。请核对新的预览，再决定是否重试合入。' });
      reloadPreview();
    } catch (error) {
      if (!scope.current()) return;
      const appError = toAppError(error);
      const next = readConfirmChallenge(appError, 'sandbox_merge');
      if (next) {
        setRecovery({ mergeId, challenge: next, scope });
        return;
      }
      setRecovery(null);
      refreshAfterWriteLockConflict(appError, run.projectId);
      setFailure({ error: appError, sameKey: false, recovery: true });
      if (appError.is('CONFIRM_DIGEST_MISMATCH') || staleReason(appError) === 'not_applying') reloadPreview();
    } finally {
      finish(ticket);
    }
  }

  function finish(ticket: Activity): void {
    if (activity.current !== ticket) return;
    activity.current = null;
    if (ticket.scope.current()) setOperation(null);
  }

  const risk =
    forcing || allowRemerge ? (
      <>
        {forcing && (
          <p>
            本次合入包含 {overridable.length} 个越界文件：须逐项勾选并输入「{FORCE_MERGE_PHRASE}」后才会强制写入，
            回执与任务卡会标记「强制越界合入」。
          </p>
        )}
        {allowRemerge && <p>已允许再次合入：将覆写前次合入写入目标的文件。</p>}
      </>
    ) : undefined;

  const mergeGate = (
    <ConfirmGate
      action="合入沙箱产出"
      target={card.cardKey}
      impact="确认后将把沙箱产出写入目标工作树，不会自动提交 Git commit。"
      challenge={challenge}
      risk={risk}
      danger={forcing || allowRemerge}
      busy={busy}
      confirmDisabled={confirmDisabled}
      confirmLabel={failure?.sameKey ? '重试合入沙箱产出' : undefined}
      onCancel={() => {
        scopeRef.current?.invalidate();
        onCancel();
      }}
      onConfirm={merge}
    >
      <div className="remedy-row">
        <label className="m4-field">
          执行次数
          <select
            className="remedy-input"
            value={attempt}
            disabled={merging}
            onChange={(event) => select({ attempt: Number(event.target.value), target })}
          >
            {attempts.map((number, index) => (
              <option key={number} value={number}>
                第 {number} 次{index === 0 ? '（最近有产出）' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="m4-field">
          合入目标
          <select
            className="remedy-input"
            value={target}
            disabled={merging}
            onChange={(event) => select({ attempt, target: event.target.value })}
          >
            <option value="">项目主目录</option>
            {target && !selectedTree && (
              <option value={target} disabled>
                所选工作树不可用
              </option>
            )}
            {targets.map((tree) => (
              <option key={tree.id} value={tree.id}>
                {tree.branch}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="btn-subtle btn-sm" disabled={merging} onClick={refreshPreview}>
          <Icon icon={RefreshCw} size="xs" />
          刷新预览
        </button>
      </div>
      {selectedTree && <code className="m4-path">{selectedTree.path}</code>}
      {worktrees.loading && (
        <p className="remedy-note" role="status">
          正在读取目标工作树…
        </p>
      )}
      {worktrees.error && (
        <ErrorCard
          compact
          error={worktrees.error}
          where="目标工作树"
          onRetry={worktrees.refresh}
          retryMode="always"
        />
      )}
      {loading && (
        <p className="remedy-note" role="status" data-testid="merge-preview-loading">
          正在读取服务端合入预览…
        </p>
      )}
      {loadError && (
        <ErrorCard
          compact
          error={loadError}
          where="合入预览"
          onRetry={refreshPreview}
          retryMode="always"
          retryLabel="重新获取预览"
        />
      )}
      {notice && (
        <p className={`remedy-note tone-${notice.tone}`} role="status" data-testid="merge-notice">
          {notice.text}
        </p>
      )}
      {blocked && (
        <section className="tf-risk" aria-label="合入中断" data-testid="merge-interrupted">
          <p className="tf-risk-head" role="alert">
            <strong>{MERGE_REVIEW_TEXT.interrupted}</strong>
          </p>
          <p>
            服务端仍保留一条「写入中」的合入记录：上次合入在写入目标文件时中断。为避免重复写入，本窗口已禁用再次提交，
            也不会自动刷新预览。
          </p>
          <p>请先检查目标文件。恢复只将中断记录标记为失败，不会回滚或修改目标文件。</p>
          {mergeId ? (
            <button type="button" className="btn-subtle btn-sm" disabled={busy || fresh === null || invalidTarget || pendingRecovery !== null} onClick={() => void recoverInterrupted()}>
              确认恢复中断状态
            </button>
          ) : (
            <p className="remedy-note">请刷新预览以获取最新的中断记录。</p>
          )}
        </section>
      )}
      {shown && (
        <dl className="tf-facts" aria-label="服务端合入预览" data-testid="merge-preview-summary">
          <div className="tf-fact">
            <dt>产出摘要</dt>
            <dd>
              <code title={shown.outputsDigest} data-testid="merge-outputs-digest">
                {digestPreview(shown.outputsDigest)}
              </code>
            </dd>
          </div>
          <div className="tf-fact">
            <dt>目标版本</dt>
            <dd>
              {targetHeadLabel ? (
                <span className="unrecorded" data-testid="merge-target-head">
                  {targetHeadLabel}
                </span>
              ) : (
                <code title={shown.targetHead} data-testid="merge-target-head">
                  {digestPreview(shown.targetHead)}
                </code>
              )}
            </dd>
          </div>
          <div className="tf-fact">
            <dt>目标状态</dt>
            <dd>
              <code title={shown.targetState} data-testid="merge-target-state">
                {digestPreview(shown.targetState)}
              </code>
            </dd>
          </div>
          <div className="tf-fact">
            <dt>幂等键</dt>
            <dd>
              <code title={idempotencyKey} data-testid="merge-idempotency-key">
                {digestPreview(idempotencyKey)}
              </code>
            </dd>
          </div>
        </dl>
      )}
      {duplicated && (
        <section className="tf-risk" aria-label="既有合入记录" data-testid="merge-already-applied">
          <p className="tf-risk-head">
            <strong>该执行次数已合入过所选目标</strong>
          </p>
          {alreadyApplied ? (
            <p className="remedy-note">
              合入编号 <code title={alreadyApplied.mergeId}>{digestPreview(alreadyApplied.mergeId)}</code> · 已合入{' '}
              {alreadyApplied.mergedFiles.length} 个文件
              {alreadyApplied.forcedOutOfScope.length > 0
                ? ` · 其中强制越界 ${alreadyApplied.forcedOutOfScope.length} 个`
                : ''}{' '}
              · <code>{alreadyApplied.targetPath}</code>
            </p>
          ) : (
            <p className="remedy-note">服务端已有该执行次数合入所选目标的记录。</p>
          )}
          <label className="confirm-gate-ack">
            <input
              type="checkbox"
              checked={allowRemerge}
              disabled={busy || blocked}
              onChange={(event) => toggleRemerge(event.target.checked)}
            />
            {MERGE_REVIEW_TEXT.remerge}
          </label>
          {!allowRemerge && <p className="remedy-note">未勾选前不会重复合入，提交按钮保持禁用。</p>}
        </section>
      )}
      {shown && (
        <>
          <strong>待合入 {files.length} 个文件</strong>
          <ul className="m4-change-list" aria-label="待合入文件">
            {files.map((output) => (
              <li key={output.relPath} data-path={output.relPath}>
                <span className={`tf-out-kind kind-${output.changeKind}`}>
                  {CHANGE_KIND_LABEL[output.changeKind]}
                </span>
                <code>{output.relPath}</code>
                {!output.inScope && <span className="tf-out-flag">越界</span>}
                {nonOverridable.includes(output.relPath) && <span className="tf-out-flag">不可覆写</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {/* 插槽只收「当前有效预览」的既有合入记录：刷新在途 / 刷新失败（fresh 为 null）时为 null，不沿用上方只读展示的旧预览 */}
      <MergeReviewSlot run={run} card={card} target={target} attempt={attempt} receipt={fresh?.alreadyApplied ?? null} />
      {nonOverridable.length > 0 && (
        <div className="tf-risk" role="alert" data-testid="merge-non-overridable">
          <p className="tf-risk-head">
            <strong>
              {nonOverridable.length} 个路径{MERGE_REVIEW_TEXT.nonOverridable}
            </strong>
          </p>
          <ul className="m4-change-list" aria-label="不可覆写路径">
            {nonOverridable.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
          <p className="remedy-note">
            这类路径（如 Git 内部文件、符号链接或目录联接）不提供勾选项；只要存在，本次合入就无法提交。
          </p>
        </div>
      )}
      {forcing && (
        <fieldset className="tf-risk" disabled={busy || blocked} data-testid="merge-out-of-scope">
          <legend>
            越界文件逐项确认（{approvedPaths.length}/{overridable.length}）
          </legend>
          <p className="remedy-note">
            以下文件超出任务写范围。逐项勾选全部文件并输入「{FORCE_MERGE_PHRASE}」后，才会随本次合入强制写入。
          </p>
          <ul className="m4-change-list" aria-label="越界文件确认">
            {overridable.map((path) => (
              <li key={path}>
                <label>
                  <input
                    type="checkbox"
                    checked={approved.includes(path)}
                    onChange={(event) => toggleApproved(path, event.target.checked)}
                  />
                  <code>{path}</code>
                </label>
              </li>
            ))}
          </ul>
          <label className="m4-field">
            确认短语
            <input
              type="text"
              className="remedy-input"
              value={phrase}
              placeholder={FORCE_MERGE_PHRASE}
              autoComplete="off"
              spellCheck={false}
              aria-label={`输入「${FORCE_MERGE_PHRASE}」以解锁提交`}
              onChange={(event) => setPhrase(event.target.value)}
            />
          </label>
        </fieldset>
      )}
      {failure && (
        <>
          <ErrorCard compact error={failure.error} where={failure.recovery ? '恢复中断的合入' : '合入沙箱产出'} />
          {!failure.recovery && failure.error.is('MERGE_CONFLICT') && (
            <p className="remedy-note" data-testid="merge-conflict-hint">
              {MERGE_REVIEW_TEXT.mergeConflict}
            </p>
          )}
          {failure.sameKey && <p className="remedy-note">{MERGE_REVIEW_TEXT.retryHint}</p>}
        </>
      )}
    </ConfirmGate>
  );

  return (
    <>
      {mergeGate}
      {pendingRecovery && (
        <ConfirmGate
          key={pendingRecovery.challenge.gate.digest}
          action="恢复中断的合入"
          target={pendingRecovery.mergeId}
          impact="将这条中断记录标记为失败以解除合入阻塞。不会回滚或修改目标文件。"
          reasonCopy={{ title: '合入中断恢复', detail: '请核对目标目录中的实际文件，再决定是否重试合入。' }}
          challenge={pendingRecovery.challenge}
          busy={busy}
          confirmLabel="标记失败以便重试"
          onCancel={() => setRecovery(null)}
          onConfirm={() => recoverInterrupted(pendingRecovery)}
        />
      )}
    </>
  );
}
