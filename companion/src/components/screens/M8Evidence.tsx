// 证据与席位：验证摘要与席位结果表；变异测试仪与战绩海报没有后端支撑，以灰态卡占位（卡内零数字）。
// live 模式（已配对）：所选运行的证据经 evidence.get 读取（完整证据包只在电脑上查看）；运行仍在进行时提供 T1 滑块
// 「停止本次运行」（run.stop{runId, expectedState}，状态已变化即按 IX-3 提示并刷新）；灰态卡保持零数字。
// M4-M01：evidence.get 带回 EvidenceReportView 时渲染证据摘要（两态都显示）；正文与「复制报告」只在报告开启且有正文时出现。

import { DEMO_EVIDENCE, DEMO_RACE_RESULT, DEMO_SEAT_OUTCOMES, DEMO_VERIFIER } from '../../app/demo';
import {
  liveDetailOf,
  liveIssueText,
  liveSigned,
  onSessionScrub,
  runLiveQuery,
  useLiveMode,
  useLiveQuery,
  useSelectedItem,
  type LiveItem,
} from '../../app/live-ui';
import { createStore, useStore } from '../../app/store';
import { showToast } from '../../app/ui-state';
import type { EvidenceGetResult } from '../../ccp/bindings/EvidenceGetResult';
import type { EvidenceReportView } from '../../ccp/bindings/EvidenceReportView';
import { useEffect } from '../../ui/runtime';
import { GreyCard } from '../ui/GreyCard';
import { formatNumber, seatLabel, shortHex } from '../ui/labels';
import { NoSelection, usePlatform } from '../ui/LiveBits';
import { Screen } from '../ui/Screen';
import { SlideConfirm } from '../ui/SlideConfirm';
import { ThemeLine } from '../ui/ThemeBadge';
import { TierBadge } from '../ui/TierBadge';

export function M8Evidence() {
  return useLiveMode() ? <LiveEvidence /> : <DemoEvidence />;
}

function DemoEvidence() {
  const allPassed = DEMO_VERIFIER.every((check) => check.passed === check.total);
  const winners = DEMO_SEAT_OUTCOMES.filter((seat) => seat.verdict === 'pass');

  return (
    <Screen id="evidence">
      <section class="card" aria-label="验证摘要">
        <div class="row">
          <h2 class="card-title">验证摘要</h2>
          <span class={`pill ${allPassed ? 'pill-ok' : 'pill-danger'}`}>{allPassed ? '全部通过' : '有未通过项'}</span>
        </div>
        <ul class="check-list">
          {DEMO_VERIFIER.map((check) => (
            <li key={check.label} class={check.passed === check.total ? 'ok' : 'bad'}>
              {check.passed === check.total ? '✓' : '✕'} {check.label}{' '}
              <span class="mono">
                {check.passed}/{check.total}
              </span>
            </li>
          ))}
        </ul>
        {DEMO_EVIDENCE.evidenceReport === null && <p class="muted small">完整证据包请在电脑上查看。</p>}
      </section>

      <section class="card" aria-label="席位结果">
        <h2 class="card-title">席位结果</h2>
        <table class="seat-table">
          <thead>
            <tr>
              <th scope="col">席位</th>
              <th scope="col">模型</th>
              <th scope="col">通过</th>
              <th scope="col">结论</th>
            </tr>
          </thead>
          <tbody>
            {DEMO_SEAT_OUTCOMES.map((seat) => (
              <tr key={seat.seatId} data-seat={seat.seatId}>
                <td>{seatLabel(seat.seatId)}</td>
                <td class="mono">{seat.model}</td>
                <td class="mono">
                  {seat.passed}/{seat.total}
                </td>
                <td class={seat.verdict === 'pass' ? 'pass' : 'fail'}>{seat.verdict === 'pass' ? '通过' : '未通过'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p class="muted small">
          本轮共 {DEMO_RACE_RESULT.seats.length} 个席位，{winners.length} 个全部通过。
        </p>
      </section>

      <GreyCard title="变异测试仪" />
      <GreyCard title="战绩海报" note="分享卡片将在评分功能上线后提供。" />
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

const EVIDENCE_KEY = 'evidence.get';
/** 已结束的运行状态：不再提供停止。 */
const TERMINAL_STATES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'stopped', 'merged', 'done']);

interface EvidenceData {
  readonly runId: string;
  readonly result: EvidenceGetResult;
}

interface StopState {
  readonly runId: string | null;
  readonly status: 'idle' | 'stopping' | 'stopped' | 'error';
  readonly message: string | null;
}

const IDLE_STOP: StopState = { runId: null, status: 'idle', message: null };
const stopStore = createStore<StopState>(IDLE_STOP);
// 撤权 / 自吊销：停止运行的进度与结果态随统一清理入口同步清空。
onSessionScrub(() => stopStore.set(IDLE_STOP));

function LiveEvidence() {
  const item = useSelectedItem();
  return (
    <Screen id="evidence">
      {item ? <LiveEvidenceCard item={item} /> : <NoSelection what="运行" />}
      <GreyCard title="变异测试仪" />
      <GreyCard title="战绩海报" note="分享卡片将在评分功能上线后提供。" />
    </Screen>
  );
}

function LiveEvidenceCard({ item }: { readonly item: LiveItem }) {
  const detail = liveDetailOf(item.event);
  const runId = item.card.runId;
  const { taskCardId, attempt, runState } = detail;
  const query = useLiveQuery<EvidenceData>(EVIDENCE_KEY);
  const stop = useStore(stopStore, (state) => state);
  const stopFresh = stop.runId === runId ? stop : { runId, status: 'idle' as const, message: null };
  const allPassed = detail.checks.every((check) => check.ok);

  useEffect(() => {
    if (taskCardId === null) return;
    void runLiveQuery(EVIDENCE_KEY, async (runtime) => ({
      runId,
      result: await runtime.call('evidence.get', { runId, taskCardId, ...(attempt === null ? {} : { attempt }) }),
    }));
  }, [runId, taskCardId, attempt]);

  const evidence = query.status === 'ready' && query.data.runId === runId ? query.data.result : null;
  const stoppable = runState !== null && !TERMINAL_STATES.has(runState) && stopFresh.status !== 'stopped';

  const stopRun = async (): Promise<void> => {
    if (runState === null) return;
    stopStore.set({ runId, status: 'stopping', message: null });
    try {
      await liveSigned('run.stop', { runId, expectedState: runState });
      stopStore.set({ runId, status: 'stopped', message: null });
      showToast('已停止本次运行');
    } catch (error) {
      stopStore.set({ runId, status: 'error', message: liveIssueText(error) });
    }
  };

  return (
    <>
      <section class="card" aria-label="验证摘要" data-run={runId}>
        <div class="row">
          <h2 class="card-title">{item.summary.title}</h2>
          {detail.checks.length > 0 && (
            <span class={`pill ${allPassed ? 'pill-ok' : 'pill-danger'}`}>{allPassed ? '全部通过' : '有未通过项'}</span>
          )}
        </div>
        <ThemeLine theme={item.theme} />
        {detail.checks.length > 0 && (
          <ul class="check-list">
            {detail.checks.map((check) => (
              <li key={check.label} class={check.ok ? 'ok' : 'bad'}>
                {check.ok ? '✓' : '✕'} {check.label}
              </li>
            ))}
          </ul>
        )}
        {item.theme.readOnlyReason !== null ? (
          <p class="desk-note" role="note">
            {item.theme.readOnlyReason}
          </p>
        ) : taskCardId === null ? (
          <p class="muted small">缺少任务卡信息，证据请在电脑上查看。</p>
        ) : query.status === 'error' ? (
          <p class="hint risk" role="alert">
            {query.message}
          </p>
        ) : !evidence ? (
          <p class="muted small" role="status">
            正在读取证据…
          </p>
        ) : evidence.evidenceReport === null ? (
          <p class="muted small">完整证据包请在电脑上查看。</p>
        ) : (
          <EvidenceReport report={evidence.evidenceReport} />
        )}
      </section>

      {runState !== null && (
        <section class="card actions" aria-label="运行控制">
          <div class="row">
            <h2 class="card-title">停止本次运行</h2>
            <TierBadge tier="t1" />
          </div>
          {stopFresh.status === 'error' && (
            <p class="hint risk" role="alert">
              {stopFresh.message}
            </p>
          )}
          {stoppable ? (
            stopFresh.status === 'stopping' ? (
              <p class="muted" role="status">
                正在停止…
              </p>
            ) : (
              <SlideConfirm
                key={`stop-${runId}-${stopFresh.status}`}
                label="滑动停止本次运行"
                onConfirm={() => {
                  void stopRun();
                }}
              />
            )
          ) : (
            <p class="muted small" role="status">
              {stopFresh.status === 'stopped' ? '已停止本次运行。' : '运行已结束。'}
            </p>
          )}
        </section>
      )}
    </>
  );
}

const MUTATION_LABEL: Readonly<Record<string, string>> = {
  not_run: '未运行',
  skipped: '已跳过',
  passed: '通过',
  failed: '未通过',
};

/**
 * 证据报告视图（M4-M01 §8.7）：summary 在两态下都显示；报告正文与「复制报告」只在 reportState === 'enabled' 且
 * markdown !== null 时渲染（关闭态 DOM 中不存在正文与复制控件）；markdownTruncated →「报告过长，请在桌面查看」。
 * 复制经 platform.share.copy（ShareAdapter 另有同口径的双重闸）；文本原样，不改写、不补字。
 */
function EvidenceReport({ report }: { readonly report: EvidenceReportView }) {
  const platform = usePlatform();
  const { summary } = report;
  const open = report.reportState === 'enabled' && report.markdown !== null;
  const canCopy =
    open &&
    platform !== null &&
    platform.share.mode !== 'none' &&
    typeof globalThis.navigator?.clipboard?.writeText === 'function';
  const copy = async (): Promise<void> => {
    if (!platform) return;
    const outcome = await platform.share.copy({ reportState: report.reportState, text: report.markdown, title: null });
    if (outcome === 'copied') showToast('已复制证据报告');
    else if (outcome !== 'disabled') showToast('复制未完成，请稍后重试');
  };
  return (
    <div class="evidence-report" data-report-state={report.reportState}>
      <dl class="kv" aria-label="证据摘要">
        <dt>验证</dt>
        <dd class="mono">
          {summary.verifier.passed}/{summary.verifier.total}
        </dd>
        <dt>对抗测试</dt>
        <dd>
          {summary.adversarial
            ? `有效 ${formatNumber(summary.adversarial.valid)}，通过 ${formatNumber(summary.adversarial.passed)}`
            : '未运行'}
        </dd>
        <dt>决策记录</dt>
        <dd>{formatNumber(summary.ledger)} 条</dd>
        <dt>未结发现</dt>
        <dd>{formatNumber(summary.openFindings)} 项</dd>
        {summary.contractChanges !== null && (
          <>
            <dt>契约变更</dt>
            <dd>{formatNumber(summary.contractChanges)} 处</dd>
          </>
        )}
        <dt>变异测试</dt>
        <dd>{MUTATION_LABEL[summary.mutation] ?? summary.mutation}</dd>
        <dt>证据包</dt>
        <dd class="mono">{shortHex(report.bundleSha256)}</dd>
      </dl>
      {open && (
        <pre class="evidence-markdown" aria-label="证据报告">
          {report.markdown}
        </pre>
      )}
      {report.markdownTruncated && <p class="muted small">报告过长，请在桌面查看。</p>}
      {canCopy && (
        <button
          type="button"
          class="btn btn-secondary"
          onClick={() => {
            void copy();
          }}
        >
          复制报告
        </button>
      )}
    </div>
  );
}
