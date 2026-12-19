/**
 * NodesModal ·「设备状态」（算力池）页（FE-07 · CP §8.3 FE-07 · 定稿 §9.1 FE-07；V1.2 M0-F04 中立化）。
 *
 *   ┌ 安全策略状态条：当前预设 · 生效的放置规则条数 · 被规则禁止在本机运行的工具（调整入口在「安全策略」页）
 *   ├ 探测工具条：免费体检（cli_probe{live:false}，免确认）｜ 实测连通：仅本机 / 含远端设备
 *   │   └ LiveProbeConfirm（显式二次确认后才调用 cli_probe{live:true, executables}）
 *   ├ 最近一次探测：每条 CliProbeResult 的成功 / 失败、errorCode、detail、durationMs
 *   ├ 本机 CLI 执行器表（cli_status × executables）：路径 / 形态 / 版本 / 代理环境 / 已屏蔽 Key 变量名 / 运行中 / 最近探活
 *   │   被放置规则禁止或后端禁用的工具：锁标 +「已禁用」，不提供本机启用或 live 探针入口
 *   ├ 远端通道表（describeRemoteTransports）：只呈现中立的传输方式（SSH / 局域网 / 扩展通道）与节点在线数；
 *   │   没有任何远端通道时显示与节点列表一致的空态（F02 R2 N2）
 *   ├ 算力节点表（node_status：enabled / online（null →「未记录」）/ agents / providers / 运行中 / 明细）
 *   └ 远端路由预览（RemoteRoutePanel，只读）
 *
 * 数据只来自 state（cliStatus / aliases / policy / nodes store），组件不直接访问后端以外的任何来源（G0）。
 * 已屏蔽的 Key 变量只显示变量名，绝不显示值（后端也不会下发值）。
 *
 * IMG-01：已配置的远端通道全部不可用（未启用 / 未报告 / state = missing · error · unknown / 远端节点 0 在线）时，
 * 在通道表上方显示离线插画（宽 ≤ 240px）与文字说明；数据读取中不显示。
 */

import { Suspense, lazy, useId, useMemo, useRef, useState } from 'react';
import { Lock, RefreshCw, Server, ShieldCheck, Sparkles, Terminal, Zap } from 'lucide-react';
import { Icon } from '../Icon';
import { REMOTE_AUTH_RECOVERY, type AppError } from '../../ipc/errors';
import type { CliStatus, NodeStatus, PolicyPresetId } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import { useOnboardingStore } from '../../state/onboarding';
import { enabledMigratedRules, isPolicyLockReason, useLocalPlacementResolver, usePolicyStore } from '../../state/policy';
import { useUiStore } from '../../state/ui';
import {
  buildLocalExecutorRows,
  describeRemoteTransports,
  transportKindLabel,
  type ExecutorRow,
  type ExecutorTone,
  type RemoteTransportRow,
} from '../../state/nodes';
import {
  PROBE_MODE_LABEL,
  liveProbeTargets,
  lockedExecutables,
  useProbeStore,
  type LiveProbeScope,
  type ProbeMode,
  type ProbeRun,
} from '../../state/probe';
import { isPlacementOpen } from '../../state/preflight';
import { readSearchParam } from '../../state/url';
import { ErrorCard } from '../common/ErrorCard';
import { PlacementConfirmPanel } from '../composer/placementConfirmLazy';
import { Illustration } from '../common/Illustration';
import { LiveProbeConfirm } from './LiveProbeConfirm';
import { RemoteRoutePanel } from './RemoteRoutePanel';
import { DevSub, NameChips, Unrecorded, formatClock, formatDurationMs, formatProbeTime, useDeveloperMode } from './format';

/** 截图 / 走查用：`?nodesConfirm=local|remote` 打开模态时直接展开对应的二次确认面板（不会发起任何探测）。 */
export const NODES_CONFIRM_PARAM = 'nodesConfirm';

export function parseConfirmParam(raw: string | null | undefined): LiveProbeScope | null {
  const value = raw?.trim().toLowerCase();
  if (value === 'local') return 'local';
  if (value === 'remote') return 'remote';
  return null;
}

const BADGE_CLASS: Readonly<Record<ExecutorTone, string>> = {
  ok: 'ok',
  run: 'run',
  warn: 'warn',
  err: 'err',
  idle: '',
  lock: 'sig',
};

/* ───────────────────────── 安全策略状态条 ───────────────────────── */

const PRESET_SHORT: Readonly<Record<PolicyPresetId, string>> = {
  standard: '标准模式',
  strict: '严格隔离',
  custom: '自定义规则',
};

/**
 * 当前安全策略的摘要（只读）：预设、生效的放置规则条数、被规则禁止在本机运行的工具。
 * 调整入口在「安全策略」页（onOpenPolicy）。
 */
function PolicyStrip({ rows, onOpenPolicy }: { rows: readonly ExecutorRow[]; onOpenPolicy?: () => void }) {
  const profile = usePolicyStore((state) => state.profile);
  const policyStatus = usePolicyStore((state) => state.status);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const titleId = useId();
  const rules = profile?.rules.placementRules ?? snapshot?.policies.placementRules ?? null;
  const active = rules?.filter((rule) => rule.enabled) ?? [];
  const migrated = rules ? enabledMigratedRules(rules).length : 0;
  const denied = rows.filter((row) => row.enabled && row.policyLocked).map((row) => row.id);
  const open = rules !== null && denied.length === 0;
  const preset = profile ? PRESET_SHORT[profile.id] : null;

  return (
    <section
      className={`np-lock np-policy-strip${open ? ' is-open' : ''}`}
      aria-labelledby={titleId}
      data-policy-preset={profile?.id ?? 'unknown'}
      data-policy-rules={rules === null ? 'unknown' : String(active.length)}
      data-local-denied={denied.length > 0 ? denied.join(' ') : undefined}
    >
      <span className="np-lock-ico" aria-hidden="true">
        <Icon icon={open ? ShieldCheck : Lock} size="sm" />
      </span>
      <div className="np-lock-body">
        <div className="np-lock-row">
          <strong id={titleId}>安全策略：{preset ?? (policyStatus === 'error' ? '未读取' : '读取中…')}</strong>
          <span className={`pill-badge ${rules === null ? '' : active.length === 0 ? 'ok' : denied.length > 0 ? 'sig' : 'run'}`.trim()}>
            {rules === null ? '规则未就绪' : active.length === 0 ? '全部开放' : `${active.length} 条放置规则生效`}
          </span>
          {migrated > 0 && <span className="pill-badge warn np-policy-migrated">含 {migrated} 条迁移规则</span>}
        </div>
        <p className="np-lock-text">
          {rules === null
            ? '安全策略尚未就绪：本机工具暂以后端报告的状态为准。'
            : denied.length > 0
              ? `放置规则禁止在本机运行：${denied.join('、')}（不探测、不调用）。其余工具按规则顺序判定。`
              : active.length === 0
                ? '当前没有放置规则：已配置的工具都可以在本机与远端设备上运行。'
                : '当前放置规则没有禁止任何本机工具；规则按顺序匹配，第一条命中的规则生效。'}
        </p>
      </div>
      {onOpenPolicy && (
        <div className="np-lock-side">
          <button type="button" className="btn-subtle btn-sm" onClick={onOpenPolicy}>
            {active.length === 0 ? '添加放置规则' : '调整放置规则'}
          </button>
        </div>
      )}
    </section>
  );
}

/** V1.1：设备状态页顶部的初始化向导入口。 */
function SetupRow() {
  const openWizard = useOnboardingStore((state) => state.openWizard);
  return (
    <div className="np-setup-row">
      <span className="np-tool-note">第一次使用，或换了电脑、装了新工具？可以重新走一遍授权与检测。</span>
      <button
        type="button"
        className="btn-subtle btn-sm"
        onClick={() => {
          // 同一时间只保留一个模态：先关闭「设备与模型」，再打开初始化向导
          useUiStore.getState().closeModal();
          openWizard('manual');
        }}
      >
        <Icon icon={Sparkles} size="xs" />
        重新运行初始化向导
      </button>
    </div>
  );
}

/** V1.1：自定义 CLI 列表按需加载（独立 chunk，不计入入口 JS，FA-13）。 */
const CustomDriversPanel = lazy(() =>
  import('./CustomDriversPanel').then((mod) => ({ default: mod.CustomDriversPanel })),
);

/** V1.2：可选扩展插件（外部传输）状态按需加载（独立 chunk，不计入入口 JS，FA-13）；读取失败时不渲染任何内容。 */
const PluginsStatusPanel = lazy(() =>
  import('./PluginsStatusPanel').then((mod) => ({ default: mod.PluginsStatusPanel })),
);

/** V1.2：跨端算力设备 + 共享本机算力 + 添加设备向导按需加载（独立 chunk，FA-13）；读取失败时不渲染任何内容。 */
const ComputeDevicesPanel = lazy(() => import('./ComputeDevicesPanel'));

/* ───────────────────────── 探测工具条 / 二次确认 / 结果 ───────────────────────── */

function summarizeRun(run: ProbeRun): string {
  const ok = run.results.filter((result) => result.ok).length;
  const failed = run.results.length - ok;
  return `上次${PROBE_MODE_LABEL[run.mode]}：${formatClock(run.startedAt)} · ${run.results.length} 项（成功 ${ok} / 失败 ${failed}）· 往返 ${formatDurationMs(run.elapsedMs)}`;
}

function ProbeResults({ run }: { run: ProbeRun }) {
  const titleId = useId();
  return (
    <section className="np-section" aria-labelledby={titleId} data-probe-mode={run.mode}>
      <div className="np-section-head">
        <h3 id={titleId}>
          最近一次探测
          <span className="np-section-sub">
            {PROBE_MODE_LABEL[run.mode]} · {formatClock(run.startedAt)} · 往返 {formatDurationMs(run.elapsedMs)}
          </span>
        </h3>
        <span className={`pill-badge ${run.request.live ? 'warn' : 'ok'}`}>
          {run.request.live ? '实测 · 已消耗额度' : '免费 · 不消耗额度'}
        </span>
      </div>
      {run.results.length === 0 ? (
        <p className="np-empty">后端未返回任何探测结果。</p>
      ) : (
        <div className="table-wrap">
          <table className="clean-table np-table" aria-label="cli_probe 探测结果">
            <thead>
              <tr>
                <th scope="col">executable</th>
                <th scope="col">结果</th>
                <th scope="col">errorCode</th>
                <th scope="col">耗时</th>
                <th scope="col">版本 · 路径</th>
                <th scope="col">明细</th>
              </tr>
            </thead>
            <tbody>
              {run.results.map((result) => (
                <tr key={result.executable} data-probe={result.executable} data-ok={String(result.ok)}>
                  <th scope="row">
                    <code className="np-chip">{result.executable}</code>
                    {result.live && <span className="np-live-tag">live</span>}
                  </th>
                  <td>
                    <span className={`pill-badge ${result.ok ? 'ok' : 'err'}`}>{result.ok ? '成功' : '失败'}</span>
                  </td>
                  <td className="mono">{result.errorCode ?? '—'}</td>
                  <td className="mono">{formatDurationMs(result.durationMs)}</td>
                  <td>
                    <span className="np-path">
                      <Unrecorded value={result.version} />
                    </span>
                    {result.resolvedPath && (
                      <span className="np-path np-sub" title={result.resolvedPath}>
                        {result.resolvedPath}
                      </span>
                    )}
                  </td>
                  <td className="np-detail-cell">{result.detail ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

interface ProbeSectionProps {
  localTargets: string[];
  remoteTargets: string[];
  excluded: string[];
}

/** 放置确认挂起时探测按钮的说明（M02：重新探测不得覆盖待确认的挑战）。 */
export const PROBE_PLACEMENT_LOCK = '请先在确认区中确认或放弃';

/** 放置确认面板中的操作对象：探测范围 + 工具名（只列工具 ID，不含路径、参数或任何凭据）。 */
export function probePlacementTarget(mode: ProbeMode, executables: readonly string[]): string {
  const where = mode === 'live-remote' ? '本机与远端设备' : '本机';
  return executables.length > 0 ? `${where} · ${executables.join('、')}` : `${where}工具`;
}

function ProbeSection({ localTargets, remoteTargets, excluded }: ProbeSectionProps) {
  const running = useProbeStore((state) => state.running);
  const last = useProbeStore((state) => state.last);
  const error = useProbeStore((state) => state.error);
  const errorMode = useProbeStore((state) => state.errorMode);
  const probePassive = useProbeStore((state) => state.probePassive);
  const probeLive = useProbeStore((state) => state.probeLive);
  // M02：放置规则要求确认（挑战 / 已失效 / 携票在途）期间探测按钮一律占用，确认、放弃或作用域切换失效后自然解除
  const placement = useProbeStore((state) => state.placement);
  const placementOpen = isPlacementOpen(placement);
  const lockTitle = placementOpen ? PROBE_PLACEMENT_LOCK : undefined;
  const [confirm, setConfirm] = useState<LiveProbeScope | null>(() =>
    parseConfirmParam(readSearchParam(NODES_CONFIRM_PARAM)),
  );
  const triggers = useRef<Record<LiveProbeScope, HTMLButtonElement | null>>({ local: null, remote: null });
  const busy = running !== null || placementOpen;
  const remoteOnly = remoteTargets.filter((id) => !localTargets.includes(id));

  const runPassive = (): void => {
    if (busy) return;
    setConfirm(null);
    void probePassive();
  };

  const openConfirm = (scope: LiveProbeScope): void => {
    if (busy) return;
    setConfirm((current) => (current === scope ? null : scope));
  };

  const cancelConfirm = (): void => {
    const scope = confirm;
    setConfirm(null);
    if (scope) triggers.current[scope]?.focus();
  };

  /** 唯一的 live 调用入口：只在用户点击确认面板的「确认实测连通」后执行。 */
  const confirmLive = (): void => {
    if (confirm === null || busy) return;
    const scope = confirm;
    const targets = scope === 'local' ? localTargets : remoteTargets;
    setConfirm(null);
    triggers.current[scope]?.focus();
    void probeLive(scope, targets);
  };

  const statusText =
    running !== null
      ? `正在执行${PROBE_MODE_LABEL[running]}…`
      : placementOpen
        ? placement?.busy
          ? '已确认，正在按发起时的请求继续…'
          : '需要你确认后才能继续：请在下方确认区中确认或放弃。'
        : last
          ? summarizeRun(last)
          : '本次还没有体检：建议先用「免费体检」确认本机工具与远端设备的连接状态。';

  return (
    <>
      <div className="np-toolbar">
        <div className="np-tool-group">
          <button
            type="button"
            className="btn-subtle btn-sm"
            onClick={runPassive}
            aria-disabled={busy || undefined}
            disabled={placementOpen}
            title={lockTitle}
          >
            <Icon icon={RefreshCw} size="xs" />
            免费体检
          </button>
          <span className="np-tool-note">只检查工具与节点是否可用，不消耗额度，无需确认</span>
        </div>
        <div className="np-tool-group" role="group" aria-label="实测连通（消耗额度，需二次确认）">
          <span className="np-tool-label">
            <Icon icon={Zap} size="xs" />
            实测连通（消耗额度）
          </span>
          <button
            ref={(node) => {
              triggers.current.local = node;
            }}
            type="button"
            className="btn-subtle btn-sm"
            aria-haspopup="dialog"
            aria-expanded={confirm === 'local'}
            aria-disabled={busy || undefined}
            disabled={localTargets.length === 0 || placementOpen}
            title={lockTitle}
            onClick={() => openConfirm('local')}
          >
            仅本机（{localTargets.length > 0 ? localTargets.join(' / ') : '无可用 CLI'}）
          </button>
          <button
            ref={(node) => {
              triggers.current.remote = node;
            }}
            type="button"
            className="btn-subtle btn-sm np-btn-remote"
            aria-haspopup="dialog"
            aria-expanded={confirm === 'remote'}
            aria-disabled={busy || undefined}
            disabled={remoteOnly.length === 0 || placementOpen}
            title={lockTitle}
            onClick={() => openConfirm('remote')}
          >
            含远端设备（消耗远端额度）
          </button>
        </div>
      </div>

      {confirm !== null && (
        <LiveProbeConfirm
          scope={confirm}
          executables={confirm === 'local' ? localTargets : remoteTargets}
          excluded={excluded}
          busy={busy}
          onConfirm={confirmLive}
          onCancel={cancelConfirm}
        />
      )}

      {/* 放置规则确认（统一 ConfirmGate，懒加载）：确认后只用冻结的探测请求附服务端 confirm 重发 */}
      {placement && (
        <Suspense fallback={null}>
          <PlacementConfirmPanel
            state={placement}
            action={PROBE_MODE_LABEL[placement.mode]}
            target={probePlacementTarget(placement.mode, placement.executables)}
            liveBatch={placement.mode !== 'passive'}
          />
        </Suspense>
      )}

      <p className="np-status" role="status" aria-live="polite">
        {statusText}
      </p>

      {error && errorMode && (
        <ErrorCard
          error={error}
          where={`设备与模型 · ${PROBE_MODE_LABEL[errorMode]}`}
          compact
          // 实测连通失败不提供一键重试：再次实测必须重新经过二次确认
          onRetry={errorMode === 'passive' ? runPassive : undefined}
          retryMode="always"
          retryLabel="重新体检"
        />
      )}

      {last && <ProbeResults run={last} />}
    </>
  );
}

/* ───────────────────────── 本机 CLI 执行器表 ───────────────────────── */

function ProxyCell({ status, locked }: { status: CliStatus | null; locked: boolean }) {
  if (locked || status === null) return <span className="np-muted">—</span>;
  if (status.proxyEnv === 'present') return <span className="pill-badge ok">已配置</span>;
  if (status.proxyEnv === 'missing') return <span className="pill-badge err">缺失</span>;
  return <span className="np-muted">不适用</span>;
}

function ExecutorRowView({ row }: { row: ExecutorRow }) {
  const status = row.status;
  const developerMode = useDeveloperMode();
  const className = row.locked ? 'np-row-locked' : row.enabled ? undefined : 'np-row-muted';
  // 非开发者模式：策略锁定原因显示为「安全策略」（后端原文只在开发者模式中显示）
  const lockReason = !developerMode && isPolicyLockReason(row.lockReason) ? '安全策略' : row.lockReason;
  const stateLabel = row.locked && developerMode && row.lockReason ? `已禁用 · ${row.lockReason}` : row.stateLabel;
  return (
    <tr
      data-executable={row.id}
      data-locked={row.locked ? 'true' : undefined}
      data-policy-locked={row.policyLocked ? 'true' : undefined}
      className={className}
    >
      <th scope="row">
        <span className="np-exe">
          {row.locked ? (
            <Icon icon={Lock} size="xs" label={`${lockReason ?? '策略'} 锁定`} />
          ) : (
            <Icon icon={Terminal} size="xs" />
          )}
          <span>
            <span className="node-name">{row.id}</span>
            <span className="node-id">{row.display}</span>
          </span>
        </span>
      </th>
      {/* 状态列紧随执行器（FE-09 · FE-07/FE-08 FA-05 走查）：默认视口不横向滚动也能看到就绪 / 锁定状态 */}
      <td className="np-state-cell">
        {row.locked ? (
          <span className="pill-badge sig np-locked">
            <Icon icon={Lock} size="xs" />
            {stateLabel}
          </span>
        ) : (
          <span className={`pill-badge ${BADGE_CLASS[row.tone]}`}>{row.stateLabel}</span>
        )}
        {row.locked && (
          <span className="np-detail">
            {row.policyLocked
              ? '放置规则禁止在本机运行：可在「安全策略」中调整，或在规则允许的远端设备上运行。'
              : '本机已禁用：不探测、不调用，也不提供本机启用入口。'}
          </span>
        )}
        {!row.locked && status?.detail && <span className="np-detail">{status.detail}</span>}
      </td>
      <td>
        {row.locked ? (
          <span className="np-muted">不探测（{lockReason ?? '本机禁用'}）</span>
        ) : (
          <>
            {status?.resolvedPath ? (
              <span className="np-path" title={status.resolvedPath}>
                {status.resolvedPath}
              </span>
            ) : (
              <Unrecorded value={null} />
            )}
            {status?.programKind && <span className="np-kind">{status.programKind}</span>}
          </>
        )}
      </td>
      <td className="mono">{row.locked ? '—' : <Unrecorded value={status?.version} />}</td>
      <td>
        <ProxyCell status={status} locked={row.locked} />
      </td>
      <td>
        <NameChips names={status?.apiKeyEnvMasked ?? []} label={`${row.id} 已屏蔽的 Key 变量名`} />
      </td>
      <td className="mono">{status ? Math.max(0, status.runningSpans) : <Unrecorded value={null} />}</td>
      <td className="mono">{row.locked ? '—' : formatProbeTime(status?.lastProbeAt)}</td>
    </tr>
  );
}

interface ExecutorSectionProps {
  rows: ExecutorRow[];
  loaded: boolean;
  error: AppError | null;
  onRetry: () => void;
}

function ExecutorSection({ rows, loaded, error, onRetry }: ExecutorSectionProps) {
  const titleId = useId();
  return (
    <section className="np-section" aria-labelledby={titleId}>
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={Terminal} size="xs" />
          本机 CLI 执行器
          <DevSub>本机直连 · 命令行工具状态</DevSub>
        </h3>
      </div>
      {error && (
        <ErrorCard error={error} where="设备状态 · 本机工具" onRetry={onRetry} retryMode="always" compact />
      )}
      {rows.length === 0 ? (
        !error && <p className="np-empty">{loaded ? '未检测到任何本机 CLI 工具。' : '正在读取本机工具状态…'}</p>
      ) : (
        <div className="table-wrap">
          <table className="clean-table np-table np-exec" aria-label="本机 CLI 执行器">
            <thead>
              <tr>
                <th scope="col">执行器</th>
                <th scope="col">状态</th>
                <th scope="col">解析路径 · 形态</th>
                <th scope="col">版本</th>
                <th scope="col">代理环境</th>
                <th scope="col">已屏蔽 Key 变量（仅名称）</th>
                <th scope="col">运行中</th>
                <th scope="col">最近探活</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <ExecutorRowView key={row.id} row={row} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* ───────────────────────── 远端通道可用性（IMG-01） ───────────────────────── */

export type TransportAvailabilityKind =
  | 'loading'
  | 'available'
  | 'disabled'
  | 'unreported'
  | 'missing'
  | 'error'
  | 'unknown'
  | 'remote-offline';

export interface TransportAvailability {
  kind: TransportAvailabilityKind;
  /** 不可用时为 true。 */
  offline: boolean;
  /** 不可用原因（HTML 文案；插画本身不含文字）。 */
  reason: string | null;
}

/**
 * 单个远端通道是否可用（纯函数）。cli_status 与 node_status 都未读取时为 loading（不把「读取中」误报为离线）；
 * 未启用 / 通道状态 ∈ {missing, error, unknown} / 已启用的远端节点 0 在线 / 既无通道状态也无节点 均视为不可用。
 */
export function transportAvailability(
  row: RemoteTransportRow,
  cliLoaded: boolean,
  nodesLoaded: boolean,
): TransportAvailability {
  if (row.enabled === false) return { kind: 'disabled', offline: true, reason: '该远端通道未启用' };
  if (!cliLoaded && !nodesLoaded) return { kind: 'loading', offline: false, reason: null };
  const status = row.status;
  if (status !== null) {
    if (status.state === 'missing') {
      return { kind: 'missing', offline: true, reason: '未找到该通道的运行程序（state = missing）' };
    }
    if (status.state === 'error') return { kind: 'error', offline: true, reason: '通道自检未通过（state = error）' };
    if (status.state !== 'ready') {
      return { kind: 'unknown', offline: true, reason: '尚未检测（state = unknown）：可先点击「免费体检」' };
    }
  }
  if (nodesLoaded && row.nodesEnabled > 0 && row.nodesOnline === 0) {
    return { kind: 'remote-offline', offline: true, reason: `远端节点 0/${row.nodesEnabled} 在线` };
  }
  if (status === null && row.nodesEnabled === 0) {
    if (!cliLoaded || !nodesLoaded) return { kind: 'loading', offline: false, reason: null };
    return { kind: 'unreported', offline: true, reason: '尚未报告该通道的状态，也没有已启用的远端节点' };
  }
  return { kind: 'available', offline: false, reason: null };
}

function TransportsOffline({ reasons }: { reasons: readonly string[] }) {
  return (
    <div className="np-remote-offline np-transport-offline" data-transport-offline="true">
      <span className="np-remote-illus" data-illustration="remote-offline">
        <Illustration scene="remote-offline" />
      </span>
      <div className="np-remote-offline-text">
        <strong>远端通道暂不可用</strong>
        {reasons.map((reason) => (
          <p key={reason}>{reason}</p>
        ))}
        <p className="np-note">
          需要远端设备的步骤暂时无法派发；已登记的隔离引用会保留、不会被误删，可在开发者模式的「隔离引用」中盘点。
        </p>
      </div>
    </div>
  );
}

/* ───────────────────────── 远端通道 + 节点表 ───────────────────────── */

const TRANSPORT_BADGE: Readonly<Record<RemoteTransportRow['tone'], string>> = {
  ok: 'ok',
  run: 'run',
  warn: 'warn',
  err: 'err',
  idle: '',
};

function onlineState(node: NodeStatus): { tone: string; label: string } {
  if (node.online === true) return { tone: 'ok', label: '在线' };
  if (node.online === false) return { tone: 'err', label: '离线' };
  return { tone: 'idle', label: '未记录' };
}

function TransportTable({ rows, cliLoaded, nodesLoaded }: { rows: RemoteTransportRow[]; cliLoaded: boolean; nodesLoaded: boolean }) {
  const developerMode = useDeveloperMode();
  return (
    <div className="table-wrap">
      <table className="clean-table np-table np-transports" aria-label="远端通道">
        <thead>
          <tr>
            <th scope="col">传输方式</th>
            <th scope="col">状态</th>
            <th scope="col">远端节点</th>
            <th scope="col">运行中</th>
            <th scope="col">版本</th>
            <th scope="col">最近探活</th>
            <th scope="col">明细</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const availability = transportAvailability(row, cliLoaded, nodesLoaded);
            return (
              <tr
                key={row.id}
                data-transport={row.id}
                data-transport-kind={row.kind}
                data-availability={availability.kind}
                className={row.enabled === false ? 'np-row-muted' : undefined}
              >
                <th scope="row">
                  <span className="np-exe">
                    <Icon icon={Server} size="xs" />
                    <span>
                      <span className="node-name">{row.kind}</span>
                      {row.display !== row.id && <span className="node-id">{row.display}</span>}
                      {developerMode && <span className="node-id mono">{row.id}</span>}
                    </span>
                  </span>
                </th>
                <td className="np-state-cell">
                  <span className={`pill-badge ${TRANSPORT_BADGE[row.tone]}`.trim()}>{row.stateLabel}</span>
                  {availability.offline && availability.reason && <span className="np-detail">{availability.reason}</span>}
                </td>
                <td>
                  {row.nodesEnabled === 0 && row.nodes.length === 0
                    ? <span className="np-muted">无</span>
                    : `${row.nodesOnline}/${row.nodesEnabled} 在线`}
                </td>
                <td className="mono">{row.runningSpans}</td>
                <td className="mono">
                  <Unrecorded value={row.version} />
                </td>
                <td className="mono">{formatProbeTime(row.lastProbeAt)}</td>
                <td className="np-detail-cell">
                  {row.detail ?? '—'}
                  {developerMode && row.resolvedPath && (
                    <span className="np-path np-sub" title={row.resolvedPath}>
                      {row.resolvedPath}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function NodeTable({ nodes }: { nodes: NodeStatus[] }) {
  const developerMode = useDeveloperMode();
  return (
    <div className="table-wrap">
      <table className="clean-table np-table" aria-label="算力节点列表">
        <thead>
          <tr>
            <th scope="col">节点</th>
            <th scope="col">传输方式</th>
            <th scope="col">启用</th>
            <th scope="col">在线</th>
            <th scope="col">Agents</th>
            <th scope="col">Providers</th>
            <th scope="col">运行中</th>
            <th scope="col">并发上限</th>
            <th scope="col">最近探活</th>
            <th scope="col">明细</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => {
            const online = onlineState(node);
            return (
              <tr key={node.id} data-node={node.id} data-runner={node.runner}>
                <th scope="row">
                  <span className="node-name">{node.display}</span>
                  <span className="node-id">{node.id}</span>
                </th>
                <td>
                  {transportKindLabel(node.runner)}
                  {developerMode && node.runner !== 'local' && <span className="node-id mono">{node.runner}</span>}
                </td>
                <td>
                  <span className={`pill-badge ${node.enabled ? 'ok' : ''}`}>{node.enabled ? '已启用' : '未启用'}</span>
                </td>
                <td>
                  <span className="node-state">
                    <span className={`dot ${online.tone}`} aria-hidden="true" />
                    {online.label}
                  </span>
                </td>
                <td>
                  <NameChips names={node.agents} tone="plain" label={`${node.id} agents`} />
                </td>
                <td>
                  <NameChips names={node.providers} tone="plain" label={`${node.id} providers`} />
                </td>
                <td className="mono">{Math.max(0, node.runningSpans)}</td>
                <td className="mono">
                  <Unrecorded value={node.maxConcurrent} />
                </td>
                <td className="mono">{formatProbeTime(node.lastProbeAt)}</td>
                <td className="np-detail-cell">{node.detail ?? '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

interface TransportSectionProps {
  transports: RemoteTransportRow[];
  /** 配置（别名快照）与节点状态是否都还没读到：显示读取中而不是空态。 */
  pending: boolean;
  cliLoaded: boolean;
  nodes: NodeStatus[] | null;
  nodesError: AppError | null;
  onRetry: () => void;
}

function TransportSection({ transports, pending, cliLoaded, nodes, nodesError, onRetry }: TransportSectionProps) {
  const titleId = useId();
  const nodesTitleId = useId();
  const nodesLoaded = nodes !== null;
  const states = transports.map((row) => transportAvailability(row, cliLoaded, nodesLoaded));
  const allOffline = states.length > 0 && states.every((state) => state.offline);
  const reasons = [...new Set(states.flatMap((state) => (state.reason ? [state.reason] : [])))];

  return (
    <>
      <section className="np-section" aria-labelledby={titleId} data-transports={transports.length}>
        <div className="np-section-head">
          <h3 id={titleId}>
            <Icon icon={Server} size="xs" />
            远端通道
            <DevSub>本机 / SSH / 局域网 / 扩展通道 · 传输状态</DevSub>
          </h3>
        </div>
        {transports.length === 0 ? (
          <p className="np-empty" data-empty="transports">
            {pending ? '正在读取远端通道…' : '未配置任何远端通道'}
          </p>
        ) : (
          <>
            {allOffline && <TransportsOffline reasons={reasons} />}
            <TransportTable rows={transports} cliLoaded={cliLoaded} nodesLoaded={nodesLoaded} />
          </>
        )}
      </section>

      <section className="np-section" aria-labelledby={nodesTitleId}>
        <div className="np-section-head">
          <h3 id={nodesTitleId}>
            算力节点
            <DevSub>设备在线状态 · 未知显示「未记录」</DevSub>
          </h3>
        </div>
        {nodesError && (
          <ErrorCard error={nodesError} where="设备状态 · 算力节点" onRetry={onRetry} retryMode="always" compact />
        )}
        {nodes === null ? (
          !nodesError && <p className="np-empty">正在读取设备状态…</p>
        ) : nodes.length === 0 ? (
          <p className="np-empty" data-empty="nodes">未配置任何算力节点</p>
        ) : (
          <NodeTable nodes={nodes} />
        )}
      </section>
    </>
  );
}

/* ───────────────────────── 页面 ───────────────────────── */

export interface ComputePoolTabProps {
  /** V1.1：切换到「安全策略」页（由 NodesModal 提供）。 */
  onOpenPolicy?: () => void;
}

export function ComputePoolTab({ onOpenPolicy }: ComputePoolTabProps = {}) {
  const cli = useCliStatusStore((state) => state.cli);
  const cliError = useCliStatusStore((state) => state.cliError);
  const nodes = useCliStatusStore((state) => state.nodes);
  const nodesError = useCliStatusStore((state) => state.nodesError);
  const loadCli = useCliStatusStore((state) => state.load);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const lastProbe = useProbeStore((state) => state.last);
  const probeError = useProbeStore((state) => state.error);
  const authFailed = probeError?.is('REMOTE_AUTH_FAILED') || nodesError?.is('REMOTE_AUTH_FAILED')
    || nodes?.some((node) => node.detail === 'REMOTE_AUTH_FAILED')
    || lastProbe?.results.some((result) => result.errorCode === 'REMOTE_AUTH_FAILED');
  const executables = snapshot?.executables ?? null;
  const runners = snapshot?.runners ?? null;
  // 本机工具是否可用由安全策略的放置规则逐个判定（策略未就绪时只看后端报告的状态）
  const access = useLocalPlacementResolver();

  // M1-F01 R1 m3：节点上报的 runner 同样视为远端通道（与设备列表 / 远端通道行同一口径），不进入本机执行器与本机实测
  const rows = useMemo(
    () => buildLocalExecutorRows(cli, executables, access, runners, nodes),
    [cli, executables, access, runners, nodes],
  );
  const transports = useMemo(() => describeRemoteTransports(cli, runners, nodes), [cli, runners, nodes]);
  const remoteNodes = useMemo(() => (nodes ?? []).filter((node) => node.runner !== 'local'), [nodes]);
  const localTargets = useMemo(
    () => liveProbeTargets('local', cli, executables, runners, access, nodes),
    [cli, executables, runners, access, nodes],
  );
  const remoteTargets = useMemo(
    () => liveProbeTargets('remote', cli, executables, runners, access, nodes),
    [cli, executables, runners, access, nodes],
  );
  const excluded = useMemo(
    () => lockedExecutables(cli, executables, access, runners, nodes),
    [cli, executables, access, runners, nodes],
  );
  const retry = (): void => {
    void loadCli({ force: true });
  };

  return (
    <div className="np-pool">
      <PolicyStrip rows={rows} onOpenPolicy={onOpenPolicy} />
      <SetupRow />
      <p className="np-note">
        同厂商自动回落（routing.fallback.auto）：<Unrecorded value={snapshot?.remoteFallbackAuto} />。
        自动回落只在同厂商的模型之间进行，不会跨厂商，也不会改走被放置规则禁止的设备。
      </p>
      {authFailed && (
        <p className="remedy-note is-boxed" role="alert">
          <strong>REMOTE_AUTH_FAILED · 远端通道鉴权失败（401 / 403）</strong>：{REMOTE_AUTH_RECOVERY}
        </p>
      )}
      <ProbeSection localTargets={localTargets} remoteTargets={remoteTargets} excluded={excluded} />
      <ExecutorSection rows={rows} loaded={cli !== null} error={cli === null ? cliError : null} onRetry={retry} />
      <Suspense
        fallback={
          <p className="np-status" data-drivers-state="chunk">
            正在加载自定义 CLI…
          </p>
        }
      >
        <CustomDriversPanel />
      </Suspense>
      <Suspense fallback={null}>
        <ComputeDevicesPanel />
      </Suspense>
      <Suspense fallback={null}>
        <PluginsStatusPanel />
      </Suspense>
      <TransportSection
        transports={transports}
        pending={runners === null && nodes === null}
        cliLoaded={cli !== null}
        nodes={nodes}
        nodesError={nodes === null ? nodesError : null}
        onRetry={retry}
      />
      <RemoteRoutePanel nodes={remoteNodes} />
    </div>
  );
}
