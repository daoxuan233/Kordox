/**
 * NodesModal ·「隔离引用」页（M2-FE-06 · m2-plan §4.3 N4 · §5.4 M2-FE-06 · Q-M2-01 = A）。
 *
 * 由 NodesModal 以 React.lazy 按需加载（独立 chunk，不计入入口 JS，FA-13）。只经 src/ipc/client.ts 访问后端：
 *   - remote_iso_gc{ dryRun: true }：打开本页即盘点一次隔离分支引用（只读，不触碰工作区与 index）；
 *   - remote_iso_gc{ dryRun: false, confirmLegacy? }：用户勾选「我已核对」并在二次确认面板中点击确认后才执行。
 *     后端只对「可安全回收」集合（recorded + span 终态 + 远端终态 + sha 未移动 + 未被 worktree 检出）做 CAS 删除，
 *     该集合不支持逐条挑选（契约没有 recorded 引用的选择参数），因此 UI 用显式确认代替「勾选」，并在确认面板列出全部条目；
 *   - **N4 安全规则**：M1 遗留（origin = legacy_inventory）引用默认一律保留。只有用户逐条勾选、且盘点时读到了当前 sha 的
 *     条目，才会以 `{ projectId, refName, observedSha }` 写入 confirmLegacy（observedSha = 盘点时的 currentSha，作为 CAS
 *     旧值；sha 已变化则后端保留）。未勾选的遗留引用绝不提交；重新盘点会清空全部勾选；
 *   - remote_job_discard{ confirmed: true, targets }：只对「隔离引用已释放 / 回收、远端任务已终态」的条目开放勾选，
 *     二次确认后提交（Q-M2-01 = A，唯一带确认的远端写操作；后端再次校验并给出 skipped 原因）；
 *   - remote_job_cancel{ spanId }：kept_uncertain（远端结果不确定）且远端状态可取消的条目，二次确认后提交；
 *   - UD-10（M1-B05）：页尾的 LegacyRefsCleanup 按项目两步清理旧版本隔离命名空间下的历史遗留引用——先
 *     legacy_refs_preview 只读预览，再逐条勾选并经 ConfirmGate 携带 legacy_ref_cleanup 确认门票调用 legacy_refs_cleanup。
 * 所有确认面板：role="alertdialog"，打开时焦点落在「取消」（安全缺省），Esc 只收起面板（preventDefault）。
 * 缺失字段显示「未记录 / 未读取」，不伪造 0（C-04）。颜色只来自 token（nodes.css，FA-01）。
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { GitBranch, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';
import { Icon } from '../Icon';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import {
  REMOTE_CANCELLABLE_STATES,
  type AppErrorPayload,
  type RemoteDiscardTarget,
  type RemoteIsoGcConfirmation,
  type RemoteIsoGcReport,
  type RemoteIsoGcReq,
  type RemoteJobDiscardReport,
  type RemoteJobDiscardSkip,
  type IsoRefOrigin,
  type IsoRefState,
  type IsoRefView,
} from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { activeRemoteTransport } from '../../state/remoteTransport';
import { ErrorCard } from '../common/ErrorCard';
import { formatClock } from './format';
import { LegacyRefsCleanup } from './LegacyRefsCleanup';

/* ───────────────────────── 文案与纯函数（单测直接使用） ───────────────────────── */

export type IsoReportMode = 'dry_run' | 'execute';

export const ISO_STATE_LABEL: Readonly<Record<IsoRefState, string>> = {
  held: '持有中',
  released: '已释放',
  gc_deleted: '已回收 · CAS 删除',
  kept_uncertain: '保留 · 远端结果不确定',
  kept_unknown: '保留 · 来源不明',
  kept_moved: '保留 · 引用已被移动',
};

const ISO_STATE_TONE: Readonly<Record<IsoRefState, string>> = {
  held: 'run',
  released: 'ok',
  gc_deleted: 'ok',
  kept_uncertain: 'warn',
  kept_unknown: '',
  kept_moved: 'err',
};

export const ISO_ORIGIN_LABEL: Readonly<Record<IsoRefOrigin, string>> = {
  recorded: '登记引用',
  legacy_inventory: '历史遗留',
};

/** 二次确认面板的固定提示语（单测断言此文案）。 */
export const ISO_EXECUTE_WARNING = '执行后将以安全校验方式删除下列引用：提交哈希已变化的一律保留，历史遗留引用只删除你逐条确认的条目';
export const ISO_DISCARD_WARNING = '将在远端节点清理所选终态任务；隔离引用已释放或回收的任务才会被后端接受';

function listOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/** 防御：后端负载缺字段时按空数组处理（数量显示仍取真实长度，不伪造计数）。 */
export function normalizeIsoReport(raw: RemoteIsoGcReport | null | undefined): RemoteIsoGcReport {
  return {
    scannedProjects: raw?.scannedProjects ?? Number.NaN,
    deleted: listOf<IsoRefView>(raw?.deleted),
    kept: listOf<IsoRefView>(raw?.kept),
    legacy: listOf<IsoRefView>(raw?.legacy),
    errors: listOf<AppErrorPayload>(raw?.errors),
  };
}

export function isoRefKey(ref: Pick<IsoRefView, 'projectId' | 'refName'>): string {
  return JSON.stringify([ref.projectId, ref.refName]);
}

/** legacy 逐条确认的键：包含盘点时读到的 sha，sha 变化后旧的确认自然失效。 */
export function legacyConfirmKey(ref: Pick<IsoRefView, 'projectId' | 'refName' | 'currentSha'>): string {
  return JSON.stringify([ref.projectId, ref.refName, ref.currentSha]);
}

/** legacy 引用能否逐条确认：必须是 legacy_inventory，且盘点时读到了当前 sha（作为 CAS 旧值）。 */
export function canConfirmLegacy(ref: IsoRefView): boolean {
  return ref.origin === 'legacy_inventory' && typeof ref.currentSha === 'string' && ref.currentSha.trim() !== '';
}

/** N4：只把用户逐条勾选、且可确认的 legacy 引用组装为 confirmLegacy；其余一律不提交。 */
export function buildLegacyConfirmations(
  legacy: readonly IsoRefView[],
  confirmed: ReadonlySet<string>,
): RemoteIsoGcConfirmation[] {
  const out: RemoteIsoGcConfirmation[] = [];
  for (const ref of legacy) {
    if (!canConfirmLegacy(ref) || !confirmed.has(legacyConfirmKey(ref))) continue;
    out.push({ projectId: ref.projectId, refName: ref.refName, observedSha: ref.currentSha as string });
  }
  return out;
}

/** 远端任务是否可清理（remote_job_discard）：隔离引用已释放 / 回收，且远端任务已到终态。 */
export function discardEligibility(ref: IsoRefView): { eligible: boolean; reason: string | null } {
  if (ref.remoteJobId === null || ref.remoteJobId.trim() === '') return { eligible: false, reason: '没有远端任务' };
  if (ref.state !== 'released' && ref.state !== 'gc_deleted') {
    return { eligible: false, reason: '隔离引用尚未释放 / 回收' };
  }
  if (ref.remoteState === null || REMOTE_CANCELLABLE_STATES.has(ref.remoteState)) {
    return { eligible: false, reason: '远端任务尚未确认终态' };
  }
  if (ref.remoteState === 'discarded') return { eligible: false, reason: '远端任务已清理' };
  return { eligible: true, reason: null };
}

export function discardKey(ref: Pick<IsoRefView, 'projectId' | 'refName' | 'remoteJobId'>): string {
  return JSON.stringify([ref.projectId, ref.refName, ref.remoteJobId]);
}

/** 报告中带远端任务的全部引用（去重，按 deleted → kept → legacy 顺序）。 */
export function discardCandidates(report: RemoteIsoGcReport): IsoRefView[] {
  const seen = new Set<string>();
  const out: IsoRefView[] = [];
  for (const ref of [...report.deleted, ...report.kept, ...report.legacy]) {
    if (ref.remoteJobId === null || ref.remoteJobId.trim() === '') continue;
    const key = discardKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

export function buildDiscardTargets(candidates: readonly IsoRefView[], selected: ReadonlySet<string>): RemoteDiscardTarget[] {
  return candidates
    .filter((ref) => discardEligibility(ref).eligible && selected.has(discardKey(ref)))
    .map((ref) => ({ projectId: ref.projectId, refName: ref.refName, remoteJobId: ref.remoteJobId as string }));
}

/** kept_uncertain 且远端状态可取消（remote_job_cancel 只接受 unknown / created / running）。 */
export function canCancelUncertain(ref: IsoRefView): boolean {
  return (
    ref.state === 'kept_uncertain' &&
    typeof ref.spanId === 'string' &&
    ref.spanId !== '' &&
    ref.remoteJobId !== null &&
    ref.remoteState !== null &&
    REMOTE_CANCELLABLE_STATES.has(ref.remoteState)
  );
}

function shortSha(sha: string | null): string | null {
  if (sha === null || sha.trim() === '') return null;
  return sha.length > 10 ? sha.slice(0, 10) : sha;
}

function countText(value: number): string {
  return Number.isFinite(value) ? String(value) : '未记录';
}

/** 远程调用：同步抛错（如命令缺失）也转换为 rejected promise，统一走错误卡。 */
function attempt<T>(fn: () => Promise<T>): Promise<T> {
  return Promise.resolve().then(fn);
}

/** V1.2：中立 remote_* 的传输 ID——优先取配置中活跃的远端通道，缺省为迁移期的缺省远端通道。 */
export function isoTransportId(): string {
  return activeRemoteTransport(useAliasesStore.getState().snapshot?.runners);
}

/* ───────────────────────── 二次确认面板 ───────────────────────── */

interface IsoConfirmProps {
  title: string;
  kind: 'execute' | 'discard' | 'cancel';
  confirmLabel: string;
  busy: boolean;
  children: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}

function IsoConfirm({ title, kind, confirmLabel, busy, children, onConfirm, onCancel }: IsoConfirmProps) {
  const titleId = useId();
  const descId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, [kind]);

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    onCancel();
  };

  return (
    <section
      className={`np-confirm np-iso-confirm scope-${kind === 'execute' ? 'local' : 'remote'}`}
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-confirm={kind}
      onKeyDown={handleKeyDown}
    >
      <div className="np-confirm-head">
        <Icon icon={TriangleAlert} size="sm" />
        <h3 id={titleId}>{title}</h3>
      </div>
      <div id={descId} className="np-confirm-body">
        {children}
      </div>
      <div className="np-confirm-actions">
        <button ref={cancelRef} type="button" className="btn-subtle btn-sm" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="btn-danger btn-sm" onClick={onConfirm} disabled={busy}>
          {confirmLabel}
        </button>
      </div>
    </section>
  );
}

/* ───────────────────────── 引用表 ───────────────────────── */

interface RefSelect {
  label: (ref: IsoRefView) => string;
  checked: (ref: IsoRefView) => boolean;
  /** 不可勾选时返回原因。 */
  disabledReason: (ref: IsoRefView) => string | null;
  onToggle: (ref: IsoRefView) => void;
}

interface RefTableProps {
  group: 'deleted' | 'kept' | 'legacy';
  title: string;
  sub: string;
  refs: readonly IsoRefView[];
  empty: string;
  select?: RefSelect;
  renderAction?: (ref: IsoRefView) => ReactNode;
}

function RefTable({ group, title, sub, refs, empty, select, renderAction }: RefTableProps) {
  const titleId = useId();
  return (
    <section className="np-section np-iso-group" aria-labelledby={titleId} data-iso-group={group}>
      <div className="np-section-head">
        <h3 id={titleId}>
          {title}
          <span className="np-count">{refs.length}</span>
          <span className="np-section-sub">{sub}</span>
        </h3>
      </div>
      {refs.length === 0 ? (
        <p className="np-empty">{empty}</p>
      ) : (
        <div className="table-wrap">
          <table className="clean-table np-table np-iso-table" aria-label={title}>
            <thead>
              <tr>
                {select && <th scope="col">逐条确认</th>}
                <th scope="col">引用 · 项目</th>
                <th scope="col">状态 · 来源</th>
                <th scope="col">span · 远端任务</th>
                <th scope="col">base → current</th>
                <th scope="col">说明</th>
              </tr>
            </thead>
            <tbody>
              {refs.map((ref) => {
                const disabledReason = select ? select.disabledReason(ref) : null;
                const base = shortSha(ref.baseSha);
                const current = shortSha(ref.currentSha);
                return (
                  <tr
                    key={isoRefKey(ref)}
                    data-ref={ref.refName}
                    data-state={ref.state}
                    data-origin={ref.origin}
                  >
                    {select && (
                      <td className="np-iso-check">
                        <input
                          type="checkbox"
                          aria-label={select.label(ref)}
                          checked={select.checked(ref)}
                          disabled={disabledReason !== null}
                          onChange={() => select.onToggle(ref)}
                        />
                        {disabledReason && <span className="np-detail">{disabledReason}</span>}
                      </td>
                    )}
                    <th scope="row">
                      <code className="np-iso-ref" title={ref.refName}>
                        {ref.refName}
                      </code>
                      <span className="node-id">{ref.projectId}</span>
                    </th>
                    <td>
                      <span className={`pill-badge ${ISO_STATE_TONE[ref.state]}`.trim()}>{ISO_STATE_LABEL[ref.state]}</span>
                      <span className="np-detail">{ISO_ORIGIN_LABEL[ref.origin]}</span>
                    </td>
                    <td className="mono">
                      <span className="np-path" title={ref.spanId ?? undefined}>
                        {ref.spanId ?? <span className="unrecorded np-unrec">未登记 span</span>}
                      </span>
                      <span className="np-path np-sub">
                        {ref.remoteJobId
                          ? `${ref.remoteJobId} · ${ref.remoteState ?? '未记录'}`
                          : '无远端任务'}
                      </span>
                    </td>
                    <td className="mono np-iso-sha">
                      <span title={ref.baseSha}>{base ?? '未记录'}</span>
                      <span aria-hidden="true"> → </span>
                      <span title={ref.currentSha ?? undefined} data-sha-moved={current !== null && current !== base ? 'true' : undefined}>
                        {current ?? '未读取'}
                      </span>
                    </td>
                    <td className="np-detail-cell">
                      {ref.reason.trim() !== '' ? ref.reason : '—'}
                      {ref.state === 'kept_uncertain' && (
                        <span className="np-detail">请先取消远端任务或到远端控制台核对，再重新盘点。</span>
                      )}
                      {renderAction?.(ref)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ReportErrors({ errors }: { errors: readonly AppErrorPayload[] }) {
  if (errors.length === 0) return null;
  return (
    <div className="np-iso-errors" role="group" aria-label="后端报告的错误">
      <strong>后端报告的错误（{errors.length}）</strong>
      <ul>
        {errors.map((item, index) => (
          <li key={`${item.code}-${index}`}>
            <code>{item.code}</code>
            <span>{item.message}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ───────────────────────── 远端任务清理（remote_job_discard） ───────────────────────── */

interface DiscardSectionProps {
  candidates: readonly IsoRefView[];
  selected: ReadonlySet<string>;
  busy: boolean;
  result: RemoteJobDiscardReport | null;
  error: AppError | null;
  onToggle: (ref: IsoRefView) => void;
  onRequest: () => void;
}

function DiscardSection({ candidates, selected, busy, result, error, onToggle, onRequest }: DiscardSectionProps) {
  const titleId = useId();
  const count = buildDiscardTargets(candidates, selected).length;
  return (
    <section className="np-section np-iso-group" aria-labelledby={titleId} data-iso-group="discard">
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={Trash2} size="xs" />
          远端任务清理
          <span className="np-section-sub">只接受已结束且隔离引用已释放或回收的任务</span>
        </h3>
        <button type="button" className="btn-subtle btn-sm" onClick={onRequest} disabled={busy || count === 0}>
          清理所选远端任务（{count}）…
        </button>
      </div>
      {candidates.length === 0 ? (
        <p className="np-empty">本次报告中没有关联远端任务的引用。</p>
      ) : (
        <div className="table-wrap">
          <table className="clean-table np-table np-iso-table" aria-label="远端任务清理状态">
            <thead>
              <tr>
                <th scope="col">选择</th>
                <th scope="col">远端任务</th>
                <th scope="col">隔离引用</th>
                <th scope="col">清理状态</th>
              </tr>
            </thead>
            <tbody>
              {candidates.map((ref) => {
                const eligibility = discardEligibility(ref);
                const key = discardKey(ref);
                return (
                  <tr key={key} data-remote-job={ref.remoteJobId ?? undefined} data-eligible={String(eligibility.eligible)}>
                    <td className="np-iso-check">
                      <input
                        type="checkbox"
                        aria-label={`清理远端任务 ${ref.remoteJobId ?? ''}`}
                        checked={eligibility.eligible && selected.has(key)}
                        disabled={!eligibility.eligible || busy}
                        onChange={() => onToggle(ref)}
                      />
                    </td>
                    <th scope="row">
                      <code className="np-chip">{ref.remoteJobId}</code>
                      <span className="node-id">{ref.remoteState ?? '未记录'}</span>
                    </th>
                    <td>
                      <code className="np-iso-ref" title={ref.refName}>
                        {ref.refName}
                      </code>
                      <span className="np-detail">{ISO_STATE_LABEL[ref.state]}</span>
                    </td>
                    <td className="np-detail-cell">{eligibility.eligible ? '可清理（需二次确认）' : eligibility.reason}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {error && <ErrorCard error={error} where="隔离引用 · 远端任务清理" compact />}
      {result && (
        <div className="np-iso-result" role="group" aria-label="远端任务清理结果" data-discard-result="true">
          <p>
            已清理 {result.discarded.length} 个
            {result.discarded.length > 0 ? `：${result.discarded.join('、')}` : ''}
            {result.skipped.length > 0 ? ` · 跳过 ${result.skipped.length} 个` : ''}
          </p>
          {result.skipped.length > 0 && (
            <ul className="np-iso-skipped">
              {result.skipped.map((skip) => (
                <li key={skip.remoteJobId}>
                  <code>{skip.remoteJobId}</code>
                  <span>{skip.reason}</span>
                </li>
              ))}
            </ul>
          )}
          <ReportErrors errors={result.errors} />
        </div>
      )}
    </section>
  );
}

/* ───────────────────────── 页面 ───────────────────────── */

interface ReportView {
  mode: IsoReportMode;
  report: RemoteIsoGcReport;
  at: number;
}

type ConfirmIntent =
  | { kind: 'execute'; deletable: IsoRefView[]; legacy: RemoteIsoGcConfirmation[] }
  | { kind: 'discard'; targets: RemoteDiscardTarget[] }
  | { kind: 'cancel'; ref: IsoRefView };

type BusyOp = IsoReportMode | 'discard' | 'cancel';

const NO_KEYS: ReadonlySet<string> = new Set<string>();

function toggleKey(set: ReadonlySet<string>, key: string): ReadonlySet<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

export function IsoRefsTab() {
  const [view, setView] = useState<ReportView | null>(null);
  const [busy, setBusy] = useState<BusyOp | null>(null);
  const [error, setError] = useState<{ op: IsoReportMode; error: AppError } | null>(null);
  const [ack, setAck] = useState(false);
  const [legacyConfirmed, setLegacyConfirmed] = useState<ReadonlySet<string>>(NO_KEYS);
  const [discardSelected, setDiscardSelected] = useState<ReadonlySet<string>>(NO_KEYS);
  const [discardResult, setDiscardResult] = useState<RemoteJobDiscardReport | null>(null);
  const [discardError, setDiscardError] = useState<AppError | null>(null);
  const [cancelError, setCancelError] = useState<AppError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmIntent | null>(null);
  const seq = useRef(0);
  const ackId = useId();

  const resetSelections = (): void => {
    setAck(false);
    setLegacyConfirmed(NO_KEYS);
    setDiscardSelected(NO_KEYS);
  };

  /** 只读盘点（dry-run）；重新盘点会清空全部勾选与确认（N4：确认只对当次盘点结果有效）。 */
  const runDryRun = useCallback((): void => {
    const id = ++seq.current;
    setBusy('dry_run');
    setError(null);
    setConfirm(null);
    attempt(() => ipc.remoteIsoGc({ transportId: isoTransportId(), req: { dryRun: true } })).then(
      (report) => {
        if (seq.current !== id) return;
        setView({ mode: 'dry_run', report: normalizeIsoReport(report), at: Date.now() });
        setAck(false);
        setLegacyConfirmed(NO_KEYS);
        setDiscardSelected(NO_KEYS);
        setBusy(null);
      },
      (reason: unknown) => {
        if (seq.current !== id) return;
        setError({ op: 'dry_run', error: toAppError(reason) });
        setBusy(null);
      },
    );
  }, []);

  useEffect(() => {
    runDryRun();
  }, [runDryRun]);

  const report = view?.report ?? null;
  const isDryRun = view?.mode === 'dry_run';
  const legacyToSubmit = useMemo(
    () => (report && isDryRun ? buildLegacyConfirmations(report.legacy, legacyConfirmed) : []),
    [report, isDryRun, legacyConfirmed],
  );
  const candidates = useMemo(() => (report ? discardCandidates(report) : []), [report]);
  const deletable = report && isDryRun ? report.deleted : [];
  const canExecute =
    isDryRun && busy === null && (deletable.length > 0 ? ack : true) && (deletable.length > 0 || legacyToSubmit.length > 0);

  const requestExecute = (): void => {
    if (!canExecute || !report) return;
    setNotice(null);
    setConfirm({ kind: 'execute', deletable: [...deletable], legacy: legacyToSubmit });
  };

  /** 唯一的删除入口：只在用户点击二次确认面板的「确认执行清理」后调用。 */
  const confirmExecute = (intent: Extract<ConfirmIntent, { kind: 'execute' }>): void => {
    const id = ++seq.current;
    const req: RemoteIsoGcReq =
      intent.legacy.length > 0 ? { dryRun: false, confirmLegacy: intent.legacy } : { dryRun: false };
    setConfirm(null);
    setBusy('execute');
    setError(null);
    attempt(() => ipc.remoteIsoGc({ transportId: isoTransportId(), req })).then(
      (result) => {
        if (seq.current !== id) return;
        setView({ mode: 'execute', report: normalizeIsoReport(result), at: Date.now() });
        resetSelections();
        setBusy(null);
      },
      (reason: unknown) => {
        if (seq.current !== id) return;
        setError({ op: 'execute', error: toAppError(reason) });
        setBusy(null);
      },
    );
  };

  const requestDiscard = (): void => {
    const targets = buildDiscardTargets(candidates, discardSelected);
    if (targets.length === 0 || busy !== null) return;
    setNotice(null);
    setConfirm({ kind: 'discard', targets });
  };

  const confirmDiscard = (intent: Extract<ConfirmIntent, { kind: 'discard' }>): void => {
    setConfirm(null);
    setBusy('discard');
    setDiscardError(null);
    attempt(() =>
      ipc.remoteJobDiscard({ transportId: isoTransportId(), req: { confirmed: true, targets: intent.targets } }),
    ).then(
      (result) => {
        setDiscardResult({
          discarded: listOf<string>(result?.discarded),
          skipped: listOf<RemoteJobDiscardSkip>(result?.skipped),
          errors: listOf<AppErrorPayload>(result?.errors),
        });
        setDiscardSelected(NO_KEYS);
        setBusy(null);
      },
      (reason: unknown) => {
        setDiscardError(toAppError(reason));
        setBusy(null);
      },
    );
  };

  const confirmCancel = (intent: Extract<ConfirmIntent, { kind: 'cancel' }>): void => {
    const spanId = intent.ref.spanId;
    setConfirm(null);
    if (spanId === null) return;
    setBusy('cancel');
    setCancelError(null);
    attempt(() => ipc.remoteJobCancel({ transportId: isoTransportId(), req: { spanId } })).then(
      () => {
        setNotice(`已请求取消远端任务 ${intent.ref.remoteJobId ?? ''}：远端回执后请重新盘点。`);
        setBusy(null);
      },
      (reason: unknown) => {
        setCancelError(toAppError(reason));
        setBusy(null);
      },
    );
  };

  const onConfirm = (): void => {
    if (confirm === null) return;
    if (confirm.kind === 'execute') confirmExecute(confirm);
    else if (confirm.kind === 'discard') confirmDiscard(confirm);
    else confirmCancel(confirm);
  };

  const legacySelect: RefSelect | undefined = isDryRun
    ? {
        label: (ref) => `确认删除历史遗留引用 ${ref.refName}`,
        checked: (ref) => canConfirmLegacy(ref) && legacyConfirmed.has(legacyConfirmKey(ref)),
        disabledReason: (ref) => (canConfirmLegacy(ref) ? (busy !== null ? '处理中…' : null) : '未读取到当前 sha，不能确认'),
        onToggle: (ref) => {
          if (!canConfirmLegacy(ref)) return;
          setLegacyConfirmed((current) => toggleKey(current, legacyConfirmKey(ref)));
        },
      }
    : undefined;

  const renderCancel = (ref: IsoRefView): ReactNode =>
    canCancelUncertain(ref) ? (
      <button
        type="button"
        className="btn-subtle btn-sm np-iso-action"
        disabled={busy !== null}
        onClick={() => {
          setNotice(null);
          setConfirm({ kind: 'cancel', ref });
        }}
      >
        取消远端任务…
      </button>
    ) : null;

  const statusText =
    busy === 'dry_run'
      ? '正在盘点隔离引用（只读）…'
      : busy === 'execute'
        ? '正在执行安全清理…'
        : busy === 'discard'
          ? '正在清理远端任务…'
          : busy === 'cancel'
            ? '正在请求取消远端任务…'
            : view
              ? `${view.mode === 'dry_run' ? '上次盘点' : '清理完成'} ${formatClock(view.at)} · 扫描 ${countText(view.report.scannedProjects)} 个项目 · ` +
                `可回收 ${view.report.deleted.length} · 保留 ${view.report.kept.length} · 历史遗留 ${view.report.legacy.length}`
              : '尚未盘点';

  return (
    <div className="np-iso" data-iso-mode={view?.mode ?? 'none'}>
      <section className="np-iso-intro" aria-label="隔离引用安全清理规则">
        <span className="np-lock-ico" aria-hidden="true">
          <Icon icon={GitBranch} size="sm" />
        </span>
        <div>
          <strong>隔离分支安全清理</strong>
          <p className="np-lock-text">
            只有「已登记 + 任务已结束 + 远端已结束 + 提交哈希未变化 + 未被工作区检出」的引用才会安全删除；
            提交哈希已变动的引用永不删除；历史遗留引用默认全部保留，只删除你在下方逐条确认的条目。全部操作不触碰工作区与暂存区。
          </p>
        </div>
      </section>

      <div className="np-toolbar">
        <div className="np-tool-group">
          <button type="button" className="btn-subtle btn-sm" onClick={runDryRun} disabled={busy !== null}>
            <Icon icon={RefreshCw} size="xs" />
            重新盘点（只读）
          </button>
          <span className="np-tool-note">只读盘点：只列出可清理项，不删除任何引用</span>
        </div>
      </div>

      <p className="np-status" role="status" aria-live="polite">
        {statusText}
      </p>
      {notice && <p className="np-note">{notice}</p>}

      {error && (
        <ErrorCard
          error={error.error}
          where={`隔离引用 · ${error.op === 'dry_run' ? '只读盘点' : '执行清理'}`}
          compact
          // 只读盘点允许一键重试；执行清理失败后必须重新盘点并再次确认，不提供重放
          onRetry={error.op === 'dry_run' ? runDryRun : undefined}
          retryMode="always"
          retryLabel="重新盘点"
        />
      )}
      {cancelError && <ErrorCard error={cancelError} where="隔离引用 · 取消远端任务" compact />}

      {confirm !== null && (
        <IsoConfirm
          kind={confirm.kind}
          title={
            confirm.kind === 'execute'
              ? '确认执行隔离引用清理'
              : confirm.kind === 'discard'
                ? '确认清理远端任务'
                : '确认取消远端任务'
          }
          confirmLabel={
            confirm.kind === 'execute'
              ? '确认执行清理（CAS 删除）'
              : confirm.kind === 'discard'
                ? `确认清理 ${confirm.targets.length} 个远端任务`
                : '确认取消远端任务'
          }
          busy={busy !== null}
          onConfirm={onConfirm}
          onCancel={() => setConfirm(null)}
        >
          {confirm.kind === 'execute' && (
            <>
              <p className="np-confirm-warn">{ISO_EXECUTE_WARNING}</p>
              <p className="np-confirm-detail">
                可安全回收 {confirm.deletable.length} 个 · 逐条确认的历史遗留 {confirm.legacy.length} 个；
                未勾选的历史遗留引用不会提交。
              </p>
              <ul className="np-chips" aria-label="将提交删除的引用">
                {confirm.deletable.map((ref) => (
                  <li key={isoRefKey(ref)}>
                    <code className="np-chip">{ref.refName}</code>
                  </li>
                ))}
                {confirm.legacy.map((item) => (
                  <li key={JSON.stringify([item.projectId, item.refName])}>
                    <code className="np-chip is-env">
                      {item.refName} @ {item.observedSha.slice(0, 10)}
                    </code>
                  </li>
                ))}
              </ul>
            </>
          )}
          {confirm.kind === 'discard' && (
            <>
              <p className="np-confirm-warn">{ISO_DISCARD_WARNING}</p>
              <ul className="np-chips" aria-label="将清理的远端任务">
                {confirm.targets.map((target) => (
                  <li key={target.remoteJobId}>
                    <code className="np-chip">{target.remoteJobId}</code>
                  </li>
                ))}
              </ul>
            </>
          )}
          {confirm.kind === 'cancel' && (
            <p className="np-confirm-detail">
              将请求取消任务 {confirm.ref.spanId} 的远端任务 {confirm.ref.remoteJobId}；
              不会删除隔离引用，远端回执后请重新盘点。
            </p>
          )}
        </IsoConfirm>
      )}

      {report && (
        <>
          <RefTable
            group="deleted"
            title={isDryRun ? '可安全回收（预演 · 尚未删除）' : '本次已回收'}
            sub="已登记引用 · 校验哈希一致后安全删除"
            refs={report.deleted}
            empty={isDryRun ? '没有可安全回收的引用。' : '本次没有删除任何引用。'}
          />
          <RefTable
            group="kept"
            title="保留"
            sub="远端不确定 / 提交已变化 / 被检出等：永不盲删"
            refs={report.kept}
            empty="没有保留中的引用。"
            renderAction={renderCancel}
          />
          <RefTable
            group="legacy"
            title={isDryRun ? '历史遗留引用（需逐条确认）' : '历史遗留引用'}
            sub="未确认的一律保留"
            refs={report.legacy}
            empty="没有历史遗留引用。"
            select={legacySelect}
          />
          <ReportErrors errors={report.errors} />

          {isDryRun && (
            <div className="np-iso-exec" data-iso-exec="true">
              {deletable.length > 0 && (
                <label className="np-iso-ack" htmlFor={ackId}>
                  <input
                    id={ackId}
                    type="checkbox"
                    checked={ack}
                    disabled={busy !== null}
                    onChange={(event) => setAck(event.currentTarget.checked)}
                  />
                  我已核对上述 {deletable.length} 个可安全回收引用（校验哈希一致后删除）
                </label>
              )}
              <span className="np-tool-note">
                将提交：可安全回收 {deletable.length} 个 · 已逐条确认的历史遗留 {legacyToSubmit.length} 个
              </span>
              <button type="button" className="btn-danger btn-sm" onClick={requestExecute} disabled={!canExecute}>
                <Icon icon={Trash2} size="xs" />
                执行清理…
              </button>
            </div>
          )}

          <DiscardSection
            candidates={candidates}
            selected={discardSelected}
            busy={busy !== null}
            result={discardResult}
            error={discardError}
            onToggle={(ref) => {
              if (!discardEligibility(ref).eligible) return;
              setDiscardSelected((current) => toggleKey(current, discardKey(ref)));
            }}
            onRequest={requestDiscard}
          />
        </>
      )}

      <LegacyRefsCleanup />
    </div>
  );
}
