/**
 * 审批审计（只读）：右侧抽屉「审计复盘 › 审批与哈希链审计」。
 *
 * - 范围：审批哈希链是全局一条，不按项目拆分——本视图显示全部项目的审批与设备操作记录，顶部说明明确注明，
 *   与同级「通用审计与复盘」视图的「仅当前项目」筛选区分（F06 R1 m5）。
 * - 哈希链完整性徽章：挂载即调用 approval_audit_verify；「重新校验链」只重新读取校验报告。
 *   first_broken_seq = null → 「链完整」（已校验条数 · 最新序号 · 截断的头哈希）；
 *   否则 → 「链在 seq N 处断裂」防篡改告警（最后一条可信记录与其哈希），列表中断点及之后的记录同时加注。
 *   断点既可能是记录被改写，也可能是序号空洞或尾部截断，说明文案统一为「缺失、被改写或前序链接不符」（F06 R1 m2）。
 * - 四维筛选（来源渠道 / 设备 ID / 档位 / 结果）+ beforeSeq 游标分页：下拉即时生效，设备 ID 经「查询审批记录」
 *   或回车生效（trim 后为空则不传）；满页时提供「加载更多」，以末行 seq 作为 beforeSeq 续读并追加。
 *   任何筛选变化或点击查询都从第一页重新读取，进行中的旧请求结果一律丢弃。
 * - 「动作」筛选（RQ-9 = A）：下发 ApprovalAuditListReq.action，由服务端在分页之前过滤，翻页沿用同一 action；不对已加载
 *   记录做前端二次筛选。设备名与「已吊销」只读外层展示投影（actor_device_name / actor_device_revoked，缺省回落设备 ID），
 *   record.entry 原样参与展示与哈希链校验；手机远程请求的连接路径取 detail.path（经 sanitizeValue）。
 * - 结果语义：rejected + CONFIRMATION_REQUIRED → 「待确认」（服务端签发了确认挑战，并非拒绝）；
 *   rejected + SANDBOX_MERGE_STALE → 「状态已过期」；其余 outcome 映射为自然中文。「结果」筛选按服务端 outcome
 *   精确匹配，因此 rejected 选项注明「已拒绝（含待确认 / 状态已过期）」，与列表徽标的改写一致（F06 R1 m3）。
 * - 红线（零写操作）：本组件只调用 approvalAuditList / approvalAuditVerify 两个只读命令；可交互元素仅限筛选输入、
 *   「查询审批记录」「加载更多」「重新校验链」与记录详情折叠，不提供任何批准、拒绝、修改、删除、回滚、丢弃或重置控件。
 * - 防御：命令缺失、抛错或返回形状不符时以 ErrorCard 呈现，不影响抽屉其余部分。
 */

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ChevronsDown, Fingerprint, RotateCw, Search, ShieldAlert, ShieldCheck } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { AppError, toAppError } from '../../ipc/errors';
import type { ApprovalAuditListReq, ApprovalAuditRecord, AuditChainReport } from '../../ipc/types';
import { Icon } from '../Icon';
import { CHANNEL_LABEL } from '../chat/orchMeta';
import { formatTurnTime } from '../chat/spanMeta';
import {
  CONFIRM_TIER_HINT,
  CONFIRM_TIER_LABEL,
  CONFIRM_TIERS,
  confirmationCopy,
  isConfirmTier,
} from '../common/confirmationCopy';
import { ErrorCard } from '../common/ErrorCard';
import { sanitizeValue } from '../common/diagnostics';

/** 每页条数（approval_audit_list 的 limit）；返回满页时才提供「加载更多」。 */
export const APPROVAL_AUDIT_PAGE_SIZE = 20;

type ApprovalAuditEntry = ApprovalAuditRecord['entry'];

/** 审批渠道（arr-kernel-api `Channel`）。 */
export const APPROVAL_CHANNELS = ['desktop', 'companion_direct', 'companion_relay', 'system'] as const;

/** 审计结果（arr-kernel-api `AuditOutcome`）。 */
export const APPROVAL_OUTCOMES = ['succeeded', 'replayed', 'stale', 'rejected', 'forbidden'] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

export const APPROVAL_OUTCOME_LABEL: Readonly<Record<ApprovalOutcome, string>> = {
  succeeded: '已通过',
  replayed: '幂等重放',
  stale: '已过期',
  rejected: '已拒绝',
  forbidden: '越权拦截',
};

/**
 * 「结果」筛选下拉的选项文案。筛选按服务端 outcome 精确匹配：选「rejected」也会列出被徽标改写为「待确认」
 * （CONFIRMATION_REQUIRED）与「状态已过期」（SANDBOX_MERGE_STALE）的记录，选项文案据此注明；徽标本身仍用 APPROVAL_OUTCOME_LABEL。
 */
const OUTCOME_FILTER_LABEL: Readonly<Record<ApprovalOutcome, string>> = {
  ...APPROVAL_OUTCOME_LABEL,
  rejected: '已拒绝（含待确认 / 状态已过期）',
};

/** ApprovalGuard 动作名（arr-kernel approval/guard.rs）的自然中文。 */
export const APPROVAL_ACTION_LABEL: Readonly<Record<string, string>> = {
  'decision.resolve': '处理编排决策',
  'merge.apply': '合入沙箱产出',
  'worktree.discard': '丢弃工作树',
  'policy.update': '变更安全策略',
  'consent.decide': '授权变更',
  'placement.confirm': '确认放置规则',
  audit_chain_initialized: '审计链初始化',
  'workflow.review_risk_accepted': '接受评审风险',
  // 手机远程（Companion）相关动作（arr-kernel approval/guard.rs 的动作名）
  'merge.rollback': '回滚合入',
  'budget.override': '允许超出预算上限',
  'orch.start': '发起编排任务',
  'run.start': '发起只读对话',
  'run.stop': '停止运行',
  'companion.admin.pair': '配对手机',
  'companion.admin.update_grants': '调整手机授权',
  'companion.admin.revoke': '吊销手机',
  'companion.admin.revoke_all': '吊销全部手机',
  'companion.admin.gateway': '开关手机远程网关',
  'companion.self.revoke': '手机自行解除配对',
  'companion.self.push_register': '手机登记推送通知',
  'companion.self.webauthn_register': '手机登记通行密钥',
  'companion.security.counter_regressed': '签名计数回退（已自动吊销）',
};

/** 「动作」筛选的可选值：服务端动作名（下发 ApprovalAuditListReq.action，由服务端在分页前过滤）。 */
export const APPROVAL_ACTION_FILTERS = Object.keys(APPROVAL_ACTION_LABEL);

/** 手机远程请求经过的连接路径（审批记录 detail.path）。 */
const APPROVAL_PATH_LABEL: Readonly<Record<string, string>> = { lan: 'LAN', tailnet: 'Tailnet', relay: '中继' };

/** worktree.discard 两阶段标记（m4_worktrees.rs：先逻辑丢弃，再清理 Git 工作树）。 */
const DISCARD_PHASE_LABEL: Readonly<Record<string, string>> = {
  logical_discard: '阶段一 · 逻辑丢弃',
  git_cleanup: '阶段二 · Git 清理',
};

export type ApprovalTone = 'ok' | 'warn' | 'err' | 'sig' | 'neutral';

export interface ApprovalOutcomeView {
  label: string;
  tone: ApprovalTone;
  hint: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function lookup(table: Readonly<Record<string, string>>, key: string): string | null {
  return Object.hasOwn(table, key) ? table[key] : null;
}

/** 记录中的错误码：守卫拒绝写在 detail.code；合入失败回执写在 detail.error。 */
export function approvalErrorCode(entry: Pick<ApprovalAuditEntry, 'detail'>): string | null {
  const detail = asRecord(entry.detail);
  if (!detail) return null;
  const code = typeof detail.code === 'string' ? detail.code : detail.error;
  return typeof code === 'string' && code.trim() !== '' ? code.trim() : null;
}

export function approvalActionLabel(action: string): string {
  return lookup(APPROVAL_ACTION_LABEL, action) ?? confirmationCopy(action);
}

/** outcome → 中文状态徽标（区分「待确认」「状态已过期」与真实拒绝）。 */
export function approvalOutcomeView(entry: Pick<ApprovalAuditEntry, 'outcome' | 'detail'>): ApprovalOutcomeView {
  const code = approvalErrorCode(entry);
  switch (entry.outcome) {
    case 'succeeded':
      return { label: APPROVAL_OUTCOME_LABEL.succeeded, tone: 'ok', hint: '审批通过并已执行' };
    case 'replayed':
      return { label: APPROVAL_OUTCOME_LABEL.replayed, tone: 'neutral', hint: '同一请求再次提交，返回首次结果，没有重复执行' };
    case 'stale':
      return { label: APPROVAL_OUTCOME_LABEL.stale, tone: 'warn', hint: '提交时目标状态已变化，请求没有生效' };
    case 'forbidden':
      return { label: APPROVAL_OUTCOME_LABEL.forbidden, tone: 'err', hint: '操作方缺少该操作所需的授权，已被拦截' };
    case 'rejected':
      if (code === 'CONFIRMATION_REQUIRED') {
        return { label: '待确认', tone: 'sig', hint: '服务端已签发确认挑战，等待核对摘要后确认；这不是拒绝' };
      }
      if (code === 'SANDBOX_MERGE_STALE') {
        return { label: '状态已过期', tone: 'warn', hint: '沙箱产出或目标工作树在确认后发生了变化，按状态过期驳回' };
      }
      return {
        label: APPROVAL_OUTCOME_LABEL.rejected,
        tone: 'err',
        hint: code ? `请求被拒绝（${code}）` : '请求被拒绝',
      };
    default:
      return { label: confirmationCopy(entry.outcome), tone: 'neutral', hint: '未登记的审计结果' };
  }
}

/** 列表中一行的 detail 概要（合入档位、越界文件、两阶段丢弃、错误码等）；完整内容见「记录详情」。 */
export function approvalDetailSummary(entry: ApprovalAuditEntry): string[] {
  const items: string[] = [];
  if (entry.action === 'merge.apply') {
    if (entry.tier === 't3') items.push('越界强制合入 · T3');
    else if (entry.tier === 't2') items.push('常规合入 · T2');
  }
  const detail = asRecord(entry.detail);
  if (!detail) return items;
  if (typeof detail.phase === 'string') {
    items.push(lookup(DISCARD_PHASE_LABEL, detail.phase) ?? `阶段 ${confirmationCopy(detail.phase)}`);
  }
  if (Array.isArray(detail.forcedOutOfScope) && detail.forcedOutOfScope.length > 0) {
    items.push(`越界文件 ${detail.forcedOutOfScope.length} 个`);
  }
  if (typeof detail.choice === 'string') items.push(`选择 ${confirmationCopy(detail.choice)}`);
  if (typeof detail.mergeId === 'string') items.push(`合入记录 ${shorten(detail.mergeId, 12)}`);
  const code = approvalErrorCode(entry);
  if (code) items.push(`错误码 ${code}`);
  if ('previous_value' in detail || 'new_value' in detail) items.push('含变更前后值');
  if (typeof detail.archived_devices === 'number') items.push(`归档设备 ${detail.archived_devices} 台`);
  return items;
}

/** 手机远程请求经过的连接路径（detail.path，经 sanitizeValue 脱敏后展示）；没有时为 null。 */
export function approvalPath(entry: Pick<ApprovalAuditEntry, 'detail'>): string | null {
  const path = asRecord(entry.detail)?.path;
  if (typeof path !== 'string' || path.trim() === '') return null;
  const shown = sanitizeValue(path);
  return typeof shown === 'string' ? (lookup(APPROVAL_PATH_LABEL, shown) ?? shown) : null;
}

function shorten(value: string, length: number): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

/** 哈希摘要：前 12 位 + 省略号（完整值放在 title 中）。 */
export function shortHash(hash: string): string {
  return shorten(hash, 12);
}

/* ───────────────────────── 只读 IPC（防御：命令缺失 / 同步抛错 / 形状不符都转为 AppError） ───────────────────────── */

const isSeq = (value: unknown): boolean =>
  value === null || (typeof value === 'number' && Number.isSafeInteger(value));

function isChainReport(value: unknown): value is AuditChainReport {
  const report = asRecord(value);
  return (
    report !== null &&
    typeof report.checked === 'number' &&
    isSeq(report.head_seq) &&
    isSeq(report.first_broken_seq) &&
    (report.head_hash === null || typeof report.head_hash === 'string')
  );
}

function isApprovalRecord(value: unknown): value is ApprovalAuditRecord {
  const row = asRecord(value);
  const entry = asRecord(row?.entry);
  return (
    row !== null &&
    typeof row.seq === 'number' &&
    typeof row.entry_hash === 'string' &&
    entry !== null &&
    typeof entry.action === 'string' &&
    typeof entry.outcome === 'string'
  );
}

function verifyChain(): Promise<AuditChainReport> {
  return Promise.resolve()
    .then(() => ipc.approvalAuditVerify())
    .then((report: unknown) => {
      if (!isChainReport(report)) {
        throw new AppError('CLIENT_PROTOCOL', '审批哈希链校验报告的形状不符合约定', { detail: { received: typeof report } });
      }
      return report;
    });
}

function listRecords(req: ApprovalAuditListReq): Promise<ApprovalAuditRecord[]> {
  return Promise.resolve()
    .then(() => ipc.approvalAuditList(req))
    .then((rows: unknown) => {
      if (!Array.isArray(rows) || !rows.every(isApprovalRecord)) {
        throw new AppError('CLIENT_PROTOCOL', '审批审计记录的形状不符合约定', {
          detail: { received: Array.isArray(rows) ? 'array' : typeof rows },
        });
      }
      return rows;
    });
}

interface Filters {
  channel: string;
  deviceId: string;
  tier: string;
  outcome: string;
  /** 动作：服务端于分页之前过滤（翻页沿用同一 action），前端不对已加载记录二次筛选。 */
  action: string;
}

const EMPTY_FILTERS: Filters = { channel: '', deviceId: '', tier: '', outcome: '', action: '' };

function toRequest(filters: Filters, beforeSeq?: number): ApprovalAuditListReq {
  const deviceId = filters.deviceId.trim();
  return {
    ...(filters.channel ? { channel: filters.channel } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(filters.tier ? { tier: filters.tier } : {}),
    ...(filters.outcome ? { outcome: filters.outcome } : {}),
    ...(filters.action ? { action: filters.action } : {}),
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    limit: APPROVAL_AUDIT_PAGE_SIZE,
  };
}

/* ───────────────────────── 哈希链徽章 ───────────────────────── */

interface ChainState {
  report: AuditChainReport | null;
  error: AppError | null;
  loading: boolean;
}

function ChainBadge({ chain, onRetry }: { chain: ChainState; onRetry: () => void }) {
  if (chain.loading) {
    return (
      <div className="verify-badge chain-badge is-pending" role="status" data-chain="pending">
        <Icon icon={RotateCw} size="sm" />
        <span className="vb-text">
          <strong>正在校验哈希链…</strong>
          <span className="vb-detail">逐条复算记录哈希并核对前序链接</span>
        </span>
      </div>
    );
  }
  if (chain.error) {
    return (
      <ErrorCard
        compact
        error={chain.error}
        title="无法校验审批哈希链"
        where="审批哈希链校验"
        onRetry={onRetry}
        retryMode="always"
      />
    );
  }
  if (!chain.report) return null;
  const { checked, head_seq: headSeq, head_hash: headHash, first_broken_seq: brokenSeq } = chain.report;
  const head = headHash && (
    <span className="vb-detail">
      头哈希 <code title={headHash}>{shortHash(headHash)}</code>
    </span>
  );
  if (brokenSeq === null) {
    return (
      <div className="verify-badge tone-ok chain-badge" role="status" data-chain="intact">
        <Icon icon={ShieldCheck} size="sm" />
        <span className="vb-text">
          <strong>链完整</strong>
          <span className="vb-detail">
            {headSeq === null
              ? `已校验 ${checked} 条 · 尚无审批记录`
              : `已校验 ${checked} 条 · 最新序号 #${headSeq}`}
          </span>
          {head}
        </span>
      </div>
    );
  }
  return (
    <div className="verify-badge tone-err chain-badge" role="alert" data-chain="broken">
      <Icon icon={ShieldAlert} size="sm" />
      <span className="vb-text">
        <strong>{`链在 seq ${brokenSeq} 处断裂`}</strong>
        <span className="vb-detail">
          {`第 ${brokenSeq} 条记录缺失、被改写或前序链接不符：该记录及之后的审批记录可能已被篡改或损坏，请勿据此下审计结论，并联系维护者核查本机审计库。`}
        </span>
        <span className="vb-detail">
          {`已校验 ${checked} 条 · 最后可信记录 ${headSeq === null ? '无' : `#${headSeq}`}`}
        </span>
        {head}
      </span>
    </div>
  );
}

/* ───────────────────────── 记录行 ───────────────────────── */

function isoTime(ms: number): string | undefined {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function hasDetail(detail: unknown): boolean {
  if (detail === null || detail === undefined) return false;
  const record = asRecord(detail);
  return record === null || Object.keys(record).length > 0;
}

/**
 * 一条审批记录。结果徽标与档位的语义补充（如「待确认 · 这不是拒绝」、档位含义）不只放在 title 上（F06 R1 m6）：
 * 另以视觉隐藏的说明（.sr-only，带 id）紧随其后，并经 aria-describedby 关联，键盘与读屏用户无需悬停即可读到；
 * title 仅保留给指针悬停。
 */
function ApprovalRow({ record, brokenSeq }: { record: ApprovalAuditRecord; brokenSeq: number | null }) {
  const { entry } = record;
  const hintId = useId();
  const outcomeHintId = `${hintId}-outcome`;
  const tierHintId = `${hintId}-tier`;
  const outcome = approvalOutcomeView(entry);
  const summary = approvalDetailSummary(entry);
  const tier = isConfirmTier(entry.tier) ? CONFIRM_TIER_LABEL[entry.tier] : confirmationCopy(entry.tier);
  const tierHint = isConfirmTier(entry.tier) ? CONFIRM_TIER_HINT[entry.tier] : undefined;
  const channel = lookup(CHANNEL_LABEL, entry.channel) ?? confirmationCopy(entry.channel);
  const untrusted = brokenSeq !== null && record.seq >= brokenSeq;
  // 设备名与「已吊销」只读外层展示投影（不参与哈希链）；缺省时回落只显示 entry 中的设备 ID
  const deviceName =
    typeof record.actor_device_name === 'string' && record.actor_device_name.trim() !== '' ? record.actor_device_name : null;
  const device = deviceName ?? entry.actor_device_id;
  const route = approvalPath(entry);
  return (
    <li className={untrusted ? 'approval-row is-untrusted' : 'approval-row'} data-seq={record.seq}>
      <div className="audit-row-head">
        <strong className="approval-title">
          <span className="approval-seq">#{record.seq}</span>
          <span>{approvalActionLabel(entry.action)}</span>
        </strong>
        <span
          className={outcome.tone === 'neutral' ? 'pill-badge' : `pill-badge ${outcome.tone}`}
          title={outcome.hint}
          aria-describedby={outcomeHintId}
        >
          {outcome.label}
        </span>
        <span id={outcomeHintId} className="sr-only" data-testid="approval-outcome-hint">
          {outcome.hint}
        </span>
      </div>
      <p className="approval-meta">
        <time dateTime={isoTime(entry.occurred_at)}>{formatTurnTime(entry.occurred_at)}</time>
        <span className="approval-tier" title={tierHint} aria-describedby={tierHint ? tierHintId : undefined}>
          档位 {tier}
        </span>
        {tierHint && (
          <span id={tierHintId} className="sr-only" data-testid="approval-tier-hint">
            {tierHint}
          </span>
        )}
        <span title={deviceName && entry.actor_device_id ? `设备 ID ${entry.actor_device_id}` : undefined}>
          {channel}
          {device ? ` · 设备 ${device}` : ''}
          {route ? ` · 经 ${route}` : ''}
        </span>
        {record.actor_device_revoked === true && (
          <span className="pill-badge err" data-testid="approval-device-revoked">
            已吊销
          </span>
        )}
        {entry.webauthn_used && (
          <span className="approval-webauthn">
            <Icon icon={Fingerprint} size="xs" />
            已通过 WebAuthn 验证
          </span>
        )}
      </p>
      <p className="approval-target">
        目标 <code className="m4-path">{entry.target_id}</code>
      </p>
      {(summary.length > 0 || untrusted) && (
        <p className="approval-chips">
          {untrusted && (
            <span className="approval-chip is-err">
              {record.seq === brokenSeq ? '哈希校验失败' : '断点之后 · 无法确认'}
            </span>
          )}
          {summary.map((item) => (
            <span key={item} className="approval-chip">
              {item}
            </span>
          ))}
        </p>
      )}
      <p className="approval-hash">
        记录哈希 <code title={record.entry_hash}>{shortHash(record.entry_hash)}</code>
        {entry.request_id && (
          <>
            {' · 请求 '}
            <code title={entry.request_id}>{shorten(entry.request_id, 24)}</code>
          </>
        )}
      </p>
      {hasDetail(entry.detail) && (
        <details className="audit-detail">
          <summary>记录详情</summary>
          <pre tabIndex={0} aria-label="审批记录详情">
            {JSON.stringify(sanitizeValue(entry.detail), null, 2)}
          </pre>
        </details>
      )}
    </li>
  );
}

/* ───────────────────────── 主组件 ───────────────────────── */

export function ApprovalAuditSection() {
  const headingId = useId();
  const [chain, setChain] = useState<ChainState>({ report: null, error: null, loading: true });
  const [chainRevision, setChainRevision] = useState(0);
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [query, setQuery] = useState<{ filters: Filters; revision: number }>({ filters: EMPTY_FILTERS, revision: 0 });
  const [records, setRecords] = useState<ApprovalAuditRecord[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<AppError | null>(null);
  const [moreLoading, setMoreLoading] = useState(false);
  const [moreError, setMoreError] = useState<AppError | null>(null);
  /** 每次从第一页重新查询都换代；续读结果只在代数未变时才追加。 */
  const generation = useRef(0);

  useEffect(() => {
    let current = true;
    setChain((previous) => ({ ...previous, error: null, loading: true }));
    void verifyChain().then(
      (report) => {
        if (current) setChain({ report, error: null, loading: false });
      },
      (failure: unknown) => {
        if (current) setChain({ report: null, error: toAppError(failure), loading: false });
      },
    );
    return () => {
      current = false;
    };
  }, [chainRevision]);

  useEffect(() => {
    generation.current += 1;
    const token = generation.current;
    setLoading(true);
    setError(null);
    setMoreLoading(false);
    setMoreError(null);
    void listRecords(toRequest(query.filters))
      .then(
        (rows) => {
          if (generation.current !== token) return;
          setRecords(rows);
          setHasMore(rows.length >= APPROVAL_AUDIT_PAGE_SIZE);
        },
        (failure: unknown) => {
          if (generation.current !== token) return;
          setRecords([]);
          setHasMore(false);
          setError(toAppError(failure));
        },
      )
      .finally(() => {
        if (generation.current === token) setLoading(false);
      });
    return () => {
      if (generation.current === token) generation.current += 1;
    };
  }, [query]);

  function apply(next: Filters): void {
    setQuery((previous) => ({ filters: { ...next, deviceId: next.deviceId.trim() }, revision: previous.revision + 1 }));
  }

  function change(key: Exclude<keyof Filters, 'deviceId'>, value: string): void {
    const next = { ...draft, [key]: value };
    setDraft(next);
    apply(next);
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    apply(draft);
  }

  async function loadMore(): Promise<void> {
    const last = records.at(-1);
    if (!last || loading || moreLoading) return;
    const token = generation.current;
    setMoreLoading(true);
    setMoreError(null);
    try {
      const rows = await listRecords(toRequest(query.filters, last.seq));
      if (generation.current !== token) return;
      setRecords((previous) => {
        const seen = new Set(previous.map(({ seq }) => seq));
        return [...previous, ...rows.filter(({ seq }) => !seen.has(seq))];
      });
      setHasMore(rows.length >= APPROVAL_AUDIT_PAGE_SIZE);
    } catch (failure) {
      if (generation.current === token) setMoreError(toAppError(failure));
    } finally {
      if (generation.current === token) setMoreLoading(false);
    }
  }

  const brokenSeq = chain.report?.first_broken_seq ?? null;

  return (
    <section className="audit-section approval-audit" aria-labelledby={headingId}>
      <header className="audit-section-head">
        <h4 id={headingId}>审批记录与哈希链</h4>
        <div className="approval-head-tools">
          <span className="pill-badge">只读</span>
          <button
            type="button"
            className="btn-subtle btn-sm"
            disabled={chain.loading}
            onClick={() => setChainRevision((value) => value + 1)}
          >
            <Icon icon={RotateCw} size="xs" />
            重新校验链
          </button>
        </div>
      </header>
      <p className="audit-muted" data-testid="approval-scope">
        显示全部项目的审批与设备操作记录：审批哈希链不按项目拆分，不受「通用审计与复盘」中「仅当前项目」筛选的影响。
      </p>
      <p className="audit-muted">
        每次审批（含待确认、拒绝、越权拦截与幂等重放）都按序号写入防篡改哈希链。此处只能查询与校验，不能修改或删除任何记录。
      </p>
      <ChainBadge chain={chain} onRetry={() => setChainRevision((value) => value + 1)} />

      <form className="audit-filters approval-filters" role="search" aria-label="审批记录筛选" onSubmit={submit}>
        <label className="m4-field">
          来源渠道
          <select className="remedy-input" value={draft.channel} onChange={(event) => change('channel', event.target.value)}>
            <option value="">全部</option>
            {APPROVAL_CHANNELS.map((channel) => (
              <option key={channel} value={channel}>
                {lookup(CHANNEL_LABEL, channel) ?? channel}
              </option>
            ))}
          </select>
        </label>
        <label className="m4-field">
          设备 ID
          <input
            className="remedy-input"
            value={draft.deviceId}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setDraft({ ...draft, deviceId: event.target.value })}
          />
        </label>
        <label className="m4-field">
          档位
          <select className="remedy-input" value={draft.tier} onChange={(event) => change('tier', event.target.value)}>
            <option value="">全部</option>
            {CONFIRM_TIERS.map((tier) => (
              <option key={tier} value={tier}>
                {CONFIRM_TIER_LABEL[tier]}
              </option>
            ))}
          </select>
        </label>
        <label className="m4-field">
          结果
          <select className="remedy-input" value={draft.outcome} onChange={(event) => change('outcome', event.target.value)}>
            <option value="">全部</option>
            {APPROVAL_OUTCOMES.map((outcome) => (
              <option key={outcome} value={outcome}>
                {OUTCOME_FILTER_LABEL[outcome]}
              </option>
            ))}
          </select>
        </label>
        <label className="m4-field">
          动作
          {/* 列表框形式（一次可见多项动作，单选）；选中即按服务端动作名从第一页重新查询 */}
          <select className="remedy-input" size={4} value={draft.action} onChange={(event) => change('action', event.target.value)}>
            <option value="">全部</option>
            {APPROVAL_ACTION_FILTERS.map((action) => (
              <option key={action} value={action}>
                {approvalActionLabel(action)}
              </option>
            ))}
          </select>
        </label>
        <div className="remedy-row approval-search">
          <button type="submit" className="btn-subtle btn-sm">
            <Icon icon={Search} size="xs" />
            查询审批记录
          </button>
        </div>
      </form>

      {loading && records.length === 0 && !error && (
        <p className="audit-muted" role="status">
          正在读取审批记录…
        </p>
      )}
      {error && (
        <ErrorCard compact error={error} where="审批审计记录" onRetry={() => apply(query.filters)} retryMode="always" />
      )}
      {!error && !loading && records.length === 0 && <p className="audit-muted">没有符合条件的审批记录。</p>}
      {!error && records.length > 0 && (
        <ol className="audit-rows approval-rows" aria-label="审批审计记录" aria-busy={loading || moreLoading}>
          {records.map((record) => (
            <ApprovalRow key={record.seq} record={record} brokenSeq={brokenSeq} />
          ))}
        </ol>
      )}
      {moreError && (
        <ErrorCard compact error={moreError} where="审批审计记录 · 加载更多" onRetry={() => void loadMore()} retryMode="always" />
      )}
      {!error && records.length > 0 && (
        <nav className="approval-more" aria-label="审批记录分页">
          <span role="status">
            {loading
              ? '正在刷新…'
              : moreLoading
                ? `已加载 ${records.length} 条 · 正在加载更多…`
                : hasMore
                  ? `已加载 ${records.length} 条`
                  : `已加载 ${records.length} 条 · 已到最早的记录`}
          </span>
          {hasMore && (
            <button
              type="button"
              className="btn-subtle btn-sm"
              disabled={loading || moreLoading}
              onClick={() => void loadMore()}
            >
              <Icon icon={ChevronsDown} size="xs" />
              加载更多
            </button>
          )}
        </nav>
      )}
    </section>
  );
}
