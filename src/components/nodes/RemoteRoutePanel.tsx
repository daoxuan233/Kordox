/**
 * 算力池 · 远端路由预览（V1.2 M0-F04：由旧的桥接路由面板重构为中立的 RemoteRoutePanel）。
 *
 * - 只读：按所选项目的远端项目 ID，经中立命令 remote_route_preview（{ transportId, req }）预览候选节点与选中原因；
 *   传输 ID 取所选节点（未选时取第一个远端节点）的 runner，不写死任何通道或节点。
 * - 节点下拉只列出远端节点（runner ≠ 本机），并附中立的传输方式标签（SSH / 局域网 / 扩展通道）。
 * - 没有远端节点 / 没有项目 / 项目未关联远端项目 ID 时给出一致的空态提示。
 * - 只经 src/ipc/client.ts 访问后端（G0）；失败以 ErrorCard 展示，不抛到渲染层。
 */

import { useState } from 'react';
import { Route } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { NodeStatus, RemoteRoutePreview } from '../../ipc/types';
import { transportKindLabel } from '../../state/nodes';
import { useWorkspaceStore } from '../../state/projects';
import { transportOf } from '../../state/remoteTransport';
import { Icon } from '../Icon';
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
      // 中立命令：传输 ID 取所选节点（未选时取第一个远端节点）的 runner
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
      <div className="np-preview-form" aria-busy={busy || undefined}>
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
            {nodes.map(({ id, runner }) => (
              <option key={id} value={id}>
                {id}（{transportKindLabel(runner)}）
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => void preview()}>
          <Icon icon={Route} size="xs" />
          {busy ? '正在预览…' : '预览路由'}
        </button>
      </div>
      {result && <RouteResult result={result} />}
      {error && <ErrorCard compact error={error} where="远端路由预览" />}
    </>
  );
}

export interface RemoteRoutePanelProps {
  /** 远端节点（runner ≠ 本机）；本机节点会被忽略。 */
  nodes: readonly NodeStatus[];
}

export function RemoteRoutePanel({ nodes }: RemoteRoutePanelProps) {
  const projects = useWorkspaceStore((state) => state.projects);
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId);
  const [chosenProjectId, setChosenProjectId] = useState<string | null>(null);
  const remoteNodes = nodes.filter((item) => item.runner !== 'local');
  const project =
    projects.find((item) => item.id === (chosenProjectId ?? activeProjectId)) ??
    projects.find((item) => item.remoteProjectId) ??
    projects[0];
  const remoteProjectId = project?.remoteProjectId ?? null;

  return (
    <section className="np-section np-remote-route" aria-label="远端路由预览" data-remote-nodes={remoteNodes.length}>
      <div className="np-section-head">
        <h3>
          <Icon icon={Route} size="xs" />
          远端路由预览 <span className="np-section-sub">只读</span>
        </h3>
      </div>
      {remoteNodes.length === 0 ? (
        <p className="np-empty">未配置任何远端节点：添加 SSH 或局域网设备后即可预览路由。</p>
      ) : project ? (
        <>
          <div className="np-preview-form">
            <label className="np-field">
              项目
              <select className="np-input" value={project.id} onChange={(e) => setChosenProjectId(e.target.value)}>
                {projects.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {remoteProjectId && <code className="np-chip">{remoteProjectId}</code>}
          </div>
          {remoteProjectId ? (
            <ProjectRoute key={`${project.id}:${remoteProjectId}`} projectId={remoteProjectId} nodes={remoteNodes} />
          ) : (
            <p className="np-empty">此项目尚未关联远端项目 ID。</p>
          )}
        </>
      ) : (
        <p className="np-empty">没有已登记的项目。</p>
      )}
    </section>
  );
}
