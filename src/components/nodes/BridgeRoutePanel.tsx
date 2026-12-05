import { useState } from 'react';
import { Route } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { NodeStatus, RemoteRoutePreview } from '../../ipc/types';
import { useWorkspaceStore } from '../../state/projects';
import { transportOf } from '../../state/remoteTransport';
import { Icon } from '../Icon';
import { BridgeConfirmation } from '../common/BridgeConfirmation';
import { ErrorCard } from '../common/ErrorCard';
import { Unrecorded } from './format';

function RouteResult({ result }: { result: RemoteRoutePreview }) {
  return (
    <>
      <p className="np-note" role="status">
        选中节点：
        <Unrecorded value={result.selectedNodeId} /> · Agent：
        <Unrecorded value={result.selectedAgent} />
        {' · '}原因：
        <Unrecorded value={result.reason} />
      </p>
      {result.candidates.length === 0 ? (
        <p className="np-empty">没有候选节点。</p>
      ) : (
        <div className="table-wrap">
          <table className="clean-table np-table" aria-label="路由候选节点">
            <thead>
              <tr>
                <th scope="col">节点</th>
                <th scope="col">Agent</th>
                <th scope="col">资格</th>
                <th scope="col">原因</th>
                <th scope="col">活跃会话 / 有效上限</th>
              </tr>
            </thead>
            <tbody>
              {result.candidates.map((candidate, index) => (
                <tr key={`${candidate.nodeId}:${candidate.agent}:${index}`}>
                  <th scope="row">{candidate.nodeId}</th>
                  <td>
                    <Unrecorded value={candidate.agent} />
                  </td>
                  <td>{candidate.eligible ? '可选' : '不可选'}</td>
                  <td className="np-detail-cell">{candidate.reasons.join(' · ') || '—'}</td>
                  <td>
                    <Unrecorded value={candidate.activeSessions} /> /{' '}
                    <Unrecorded value={candidate.effectiveMaxSessions} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function LegacySyncPause({ projectId, transportId }: { projectId: string; transportId: string }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<AppError | null>(null);

  async function pause() {
    if (!armed || busy) return;
    setBusy(true);
    try {
      await ipc.remoteLegacySyncPause({ transportId, req: { projectId, confirmed: true } });
      setDone(true);
    } catch (reason) {
      setError(toAppError(reason));
    } finally {
      setArmed(false);
      setBusy(false);
    }
  }

  return (
    <div className="np-tool-group">
      {armed ? (
        <BridgeConfirmation
          action="暂停旧同步"
          target={projectId}
          impact="此项目的旧同步将停止，不会取消远端任务或更改项目工作区。"
          busy={busy}
          onCancel={() => setArmed(false)}
          onConfirm={pause}
        />
      ) : done ? (
        <p className="np-note" role="status">
          已暂停项目 <code>{projectId}</code> 的旧同步。
        </p>
      ) : (
        <button
          type="button"
          className="btn-subtle btn-sm"
          onClick={() => {
            setError(null);
            setArmed(true);
          }}
        >
          暂停旧同步
        </button>
      )}
      {error && <ErrorCard compact error={error} where="暂停旧同步" />}
    </div>
  );
}

function ProjectRoute({ projectId, nodes }: { projectId: string; nodes: readonly NodeStatus[] }) {
  const [agent, setAgent] = useState('');
  const [node, setNode] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RemoteRoutePreview | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const agents = [...new Set(nodes.flatMap((item) => item.agents))];
  const selectedAgent = agents.includes(agent) ? agent : '';
  const selectedNode = nodes.some((item) => item.id === node) ? node : '';

  async function preview() {
    setBusy(true);
    setResult(null);
    setError(null);
    try {
      // V1.2：中立命令；传输 ID 取所选节点（未选时取第一个远端节点）的 runner
      const owner = nodes.find((item) => item.id === selectedNode) ?? nodes[0];
      setResult(
        await ipc.remoteRoutePreview({
          transportId: transportOf(owner?.runner),
          req: {
            projectId,
            ...(selectedAgent ? { agent: selectedAgent } : {}),
            ...(selectedNode ? { node: selectedNode } : {}),
          },
        }),
      );
    } catch (reason) {
      setError(toAppError(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="np-preview-form">
        <label className="np-field">
          Agent
          <select
            className="np-input"
            value={selectedAgent}
            disabled={busy}
            onChange={(e) => {
              setAgent(e.target.value);
              setResult(null);
              setError(null);
            }}
          >
            <option value="">自动</option>
            {agents.map((id) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        </label>
        <label className="np-field">
          远端节点
          <select
            className="np-input"
            value={selectedNode}
            disabled={busy}
            onChange={(e) => {
              setNode(e.target.value);
              setResult(null);
              setError(null);
            }}
          >
            <option value="">自动</option>
            {nodes.map(({ id }) => (
              <option key={id}>{id}</option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={busy}
          onClick={() => void preview()}
        >
          <Icon icon={Route} size="xs" />
          {busy ? '正在预览…' : '预览路由'}
        </button>
      </div>
      {result && <RouteResult result={result} />}
      {error && <ErrorCard compact error={error} where="远端路由预览" />}
    </>
  );
}

export function BridgeRoutePanel({ nodes }: { nodes: readonly NodeStatus[] }) {
  const projects = useWorkspaceStore((state) => state.projects);
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId);
  const [chosenProjectId, setChosenProjectId] = useState<string | null>(null);
  const project =
    projects.find((item) => item.id === (chosenProjectId ?? activeProjectId)) ??
    projects.find((item) => item.bridgeProjectId) ??
    projects[0];
  const transportId = transportOf(nodes.find((item) => item.runner !== 'local')?.runner);

  return (
    <>
      <section className="np-section" aria-label="远端路由预览">
        <div className="np-section-head">
          <h3>
            <Icon icon={Route} size="xs" />
            远端路由预览 <span className="np-section-sub">只读</span>
          </h3>
        </div>
        {project ? (
          <>
            <div className="np-preview-form">
              <label className="np-field">
                项目
                <select
                  className="np-input"
                  value={project.id}
                  onChange={(e) => setChosenProjectId(e.target.value)}
                >
                  {projects.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {project.bridgeProjectId && (
                <code className="np-chip">{project.bridgeProjectId}</code>
              )}
            </div>
            {project.bridgeProjectId ? (
              <ProjectRoute
                key={project.id + ':' + project.bridgeProjectId}
                projectId={project.bridgeProjectId}
                nodes={nodes}
              />
            ) : (
              <p className="np-empty">此项目尚未关联远端项目 ID。</p>
            )}
          </>
        ) : (
          <p className="np-empty">没有已登记的项目。</p>
        )}
      </section>
      {project?.bridgeProjectId && (
        <section className="np-section" aria-label="远端旧同步">
          <div className="np-section-head">
            <h3>
              旧同步 <code className="np-chip">{project.bridgeProjectId}</code>
            </h3>
          </div>
          <LegacySyncPause
            key={project.id + ':' + project.bridgeProjectId}
            projectId={project.bridgeProjectId}
            transportId={transportId}
          />
        </section>
      )}
    </>
  );
}
