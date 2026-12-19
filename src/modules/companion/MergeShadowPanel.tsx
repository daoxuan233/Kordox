/**
 * M2-F02 · 'merge-review.panel'：合入影子面板（RQ-7 = A+；W3 RQ-2；K-02）。
 *
 * 两个入口共用本组件：TaskFlowCard 已合入回执处（ctx.receipt = 该次 SandboxMergeRes）与重开审阅面板（ctx.receipt =
 * 当前有效预览的 alreadyApplied）。全部字段取自服务端回执（mergeId / postMergeState / shadowRef / rolledBackAt），
 * 前端不推算 postMergeState。
 *
 * - 文件列表：逐文件折叠展示已合入文件，越界文件红标；超过 200 个文件时用自实现的定高窗口化列表（零新增依赖）。
 *   点击文件按需经只读 `sandbox_artifact_read` 读取该次执行的沙箱快照（请求带 maxPreviewBytes = 64 KiB），展示在
 *   列表下方的详情区（不改变窗口化行高）；缺执行次数时不发请求，只提示重开审阅面板。快照按 relPath 缓存于组件内、
 *   不重复请求；写入缓存前只保留展示所需字段（文本截断到 20 000 字符，非文本不留存载荷），最多 32 条，超出时淘汰
 *   最早写入的条目（当前展开与正在读取的条目除外：在途读取不被淘汰，切回时不重复请求；Codex L2 R3 MINOR）。
 * - 回滚（桌面 T2）：缺 postMergeState 不渲染回滚按钮。点「回滚」先以不带确认的请求向服务端索取
 *   CONFIRMATION_REQUIRED 挑战，确认框只展示服务端下发的原因与摘要；确认后带同一幂等键与原样门票重发。幂等键在一次
 *   确认开始时生成（复用 SandboxMergeReview 的 newIdempotencyKey），同一确认内的重试一律沿用。
 * - ROLLBACK_TARGET_DRIFTED{driftedPaths}：逐条列出漂移路径；服务端同时签发 T3 门票时才提供「强制回滚」（门票原样
 *   透传，后端先建回滚前快照）。SHADOW_MISSING 等错误以 ErrorCard 呈现。
 * - 入口可达判定（W3 RQ-2；Codex L2 MAJOR-1）：reachability = checking | ready | interrupted | error。只读预览返回
 *   前（checking）与读取失败（error，可「重试校验」）一律不开放回滚；预览或回滚请求发现该目标上有写入中断的合入记录
 *   （interrupted）时不渲染回滚入口，只提示到「审阅并合入」面板走桌面恢复。中断按目标（runId / taskCardId /
 *   worktreeRef）记入会话内共享集合，一经发现即保持，同目标的其它面板实例同步转为 interrupted。不适用校验（缺
 *   postMergeState / 已回滚）时为 ready。桌面不受手机端 15 分钟回滚窗口限制。
 * - 门控闭环（Codex L2 R2 MAJOR-1）：确认框 / 漂移界面 / T3 强制回滚 / 重试区只在 reachability = ready 且未阻断时
 *   呈现；同一 mergeId 下执行次数变化触发重新校验（checking / error）或同目标任一实例发现中断时立即收起、不可提交，
 *   校验重新通过后原确认流程恢复（中断则永久锁定）。begin / send 与各交互处理另以 ref 持有的最新判定与共享中断集合
 *   复核，旧闭包与异步回调不能绕过。
 * - 目标切换（Codex L2 R3 MAJOR-1）：读取键（目标 + 执行次数 + 重试序号）或是否需要校验一变，即在渲染期清空本实例判定、
 *   回到 checking，A → B → A 切回时不复用 A 先前的 ready，须等新的 A 预览返回才再次开放；写入中断只以按目标记录的
 *   共享集合为唯一真值源，A 目标的中断不会锁住同一 mergeId 下的其它目标（worktreeRef / taskCardId / runId 不同）。
 * - 归属锁定（RQ-7 = A+）：确认开始即锁定该次 mergeId；在途请求防重复触发。收到成功响应立即在当前会话内按 mergeId
 *   记下「已回滚」（内存，两入口共用，不等刷新、不跨会话），原按钮随即禁用、不能再发回滚，另一入口已展开的确认框
 *   同步收起（Codex L2 MINOR-1）。随后只读刷新：仅当返回相同 mergeId 且 rolledBackAt 非空的回执才更新展示并移除按钮；
 *   刷新失败、无回执、同 ID 旧状态或另一条较新的 applied 回执均不覆写本次结果、不解禁，只提示「状态未刷新」并允许
 *   重试只读刷新；另一条回执只作独立记录提示。
 */

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type UIEvent } from 'react';
import { newIdempotencyKey } from '../../components/chat/SandboxMergeReview';
import { formatTurnTime } from '../../components/chat/spanMeta';
import { ConfirmGate } from '../../components/common/ConfirmGate';
import { ErrorCard } from '../../components/common/ErrorCard';
import { digestPreview, readConfirmChallenge, type ConfirmChallenge } from '../../components/common/confirmationCopy';
import { toAppError, type AppError } from '../../ipc/errors';
import type { ArtifactContent, SandboxMergePreviewRes } from '../../ipc/types';
import type { UiExtensionProps } from '../../kernel/extensions';
import type { MergeReviewPanelContext } from '../../kernel/slotContexts';
import { mergeRollback, sandboxArtifactRead, sandboxMergePreview } from './api';

type Receipt = NonNullable<MergeReviewPanelContext['receipt']>;
type Ticket = ConfirmChallenge['gate'];

/** 超过该文件数改用窗口化列表。 */
export const WINDOW_THRESHOLD = 200;
/** 窗口化列表的定高行（px）与可视行数、上下预渲染行数。 */
const ROW_HEIGHT = 24;
const VISIBLE_ROWS = 30;
const OVERSCAN = 10;
/** 单文件快照请求的后端预览字节上限（sandbox_artifact_read.maxPreviewBytes；超出部分由后端以 truncated 标示）。 */
const SNAPSHOT_MAX_PREVIEW_BYTES = 65_536;
/** 单文件快照在面板内最多保留 / 显示的字符数：超出部分在写入缓存前截断。 */
const SNAPSHOT_MAX_CHARS = 20_000;
/** 面板内快照缓存的条数上限：超出时淘汰最早写入的条目（当前展开与正在读取的条目除外）。 */
const SNAPSHOT_CACHE_LIMIT = 32;

/* ───────────────────────── 会话内回滚记录与中断目标（两入口共用，内存） ───────────────────────── */

interface RollbackMark {
  /** 只读刷新取得的同 mergeId、rolledBackAt 非空的服务端回执；未取得为 null。 */
  readonly refreshed: Receipt | null;
  /** checking = 只读刷新在途；fresh = 已取得有效回执；stale = 刷新失败 / 无回执 / 旧状态 / 他条记录。 */
  readonly refresh: 'checking' | 'fresh' | 'stale';
  /** 刷新返回的另一条合入记录（不同 mergeId），只作独立记录提示。 */
  readonly other: string | null;
}

const marks = new Map<string, RollbackMark>();
const inFlight = new Set<string>();
/** 已发现写入中断的合入目标（targetKey）：一经发现即保持，同目标的全部面板实例共用（Codex L2 R2 MAJOR-1）。 */
const interruptedTargets = new Set<string>();
const listeners = new Set<() => void>();
let revision = 0;

function emit(): void {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getRevision = (): number => revision;

function mark(mergeId: string, patch: Partial<RollbackMark>): void {
  const current = marks.get(mergeId) ?? { refreshed: null, refresh: 'checking', other: null };
  marks.set(mergeId, { ...current, ...patch });
  emit();
}

/** 记下该目标上有写入中断的合入记录，并通知全部面板实例（同目标的实例随即转为 interrupted）。 */
function markInterrupted(targetKey: string): void {
  if (interruptedTargets.has(targetKey)) return;
  interruptedTargets.add(targetKey);
  emit();
}

/** 测试隔离：清空当前会话内的回滚记录、在途标记与中断目标。 */
export function resetRollbackSessionForTest(): void {
  marks.clear();
  inFlight.clear();
  interruptedTargets.clear();
  emit();
}

/* ───────────────────────── 纯函数 ───────────────────────── */

const nonEmpty = (value: string | null | undefined): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

interface Target {
  readonly runId: string;
  readonly taskCardId: string;
  readonly worktreeRef: string | null;
}

interface Selection extends Target {
  readonly attempt: number | null;
}

/** 写入中断的判定目标：同一卡片在同一合入目标（项目根或工作树）上的全部合入记录共用。 */
const targetKeyOf = ({ runId, taskCardId, worktreeRef }: Target): string => [runId, taskCardId, worktreeRef ?? ''].join('\u0000');

/** 只读合入预览；返回写入中断记录时立即按目标记入共享集合（与调用方的结果是否已过期无关）。 */
async function previewOf(selection: Selection): Promise<SandboxMergePreviewRes> {
  const res = await sandboxMergePreview({
    runId: selection.runId,
    taskCardId: selection.taskCardId,
    ...(selection.attempt !== null ? { attempt: selection.attempt } : {}),
    ...(selection.worktreeRef !== null ? { targetWorktreeId: selection.worktreeRef } : {}),
  });
  if (nonEmpty(res.interruptedMergeId)) markInterrupted(targetKeyOf(selection));
  return res;
}

/** 回滚成功后的只读刷新：只接收相同 mergeId 且 rolledBackAt 非空的回执；其余结果一律不覆写、不解禁。 */
async function refreshAfterRollback(mergeId: string, selection: Selection): Promise<void> {
  const settled = (): boolean => marks.get(mergeId)?.refreshed != null;
  mark(mergeId, { refresh: settled() ? 'fresh' : 'checking' });
  try {
    const applied = (await previewOf(selection)).alreadyApplied;
    if (applied && applied.mergeId === mergeId && isTime(applied.rolledBackAt)) {
      mark(mergeId, { refreshed: applied, refresh: 'fresh', other: null });
      return;
    }
    mark(mergeId, { refresh: settled() ? 'fresh' : 'stale', other: applied && applied.mergeId !== mergeId ? applied.mergeId : null });
  } catch {
    mark(mergeId, { refresh: settled() ? 'fresh' : 'stale' });
  }
}

function detailOf(error: AppError): Readonly<Record<string, unknown>> | null {
  const detail: unknown = error.detail;
  return typeof detail === 'object' && detail !== null && !Array.isArray(detail) ? (detail as Record<string, unknown>) : null;
}

interface Drift {
  readonly paths: readonly string[];
  /** 服务端随漂移签发的 T3 门票（解析失败则不提供强制回滚）。 */
  readonly force: ConfirmChallenge | null;
}

function readDrift(error: AppError): Drift {
  const paths = detailOf(error)?.driftedPaths;
  return {
    paths: Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : [],
    force: readConfirmChallenge({ code: 'CONFIRMATION_REQUIRED', detail: error.detail }, 'merge_rollback'),
  };
}

/* ───────────────────────── 入口可达判定 ───────────────────────── */

type Reachability = 'checking' | 'ready' | 'interrupted' | 'error';

interface Check {
  /** 判定所属的读取键（目标 + 执行次数 + 重试序号）；读取键一变即在渲染期清空，不复用旧目标的判定。 */
  readonly key: string;
  readonly status: Exclude<Reachability, 'checking'>;
  readonly error: AppError | null;
}

/** 最近一次提交的门控判定（ref 持有）：旧闭包与异步回调据此复核，不能绕过收起后的门控。 */
interface Gate {
  readonly targetKey: string;
  readonly reachability: Reachability;
  readonly blocked: AppError | null;
}

/* ───────────────────────── 文件列表（> 200 窗口化）与单文件快照 ───────────────────────── */

interface SnapshotSource {
  readonly runId: string;
  readonly taskCardId: string;
  readonly attempt: number | null;
}

/** 写入缓存的快照只保留展示所需字段：文本已截断到 SNAPSHOT_MAX_CHARS，非文本不留存载荷。 */
interface SnapshotView {
  readonly bytes: number;
  readonly sha256: string;
  readonly truncated: boolean;
  readonly utf8Lossy: boolean;
  /** 展示文本（已截断）；非文本 / base64 / 未传输内容为 null。 */
  readonly content: string | null;
  /** 原文超过 SNAPSHOT_MAX_CHARS，已在写入缓存前截断。 */
  readonly clipped: boolean;
}

type Snapshot =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly view: SnapshotView }
  | { readonly status: 'error'; readonly error: AppError };

function trimSnapshot(raw: ArtifactContent): SnapshotView {
  const text = raw.kind === 'text' && raw.encoding !== 'base64' ? raw.content : null;
  const clipped = text !== null && text.length > SNAPSHOT_MAX_CHARS;
  return {
    bytes: raw.bytes,
    sha256: raw.sha256,
    truncated: raw.truncated,
    utf8Lossy: raw.utf8Lossy,
    content: clipped ? text.slice(0, SNAPSHOT_MAX_CHARS) : text,
    clipped,
  };
}

/**
 * 写入快照缓存：同一 relPath 移到最新；超过 SNAPSHOT_CACHE_LIMIT 时按写入顺序淘汰最早的条目（keep、本条与正在读取的
 * 条目除外：在途读取的条目若被淘汰，切回时会重复请求；Codex L2 R3 MINOR）。
 */
function remember(
  prev: ReadonlyMap<string, Snapshot>,
  relPath: string,
  snapshot: Snapshot,
  keep: string | null,
): ReadonlyMap<string, Snapshot> {
  const next = new Map(prev);
  next.delete(relPath);
  next.set(relPath, snapshot);
  for (const [key, entry] of next) {
    if (next.size <= SNAPSHOT_CACHE_LIMIT) break;
    if (key !== relPath && key !== keep && entry.status !== 'loading') next.delete(key);
  }
  return next;
}

function SnapshotBody({ relPath, view }: { relPath: string; view: SnapshotView }) {
  return (
    <>
      <p className="remedy-note" data-testid="merge-shadow-file-meta">
        {view.bytes.toLocaleString('en-US')} 字节 · SHA-256 <code title={view.sha256}>{digestPreview(view.sha256)}</code>
        {view.truncated ? ' · 后端预览已截断' : ''}
        {view.utf8Lossy ? ' · 含无法按 UTF-8 解码的字节（已替换显示）' : ''}
        {view.clipped ? ` · 此处只显示前 ${SNAPSHOT_MAX_CHARS.toLocaleString('en-US')} 字符` : ''}
      </p>
      {view.content === null ? (
        <p className="tf-none">非文本文件或未传输内容：此处不解码，只列出大小与哈希。</p>
      ) : (
        <pre className="tf-preview-text" tabIndex={0} aria-label={`文件内容 ${relPath}`}>
          {view.content}
        </pre>
      )}
    </>
  );
}

function MergedFiles({ files, outOfScope, source }: { files: readonly string[]; outOfScope: readonly string[]; source: SnapshotSource }) {
  const [start, setStart] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<ReadonlyMap<string, Snapshot>>(() => new Map());
  /** 当前展开的 relPath（供缓存淘汰时保留，避免详情区停在「正在读取」）。 */
  const opened = useRef<string | null>(null);
  const detailId = useId();
  const flagged = useMemo(() => new Set(outOfScope), [outOfScope]);
  const windowed = files.length > WINDOW_THRESHOLD;
  const from = windowed ? Math.max(0, start - OVERSCAN) : 0;
  const to = windowed ? Math.min(files.length, start + VISIBLE_ROWS + OVERSCAN) : files.length;
  const outCount = files.filter((path) => flagged.has(path)).length;
  const onScroll = (event: UIEvent<HTMLDivElement>): void => setStart(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT));
  const store = (relPath: string, snapshot: Snapshot): void =>
    setSnapshots((prev) => remember(prev, relPath, snapshot, opened.current));

  const load = (relPath: string): void => {
    const { runId, taskCardId, attempt } = source;
    if (attempt === null) return;
    store(relPath, { status: 'loading' });
    sandboxArtifactRead({ runId, taskCardId, attempt, relPath, maxPreviewBytes: SNAPSHOT_MAX_PREVIEW_BYTES }).then(
      (content) => store(relPath, { status: 'ready', view: trimSnapshot(content) }),
      (error: unknown) => store(relPath, { status: 'error', error: toAppError(error) }),
    );
  };

  const toggle = (relPath: string): void => {
    const next = open === relPath ? null : relPath;
    opened.current = next;
    setOpen(next);
    if (next === null) return;
    const cached = snapshots.get(relPath);
    if (cached === undefined || cached.status === 'error') load(relPath);
  };

  const snapshot = open === null ? undefined : snapshots.get(open);
  return (
    <details className="merge-shadow-files" data-testid="merge-shadow-files" data-windowed={windowed ? 'true' : undefined}>
      <summary>
        已合入 {files.length} 个文件{outCount > 0 ? ` · 越界 ${outCount} 个` : ''}
      </summary>
      <div
        data-testid="merge-shadow-scroller"
        style={windowed ? { maxHeight: ROW_HEIGHT * VISIBLE_ROWS, overflowY: 'auto' } : undefined}
        onScroll={windowed ? onScroll : undefined}
      >
        <ul
          className="m4-change-list"
          aria-label="已合入文件"
          style={windowed ? { paddingTop: from * ROW_HEIGHT, paddingBottom: (files.length - to) * ROW_HEIGHT } : undefined}
        >
          {files.slice(from, to).map((path) => (
            <li
              key={path}
              data-path={path}
              data-out-of-scope={flagged.has(path) ? 'true' : undefined}
              style={windowed ? { height: ROW_HEIGHT } : undefined}
            >
              <button
                type="button"
                className="link-btn"
                style={{ minWidth: 0, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                title={`查看合入快照：${path}`}
                aria-expanded={open === path}
                aria-controls={open === path ? detailId : undefined}
                onClick={() => toggle(path)}
              >
                <code>{path}</code>
              </button>
              {flagged.has(path) && <span className="tf-out-flag">越界</span>}
            </li>
          ))}
        </ul>
      </div>
      {open !== null && (
        <div id={detailId} role="region" aria-label="已合入文件快照" data-testid="merge-shadow-file-preview" data-path={open}>
          <p className="remedy-note">
            <code title={open}>{open}</code>
          </p>
          {source.attempt === null ? (
            <p className="remedy-note" data-testid="merge-shadow-file-unavailable">
              未携带执行次数，重开审阅面板可展开单文件快照。
            </p>
          ) : snapshot === undefined || snapshot.status === 'loading' ? (
            <p className="remedy-note" role="status">
              正在读取文件快照…
            </p>
          ) : snapshot.status === 'error' ? (
            <ErrorCard
              compact
              error={snapshot.error}
              where="合入影子面板 · 文件快照"
              onRetry={() => load(open)}
              retryMode="always"
              retryLabel="重新读取"
            />
          ) : (
            <SnapshotBody relPath={open} view={snapshot.view} />
          )}
        </div>
      )}
    </details>
  );
}

/* ───────────────────────── 组件 ───────────────────────── */

interface Flow {
  readonly mergeId: string;
  readonly expected: string;
  /** 本次确认的幂等键：确认开始时生成，同一确认内的重试一律沿用。 */
  readonly key: string;
  /** 最近一次提交携带的门票（重试原样复用；首段索取挑战时为 undefined）。 */
  readonly sent?: Ticket;
  readonly challenge: ConfirmChallenge | null;
  readonly drift: Drift | null;
  /** T3 强制回滚确认是否展开。 */
  readonly forcing: boolean;
  readonly error: AppError | null;
}

export default function MergeShadowPanel({ ctx }: UiExtensionProps<MergeReviewPanelContext>) {
  if (ctx.receipt === null) return null;
  return <ShadowReceipt key={ctx.receipt.mergeId} ctx={ctx} receipt={ctx.receipt} />;
}

function ShadowReceipt({ ctx, receipt }: { ctx: MergeReviewPanelContext; receipt: Receipt }) {
  useSyncExternalStore(subscribe, getRevision, getRevision);
  const mergeId = receipt.mergeId;
  const record = marks.get(mergeId) ?? null;
  const busy = inFlight.has(mergeId);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [round, setRound] = useState(0);
  const [blocked, setBlocked] = useState<AppError | null>(null);
  const [voided, setVoided] = useState<AppError | null>(null);
  const mounted = useRef(true);
  const { runId, taskCardId, attempt, worktreeRef } = ctx;
  const selection: Selection = { runId, taskCardId, attempt, worktreeRef };
  const targetKey = targetKeyOf(selection);

  const shown = record?.refreshed ?? receipt;
  const post = nonEmpty(receipt.postMergeState);
  const shadow = nonEmpty(shown.shadowRef);
  const rolledBackAt = isTime(shown.rolledBackAt) ? shown.rolledBackAt : null;
  const rolledBack = record !== null || rolledBackAt !== null;
  const checkReachability = post !== null && rolledBackAt === null && record === null;
  const checkKey = [runId, taskCardId, attempt ?? '', worktreeRef ?? '', round].join('\u0000');
  // 读取键（或是否需要校验）一变即在渲染期清空本实例判定（Codex L2 R3 MAJOR-1）：A → B → A 切回时不复用 A 先前的
  // ready，回到 checking 等新的 A 预览返回；不需要校验 → 需要校验同样重新校验
  const activeCheckKey = checkReachability ? checkKey : '';
  const [lastCheckKey, setLastCheckKey] = useState(activeCheckKey);
  if (lastCheckKey !== activeCheckKey) {
    setLastCheckKey(activeCheckKey);
    setCheck(null);
  }
  // 写入中断只以按目标记录的共享集合为唯一真值源（预览与回滚请求发现中断时都已先记入）：同目标任一实例发现即保持，
  // 且不跨目标误锁同一 mergeId 下的其它目标
  const reachability: Reachability = interruptedTargets.has(targetKey)
    ? 'interrupted'
    : !checkReachability
      ? 'ready'
      : check?.key === checkKey
        ? check.status
        : 'checking';
  const offered = post !== null && rolledBackAt === null && reachability === 'ready' && blocked === null;
  // 门控闭环（R2 MAJOR-1 + MINOR-1）：已回滚、重新校验中 / 校验失败 / 写入中断、已阻断时，已展开的确认框 / 漂移界面 /
  // T3 强制回滚 / 重试区一律收起、不可提交；校验重新通过后原确认流程恢复
  const activeFlow = !rolledBack && reachability === 'ready' && blocked === null ? flow : null;
  const gate = useRef<Gate>({ targetKey, reachability, blocked });

  useLayoutEffect(() => {
    gate.current = { targetKey, reachability, blocked };
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // 入口可达判定（只读，W3 RQ-2）：返回前与读取失败都不开放回滚；该目标上有写入中断的合入记录时不渲染回滚入口
  useEffect(() => {
    if (!checkReachability) return undefined;
    let current = true;
    previewOf({ runId, taskCardId, attempt, worktreeRef }).then(
      (res) => {
        if (current) setCheck({ key: checkKey, status: nonEmpty(res.interruptedMergeId) ? 'interrupted' : 'ready', error: null });
      },
      (error: unknown) => {
        if (current) setCheck({ key: checkKey, status: 'error', error: toAppError(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [checkReachability, checkKey, runId, taskCardId, attempt, worktreeRef]);

  /** 提交门控：本次渲染与最近一次提交的判定都须为 ready、未阻断且目标一致，共享集合中该目标未记中断。 */
  function gateOpen(): boolean {
    const latest = gate.current;
    return (
      reachability === 'ready' &&
      blocked === null &&
      !interruptedTargets.has(targetKey) &&
      latest.targetKey === targetKey &&
      latest.reachability === 'ready' &&
      latest.blocked === null
    );
  }

  async function send(current: Flow, confirm: Ticket | undefined): Promise<void> {
    const id = current.mergeId;
    if (!gateOpen() || inFlight.has(id) || marks.has(id)) return;
    const target = targetKey;
    inFlight.add(id);
    emit();
    const sent: Flow = { ...current, sent: confirm, error: null };
    try {
      await mergeRollback({
        mergeId: id,
        expectedPostMergeState: current.expected,
        idempotencyKey: current.key,
        ...(confirm ? { confirm } : {}),
      });
      inFlight.delete(id);
      // 成功响应一到即在会话内记下「已回滚」：原按钮立即禁用，不等只读刷新
      mark(id, {});
      if (mounted.current) setFlow(null);
      void refreshAfterRollback(id, selection);
    } catch (error) {
      inFlight.delete(id);
      const failure = toAppError(error);
      const interrupted = failure.is('SANDBOX_MERGE_STALE') && detailOf(failure)?.reason === 'interrupted_applying';
      // 写入中断：立即按目标记入共享集合（卸载后同样记下），同目标的其它面板实例随即收起确认流程
      if (interrupted) interruptedTargets.add(target);
      emit();
      if (!mounted.current) return;
      const challenge = readConfirmChallenge(failure, 'merge_rollback');
      if (challenge) {
        setFlow({ ...sent, challenge, drift: null, forcing: false });
      } else if (failure.is('ROLLBACK_TARGET_DRIFTED')) {
        setFlow({ ...sent, challenge: null, drift: readDrift(failure), forcing: false });
      } else if (interrupted) {
        // 中断已按发起时的目标记入共享集合；不写本实例判定，发起后已切换目标时不会把中断记到新目标上
        setFlow(null);
      } else if (failure.is('SHADOW_MISSING')) {
        setBlocked(failure);
        setFlow(null);
      } else if (failure.is('CONFIRM_DIGEST_MISMATCH', 'IDEMPOTENCY_CONFLICT', 'CONFIRMATION_REQUIRED')) {
        // 本次确认已作废：撤下确认框，重新发起时生成新的幂等键
        setVoided(failure);
        setFlow(null);
      } else {
        setFlow({ ...sent, error: failure });
      }
    }
  }

  function begin(): void {
    if (post === null || rolledBack || !gateOpen() || inFlight.has(mergeId) || activeFlow !== null) return;
    const next: Flow = { mergeId, expected: post, key: newIdempotencyKey(), challenge: null, drift: null, forcing: false, error: null };
    setVoided(null);
    setFlow(next);
    void send(next, undefined);
  }

  return (
    <section className="merge-shadow" aria-label="合入回滚" data-testid="merge-shadow" data-merge-id={mergeId}>
      <p className="remedy-note">
        合入记录 <code title={mergeId}>{digestPreview(mergeId)}</code>
        {shadow && (
          <>
            {' '}
            <span className="pill-badge ok" title={shadow} data-testid="merge-shadow-snapshot">
              已建合入前快照
            </span>
          </>
        )}
      </p>
      <MergedFiles
        key={`${runId}\u0000${taskCardId}\u0000${attempt ?? ''}`}
        files={shown.mergedFiles}
        outOfScope={shown.forcedOutOfScope}
        source={{ runId, taskCardId, attempt }}
      />

      {rolledBack && (
        <p className="remedy-note" role="status" data-testid="merge-shadow-rolled-back">
          已回滚{rolledBackAt !== null ? `（服务端记录于 ${formatTurnTime(rolledBackAt)}）` : ''}
          {record?.refresh === 'checking' && ' · 正在读取最新合入记录…'}
          {record?.refresh === 'stale' && ' · 状态未刷新：下方仍是回滚前读到的合入记录'}
        </p>
      )}
      {record?.refresh === 'stale' && (
        <div className="remedy-row">
          <button type="button" className="btn-subtle btn-sm" onClick={() => void refreshAfterRollback(mergeId, selection)}>
            重新读取状态
          </button>
        </div>
      )}
      {record?.other && (
        <p className="remedy-note" data-testid="merge-shadow-other">
          服务端另有一条合入记录 <code title={record.other}>{digestPreview(record.other)}</code>
          ，它是独立的记录，不影响本次回滚结果；如需处理请在合入审阅中单独查看。
        </p>
      )}

      {reachability === 'checking' && (
        <p className="remedy-note" role="status" data-testid="merge-shadow-checking">
          正在校验是否存在写入中断的合入记录…
        </p>
      )}
      {reachability === 'error' && (
        <>
          <p className="remedy-note" role="status" data-testid="merge-shadow-check-failed">
            未能校验是否存在写入中断的合入记录，校验通过前此处不提供回滚。
          </p>
          {check?.error && <ErrorCard compact live={false} error={check.error} where="合入影子面板 · 回滚入口校验" />}
          <div className="remedy-row">
            <button type="button" className="btn-subtle btn-sm" onClick={() => setRound((value) => value + 1)}>
              重试校验
            </button>
          </div>
        </>
      )}
      {reachability === 'interrupted' && (
        <p className="remedy-note is-boxed" role="alert" data-testid="merge-shadow-interrupted">
          该目标上有一条在写入阶段中断的合入记录。请先在「审阅并合入」面板中点击「确认恢复中断状态」完成桌面恢复；恢复前此处不提供回滚。
        </p>
      )}
      {post === null && !rolledBack && (
        <p className="remedy-note" data-testid="merge-shadow-no-state">
          服务端未提供该合入记录的回滚状态，此处不提供回滚。
        </p>
      )}
      {offered && (
        <div className="remedy-row">
          <button
            type="button"
            className="btn-subtle btn-sm"
            data-testid="merge-shadow-rollback"
            disabled={rolledBack || busy || activeFlow !== null}
            onClick={begin}
          >
            {rolledBack ? '已回滚' : busy ? '回滚处理中…' : '回滚本次合入…'}
          </button>
        </div>
      )}

      {activeFlow?.challenge && (
        <ConfirmGate
          key={activeFlow.challenge.gate.digest}
          action="回滚本次合入"
          target={activeFlow.mergeId}
          impact="确认后将按合入前快照撤销本次合入写入的文件，提交后不可撤回。"
          challenge={activeFlow.challenge}
          danger
          busy={busy}
          confirmLabel={activeFlow.error ? '重试回滚' : undefined}
          onCancel={() => setFlow(null)}
          onConfirm={() => send(activeFlow, activeFlow.challenge?.gate)}
        />
      )}
      {activeFlow?.drift && (
        <div className="tf-risk" role="alert" data-testid="merge-shadow-drift">
          <p className="tf-risk-head">
            <strong>目标文件在合入后又被修改，常规回滚已被拒绝</strong>
          </p>
          <ul className="m4-change-list" aria-label="已漂移的路径">
            {activeFlow.drift.paths.map((path) => (
              <li key={path} data-path={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
          {activeFlow.drift.force === null ? (
            <p className="remedy-note">服务端没有签发强制回滚凭据：请先处理以上文件，再重新发起回滚。</p>
          ) : activeFlow.forcing ? (
            <ConfirmGate
              key={activeFlow.drift.force.gate.digest}
              action="强制回滚"
              target={activeFlow.mergeId}
              impact="后端会先为以上路径的当前内容建立回滚前快照，再按合入前快照覆盖它们，提交后不可撤回。"
              challenge={activeFlow.drift.force}
              danger
              busy={busy}
              confirmLabel={activeFlow.error ? '重试强制回滚' : undefined}
              onCancel={() => setFlow({ ...activeFlow, forcing: false })}
              onConfirm={() => send(activeFlow, activeFlow.drift?.force?.gate)}
            />
          ) : (
            <div className="remedy-row">
              <button
                type="button"
                className="btn-danger btn-sm"
                disabled={busy}
                onClick={() => {
                  if (gateOpen()) setFlow({ ...activeFlow, forcing: true });
                }}
              >
                强制回滚（T3）…
              </button>
              <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => setFlow(null)}>
                取消
              </button>
            </div>
          )}
        </div>
      )}
      {activeFlow?.error && (
        <>
          <ErrorCard compact error={activeFlow.error} where="回滚合入" />
          {!activeFlow.challenge && !activeFlow.drift && (
            <div className="remedy-row">
              <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => void send(activeFlow, activeFlow.sent)}>
                重试回滚
              </button>
              <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => setFlow(null)}>
                取消
              </button>
            </div>
          )}
        </>
      )}
      {blocked && <ErrorCard compact error={blocked} where="回滚合入" />}
      {voided && (
        <p className="remedy-note" role="status" data-testid="merge-shadow-voided">
          本次确认已失效（服务端摘要或幂等记录已变化），请重新发起回滚并核对新的确认摘要。
        </p>
      )}
    </section>
  );
}
