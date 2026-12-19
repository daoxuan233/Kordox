// 赛马战绩（#/race?run=<runId>，M4-M01 §8.4；与 M8Evidence 同目录的新屏）：
// - 数据只来自 race.report.get { runId }（runId 取 hash 的 run 参数，缺省取收件箱所选事项）；report = null →「暂无赛马数据」；
//   -32601（桌面端尚无该方法）→「桌面端版本过旧，暂不支持赛马战绩」（特性探测，不重试）；
// - 战绩卡容器 4:5（.race-card，aspect-ratio: 4 / 5）、宽度适配屏宽、卡内无任何品牌标识；
// - 「复制摘要」与「分享」只在 reportState === 'enabled' 且 shareText !== null 且平台具备对应能力时渲染（关闭态 DOM 中不存在
//   任何复制 / 分享控件），点按后原样交给 platform.share.copy / share({reportState, text: shareText, title: null})——
//   ShareAdapter 自身另有同口径的双重闸（D-05，关闭态零外发）；
// - 路由建议只读：手机端不提供任何「采用」入口（M-10），也没有任何设置写路径。

import { liveIssueText, runLiveQuery, useLiveMode, useLiveQuery, useSelectedItem } from '../../app/live-ui';
import { routeStore } from '../../app/router';
import { useStore } from '../../app/store';
import { showToast } from '../../app/ui-state';
import type { RaceOutcome } from '../../ccp/bindings/RaceOutcome';
import type { RaceReportGetResult } from '../../ccp/bindings/RaceReportGetResult';
import type { RaceReportView } from '../../ccp/bindings/RaceReportView';
import type { KordoxPlatform, ShareOutcome } from '../../platform/types';
import { useEffect } from '../../ui/runtime';
import { formatClock, formatNumber, shortHex } from '../ui/labels';
import { isMethodMissing, NoSelection, outdatedDesktopText, usePlatform } from '../ui/LiveBits';
import { Screen } from '../ui/Screen';

const RACE_KEY = 'race.report';

const OUTCOME_LABEL: Readonly<Record<RaceOutcome, string>> = {
  winner: '已决出胜者',
  inconclusive: '未决出胜者',
  stopped: '已停止',
};

const SHARE_TEXT: Readonly<Partial<Record<ShareOutcome, string>>> = {
  copied: '已复制战绩摘要',
  shared: '已打开系统分享',
  unavailable: '本机暂不支持该操作',
  failed: '操作未完成，请稍后重试',
};

interface RaceData {
  readonly runId: string;
  /** null = 桌面端尚无 race.report.get（-32601）。 */
  readonly result: RaceReportGetResult | null;
}

/** hash 的 run 参数（parseHash 只取路由段，参数由本屏自行解析）。 */
function runFromHash(): string | null {
  const query = (globalThis.location?.hash ?? '').split('?')[1];
  const run = query ? new URLSearchParams(query).get('run') : null;
  return run ? run : null;
}

export function M11Race() {
  return useLiveMode() ? <LiveRace /> : <DemoRace />;
}

function DemoRace() {
  return (
    <Screen id="race" back="inbox">
      <section class="card" aria-label="赛马战绩">
        <p class="muted">连接电脑后，从收件箱中带赛马战绩的运行进入查看。</p>
      </section>
    </Screen>
  );
}

function LiveRace() {
  // 路由状态随 hashchange 更新：run 参数变化时本屏随之重渲染并重新读取。
  useStore(routeStore, (state) => state);
  const selected = useSelectedItem();
  const runId = runFromHash() ?? selected?.card.runId ?? null;
  return (
    <Screen id="race" back="inbox">
      {runId ? <RaceReport key={runId} runId={runId} /> : <NoSelection what="赛马运行" />}
    </Screen>
  );
}

function RaceReport({ runId }: { readonly runId: string }) {
  const query = useLiveQuery<RaceData>(RACE_KEY);
  const platform = usePlatform();

  useEffect(() => {
    void runLiveQuery(RACE_KEY, async (runtime) => {
      try {
        return { runId, result: await runtime.call('race.report.get', { runId }) };
      } catch (error) {
        if (isMethodMissing(error)) return { runId, result: null };
        throw error;
      }
    });
  }, [runId]);

  if (query.status === 'error') {
    return (
      <p class="hint risk" role="alert">
        {query.message}
      </p>
    );
  }
  if (query.status !== 'ready' || query.data.runId !== runId) {
    return (
      <p class="muted" role="status">
        正在读取赛马战绩…
      </p>
    );
  }
  const { result } = query.data;
  if (result === null) {
    return (
      <p class="desk-note" role="note">
        {outdatedDesktopText('赛马战绩')}
      </p>
    );
  }
  return (
    <>
      {result.report === null ? (
        <section class="card" aria-label="赛马战绩">
          <p class="muted" role="status">
            暂无赛马数据
          </p>
        </section>
      ) : (
        <RaceCard report={result.report} />
      )}
      <ShareActions result={result} platform={platform} />
    </>
  );
}

function RaceCard({ report }: { readonly report: RaceReportView }) {
  const { tests } = report;
  return (
    <article class="race-card" aria-label="赛马战绩卡" data-outcome={report.outcome}>
      <header class="row">
        <h2 class="card-title">{OUTCOME_LABEL[report.outcome] ?? report.outcome}</h2>
        <span class="muted small">{report.date}</span>
      </header>
      {report.window && (
        <p class="muted small">
          排程窗口 {report.window.windowKey}（{report.windowEnded ? '已结束' : `至 ${formatClock(report.window.windowEndMs)}`}）
        </p>
      )}
      <table class="seat-table">
        <thead>
          <tr>
            <th scope="col">席位</th>
            <th scope="col">得分</th>
            <th scope="col">名次</th>
          </tr>
        </thead>
        <tbody>
          {report.seats.map((seat) => (
            <tr key={seat.seatId} data-seat={seat.seatId} class={seat.won ? 'pass' : undefined}>
              <td>
                <span class="mono">{seat.family}</span>
                {seat.effort && <span class="muted small"> · {seat.effort}</span>}
                <span class="muted small"> · {seat.gate}</span>
              </td>
              <td class="mono">{seat.scorePermille === null ? '—' : `${(seat.scorePermille / 10).toFixed(1)}%`}</td>
              <td class="mono">
                {seat.rank === null ? '—' : seat.rank}
                {seat.won && ' · 胜'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl class="kv">
        <dt>对抗测试</dt>
        <dd>
          有效 {formatNumber(tests.valid)} · 不稳定 {formatNumber(tests.flaky)} · 无效 {formatNumber(tests.invalid)}
        </dd>
        {report.evidence && (
          <>
            <dt>证据包</dt>
            <dd class="mono">{shortHex(report.evidence.bundleSha256)}</dd>
          </>
        )}
      </dl>
      {report.adversarialInsufficient && <p class="muted small">有效对抗测试不足，本轮结论仅供参考。</p>}
      {report.truncated && <p class="muted small">战绩过长，完整内容请在桌面查看。</p>}
    </article>
  );
}

/** 复制 / 分享：双重闸（reportState === 'enabled' 且 shareText !== null）之外，按平台能力决定是否渲染各控件。 */
function ShareActions({ result, platform }: { readonly result: RaceReportGetResult; readonly platform: KordoxPlatform | null }) {
  if (result.reportState !== 'enabled' || result.shareText === null || !platform) return null;
  const mode = platform.share.mode;
  const canShare = mode === 'web-share' || mode === 'native-sheet';
  const canCopy = mode !== 'none' && typeof globalThis.navigator?.clipboard?.writeText === 'function';
  if (!canShare && !canCopy) return null;
  const request = { reportState: result.reportState, text: result.shareText, title: null };
  const run = async (action: 'copy' | 'share'): Promise<void> => {
    try {
      const outcome = await (action === 'copy' ? platform.share.copy(request) : platform.share.share(request));
      const message = SHARE_TEXT[outcome];
      if (message) showToast(message);
    } catch (error) {
      showToast(liveIssueText(error));
    }
  };
  return (
    <section class="card actions" aria-label="战绩分享">
      {canCopy && (
        <button
          type="button"
          class="btn btn-secondary"
          onClick={() => {
            void run('copy');
          }}
        >
          复制摘要
        </button>
      )}
      {canShare && (
        <button
          type="button"
          class="btn btn-ghost"
          onClick={() => {
            void run('share');
          }}
        >
          分享
        </button>
      )}
    </section>
  );
}
