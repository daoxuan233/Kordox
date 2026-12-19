import type { ApprovalAuditListReq, ApprovalAuditRecord, AuditChainReport, ConfirmGate } from '../types';
import { sha256Hex } from './fixtures';

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * confirm::require 的 mock 复刻：摘要 = sha256("kordox.confirm_gate.v1\x1f" + JCS({ reason, tier, payload }))。
 * 缺少门票 → CONFIRMATION_REQUIRED；门票与本次操作不符 → CONFIRM_DIGEST_MISMATCH（detail 均带新挑战）。
 * `summary` 为服务端短摘要（缺省为通用文案）；`extra` 为挑战之外的附加诊断字段（如放置规则 ID）。
 */
export function requireGate(
  reason: ConfirmGate['reason'],
  payload: unknown,
  supplied?: ConfirmGate,
  summary = '请确认本次操作',
  extra: Record<string, unknown> = {},
) {
  const tier = 't2';
  const digest = sha256Hex('kordox.confirm_gate.v1\x1f' + canonical({ reason, tier, payload }));
  if (supplied?.digest === digest && supplied.reason === reason) return;
  throw { code: supplied ? 'CONFIRM_DIGEST_MISMATCH' : 'CONFIRMATION_REQUIRED', message: summary,
    detail: { ...extra, reason, tier, summary, digest }, retryable: false };
}

export function approvalHistory() {
  const rows: ApprovalAuditRecord[] = [];
  const zero = '0'.repeat(64);
  const hash = (prev: string, entry: ApprovalAuditRecord['entry']) =>
    sha256Hex('kordox.approval_audit.v1\x1f' + prev + '\x1f' + canonical(entry));
  function record(action: string, target: string, tier: string, outcome: string, detail: unknown, request: string | null = null) {
    const genesis = rows.length === 0;
    const entry = { action, target_id: target, tier, outcome, detail: structuredClone(detail), actor_kind: genesis ? 'system' : 'user',
      channel: genesis ? 'system' : 'desktop', actor_device_id: null, webauthn_used: false, request_id: request, occurred_at: Date.now() };
    const prev_hash = rows.at(-1)?.entry_hash ?? zero;
    rows.push({ seq: rows.length + 1, prev_hash, entry_hash: hash(prev_hash, entry), entry });
    return rows.length;
  }
  record('audit_chain_initialized', 'schema:0007', 't0', 'succeeded', { archived_devices: 0 });
  return {
    record,
    list: (q: ApprovalAuditListReq) => rows.filter(({ seq, entry: e }) => (q.beforeSeq == null || seq < q.beforeSeq)
      && (q.action == null || q.action === e.action)
      && (q.outcome == null || q.outcome === e.outcome) && (q.tier == null || q.tier === e.tier)
      && (q.channel == null || q.channel === e.channel) && (q.deviceId == null || q.deviceId === e.actor_device_id))
      .reverse().slice(0, Math.max(0, Math.min(q.limit ?? 50, 500))),
    verify(): AuditChainReport {
      const result: AuditChainReport = { checked: 0, head_seq: null, head_hash: null, first_broken_seq: null };
      for (const row of rows) {
        result.checked++;
        if (row.seq !== result.checked || row.prev_hash !== (result.head_hash ?? zero) ||
            row.entry_hash !== hash(row.prev_hash, row.entry)) { result.first_broken_seq = result.checked; break; }
        result.head_seq = row.seq;
        result.head_hash = row.entry_hash;
      }
      return result;
    },
  };
}
