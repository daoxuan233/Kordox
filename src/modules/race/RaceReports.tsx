/**
 * race · 战绩与周汇总（「竞速」页签内）。
 *
 * - 战绩：race_report_get({ runId })。reportState 为 'disabled'（技术报告关闭）时只展示结论（结果 / 胜出席位），
 *   DOM 中没有任何复制 / 导出入口，也不挂右键菜单或快捷键处理；为 'enabled' 时展示完整战绩，并在服务端给出
 *   分享文本时提供「复制战绩 / 导出 .md」。
 * - 周汇总：race_weekly_get({ projectId })，只读展示（无复制 / 导出）。
 * - 不展示任何推广徽标或品牌标识。
 */

import { useCallback, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ipc } from '../../ipc/client';
import type { RaceReportDto, RaceReportGetResult, RaceWeeklyDto } from '../../ipc/types';
import { digestPreview } from '../../components/common/confirmationCopy';
import { errorText, formatTime, percentText } from './raceShared';

const OUTCOME_LABEL: Readonly<Record<RaceReportDto['outcome'], string>> = {
  winner: '已决出胜者',
  inconclusive: '未分胜负',
  stopped: '已停止',
};

const GATE_LABEL: Readonly<Record<string, string>> = {
  passed: '通过',
  pass: '通过',
  failed: '未通过',
  fail: '未通过',
  skipped: '未执行',
};

type Seat = RaceReportDto['seats'][number];

function gateLabel(gate: string): string {
  return Object.hasOwn(GATE_LABEL, gate) ? GATE_LABEL[gate] : '其他';
}

function num(value: number | null, unit = ''): string {
  return value === null ? '—' : `${value.toLocaleString('zh-CN')}${unit}`;
}

function winnerSeat(report: RaceReportDto): Seat | null {
  return report.seats.find((seat) => seat.won) ?? null;
}

function fileStem(runId: string): string {
  return runId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'race';
}

export function RaceReports({ projectId, requestedRunId }: { projectId: string; requestedRunId: string | null }) {
  const titleId = useId();
  const inputId = useId();
  const [runId, setRunId] = useState(requestedRunId ?? '');
  const [result, setResult] = useState<RaceReportGetResult | null>(null);
  const generation = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchReport = useCallback(async (target: string): Promise<void> => {
    const mine = ++generation.current;
    setResult(null);
    const id = target.trim();
    if (!id) {
      setLoading(false);
      setError('请填写要查看的运行编号。');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await ipc.raceReportGet({ runId: id });
      if (mine === generation.current) setResult(next);
    } catch (reason) {
      if (mine === generation.current) setError(errorText(reason));
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, []);

  // 由手动发起 / 触发记录跳转而来时自动读取
  useLayoutEffect(() => {
    setRunId(requestedRunId ?? '');
    if (requestedRunId) void fetchReport(requestedRunId);
    else {
      setResult(null);
      setLoading(false);
      setError(null);
    }
    return () => { ++generation.current; };
  }, [projectId, requestedRunId, fetchReport]);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void fetchReport(runId);
  };

  return (
    <>
      <section className="np-section rc-report" aria-labelledby={titleId} data-testid="race-report" data-report-state={result?.reportState}>
        <div className="np-section-head">
          <h3 id={titleId}>竞速战绩</h3>
        </div>
        <form className="rc-report-query" onSubmit={submit} aria-label="查询竞速战绩">
          <label className="rc-field" htmlFor={inputId}>
            <span>运行编号</span>
          </label>
          <input
            id={inputId}
            value={runId}
            onChange={(event) => {
              ++generation.current;
              setRunId(event.target.value);
              setResult(null);
              setLoading(false);
              setError(null);
            }}
          />
          <button type="submit" className="btn-subtle btn-sm" disabled={loading}>
            {loading ? '正在读取…' : '查看战绩'}
          </button>
        </form>
        {error && (
          <p className="remedy-note tone-warn" role="alert">
            {error}
          </p>
        )}
        {result &&
          (result.report === null ? (
            <p className="np-empty">该运行暂无战绩（竞速尚未结束或不是竞速运行）。</p>
          ) : result.reportState === 'enabled' ? (
            <FullReport report={result.report} shareText={result.shareText} />
          ) : (
            <BriefReport report={result.report} />
          ))}
      </section>
      <RaceWeekly projectId={projectId} />
    </>
  );
}

/** 技术报告关闭：只给结论，没有任何复制 / 导出入口。 */
function BriefReport({ report }: { report: RaceReportDto }) {
  const winner = winnerSeat(report);
  return (
    <div className="rc-report-body" data-testid="race-report-brief">
      <p>
        {report.date} · {OUTCOME_LABEL[report.outcome] ?? '结果未识别'}
        {winner && ` · 胜出席位 ${winner.seatId}（${winner.family}）`}
      </p>
      <p className="np-hint">技术报告未开启，这里只展示结论；可在设置中开启「证据技术报告」查看完整战绩。</p>
    </div>
  );
}

function FullReport({ report, shareText }: { report: RaceReportDto; shareText: string | null }) {
  const [note, setNote] = useState<string | null>(null);
  const winner = winnerSeat(report);

  const copy = async (): Promise<void> => {
    if (!shareText) return;
    try {
      if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(shareText);
      setNote('已复制战绩。');
    } catch {
      setNote('复制失败，请手动选择文本复制。');
    }
  };

  const exportFile = (): void => {
    if (!shareText) return;
    if (typeof URL.createObjectURL !== 'function') {
      setNote('当前环境不支持导出文件。');
      return;
    }
    const url = URL.createObjectURL(new Blob([shareText], { type: 'text/markdown;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `race-${fileStem(report.winner?.entryId ?? report.date)}.md`;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
    setNote('已导出 .md 文件。');
  };

  return (
    <div className="rc-report-body" data-testid="race-report-full">
      <p>
        {report.date} · {OUTCOME_LABEL[report.outcome] ?? '结果未识别'}
        {winner && ` · 胜出席位 ${winner.seatId}（${winner.family}）`}
        {!report.windowEnded && ' · 时间窗未结束'}
      </p>
      {report.window && (
        <p className="np-hint">
          来自定时竞速 <code>{report.window.scheduleId}</code> 的时间窗 {report.window.windowKey}（结束于 {formatTime(report.window.windowEndMs)}）
        </p>
      )}
      <div className="rc-table-wrap">
        <table className="rc-table" aria-label="各席位战绩">
          <thead>
            <tr>
              <th scope="col">席位</th>
              <th scope="col">模型系列</th>
              <th scope="col">服务商</th>
              <th scope="col">验证</th>
              <th scope="col">得分</th>
              <th scope="col">有效对抗测试</th>
              <th scope="col">改动行数</th>
              <th scope="col">令牌</th>
              <th scope="col">用时</th>
              <th scope="col">名次</th>
            </tr>
          </thead>
          <tbody>
            {report.seats.map((seat) => (
              <tr key={seat.seatId} data-won={seat.won ? 'true' : undefined}>
                <td>
                  {seat.seatId}
                  {seat.won && '（胜出）'}
                </td>
                <td>
                  {seat.family}
                  {seat.effort && ` · ${seat.effort}`}
                </td>
                <td>{seat.provider}</td>
                <td>{gateLabel(seat.gate)}</td>
                <td>{seat.scorePermille === null ? '—' : percentText(seat.scorePermille)}</td>
                <td>{num(seat.validOpponentTests)}</td>
                <td>{num(seat.diffLines)}</td>
                <td>{num(seat.costTokens)}</td>
                <td>{seat.durationMs === null ? '—' : `${Math.round(seat.durationMs / 1000)} 秒`}</td>
                <td>{num(seat.rank)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="rc-meta">
        测试：有效 {report.tests.valid} · 不稳定 {report.tests.flaky} · 无效 {report.tests.invalid}
        {report.evidence && (
          <>
            {' '}
            · 证据包 <code title={report.evidence.bundleSha256}>{digestPreview(report.evidence.bundleSha256)}</code>
          </>
        )}
      </p>
      {report.adversarialInsufficient && <p className="np-hint">对抗测试样本不足，结论仅供参考。</p>}
      {report.truncated && <p className="np-hint">战绩内容较多，这里只展示前一部分。</p>}
      {shareText && (
        <>
          <div className="rc-actions">
            <button type="button" className="btn-subtle btn-sm" onClick={() => void copy()}>
              复制战绩
            </button>
            <button type="button" className="btn-subtle btn-sm" onClick={exportFile}>
              导出 .md
            </button>
          </div>
          {note && (
            <p className="np-status" role="status">
              {note}
            </p>
          )}
        </>
      )}
    </div>
  );
}

function RaceWeekly({ projectId }: { projectId: string }) {
  const titleId = useId();
  const [weekly, setWeekly] = useState<RaceWeeklyDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useLayoutEffect(() => {
    let current = true;
    setWeekly(null);
    setLoading(true);
    setError(null);
    ipc.raceWeeklyGet({ projectId }).then(
      (next) => {
        if (!current) return;
        setWeekly(next);
        setLoading(false);
      },
      (reason: unknown) => {
        if (!current) return;
        setError(errorText(reason));
        setLoading(false);
      },
    );
    return () => { current = false; };
  }, [projectId]);

  return (
    <section className="np-section rc-weekly" aria-labelledby={titleId} data-testid="race-weekly">
      <div className="np-section-head">
        <h3 id={titleId}>近 7 天汇总</h3>
      </div>
      {loading && !weekly && (
        <p className="np-status" role="status">
          正在读取汇总…
        </p>
      )}
      {error && (
        <p className="remedy-note tone-warn" role="alert">
          {error}
        </p>
      )}
      {weekly && (
        <>
          <p className="rc-meta">
            {formatTime(weekly.from)} 至 {formatTime(weekly.to)} · 共 {weekly.races} 场竞速
          </p>
          {weekly.families.length === 0 ? (
            <p className="np-empty">这段时间没有可统计的竞速。</p>
          ) : (
            <div className="rc-table-wrap">
              <table className="rc-table" aria-label="各模型系列战绩">
                <thead>
                  <tr>
                    <th scope="col">模型系列</th>
                    <th scope="col">胜</th>
                    <th scope="col">平</th>
                    <th scope="col">负</th>
                    <th scope="col">验证未通过</th>
                  </tr>
                </thead>
                <tbody>
                  {weekly.families.map((family) => (
                    <tr key={family.family}>
                      <td>{family.family}</td>
                      <td>{family.wins}</td>
                      <td>{family.ties}</td>
                      <td>{family.losses}</td>
                      <td>{family.gateFails}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {weekly.suggestions.length > 0 && (
            <ul className="m4-change-list" aria-label="路由参考">
              {weekly.suggestions.map((suggestion) => (
                <li key={`${suggestion.prefix}-${suggestion.family}`}>
                  <code>{suggestion.prefix || '全部路径'}</code> 范围内，{suggestion.family} 胜率下限 {percentText(suggestion.lowerBoundPermille)}
                  （有效样本 {suggestion.samples}）
                </li>
              ))}
            </ul>
          )}
          <p className="np-hint">汇总只用于参考；路由建议会在运行中执行节点的属性侧栏里由你决定是否采用。</p>
        </>
      )}
    </section>
  );
}
