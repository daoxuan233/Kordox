/**
 * TaskFlowCard（FA-11）：任务卡 4 阶段流转、沙箱只读预览及终态产出合入。
 *
 *   ① 规划签发 → ② 审查 R2 审阅 → ③ 审阅结果 → ④ 派发执行
 *
 * - 逐卡显示 R2 结论与批注、执行 `attempt k / limit`、R3 逐轮结论与要点（blocking / major / minor）。
 * - 沙箱产出：点击后经 `sandbox_artifact_read` 只读预览（内联），并展示校验态——后端全文件 SHA-256 与存档
 *   （SandboxOutputView.sha256）比对，再由前端复算（drawer/artifactVerify.verifyArtifact，FA-11）；
 *   一致时显示「✓ 与存档一致」。越界产出（`inScope === false`）整行标红并带「越界」标记。
 * - 流转全部由编排器驱动：本卡**没有任何**签发 / 退回 / 派发 / 重试按钮，人工干预只通过 DecisionCard（C-17）。
 * - 终态产出需经人工审阅与二次确认，才可写入目标工作树（SandboxMergeReview）。合入回执：幂等重放按成功呈现并标注
 *   「已命中幂等重放」；强制越界合入的路径在回执总览与文件列表中逐项标注；合入编号短格式展示、完整值只读可复制。
 * - M1-F05·FIX（RQ-7）：合入成功即卸载审阅面板，已合入回执处另挂 'merge-review.panel' 插槽（ctx.receipt = 该次合入
 *   回执原对象，ctx.attempt / ctx.worktreeRef = 该次实际合入的执行次数与目标工作树，合入项目主目录时 worktreeRef 为
 *   null），已合入卡在审阅面板卸载后仍有扩展入口；执行次数与目标经审阅面板的 onApplied 回报，onMerged 签名不变。
 * - 风险标记（M0-F03）：`card.riskFlags` 非空时，卡头（列表项）显示「带风险通过」徽标（悬停列出风险条目），
 *   详情区展开逐条自然中文说明；未收录的标记合并为「其他风险标记」，不暴露内部编码。徽标经 aria-describedby
 *   关联详情区的说明首段（纯文本段落，R1 m2），键盘与读屏用户无需悬停即可读到。
 */

import { Suspense, lazy, memo, useId, useRef, useState } from 'react';
import { Eye, GitMerge, ListChecks, ShieldAlert, X } from 'lucide-react';
import { Icon } from '../Icon';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import { isTerminalOrchestrationState, type ArtifactContent, type OrchestrationRunView, type SandboxMergeRes, type SandboxOutputView, type TaskCardView } from '../../ipc/types';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { formatBytes, imageDataUrl, normalizeHex, verifyArtifact, verifyBadge } from '../drawer/artifactVerify';
import {
  CHANGE_KIND_LABEL,
  EXEC_STATE_LABEL,
  R2_RESULT_LABEL,
  RISK_PASS_LABEL,
  SEVERITY_ORDER,
  VERDICT_LABEL,
  cardExecLimit,
  effectiveGates,
  execStateTone,
  groupReviews,
  isActiveExecState,
  r2Tone,
  riskFlagItems,
  riskFlagsOf,
  taskStageIndex,
  verdictTone,
} from './orchMeta';
import { RiskPassBadge } from './RiskPassBadge';
import { roleLabel } from './spanMeta';

const SandboxMergeReview = lazy(() =>
  import('./SandboxMergeReview').then((mod) => ({ default: mod.SandboxMergeReview })),
);
/** 运行中任务卡的验证设置（M08）：验证待开始时展开才按需加载；跳过验证走服务端两段确认（accept_unverified）。 */
const VerifierSection = lazy(() => import('../drawer-sections/VerifierSection'));

/**
 * 「带风险通过」徽标（任务卡列表项 / 决策卡卡头共用）。M1-F05（M0·F07 R1 m5）：本体迁至轻量独立模块
 * ./RiskPassBadge（画布分支直接引用，不再经本文件把沙箱预览 / 合入依赖带入画布 chunk）；这里原样再导出，
 * 既有导入路径保持兼容。
 */
export { RiskPassBadge };

/** 校验态文案（单测与 VER-FE 截图核对以此为准）。 */
export const ARCHIVE_VERIFY_TEXT = {
  match: '✓ 与存档一致',
  mismatch: '✗ 与存档不一致',
  unrecorded: '存档未记录 SHA-256（仅显示后端全文件哈希）',
} as const;

const PREVIEW_MAX_CHARS = 12_000;

type StageStatus = 'done' | 'current' | 'todo' | 'skipped' | 'returned';

interface StageView {
  index: number;
  label: string;
  detail: string;
  status: StageStatus;
}

function stageViews(run: OrchestrationRunView, card: TaskCardView): StageView[] {
  const current = taskStageIndex(card.stage);
  const r2Off = card.r2Result === 'skipped' || !effectiveGates(run.review).r2;
  const finished = !isActiveExecState(card.execState);
  const status = (index: number): StageStatus => {
    if (index < current) return 'done';
    if (index === current) return index === 3 && finished ? 'done' : 'current';
    return 'todo';
  };
  const r2Detail = r2Off ? '已短路（直派）' : current >= 2 ? '已审阅' : current === 1 ? '审阅中' : '待审阅';
  const resultDetail = card.r2Result ? R2_RESULT_LABEL[card.r2Result] : current >= 2 ? '未记录' : '待出结果';
  const views: StageView[] = [
    { index: 0, label: '① 规划签发', detail: `修订 r${card.revision}`, status: status(0) },
    { index: 1, label: '② 审查 R2 审阅', detail: r2Detail, status: r2Off && current >= 1 ? 'skipped' : status(1) },
    {
      index: 2,
      label: '③ 审阅结果',
      detail: resultDetail,
      status: card.r2Result === 'returned' && current === 2 ? 'returned' : status(2),
    },
    {
      index: 3,
      label: '④ 派发执行',
      detail: current === 3 ? EXEC_STATE_LABEL[card.execState] : '待派发',
      status: status(3),
    },
  ];
  return views;
}

function outputKey(output: SandboxOutputView): string {
  return `${output.attempt}:${output.relPath}`;
}

/** 长哈希 / 编号的短格式（前 12 + 后 6；合入回执 MergeReceipt 共用）。 */
export function shortSha(sha: string): string {
  return sha.length > 20 ? `${sha.slice(0, 12)}…${sha.slice(-6)}` : sha;
}

type PreviewState =
  | { key: string; status: 'loading'; output: SandboxOutputView }
  | { key: string; status: 'ready'; output: SandboxOutputView; content: ArtifactContent }
  | { key: string; status: 'error'; output: SandboxOutputView; error: AppError };

function ArchiveVerify({ output, content }: { output: SandboxOutputView; content: ArtifactContent }) {
  const archived = output.sha256 === null ? null : normalizeHex(output.sha256);
  const backend = normalizeHex(content.sha256);
  const recompute = verifyArtifact(content);
  const badge = verifyBadge(recompute);
  const archiveMatch = archived !== null && archived === backend;
  const ok = archiveMatch && recompute.status !== 'mismatch';
  const tone = archived === null ? 'warn' : ok ? 'ok' : 'err';
  const text = archived === null ? ARCHIVE_VERIFY_TEXT.unrecorded : ok ? ARCHIVE_VERIFY_TEXT.match : ARCHIVE_VERIFY_TEXT.mismatch;
  return (
    <div className={`tf-verify tone-${tone}`} data-testid="sandbox-verify" data-verify={tone}>
      <strong className="tf-verify-text">{text}</strong>
      <span className="tf-verify-detail">
        存档 <code title={output.sha256 ?? undefined}>{output.sha256 ? shortSha(output.sha256) : '未记录'}</code> · 后端{' '}
        <code title={content.sha256}>{shortSha(content.sha256)}</code> · 前端复算：{badge.text}
      </span>
    </div>
  );
}

function PreviewBody({ content }: { content: ArtifactContent }) {
  if (content.kind === 'image') {
    const src = imageDataUrl(content);
    return src ? (
      <img className="tf-preview-img" src={src} alt={content.relPath} decoding="async" draggable={false} />
    ) : (
      <p className="tf-none">图片未传输内容（超过预览上限或编码异常）。</p>
    );
  }
  if (content.kind === 'binary' || content.content === null) {
    return <p className="tf-none">二进制文件：前端不解码，只展示后端全文件哈希。</p>;
  }
  const text = content.content;
  const clipped = text.length > PREVIEW_MAX_CHARS;
  return (
    <>
      <pre className="tf-preview-text" tabIndex={0} aria-label={`沙箱产出预览 ${content.relPath}`}>
        {clipped ? text.slice(0, PREVIEW_MAX_CHARS) : text}
      </pre>
      {(clipped || content.truncated) && (
        <p className="tf-none">
          {content.truncated ? '后端预览已截断（2 MiB 上限）。' : ''}
          {clipped ? `卡片内只显示前 ${PREVIEW_MAX_CHARS.toLocaleString('en-US')} 字符。` : ''}
        </p>
      )}
    </>
  );
}

/** 合入回执文案（单测与截图核对以此为准）。 */
export const MERGE_RECEIPT_TEXT = {
  replayed: '已命中幂等重放（未重复写入磁盘）',
  forced: '强制越界合入',
} as const;

/**
 * 合入回执（幂等重放徽标、强制越界逐项标注、合入编号短格式 + 只读完整值）：冷分支，只在合入成功后按需加载（AD-20，
 * 见 ./MergeReceipt）。
 */
const MergeReceipt = lazy(() => import('./MergeReceipt'));

/**
 * M1-F05·FIX（RQ-7）：已合入回执处的 'merge-review.panel' 插槽宿主。宿主本体（useSlot('merge-review.panel', ctx) +
 * 逐扩展 ErrorBoundary / Suspense）复用 SandboxMergeReview 导出的 MergeReviewSlot：与审阅面板同一懒加载 chunk
 * （合入成功时已加载），插槽注册表与已启用模块读取不进入口包（M1-F05：所有插槽宿主都是懒加载 chunk）。
 * 以该次实际合入的 target（空串 = 项目主目录，worktreeRef 为 null）/ attempt 与 receipt = 该次合入回执原对象构造 ctx。
 */
const MergeReceiptSlot = lazy(() =>
  import('./SandboxMergeReview').then((mod) => ({ default: mod.MergeReviewSlot })),
);

/**
 * 一次成功合入（与 SandboxMergeReview 导出的 MergeApplied 同形；就地声明，入口不引用审阅面板模块）：回执原对象 +
 * 该次实际合入的执行次数 / 目标（空串 = 项目主目录）。
 */
interface MergedState {
  readonly receipt: SandboxMergeRes;
  readonly attempt: number;
  readonly target: string;
}

export interface TaskFlowCardProps {
  run: OrchestrationRunView;
  card: TaskCardView;
}

export const TaskFlowCard = memo(function TaskFlowCard({ run, card }: TaskFlowCardProps) {
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const [reviewMerge, setReviewMerge] = useState(false);
  const [merged, setMerged] = useState<MergedState | null>(null);
  const [verifyOpen, setVerifyOpen] = useState(false);
  const token = useRef(0);
  const gates = effectiveGates(run.review);
  const limit = cardExecLimit(run, card);
  const stages = stageViews(run, card);
  const r2Groups = groupReviews(run.reviews, 'r2', card.id);
  const r3Groups = groupReviews(run.reviews, 'r3', card.id);
  const execTone = execStateTone(card.execState);
  const outputs = [...card.outputs].sort((a, b) => b.attempt - a.attempt || a.relPath.localeCompare(b.relPath));
  const outOfScope = outputs.filter((output) => !output.inScope).length;
  const canMerge = run.execution === 'sandbox' && isTerminalOrchestrationState(run.state) && outputs.length > 0;
  const riskFlags = riskFlagsOf(card);
  const riskItems = riskFlagItems(riskFlags);
  const riskId = useId();
  /** 徽标的无障碍描述段落（详情区的说明首段；详情区本身带 aria-label，不能直接作描述目标）。 */
  const riskLeadId = `${riskId}-lead`;

  const openPreview = async (output: SandboxOutputView): Promise<void> => {
    const key = outputKey(output);
    if (preview?.key === key && preview.status !== 'error') {
      setPreview(null);
      return;
    }
    token.current += 1;
    const mine = token.current;
    setPreview({ key, status: 'loading', output });
    try {
      const content = await ipc.sandboxArtifactRead({
        runId: run.id,
        taskCardId: card.id,
        relPath: output.relPath,
        attempt: output.attempt,
      });
      if (token.current === mine) setPreview({ key, status: 'ready', output, content });
    } catch (error) {
      if (token.current === mine) setPreview({ key, status: 'error', output, error: toAppError(error) });
    }
  };

  const closePreview = (): void => {
    token.current += 1;
    setPreview(null);
  };

  return (
    <article
      className={`task-flow-card exec-${card.execState}${outOfScope > 0 ? ' has-out-of-scope' : ''}${riskFlags.length > 0 ? ' has-risk' : ''}`}
      data-card-id={card.id}
      data-card-key={card.cardKey}
      data-risk-pass={riskFlags.length > 0 ? 'true' : undefined}
      aria-label={`任务卡 ${card.cardKey} ${card.title}${riskFlags.length > 0 ? `（${RISK_PASS_LABEL}）` : ''}`}
    >
      <header className="tf-head">
        <Icon icon={ListChecks} size="xs" />
        <code className="tf-key">{card.cardKey}</code>
        <span className="tf-title">{card.title}</span>
        <span className={`pill-badge ${execTone === 'idle' ? '' : execTone}`} data-testid="card-exec-state">
          {EXEC_STATE_LABEL[card.execState]}
        </span>
        <RiskPassBadge flags={riskFlags} describedBy={riskItems.length > 0 ? riskLeadId : undefined} />
        <span className="tf-readonly" title="流程调整请使用决策卡">
          流转由编排器驱动
        </span>
      </header>

      {card.goal && <p className="tf-goal">{card.goal}</p>}
      {card.writeScope.length > 0 && (
        <ul className="tf-scope" aria-label="写范围（writeScope）">
          {card.writeScope.map((path) => (
            <li key={path}>
              <code>{path}</code>
            </li>
          ))}
        </ul>
      )}

      <ol className="tf-stages" aria-label="任务卡 4 阶段流转">
        {stages.map((stage, index) => (
          <li
            key={stage.index}
            className={`tf-stage is-${stage.status}`}
            data-stage={stage.index}
            aria-current={stage.status === 'current' || stage.status === 'returned' ? 'step' : undefined}
          >
            <span className="tf-stage-label">{stage.label}</span>
            <span className="tf-stage-detail">{stage.detail}</span>
            {index < stages.length - 1 && (
              <span className="tf-stage-arrow" aria-hidden="true">
                →
              </span>
            )}
          </li>
        ))}
      </ol>

      <dl className="tf-facts">
        <div className="tf-fact">
          <dt>R2 结论</dt>
          <dd>
            {card.r2Result ? (
              <span className={`pill-badge ${r2Tone(card.r2Result) === 'idle' ? '' : r2Tone(card.r2Result)}`}>
                {R2_RESULT_LABEL[card.r2Result]}
              </span>
            ) : (
              <span className="unrecorded">{gates.r2 ? '待审阅' : '已短路'}</span>
            )}
            {card.r2Note && <span className="tf-note">{card.r2Note}</span>}
          </dd>
        </div>
        <div className="tf-fact">
          <dt>执行</dt>
          <dd data-testid="card-attempts">
            {card.execState === 'not_run'
              ? '仅规划 · 未执行'
              : `attempt ${card.attempts} / ${Math.max(limit, card.attempts)}`}
            {card.r3ExtraRounds > 0 && <span className="tf-note">已授权追加 {card.r3ExtraRounds} 轮</span>}
          </dd>
        </div>
        <div className="tf-fact">
          <dt>R3 结论</dt>
          <dd>
            {!gates.r3 ? (
              <span className="unrecorded">R3 已短路（执行 1 次即交付）</span>
            ) : r3Groups.length === 0 ? (
              <span className="unrecorded">待审查</span>
            ) : (
              (() => {
                const last = r3Groups[r3Groups.length - 1].reviews.at(-1);
                const tone = verdictTone(last?.verdict ?? null);
                return (
                  <span className={`pill-badge ${tone === 'idle' ? '' : tone}`}>
                    第 {r3Groups[r3Groups.length - 1].round}/{Math.max(limit, r3Groups[r3Groups.length - 1].round)} 轮 ·{' '}
                    {last?.verdict ? VERDICT_LABEL[last.verdict] : '审查中'}
                  </span>
                );
              })()
            )}
          </dd>
        </div>
      </dl>

      {card.verifyState === 'pending' && (
        <>
          <div className="remedy-row">
            <button type="button" className="btn-subtle btn-sm" aria-expanded={verifyOpen} onClick={() => setVerifyOpen(!verifyOpen)}>
              调整验证
            </button>
          </div>
          {verifyOpen && (
            <Suspense fallback={null}>
              <VerifierSection
                projectId={run.projectId}
                runId={run.id}
                card={{ runId: run.id, taskCardId: card.id, rev: card.rev }}
                initialMode={card.verifyMode}
              />
            </Suspense>
          )}
        </>
      )}

      {riskItems.length > 0 && (
        <section className="tf-risk" id={riskId} aria-label="风险说明" data-testid="card-risk-detail">
          <p className="tf-risk-head" id={riskLeadId} data-testid="card-risk-lead">
            <Icon icon={ShieldAlert} size="xs" />
            <strong>{RISK_PASS_LABEL}</strong>
            <span>本卡带有以下风险标记，合入或交付前请重点复核。</span>
          </p>
          <ul className="tf-risk-list">
            {riskItems.map((item) => (
              <li key={item.key} className="tf-risk-item" data-risk-flag={item.key}>
                <strong>{item.label}</strong>
                <span>{item.detail}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(r2Groups.length > 0 || r3Groups.length > 0) && (
        <div className="tf-reviews">
          {[...r2Groups.map((group) => ({ gate: 'R2', group })), ...r3Groups.map((group) => ({ gate: 'R3', group }))].flatMap(
            ({ gate, group }) =>
              group.reviews.map((review) => (
                <div key={review.id} className="tf-review" data-gate={gate.toLowerCase()}>
                  <span className="tf-review-head">
                    {gate} 第 {group.round} 轮 · {roleLabel(review.reviewerRole)} ·{' '}
                    {review.verdict ? VERDICT_LABEL[review.verdict] : '审阅中'}
                    {review.authorizedByDecisionId && <span className="tf-note">（经你授权追加）</span>}
                  </span>
                  {review.points.length > 0 && (
                    <ul className="tf-points">
                      {[...review.points]
                        .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity))
                        .map((point, index) => (
                          <li key={index}>
                            <span className={`sev-tag sev-${point.severity}`}>{point.severity}</span>
                            <span>{point.text}</span>
                            {point.ref && <code>{point.ref}</code>}
                          </li>
                        ))}
                    </ul>
                  )}
                </div>
              )),
          )}
        </div>
      )}

      <section className="tf-outputs" aria-label="沙箱产出">
        <div className="tf-outputs-head">
          <span>沙箱产出</span>
          <span className="te-count">{outputs.length}</span>
          {outOfScope > 0 && <span className="tf-out-flag">越界 {outOfScope}</span>}
          <span className="tf-outputs-hint">沙箱归档 · 只读预览</span>
        </div>
        {outputs.length === 0 ? (
          <p className="tf-none">{card.execState === 'not_run' ? '仅规划：本卡未执行，没有沙箱产出。' : '尚无沙箱产出。'}</p>
        ) : (
          <ul className="tf-output-list">
            {outputs.map((output) => {
              const key = outputKey(output);
              const selected = preview?.key === key;
              const deleted = output.changeKind === 'deleted';
              return (
                <li key={key}>
                  <button
                    type="button"
                    className={`tf-output${output.inScope ? '' : ' is-out-of-scope'}${selected ? ' is-selected' : ''}`}
                    data-path={output.relPath}
                    data-in-scope={output.inScope ? 'true' : 'false'}
                    aria-pressed={selected}
                    disabled={deleted}
                    title={deleted ? '已删除的产出没有可预览的内容' : `经 sandbox_artifact_read 只读预览 ${output.relPath}`}
                    aria-label={`预览沙箱产出 ${output.relPath}${output.inScope ? '' : '（越界）'}`}
                    onClick={() => void openPreview(output)}
                  >
                    <Icon icon={Eye} size="xs" />
                    <span className={`tf-out-kind kind-${output.changeKind}`}>{CHANGE_KIND_LABEL[output.changeKind]}</span>
                    <span className="tf-out-path">{output.relPath}</span>
                    {!output.inScope && <span className="tf-out-flag">越界</span>}
                    <span className="tf-out-meta">
                      a{output.attempt} · {output.bytes === null ? '未记录' : formatBytes(output.bytes)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {preview && (
          <div className="tf-preview" role="region" aria-label={`沙箱产出预览 ${preview.output.relPath}`} aria-live="polite">
            <div className="tf-preview-head">
              <code className="tf-preview-path">{preview.output.relPath}</code>
              <span className="tf-out-meta">attempt {preview.output.attempt}</span>
              <button type="button" className="icon-btn sm" aria-label="关闭预览" onClick={closePreview}>
                <Icon icon={X} size="xs" />
              </button>
            </div>
            {preview.status === 'loading' ? (
              <p className="tf-none">正在经 sandbox_artifact_read 读取…</p>
            ) : preview.status === 'error' ? (
              <p className="tf-error" role="alert">
                读取失败：<code>{preview.error.code}</code> {preview.error.message}
              </p>
            ) : (
              <>
                <ArchiveVerify output={preview.output} content={preview.content} />
                <PreviewBody content={preview.content} />
              </>
            )}
          </div>
        )}
        {canMerge && (
          <div className="tf-merge">
            <div className="remedy-row">
              <button type="button" className="btn-subtle btn-sm" aria-expanded={reviewMerge} onClick={() => setReviewMerge(true)}>
                <Icon icon={GitMerge} size="xs" />
                审阅并合入到项目…
              </button>
            </div>
            {reviewMerge && (
              <Suspense fallback={null}>
                <SandboxMergeReview
                  key={`${run.id}:${card.id}`}
                  run={run}
                  card={card}
                  outputs={outputs}
                  onCancel={() => setReviewMerge(false)}
                  // onApplied 先于 onMerged、在同一次回调内触发：记下回执原对象与该次实际合入的执行次数 / 目标
                  onApplied={(applied) => setMerged({ receipt: applied.receipt, attempt: applied.attempt, target: applied.target })}
                  onMerged={() => setReviewMerge(false)}
                />
              </Suspense>
            )}
            {merged && (
              <Suspense fallback={null}>
                <MergeReceipt receipt={merged.receipt} />
              </Suspense>
            )}
            {merged && (
              // 审阅面板已随 onMerged 卸载：已合入卡的 'merge-review.panel' 入口挂在回执处（单独的 Suspense，不拖慢回执本身）
              <ErrorBoundary name="合入回执补充信息">
                <Suspense fallback={null}>
                  <MergeReceiptSlot run={run} card={card} target={merged.target} attempt={merged.attempt} receipt={merged.receipt} />
                </Suspense>
              </ErrorBoundary>
            )}
          </div>
        )}
      </section>
    </article>
  );
});
