// live 入口轻量层（Stage 1B-1 / 1B-2）：只放状态与路由，重型逻辑一律在懒块 ./live-runtime.js 中（按需 import()）。
// - 状态：liveConnectionStore（连接 / 路径）、liveAuthStore（配对 / 吊销 / 档位）、liveSignStore（两段式签批进度，
//   awaiting-user 时携带经本地核验的只读视图 PreparedConfirmation）、inboxFeedStore（ui-state.ts，afterSeq 增量）；
//   Stage 1B-2 追加屏级只读状态：liveDeviceStore（hello.device）、liveStaleStore（DECISION_STALE 原始明细）、
//   liveResumeStore（建连次数 / 续传起点 / gap 全量刷新计数）、liveReachStore（连接中超时的「需同网或开启中继」提示）；
//   全部经 createStore 持有，屏组件经 useStore 取普通值；
// - IX-3：effectFor(action) 把 ccp/errors.ts 的界面动作映射为界面效果（提示 / 跳转 / 刷新），applyEffect 执行；
//   DEVICE_REVOKED（经认证的撤权）→ 回到配对页；SESSION_EXPIRED 由运行时静默重握手，界面无感；
// - 本模块对 ./live-runtime 只有类型引用与一处动态 import()，入口包体不含运行时、传输与 Noise 实现。
// - Phase 1 R2：会话代次 sessionGen 随配对建立 / 撤权 / 自吊销封禁 / 复位同步递增，界面层在每次 await 前后比对，
//   不符即丢弃结果与错误；sealLive() 在用户确认自吊销时同步封禁常规操作与签署；「已刷新」类提示只在收到刷新后的
//   收件箱结果之后才给出（失败另行提示），抢批回执的 refreshed 标记同口径。
// - Phase 1 R3：advanceLiveSession() 供界面层统一复位同步递增会话代次；抢批回执的刷新结果严格按回执令牌（token）写回
//   ——旧刷新绝不标记新回执，刷新失败落为 failed（不再停在「正在刷新」）。
// - Phase 1 R4：启动纪元 startEpoch 随 stopLive() / 撤权 / 自吊销封禁 / 复位同步递增；startLive() 的失败出口先比对纪元，
//   等待期间已停止 / 撤权 / 复位即静默返回（'stopped' / 'revoked'），绝不把已停止或已清空的界面改写成 error。

import type { CompanionDevice } from '../ccp/bindings/CompanionDevice';
import type { CompanionHelloResult } from '../ccp/bindings/CompanionHelloResult';
import type { DecisionStaleDetail } from '../ccp/bindings/DecisionStaleDetail';
import { DESKTOP_ONLY_MESSAGE, type CcpErrorAction, type RevocationSignal } from '../ccp/errors';
import type { PreparedConfirmation } from '../crypto/webauthn';
import { currentConfig } from './config';
import { mergeInboxEvents } from './inbox';
import type { LiveConnectionUpdate, LiveRuntime, LiveRuntimeOptions, LiveSigningUpdate, LiveSink } from './live-runtime';
import { go, type RouteId } from './router';
import { createStore, type Store } from './store';
import { enterLiveInbox, inboxFeedStore, showToast } from './ui-state';

/** 与 companion/package.json 的 version 一致（单测断言），随 companion.hello 上报。 */
export const CLIENT_VERSION = '0.2.1-public';
export const LIVE_FEATURES: readonly string[] = ['inbox'];

export const REVOKED_MESSAGE = '本设备已被移除，请重新扫码配对';
/** 连接中持续该时长仍未连上即提示「需与电脑同网或开启中继」（V-02 要求 10 s 内出现）。 */
export const UNREACHABLE_HINT_MS = 8_000;

export type LivePhase = 'off' | 'loading' | 'unpaired' | 'connecting' | 'connected' | 'closed' | 'revoked' | 'error';

export interface LiveConnectionState {
  readonly phase: LivePhase;
  readonly path: 'direct' | 'relay' | null;
  readonly transport: 'webrtc' | 'wss' | 'relay' | null;
  readonly attempt: number;
  readonly since: number | null;
}

export interface LiveAuthState {
  readonly paired: boolean;
  readonly deviceId: string | null;
  readonly revoked: boolean;
  readonly tierMax: string | null;
  readonly webauthnRegistered: boolean;
  /** 服务器时间 − 本机时间（毫秒），hello 时测得。 */
  readonly serverOffsetMs: number | null;
  /** 用户已确认本机自吊销：常规操作与签署一律封禁，直到擦除结算（随后进入 revoked）。 */
  readonly sealed: boolean;
}

export type LiveSignPhase = 'idle' | LiveSigningUpdate['phase'];

export interface LiveSignState {
  readonly phase: LiveSignPhase;
  readonly method: string | null;
  /** 经本地摘要核验的只读视图（awaiting-user 起给出，供所见即所签界面直接展示）。 */
  readonly prepared: PreparedConfirmation | null;
  /** refused 时的本地拒签原因码（WebAuthnError.code）。 */
  readonly code: string | null;
}

/** 最近一次 DECISION_STALE 的原始明细（不做任何推算；成功回执的判定在续传屏按 RQ-8 口径进行）。 */
export interface LiveStaleState {
  readonly detail: DecisionStaleDetail | null;
  /** 本机收到该明细的时刻（unix ms）。 */
  readonly at: number | null;
  /** 收到该明细之后的收件箱全量刷新已完成（此前界面只说「正在刷新」，绝不提前宣称已刷新）。 */
  readonly refreshed: boolean;
  /** 为该回执发起的收件箱刷新失败（界面不再停在「正在刷新」，改为明确提示并给出重试入口）。 */
  readonly failed: boolean;
  /** 回执令牌（每收到一条 DECISION_STALE 递增）：刷新结果只写回发起时的那一张回执，旧刷新绝不标记新回执。 */
  readonly token: number;
}

/** 断线续传统计：每次（重）连接时记录起始游标；gap = true 的全量刷新计数。 */
export interface LiveResumeState {
  /** 成功建连次数（> 1 即发生过换路径 / 重连）。 */
  readonly connects: number;
  /** 最近一次建连时的 afterSeq（其后到达的事件即「已补齐」）。 */
  readonly resumedFrom: number;
  readonly gapRefreshes: number;
}

export interface LiveReachState {
  /** 连接中持续 UNREACHABLE_HINT_MS 仍未连上。 */
  readonly unreachable: boolean;
}

const INITIAL_CONNECTION: LiveConnectionState = { phase: 'off', path: null, transport: null, attempt: 0, since: null };
const INITIAL_AUTH: LiveAuthState = {
  paired: false,
  deviceId: null,
  revoked: false,
  tierMax: null,
  webauthnRegistered: false,
  serverOffsetMs: null,
  sealed: false,
};
const INITIAL_SIGN: LiveSignState = { phase: 'idle', method: null, prepared: null, code: null };
const INITIAL_STALE: LiveStaleState = { detail: null, at: null, refreshed: false, failed: false, token: 0 };
const INITIAL_RESUME: LiveResumeState = { connects: 0, resumedFrom: 0, gapRefreshes: 0 };
const INITIAL_REACH: LiveReachState = { unreachable: false };

export const liveConnectionStore: Store<LiveConnectionState> = createStore(INITIAL_CONNECTION);
export const liveAuthStore: Store<LiveAuthState> = createStore(INITIAL_AUTH);
export const liveSignStore: Store<LiveSignState> = createStore(INITIAL_SIGN);
/** 本机设备档案（companion.hello 的 device：授权项目、下发开关、预算封顶、授予能力）。 */
export const liveDeviceStore: Store<CompanionDevice | null> = createStore<CompanionDevice | null>(null);
export const liveStaleStore: Store<LiveStaleState> = createStore(INITIAL_STALE);
export const liveResumeStore: Store<LiveResumeState> = createStore(INITIAL_RESUME);
export const liveReachStore: Store<LiveReachState> = createStore(INITIAL_REACH);
/**
 * 推送公钥（VAPID，无填充 base64url 86–88 字符）：仅当网关在 hello 中附带时记录；
 * bindings 未声明该字段时恒为 null，设置页据此说明「电脑尚未提供推送公钥」，绝不自拟密钥。
 */
export const livePushKeyStore: Store<string | null> = createStore<string | null>(null);

// ── 会话代次 ─────────────────────────────────────────────────────────────────────

let sessionGen = 0;
/**
 * 启动纪元（Phase 1 R4）：stopLive() / 撤权 / 自吊销封禁 / 复位时同步递增（配对建立不递增）。startLive() 的失败出口只在
 * 纪元未变时才写 error——等待期间已作废的旧启动绝不改写已停止 / 已清空的界面。
 */
let startEpoch = 0;

/** 当前会话代次（配对建立 / 撤权 / 自吊销封禁 / 复位时同步递增）。界面层在 await 前后比对，不符即丢弃。 */
export function liveSessionGen(): number {
  return sessionGen;
}

/**
 * 界面层复位（Phase 1 R3）：同步递增会话代次——复位之前发起、之后才结算的查询、签批、Passkey 注册与刷新回执
 * 一律丢弃，绝不回写刚清空的 store（live-ui.ts 的统一清理入口 clearRevokedSessionUi / resetLiveUi 经此递增）。
 */
export function advanceLiveSession(): void {
  sessionGen += 1;
}

/** 用户已确认本机自吊销：同步递增会话代次、封禁常规操作与签署、作废签批进度（远端通知与本机擦除随后进行）。 */
export function sealLive(): void {
  sessionGen += 1;
  startEpoch += 1;
  liveAuthStore.update((state) => ({ ...state, sealed: true }));
  liveSignStore.set(INITIAL_SIGN);
}

const VAPID_KEY = /^[A-Za-z0-9_-]{86,88}$/;

function vapidKeyOf(hello: CompanionHelloResult): string | null {
  const value = (hello as unknown as Record<string, unknown>).vapidPublicKey;
  return typeof value === 'string' && VAPID_KEY.test(value) ? value : null;
}

// ── IX-3：错误动作 → 界面效果 ─────────────────────────────────────────────────────

export type LiveEffect =
  | { readonly kind: 'none' }
  | { readonly kind: 'toast'; readonly message: string }
  | { readonly kind: 'navigate'; readonly route: RouteId; readonly message: string }
  | { readonly kind: 'refresh'; readonly message: string };

/** 纯函数：一个 IX-3 动作对应的界面效果。 */
export function effectFor(action: CcpErrorAction): LiveEffect {
  switch (action.kind) {
    case 'stale-receipt':
      return { kind: 'refresh', message: '另一端已处理，已刷新为最新状态' };
    case 'desktop-only':
      return { kind: 'toast', message: action.message };
    case 'wipe-keys-and-repair':
      return { kind: 'navigate', route: 'pair', message: REVOKED_MESSAGE };
    case 'silent-rehandshake':
      return { kind: 'none' };
    case 'backoff':
      return { kind: 'toast', message: `操作太频繁，请 ${Math.max(1, Math.ceil(action.retryAfterMs / 1000))} 秒后再试` };
    case 'confirmation-required':
      return { kind: 'navigate', route: 'sign', message: '待签内容已变化，请重新核对后再签' };
    case 'run-state-stale':
      return { kind: 'refresh', message: '运行状态已变化，已刷新为最新状态' };
    case 'rollback-drifted':
    case 'shadow-missing':
      return { kind: 'toast', message: action.message || DESKTOP_ONLY_MESSAGE };
    case 'passkey-unsupported':
      return { kind: 'toast', message: '此设备的通行密钥算法不受支持，本设备最高只能处理 T1 事项' };
    case 'failed':
      return { kind: 'toast', message: '操作未完成，请稍后重试' };
  }
}

/** 刷新未完成时的提示（绝不在拿到刷新结果之前宣称「已刷新」）。 */
export const REFRESH_FAILED_MESSAGE = '状态已变化，但收件箱刷新未完成，请稍后手动刷新';

export interface EffectTarget {
  toast(message: string): void;
  navigate(route: RouteId): void;
  /** 返回 Promise 时，「已刷新」提示等它兑现后才给出（失败改提示刷新未完成）。 */
  refresh(): void;
}

/** 回执令牌发号器（单调递增，复位与撤权都不回退）：旧回执的刷新结果永远对不上新回执的令牌。 */
let staleSeq = 0;

/**
 * 收件箱全量刷新，结果严格绑定发起时的抢批回执（令牌）：成功只把那一张回执标为「已刷新」，失败只把它标为「刷新未完成」
 * （复位「正在刷新」，界面据此提示并给出重试）；期间收到新回执、撤权或复位的结果一律丢弃。返回的 Promise 照常结算，
 * 供 IX-3 提示判定成功 / 失败。续传屏的「重新刷新」同样经此入口。
 */
export function refreshStaleReceipt(): Promise<void> {
  const gen = sessionGen;
  const { token } = liveStaleStore.get();
  const mark = (patch: Partial<LiveStaleState>): void => {
    if (gen === sessionGen) {
      liveStaleStore.update((state) => (state.detail && state.token === token && !state.refreshed ? { ...state, ...patch } : state));
    }
  };
  mark({ failed: false });
  const runtime = current;
  const refreshed = runtime ? runtime.refreshInbox() : Promise.reject(new Error('live runtime is not running'));
  return refreshed.then(
    () => mark({ refreshed: true, failed: false }),
    (error: unknown) => {
      mark({ failed: true });
      throw error;
    },
  );
}

const defaultTarget: EffectTarget = {
  toast: showToast,
  navigate: (route) => go(route),
  refresh: refreshStaleReceipt,
};

export function applyEffect(effect: LiveEffect, target: EffectTarget = defaultTarget): void {
  switch (effect.kind) {
    case 'none':
      return;
    case 'toast':
      target.toast(effect.message);
      return;
    case 'navigate':
      target.navigate(effect.route);
      target.toast(effect.message);
      return;
    case 'refresh': {
      const gen = sessionGen;
      const pending: unknown = target.refresh();
      if (!(pending instanceof Promise)) {
        target.toast(effect.message);
        return;
      }
      pending.then(
        () => {
          if (gen === sessionGen) target.toast(effect.message);
        },
        () => {
          if (gen === sessionGen) target.toast(REFRESH_FAILED_MESSAGE);
        },
      );
      return;
    }
  }
}

export function routeErrorAction(action: CcpErrorAction, target: EffectTarget = defaultTarget): LiveEffect {
  const effect = effectFor(action);
  applyEffect(effect, target);
  return effect;
}

// ── 运行时 → store ────────────────────────────────────────────────────────────────

let unreachableTimer: ReturnType<typeof setTimeout> | null = null;

function clearUnreachable(): void {
  if (unreachableTimer !== null) globalThis.clearTimeout(unreachableTimer);
  unreachableTimer = null;
  if (liveReachStore.get().unreachable) liveReachStore.set(INITIAL_REACH);
}

/** 进入连接中即计时；到点仍未连上才亮出提示（连上、关闭或吊销即撤销）。 */
function armUnreachable(): void {
  if (unreachableTimer !== null) return;
  unreachableTimer = globalThis.setTimeout(() => {
    unreachableTimer = null;
    if (liveConnectionStore.get().phase === 'connecting') liveReachStore.set({ unreachable: true });
  }, UNREACHABLE_HINT_MS);
}

function onConnection(update: LiveConnectionUpdate): void {
  if (update.phase === 'connecting') {
    liveConnectionStore.update((state) => ({ ...state, phase: 'connecting', attempt: update.attempt }));
    armUnreachable();
  } else if (update.phase === 'connected') {
    clearUnreachable();
    liveConnectionStore.set({
      phase: 'connected',
      path: update.path,
      transport: update.transport,
      attempt: 0,
      since: update.since,
    });
    const resumedFrom = inboxFeedStore.get().mode === 'live' ? inboxFeedStore.get().afterSeq : 0;
    liveResumeStore.update((state) => ({ ...state, connects: state.connects + 1, resumedFrom }));
  } else {
    clearUnreachable();
    liveConnectionStore.set({ ...INITIAL_CONNECTION, phase: update.reason === 'revoked' ? 'revoked' : 'closed' });
  }
}

/**
 * 收件箱快照 / 增量与本机设备档案变化后须同步复核的界面层状态（由 live-ui.ts 注册：在途签署的目标若已不可处理即作废）。
 * 事件驱动：只在运行时写入这些 store 之后同步回调，不设任何定时器或轮询。
 */
const contextListeners = new Set<() => void>();

/** 注册收件箱 / 设备档案变化监听；返回注销函数。 */
export function onLiveContextChanged(listener: () => void): () => void {
  contextListeners.add(listener);
  return () => {
    contextListeners.delete(listener);
  };
}

function contextChanged(): void {
  for (const listener of contextListeners) {
    try {
      listener();
    } catch (error) {
      console.error('live context listener failed', error);
    }
  }
}

function onHello(hello: CompanionHelloResult): void {
  liveAuthStore.update((state) => ({
    ...state,
    tierMax: hello.device.tierMax,
    webauthnRegistered: hello.device.webauthnRegistered,
    serverOffsetMs: hello.serverTime - Date.now(),
  }));
  liveDeviceStore.set(hello.device);
  livePushKeyStore.set(vapidKeyOf(hello));
  contextChanged();
}

/** 撤权时须同步清空的界面层状态（由 live-ui.ts 注册；本模块不反向依赖界面层）。 */
const revokedListeners = new Set<() => void>();

/** 注册撤权监听（经认证的 DEVICE_REVOKED 与本机自吊销都会触发）；返回注销函数。 */
export function onLiveRevoked(listener: () => void): () => void {
  revokedListeners.add(listener);
  return () => {
    revokedListeners.delete(listener);
  };
}

function onRevoked(_signal: RevocationSignal): void {
  // 先递增会话代次与启动纪元：此后任何旧会话的异步结果与错误（含旧启动的失败出口）一律被丢弃，不会重建刚清空的状态。
  sessionGen += 1;
  startEpoch += 1;
  // 运行时已不可用（KeyStore 永久拒签、IndexedDB 擦除中）：丢弃实例，重新配对时新建。
  current = null;
  clearUnreachable();
  liveAuthStore.set({ ...INITIAL_AUTH, revoked: true });
  liveConnectionStore.set({ ...INITIAL_CONNECTION, phase: 'revoked' });
  liveSignStore.set(INITIAL_SIGN);
  liveDeviceStore.set(null);
  livePushKeyStore.set(null);
  liveStaleStore.set(INITIAL_STALE);
  liveResumeStore.set(INITIAL_RESUME);
  inboxFeedStore.set({ mode: 'live', cards: [], events: [], afterSeq: 0, gap: false });
  for (const listener of revokedListeners) {
    try {
      listener();
    } catch (error) {
      console.error('live revocation listener failed', error);
    }
  }
  go('pair');
  showToast(REVOKED_MESSAGE);
}

function onSigning(update: LiveSigningUpdate): void {
  const previous = liveSignStore.get();
  liveSignStore.set({
    phase: update.phase,
    method: update.method,
    prepared:
      update.phase === 'awaiting-user' ? update.prepared : update.phase === 'requesting' ? null : previous.prepared,
    code: update.phase === 'refused' ? update.code : null,
  });
}

/** 运行时回调 → store（单测可直接驱动）。 */
export function createLiveSink(): LiveSink {
  return {
    connection: onConnection,
    paired(info) {
      if (info === null) {
        liveAuthStore.set(INITIAL_AUTH);
        liveConnectionStore.set({ ...INITIAL_CONNECTION, phase: 'unpaired' });
        return;
      }
      // 配对建立（含以会话票据恢复）：新会话代次。
      sessionGen += 1;
      liveAuthStore.update((state) => ({ ...state, paired: true, revoked: false, sealed: false, deviceId: info.deviceId }));
    },
    hello: onHello,
    inboxReset() {
      enterLiveInbox();
      contextChanged();
    },
    inboxSnapshot(cards, gap) {
      enterLiveInbox();
      inboxFeedStore.update((state) => ({ ...state, cards: [...cards], gap }));
      if (gap) liveResumeStore.update((state) => ({ ...state, gapRefreshes: state.gapRefreshes + 1 }));
      contextChanged();
    },
    inboxEvents(events) {
      enterLiveInbox();
      inboxFeedStore.update((state) => {
        const merged = mergeInboxEvents(state.events, state.afterSeq, events);
        return merged.added.length === 0 ? state : { ...state, events: merged.events, afterSeq: merged.afterSeq };
      });
      contextChanged();
    },
    errorAction: (action) => {
      // 抢批：原样保留 DecisionStaleDetail（续传屏按 RQ-8 判定是否显示成功回执），再按 IX-3 路由。
      // refreshed 在随后的全量刷新兑现后才置真（M9Resume 据此才说「已刷新」）。
      // 每条回执领取新令牌：随后的刷新只对这一张回执生效（refreshStaleReceipt 按令牌写回）。
      if (action.kind === 'stale-receipt') {
        staleSeq += 1;
        liveStaleStore.set({ detail: action.detail, at: Date.now(), refreshed: false, failed: false, token: staleSeq });
      }
      routeErrorAction(action);
    },
    revoked: onRevoked,
    signing: onSigning,
  };
}

// ── 懒加载运行时 ───────────────────────────────────────────────────────────────────

export type RuntimeLoader = () => Promise<{ createLiveRuntime(options: LiveRuntimeOptions): LiveRuntime }>;

/** 唯一的运行时加载点：动态 import()，构建产物中为独立懒块。 */
export const loadLiveRuntime: RuntimeLoader = () => import('./live-runtime.js');

export interface StartLiveOptions extends Partial<Omit<LiveRuntimeOptions, 'sink'>> {
  readonly load?: RuntimeLoader;
}

let current: LiveRuntime | null = null;
let starting: Promise<LiveRuntime> | null = null;
/** 最近一次启动参数（吊销后重新配对时以同样的注入项新建运行时）。 */
let lastOptions: StartLiveOptions = {};

/** 当前运行时（未加载或已吊销时为 null）。 */
export function liveRuntime(): LiveRuntime | null {
  return current;
}

export function ensureLiveRuntime(options: StartLiveOptions = lastOptions): Promise<LiveRuntime> {
  if (current) return Promise.resolve(current);
  if (starting) return starting;
  lastOptions = options;
  starting = (async () => {
    const { load = loadLiveRuntime, ...rest } = options;
    const module = await load();
    const runtime = module.createLiveRuntime({
      rpId: rest.rpId ?? currentConfig().rpId,
      clientVersion: rest.clientVersion ?? CLIENT_VERSION,
      features: rest.features ?? LIVE_FEATURES,
      ...rest,
      sink: createLiveSink(),
    });
    current = runtime;
    return runtime;
  })().finally(() => {
    starting = null;
  });
  return starting;
}

/**
 * 恢复 live：有会话票据即清空演示数据并连接；未配对则保留演示数据。等待懒块 / KeyStore / 票据期间已 stopLive()、撤权、
 * 自吊销封禁或复位（启动纪元已变）：失败一律静默返回 'stopped' / 'revoked'，绝不把已停止或已清空的界面改写成 error。
 */
export async function startLive(
  options: StartLiveOptions = lastOptions,
): Promise<'unpaired' | 'connecting' | 'revoked' | 'stopped'> {
  const epoch = startEpoch;
  liveConnectionStore.update((state) => (state.phase === 'connected' ? state : { ...state, phase: 'loading' }));
  try {
    return await (await ensureLiveRuntime(options)).resume();
  } catch (error) {
    if (epoch !== startEpoch) return liveAuthStore.get().revoked ? 'revoked' : 'stopped';
    liveConnectionStore.update((state) => ({ ...state, phase: 'error' }));
    throw error;
  }
}

export function stopLive(): void {
  startEpoch += 1;
  current?.stop();
  clearUnreachable();
  liveConnectionStore.set(INITIAL_CONNECTION);
}

/** 生产入口：页面空闲时恢复 live（失败只告警，演示界面不受影响）。 */
export function bootLive(): void {
  const run = (): void => {
    startLive().catch((error: unknown) => console.warn('live runtime failed to start', error));
  };
  const idle = (globalThis as { requestIdleCallback?: (callback: () => void) => unknown }).requestIdleCallback;
  if (typeof idle === 'function') idle.call(globalThis, run);
  else globalThis.setTimeout(run, 0);
}

/** 单测隔离：丢弃运行时并复位全部 live store（会话代次同步递增，在途结果一律作废）。 */
export function resetLiveState(): void {
  sessionGen += 1;
  startEpoch += 1;
  current?.stop();
  current = null;
  starting = null;
  lastOptions = {};
  clearUnreachable();
  liveConnectionStore.set(INITIAL_CONNECTION);
  liveAuthStore.set(INITIAL_AUTH);
  liveSignStore.set(INITIAL_SIGN);
  liveDeviceStore.set(null);
  livePushKeyStore.set(null);
  liveStaleStore.set(INITIAL_STALE);
  liveResumeStore.set(INITIAL_RESUME);
}
