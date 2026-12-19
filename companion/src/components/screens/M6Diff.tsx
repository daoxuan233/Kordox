// 差异与合入：行号槽 + 轻量着色、产出摘要前 12 位、越界文件红标、回滚倒计时占位；
// 存在越界且未获授予的文件时，合入按钮物理不渲染（只提示回电脑授予）。
// live 模式（已配对）：merge.preview 全量分页（运行时守卫游标与页间快照）→ 产出摘要 / 目标提交 / 越界标记；
// 合入 merge.apply、回滚 merge.rollback、丢弃工作树 worktree.discard{snapshot}（部分 T3：Passkey + 4 位确认码）一律经
// 所见即所签签名；回滚入口只在电脑回执给出 postMergeState 时出现（不推算），interrupted_applying 记录不提供回滚、
// 回滚窗口已过即交回电脑；ROLLBACK_TARGET_DRIFTED / SHADOW_MISSING / 回滚窗口关闭按 IX-3 呈现，手机不可强制。
// M3 主题：只有允许合入的主题（待合入 / 待拍板 / 运行状态）才渲染合入与丢弃工作树；只有允许回滚的主题（已合入 / 待拍板 /
// 运行状态）才渲染回滚；已回滚（merge.rolled_back）只给回执；只读兜底的事项不交出任何字段、不渲染任何动作。
// M3-P01 R4：合入预览只在当前事项仍带任务卡、且预览正是为该任务卡读取时展示——推送去掉（或换掉）任务卡后，旧预览与
// 「签名合入」随缺少任务卡的说明一并立即消失（工作树仍在时丢弃入口照常）；合入 / 丢弃 / 回滚各以自己的操作
// （merge / discard / rollback）绑定签署目标，复核时逐项比对各自的标识。

import {
  DEMO_DIFF_CLEAN,
  DEMO_DIFF_OUT_OF_SCOPE,
  DEMO_MERGE_DRAFT,
  DEMO_PREVIEW_CLEAN,
  DEMO_PREVIEW_OUT_OF_SCOPE,
} from '../../app/demo';
import {
  liveDetailOf,
  newIdempotencyKey,
  onSessionScrub,
  runConfirmable,
  runLiveQuery,
  useLiveDevice,
  useLiveMode,
  useLiveQuery,
  useSelectedItem,
  type LiveItem,
} from '../../app/live-ui';
import { go } from '../../app/router';
import { createStore, useStore } from '../../app/store';
import { diffStore, prepareSign, showToast } from '../../app/ui-state';
import type { DiffHunk, DiffLineKind } from '../../app/view';
import type { MergePreviewResult } from '../../ccp/bindings/MergePreviewResult';
import type { MergeQueueGetResult } from '../../ccp/bindings/MergeQueueGetResult';
import type { MergeReadyBatch } from '../../ccp/bindings/MergeReadyBatch';
import type { PreviewFile } from '../../ccp/bindings/PreviewFile';
import { DESKTOP_ONLY_MESSAGE } from '../../ccp/errors';
import { useEffect } from '../../ui/runtime';
import { ChoiceGroup } from '../ui/ChoiceGroup';
import { formatClock, shortHex } from '../ui/labels';
import {
  DESKTOP_CONFIRM_MESSAGE,
  FlowBanner,
  isMethodMissing,
  NoSelection,
  outdatedDesktopText,
  RetiredNote,
  useFlowBusy,
} from '../ui/LiveBits';
import { Screen } from '../ui/Screen';
import { ThemeLine } from '../ui/ThemeBadge';
import { TierBadge } from '../ui/TierBadge';

interface MergeRun {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly preview: MergePreviewResult;
  readonly hunks: readonly DiffHunk[];
}

const RUNS: readonly MergeRun[] = [
  { id: 'run-merge-1', label: '认证模块', title: '沙箱产出待合入', preview: DEMO_PREVIEW_CLEAN, hunks: DEMO_DIFF_CLEAN },
  {
    id: 'run-merge-2',
    label: '构建脚本',
    title: '产出含越界文件',
    preview: DEMO_PREVIEW_OUT_OF_SCOPE,
    hunks: DEMO_DIFF_OUT_OF_SCOPE,
  },
];

/** 合入后可回滚的时长（与待签摘要中的 rollbackMinutes 一致）。 */
const ROLLBACK_MINUTES = 15;
const SIGN: Readonly<Record<DiffLineKind, string>> = { ctx: ' ', add: '+', del: '−' };

function DiffBlock({ hunk, outOfScope }: { readonly hunk: DiffHunk; readonly outOfScope: boolean }) {
  const adds = hunk.lines.filter((line) => line.kind === 'add').length;
  const dels = hunk.lines.filter((line) => line.kind === 'del').length;
  return (
    <section class={`diff${outOfScope ? ' is-out' : ''}`} aria-label={`差异 ${hunk.path}`}>
      <header class="diff-head">
        <span class="mono">{hunk.path}</span>
        <span>
          +{adds} −{dels}
          {outOfScope && ' · 越界'}
        </span>
      </header>
      <ol class="diff-lines">
        {hunk.lines.map((line, index) => (
          <li key={`${line.no}-${line.kind}-${index}`} class={`diff-line diff-${line.kind}`}>
            <span class="diff-no" aria-hidden="true">
              {line.no}
            </span>
            <span class="diff-sign" aria-hidden="true">
              {SIGN[line.kind]}
            </span>
            <code class="diff-text">{line.text}</code>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function M6Diff() {
  return useLiveMode() ? <LiveDiff /> : <DemoDiff />;
}

function DemoDiff() {
  const runId = useStore(diffStore, (state) => state.runId);
  const run = RUNS.find((item) => item.id === runId) ?? RUNS[0];
  const approved = new Set<string>(DEMO_MERGE_DRAFT.approvedOutOfScopePaths);
  const outOfScope = new Set(run.preview.files.filter((file) => !file.inScope).map((file) => file.path));
  const blocked = [...outOfScope].filter((path) => !approved.has(path));

  return (
    <Screen id="diff" back="inbox">
      <ChoiceGroup
        label="选择待合入产出"
        options={RUNS.map((item) => ({ id: item.id, label: item.label }))}
        value={run.id}
        onSelect={(id) => diffStore.set({ runId: id })}
      />

      <section class="card" aria-label="合入预览">
        <div class="row">
          <h2 class="card-title">{run.title}</h2>
          <TierBadge tier="t2" />
        </div>
        <dl class="kv">
          <dt>产出摘要</dt>
          <dd class="mono">{shortHex(run.preview.outputsDigest)}</dd>
          <dt>目标提交</dt>
          <dd class="mono">{shortHex(run.preview.targetHead)}</dd>
          <dt>目标状态</dt>
          <dd>{run.preview.targetState === 'clean' ? '干净' : run.preview.targetState}</dd>
        </dl>
        <ul class="file-list" aria-label="改动文件">
          {run.preview.files.map((file) => (
            <li key={file.path} class={file.inScope ? undefined : 'is-out'}>
              <span class="mono">{file.path}</span>
              {file.inScope ? <span class="pill pill-ok">范围内</span> : <span class="pill pill-danger">越界</span>}
            </li>
          ))}
        </ul>
      </section>

      {run.hunks.map((hunk) => (
        <DiffBlock key={hunk.path} hunk={hunk} outOfScope={outOfScope.has(hunk.path)} />
      ))}

      <section class="card" aria-label="合入">
        <p class="muted">
          合入前自动建立快照；合入后 {ROLLBACK_MINUTES} 分钟内可回滚。
        </p>
        <p class="countdown" aria-label="回滚倒计时">
          回滚倒计时 --:--（合入后开始）
        </p>
        {blocked.length > 0 ? (
          <p class="desk-note" role="note">
            含 {blocked.length} 个越界文件，须回电脑授予后才能合入。
          </p>
        ) : (
          <button
            type="button"
            class="btn btn-primary btn-block"
            onClick={() => {
              prepareSign('merge');
              go('sign');
            }}
          >
            签名合入
          </button>
        )}
      </section>
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

const PREVIEW_KEY = 'diff.preview';
/** 文件清单一次展示的条数（完整清单在签名时逐条展示并核验）。 */
const FILE_LIMIT = 50;
/** 只有持有该授予的设备才出现「不建快照直接丢弃」（服务端对无授予请求返回 MissingCapability）。 */
const DISCARD_WITHOUT_SNAPSHOT_GRANT = 'discard_without_snapshot';
const INTERRUPTED_STATE = 'interrupted_applying';

interface PreviewData {
  readonly runId: string;
  /** 读取该预览时的任务卡：与当前事项的任务卡不一致即视为旧预览，不展示。 */
  readonly taskCardId: string;
  readonly preview: MergePreviewResult;
}

interface MergeDraft {
  readonly runId: string | null;
  readonly mergeId: string | null;
  readonly rolledBack: boolean;
  readonly discarded: boolean;
}

/** 主题不允许在手机上合入时的说明。 */
function mergeNote(item: LiveItem): string {
  if (item.theme.readOnlyReason !== null) return item.theme.readOnlyReason;
  if (item.theme.kind === 'merge.applied') return '该产出已合入，无需再次合入。';
  if (item.theme.kind === 'merge.rolled_back') return `此次合入已回滚，如需重新合入请在电脑上处理。`;
  return `当前状态下手机不提供合入。${DESKTOP_ONLY_MESSAGE}`;
}

const EMPTY_MERGE_DRAFT: MergeDraft = { runId: null, mergeId: null, rolledBack: false, discarded: false };
const mergeDraftStore = createStore<MergeDraft>(EMPTY_MERGE_DRAFT);
// 撤权 / 自吊销：合入 / 回滚 / 丢弃的回执态随统一清理入口同步清空。
onSessionScrub(() => mergeDraftStore.set(EMPTY_MERGE_DRAFT));

function LiveDiff() {
  const item = useSelectedItem();
  if (!item) {
    return (
      <Screen id="diff" back="inbox">
        <NoSelection what="待合入产出" />
      </Screen>
    );
  }
  return <LiveDiffCard item={item} />;
}

function LiveDiffCard({ item }: { readonly item: LiveItem }) {
  const detail = liveDetailOf(item.event);
  const runId = item.card.runId;
  const { taskCardId, attempt, targetWorktreeId } = detail;
  const query = useLiveQuery<PreviewData>(PREVIEW_KEY);
  const draft = useStore(mergeDraftStore, (state) => state);
  const device = useLiveDevice();
  const busy = useFlowBusy('diff');
  const fresh = draft.runId === runId ? draft : { runId, mergeId: null, rolledBack: false, discarded: false };
  const patch = (next: Partial<MergeDraft>): void => mergeDraftStore.set({ ...fresh, ...next, runId });

  useEffect(() => {
    if (taskCardId === null) return;
    void runLiveQuery(PREVIEW_KEY, async (runtime) => ({
      runId,
      taskCardId,
      preview: await runtime.previewMerge({
        runId,
        taskCardId,
        ...(attempt === null ? {} : { attempt }),
        ...(targetWorktreeId === null ? {} : { targetWorktreeId }),
      }),
    }));
  }, [runId, taskCardId, attempt, targetWorktreeId]);

  // 事项已不带任务卡（推送去掉了它）或预览是为另一张任务卡读取的：旧预览与「签名合入」一并不渲染。
  const preview =
    taskCardId !== null && query.status === 'ready' && query.data.runId === runId && query.data.taskCardId === taskCardId
      ? query.data.preview
      : null;
  const outOfScope = preview ? preview.files.filter((file) => !file.inScope).map((file) => file.path) : [];
  const approved = new Set(detail.approvedOutOfScopePaths);
  const blocked = outOfScope.filter((path) => !approved.has(path));

  const merge = async (): Promise<void> => {
    if (!detail.canMerge || !preview || taskCardId === null || blocked.length > 0) return;
    const result = await runConfirmable(
      'merge.apply',
      {
        runId,
        taskCardId,
        ...(attempt === null ? {} : { attempt }),
        ...(targetWorktreeId === null ? {} : { targetWorktreeId }),
        expectedOutputsDigest: preview.outputsDigest,
        expectedTargetHead: preview.targetHead,
        expectedTargetState: preview.targetState,
        approvedOutOfScopePaths: outOfScope,
        allowRemerge: false,
        idempotencyKey: newIdempotencyKey(),
      },
      { title: '签名合入', returnTo: 'diff', target: { runId, action: 'merge' } },
    );
    if (result !== null) {
      patch({ mergeId: result.mergeId });
      showToast('已签名合入');
    }
  };

  const rollback = async (): Promise<void> => {
    if (!detail.canRollback || detail.mergeId === null || detail.postMergeState === null) return;
    const result = await runConfirmable(
      'merge.rollback',
      { mergeId: detail.mergeId, expectedPostMergeState: detail.postMergeState, idempotencyKey: newIdempotencyKey() },
      { title: '回滚合入', returnTo: 'diff', target: { runId, action: 'rollback' } },
    );
    if (result !== null) {
      patch({ rolledBack: true });
      showToast('已签名回滚');
    }
  };

  const discard = async (snapshot: boolean): Promise<void> => {
    if (detail.worktreeId === null) return;
    const result = await runConfirmable(
      'worktree.discard',
      { worktreeId: detail.worktreeId, snapshot },
      {
        title: snapshot ? '丢弃工作树（先建快照）' : '丢弃工作树（不建快照）',
        returnTo: 'diff',
        target: { runId, action: 'discard' },
      },
    );
    if (result !== null) {
      patch({ discarded: true });
      showToast('已签名丢弃工作树');
    }
  };

  return (
    <Screen id="diff" back="inbox">
      <section class="card" aria-label="合入预览" data-run={runId}>
        <div class="row">
          <h2 class="card-title">{item.summary.title}</h2>
          <TierBadge tier="t2" />
        </div>
        <RetiredNote item={item} />
        <ThemeLine theme={item.theme} />
        {taskCardId === null ? (
          <p class="desk-note" role="note">
            {item.theme.readOnlyReason ?? `缺少任务卡信息，无法读取合入预览。${DESKTOP_ONLY_MESSAGE}`}
          </p>
        ) : query.status === 'error' ? (
          <p class="hint risk" role="alert">
            {query.message}
          </p>
        ) : !preview ? (
          <p class="muted" role="status">
            正在读取合入预览…
          </p>
        ) : (
          <>
            <dl class="kv">
              <dt>产出摘要</dt>
              <dd class="mono">{shortHex(preview.outputsDigest)}</dd>
              <dt>目标提交</dt>
              <dd class="mono">{shortHex(preview.targetHead)}</dd>
              <dt>目标状态</dt>
              <dd>{preview.targetState === 'clean' ? '干净' : preview.targetState}</dd>
            </dl>
            <p class="muted small">
              共 {preview.files.length} 个文件{outOfScope.length > 0 ? `，越界 ${outOfScope.length} 个` : '，全部在写入范围内'}
            </p>
            <ul class="file-list" aria-label="改动文件">
              {preview.files.slice(0, FILE_LIMIT).map((file) => (
                <li key={file.path} class={file.inScope ? undefined : 'is-out'}>
                  <span class="mono">{file.path}</span>
                  {file.inScope ? <span class="pill pill-ok">范围内</span> : <span class="pill pill-danger">越界</span>}
                </li>
              ))}
            </ul>
            {preview.files.length > FILE_LIMIT && (
              <p class="muted small">另有 {preview.files.length - FILE_LIMIT} 个文件，签名前会逐条展示并核验完整清单。</p>
            )}
          </>
        )}
      </section>

      <FlowBanner route="diff" />

      <section class="card" aria-label="合入">
        <p class="muted">合入前自动建立快照；合入后 {ROLLBACK_MINUTES} 分钟内可回滚。</p>
        {fresh.mergeId ? (
          <div class="receipt" role="status">
            <strong>已合入（合入记录 {shortHex(fresh.mergeId)}）</strong>
            <p class="muted small">回滚入口随电脑回执出现，刷新收件箱后可见。</p>
          </div>
        ) : !detail.canMerge ? (
          // 主题不允许合入（已合入 / 已回滚 / 只读兜底……）：不渲染合入按钮，只给出状态说明。
          <p class="desk-note" role="note">
            {mergeNote(item)}
          </p>
        ) : !preview ? null : blocked.length > 0 ? (
          <p class="desk-note" role="note">
            含 {blocked.length} 个越界文件，须回电脑授予后才能合入。
          </p>
        ) : (
          <button
            type="button"
            class="btn btn-primary btn-block"
            disabled={busy}
            onClick={() => {
              void merge();
            }}
          >
            {busy ? '正在提交…' : '签名合入'}
          </button>
        )}
      </section>

      {detail.canMerge && item.projectId !== null && taskCardId !== null && (
        <LiveBatch
          // 目标 (projectId, targetWorktreeId) 一变即换新实例：查询订阅与读取态都不跨目标沿用。
          key={JSON.stringify([item.projectId, targetWorktreeId])}
          runId={runId}
          taskCardId={taskCardId}
          projectId={item.projectId}
          targetWorktreeId={targetWorktreeId}
          busy={busy}
        />
      )}

      {detail.mergeId !== null && (detail.canRollback || detail.rolledBack) && (
        <LiveRollback
          mergeId={detail.mergeId}
          canRollback={detail.canRollback && detail.postMergeState !== null}
          interrupted={detail.mergeState === INTERRUPTED_STATE}
          until={detail.rollbackUntil}
          rolledBackAt={detail.rolledBackAt}
          rolledBack={fresh.rolledBack}
          alreadyRolledBack={detail.rolledBack}
          busy={busy}
          onRollback={() => {
            void rollback();
          }}
        />
      )}

      {detail.worktreeId !== null && (
        <section class="card" aria-label="丢弃工作树">
          <div class="row">
            <h2 class="card-title">丢弃工作树</h2>
            <TierBadge tier="t3" />
          </div>
          {fresh.discarded ? (
            <p class="verdict-ok" role="status">
              已签名丢弃工作树。
            </p>
          ) : (
            <div class="actions">
              <p class="muted small">丢弃前先为工作树建立快照；需要 Passkey 与电脑屏幕上的 4 位确认码。</p>
              <button
                type="button"
                class="btn btn-danger"
                disabled={busy}
                onClick={() => {
                  void discard(true);
                }}
              >
                丢弃工作树（先建快照）
              </button>
              {device?.grants.includes(DISCARD_WITHOUT_SNAPSHOT_GRANT) && (
                <button
                  type="button"
                  class="btn btn-ghost"
                  disabled={busy}
                  onClick={() => {
                    void discard(false);
                  }}
                >
                  不建快照直接丢弃
                </button>
              )}
            </div>
          )}
        </section>
      )}
    </Screen>
  );
}

// ── 批次合入（M4-M01 §8.7：merge.queue.get → merge.preview{…, batchId} → merge.queue.apply） ─────────────────

const QUEUE_KEY = 'diff.queue';

interface QueueData {
  readonly projectId: string;
  /** 读取时的目标工作树：队列按 (projectId, targetWorktreeId) 隔离，任一不一致即为旧队列，不展示、不可签。 */
  readonly targetWorktreeId: string | null;
  /** 桌面端尚无 merge.queue.get（-32601）。 */
  readonly unsupported: boolean;
  readonly queue: MergeQueueGetResult | null;
  /** 就绪批次的文件清单（merge.preview 带 batchId 的全量分页）；越界批次（T3）不读预览，恒为 null。 */
  readonly files: readonly PreviewFile[] | null;
}

/** 批次合入回执：按 (projectId, targetWorktreeId) 限定，切换目标后不展示旧目标的回执。 */
interface BatchReceipt {
  readonly projectId: string | null;
  readonly targetWorktreeId: string | null;
  readonly batchId: string | null;
  readonly applied: number;
}

const NO_BATCH_RECEIPT: BatchReceipt = { projectId: null, targetWorktreeId: null, batchId: null, applied: 0 };
const batchReceiptStore = createStore<BatchReceipt>(NO_BATCH_RECEIPT);
// 撤权 / 自吊销：批次合入回执随统一清理入口同步清空。
onSessionScrub(() => batchReceiptStore.set(NO_BATCH_RECEIPT));

interface BatchProps {
  readonly runId: string;
  readonly taskCardId: string;
  readonly projectId: string;
  readonly targetWorktreeId: string | null;
  readonly busy: boolean;
}

/**
 * 合并队列的就绪批次：按需读取（用户点「查看合并队列」才发 merge.queue.get，不给既有合入流程增加任何请求）；
 * 批次合入为 T2——WebAuthn 挑战绑定 expectedBatchDigest / expectedTargetHead / expectedTargetState（取自就绪批次）；
 * 批次含越界路径 → T3「请在桌面确认」：不读批次预览、手机不渲染合入控件——零 merge.preview / merge.queue.apply。
 * 队列按 (projectId, targetWorktreeId) 隔离：同项目切换目标工作树后，旧目标的读取态、就绪批次与回执一律失效。
 */
function LiveBatch({ runId, taskCardId, projectId, targetWorktreeId, busy }: BatchProps) {
  // 查询键随目标限定（父组件按同一目标给实例 key，换目标即重新挂载）：旧目标的读取中 / 失败 / 就绪态都不沿用，
  // 先发后至的旧读取只写回旧键。
  const queryKey = `${QUEUE_KEY}:${JSON.stringify([projectId, targetWorktreeId])}`;
  const query = useLiveQuery<QueueData>(queryKey);
  const receipt = useStore(batchReceiptStore, (state) => state);
  const data =
    query.status === 'ready' && query.data.projectId === projectId && query.data.targetWorktreeId === targetWorktreeId
      ? query.data
      : null;

  const load = (): void => {
    void runLiveQuery(queryKey, async (runtime): Promise<QueueData> => {
      try {
        const queue = await runtime.call('merge.queue.get', {
          projectId,
          ...(targetWorktreeId === null ? {} : { targetWorktreeId }),
        });
        const batch = queue.readyBatch;
        // 越界批次（T3）只在桌面确认：不发 merge.preview，预览失败也就不会盖掉「请在桌面确认」。
        const files =
          batch && batch.outOfScopePaths.length === 0
            ? (await runtime.previewMerge({ runId, taskCardId, batchId: batch.batchId })).files
            : null;
        return { projectId, targetWorktreeId, unsupported: false, queue, files };
      } catch (error) {
        if (isMethodMissing(error)) return { projectId, targetWorktreeId, unsupported: true, queue: null, files: null };
        throw error;
      }
    });
  };

  const apply = async (queueId: string, batch: MergeReadyBatch): Promise<void> => {
    // 越界路径须在桌面授予（T3）：手机端在发出任何请求之前拒绝。
    if (batch.outOfScopePaths.length > 0) return;
    const result = await runConfirmable(
      'merge.queue.apply',
      {
        queueId,
        batchId: batch.batchId,
        expectedBatchDigest: batch.batchDigest,
        expectedTargetHead: batch.targetHead,
        expectedTargetState: batch.targetState,
        idempotencyKey: newIdempotencyKey(),
      },
      { title: '签名合入批次', returnTo: 'diff' },
    );
    if (result !== null) {
      batchReceiptStore.set({ projectId, targetWorktreeId, batchId: result.batchId, applied: result.applied.length });
      showToast('已签名合入批次');
    }
  };

  const batch = data?.queue?.readyBatch ?? null;
  const queueId = data?.queue?.queueId ?? null;
  const outOfScope = batch ? batch.outOfScopePaths : [];
  const files = data?.files ?? null;
  const signed =
    batch !== null &&
    receipt.batchId === batch.batchId &&
    receipt.projectId === projectId &&
    receipt.targetWorktreeId === targetWorktreeId;

  return (
    <section class="card" aria-label="批次合入" data-project={projectId}>
      <div class="row">
        <h2 class="card-title">批次合入</h2>
        <TierBadge tier={outOfScope.length > 0 ? 't3' : 't2'} />
      </div>
      {query.status === 'loading' ? (
        <p class="muted" role="status">
          正在读取合并队列…
        </p>
      ) : query.status === 'error' ? (
        // 读取失败仍给出重读入口：同一目标的失败态随查询键保留，不给入口就会一直停在旧错误上。
        <>
          <p class="hint risk" role="alert">
            {query.message}
          </p>
          <button type="button" class="btn btn-ghost" onClick={load}>
            查看合并队列
          </button>
        </>
      ) : !data ? (
        <button type="button" class="btn btn-ghost" onClick={load}>
          查看合并队列
        </button>
      ) : data.unsupported ? (
        <p class="desk-note" role="note">
          {outdatedDesktopText('批次合入')}
        </p>
      ) : !batch || queueId === null ? (
        <p class="muted small" role="status">
          合并队列中暂无可合入的批次。
        </p>
      ) : (
        <>
          <dl class="kv">
            <dt>批次</dt>
            <dd class="mono">{shortHex(batch.batchId)}</dd>
            <dt>批次摘要</dt>
            <dd class="mono">{shortHex(batch.batchDigest)}</dd>
            <dt>目标提交</dt>
            <dd class="mono">{shortHex(batch.targetHead)}</dd>
            <dt>目标状态</dt>
            <dd>{batch.targetState === 'clean' ? '干净' : batch.targetState}</dd>
          </dl>
          <p class="muted small">
            队列共 {data.queue?.entries.length ?? 0} 项{files ? `；本批次 ${files.length} 个文件` : ''}
          </p>
          {files && (
            <>
              <ul class="file-list" aria-label="批次文件">
                {files.slice(0, FILE_LIMIT).map((file) => (
                  <li key={file.path} class={file.inScope ? undefined : 'is-out'}>
                    <span class="mono">{file.path}</span>
                    {file.inScope ? <span class="pill pill-ok">范围内</span> : <span class="pill pill-danger">越界</span>}
                  </li>
                ))}
              </ul>
              {files.length > FILE_LIMIT && (
                <p class="muted small">另有 {files.length - FILE_LIMIT} 个文件，签名前会逐条展示待签内容。</p>
              )}
            </>
          )}
          {signed ? (
            <p class="verdict-ok" role="status">
              已签名合入批次（{receipt.applied} 项）。
            </p>
          ) : outOfScope.length > 0 ? (
            <p class="desk-note" role="note">
              批次含 {outOfScope.length} 个越界路径，须在桌面授予后合入。{DESKTOP_CONFIRM_MESSAGE}
            </p>
          ) : (
            <button
              type="button"
              class="btn btn-primary btn-block"
              disabled={busy}
              onClick={() => {
                void apply(queueId, batch);
              }}
            >
              {busy ? '正在提交…' : '签名合入批次'}
            </button>
          )}
        </>
      )}
    </section>
  );
}

interface RollbackProps {
  readonly mergeId: string;
  readonly canRollback: boolean;
  readonly interrupted: boolean;
  readonly until: number | null;
  readonly rolledBackAt: number | null;
  readonly rolledBack: boolean;
  /** 电脑回执（merge.rolled_back）表明此次合入已回滚。 */
  readonly alreadyRolledBack: boolean;
  readonly busy: boolean;
  readonly onRollback: () => void;
}

/** 已合入回执的回滚入口：只在电脑回执给出 postMergeState 时出现，中断记录与过窗记录一律交回电脑。 */
function LiveRollback({
  mergeId,
  canRollback,
  interrupted,
  until,
  rolledBackAt,
  rolledBack,
  alreadyRolledBack,
  busy,
  onRollback,
}: RollbackProps) {
  const windowClosed = until !== null && Date.now() >= until;
  return (
    <section class="card" aria-label="回滚" data-merge={mergeId}>
      <div class="row">
        <h2 class="card-title">回滚此次合入</h2>
        <TierBadge tier="t2" />
      </div>
      {rolledBack || rolledBackAt !== null || alreadyRolledBack ? (
        <p class="verdict-ok" role="status">
          {rolledBackAt !== null ? `已于 ${formatClock(rolledBackAt)} 回滚。` : rolledBack ? '已签名回滚。' : '此次合入已回滚。'}
        </p>
      ) : interrupted ? (
        <p class="desk-note" role="note">
          合入中断的记录只能在电脑上恢复，手机不提供回滚。
        </p>
      ) : !canRollback ? (
        <p class="desk-note" role="note">
          电脑回执未给出合入后状态，暂不能在手机上回滚。
        </p>
      ) : windowClosed ? (
        <p class="desk-note" role="note">
          已超过 {ROLLBACK_MINUTES} 分钟回滚窗口。{DESKTOP_ONLY_MESSAGE}
        </p>
      ) : (
        <>
          {until !== null && (
            <p class="countdown" aria-label="回滚倒计时">
              可回滚至 {formatClock(until)}
            </p>
          )}
          <button type="button" class="btn btn-danger btn-block" disabled={busy} onClick={onRollback}>
            {busy ? '正在提交…' : '签名回滚'}
          </button>
        </>
      )}
    </section>
  );
}
