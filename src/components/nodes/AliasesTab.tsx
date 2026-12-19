/**
 * NodesModal ·「模型映射」页（FE-07 · CP §8.3 FE-07 · 定稿 §7）。
 *
 *   ┌ 热加载元数据：schemaVersion / revision / 源文件 sourcePath / sourceSha256 / loadedAt / 最近重载 +「立即重载（aliases_reload）」
 *   ├ 全局策略与上限：放置规则（只读）、envStrip（只列模式 / 变量名）、limits
 *   ├ 校验问题 issues：规则号（如 V-19）· 级别 · JSON 路径 · 信息（error = 整体拒绝、保留上一版快照）
 *   ├ 角色 × 别名 × effort 矩阵：默认路由（别名 · effort @ 节点（传输方式））、各档 cliModel 与 verified
 *   │   等级（live / listed / pending）、verifiedAt、verifiedVia；缺档显示「不支持」（不降级）
 *   └ 指令预览（AliasesPreview · aliases_preview）
 *
 * 应用永不回写配置文件（§7.7）：本页只读，唯一的写入类动作是请求后端重新加载。
 */

import { useId, useMemo } from 'react';
import { FileJson, Lock, RotateCw, ShieldCheck } from 'lucide-react';
import { Icon } from '../Icon';
import type { AliasIssue, AliasSnapshot } from '../../ipc/types';
import {
  buildRoleMatrix,
  hasBlockingIssue,
  useAliasesStore,
  type EffortCell,
  type ReloadOutcome,
  type RoleMatrix,
} from '../../state/aliases';
import { transportKindLabel } from '../../state/nodes';
import { ErrorCard } from '../common/ErrorCard';
import { AliasesPreview } from './AliasesPreview';
import { DevSub, NameChips, Unrecorded, formatClock, formatProbeTime, useDeveloperMode } from './format';

function reloadText(outcome: ReloadOutcome | null): string {
  if (outcome === null) return '本次会话尚未重载（文件变更会自动热加载）';
  const source = outcome.source === 'command' ? '手动重载' : '热加载事件';
  return outcome.ok
    ? `${formatClock(outcome.at)} · ${source} · 通过 · revision ${outcome.revision} · ${outcome.issues.length} 条提示`
    : `${formatClock(outcome.at)} · ${source} · 被拒绝（含 error 级问题）· 已保留上一版快照 revision ${outcome.revision}`;
}

/* ───────────────────────── 元数据 ───────────────────────── */

function MetaSection({ snapshot }: { snapshot: AliasSnapshot }) {
  const titleId = useId();
  const reloading = useAliasesStore((state) => state.reloading);
  const reloadError = useAliasesStore((state) => state.reloadError);
  const lastReload = useAliasesStore((state) => state.lastReload);
  const reload = useAliasesStore((state) => state.reload);
  const developerMode = useDeveloperMode();
  const { policies, limits } = snapshot;
  const activeRules = (policies.placementRules ?? []).filter((rule) => rule.enabled).length;

  return (
    <section className="np-section" aria-labelledby={titleId}>
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={FileJson} size="xs" />
          配置信息
          <span className="np-section-sub">配置文件修改后自动生效，应用只读取、不会改写</span>
        </h3>
        <button
          type="button"
          className="btn-subtle btn-sm"
          aria-disabled={reloading || undefined}
          title="立即重新读取模型映射配置"
          onClick={() => {
            if (!reloading) void reload();
          }}
        >
          <Icon icon={RotateCw} size="xs" />
          {reloading ? '正在重新加载…' : '重新加载配置'}
        </button>
      </div>
      <dl className="np-kv-grid" aria-label="别名快照元数据">
        {developerMode && (
          <div className="np-kv">
            <dt>schemaVersion</dt>
            <dd className="mono">{snapshot.schemaVersion}</dd>
          </div>
        )}
        <div className="np-kv">
          <dt>revision</dt>
          <dd className="mono" data-field="revision">
            {snapshot.revision}
          </dd>
        </div>
        <div className="np-kv">
          <dt>加载时间 loadedAt</dt>
          <dd className="mono">{formatProbeTime(snapshot.loadedAt)}</dd>
        </div>
        <div className="np-kv">
          <dt>放置规则</dt>
          <dd data-field="placement-rules">
            <span className={`pill-badge ${activeRules === 0 ? 'ok' : 'sig'}`}>
              <Icon icon={activeRules === 0 ? ShieldCheck : Lock} size="xs" />
              {activeRules === 0 ? '全部开放 · 策略只读' : `${activeRules} 条生效 · 策略只读`}
            </span>
          </dd>
        </div>
        <div className="np-kv wide">
          <dt>同厂商自动回落</dt>
          <dd>
            <Unrecorded value={snapshot.remoteFallbackAuto} />
            <span className="np-muted"> · 只在同厂商的模型之间回落</span>
          </dd>
        </div>
        {developerMode && (
          <>
            <div className="np-kv wide">
              <dt>源文件路径</dt>
              <dd className="mono">{snapshot.sourcePath}</dd>
            </div>
            <div className="np-kv wide">
              <dt>配置校验码 (SHA-256)</dt>
              <dd className="mono np-hash">{snapshot.sourceSha256}</dd>
            </div>
            <div className="np-kv wide">
              <dt>环境变量过滤（内置下限 · 配置可追加）</dt>
              <dd>
                <NameChips
                  names={[...policies.envStripPatterns, ...policies.envStripNames]}
                  label="环境变量过滤模式与变量名"
                />
              </dd>
            </div>
            <div className="np-kv wide">
              <dt>运行上限</dt>
              <dd className="mono">
                单轮上限 {limits.maxPromptBytes} B · 超时 {limits.defaultTimeoutSec} s · 携带轮次{' '}
                {limits.historyMaxTurns} · 上文上限 {limits.historyMaxBytes} B
              </dd>
            </div>
          </>
        )}
      </dl>
      {!developerMode && (
        <p className="np-note" data-dev-hidden="aliases-meta">
          源文件路径、校验值、环境变量过滤与上限等底层字段已收起，可在开发者模式中查看。
        </p>
      )}
      <p className="np-status" role="status" aria-live="polite">
        最近重载：{reloadText(lastReload)}
      </p>
      {reloadError && <ErrorCard error={reloadError} where="模型映射 · aliases_reload" compact />}
    </section>
  );
}

/* ───────────────────────── 校验问题 ───────────────────────── */

function IssuesSection({ issues }: { issues: AliasIssue[] }) {
  const titleId = useId();
  const blocking = hasBlockingIssue(issues);
  return (
    <section className="np-section" aria-labelledby={titleId}>
      <div className="np-section-head">
        <h3 id={titleId}>
          校验问题
          <span className="np-count">{issues.length}</span>
          <DevSub>配置校验规则明细</DevSub>
        </h3>
      </div>
      {issues.length === 0 ? (
        <p className="np-empty">无校验问题</p>
      ) : (
        <div className="table-wrap">
          <table className="clean-table np-table" aria-label="校验问题列表">
            <thead>
              <tr>
                <th scope="col">规则</th>
                <th scope="col">级别</th>
                <th scope="col">JSON 路径</th>
                <th scope="col">信息</th>
              </tr>
            </thead>
            <tbody>
              {issues.map((issue, index) => (
                <tr key={`${issue.rule}-${issue.path}-${index}`} data-rule={issue.rule} data-level={issue.level}>
                  <th scope="row" className="mono">
                    {issue.rule}
                  </th>
                  <td>
                    <span className={`pill-badge ${issue.level === 'error' ? 'err' : 'warn'}`}>{issue.level}</span>
                  </td>
                  <td className="mono">{issue.path}</td>
                  <td className="np-detail-cell">{issue.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {blocking && (
        <p className="np-note np-note-err">
          存在 error 级问题：最近一次加载被整体拒绝，解析器与界面仍使用上一版快照（revision 不变）。
        </p>
      )}
    </section>
  );
}

/* ───────────────────────── 角色 × 别名 × effort ───────────────────────── */

function EffortCellView({ cell }: { cell: EffortCell }) {
  if (!cell.supported) return <span className="np-muted">不支持</span>;
  const evidence = [cell.verifiedVia, cell.verifiedAt].filter((part): part is string => Boolean(part));
  return (
    <span className="np-cell">
      <code className="np-model">{cell.cliModel ?? '未记录'}</code>
      <span className={`np-vf vf-${cell.verified ?? 'pending'}`}>{cell.verified ?? 'pending'}</span>
      {evidence.length > 0 && <span className="np-vf-meta">{evidence.join(' · ')}</span>}
    </span>
  );
}

function RoleMatrixBlock({ matrix }: { matrix: RoleMatrix }) {
  const { role, route } = matrix;
  return (
    <div className="np-role" data-role={role.id}>
      <div className="np-role-head">
        <strong>{role.display}</strong>
        <code className="np-chip">{role.id}</code>
        <span className="np-route">
          默认路由 <code data-field="route">{route.label}</code>
        </span>
        {route.remote && route.runner && (
          <span className="pill-badge sig" data-transport={route.runner}>
            远端 · {transportKindLabel(route.runner)}
          </span>
        )}
        {!role.available && <span className="pill-badge warn">{role.unavailableReason ?? '不可用'}</span>}
        <span className="np-role-meta">
          providers {role.providers.join(' / ')} · nodes {role.nodes.join(' / ')}
        </span>
      </div>
      <div className="table-wrap">
        <table className="clean-table np-table np-matrix" aria-label={`${role.id} · 别名 × effort`}>
          <thead>
            <tr>
              <th scope="col">别名</th>
              {matrix.efforts.map((effort) => (
                <th scope="col" key={effort}>
                  {effort}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.rows.map((row) => (
              <tr
                key={row.id}
                data-alias={row.id}
                className={row.alias && !row.alias.enabled ? 'is-disabled' : undefined}
              >
                <th scope="row">
                  <span className="np-alias-name">
                    {row.id}
                    {row.isDefault && <span className="np-default">默认</span>}
                    {row.alias && !row.alias.enabled && <span className="pill-badge">已禁用</span>}
                  </span>
                  <span className="node-id">
                    {row.alias
                      ? `${row.alias.display} · ${row.alias.executable}${row.remoteOnly ? ' · 仅经远端节点' : ''}`
                      : '快照中缺少该别名'}
                  </span>
                </th>
                {row.cells.map((cell) => (
                  <td key={cell.effort}>
                    <EffortCellView cell={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function MatrixSection({ snapshot }: { snapshot: AliasSnapshot }) {
  const titleId = useId();
  const matrix = useMemo(() => buildRoleMatrix(snapshot), [snapshot]);
  return (
    <section className="np-section" aria-labelledby={titleId}>
      <div className="np-section-head">
        <h3 id={titleId}>
          角色 × 别名 × Effort
          <span className="np-section-sub">
            verified：live（真实调用成功）/ listed（仅出现在模型列表）/ pending（未证实，不可选）；缺档不降级
          </span>
        </h3>
      </div>
      {matrix.map((item) => (
        <RoleMatrixBlock key={item.role.id} matrix={item} />
      ))}
    </section>
  );
}

/* ───────────────────────── 页面 ───────────────────────── */

/** 底层指令预览（aliases_preview）：只在开发者模式下显示（模型映射页与开发者面板共用）。 */
export function AliasesPreviewSection({ snapshot }: { snapshot: AliasSnapshot }) {
  const previewTitleId = useId();
  return (
    <section className="np-section" aria-labelledby={previewTitleId}>
      <div className="np-section-head">
        <h3 id={previewTitleId}>
          指令预览
          <span className="np-section-sub">与运行时同一解析器，只预览不执行</span>
        </h3>
      </div>
      <AliasesPreview snapshot={snapshot} />
    </section>
  );
}

function AliasesContent({ snapshot }: { snapshot: AliasSnapshot }) {
  const developerMode = useDeveloperMode();
  return (
    <div className="np-aliases">
      <MetaSection snapshot={snapshot} />
      <IssuesSection issues={snapshot.issues} />
      <MatrixSection snapshot={snapshot} />
      {developerMode && <AliasesPreviewSection snapshot={snapshot} />}
    </div>
  );
}

export function AliasesTab() {
  const status = useAliasesStore((state) => state.status);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const error = useAliasesStore((state) => state.error);
  const load = useAliasesStore((state) => state.load);

  if (snapshot === null) {
    if (status === 'error' && error) {
      return (
        <ErrorCard
          error={error}
          where="模型映射 · aliases_snapshot"
          onRetry={() => void load({ force: true })}
          retryMode="always"
          compact
        />
      );
    }
    return <p className="np-empty">正在读取别名快照（aliases_snapshot）…</p>;
  }
  return <AliasesContent snapshot={snapshot} />;
}
