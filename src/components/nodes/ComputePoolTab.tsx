/**
 * NodesModal ·「算力池」页（FE-07 · CP §8.3 FE-07 · 定稿 §9.1 FE-07）。
 *
 *   ┌ U-01 锁状态条：policies.allowLocalAnthropic（只读开关）+「本机 Claude 已禁用」说明
 *   ├ 探测工具条：一键复检（免费 · cli_probe{live:false}，免确认）｜ Live 真实探活：仅本机 / 含远端 mac-bridge
 *   │   └ LiveProbeConfirm（显式二次确认后才调用 cli_probe{live:true, executables}）
 *   ├ 最近一次探测：每条 CliProbeResult 的成功 / 失败、errorCode、detail、durationMs
 *   ├ 本机 CLI 执行器表（cli_status × executables）：路径 / 形态 / 版本 / 代理环境 / 已屏蔽 Key 变量名 / 运行中 / 最近探活
 *   │   本机 claude 行：锁标 +「已禁用 · U-01」，不提供任何启用或本机 live 探针入口
 *   └ mac-bridge 传输行 + 算力节点表（node_status：enabled / online（null →「未记录」）/ agents / providers / 运行中 / 明细）
 *
 * 数据只来自 state（cliStatus / aliases / nodes store），组件不直接访问后端以外的任何来源（G0）。
 * 已屏蔽的 Key 变量只显示变量名，绝不显示值（后端也不会下发值）。
 *
 * M2-FE-06 · IMG-01：mac-bridge 不可用（runner 未启用 / cli_status 未报告 / state = missing · error · unknown /
 * 远端节点 0 在线）时，在传输行上方显示 `bridge-offline` 插画（宽 ≤ 240px）与文字说明；数据读取中不显示。
 */

import { Suspense, lazy, useId, useMemo, useRef, useState } from 'react';
import { Lock, RefreshCw, Server, ShieldCheck, Sparkles, Terminal, Zap } from 'lucide-react';
import { Icon } from '../Icon';
import { BRIDGE_AUTH_RECOVERY, type AppError } from '../../ipc/errors';
import type { CliStatus, NodeStatus, PolicyPresetId } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import { useOnboardingStore } from '../../state/onboarding';
import { effectiveAllowLocalAnthropic, isPolicyLockReason, usePolicyStore } from '../../state/policy';
import { useUiStore } from '../../state/ui';
import {
  PROBE_MODE_LABEL,
  buildExecutorRows,
  describeBridge,
  liveProbeTargets,
  lockedExecutables,
  useProbeStore,
  type BridgeTransport,
  type ExecutorRow,
  type ExecutorTone,
  type LiveProbeScope,
  type ProbeRun,
} from '../../state/nodes';
import { readSearchParam } from '../../state/url';
import { ErrorCard } from '../common/ErrorCard';
import { Illustration } from '../common/Illustration';
import { BridgeRoutePanel } from './BridgeRoutePanel';
import { LiveProbeConfirm } from './LiveProbeConfirm';
import { DevSub, NameChips, Unrecorded, formatClock, formatDurationMs, formatProbeTime } from './format';

/** 截图 / 走查用：`?nodesConfirm=local|remote` 打开模态时直接展开对应的二次确认面板（不会发起任何探测）。 */
export const NODES_CONFIRM_PARAM = 'nodesConfirm';

export function parseConfirmParam(raw: string | null | undefined): LiveProbeScope | null {
  const value = raw?.trim().toLowerCase();
  if (value === 'local') return 'local';
  if (value === 'remote' || value === 'mac-bridge') return 'remote';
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

/* ───────────────────────── 安全策略状态条（V1.1：替代 V1.0 的只读锁定条） ───────────────────────── */

const PRESET_SHORT: Readonly<Record<PolicyPresetId, string>> = {
  standard: '标准模式',
  strict: '严格隔离',
  custom: '自定义规则',
};

/**
 * 本机 Claude 是否可用由安全策略决定：策略未就绪或不允许时显示禁用态与说明；允许时显示已开放。
 * 开关只展示当前状态，调整入口在「安全策略」页（onOpenPolicy）。
 */
function PolicyStrip({ onOpenPolicy }: { onOpenPolicy?: () => void }) {
  const snapshot = useAliasesStore((state) => state.snapshot);
  const aliasesStatus = useAliasesStore((state) => state.status);
  const profile = usePolicyStore((state) => state.profile);
  const policyStatus = usePolicyStore((state) => state.status);
  const titleId = useId();
  const allow = effectiveAllowLocalAnthropic(profile, snapshot);
  const failed = aliasesStatus === 'error' && policyStatus === 'error';
  const valueText = allow === null ? (failed ? '未读取' : '读取中…') : String(allow);
  const preset = profile ? PRESET_SHORT[profile.id] : null;

  return (
    <section
      className={`np-lock${allow === true ? ' is-open' : ''}`}
      aria-labelledby={titleId}
      data-allow-local-anthropic={allow === null ? 'unknown' : String(allow)}
      data-policy-preset={profile?.id ?? 'unknown'}
    >
      <span className="np-lock-ico" aria-hidden="true">
        <Icon icon={allow === true ? ShieldCheck : Lock} size="sm" />
      </span>
      <div className="np-lock-body">
        <div className="np-lock-row">
          <strong id={titleId}>本机 Claude：{allow === null ? valueText : allow ? '允许' : '已禁用'}</strong>
          <span className={`pill-badge ${allow === true ? 'ok' : 'sig'}`}>
            {allow === true ? `已开放 · ${preset ?? '安全策略'}` : preset ? `策略锁定 · ${preset}` : '策略锁定'}
          </span>
        </div>
        <p className="np-lock-text">
          {allow === true
            ? '当前安全策略允许本机已登录的 Claude Code 参与体检、实测连通、调试直连与编排。'
            : '当前策略已禁用本机 Claude（不探测、不调用）；Claude 只经远端 Mac 节点运行。'}
        </p>
        {allow === null && <p className="np-lock-note">安全策略尚未就绪：暂按禁止本机 Claude 处理。</p>}
      </div>
      <div className="np-lock-side">
        <label className="np-switch-wrap">
          <input
            type="checkbox"
            role="switch"
            className="np-switch"
            checked={allow === true}
            readOnly
            disabled
            aria-label={allow === true ? '本机运行 Claude 开关（在安全策略页调整）' : '本机运行 Claude 开关（策略只读锁定）'}
          />
          <span aria-hidden="true">{allow === null ? '—' : allow ? '开' : '关'}</span>
        </label>
        {onOpenPolicy && (
          <button type="button" className="btn-subtle btn-sm" onClick={onOpenPolicy}>
            {allow === true ? '查看安全策略' : '调整安全策略'}
          </button>
        )}
      </div>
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

function ProbeSection({ localTargets, remoteTargets, excluded }: ProbeSectionProps) {
  const running = useProbeStore((state) => state.running);
  const last = useProbeStore((state) => state.last);
  const error = useProbeStore((state) => state.error);
  const errorMode = useProbeStore((state) => state.errorMode);
  const probePassive = useProbeStore((state) => state.probePassive);
  const probeLive = useProbeStore((state) => state.probeLive);
  const [confirm, setConfirm] = useState<LiveProbeScope | null>(() =>
    parseConfirmParam(readSearchParam(NODES_CONFIRM_PARAM)),
  );
  const triggers = useRef<Record<LiveProbeScope, HTMLButtonElement | null>>({ local: null, remote: null });
  const busy = running !== null;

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

  /** 唯一的 live 调用入口：只在用户点击确认面板的「确认 Live 探活」后执行。 */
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
    : last
      ? summarizeRun(last)
      : '本次还没有体检：建议先用「免费体检」确认本机工具与远端 Mac 的连接状态。';

  return (
    <>
      <div className="np-toolbar">
        <div className="np-tool-group">
          <button
            type="button"
            className="btn-subtle btn-sm"
            onClick={runPassive}
            aria-disabled={busy || undefined}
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
            disabled={localTargets.length === 0}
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
            disabled={!remoteTargets.includes('mac-bridge')}
            onClick={() => openConfirm('remote')}
          >
            含远端 Mac（消耗 Mac 额度）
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
  const developerMode = useUiStore((state) => state.developerMode);
  const className = row.locked ? 'np-row-locked' : row.enabled ? undefined : 'np-row-muted';
  // 非开发者模式：策略锁定原因显示为「安全策略」（内部代号只在开发者模式中显示原文）
  const lockReason = !developerMode && isPolicyLockReason(row.lockReason) ? '安全策略' : row.lockReason;
  const stateLabel =
    row.locked && lockReason !== row.lockReason ? `已禁用${lockReason ? ` · ${lockReason}` : ''}` : row.stateLabel;
  return (
    <tr data-executable={row.id} data-locked={row.locked ? 'true' : undefined} className={className}>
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
        {row.locked && row.bridgeAgent && (
          <span className="np-detail">
            本机不提供启用入口，可在「安全策略」中调整；可经远端桥接在远端设备上以 {row.bridgeAgent} 运行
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

/* ───────────────────────── mac-bridge 传输行 + 节点表 ───────────────────────── */

function onlineState(node: NodeStatus): { tone: string; label: string } {
  if (node.online === true) return { tone: 'ok', label: '在线' };
  if (node.online === false) return { tone: 'err', label: '离线' };
  return { tone: 'idle', label: '未记录' };
}

function NodeTable({ nodes }: { nodes: NodeStatus[] }) {
  return (
    <div className="table-wrap">
      <table className="clean-table np-table" aria-label="算力节点列表">
        <thead>
          <tr>
            <th scope="col">节点</th>
            <th scope="col">Runner</th>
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
              <tr key={node.id} data-node={node.id}>
                <th scope="row">
                  <span className="node-name">{node.display}</span>
                  <span className="node-id">{node.id}</span>
                </th>
                <td className="mono">{node.runner}</td>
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
                <td className="mono"><Unrecorded value={node.maxConcurrent} /></td>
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

/* ───────────────────────── mac-bridge 可用性（IMG-01 bridge-offline） ───────────────────────── */

export type BridgeAvailabilityKind = 'loading' | 'available' | 'disabled' | 'unreported' | 'missing' | 'error' | 'unknown' | 'remote-offline';

export interface BridgeAvailability {
  kind: BridgeAvailabilityKind;
  /** 不可用时为 true（显示 bridge-offline 插画）。 */
  offline: boolean;
  /** 不可用原因（HTML 文案；插画本身不含文字）。 */
  reason: string | null;
}

/**
 * mac-bridge 是否可用（纯函数）。cli_status 尚未读取时为 loading（不显示插画，避免把「读取中」误报为离线）；
 * runner 未启用 / cli_status 未报告 mac-bridge / state ∈ {missing, error, unknown} / 已启用的远端节点 0 在线
 * 均视为不可用。
 */
export function bridgeAvailability(bridge: BridgeTransport, cliLoaded: boolean, nodesLoaded: boolean): BridgeAvailability {
  if (bridge.runnerEnabled === false) {
    return { kind: 'disabled', offline: true, reason: '远端桥接通道未启用' };
  }
  if (!cliLoaded) return { kind: 'loading', offline: false, reason: null };
  const status = bridge.status;
  if (status === null) {
    return { kind: 'unreported', offline: true, reason: '未检测到远端桥接程序（node / bridge.mjs 未登记）' };
  }
  if (status.state === 'missing') {
    return { kind: 'missing', offline: true, reason: '未找到 node 或 bridge.mjs（state = missing）' };
  }
  if (status.state === 'error') {
    return { kind: 'error', offline: true, reason: 'doctor 未通过（state = error）' };
  }
  if (status.state !== 'ready') {
    return { kind: 'unknown', offline: true, reason: '尚未检测（state = unknown）：可先点击「免费体检」' };
  }
  if (nodesLoaded && bridge.remoteEnabled > 0 && bridge.remoteOnline === 0) {
    return {
      kind: 'remote-offline',
      offline: true,
      reason: `远端节点 0/${bridge.remoteEnabled} 在线`,
    };
  }
  return { kind: 'available', offline: false, reason: null };
}

function BridgeOffline({ availability }: { availability: BridgeAvailability }) {
  return (
    <div className="np-bridge-offline" data-bridge-offline={availability.kind}>
      <span className="np-bridge-illus" data-illustration="bridge-offline">
        <Illustration scene="bridge-offline" />
      </span>
      <div className="np-bridge-offline-text">
        <strong>远端桥接暂不可用</strong>
        <p>{availability.reason}</p>
        <p className="np-note">
          Claude 角色的远端步骤暂时无法派发；已登记的隔离引用会保留、不会被误删，可在开发者模式的「隔离引用」中盘点。
        </p>
      </div>
    </div>
  );
}

interface BridgeSectionProps {
  bridge: BridgeTransport;
  availability: BridgeAvailability;
  nodes: NodeStatus[] | null;
  nodesError: AppError | null;
  onRetry: () => void;
}

function BridgeSection({ bridge, availability, nodes, nodesError, onRetry }: BridgeSectionProps) {
  const titleId = useId();
  const nodesTitleId = useId();
  const runnerText =
    bridge.runnerEnabled === null ? '未读取' : bridge.runnerEnabled ? '已启用' : '未启用';
  return (
    <>
      <section className="np-section" aria-labelledby={titleId}>
        <div className="np-section-head">
          <h3 id={titleId}>
            <Icon icon={Server} size="xs" />
            远端桥接传输
            <DevSub>可选扩展插件 · 远端执行通道</DevSub>
          </h3>
          <span className={`pill-badge ${BADGE_CLASS[bridge.tone]}`}>{bridge.stateLabel}</span>
        </div>
        {availability.offline && <BridgeOffline availability={availability} />}
        <dl className="np-kv-grid" aria-label="远端桥接传输行" data-bridge-state={bridge.status?.state ?? 'none'}>
          <div className="np-kv">
            <dt>远端通道配置</dt>
            <dd>
              {runnerText}
              {bridge.runner && <span className="np-sub-inline"> · {bridge.runner.display}</span>}
            </dd>
          </div>
          <div className="np-kv">
            <dt>node 版本</dt>
            <dd className="mono">
              <Unrecorded value={bridge.nodeVersion} />
            </dd>
          </div>
          <div className="np-kv">
            <dt>最近探活</dt>
            <dd className="mono">{formatProbeTime(bridge.lastProbeAt)}</dd>
          </div>
          <div className="np-kv">
            <dt>远端节点 · 运行中</dt>
            <dd>
              {bridge.remoteOnline}/{bridge.remoteEnabled} 在线 · 运行 {bridge.runningSpans}
            </dd>
          </div>
          <div className="np-kv wide">
            <dt>node 解析路径</dt>
            <dd className="mono">
              <Unrecorded value={bridge.nodePath} />
            </dd>
          </div>
          <div className="np-kv wide">
            <dt>scriptPath</dt>
            <dd className="mono">
              <Unrecorded value={bridge.scriptPath} />
            </dd>
          </div>
          <div className="np-kv wide">
            <dt>doctor</dt>
            <dd>
              <Unrecorded value={bridge.doctor} />
            </dd>
          </div>
        </dl>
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
          <p className="np-empty">未配置任何算力节点</p>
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
  const authFailed = probeError?.is('BRIDGE_AUTH_FAILED') || nodesError?.is('BRIDGE_AUTH_FAILED')
    || nodes?.some((node) => node.detail === 'BRIDGE_AUTH_FAILED')
    || lastProbe?.results.some((result) => result.errorCode === 'BRIDGE_AUTH_FAILED');
  const executables = snapshot?.executables ?? null;
  const runners = snapshot?.runners ?? null;
  // V1.1：本机仅支持 Anthropic 的工具是否锁定由安全策略决定（策略未就绪时回落到别名快照，仍不可用则按禁止处理）
  const profile = usePolicyStore((state) => state.profile);
  const allow = effectiveAllowLocalAnthropic(profile, snapshot);

  const rows = useMemo(() => buildExecutorRows(cli, executables, allow), [cli, executables, allow]);
  const bridge = useMemo(() => describeBridge(cli, runners, nodes), [cli, runners, nodes]);
  const availability = useMemo(() => bridgeAvailability(bridge, cli !== null, nodes !== null), [bridge, cli, nodes]);
  const localTargets = useMemo(
    () => liveProbeTargets('local', cli, executables, runners, allow),
    [cli, executables, runners, allow],
  );
  const remoteTargets = useMemo(
    () => liveProbeTargets('remote', cli, executables, runners, allow),
    [cli, executables, runners, allow],
  );
  const excluded = useMemo(() => lockedExecutables(cli, executables, allow), [cli, executables, allow]);
  const retry = (): void => {
    void loadCli({ force: true });
  };

  return (
    <div className="np-pool">
      <PolicyStrip onOpenPolicy={onOpenPolicy} />
      <SetupRow />
      <p className="np-note">
        同厂商自动回落（routing.fallback.auto）：<Unrecorded value={snapshot?.bridgeFallbackAuto} />。
        {allow === true ? 'Claude 不跨厂商回落；本机 Claude 需在调试直连中显式选择。' : 'Claude 不跨厂商或改走本机。'}
      </p>
      {authFailed && (
        <p className="remedy-note is-boxed" role="alert">
          <strong>BRIDGE_AUTH_FAILED · 远端桥接鉴权失败（401 / 403）</strong>：{BRIDGE_AUTH_RECOVERY}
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
      <BridgeSection
        bridge={bridge}
        availability={availability}
        nodes={nodes}
        nodesError={nodes === null ? nodesError : null}
        onRetry={retry}
      />
      <BridgeRoutePanel nodes={bridge.remoteNodes} />
    </div>
  );
}
