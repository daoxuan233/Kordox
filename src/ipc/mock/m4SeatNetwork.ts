/**
 * 开发态 mock：席位级联网策略（seat_network_get / seat_network_set，V1.2 BE-N5）。
 *
 * - 语义近似 crates/arr-kernel/src/approval/{grants.rs, service.rs} 与 src-tauri/src/ipc/commands/seat_network.rs：
 *   四档 off / api（默认）/ allowlist（T2）/ open（T3）。allowlist 需 1–128 个精确 DNS 主机名（与后端
 *   `normalize_proxy_host` 同一规则：去首尾空白与末尾点、转小写、拒绝 IP 字面量 / 通配符 / 端口 / 非 ASCII），
 *   归一化后排序去重；其余档位 hosts 必须为空，否则 INVALID_ARGUMENT。
 * - allowlist / open 首次提交（不带 confirm）→ CONFIRMATION_REQUIRED（detail = { reason: network_access, tier, summary, digest }）；
 *   只有同一 requestId + 相同参数携带门票重试才生效；门票与本次变更不符 → CONFIRM_DIGEST_MISMATCH；
 *   off / api 携带 confirm 同样按 CONFIRM_DIGEST_MISMATCH 拒绝；已成功使用过的 requestId 再次提交 → IDEMPOTENCY_CONFLICT。
 * - 挑战摘要绑定「上一次变更」的审计序号：期间任何一次成功变更都会让旧门票失效。
 * - enforcement 是载体的实时属性，从不随档位持久化：mock 以固定表模拟（本机 claude → proxy、本机 codex → native-flag，
 *   其余一律 none = 不受控），供界面覆盖三种执行方式。
 * - 这是开发态模拟，**不是事实来源**。
 */

import type {
  ConfirmGate,
  ErrorCode,
  NetworkEnforcement,
  NetworkLevel,
  SeatNetworkGetReq,
  SeatNetworkSetReq,
  SeatNetworkView,
  SeatRef,
} from '../types';
import { canonical, type approvalHistory } from './approval';
import { sha256Hex } from './fixtures';

type Fail = (code: ErrorCode, message: string, detail?: unknown) => never;

const LEVELS: readonly NetworkLevel[] = ['off', 'api', 'allowlist', 'open'];
const GATED_TIER: Partial<Record<NetworkLevel, 't2' | 't3'>> = { allowlist: 't2', open: 't3' };
const HOSTS_MAX = 128;
const ID_MAX = 512;

/** 开发态载体表：只有这里列出的本机席位模拟「可强制执行」，其余一律如实返回 none。 */
const MOCK_ENFORCEMENT: Readonly<Record<string, NetworkEnforcement>> = {
  claude: 'proxy',
  codex: 'native-flag',
};

/** = arr_kernel_api::sandbox::normalize_proxy_host（输入先去首尾空白）。 */
export function normalizeMockHost(raw: string): string | null {
  const trimmed = raw.trim();
  const host = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
  if (host === '' || host.length > 253 || !/^[\x20-\x7e]*$/.test(host)) return null;
  for (const label of host.split('.')) {
    if (label === '' || label.length > 63 || label.startsWith('-') || label.endsWith('-') || !/^[A-Za-z0-9-]+$/.test(label)) {
      return null;
    }
  }
  const lower = host.toLowerCase();
  const last = lower.slice(lower.lastIndexOf('.') + 1);
  if (/^\d+$/.test(last) || /^0x[0-9a-f]*$/.test(last)) return null;
  return lower;
}

interface StoredPolicy {
  level: NetworkLevel;
  hosts: string[];
  auditSeq: number;
}

export function createSeatNetworkMock(fail: Fail, approvals: ReturnType<typeof approvalHistory>) {
  const policies = new Map<string, StoredPolicy>();
  /** 每个作用域最近一次成功变更的审计序号（挑战摘要绑定它）。 */
  const lastChange = new Map<string, number>();
  const usedRequests = new Set<string>();

  /** = Rust `char::is_control`（C0、DEL 与 C1 控制字符）。 */
  const hasControl = (id: string): boolean =>
    Array.from(id).some((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f);
    });

  function checkSeat(seat: unknown): SeatRef {
    const value = (seat ?? {}) as Partial<SeatRef>;
    const ids = [value.executableId, value.aliasId, value.deviceId];
    if (
      ids.some((id) => typeof id !== 'string' || id === '' || id.trim() !== id || id.length > ID_MAX || hasControl(id)) ||
      String(value.executableId).includes('/') ||
      String(value.deviceId).includes('@')
    ) {
      return fail('INVALID_ARGUMENT', 'Invalid network seat');
    }
    return { executableId: value.executableId!, aliasId: value.aliasId!, deviceId: value.deviceId! };
  }

  const scopeOf = (seat: SeatRef): string => `${seat.executableId}/${seat.aliasId}@${seat.deviceId}`;

  const enforcementOf = (seat: SeatRef): NetworkEnforcement =>
    seat.deviceId === 'local' ? (MOCK_ENFORCEMENT[seat.executableId] ?? 'none') : 'none';

  function view(seat: SeatRef): SeatNetworkView {
    const stored = policies.get(scopeOf(seat));
    const result: SeatNetworkView = {
      level: stored?.level ?? 'api',
      hosts: [...(stored?.hosts ?? [])],
      enforcement: enforcementOf(seat),
    };
    if (stored && GATED_TIER[stored.level]) result.grantAuditSeq = stored.auditSeq;
    return result;
  }

  function normalizePolicy(level: unknown, hosts: unknown): { level: NetworkLevel; hosts: string[] } {
    const invalid = (): never => fail('INVALID_ARGUMENT', 'Expected 1-128 exact DNS hosts for allowlist and none for other levels');
    if (!LEVELS.includes(level as NetworkLevel)) return fail('INVALID_ARGUMENT', 'Unknown network level');
    if (!Array.isArray(hosts)) return invalid();
    const min = level === 'allowlist' ? 1 : 0;
    const max = level === 'allowlist' ? HOSTS_MAX : 0;
    if (hosts.length < min || hosts.length > max) return invalid();
    const normalized = hosts.map((host) => (typeof host === 'string' ? normalizeMockHost(host) : null));
    if (normalized.some((host) => host === null)) return invalid();
    return { level: level as NetworkLevel, hosts: [...new Set(normalized as string[])].sort() };
  }

  function requireNetworkGate(tier: 't2' | 't3', payload: unknown, summary: string, supplied?: ConfirmGate): void {
    const reason = 'network_access' as const;
    const digest = sha256Hex('kordox.confirm_gate.v1\x1f' + canonical({ reason, tier, payload }));
    if (supplied?.reason === reason && supplied.digest === digest) return;
    fail(supplied ? 'CONFIRM_DIGEST_MISMATCH' : 'CONFIRMATION_REQUIRED', summary, { reason, tier, summary, digest });
  }

  return {
    seat_network_get: (req: SeatNetworkGetReq): SeatNetworkView => view(checkSeat(req?.seat)),

    seat_network_set: (req: SeatNetworkSetReq): SeatNetworkView => {
      const requestId = req?.requestId;
      if (typeof requestId !== 'string' || requestId.trim() === '' || Array.from(requestId).length > 128) {
        return fail('INVALID_ARGUMENT', 'Invalid approval request ID');
      }
      const seat = checkSeat(req.seat);
      const policy = normalizePolicy(req.level, req.hosts);
      if (usedRequests.has(requestId)) return fail('IDEMPOTENCY_CONFLICT', 'Request ID belongs to a different operation');
      const scope = scopeOf(seat);
      const tier = GATED_TIER[policy.level];
      const payload = {
        seat, scope, requestId, previousAuditSeq: lastChange.get(scope) ?? null,
        new_value: policy, reason: tier ? 'network_access' : null,
      };
      if (tier) {
        const summary = policy.level === 'open'
          ? `Allow persistent open network access for ${scope}?`
          : `Allow ${scope} persistent access to these additional hosts: ${policy.hosts.join(', ')}?`;
        requireNetworkGate(tier, payload, summary, req.confirm);
      } else if (req.confirm) {
        return fail('CONFIRM_DIGEST_MISMATCH', 'Unexpected network confirmation');
      }
      const seq = approvals.record('seat.network_access', scope, tier ?? 't1', 'succeeded', payload, requestId);
      usedRequests.add(requestId);
      lastChange.set(scope, seq);
      policies.set(scope, { ...policy, auditSeq: seq });
      return view(seat);
    },
  };
}
