// PathManager（unified-plan §2.3.1 状态机）：
// - Happy Eyeballs：直连候选（WebRTC Direct / Tailnet WSS）并发拨号；中继延后 300 ms 起拨，
//   全部直连候选在此之前失败时立即起拨；先完成「拨号 + 新会话」者胜出，其余连接关闭；
// - 心跳：每 5 s 一次，单次 5 s 未回记 1 次未回，连续 2 次判死并重连；
// - 处于中继时每 15 s 探测直连：先在直连上建立新会话（先建），再关闭中继（后拆）；
// - 换路径 = 新 IK 会话 + companion.hello{afterSeq}，不迁移任何密码状态（由 openSession 钩子负责）；
// - 全部候选失败按 1 s、2 s、4 s、8 s、15 s 退避重试；
// - R2 致命错误：任一候选的 openSession 抛出设备级致命错（isFatal，如 DEVICE_REVOKED / 吊销 / 认证致命拒绝）
//   即立即终止本轮竞速——中止其余拨号、不再起中继、不采纳任何（含随后完成的）赢家、不再直连探活——发 fatal 并
//   stop()；竞速已结束后才到达的致命错同样 stop()；
// - R2 不可重试关闭：已连链路关闭时经 isTerminalClose 判定（中继 4409 replaced / 4403 等，由 dialers.ts 依
//   isRetryableRelayClose 实现），命中即发 fatal 并 stop()，不再退避重连；
// - 物理 / 可控关闭（链路 close、ICE failed）由 Link.onClose 即时判死切换，不等心跳；
// - Phase 1 R2 权威候选：refreshCandidates() 在 companion.paths 更新（含空列表）后立即中止已撤下候选的在途拨号，
//   当前链路所在候选被撤下即判死（withdrawn）；拨号与 openSession 完成时再核对一次，已撤下的候选绝不被采纳；
// - 直连静默丢包：注入 activity 后，直连上存在未决请求或订阅流且连续 1,000 ms 无入站帧时立即发 1 次
//   companion.ping，500 ms 内无回即判死切换（空闲时仍只按 5 s × 2 心跳兜底）。
// 本模块不含任何 I/O：拨号器、会话钩子与时钟全部注入（真实传输见 webrtc-direct / wss / relay 与
// ccp-session.ts，单测由 fake-transport.ts 提供）。

import type { PathCandidate } from '../ccp/bindings/PathCandidate';

export const RELAY_DELAY_MS = 300;
export const HEARTBEAT_INTERVAL_MS = 5_000;
export const HEARTBEAT_MAX_MISSES = 2;
export const DIRECT_PROBE_INTERVAL_MS = 15_000;
export const RETRY_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];
/** 直连静默判定：忙碌时连续无入站帧的时长。 */
export const SILENT_THRESHOLD_MS = 1_000;
/** 静默后应用层探测的应答时限。 */
export const SILENT_PROBE_TIMEOUT_MS = 500;

export type PathKind = 'direct' | 'relay';
export type CandidateTransport = 'webrtc' | 'wss' | 'relay';

const MAILBOX_PATH = /\/v1\/mailbox\/[A-Za-z0-9_-]{22}$/;

/** 中继邮箱候选：L2 以 proto 'wss' + /v1/mailbox/<id> 下发（session.rs），兼容显式 proto 'relay'。 */
export function isRelayCandidate(candidate: PathCandidate): boolean {
  if (candidate.proto === 'relay') return true;
  if (candidate.proto !== 'wss') return false;
  try {
    return MAILBOX_PATH.test(new URL(candidate.url).pathname);
  } catch {
    return false;
  }
}

/** 候选 → 传输类型；未知 proto 返回 null（不拨号）。 */
export function transportOf(candidate: PathCandidate): CandidateTransport | null {
  if (isRelayCandidate(candidate)) return 'relay';
  if (candidate.proto === 'wss') return 'wss';
  if (candidate.proto === 'webrtc' || candidate.proto === 'webrtc-direct') return 'webrtc';
  return null;
}

export function pathKindOf(candidate: PathCandidate): PathKind {
  return isRelayCandidate(candidate) ? 'relay' : 'direct';
}

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 一条已建立的底层链路（DataChannel / WebSocket）。 */
export interface Link {
  readonly candidate: PathCandidate;
  close(): void;
  onClose(listener: () => void): () => void;
}

export interface Dialer<L extends Link = Link> {
  dial(candidate: PathCandidate, signal: AbortSignal): Promise<L>;
}

/** 按候选传输类型分派到三路拨号器；缺失的拨号器（如未下发中继）即拨号失败。 */
export class CompositeDialer<L extends Link = Link> implements Dialer<L> {
  constructor(private readonly dialers: Partial<Readonly<Record<CandidateTransport, Dialer<L>>>>) {}

  dial(candidate: PathCandidate, signal: AbortSignal): Promise<L> {
    const transport = transportOf(candidate);
    const dialer = transport ? this.dialers[transport] : undefined;
    if (!dialer) return Promise.reject(new Error(`no dialer for proto ${candidate.proto}`));
    return dialer.dial(candidate, signal);
  }
}

/** 已连链路以不可重试的关闭码结束（isTerminalClose 命中）：作为 fatal 事件的 error。 */
export class PathTerminatedError extends Error {
  override readonly name = 'PathTerminatedError';
  constructor(readonly candidate: PathCandidate) {
    super(`path closed with a non-retryable code (${candidate.proto})`);
  }
}

/** 忙碌判定（存在未决请求或订阅流）：仅用于直连静默丢包的快速探测。 */
export interface PathActivity {
  busy(): boolean;
}

export interface SessionContext {
  readonly afterSeq: number;
  readonly path: PathKind;
  readonly candidate: PathCandidate;
}

/** 会话钩子：openSession = 新 IK 握手 + companion.hello{afterSeq}；ping = companion.ping。 */
export interface SessionHooks<S, L extends Link = Link> {
  openSession(link: L, context: SessionContext): Promise<S>;
  ping(session: S): Promise<void>;
  closeSession(session: S): void;
}

export type PathState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'connecting'; readonly attempt: number }
  | {
      readonly phase: 'connected';
      readonly path: PathKind;
      readonly candidate: PathCandidate;
      readonly since: number;
    }
  | { readonly phase: 'closed' };

/** 判死原因；withdrawn = 当前链路所在候选已被权威 companion.paths 撤下。 */
export type PathDeadReason = 'heartbeat' | 'link-closed' | 'silent' | 'withdrawn';

function sameCandidate(a: PathCandidate, b: PathCandidate): boolean {
  return a.proto === b.proto && a.url === b.url;
}

export type PathEvent =
  | { readonly type: 'state'; readonly state: PathState }
  | { readonly type: 'dial'; readonly candidate: PathCandidate; readonly probe: boolean }
  | { readonly type: 'heartbeat-miss'; readonly misses: number }
  | { readonly type: 'path-dead'; readonly reason: PathDeadReason }
  | { readonly type: 'switched'; readonly from: PathKind; readonly to: PathKind }
  | { readonly type: 'silent-probe' }
  | { readonly type: 'fatal'; readonly error: unknown };

export interface PathManagerOptions<S, L extends Link = Link> {
  readonly dialer: Dialer<L>;
  readonly hooks: SessionHooks<S, L>;
  readonly candidates: () => readonly PathCandidate[];
  readonly clock?: Clock;
  readonly onEvent?: (event: PathEvent) => void;
  /** 注入后启用直连静默丢包快速探测（T_silent = 1,000 ms、T_probe = 500 ms）。 */
  readonly activity?: PathActivity;
  /** openSession 的设备级致命错误（如设备已吊销）：命中即终止本轮竞速并 stop()，不再退避重连。 */
  readonly isFatal?: (error: unknown) => boolean;
  /** 已连链路关闭时的不可重试判定（如中继 4409 / 4403）：命中即 fatal + stop()，不再退避重连。 */
  readonly isTerminalClose?: (link: L) => boolean;
}

interface Active<S, L extends Link> {
  readonly link: L;
  readonly session: S;
  readonly kind: PathKind;
  readonly detachClose: () => void;
}

interface RaceResult<S, L extends Link> {
  readonly link: L;
  readonly session: S;
  readonly candidate: PathCandidate;
}

/** 一轮竞速的结局：胜出 / 全部失败（可退避重试）/ 设备级致命错（立即停止）。 */
type RaceOutcome<S, L extends Link> =
  | { readonly kind: 'won'; readonly result: RaceResult<S, L> }
  | { readonly kind: 'failed' }
  | { readonly kind: 'fatal'; readonly error: unknown };

export class PathManager<S, L extends Link = Link> {
  private readonly clock: Clock;
  private stateValue: PathState = { phase: 'idle' };
  private active: Active<S, L> | null = null;
  private lastSeq = 0;
  private attempt = 0;
  private generation = 0;
  private readonly timers = new Set<unknown>();
  /** 在途拨号的中止控制器 → 其候选（候选被权威列表撤下时据此立即中止对应拨号）。 */
  private readonly aborts = new Map<AbortController, PathCandidate>();
  private heartbeatTimer: unknown = null;
  private probeTimer: unknown = null;
  private silentTimer: unknown = null;
  private probing = false;

  constructor(private readonly options: PathManagerOptions<S, L>) {
    this.clock = options.clock ?? systemClock;
  }

  /**
   * 当前链路收到任意入站帧（ccp-session 在每条解密成功的消息后调用）：重置直连静默计时。
   * 未注入 activity 时为空操作。
   */
  markInbound(): void {
    if (!this.options.activity || this.active?.kind !== 'direct') return;
    this.armSilentWatch(this.generation);
  }

  get state(): PathState {
    return this.stateValue;
  }

  /** 已确认处理的最大事件序号；换路径后以它作为 companion.hello 的 afterSeq。 */
  get afterSeq(): number {
    return this.lastSeq;
  }

  get session(): S | null {
    return this.active?.session ?? null;
  }

  ackSeq(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError('seq must be a non-negative safe integer');
    if (seq > this.lastSeq) this.lastSeq = seq;
  }

  start(): void {
    if (this.stateValue.phase !== 'idle') return;
    void this.connect();
  }

  stop(): void {
    if (this.stateValue.phase === 'closed') return;
    this.generation += 1;
    this.clearAllTimers();
    for (const controller of this.aborts.keys()) controller.abort();
    this.aborts.clear();
    this.dropActive();
    this.setState({ phase: 'closed' });
  }

  /** 候选仍在当前权威列表中（proto + url 精确相等）。 */
  private allowed(candidate: PathCandidate): boolean {
    return this.options.candidates().some((item) => sameCandidate(item, candidate));
  }

  /**
   * 权威候选列表已更新（companion.paths，含空列表）：已被撤下的候选立即中止在途拨号；当前链路所在候选被撤下
   * 即判死断开（不再在旧中继 / 旧端点上收发），随后只按新列表重连（空列表即不再拨任何端点）。
   */
  refreshCandidates(): void {
    if (this.stateValue.phase === 'closed') return;
    for (const [controller, candidate] of this.aborts) if (!this.allowed(candidate)) controller.abort();
    if (this.active && !this.allowed(this.active.link.candidate)) this.onPathDead('withdrawn');
  }

  /** 立即重试（界面「重新连接」）：仅在连接中（含退避等待）时取消计时与在途拨号并重新竞速。 */
  retryNow(): void {
    if (this.stateValue.phase !== 'connecting') return;
    this.generation += 1;
    this.clearAllTimers();
    for (const controller of this.aborts.keys()) controller.abort();
    this.aborts.clear();
    void this.connect();
  }

  private emit(event: PathEvent): void {
    this.options.onEvent?.(event);
  }

  private setState(state: PathState): void {
    this.stateValue = state;
    this.emit({ type: 'state', state });
  }

  /** 设备级致命错 / 不可重试关闭：发 fatal 后 stop()（已关闭则忽略）。 */
  private failFatal(error: unknown): void {
    if (this.stateValue.phase === 'closed') return;
    this.emit({ type: 'fatal', error });
    this.stop();
  }

  private schedule(ms: number, callback: () => void): unknown {
    const handle = this.clock.setTimeout(() => {
      this.timers.delete(handle);
      callback();
    }, ms);
    this.timers.add(handle);
    return handle;
  }

  private cancel(handle: unknown): void {
    if (handle === null) return;
    this.clock.clearTimeout(handle);
    this.timers.delete(handle);
  }

  private clearAllTimers(): void {
    for (const handle of this.timers) this.clock.clearTimeout(handle);
    this.timers.clear();
    this.heartbeatTimer = null;
    this.probeTimer = null;
    this.silentTimer = null;
  }

  private dropActive(): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    active.detachClose();
    this.options.hooks.closeSession(active.session);
    active.link.close();
  }

  /**
   * 在给定候选上竞速：每个候选「拨号 + openSession」，第一个成功者胜出，其余链路与会话关闭。
   * probe = true 时只拨直连（中继探测期间不再起中继）。任一候选报设备级致命错即以 fatal 立即结束。
   */
  private race(candidates: readonly PathCandidate[], probe: boolean, generation: number): Promise<RaceOutcome<S, L>> {
    const direct = candidates.filter((c) => pathKindOf(c) === 'direct');
    const relay = probe ? [] : candidates.filter((c) => pathKindOf(c) === 'relay');

    return new Promise((resolve) => {
      let settled = false;
      let outstanding = 0;
      let relayLaunched = relay.length === 0;
      let directFailures = 0;
      let relayTimer: unknown = null;
      const controllers: AbortController[] = [];

      const finish = (outcome: RaceOutcome<S, L>): void => {
        if (settled) return;
        settled = true;
        this.cancel(relayTimer);
        for (const controller of controllers) {
          controller.abort();
          this.aborts.delete(controller);
        }
        resolve(outcome);
      };

      const maybeFail = (): void => {
        if (!settled && relayLaunched && outstanding === 0) finish({ kind: 'failed' });
      };

      const launch = (candidate: PathCandidate): void => {
        const controller = new AbortController();
        controllers.push(controller);
        this.aborts.set(controller, candidate);
        outstanding += 1;
        this.emit({ type: 'dial', candidate, probe });
        const kind = pathKindOf(candidate);
        const onFailure = (): void => {
          outstanding -= 1;
          if (kind === 'direct') {
            directFailures += 1;
            if (directFailures === direct.length && !relayLaunched) launchRelay();
          }
          maybeFail();
        };
        this.options.dialer.dial(candidate, controller.signal).then(
          async (link) => {
            if (settled || generation !== this.generation || !this.allowed(candidate)) {
              link.close();
              onFailure();
              return;
            }
            let session: S;
            try {
              session = await this.options.hooks.openSession(link, {
                afterSeq: this.lastSeq,
                path: kind,
                candidate,
              });
            } catch (error) {
              link.close();
              if (this.options.isFatal?.(error)) {
                outstanding -= 1;
                // 设备级致命错：立即终止本轮（中止其余拨号、取消中继延后起拨、不采纳赢家）；
                // 本轮已结束（赢家已采纳或已在退避）时直接停止整个管理器。
                if (settled) this.failFatal(error);
                else finish({ kind: 'fatal', error });
                return;
              }
              onFailure();
              return;
            }
            if (settled || generation !== this.generation || !this.allowed(candidate)) {
              this.options.hooks.closeSession(session);
              link.close();
              onFailure();
              return;
            }
            outstanding -= 1;
            finish({ kind: 'won', result: { link, session, candidate } });
          },
          onFailure,
        );
      };

      const launchRelay = (): void => {
        if (relayLaunched || settled) return;
        relayLaunched = true;
        this.cancel(relayTimer);
        for (const candidate of relay) launch(candidate);
        maybeFail();
      };

      for (const candidate of direct) launch(candidate);
      if (!relayLaunched) {
        if (direct.length === 0) launchRelay();
        else relayTimer = this.schedule(RELAY_DELAY_MS, launchRelay);
      }
      maybeFail();
    });
  }

  /** 丢弃一个不再采纳的竞速赢家（代际已变化）。 */
  private discard(outcome: RaceOutcome<S, L>): void {
    if (outcome.kind === 'won') {
      this.options.hooks.closeSession(outcome.result.session);
      outcome.result.link.close();
    } else if (outcome.kind === 'fatal') {
      this.failFatal(outcome.error);
    }
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    this.attempt += 1;
    this.setState({ phase: 'connecting', attempt: this.attempt });
    const outcome = await this.race(this.options.candidates(), false, generation);
    if (generation !== this.generation) {
      this.discard(outcome);
      return;
    }
    if (outcome.kind === 'fatal') {
      this.failFatal(outcome.error);
      return;
    }
    if (outcome.kind === 'failed') {
      const backoff = RETRY_BACKOFF_MS[Math.min(this.attempt - 1, RETRY_BACKOFF_MS.length - 1)];
      this.schedule(backoff, () => {
        if (generation === this.generation) void this.connect();
      });
      return;
    }
    this.attempt = 0;
    this.adopt(outcome.result);
  }

  private adopt(result: RaceResult<S, L>): void {
    const previous = this.active;
    const kind = pathKindOf(result.candidate);
    const detachClose = result.link.onClose(() => {
      if (this.active?.link !== result.link) return;
      if (this.options.isTerminalClose?.(result.link)) {
        // 不可重试关闭码（如中继 4409 replaced）：停止，不再退避重连。
        this.emit({ type: 'path-dead', reason: 'link-closed' });
        this.failFatal(new PathTerminatedError(result.candidate));
        return;
      }
      this.onPathDead('link-closed');
    });
    this.active = { link: result.link, session: result.session, kind, detachClose };
    // 先建后拆：新会话就位后才关闭旧会话与旧链路。
    if (previous) {
      previous.detachClose();
      this.options.hooks.closeSession(previous.session);
      previous.link.close();
      this.emit({ type: 'switched', from: previous.kind, to: kind });
    }
    this.cancel(this.heartbeatTimer);
    this.cancel(this.probeTimer);
    this.cancel(this.silentTimer);
    this.probeTimer = null;
    this.silentTimer = null;
    this.setState({ phase: 'connected', path: kind, candidate: result.candidate, since: this.clock.now() });
    this.startHeartbeat(this.generation);
    if (kind === 'relay') this.scheduleProbe(this.generation);
    else this.armSilentWatch(this.generation);
  }

  /**
   * 直连静默丢包探测（仅注入 activity 时启用）：忙碌且连续 SILENT_THRESHOLD_MS 无入站帧 →
   * 发 1 次 ping，SILENT_PROBE_TIMEOUT_MS 内无回即判死切换；空闲时只重新计时。
   */
  private armSilentWatch(generation: number): void {
    const activity = this.options.activity;
    if (!activity) return;
    this.cancel(this.silentTimer);
    this.silentTimer = this.schedule(SILENT_THRESHOLD_MS, () => {
      this.silentTimer = null;
      const active = this.active;
      if (generation !== this.generation || active?.kind !== 'direct') return;
      if (!activity.busy()) {
        this.armSilentWatch(generation);
        return;
      }
      let answered = false;
      this.emit({ type: 'silent-probe' });
      this.silentTimer = this.schedule(SILENT_PROBE_TIMEOUT_MS, () => {
        this.silentTimer = null;
        if (generation !== this.generation || answered) return;
        this.onPathDead('silent');
      });
      this.options.hooks.ping(active.session).then(
        () => {
          if (generation !== this.generation) return;
          answered = true;
          this.armSilentWatch(generation);
        },
        () => undefined,
      );
    });
  }

  private startHeartbeat(generation: number): void {
    let misses = 0;
    const tick = (): void => {
      if (generation !== this.generation || !this.active) return;
      const session = this.active.session;
      let answered = false;
      let timedOut = false;
      this.heartbeatTimer = this.schedule(HEARTBEAT_INTERVAL_MS, () => {
        if (generation !== this.generation) return;
        if (answered) {
          tick();
          return;
        }
        timedOut = true;
        misses += 1;
        this.emit({ type: 'heartbeat-miss', misses });
        if (misses >= HEARTBEAT_MAX_MISSES) this.onPathDead('heartbeat');
        else tick();
      });
      this.options.hooks.ping(session).then(
        () => {
          if (timedOut) return;
          answered = true;
          misses = 0;
        },
        () => undefined,
      );
    };
    tick();
  }

  private scheduleProbe(generation: number): void {
    this.probeTimer = this.schedule(DIRECT_PROBE_INTERVAL_MS, () => {
      if (generation !== this.generation || this.active?.kind !== 'relay') return;
      void this.probeDirect(generation);
    });
  }

  private async probeDirect(generation: number): Promise<void> {
    if (this.probing) return;
    this.probing = true;
    try {
      const direct = this.options.candidates().filter((c) => pathKindOf(c) === 'direct');
      const outcome: RaceOutcome<S, L> = direct.length
        ? await this.race(direct, true, generation)
        : { kind: 'failed' };
      if (outcome.kind === 'fatal') {
        // 探活中报设备级致命错：停止整个管理器（不再继续直连探活）。
        this.failFatal(outcome.error);
        return;
      }
      if (generation !== this.generation || this.active?.kind !== 'relay') {
        this.discard(outcome);
        return;
      }
      if (outcome.kind === 'won') {
        this.generation += 1;
        this.adopt(outcome.result);
      } else {
        this.scheduleProbe(generation);
      }
    } finally {
      this.probing = false;
    }
  }

  private onPathDead(reason: PathDeadReason): void {
    this.emit({ type: 'path-dead', reason });
    this.generation += 1;
    this.clearAllTimers();
    this.dropActive();
    void this.connect();
  }
}
