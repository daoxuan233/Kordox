/**
 * trace 检查面板（React.lazy 独立懒块）：数据只来自 `trace_inspect(projectId, runId)`（后端已过落盘闸与卫生自检），
 * 前端不经文件系统直接读取本地 trace 目录。只显示已脱敏头部与事件列表（seq / kind / schemaVersion），不显示载荷。
 */

import { useEffect, useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import { eventKindLabel, isKnownEventKind } from './timelineFormat';
import { TRACE_EVENTS_SHOWN, parseTrace, type TraceInspection } from './traceModel';
import './runInsights.css';

type LoadState = { phase: 'loading' } | { phase: 'ready'; trace: TraceInspection } | { phase: 'error'; error: AppError };

export interface TraceInspectPanelProps {
  projectId: string;
  runId: string;
}

export default function TraceInspectPanel({ projectId, runId }: TraceInspectPanelProps) {
  const [state, setState] = useState<LoadState>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ phase: 'loading' });
    Promise.resolve()
      .then(() => ipc.traceInspect(projectId, runId))
      .then(
        (text) => {
          if (live) setState({ phase: 'ready', trace: parseTrace(typeof text === 'string' ? text : '') });
        },
        (error: unknown) => {
          if (live) setState({ phase: 'error', error: toAppError(error) });
        },
      );
    return () => {
      live = false;
    };
  }, [projectId, runId, attempt]);

  if (state.phase === 'loading') {
    return (
      <p className="ri-muted" role="status">
        正在读取本地 trace…
      </p>
    );
  }
  if (state.phase === 'error') {
    if (state.error.is('NOT_FOUND')) {
      return (
        <p className="ri-muted" data-testid="ri-trace-missing">
          该运行没有可检查的本地 trace：录制未开启、运行尚未结束，或记录未通过本地落盘检查。
        </p>
      );
    }
    return (
      <div className="ri-actions" role="alert" data-testid="ri-trace-error">
        <span className="ri-err">读取 trace 失败（{state.error.code}）。</span>
        <button type="button" className="btn-subtle btn-sm" onClick={() => setAttempt((value) => value + 1)}>
          重新读取
        </button>
      </div>
    );
  }

  const { trace } = state;
  const { header } = trace;
  return (
    <div className="ri-trace" data-testid="ri-trace">
      {header ? (
        <dl className="ri-facts" aria-label="trace 头部（已脱敏）">
          <div>
            <dt>格式 / 脱敏版本</dt>
            <dd className="ri-mono">
              {header.format} · 第 {header.redaction} 版{header.synthetic ? ' · 合成数据' : ''}
            </dd>
          </div>
          <div>
            <dt>模板</dt>
            <dd>
              <span className="ri-mono">{header.template.id}</span>
              {header.template.builtin ? '（内置）' : '（自定义）'}
              <span className="ri-mono ri-muted" title={header.template.sha256}>
                {' '}
                SHA-256 {header.template.sha256.slice(0, 12)}…
              </span>
            </dd>
          </div>
          <div>
            <dt>引擎</dt>
            <dd className="ri-mono">{header.engine}</dd>
          </div>
          <div>
            <dt>驱动</dt>
            <dd className="ri-mono">
              {header.drivers.length > 0 ? header.drivers.map((driver) => `${driver.id}@${driver.version}`).join('、') : '未记录'}
            </dd>
          </div>
          <div>
            <dt>模型别名</dt>
            <dd className="ri-mono">{header.modelAliases.length > 0 ? header.modelAliases.join('、') : '未记录'}</dd>
          </div>
        </dl>
      ) : (
        <p className="ri-warn" data-testid="ri-trace-header-invalid">
          trace 头部格式无法识别，已不显示头部字段。
        </p>
      )}
      <div className="ri-scroll">
        <table className="ri-table" aria-label="trace 事件列表">
          <thead>
            <tr>
              <th scope="col">序号</th>
              <th scope="col">事件</th>
              <th scope="col">版本</th>
            </tr>
          </thead>
          <tbody>
            {trace.events.map((event, index) => (
              <tr key={`${index}:${event.seq}`} data-known={isKnownEventKind(event.kind) ? 'true' : 'false'}>
                <td className="ri-num">#{event.seq}</td>
                <td>{eventKindLabel(event.kind)}</td>
                <td className="ri-num">v{event.schemaVersion}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="ri-muted">
        共 {trace.eventCount} 条事件
        {trace.eventCount > TRACE_EVENTS_SHOWN && `（仅显示前 ${TRACE_EVENTS_SHOWN} 条）`}
        {trace.otherRows > 0 && `；另有 ${trace.otherRows} 条非事件记录，不在此显示内容`}
        {trace.invalidRows > 0 && `；${trace.invalidRows} 行无法解析，已跳过`}。
      </p>
    </div>
  );
}
