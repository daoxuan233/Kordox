import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { AuditLogQueryRes, AuditLogView } from '../../ipc/types';
import { readSearchParam, syncPresentSearchParam } from '../../state/url';
import { Icon } from '../Icon';
import { formatTurnTime } from '../chat/spanMeta';
import { confirmationCopy } from '../common/confirmationCopy';
import { ErrorCard } from '../common/ErrorCard';
import { sanitizeValue } from '../common/diagnostics';
import { ApprovalAuditSection } from './ApprovalAuditSection';
import { ProjectWorktreeList } from './ProjectWorktreeList';
import { ReplayExport } from './ReplayExport';

/**
 * 审计复盘的二级视图：
 * - general（缺省）：编排复盘导出、项目工作树、通用审计日志查询；
 * - approvals：只读的审批审计与哈希链校验（ApprovalAuditSection），首次切换时才挂载并发起查询。
 * 两个视图挂载后都保持存活（切换只隐藏），导出路径、工作树确认流程、筛选与分页状态不会因切换丢失。
 */
export type AuditReplayTab = 'general' | 'approvals';
export const AUDIT_TABS = ['general', 'approvals'] as const satisfies readonly AuditReplayTab[];
export const AUDIT_TAB_LABEL: Readonly<Record<AuditReplayTab, string>> = {
  general: '通用审计与复盘',
  approvals: '审批与哈希链审计',
};
/** 直达链接：`?auditTab=approvals`（亦接受 approval / chain）；`general` / `replay` = 通用视图。 */
export const AUDIT_TAB_PARAM = 'auditTab';

export function parseAuditTabParam(raw: string | null | undefined): AuditReplayTab | null {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'general' || value === 'replay') return 'general';
  if (value === 'approvals' || value === 'approval' || value === 'chain') return 'approvals';
  return null;
}

const PAGE_SIZE = 20;
const ACTION_LABELS: Record<string, string> = {
  interrupt_guard_triggered: '安全守卫触发',
  interrupt_subordinates: '仅停下属',
  interrupt_whole_run: '中控全停',
  sandbox_merge_outputs: '合入沙箱产出',
  remote_job_merge: '合入远端成果',
  orch_export_bundle: '导出复盘包',
  'merge.rollback': '回滚合入',
};
const EMPTY_FILTERS = { onlyProject: true, runId: '', action: '', actor: '' };

function AuditRow({ entry }: { entry: AuditLogView }) {
  return (
    <li>
      <div className="audit-row-head">
        <strong>
          {Object.hasOwn(ACTION_LABELS, entry.action)
            ? ACTION_LABELS[entry.action]
            : confirmationCopy(entry.action)}
        </strong>
        <span className="audit-muted" title={new Date(entry.at).toLocaleString('zh-CN')}>
          {formatTurnTime(entry.at)}
        </span>
      </div>
      <p className="audit-muted">操作者：{confirmationCopy(entry.actor)}</p>
      {entry.subjectId && <code className="m4-path">{entry.subjectId}</code>}
      {entry.payload && (
        <details className="audit-detail">
          <summary>事件详情</summary>
          <pre tabIndex={0} aria-label="审计事件详情">
            {JSON.stringify(sanitizeValue(entry.payload), null, 2)}
          </pre>
        </details>
      )}
    </li>
  );
}

function GeneralAuditView({ projectId, runId }: { projectId: string | null; runId: string | null }) {
  const [draft, setDraft] = useState(EMPTY_FILTERS);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<AuditLogQueryRes | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = () => setRevision((previous) => previous + 1);

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(null);
    const { onlyProject, runId, actor, action } = filters;
    void ipc
      .auditLogsQuery({
        ...(onlyProject && projectId ? { projectId } : {}),
        ...(runId ? { runId } : {}),
        ...(actor ? { actor } : {}),
        ...(action ? { action } : {}),
        limit: PAGE_SIZE,
        offset,
      })
      .then(
        (result) => {
          if (current) setPage(result);
        },
        (failure: unknown) => {
          if (current) setError(toAppError(failure));
        },
      )
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [projectId, filters, offset, revision]);

  function applyFilters() {
    setFilters({ ...draft, runId: draft.runId.trim(), actor: draft.actor.trim() });
    setOffset(0);
  }

  return (
    <>
      <section className="audit-section" aria-label="编排复盘导出">
        <header className="audit-section-head">
          <h4>编排复盘</h4>
        </header>
        {runId ? (
          <code className="m4-path">Run {runId}</code>
        ) : (
          <p className="audit-muted">当前会话没有编排记录。</p>
        )}
        <ReplayExport
          key={runId}
          runId={runId}
          label="导出当前编排复盘包 (.zip)"
          onExport={refresh}
        />
      </section>
      {projectId && <ProjectWorktreeList key={projectId} projectId={projectId} />}
      <section className="audit-section" aria-label="审计日志">
        <header className="audit-section-head">
          <h4>审计日志</h4>
        </header>
        <div className="audit-filters" role="group" aria-label="审计筛选">
          <label className="audit-scope">
            <input
              type="checkbox"
              checked={projectId !== null && draft.onlyProject}
              disabled={projectId === null}
              onChange={(event) => setDraft({ ...draft, onlyProject: event.target.checked })}
            />
            仅当前项目
          </label>
          <label className="m4-field">
            Run ID
            <input
              className="remedy-input"
              value={draft.runId}
              onChange={(event) => setDraft({ ...draft, runId: event.target.value })}
              spellCheck={false}
            />
          </label>
          <label className="m4-field">
            操作者
            <input
              className="remedy-input"
              value={draft.actor}
              onChange={(event) => setDraft({ ...draft, actor: event.target.value })}
              spellCheck={false}
            />
          </label>
          <label className="m4-field">
            操作
            <select
              className="remedy-input"
              value={draft.action}
              onChange={(event) => setDraft({ ...draft, action: event.target.value })}
            >
              <option value="">全部</option>
              {Object.entries(ACTION_LABELS).map(([action, label]) => (
                <option key={action} value={action}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <div className="remedy-row audit-search">
            <button type="button" className="btn-subtle btn-sm" onClick={applyFilters}>
              <Icon icon={Search} size="xs" />
              查询日志
            </button>
          </div>
        </div>
        {filters.action === 'remote_job_merge' &&
          ((filters.onlyProject && projectId) || filters.runId) && (
            <p className="audit-muted">远端合入按远端任务记录，不包含在项目或 Run 范围内。</p>
          )}
        {loading && !page && (
          <p className="audit-muted" role="status">
            正在查询审计日志…
          </p>
        )}
        {error && (
          <ErrorCard compact error={error} where="审计日志" onRetry={refresh} retryMode="always" />
        )}
        {!error && !loading && page?.items.length === 0 && (
          <p className="audit-muted">没有符合条件的审计记录。</p>
        )}
        {!error && page && page.items.length > 0 && (
          <ul className="audit-rows" aria-label="审计记录" aria-busy={loading}>
            {page.items.map((entry) => (
              <AuditRow key={entry.id} entry={entry} />
            ))}
          </ul>
        )}
        {page && (
          <nav className="audit-pagination" aria-label="审计日志分页">
            <button
              type="button"
              className="icon-btn sm"
              title="上一页"
              aria-label="上一页"
              disabled={offset === 0}
              aria-disabled={loading || !!error}
              onClick={() => {
                if (!loading && !error) setOffset((value) => Math.max(0, value - PAGE_SIZE));
              }}
            >
              <Icon icon={ChevronLeft} size="sm" />
            </button>
            <span role="status">
              {loading
                ? '正在加载…'
                : `第 ${Math.floor(offset / PAGE_SIZE) + 1} 页 · 共 ${page.total} 条`}
            </span>
            <button
              type="button"
              className="icon-btn sm"
              title="下一页"
              aria-label="下一页"
              disabled={!loading && offset + PAGE_SIZE >= page.total}
              aria-disabled={loading || !!error}
              onClick={() => {
                if (!loading && !error) setOffset((value) => value + PAGE_SIZE);
              }}
            >
              <Icon icon={ChevronRight} size="sm" />
            </button>
          </nav>
        )}
      </section>
    </>
  );
}

export function AuditReplayPanel({
  projectId,
  runId,
  initialTab,
}: {
  projectId: string | null;
  runId: string | null;
  /** 初始视图；缺省读取 URL `?auditTab=`，再缺省为通用视图。 */
  initialTab?: AuditReplayTab;
}) {
  const [tab, setTab] = useState<AuditReplayTab>(
    () => initialTab ?? parseAuditTabParam(readSearchParam(AUDIT_TAB_PARAM)) ?? 'general',
  );
  // 审批视图首次激活后才挂载（才调用审批审计命令），之后与通用视图一样保持存活
  const [approvalsMounted, setApprovalsMounted] = useState(tab === 'approvals');
  const baseId = useId();
  const tabRefs = useRef<Partial<Record<AuditReplayTab, HTMLButtonElement | null>>>({});
  const tabId = (item: AuditReplayTab) => `${baseId}-tab-${item}`;
  const panelId = (item: AuditReplayTab) => `${baseId}-panel-${item}`;

  function select(next: AuditReplayTab, focus = false): void {
    setTab(next);
    if (next === 'approvals') setApprovalsMounted(true);
    // 与 `?drawer=` 相同：只在 URL 已带该参数时同步（生产窗口 URL 保持干净）
    syncPresentSearchParam(AUDIT_TAB_PARAM, next);
    if (focus) tabRefs.current[next]?.focus();
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const index = AUDIT_TABS.indexOf(tab);
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % AUDIT_TABS.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + AUDIT_TABS.length) % AUDIT_TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = AUDIT_TABS.length - 1;
    if (next === null) return;
    event.preventDefault();
    select(AUDIT_TABS[next], true);
  };

  return (
    <div className="audit-panel">
      <div className="audit-subtabs" role="tablist" aria-label="审计视图" onKeyDown={onKeyDown}>
        {AUDIT_TABS.map((item) => {
          const selected = item === tab;
          return (
            <button
              key={item}
              ref={(node) => {
                tabRefs.current[item] = node;
              }}
              id={tabId(item)}
              type="button"
              role="tab"
              className="audit-subtab"
              aria-selected={selected}
              aria-controls={panelId(item)}
              tabIndex={selected ? 0 : -1}
              onClick={() => select(item)}
            >
              {AUDIT_TAB_LABEL[item]}
            </button>
          );
        })}
      </div>
      {/* 子视图是上方「审计视图」tablist 各 tab 所控制的 tabpanel（F06 R1 m1）；抽屉外层 #drawer-body 也是 tabpanel
          （对应抽屉面板 tablist），两者各自由 aria-labelledby 关联到自己的 tab，嵌套是合法的 ARIA 结构 */}
      <div
        id={panelId('general')}
        className="audit-subpanel"
        role="tabpanel"
        aria-labelledby={tabId('general')}
        hidden={tab !== 'general'}
      >
        <GeneralAuditView projectId={projectId} runId={runId} />
      </div>
      <div
        id={panelId('approvals')}
        className="audit-subpanel"
        role="tabpanel"
        aria-labelledby={tabId('approvals')}
        hidden={tab !== 'approvals'}
      >
        {approvalsMounted && <ApprovalAuditSection />}
      </div>
    </div>
  );
}
