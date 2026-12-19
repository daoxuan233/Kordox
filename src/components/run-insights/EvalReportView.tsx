/**
 * 本地 Eval 报告视图（React.lazy 独立懒块）：数据只来自 `eval_report_read`（本机评测工具生成的可读摘要 JSON），
 * 不依赖持续集成上传的产物，也不经文件系统直接读取对照输出。A / B 两侧并列，并给出 B − A 差值。
 */

import { useEffect, useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { EvalReportView as EvalReport } from '../../ipc/types';
import { evalNotes, evalRows, isEvalReport } from './evalModel';
import './runInsights.css';

type LoadState =
  | { phase: 'loading' }
  | { phase: 'ready'; report: EvalReport }
  | { phase: 'invalid' }
  | { phase: 'error'; error: AppError };

export default function EvalReportView() {
  const [state, setState] = useState<LoadState>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ phase: 'loading' });
    Promise.resolve()
      .then(() => ipc.evalReportRead({}))
      .then(
        (report: unknown) => {
          if (live) setState(isEvalReport(report) ? { phase: 'ready', report } : { phase: 'invalid' });
        },
        (error: unknown) => {
          if (live) setState({ phase: 'error', error: toAppError(error) });
        },
      );
    return () => {
      live = false;
    };
  }, [attempt]);

  if (state.phase === 'loading') {
    return (
      <p className="ri-muted" role="status">
        正在读取本地 Eval 报告…
      </p>
    );
  }
  if (state.phase === 'invalid') {
    return (
      <p className="ri-warn" data-testid="ri-eval-invalid">
        报告格式无法识别，已不显示指标。
      </p>
    );
  }
  if (state.phase === 'error') {
    if (state.error.is('NOT_FOUND')) {
      return (
        <p className="ri-muted" data-testid="ri-eval-missing">
          还没有本地 Eval 报告：在本机运行评测对照并生成摘要后再查看。
        </p>
      );
    }
    return (
      <div className="ri-actions" role="alert" data-testid="ri-eval-error">
        <span className="ri-err">读取 Eval 报告失败（{state.error.code}）。</span>
        <button type="button" className="btn-subtle btn-sm" onClick={() => setAttempt((value) => value + 1)}>
          重新读取
        </button>
      </div>
    );
  }

  const { report } = state;
  const rows = evalRows(report);
  const notesA = evalNotes(report.a);
  const notesB = report.b ? evalNotes(report.b) : [];
  return (
    <div className="ri-eval" data-testid="ri-eval">
      <p className="ri-muted">
        报告 <span className="ri-mono">{report.reportId}</span>
        {report.comparisonSetVersion ? ` · 对照集 ${report.comparisonSetVersion}` : ' · 对照集版本未记录'}
        {report.b ? '' : ' · 仅有 A 侧结果（无对照）'}
      </p>
      <table className="ri-table" aria-label="Eval 指标对照">
        <thead>
          <tr>
            <th scope="col">指标</th>
            <th scope="col">A</th>
            {report.b && <th scope="col">B</th>}
            {report.b && <th scope="col">B − A</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-metric={row.key}>
              <th scope="row">{row.label}</th>
              <td className="ri-num">{row.a}</td>
              {report.b && <td className="ri-num">{row.b}</td>}
              {report.b && <td className="ri-num">{row.delta ?? '不可比'}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      {(notesA.length > 0 || notesB.length > 0) && (
        <ul className="ri-list ri-warn" aria-label="指标说明">
          {notesA.map((note) => (
            <li key={`a-${note}`}>A：{note}</li>
          ))}
          {notesB.map((note) => (
            <li key={`b-${note}`}>B：{note}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
