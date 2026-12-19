/**
 * NodesModal ·「隔离引用」页 · UD-10 历史遗留隔离引用两步清理（M1-B05 legacy_refs_preview → legacy_refs_cleanup）。
 *
 * 随 IsoRefsTab 一起按需加载（独立 chunk，不计入入口 JS，FA-13）；只经 src/ipc/client.ts 访问后端：
 *   ① 预览（只读）：选择项目后点击「预览历史遗留引用」调用 legacy_refs_preview({ projectId })，列出旧版本隔离命名空间下的
 *      引用（当前 SHA、是否已并入 HEAD、不可清理原因）。打开本页不会自动调用，重新预览会清空全部勾选；
 *   ② 清理（写入 · 两段式确认）：只对 cleanable 且读到当前 SHA 的条目开放逐条勾选；点击「删除所选遗留引用…」先以
 *      `{ projectId, targets }`（targets = 预览时的 `{ id, expectedSha }`）请求，后端返回 CONFIRMATION_REQUIRED 并签发
 *      legacy_ref_cleanup 确认挑战；ConfirmGate 展示档位、原因与摘要，用户确认后把挑战门票原样作为 `confirm` 回传。
 *      前端从不自行构造摘要；SHA 已变化 / 条目不可清理时后端拒绝（DECISION_STALE），只展示错误并提示重新预览，不自动重放。
 *   完成后展示删除 / 跳过清单，并自动重新预览以显示最新状态。
 * 缺失字段显示「未记录 / 未读取」，不伪造（C-04）。颜色只来自 token（nodes.css，FA-01）。
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Eye, History, Trash2 } from 'lucide-react';
import { Icon } from '../Icon';
import * as ipcClient from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { LegacyRefPreview, LegacyRefsCleanupReport, LegacyRefTarget } from '../../ipc/types';
import { useWorkspaceStore } from '../../state/projects';
import { ConfirmGate } from '../common/ConfirmGate';
import { readConfirmChallenge, type ConfirmChallenge } from '../common/confirmationCopy';
import { ErrorCard } from '../common/ErrorCard';

/* ───────────────────────── 文案与纯函数（单测直接使用） ───────────────────────── */

/** 后端一次最多接受的清理条目数（= legacy_refs.rs 的 1..=128 约束）。 */
export const LEGACY_REFS_MAX_TARGETS = 128;

/** 后端 blockedReason → 自然中文（未知原因原样显示，便于诊断）。 */
export const LEGACY_BLOCKED_LABEL: Readonly<Record<string, string>> = {
  already_cleaned: '已清理',
  repository_unavailable: '项目仓库不可用',
  ref_missing: '引用已不存在',
  symbolic_ref: '符号引用，不清理',
  checked_out: '已被工作区检出',
  span_active: '所属任务仍在运行',
};

export const LEGACY_CLEANUP_IMPACT =
  '将删除所选的历史 Git 引用：只删除与预览时提交哈希一致的引用，不触碰工作区与暂存区，删除结果写入审批审计。';
export const LEGACY_CLEANUP_RISK = '删除后无法从此处恢复；未并入 HEAD 的引用可能是唯一指向其提交的引用，请先核对。';

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function legacyBlockedLabel(reason: string | null): string | null {
  if (reason === null || reason.trim() === '') return null;
  return LEGACY_BLOCKED_LABEL[reason] ?? reason;
}

/** 勾选键包含预览时读到的 SHA：重新预览后 SHA 变化，旧勾选自然失效。 */
export function legacyRefKey(row: Pick<LegacyRefPreview, 'id' | 'currentSha'>): string {
  return JSON.stringify([row.id, row.currentSha]);
}

/** 只有后端标记为可清理、且预览时读到了合法当前 SHA（作为删除时的比较旧值）的条目才能勾选。 */
export function canSelectLegacyRef(row: LegacyRefPreview): boolean {
  return row.cleanable && typeof row.currentSha === 'string' && SHA_RE.test(row.currentSha);
}

/** 只把用户逐条勾选、且仍可清理的条目组装为 targets（按预览顺序，最多 128 条）；其余一律不提交。 */
export function buildLegacyRefTargets(
  rows: readonly LegacyRefPreview[],
  selected: ReadonlySet<string>,
): LegacyRefTarget[] {
  const out: LegacyRefTarget[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!canSelectLegacyRef(row) || !selected.has(legacyRefKey(row)) || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push({ id: row.id, expectedSha: row.currentSha as string });
    if (out.length === LEGACY_REFS_MAX_TARGETS) break;
  }
  return out;
}

function shortSha(sha: string | null): string | null {
  if (sha === null || sha.trim() === '') return null;
  return sha.length > 10 ? sha.slice(0, 10) : sha;
}

/** 远程调用：同步执行调用并把同步抛错转换为 rejected promise，消除额外微任务窗口。 */
function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function listOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function resolveSelectedProjectId(
  projects: readonly { id: string }[],
  chosenProjectId: string | null,
  activeProjectId: string | null,
): string | null {
  return (
    (projects.find((item) => item.id === (chosenProjectId ?? activeProjectId)) ?? projects[0] ?? null)?.id ??
    null
  );
}

/* ───────────────────────── 组件 ───────────────────────── */

const NO_KEYS: ReadonlySet<string> = new Set<string>();

interface PreviewView {
  projectId: string;
  round: number;
  contextEpoch: number;
  rows: LegacyRefPreview[];
}

interface ArmedCleanup {
  projectId: string;
  projectName: string;
  activeProjectId: string | null;
  previewRound: number;
  contextEpoch: number;
  targets: LegacyRefTarget[];
}

export function LegacyRefsCleanup() {
  const projects = useWorkspaceStore((state) => state.projects);
  const activeProjectId = useWorkspaceStore((state) => state.activeProjectId);
  const [chosenProjectId, setChosenProjectId] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewView | null>(null);
  const [loading, setLoading] = useState(false);
  const [previewError, setPreviewError] = useState<AppError | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(NO_KEYS);
  const [armed, setArmed] = useState<ArmedCleanup | null>(null);
  const [challenge, setChallenge] = useState<ConfirmChallenge | null>(null);
  const [busy, setBusy] = useState(false);
  const [cleanupError, setCleanupError] = useState<AppError | null>(null);
  const [report, setReport] = useState<LegacyRefsCleanupReport | null>(null);
  const seq = useRef(0);
  const roundSeq = useRef(0);
  const contextEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const hasRoundStateRef = useRef(false);
  const chosenProjectIdRef = useRef<string | null>(null);
  const activeAttemptRef = useRef<number | null>(null);
  const titleId = useId();
  const selectId = useId();

  const projectId = resolveSelectedProjectId(projects, chosenProjectId, activeProjectId);
  const project = projects.find((item) => item.id === projectId) ?? null;
  const rows = useMemo(
    () => (preview !== null && preview.projectId === projectId ? preview.rows : null),
    [preview, projectId],
  );
  const targets = useMemo(() => (rows ? buildLegacyRefTargets(rows, selected) : []), [rows, selected]);
  const cleanableCount = rows ? rows.filter(canSelectLegacyRef).length : 0;

  hasRoundStateRef.current =
    preview !== null ||
    armed !== null ||
    challenge !== null ||
    loading ||
    busy ||
    activeAttemptRef.current !== null;

  const invalidateRoundFromStore = useCallback((): void => {
    if (!mountedRef.current || !hasRoundStateRef.current) return;
    seq.current += 1;
    activeAttemptRef.current = null;
    hasRoundStateRef.current = false;
    setPreview(null);
    setPreviewError(null);
    setSelected(NO_KEYS);
    setArmed(null);
    setChallenge(null);
    setCleanupError(null);
    setLoading(false);
    setBusy(false);
  }, []);

  // 组件生命周期内持续监听 store，跨越预览 -> 取挑战 -> 等确认 -> 异步派发全程捕捉往返切回或目标项目被移除
  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = useWorkspaceStore.subscribe((state, prevState) => {
      const prevId = resolveSelectedProjectId(
        prevState.projects,
        chosenProjectIdRef.current,
        prevState.activeProjectId,
      );
      const nextId = resolveSelectedProjectId(
        state.projects,
        chosenProjectIdRef.current,
        state.activeProjectId,
      );
      const chosen = chosenProjectIdRef.current;
      const chosenPresenceChanged =
        chosen !== null &&
        state.projects.some((item) => item.id === chosen) !==
          prevState.projects.some((item) => item.id === chosen);
      if (state.activeProjectId !== prevState.activeProjectId || nextId !== prevId || chosenPresenceChanged) {
        contextEpochRef.current += 1;
        invalidateRoundFromStore();
      }
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
      seq.current += 1;
      activeAttemptRef.current = null;
    };
  }, [invalidateRoundFromStore]);

  // 活动项目（含显式切换与外部 store 的 activeProjectId 变更）变化时立即作废旧预览、勾选与确认弹窗
  useEffect(() => {
    seq.current += 1;
    activeAttemptRef.current = null;
    hasRoundStateRef.current = false;
    if (chosenProjectIdRef.current !== null && chosenProjectIdRef.current !== projectId) {
      chosenProjectIdRef.current = null;
      setChosenProjectId(null);
    }
    setPreview(null);
    setPreviewError(null);
    setSelected(NO_KEYS);
    setArmed(null);
    setChallenge(null);
    setCleanupError(null);
    setReport(null);
    setLoading(false);
    setBusy(false);
  }, [projectId, activeProjectId]);

  const closeGate = (): void => {
    setArmed(null);
    setChallenge(null);
    setCleanupError(null);
  };

  /** ① 只读预览；每次预览都会清空旧表、勾选与待确认的清理（确认只对当次预览轮次及 store 上下文 epoch 有效）。 */
  const runPreview = useCallback((id: string, keepReport = false): void => {
    const token = ++seq.current;
    const startEpoch = contextEpochRef.current;
    activeAttemptRef.current = null;
    hasRoundStateRef.current = true;
    setLoading(true);
    setPreview(null);
    setPreviewError(null);
    setSelected(NO_KEYS);
    setArmed(null);
    setChallenge(null);
    setCleanupError(null);
    if (!keepReport) setReport(null);
    attempt(() => ipcClient.ipc.legacyRefsPreview({ projectId: id })).then(
      (result) => {
        if (seq.current !== token || contextEpochRef.current !== startEpoch) return;
        const nextRound = ++roundSeq.current;
        setPreview({
          projectId: id,
          round: nextRound,
          contextEpoch: startEpoch,
          rows: listOf<LegacyRefPreview>(result),
        });
        setLoading(false);
      },
      (reason: unknown) => {
        if (seq.current !== token || contextEpochRef.current !== startEpoch) return;
        setPreview(null);
        setPreviewError(toAppError(reason));
        setLoading(false);
      },
    );
  }, []);

  /**
   * ② 清理：不带 confirm 时取得服务端挑战；带 confirm（用户已在 ConfirmGate 中确认）时执行删除。
   * 冻结发起当刻的项目、预览轮次、store 上下文 epoch 与目标集合；跨取挑战/等确认/异步派发任何阶段上下文失效都作废本轮。
   */
  const cleanup = async (
    snapshot: ArmedCleanup,
    confirmation?: ConfirmChallenge,
  ): Promise<void> => {
    if (busy || activeAttemptRef.current !== null) return;
    const liveState = useWorkspaceStore.getState();
    const liveProjectId = resolveSelectedProjectId(
      liveState.projects,
      chosenProjectIdRef.current,
      liveState.activeProjectId,
    );
    const contextMatches =
      contextEpochRef.current === snapshot.contextEpoch &&
      preview !== null &&
      preview.projectId === snapshot.projectId &&
      preview.round === snapshot.previewRound &&
      preview.contextEpoch === snapshot.contextEpoch &&
      projectId === snapshot.projectId &&
      liveProjectId === snapshot.projectId &&
      liveState.activeProjectId === snapshot.activeProjectId &&
      liveState.projects.some((item) => item.id === snapshot.projectId);
    if (!contextMatches) {
      if (mountedRef.current) invalidateRoundFromStore();
      return;
    }
    const token = seq.current;
    activeAttemptRef.current = token;
    hasRoundStateRef.current = true;
    const canSend = (): boolean => {
      if (seq.current !== token || contextEpochRef.current !== snapshot.contextEpoch) return false;
      const currentState = useWorkspaceStore.getState();
      const currentId = resolveSelectedProjectId(
        currentState.projects,
        chosenProjectIdRef.current,
        currentState.activeProjectId,
      );
      return (
        currentState.activeProjectId === snapshot.activeProjectId &&
        currentId === snapshot.projectId &&
        currentState.projects.some((item) => item.id === snapshot.projectId)
      );
    };
    const invalidateAbortedRound = (): void => {
      if (!mountedRef.current || seq.current !== token) return;
      seq.current += 1;
      activeAttemptRef.current = null;
      hasRoundStateRef.current = false;
      setPreview(null);
      setPreviewError(null);
      setSelected(NO_KEYS);
      setArmed(null);
      setChallenge(null);
      setCleanupError(null);
      setBusy(false);
    };

    setBusy(true);
    setArmed(snapshot);
    setCleanupError(null);
    if (!confirmation) setChallenge(null);
    const req = {
      projectId: snapshot.projectId,
      targets: snapshot.targets,
      ...(confirmation && { confirm: confirmation.gate }),
    };
    try {
      const hasGuardedInvoke = Object.prototype.hasOwnProperty.call(ipcClient, 'invokeGuardedCommand');
      const result = await attempt(() =>
        hasGuardedInvoke && typeof ipcClient.invokeGuardedCommand === 'function'
          ? ipcClient.invokeGuardedCommand('legacy_refs_cleanup', req, canSend)
          : canSend()
            ? ipcClient.ipc.legacyRefsCleanup(req)
            : Promise.reject(Object.assign(new Error('ipc guard aborted'), { name: 'IpcGuardAborted' })),
      );
      if (!canSend()) {
        invalidateAbortedRound();
        return;
      }
      if (activeAttemptRef.current === token) activeAttemptRef.current = null;
      setReport({ deleted: listOf<string>(result?.deleted), skipped: listOf<string>(result?.skipped) });
      setBusy(false);
      runPreview(snapshot.projectId, true);
    } catch (failure) {
      if (failure instanceof Error && failure.name === 'IpcGuardAborted') {
        invalidateAbortedRound();
        return;
      }
      if (!canSend()) {
        invalidateAbortedRound();
        return;
      }
      if (activeAttemptRef.current === token) activeAttemptRef.current = null;
      const appError = toAppError(failure);
      const next = confirmation ? null : readConfirmChallenge(appError, 'legacy_ref_cleanup');
      if (next) {
        setChallenge(next);
      } else {
        setChallenge(null);
        setCleanupError(appError);
        if (confirmation || appError.code === 'DECISION_STALE') {
          setPreview(null);
          setSelected(NO_KEYS);
        }
      }
      setBusy(false);
    }
  };

  const toggle = (row: LegacyRefPreview): void => {
    if (!canSelectLegacyRef(row) || armed !== null) return;
    const key = legacyRefKey(row);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const locked = loading || busy || armed !== null;

  return (
    <section className="np-section np-iso-group np-legacy-refs" aria-labelledby={titleId} data-legacy-refs="true">
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={History} size="xs" />
          历史遗留引用清理
          <span className="np-section-sub">旧版本隔离命名空间 · 先预览，再逐条勾选并二次确认</span>
        </h3>
      </div>

      {project === null ? (
        <p className="np-empty">没有已登记的项目。</p>
      ) : (
        <div className="np-preview-form">
          <label className="np-field" htmlFor={selectId}>
            项目
            <select
              id={selectId}
              className="np-input"
              value={project.id}
              disabled={locked}
              onChange={(event) => {
                const nextId = event.target.value;
                seq.current += 1;
                activeAttemptRef.current = null;
                chosenProjectIdRef.current = nextId;
                setChosenProjectId(nextId);
                setPreview(null);
                setPreviewError(null);
                setSelected(NO_KEYS);
                setReport(null);
                setLoading(false);
                closeGate();
              }}
            >
              {projects.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn-subtle btn-sm" disabled={locked} onClick={() => runPreview(project.id)}>
            <Icon icon={Eye} size="xs" />
            {rows === null ? '预览历史遗留引用（只读）' : '重新预览（只读）'}
          </button>
        </div>
      )}

      {loading && (
        <p className="np-status" role="status" aria-live="polite">
          正在读取历史遗留引用（只读）…
        </p>
      )}
      {previewError && projectId !== null && (
        <ErrorCard
          error={previewError}
          where="隔离引用 · 历史遗留引用预览"
          compact
          onRetry={() => runPreview(projectId)}
          retryMode="always"
          retryLabel="重新预览"
        />
      )}

      {rows !== null &&
        (rows.length === 0 ? (
          <p className="np-empty">该项目没有历史遗留引用。</p>
        ) : (
          <div className="table-wrap">
            <table className="clean-table np-table np-iso-table" aria-label="历史遗留引用预览">
              <thead>
                <tr>
                  <th scope="col">逐条确认</th>
                  <th scope="col">引用</th>
                  <th scope="col">base → current</th>
                  <th scope="col">状态</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const selectable = canSelectLegacyRef(row);
                  const blocked = legacyBlockedLabel(row.blockedReason);
                  const base = shortSha(row.baseSha);
                  const current = shortSha(row.currentSha);
                  return (
                    <tr
                      key={legacyRefKey(row)}
                      data-legacy-ref={row.id}
                      data-cleanable={String(row.cleanable)}
                      data-merged={String(row.mergedIntoHead)}
                    >
                      <td className="np-iso-check">
                        <input
                          type="checkbox"
                          aria-label={`选择删除历史遗留引用 ${row.id}`}
                          checked={selectable && selected.has(legacyRefKey(row))}
                          disabled={!selectable || locked}
                          onChange={() => toggle(row)}
                        />
                      </td>
                      <th scope="row">
                        <code className="np-iso-ref" title={row.id}>
                          {row.id}
                        </code>
                      </th>
                      <td className="mono np-iso-sha">
                        <span title={row.baseSha ?? undefined}>{base ?? '未记录'}</span>
                        <span aria-hidden="true"> → </span>
                        <span title={row.currentSha ?? undefined}>{current ?? '未读取'}</span>
                      </td>
                      <td className="np-detail-cell">
                        <span className={`pill-badge ${selectable ? 'ok' : 'warn'}`}>
                          {selectable ? '可清理' : (blocked ?? '不可清理')}
                        </span>
                        <span className="np-detail">{row.mergedIntoHead ? '已并入 HEAD' : '未并入 HEAD'}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}

      {rows !== null && rows.length > 0 && project !== null && (
        <div className="np-iso-exec" data-legacy-exec="true">
          <span className="np-tool-note">
            可清理 {cleanableCount} 个 · 已勾选 {targets.length} 个；未勾选的引用一律保留
          </span>
          <button
            type="button"
            className="btn-danger btn-sm"
            disabled={locked || targets.length === 0 || preview === null || preview.projectId !== project.id}
            onClick={() => {
              if (preview && preview.projectId === project.id) {
                void cleanup({
                  projectId: project.id,
                  projectName: project.name,
                  activeProjectId,
                  previewRound: preview.round,
                  contextEpoch: preview.contextEpoch,
                  targets,
                });
              }
            }}
          >
            <Icon icon={Trash2} size="xs" />
            删除所选遗留引用（{targets.length}）…
          </button>
        </div>
      )}

      {armed !== null && (
        <ConfirmGate
          action="删除历史遗留引用"
          target={`${armed.projectName} · ${armed.targets.length} 个引用`}
          impact={LEGACY_CLEANUP_IMPACT}
          risk={LEGACY_CLEANUP_RISK}
          challenge={challenge}
          danger
          busy={busy}
          confirmDisabled={
            challenge === null ||
            preview === null ||
            preview.projectId !== armed.projectId ||
            preview.round !== armed.previewRound ||
            preview.contextEpoch !== armed.contextEpoch ||
            projectId !== armed.projectId ||
            activeProjectId !== armed.activeProjectId
          }
          confirmLabel={`确认删除 ${armed.targets.length} 个遗留引用`}
          onCancel={closeGate}
          onConfirm={async () => {
            if (challenge) await cleanup(armed, challenge);
          }}
        >
          <ul className="np-chips" aria-label="将删除的历史遗留引用">
            {armed.targets.map((target) => (
              <li key={target.id}>
                <code className="np-chip is-env">
                  {target.id} @ {target.expectedSha.slice(0, 10)}
                </code>
              </li>
            ))}
          </ul>
          {busy && challenge === null && (
            <p className="remedy-note" role="status">
              正在向后端申请确认摘要…
            </p>
          )}
          {cleanupError && (
            <>
              <ErrorCard error={cleanupError} where="隔离引用 · 删除历史遗留引用" compact />
              <p className="np-detail">请取消后重新预览，再核对并勾选需要删除的引用。</p>
            </>
          )}
        </ConfirmGate>
      )}

      {report && (
        <div className="np-iso-result" role="group" aria-label="历史遗留引用清理结果" data-legacy-result="true">
          <p>
            已删除 {report.deleted.length} 个
            {report.skipped.length > 0 ? ` · 跳过 ${report.skipped.length} 个（已被检出或哈希已变化，未删除）` : ''}
          </p>
          {report.deleted.length > 0 && (
            <ul className="np-chips" aria-label="已删除的历史遗留引用">
              {report.deleted.map((id) => (
                <li key={id}>
                  <code className="np-chip">{id}</code>
                </li>
              ))}
            </ul>
          )}
          {report.skipped.length > 0 && (
            <ul className="np-iso-skipped" aria-label="跳过的历史遗留引用">
              {report.skipped.map((id) => (
                <li key={id}>
                  <code>{id}</code>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
