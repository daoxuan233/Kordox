// test_gateway 子进程与其两个回环 HTTP 通道（M2-B08·FIX-1，RQ-10 = A+）：
// - 拉起：--tls --rp-id pwa-preview.example.com --allowed-origin <含端口的 PWA 源> --fixtures <一次性夹具目录>
//   [--relay-url ws://127.0.0.1:<本轮 kordox-relay>] --seed <确定性种子>；夹具目录预置运行期生成的
//   tailnet / relay 证书与 PKCS#8 私钥（与 PWA 静态源同一身份），就绪行里的两个 SPKI 指纹必须与之相等；
// - 首行 stdout 为就绪 JSON（含一次性配对码 pairingOffer，绝不落日志）；核对码打印在 stderr（不落日志），
//   测试比对手机端核对码后把同一 6 位写入 stdin；stdin EOF 即优雅停机；
// - 控制口（POST /control/*）只操控场景，观测口（GET /observe/*）只读；两口均为回环 HTTP/1.1、无 Origin 头。

import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RUN_DIR, RP_ID } from './paths';
import { launch, type ManagedProcess } from './processes';
import { installGatewayIdentity, type TlsIdentity } from './tls';

export interface PathCandidateWire {
  readonly proto: string;
  readonly url: string;
}

export interface PairingOffer {
  readonly v: number;
  readonly id: string;
  readonly psk: string;
  readonly exp: number;
  readonly candidates: readonly PathCandidateWire[];
}

export interface GatewayReady {
  readonly ready: true;
  readonly tailnetUrl: string;
  readonly seed: number;
  readonly pairingOffer: PairingOffer;
  readonly controlUrl: string;
  readonly observeUrl: string;
  readonly relayWssUrl: string | null;
  readonly certs: { readonly tailnetSpki: string | null; readonly relaySpki: string | null };
}

export interface HttpOutcome {
  readonly status: number;
  readonly json: unknown;
}

export interface RelayRoleRow {
  readonly round: number;
  readonly role: 'gw' | 'app';
  readonly mailboxHash: string;
  readonly connections: number;
  readonly forwardedFrames: number;
}

export interface RelaySnapshot {
  readonly round: number;
  readonly connections: number;
  readonly forwardedFrames: number;
  readonly byMailboxHash: readonly { readonly mailboxHash: string; readonly connections: number; readonly forwardedFrames: number }[];
  readonly byRole: readonly RelayRoleRow[];
}

export interface AuditRecord {
  readonly seq: number;
  readonly requestId: string | null;
  readonly action: string | null;
  readonly targetId: string | null;
  readonly outcome: string | null;
  readonly code: string | null;
  readonly reason: string | null;
  readonly tier: string | null;
  readonly actorDeviceId: string | null;
  readonly channel: string | null;
  readonly webauthnUsed: boolean;
  readonly occurredAt: number;
}

export interface AuditSnapshot {
  readonly counts: Readonly<Record<string, number>>;
  readonly committedWrites: Readonly<Record<string, number>>;
  readonly businessWrites: number;
  readonly records: readonly AuditRecord[];
  readonly branches: Readonly<Record<string, number>>;
  readonly decisions: readonly Record<string, unknown>[];
  readonly sandbox_merges: readonly Record<string, unknown>[];
  readonly orchestration_runs: readonly Record<string, unknown>[];
  readonly companion_devices: readonly Record<string, unknown>[];
}

export interface GatewayStatus {
  readonly nowMs: number;
  readonly status: Readonly<Record<string, unknown>>;
  readonly sessions: readonly { readonly id: string; readonly deviceId: string; readonly path: string }[];
  readonly rpId: string;
  readonly allowedOrigins: readonly string[];
  readonly pairingPending: boolean;
  readonly projectId: string;
}

export interface DecisionFixture {
  readonly ok: true;
  readonly projectId: string;
  readonly runId: string;
  readonly decisionId: string;
  readonly state: 'pending';
  readonly rev: number;
}

export interface MergeFixture {
  readonly ok: true;
  readonly projectId: string;
  readonly runId: string;
  readonly taskCardId: string;
  readonly state: 'pendingMerge' | 'merged';
  readonly mergeId?: string;
}

/** POST /control/decision {kind: "worktree"}：已完成运行 + 真实 git worktree（project_worktrees 行）。 */
export interface WorktreeFixture {
  readonly ok: true;
  readonly projectId: string;
  readonly runId: string;
  readonly worktreeId: string;
  readonly state: 'worktree';
}

/** POST /control/decision {kind: "interruptedApplying"}：停在 applying 的合入记录（桌面侧崩溃中断）。 */
export interface InterruptedMergeFixture {
  readonly ok: true;
  readonly projectId: string;
  readonly runId: string;
  readonly taskCardId: string;
  readonly mergeId: string;
  readonly interruptedMergeId: string;
  readonly state: 'interrupted_applying';
}

/** POST /control/decision {kind: "budgetWarn" | "budgetExceeded"}：真实 span_usage 经生产预算闸门落库。 */
export interface BudgetFixture {
  readonly ok: true;
  readonly projectId: string;
  readonly runId: string;
  readonly state: 'budgetWarn' | 'budgetExceeded';
  readonly consumedTokens: number;
  readonly maxTokens: number;
  /** 仅 budgetExceeded：待处理的 budget_exceeded 决策。 */
  readonly decisionId?: string;
  readonly rev?: number;
}

/** POST /control/device：电脑端下发开关（同步写 device.updated 并重签已建会话）。 */
export interface DeviceDispatchAck {
  readonly ok: true;
  readonly deviceId: string;
  readonly allowTaskDispatch: boolean;
}

/** GET /observe/confirm-code：电脑屏幕上当前显示的部分 T3 4 位确认码（120 s 内有效；无则 null）。 */
export interface ConfirmCodeObservation {
  readonly code: string;
  readonly requestId: string;
  readonly createdAtMs: number;
}

/** 回环 HTTP/1.1 JSON 请求（不经代理、不复用连接、不带 Origin）。 */
export function httpJson(url: string, method: 'GET' | 'POST', body?: unknown, timeoutMs = 20_000): Promise<HttpOutcome> {
  const target = new URL(url);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method,
        agent: false,
        headers: payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = { error: 'non-JSON response' };
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${target.pathname} timed out`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function isReady(value: unknown): value is GatewayReady {
  if (typeof value !== 'object' || value === null) return false;
  const ready = value as Partial<GatewayReady>;
  return (
    ready.ready === true &&
    typeof ready.tailnetUrl === 'string' &&
    typeof ready.controlUrl === 'string' &&
    typeof ready.observeUrl === 'string' &&
    typeof ready.pairingOffer === 'object' &&
    ready.pairingOffer !== null &&
    typeof ready.certs === 'object' &&
    ready.certs !== null
  );
}

export interface GatewayOptions {
  readonly bin: string;
  readonly label: string;
  /** 含端口的 PWA 源（https://pwa-preview.example.com:<port>）。 */
  readonly origin: string;
  readonly identity: TlsIdentity;
  readonly relayUrl?: string;
  readonly seed?: number;
}

const SAS_LINE = /^Pairing SAS: (\d{6})$/;

export class TestGateway {
  private sasValue: Promise<string> | null = null;

  private constructor(
    readonly label: string,
    readonly process: ManagedProcess,
    readonly ready: GatewayReady,
    readonly fixturesDir: string,
  ) {}

  static async start(options: GatewayOptions): Promise<TestGateway> {
    const fixturesDir = join(RUN_DIR, `gw-${options.label}-${randomBytes(4).toString('hex')}`);
    mkdirSync(fixturesDir, { recursive: true });
    installGatewayIdentity(fixturesDir, options.identity);
    const args = [
      '--tls',
      '--rp-id',
      RP_ID,
      '--allowed-origin',
      options.origin,
      '--fixtures',
      fixturesDir,
      '--seed',
      String(options.seed ?? 1),
    ];
    if (options.relayUrl) args.push('--relay-url', options.relayUrl);
    let first = true;
    const child = launch(`test_gateway(${options.label})`, options.bin, args, {
      logName: `gateway-${options.label}.log`,
      redact: (stream, line) => {
        // 首行就绪 JSON 含一次性配对码：只记一行占位；核对码与任何疑似配对 / 中继凭据的行一律不落盘。
        if (stream === 'stdout' && first) {
          first = false;
          return '<ready line withheld>';
        }
        if (SAS_LINE.test(line.trim()) || /psk|pairingOffer|mailbox|proof/i.test(line)) return null;
        return line;
      },
    });
    let line: string;
    try {
      line = await child.waitForLine('stdout', (text) => text.trim().startsWith('{'), 90_000, 'the ready line');
    } catch (error) {
      await child.stop(1_000);
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await child.stop(1_000);
      throw new Error('test_gateway ready line is not JSON');
    }
    if (!isReady(parsed)) {
      await child.stop(1_000);
      throw new Error('test_gateway ready line lacks required fields');
    }
    const gateway = new TestGateway(options.label, child, parsed, fixturesDir);
    gateway.sasValue = child
      .waitForLine('stderr', (text) => SAS_LINE.test(text.trim()), 10 * 60_000, 'the pairing SAS')
      .then((text) => (SAS_LINE.exec(text.trim()) as RegExpExecArray)[1]);
    gateway.sasValue.catch(() => undefined);
    return gateway;
  }

  /** 网关在 stderr 打印的 6 位核对码（手机完成第 3 条握手消息后出现）。 */
  pairingSas(): Promise<string> {
    if (!this.sasValue) return Promise.reject(new Error('gateway not started'));
    return this.sasValue;
  }

  /** 电脑端确认：把核对一致的 6 位写入 stdin（不一致的值即拒绝配对）。 */
  confirmPairing(sas: string): void {
    this.process.writeLine(sas);
  }

  async controlRaw(path: string, body: Record<string, unknown> = {}): Promise<HttpOutcome> {
    return httpJson(`${this.ready.controlUrl}${path}`, 'POST', body);
  }

  async control<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
    const outcome = await this.controlRaw(path, body);
    if (outcome.status !== 200) throw new Error(`POST ${path} -> ${outcome.status} ${JSON.stringify(outcome.json)}`);
    return outcome.json as T;
  }

  async observeRaw(pathAndQuery: string): Promise<HttpOutcome> {
    return httpJson(`${this.ready.observeUrl}${pathAndQuery}`, 'GET');
  }

  async observe<T>(pathAndQuery: string): Promise<T> {
    const outcome = await this.observeRaw(pathAndQuery);
    if (outcome.status !== 200) throw new Error(`GET ${pathAndQuery} -> ${outcome.status} ${JSON.stringify(outcome.json)}`);
    return outcome.json as T;
  }

  createDecision(): Promise<DecisionFixture> {
    return this.control<DecisionFixture>('/control/decision', { kind: 'decision' });
  }

  resolveDecision(decisionId: string, rev = 0): Promise<{ ok: true; decisionId: string; runId: string; requestId: string; state: string }> {
    return this.control('/control/decision', { decisionId, rev });
  }

  createMerge(kind: 'pendingMerge' | 'merged', outOfScopeCount = 0): Promise<MergeFixture> {
    return this.control<MergeFixture>('/control/decision', kind === 'pendingMerge' ? { kind, outOfScopeCount } : { kind });
  }

  createWorktree(): Promise<WorktreeFixture> {
    return this.control<WorktreeFixture>('/control/decision', { kind: 'worktree' });
  }

  createInterruptedMerge(): Promise<InterruptedMergeFixture> {
    return this.control<InterruptedMergeFixture>('/control/decision', { kind: 'interruptedApplying' });
  }

  createBudget(kind: 'budgetWarn' | 'budgetExceeded'): Promise<BudgetFixture> {
    return this.control<BudgetFixture>('/control/decision', { kind });
  }

  /** 电脑端打开 / 关闭本设备的手机下发开关（缺省作用于唯一已配对设备）。 */
  setTaskDispatch(allowTaskDispatch: boolean, deviceId?: string): Promise<DeviceDispatchAck> {
    return this.control<DeviceDispatchAck>('/control/device', deviceId ? { allowTaskDispatch, deviceId } : { allowTaskDispatch });
  }

  tailnet(mode: 'normal' | 'blackhole' | 'close'): Promise<{ ok: true; mode: string }> {
    return this.control('/control/tailnet', { mode });
  }

  relay(enabled: boolean, relayUrl?: string): Promise<{ ok: true; enabled: boolean; relayWssUrl: string | null; certs: GatewayReady['certs'] }> {
    return this.control('/control/relay', relayUrl ? { enabled, relayUrl } : { enabled });
  }

  resetRelayCounters(): Promise<{ ok: true; round: number }> {
    return this.control('/control/relay/reset-counters', {});
  }

  advanceClock(deltaMs: number): Promise<{ ok: true; nowMs: number }> {
    return this.control('/control/clock/advance', { deltaMs });
  }

  revoke(deviceId: string): Promise<{ ok: true }> {
    return this.control('/control/revoke', { deviceId });
  }

  status(): Promise<GatewayStatus> {
    return this.observe<GatewayStatus>('/observe/status');
  }

  relayStats(): Promise<RelaySnapshot> {
    return this.observe<RelaySnapshot>('/observe/relay');
  }

  /** 只读：电脑屏幕上当前的 4 位确认码（部分 T3 第一段签发时生成；不落任何日志）。 */
  observeConfirmCode(): Promise<ConfirmCodeObservation | null> {
    return this.observe<ConfirmCodeObservation | null>('/observe/confirm-code');
  }

  /** Read only the disposable fixture's path so the test can verify files on disk. */
  projectRoot(projectId: string): string {
    return this.readFixture((db) => {
      const root = db.prepare('SELECT root_path FROM projects WHERE id = ?').get(projectId)?.root_path;
      if (typeof root !== 'string' || !root) throw new Error('Missing gateway fixture project root');
      return root;
    });
  }

  private readFixture<T>(read: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(join(this.fixturesDir, 'test.sqlite3'), { readOnly: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  }

  /** 审计与真实落库计数；filter 只用 requestId / action（服务端只认这两个键）。 */
  async audit(filter: { readonly requestId?: string; readonly action?: string } = {}): Promise<AuditSnapshot> {
    const query = new URLSearchParams();
    if (filter.requestId !== undefined) query.set('requestId', filter.requestId);
    if (filter.action !== undefined) query.set('action', filter.action);
    const text = query.toString();
    const audit = await this.observe<AuditSnapshot>(`/observe/audit${text ? `?${text}` : ''}`);
    const chats =
      filter.action === 'run.start' && filter.requestId !== undefined
        ? audit.records.filter((record) => record.outcome === 'succeeded' && record.targetId !== null)
        : [];
    if (!audit.decisions.length && !audit.orchestration_runs.length && !chats.length) return audit;

    // Supplement the HTTP projection using only the selected rows in the read-only fixture DB.
    return this.readFixture((db) => {
      const decision = db.prepare('SELECT resolved_at AS resolvedAt FROM decisions WHERE id = ?');
      const run = db.prepare('SELECT budget_json AS budgetJson FROM orchestration_runs WHERE id = ?');
      // A quick ask in a new session writes a chat turn, not an orchestration run.
      const turns = db.prepare('SELECT count(*) AS n FROM turns WHERE session_id = ?');
      return {
        ...audit,
        decisions: audit.decisions.map((row) => ({ ...row, ...decision.get(row.id as string) })),
        orchestration_runs: audit.orchestration_runs.map((row) => ({ ...row, ...run.get(row.id as string) })),
        businessWrites: chats.length
          ? chats.reduce((count, record) => count + Number(turns.get(record.targetId)?.n), 0)
          : audit.businessWrites,
      };
    });
  }

  /** 只取全局计数（按一个必不存在的 requestId 过滤，避免拉回全部审计行）。 */
  async counts(): Promise<Pick<AuditSnapshot, 'counts' | 'committedWrites' | 'businessWrites'>> {
    const snapshot = await this.audit({ requestId: 'e2e-none' });
    return { counts: snapshot.counts, committedWrites: snapshot.committedWrites, businessWrites: snapshot.businessWrites };
  }

  async stop(): Promise<void> {
    await this.process.stop(10_000);
    if (!process.env.KORDOX_E2E_KEEP_FIXTURES) rmSync(this.fixturesDir, { recursive: true, force: true, maxRetries: 3 });
  }
}
