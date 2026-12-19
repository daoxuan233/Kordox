// @vitest-environment node
// M2-P02 Phase 1 R2（跨模型终审 9 MAJOR + 3 MINOR）运行时 / 传输 / 密钥层回归（内存链路 + TS 网关替身，零网络 I/O）：
// - MAJOR 3：NoiseHandshake.destroy() 幂等覆写 e / ck / h / psk 并销毁握手 CipherState；ccp-session 在撤权、握手超时、
//   外部断链三条路径上同步 destroy()（不等 await 续体）；
// - MAJOR 4：KeyStore 写入与擦除只在 IDBTransaction.oncomplete 后兑现（请求成功但事务中止即拒绝、数据回滚）；
//   selfRevoke 确认即封禁、device.self_revoke 限时 SELF_REVOKE_TIMEOUT_MS、本机擦除失败显式报错；
// - MAJOR 2：撤权后才结算的签批不再发 failed、不路由 IX-3；进行中的 WebAuthn 经 AbortSignal 同步中止，忽略中止的迟到断言被拒；
// - MAJOR 6：merge.preview 页间 targetState 一致、路径重复 / 乱序 / 超限一律拒绝；merge.apply 的 expected* 与越界集合
//   不符即在 WebAuthn 之前拒签（PREVIEW_MISMATCH）；
// - MAJOR 7：改变卡片集合的 inbox.event 触发单飞合并的 inbox.list 重拉（新 runId 入列、已决卡退场），快照只含线上
//   InboxCard 四个字段；
// - MAJOR 9：权威空 companion.paths 清空票据候选、断开已撤下链路且不再重拨；PathManager 中止已撤下候选的在途拨号；
// - MINOR 3：RATE_LIMITED 之后同一方法在 retryAfterMs 内本地冷却（不发请求）。
// Phase 1 R3（并发 / 竞态收口）：
// - MAJOR 2：resume() 在等待 KeyStore / 会话票据期间被 stop() 取代——不发 paired(null)、不写 stopped = false、不拨号；
// - MAJOR 3：配对等待本机签名密钥期间被中止——绝不再创建 NoiseHandshake（psk 已覆写、链路已断）；握手对象已存在时同步销毁；
// - MAJOR 4：CcpClient.gate() 在写帧前同步拒发；自吊销封禁后，签名 / 断言迟到完成的普通调用与第二段提交一律不发出；
// - MAJOR 7：手动刷新与 inbox.event 重拉经同一串行队列——绝不并发、按序写入，在途拉取失败时尾随拉取照常续发；
// - MAJOR 9：乱序晚到的旧 companion.paths 应答被丢弃，已撤下的中继不会写回内存与票据；
// - MINOR #12：refreshInbox() / previewMerge() 与内部快照拉取同样遵守方法级冷却，到期后补拉一次快照。
// Phase 1 R4（最终收口）：
// - MAJOR 2：resume() 等待 KeyStore / 会话票据 / 中继密钥解包期间被 stop() / 撤权取代、而读取以拒绝结算——静默结算为
//   'stopped' / 'revoked'（不抛出、不发 paired、不拨号）；未被取代的失败照常拒绝；
// - MAJOR 7：建连后首个（或 gap）快照失败，同一连接上照常 inbox.subscribe 并同步 companion.paths；随后补刷成功、实时
//   事件照常到达并触发重拉，订阅不重复；
// - MINOR #12：在途 inbox.list 被 RATE_LIMITED 时同步登记冷却，尾随批次在发出前即被拦下（LiveCooldownError），到期后
//   恰好补拉一次；companion.paths 同样遵守冷却，冷却期内的 paths.changed 不发请求、到期后恰好补拉一次。

import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertMergeMatches,
  createLiveRuntime,
  LiveCooldownError,
  LiveError,
  MAX_PREVIEW_FILES,
  mergePreviewAll,
  SELF_REVOKE_TIMEOUT_MS,
  type LiveSigningUpdate,
  type LiveSink,
} from '../../src/app/live-runtime';
import { startPairing, type PairingOffer } from '../../src/app/live-pairing';
import type { ConfirmationRequiredDetail } from '../../src/ccp/bindings/ConfirmationRequiredDetail';
import type { InboxCard } from '../../src/ccp/bindings/InboxCard';
import type { MergePreviewResult } from '../../src/ccp/bindings/MergePreviewResult';
import type { PathCandidate } from '../../src/ccp/bindings/PathCandidate';
import { CcpClient, CcpRpcError, type ConfirmationFactors, type RpcChannel } from '../../src/ccp/client';
import { abbreviate, confirmGateDigestOf, normalize, paramsDigest } from '../../src/ccp/digest';
import { RPC_BUSINESS_ERROR } from '../../src/ccp/errors';
import { decodeFrame, encodeFrame } from '../../src/ccp/frame';
import { fromUtf8, toArrayBuffer, toBase64Url, utf8 } from '../../src/crypto/bytes';
import { DeviceRevocation, KeyStore } from '../../src/crypto/keys';
import {
  createPairingInitiator,
  encodeIkPrologue,
  generateKeyPair,
  NoiseHandshake,
  PATH_TAG,
  ZERO_FINGERPRINT,
  type CcpTransport,
  type NoiseKeyPair,
} from '../../src/crypto/noise';
import { WebAuthnError, type CredentialsApi, type PreparedConfirmation } from '../../src/crypto/webauthn';
import { createCcpSessionHooks } from '../../src/transport/ccp-session';
import { FakeClock, flushMicrotasks } from '../../src/transport/fake-transport';
import { PortLink, type FrameLink, type PortAdapter, type PortHandlers } from '../../src/transport/link';
import { PathManager, type Dialer, type Link } from '../../src/transport/path-manager';

const DEVICE_ID = 'demo-phone-1';
const NOW = 1_765_250_000_000;
const RP_ID = 'pwa-preview.example.com';
const NONCE = toBase64Url(new Uint8Array(32).fill(5));
const TAILNET: PathCandidate = { proto: 'wss', url: 'wss://demo-host.example-tailnet.ts.net:47001' };
const RELAY: PathCandidate = { proto: 'wss', url: 'wss://relay.example.com/v1/mailbox/AAECAwQFBgcICQoLDA0ODw' };
/** 线上 InboxCard 恰为四个字段（arr-ccp wire）：测试替身不虚构任何协议之外的字段。 */
const CARD_KEYS = ['externalApprovalOnly', 'queuedBehind', 'runId', 'segment'];
const CARDS: InboxCard[] = [
  { runId: 'run-1', segment: 'decide', queuedBehind: 0, externalApprovalOnly: false },
  { runId: 'run-2', segment: 'merge', queuedBehind: 1, externalApprovalOnly: false },
];
const PATHS = Array.from({ length: 60 }, (_, n) => `src/out-${String(n).padStart(3, '0')}.ts`);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function until(predicate: () => boolean | Promise<boolean>, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    if (await predicate()) return;
    await flushMicrotasks();
  }
  throw new Error('condition not reached');
}

// ── 内存网关 ──────────────────────────────────────────────────────────────────────

interface MemoryPair {
  readonly link: PortLink;
  deliver(bytes: Uint8Array): void;
  onClientBytes(listener: (bytes: Uint8Array) => void): void;
  /** 对端（网关 / 网络）断开链路。 */
  remoteClose(): void;
}

function memoryPair(candidate: PathCandidate = TAILNET): MemoryPair {
  let handlers: PortHandlers | null = null;
  const toGateway: ((bytes: Uint8Array) => void)[] = [];
  const port: PortAdapter = {
    send: (bytes) => {
      for (const listener of toGateway) listener(bytes);
    },
    close: () => undefined,
    attach: (h) => {
      handlers = h;
      return () => {
        handlers = null;
      };
    },
  };
  return {
    link: new PortLink(candidate, 'wss', port),
    deliver: (bytes) => handlers?.message(toArrayBuffer(bytes)),
    onClientBytes: (listener) => toGateway.push(listener),
    remoteClose: () => handlers?.close(1006, 'network gone'),
  };
}

interface Request {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** 返回 null = 网关不应答（模拟悬挂）；undefined = 走缺省应答。 */
type Responder = (request: Request) => Record<string, unknown> | null | undefined;

interface SessionGateway {
  readonly requests: Request[];
  readonly pair: MemoryPair;
  transport: CcpTransport | null;
  send(message: unknown): void;
}

function defaultResponse(request: Request): Record<string, unknown> {
  switch (request.method) {
    case 'companion.hello':
      return {
        result: {
          sessionId: '00112233445566778899aabbccddeeff',
          serverTime: NOW,
          maxSeq: 0,
          gap: false,
          device: {
            displayName: DEVICE_ID,
            tierMax: 't2',
            scopes: ['demo-api'],
            allowTaskDispatch: true,
            maxTaskBudgetTokens: 200000,
            grants: [],
            webauthnRegistered: true,
            requireWebauthnT2: true,
          },
          features: { relay: false, k1: false, k2: false },
          limits: { maxFrameBytes: 65535 },
        },
      };
    case 'inbox.list':
      return { result: { cards: CARDS, nextCursor: null } };
    case 'inbox.subscribe':
      return { result: { gap: false } };
    case 'companion.paths':
      return { result: { candidates: [TAILNET] } };
    case 'merge.preview': {
      const second = request.params.cursor === 'files-2';
      return {
        result: {
          outputsDigest: 'a'.repeat(64),
          targetHead: 'b'.repeat(40),
          targetState: 'clean',
          files: (second ? PATHS.slice(30) : PATHS.slice(0, 30)).map((path) => ({ path, inScope: false })),
          nextCursor: second ? null : 'files-2',
        },
      };
    }
    default:
      return { result: {} };
  }
}

function gatewayDialer(gatewayKeys: NoiseKeyPair, responder: { current?: Responder } = {}) {
  const gateways: SessionGateway[] = [];
  const dialer: Dialer<FrameLink> = {
    dial: async (candidate) => {
      const pair = memoryPair(candidate);
      const handshake = new NoiseHandshake({
        pattern: 'IK',
        initiator: false,
        prologue: encodeIkPrologue({
          deviceId: DEVICE_ID,
          pathTag: PATH_TAG.tailnet,
          dtlsFpInitiator: ZERO_FINGERPRINT,
          dtlsFpResponder: ZERO_FINGERPRINT,
        }),
        staticKeyPair: gatewayKeys,
      });
      const gw: SessionGateway = {
        requests: [],
        pair,
        transport: null,
        send: (message) => {
          if (gw.transport) pair.deliver(encodeFrame('noise_transport', gw.transport.encrypt(utf8(JSON.stringify(message)))));
        },
      };
      pair.onClientBytes((bytes) => {
        const frame = decodeFrame(bytes);
        if (frame.kind === 'noise_handshake') {
          handshake.readMessage(frame.body);
          const reply = handshake.writeMessage(new Uint8Array(0));
          gw.transport = handshake.intoTransport();
          pair.deliver(encodeFrame('noise_handshake', reply));
          return;
        }
        if (frame.kind === 'noise_transport' && gw.transport) {
          const request = JSON.parse(fromUtf8(gw.transport.decrypt(frame.body))) as Request;
          gw.requests.push(request);
          const scripted = responder.current?.(request);
          if (scripted === null) return;
          gw.send({ jsonrpc: '2.0', id: request.id, ...(scripted ?? defaultResponse(request)) });
        }
      });
      gateways.push(gw);
      return pair.link;
    },
  };
  return { dialer, gateways };
}

function recordingSink() {
  const calls: { readonly name: keyof LiveSink; readonly args: unknown[] }[] = [];
  const record =
    (name: keyof LiveSink) =>
    (...args: unknown[]): void => {
      calls.push({ name, args });
    };
  const sink: LiveSink = {
    connection: record('connection'),
    paired: record('paired'),
    hello: record('hello'),
    inboxReset: record('inboxReset'),
    inboxSnapshot: record('inboxSnapshot'),
    inboxEvents: record('inboxEvents'),
    errorAction: record('errorAction'),
    revoked: record('revoked'),
    signing: record('signing'),
  };
  const of = (name: keyof LiveSink): unknown[][] => calls.filter((call) => call.name === name).map((call) => call.args);
  const phases = (): string[] => of('signing').map((args) => (args[0] as LiveSigningUpdate).phase);
  return { sink, calls, of, phases };
}

async function provisioned(candidates: readonly PathCandidate[] = [TAILNET]) {
  const factory = new FakeIDBFactory();
  const store = await KeyStore.open({ indexedDB: factory });
  const deviceKeys = generateKeyPair();
  const gatewayKeys = generateKeyPair();
  await store.getOrCreateSigningKey();
  await store.storeNoiseStatic(deviceKeys.privateKey);
  await store.storeSessionTicket({
    deviceId: DEVICE_ID,
    gatewayStatic: toBase64Url(gatewayKeys.publicKey),
    afterSeq: 0,
    candidates: [...candidates],
  });
  await store.storeWebAuthnCredential({ credId: toBase64Url(Uint8Array.of(9, 8, 7, 6)), rpId: RP_ID });
  return { store, factory, gatewayKeys };
}

interface Booted {
  readonly runtime: ReturnType<typeof createLiveRuntime>;
  readonly gateways: SessionGateway[];
  readonly r: ReturnType<typeof recordingSink>;
  readonly store: KeyStore;
  readonly clock: FakeClock;
  readonly responder: { current?: Responder };
  readonly time: { now: number };
}

async function boot(
  options: {
    candidates?: readonly PathCandidate[];
    credentials?: CredentialsApi;
    responder?: Responder;
    connect?: boolean;
    /**
     * false = 只等到首个 companion.paths 请求、不再等「已连接」：权威空列表的应答与随之而来的撤链在同一批微任务内
     * 完成，管理器此后不再有可拨候选，「已连接」不会再次成立。
     */
    awaitConnected?: boolean;
  } = {},
): Promise<Booted> {
  const { store, gatewayKeys } = await provisioned(options.candidates);
  const responder: { current?: Responder } = { current: options.responder };
  const { dialer, gateways } = gatewayDialer(gatewayKeys, responder);
  const r = recordingSink();
  const clock = new FakeClock(NOW);
  const time = { now: NOW };
  const runtime = createLiveRuntime({
    sink: r.sink,
    rpId: RP_ID,
    clientVersion: '0.2.0-public',
    features: ['inbox'],
    openKeyStore: async () => store,
    dialer,
    clock,
    now: () => time.now,
    credentials: options.credentials,
  });
  if (options.connect !== false) {
    await runtime.resume();
    await until(() => gateways[0]?.requests.some((request) => request.method === 'companion.paths') ?? false);
    if (options.awaitConnected !== false) await until(() => runtime.connected);
  }
  return { runtime, gateways, r, store, clock, responder, time };
}

function confirmationRequired(request: Request, payload: unknown): Record<string, unknown> {
  const { auth: _auth, ...params } = request.params;
  const detail: ConfirmationRequiredDetail = {
    confirm: { reason: 'tier_gate', digest: confirmGateDigestOf('tier_gate', 't2', payload), summary: abbreviate(payload) },
    params: { digest: paramsDigest(request.method, params), normalized: abbreviate(normalize(request.method, params)) },
    webauthn: { nonce: NONCE, rpId: RP_ID, expiresAt: NOW + 60_000 },
  };
  return { error: { code: RPC_BUSINESS_ERROR, message: 'confirm', data: { code: 'CONFIRMATION_REQUIRED', detail } } };
}

const PREPARED = Object.freeze({
  rpId: RP_ID,
  challenge: new Uint8Array(32).fill(1),
  nonce: NONCE,
  expiresAt: NOW + 60_000,
}) as unknown as PreparedConfirmation;

function assertionCredential(): Credential {
  const data = new Uint8Array(37);
  data[32] = 0x05;
  return {
    rawId: toArrayBuffer(Uint8Array.of(9, 8, 7, 6)),
    response: {
      authenticatorData: toArrayBuffer(data),
      clientDataJSON: toArrayBuffer(Uint8Array.from(utf8('{}'))),
      signature: toArrayBuffer(new Uint8Array(70).fill(3)),
    },
  } as unknown as Credential;
}

// ── MAJOR 3：Noise 握手对象销毁 ─────────────────────────────────────────────────────

interface HandshakeInternals {
  readonly e: NoiseKeyPair | null;
  readonly psk: Uint8Array | null;
  readonly symmetric: { readonly ck: Uint8Array; readonly h: Uint8Array; readonly cipher: { hasKey(): boolean } };
}

const zeroed = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0);

describe('MAJOR 3: NoiseHandshake.destroy()', () => {
  it('wipes the ephemeral key, chaining key, handshake hash and psk and destroys the handshake CipherState, idempotently', () => {
    const hs = createPairingInitiator({
      prologue: new Uint8Array(0),
      psk: new Uint8Array(32).fill(7),
      staticKeyPair: generateKeyPair(),
    });
    hs.writeMessage();
    const inner = hs as unknown as HandshakeInternals;
    const e = (inner.e as NoiseKeyPair).privateKey;
    const { ck, h } = inner.symmetric;
    const psk = inner.psk as Uint8Array;
    for (const bytes of [e, ck, h, psk]) expect(zeroed(bytes)).toBe(false);
    expect(inner.symmetric.cipher.hasKey()).toBe(true);

    hs.destroy();
    for (const bytes of [e, ck, h, psk]) expect(zeroed(bytes)).toBe(true);
    expect(inner.symmetric.cipher.hasKey()).toBe(false);
    expect(hs.isDestroyed).toBe(true);
    expect(() => hs.readMessage(new Uint8Array(48))).toThrow('handshake already failed');
    expect(() => hs.writeMessage()).toThrow('handshake already failed');
    expect(() => hs.destroy()).not.toThrow();
  });
});

describe('MAJOR 3: ccp-session destroys the in-flight IK handshake synchronously', () => {
  async function pendingHandshake(options: { readonly revocation?: DeviceRevocation; readonly timeoutMs?: number } = {}) {
    const destroy = vi.spyOn(NoiseHandshake.prototype, 'destroy');
    const pair = memoryPair();
    let sent = false;
    pair.onClientBytes(() => {
      sent = true;
    });
    const hooks = createCcpSessionHooks({
      deviceId: DEVICE_ID,
      gatewayStatic: generateKeyPair().publicKey,
      staticKeyPair: () => generateKeyPair(),
      disposeStaticKey: true,
      clientVersion: '0.2.0-public',
      revocation: options.revocation,
      handshakeTimeoutMs: options.timeoutMs ?? 60_000,
    });
    const opened = hooks.openSession(pair.link, { afterSeq: 0, path: 'direct', candidate: TAILNET });
    const outcome = opened.then(
      () => 'opened',
      (error: unknown) => error,
    );
    await until(() => sent);
    expect(destroy).not.toHaveBeenCalled();
    const instance = (): HandshakeInternals => destroy.mock.contexts[0] as unknown as HandshakeInternals;
    return { destroy, pair, outcome, instance };
  }

  it('on an authenticated revocation: destroy() runs inside revoke() before any continuation', async () => {
    const revocation = new DeviceRevocation(() => NOW);
    const s = await pendingHandshake({ revocation });
    void revocation.revoke({ source: 'session-closing', revokedAt: null });
    expect(s.destroy).toHaveBeenCalled();
    expect(zeroed((s.instance().e as NoiseKeyPair).privateKey)).toBe(true);
    expect(zeroed(s.instance().symmetric.ck)).toBe(true);
    expect(s.instance().symmetric.cipher.hasKey()).toBe(false);
    expect(await s.outcome).toMatchObject({ name: 'SessionError', revoked: true });
  });

  it('on a handshake timeout: destroy() runs inside the timer callback', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = await pendingHandshake({ timeoutMs: 5_000 });
    vi.advanceTimersByTime(5_000);
    expect(s.destroy).toHaveBeenCalled();
    expect(zeroed((s.instance().e as NoiseKeyPair).privateKey)).toBe(true);
    expect(s.pair.link.closed).toBe(true);
    expect(String(await s.outcome)).toContain('handshake timed out');
  });

  it('on an external link close: destroy() runs inside the close notification', async () => {
    const s = await pendingHandshake();
    s.pair.remoteClose();
    expect(s.destroy).toHaveBeenCalled();
    expect(zeroed((s.instance().e as NoiseKeyPair).privateKey)).toBe(true);
    expect(String(await s.outcome)).toContain('link closed during handshake');
  });
});

// ── MAJOR 4：IndexedDB 事务提交与自吊销 ─────────────────────────────────────────────

/** 让读写事务在请求 onsuccess 之后被中止：只等请求成功的旧实现会「假成功」，按事务提交判定的实现必须拒绝。 */
function abortAfterRequestSuccess(store: KeyStore): { enabled: boolean } {
  const control = { enabled: true };
  const db = (store as unknown as { db: IDBDatabase }).db;
  const transaction = db.transaction.bind(db);
  (db as { transaction: IDBDatabase['transaction'] }).transaction = ((names: string | string[], mode?: IDBTransactionMode) => {
    const tx = transaction(names, mode);
    if (mode !== 'readwrite' || !control.enabled) return tx;
    const objectStore = tx.objectStore.bind(tx);
    (tx as { objectStore: IDBTransaction['objectStore'] }).objectStore = (name: string) => {
      const os = objectStore(name);
      const sabotage = <T extends IDBRequest>(request: T): T => {
        request.addEventListener('success', () => tx.abort());
        return request;
      };
      const clear = os.clear.bind(os);
      const put = os.put.bind(os);
      (os as { clear: IDBObjectStore['clear'] }).clear = () => sabotage(clear());
      (os as { put: IDBObjectStore['put'] }).put = (value: unknown, key?: IDBValidKey) => sabotage(put(value, key));
      return os;
    };
    return tx;
  }) as IDBDatabase['transaction'];
  return control;
}

describe('MAJOR 4: KeyStore waits for IDBTransaction.oncomplete', () => {
  it('rejects wipe() and writes whose transaction aborts after the request succeeded, and only then reports a committed wipe', async () => {
    const factory = new FakeIDBFactory();
    const store = await KeyStore.open({ indexedDB: factory });
    await store.storeSessionTicket({ deviceId: DEVICE_ID, gatewayStatic: 'A'.repeat(43), afterSeq: 1 });
    const control = abortAfterRequestSuccess(store);

    await expect(store.wipe()).rejects.toThrow();
    expect(await store.recordIds()).toEqual(['session-ticket']);
    await expect(store.storeWebAuthnCredential({ credId: 'AQID', rpId: RP_ID })).rejects.toThrow();
    expect(await store.recordIds()).toEqual(['session-ticket']);

    control.enabled = false;
    await store.wipe();
    const reopened = await KeyStore.open({ indexedDB: factory });
    expect(await reopened.recordIds()).toEqual([]);
    reopened.close();
  });
});

describe('MAJOR 4: deterministic self-revocation', () => {
  it('seals synchronously, bounds device.self_revoke by SELF_REVOKE_TIMEOUT_MS and still wipes the keys', async () => {
    const b = await boot({ responder: (request) => (request.method === 'device.self_revoke' ? null : undefined) });
    const revoking = b.runtime.selfRevoke();
    let settled = false;
    void revoking.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // 确认即封禁：不等远端应答，常规操作立即被拒、不再显示已连接。
    expect(b.runtime.connected).toBe(false);
    await expect(b.runtime.call('project.list', {} as never)).rejects.toBeInstanceOf(LiveError);
    await until(() => b.gateways[0].requests.some((request) => request.method === 'device.self_revoke'));
    expect(b.gateways[0].requests.filter((request) => request.method === 'project.list')).toHaveLength(0);

    await flushMicrotasks();
    expect(settled).toBe(false);
    await b.clock.advance(SELF_REVOKE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await b.clock.advance(1);
    await revoking;
    expect(await b.store.recordIds()).toEqual([]);
    expect(b.r.of('revoked')).toEqual([[{ source: 'self-revoke', revokedAt: null }]]);
  });

  it('reports a failed local wipe explicitly instead of pretending success', async () => {
    const b = await boot();
    (b.store as { wipe: () => Promise<void> }).wipe = async () => {
      throw new Error('transaction aborted');
    };
    await expect(b.runtime.selfRevoke()).rejects.toThrow('local key wipe did not complete');
    expect(b.r.of('revoked')).toHaveLength(1);
    expect(b.gateways[0].requests.filter((request) => request.method === 'device.self_revoke')).toHaveLength(1);
  });
});

// ── MAJOR 2：会话代次与 WebAuthn 中止 ──────────────────────────────────────────────

describe('MAJOR 2: session generation and WebAuthn abort', () => {
  const PAYLOAD = { title: '选择缓存策略', choice: 'opt-a' };
  const RESOLVE = { runId: 'run-1', decisionId: 'dec-1', expectedRev: 3, choice: 'opt-a' };

  it('a signing flow settled after the revocation emits no failed state and routes no IX-3 action', async () => {
    const b = await boot({
      responder: (request) => (request.method === 'decision.resolve' ? confirmationRequired(request, PAYLOAD) : undefined),
    });
    let rejectAuthorize: (error: unknown) => void = () => undefined;
    const signed = b.runtime.callWithConfirmation(
      'decision.resolve',
      RESOLVE,
      () => new Promise<ConfirmationFactors>((_, reject) => (rejectAuthorize = reject)),
    );
    const outcome = signed.then(
      () => 'resolved',
      (error: unknown) => error,
    );
    await until(() => b.r.phases().includes('awaiting-user'));
    b.gateways[0].send({ jsonrpc: '2.0', method: 'session.closing', params: { reason: 'DEVICE_REVOKED' } });
    expect(b.r.of('revoked')).toHaveLength(1);
    rejectAuthorize(new WebAuthnError('USER_NOT_VERIFIED', 'late failure from the revoked session'));
    expect(await outcome).toBeInstanceOf(WebAuthnError);
    expect(b.r.phases()).toEqual(['requesting', 'awaiting-user']);
    expect(b.r.of('errorAction')).toEqual([]);
  });

  it('revocation aborts the in-flight navigator.credentials.get through its AbortSignal', async () => {
    const signals: AbortSignal[] = [];
    const credentials: CredentialsApi = {
      create: () => new Promise(() => undefined),
      get: (options) => {
        if (options.signal) signals.push(options.signal);
        return new Promise(() => undefined);
      },
    };
    const b = await boot({ credentials, connect: false });
    void b.runtime.passkeyFactors(PREPARED).catch(() => undefined);
    await until(() => signals.length === 1);
    expect(signals[0].aborted).toBe(false);
    void b.runtime.revocation.revoke({ source: 'session-closing', revokedAt: null });
    expect(signals[0].aborted).toBe(true);
  });

  it('a late assertion from an environment that ignores the AbortSignal is refused (ABORTED)', async () => {
    let called = false;
    let finish: (credential: Credential) => void = () => undefined;
    const credentials: CredentialsApi = {
      create: () => new Promise(() => undefined),
      get: () => {
        called = true;
        return new Promise((resolve) => (finish = resolve));
      },
    };
    const b = await boot({ credentials, connect: false });
    const external = new AbortController();
    const factors = b.runtime.passkeyFactors(PREPARED, undefined, external.signal);
    await until(() => called);
    // 界面放弃（外部 signal）→ 运行时转发中止；该环境无视中止、随后仍交回断言：迟到结果一律拒绝。
    external.abort();
    finish(assertionCredential());
    await expect(factors).rejects.toMatchObject({ name: 'WebAuthnError', code: 'ABORTED' });
  });
});

// ── MAJOR 6：merge.preview 全页一致性与越界核对 ──────────────────────────────────────

describe('MAJOR 6: merge.preview paging and merge.apply cross-checks', () => {
  function caller(pages: Record<string, MergePreviewResult>): Pick<CcpClient, 'call'> {
    return {
      call: (_method: string, params: { cursor?: string }) => Promise.resolve(pages[params.cursor ?? '']),
    } as unknown as Pick<CcpClient, 'call'>;
  }
  const page = (
    files: readonly string[],
    nextCursor: string | null,
    overrides: Partial<MergePreviewResult> = {},
  ): MergePreviewResult => ({
    outputsDigest: 'a'.repeat(64),
    targetHead: 'b'.repeat(40),
    targetState: 'clean',
    files: files.map((path) => ({ path, inScope: true })),
    nextCursor,
    ...overrides,
  });

  it.each([
    ['a targetState that changes between pages', { '': page(['a'], 'x'), x: page(['b'], null, { targetState: 'dirty' }) }, /changed/],
    ['a duplicated path across pages', { '': page(['a', 'b'], 'x'), x: page(['b', 'c'], null) }, /duplicated or out of order/],
    ['a duplicated path within a page', { '': page(['a', 'a'], null) }, /duplicated or out of order/],
    ['paths out of contract (UTF-8 byte) order', { '': page(['b', 'a'], null) }, /duplicated or out of order/],
    ['an empty path', { '': page([''], null) }, /malformed/],
  ])('refuses %s instead of sorting or de-duplicating it away', async (_name, pages, message) => {
    await expect(mergePreviewAll(caller(pages), { runId: 'r', taskCardId: 't' })).rejects.toThrow(message);
  });

  it(`refuses more than ${MAX_PREVIEW_FILES} files`, async () => {
    const many = Array.from({ length: MAX_PREVIEW_FILES + 1 }, (_, n) => `f/${String(n).padStart(6, '0')}`);
    await expect(mergePreviewAll(caller({ '': page(many, null) }), { runId: 'r', taskCardId: 't' })).rejects.toThrow(/file limit/);
  });

  it('accepts exactly matching expectations and an exactly approved out-of-scope set', () => {
    const preview: MergePreviewResult = {
      ...page([], null),
      files: [
        { path: 'a.ts', inScope: true },
        { path: 'x/out.sh', inScope: false },
      ],
    };
    const params = {
      expectedOutputsDigest: 'a'.repeat(64),
      expectedTargetHead: 'b'.repeat(40),
      expectedTargetState: 'clean',
      approvedOutOfScopePaths: ['x/out.sh'],
    };
    expect(() => assertMergeMatches(preview, params)).not.toThrow();
    for (const bad of [
      { ...params, expectedOutputsDigest: 'c'.repeat(64) },
      { ...params, expectedTargetHead: 'd'.repeat(40) },
      { ...params, expectedTargetState: 'dirty' },
      { ...params, approvedOutOfScopePaths: [] },
      { ...params, approvedOutOfScopePaths: ['x/out.sh', 'y/extra.sh'] },
      { ...params, approvedOutOfScopePaths: ['x/out.sh', 'x/out.sh'] },
      { ...params, approvedOutOfScopePaths: undefined },
    ]) {
      expect(() => assertMergeMatches(preview, bad)).toThrow(expect.objectContaining({ code: 'PREVIEW_MISMATCH' }));
    }
  });

  // 每个用例完整给出它要变动的两个字段（越界授权集合与 expectedTargetState），基础参数不再重复声明它们。
  it.each([
    ['an unapproved out-of-scope file', { approvedOutOfScopePaths: PATHS.slice(0, 59), expectedTargetState: 'clean' }],
    ['a stale expectedTargetState', { approvedOutOfScopePaths: PATHS, expectedTargetState: 'dirty' }],
  ])('merge.apply with %s is refused before any WebAuthn prompt and never sends the second stage', async (_name, overrides) => {
    const b = await boot({
      responder: (request) =>
        request.method === 'merge.apply' ? confirmationRequired(request, { mode: 'merge', files: 60 }) : undefined,
    });
    const authorize = vi.fn(async () => {
      throw new Error('authorize must not be reached');
    });
    const params = {
      runId: 'run-2',
      taskCardId: 'card-2',
      expectedOutputsDigest: 'a'.repeat(64),
      expectedTargetHead: 'b'.repeat(40),
      allowRemerge: false,
      idempotencyKey: 'key-1',
      ...overrides,
    };
    await expect(b.runtime.callWithConfirmation('merge.apply', params, authorize)).rejects.toMatchObject({
      code: 'PREVIEW_MISMATCH',
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(b.r.phases()).toEqual(['requesting', 'refused']);
    expect(b.r.of('signing')[1][0]).toMatchObject({ code: 'PREVIEW_MISMATCH' });
    const methods = b.gateways[0].requests.map((request) => request.method);
    expect(methods.filter((method) => method === 'merge.apply')).toHaveLength(1);
    expect(methods.filter((method) => method === 'merge.preview')).toHaveLength(2);
  });
});

// ── MAJOR 7：收件箱快照实时增删 ─────────────────────────────────────────────────────

describe('MAJOR 7: inbox.event keeps the inbox.list snapshot in sync', () => {
  it('re-lists on membership events: new runIds enter, resolved cards leave, unrelated events do not re-list', async () => {
    let cards: InboxCard[] = [...CARDS];
    const b = await boot({
      responder: (request) => (request.method === 'inbox.list' ? { result: { cards, nextCursor: null } } : undefined),
    });
    const gw = b.gateways[0];
    const lists = (): number => gw.requests.filter((request) => request.method === 'inbox.list').length;
    const snapshots = (): InboxCard[][] => b.r.of('inboxSnapshot').map((args) => args[0] as InboxCard[]);
    const before = lists();
    const event = (seq: number, kind: string, runId: string, summary: Record<string, unknown>) =>
      gw.send({ jsonrpc: '2.0', method: 'inbox.event', params: { seq, kind, projectId: 'demo-api', runId, summary } });

    // 新到的待拍板（真实线型：summary 只有 type / runId / decisionId）→ 自动入列。
    cards = [...CARDS, { runId: 'run-new', segment: 'decide', queuedBehind: 0, externalApprovalOnly: false }];
    event(1, 'decision.pending', 'run-new', { type: 'decision.pending', runId: 'run-new', decisionId: 'dec-new' });
    await until(() => snapshots().length === 2);
    expect(snapshots()[1].map((card) => card.runId)).toEqual(['run-1', 'run-2', 'run-new']);
    for (const card of snapshots()[1]) expect(Object.keys(card).sort()).toEqual(CARD_KEYS);
    expect(b.r.of('inboxSnapshot')[1][1]).toBe(false);

    // 已决卡退场。
    cards = cards.filter((card) => card.runId !== 'run-1');
    event(2, 'decision.resolved', 'run-1', { type: 'decision.resolved', runId: 'run-1', decisionId: 'dec-1' });
    await until(() => snapshots().length === 3);
    expect(snapshots()[2].map((card) => card.runId)).toEqual(['run-2', 'run-new']);

    // 已知 runId 的非集合类事件：只更新摘要，不重拉。
    const settledLists = lists();
    event(3, 'verify.result', 'run-2', { type: 'verify.result', runId: 'run-2', title: '验证通过' });
    await until(() => b.r.of('inboxEvents').length === 3);
    await flushMicrotasks();
    expect(lists()).toBe(settledLists);
    expect(settledLists - before).toBe(2);
  });

  it('coalesces a burst of membership events into one in-flight inbox.list plus one trailing re-list', async () => {
    let hold: (() => void) | null = null;
    const b = await boot();
    const gw = b.gateways[0];
    b.responder.current = (request) => {
      if (request.method !== 'inbox.list') return undefined;
      if (hold === null) {
        hold = () => gw.send({ jsonrpc: '2.0', id: request.id, result: { cards: CARDS, nextCursor: null } });
        return null;
      }
      return { result: { cards: CARDS, nextCursor: null } };
    };
    const lists = (): number => gw.requests.filter((request) => request.method === 'inbox.list').length;
    const before = lists();
    for (let seq = 1; seq <= 4; seq += 1) {
      gw.send({
        jsonrpc: '2.0',
        method: 'inbox.event',
        params: { seq, kind: 'run.state', projectId: 'demo-api', runId: 'run-1', summary: { type: 'run.state', runId: 'run-1' } },
      });
    }
    await until(() => lists() === before + 1);
    await flushMicrotasks();
    expect(lists()).toBe(before + 1);
    (hold as unknown as () => void)();
    await until(() => lists() === before + 2);
    await flushMicrotasks();
    expect(lists()).toBe(before + 2);
  });
});

// ── MAJOR 9：权威空候选 ──────────────────────────────────────────────────────────

describe('MAJOR 9: an authoritative companion.paths list is adopted as-is, including []', () => {
  it('an empty list clears the ticket candidates, drops the withdrawn link and never redials it', async () => {
    const b = await boot({
      candidates: [TAILNET, RELAY],
      responder: (request) => (request.method === 'companion.paths' ? { result: { candidates: [] } } : undefined),
      // 空列表应答即撤下当前（唯一）链路且再无可拨候选：「已连接」不会再次成立，改为断言链路确曾建立后被撤下。
      awaitConnected: false,
    });
    await until(async () => ((await b.store.loadSessionTicket())?.candidates ?? [TAILNET]).length === 0);
    expect((await b.store.loadSessionTicket())?.candidates).toEqual([]);
    expect(b.runtime.paths()).toEqual([]);
    await until(() => b.gateways[0].pair.link.closed);
    expect(b.runtime.connected).toBe(false);
    const phases = b.r.of('connection').map((args) => (args[0] as { phase: string }).phase);
    expect(phases).toContain('connected');
    expect(phases.slice(-1)).toEqual(['connecting']);
    await b.clock.advance(60_000);
    expect(b.gateways).toHaveLength(1);
  });

  it('withdrawing the last relay candidate persists the shorter list and keeps the direct link', async () => {
    const b = await boot({ candidates: [TAILNET, RELAY] });
    await until(async () => ((await b.store.loadSessionTicket())?.candidates ?? []).length === 1);
    expect((await b.store.loadSessionTicket())?.candidates).toEqual([TAILNET]);
    expect(b.runtime.paths().map((item) => item.transport)).toEqual(['wss']);
    expect(b.runtime.connected).toBe(true);
  });

  it('PathManager.refreshCandidates() aborts the in-flight dial of a withdrawn candidate and never adopts a late link', async () => {
    let list: PathCandidate[] = [RELAY];
    const signals: AbortSignal[] = [];
    let deliver: (link: Link) => void = () => undefined;
    const manager = new PathManager({
      dialer: {
        dial: (_candidate: PathCandidate, signal: AbortSignal) => {
          signals.push(signal);
          return new Promise<Link>((resolve) => (deliver = resolve));
        },
      },
      hooks: { openSession: async () => ({}), ping: async () => undefined, closeSession: () => undefined },
      candidates: () => list,
      clock: new FakeClock(NOW),
    });
    manager.start();
    await flushMicrotasks();
    expect(signals).toHaveLength(1);
    list = [];
    manager.refreshCandidates();
    expect(signals[0].aborted).toBe(true);
    let closed = false;
    deliver({ candidate: RELAY, close: () => (closed = true), onClose: () => () => undefined });
    await flushMicrotasks();
    expect(closed).toBe(true);
    expect(manager.state.phase).toBe('connecting');
    manager.stop();
  });
});

// ── MINOR 3：本地限流冷却 ─────────────────────────────────────────────────────────

describe('MINOR 3: RATE_LIMITED keeps a local cooldown for that method', () => {
  it('refuses the same method locally until retryAfterMs has elapsed, without touching the network', async () => {
    let limited = true;
    const b = await boot({
      responder: (request) => {
        if (request.method !== 'project.list') return undefined;
        if (!limited) return { result: { projects: [] } };
        limited = false;
        return { error: { code: RPC_BUSINESS_ERROR, message: 'slow', data: { code: 'RATE_LIMITED', detail: { retryAfterMs: 5_000 } } } };
      },
    });
    const sent = (): number => b.gateways[0].requests.filter((request) => request.method === 'project.list').length;
    await expect(b.runtime.call('project.list', {} as never)).rejects.toBeInstanceOf(CcpRpcError);
    expect(b.r.of('errorAction')).toEqual([[{ kind: 'backoff', retryAfterMs: 5_000 }]]);
    expect(sent()).toBe(1);

    b.time.now += 3_000;
    const refused = await b.runtime.call('project.list', {} as never).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LiveCooldownError);
    expect((refused as LiveCooldownError).retryAfterMs).toBe(2_000);
    expect(sent()).toBe(1);
    // 冷却只针对被限流的方法。
    await expect(b.runtime.call('companion.ping', {})).resolves.toEqual({});

    b.time.now += 2_000;
    await expect(b.runtime.call('project.list', {} as never)).resolves.toEqual({ projects: [] });
    expect(sent()).toBe(2);
  });
});

// ══ Phase 1 R3：并发 / 竞态收口 ═══════════════════════════════════════════════════════

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const rateLimited = (retryAfterMs: number): Record<string, unknown> => ({
  error: { code: RPC_BUSINESS_ERROR, message: 'slow', data: { code: 'RATE_LIMITED', detail: { retryAfterMs } } },
});

/** 真实（不经事件循环之外的计时器）地等一小段：让 fake-indexeddb 的事务有机会提交。 */
const settleIo = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

// ── MAJOR 2：resume() 每次 await 之后复查代次 ───────────────────────────────────────

describe('R3 MAJOR 2: resume() re-checks the session generation after every await', () => {
  it('a resume() superseded by stop() while the KeyStore opens never emits paired(null), never clears stopped and never dials', async () => {
    const empty = await KeyStore.open({ indexedDB: new FakeIDBFactory() });
    const opening = deferred<KeyStore>();
    const r = recordingSink();
    const dial = vi.fn<Dialer<FrameLink>['dial']>(async () => {
      throw new Error('must not dial');
    });
    const runtime = createLiveRuntime({
      sink: r.sink,
      rpId: RP_ID,
      clientVersion: '0.2.0-public',
      openKeyStore: () => opening.promise,
      dialer: { dial },
      clock: new FakeClock(NOW),
      now: () => NOW,
    });
    const outcome = runtime.resume();
    runtime.stop();
    opening.resolve(empty);
    expect(await outcome).toBe('stopped');
    expect(r.of('paired')).toEqual([]);
    expect(dial).not.toHaveBeenCalled();
    // 被取代的那一次不留任何副作用：之后显式恢复照常报告未配对。
    expect(await runtime.resume()).toBe('unpaired');
    expect(r.of('paired')).toEqual([[null]]);
  });

  it('a resume() superseded by stop() while the session ticket loads never connects; only the next resume() does', async () => {
    const { store, gatewayKeys } = await provisioned();
    const { dialer, gateways } = gatewayDialer(gatewayKeys);
    const ticketGate = deferred<void>();
    const load = store.loadSessionTicket.bind(store);
    (store as { loadSessionTicket: KeyStore['loadSessionTicket'] }).loadSessionTicket = async () => {
      await ticketGate.promise;
      return load();
    };
    const r = recordingSink();
    const clock = new FakeClock(NOW);
    const runtime = createLiveRuntime({
      sink: r.sink,
      rpId: RP_ID,
      clientVersion: '0.2.0-public',
      openKeyStore: async () => store,
      dialer,
      clock,
      now: () => NOW,
    });
    const outcome = runtime.resume();
    await flushMicrotasks();
    runtime.stop();
    ticketGate.resolve();
    expect(await outcome).toBe('stopped');
    await clock.advance(60_000);
    expect(gateways).toHaveLength(0);
    expect(r.of('paired')).toEqual([]);
    expect(r.of('inboxReset')).toEqual([]);
    expect(runtime.connected).toBe(false);

    expect(await runtime.resume()).toBe('connecting');
    await until(() => runtime.connected);
    expect(gateways).toHaveLength(1);
    expect(r.of('paired')).toEqual([[{ deviceId: DEVICE_ID }]]);
  });
});

// ── MAJOR 3：配对等待签名密钥期间被中止 ─────────────────────────────────────────────

describe('R3 MAJOR 3: a pairing aborted while waiting for the device signing key', () => {
  const offer = (): PairingOffer => ({
    pairingId: 'AAECAwQFBgcICQoLDA0ODw',
    psk: new Uint8Array(32).fill(0x21),
    candidates: [TAILNET],
    expiresAt: null,
  });
  const signingKey = { publicKey: {} as CryptoKey, spki: new Uint8Array(91).fill(4) };

  it('never creates a NoiseHandshake once aborted: psk wiped, link closed, no handshake byte sent', async () => {
    const write = vi.spyOn(NoiseHandshake.prototype, 'writeMessage');
    const signing = deferred<typeof signingKey>();
    const getOrCreateSigningKey = vi.fn(() => signing.promise);
    const keyStore = { getOrCreateSigningKey } as unknown as KeyStore;
    const pair = memoryPair();
    let sent = 0;
    pair.onClientBytes(() => {
      sent += 1;
    });
    const controller = new AbortController();
    const pairingOffer = offer();
    const outcome = startPairing({ link: pair.link, offer: pairingOffer, keyStore, deviceName: 'phone', signal: controller.signal }).then(
      () => 'started',
      (error: unknown) => error,
    );
    await until(() => getOrCreateSigningKey.mock.calls.length === 1);
    controller.abort();
    expect(pair.link.closed).toBe(true);
    expect(zeroed(pairingOffer.psk)).toBe(true);

    // 签名密钥此刻才返回：旧续体不得再创建握手对象（否则 finish() 已执行过，无人销毁它）。
    signing.resolve(signingKey);
    expect(await outcome).toMatchObject({ name: 'PairingError', code: 'closed' });
    expect(write).not.toHaveBeenCalled();
    expect(sent).toBe(0);
  });

  it('an already-aborted signal is refused before the signing key is even requested', async () => {
    const getOrCreateSigningKey = vi.fn(async () => signingKey);
    const pair = memoryPair();
    const controller = new AbortController();
    controller.abort();
    await expect(
      startPairing({
        link: pair.link,
        offer: offer(),
        keyStore: { getOrCreateSigningKey } as unknown as KeyStore,
        deviceName: 'phone',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'PairingError', code: 'closed' });
    expect(getOrCreateSigningKey).not.toHaveBeenCalled();
    expect(pair.link.closed).toBe(true);
  });

  it('an abort after the handshake object exists destroys it synchronously (ephemeral key and chaining key wiped)', async () => {
    const destroy = vi.spyOn(NoiseHandshake.prototype, 'destroy');
    const keyStore = { getOrCreateSigningKey: async () => signingKey } as unknown as KeyStore;
    const pair = memoryPair();
    let sent = false;
    pair.onClientBytes(() => {
      sent = true;
    });
    const controller = new AbortController();
    const outcome = startPairing({ link: pair.link, offer: offer(), keyStore, deviceName: 'phone', signal: controller.signal }).then(
      () => 'started',
      (error: unknown) => error,
    );
    await until(() => sent);
    expect(destroy).not.toHaveBeenCalled();
    controller.abort();
    expect(destroy).toHaveBeenCalled();
    const inner = destroy.mock.contexts[0] as unknown as HandshakeInternals;
    expect(zeroed((inner.e as NoiseKeyPair).privateKey)).toBe(true);
    expect(zeroed(inner.symmetric.ck)).toBe(true);
    expect(pair.link.closed).toBe(true);
    expect(await outcome).toMatchObject({ name: 'PairingError', code: 'closed' });
  });
});

// ── MAJOR 4：发送前最后一道闸 ──────────────────────────────────────────────────────

describe('R3 MAJOR 4: the last gate before a request frame is written', () => {
  it('CcpClient.gate() refuses synchronously before any byte is written and without leaving a pending entry', async () => {
    const sent: string[] = [];
    const channel: RpcChannel = {
      send: (message) => {
        sent.push(message);
      },
      onMessage: () => () => undefined,
      onClose: () => () => undefined,
    };
    const client = new CcpClient({ channel });
    client.gate((method) => {
      if (method !== 'companion.ping') throw new LiveError('sealed');
    });
    await expect(client.call('inbox.list', { segment: 'all' })).rejects.toThrow('sealed');
    expect(sent).toEqual([]);
    expect(client.pendingCount).toBe(0);
    void client.call('companion.ping', {});
    expect(sent).toHaveLength(1);
    client.gate(null);
    void client.call('inbox.list', { segment: 'all' });
    expect(sent).toHaveLength(2);
  });

  it('a T1 call whose signature completes after the user confirmed self-revocation is never sent', async () => {
    // device.self_revoke 悬挂：链路保持打开，拦下 run.stop 的只能是发送闸（而不是已关闭的通道）。
    const b = await boot({ responder: (request) => (request.method === 'device.self_revoke' ? null : undefined) });
    const held = deferred<void>();
    const sign = b.store.sign.bind(b.store);
    let first = true;
    (b.store as { sign: KeyStore['sign'] }).sign = async (message) => {
      if (!first) return sign(message);
      first = false;
      await held.promise;
      return new Uint8Array(64).fill(1);
    };
    const stopping = b.runtime.callSigned('run.stop', { runId: 'run-1', expectedState: 'running' }).then(
      () => 'sent',
      (error: unknown) => error,
    );
    await flushMicrotasks();
    const revoking = b.runtime.selfRevoke();
    held.resolve();
    expect(await stopping).toMatchObject({ name: 'LiveError', message: 'sealed' });
    await until(() => b.gateways[0].requests.some((request) => request.method === 'device.self_revoke'));
    expect(b.gateways[0].requests.map((request) => request.method)).not.toContain('run.stop');
    await b.clock.advance(SELF_REVOKE_TIMEOUT_MS);
    await revoking;
    expect(await b.store.recordIds()).toEqual([]);
  });

  it('a second stage whose passkey assertion arrives after the seal is never submitted', async () => {
    const PAYLOAD = { title: '选择缓存策略', choice: 'opt-a' };
    const b = await boot({
      responder: (request) => {
        if (request.method === 'device.self_revoke') return null;
        return request.method === 'decision.resolve' ? confirmationRequired(request, PAYLOAD) : undefined;
      },
    });
    const approval = deferred<ConfirmationFactors>();
    let prepared: PreparedConfirmation | null = null;
    const signed = b.runtime
      .callWithConfirmation('decision.resolve', { runId: 'run-1', decisionId: 'dec-1', expectedRev: 3, choice: 'opt-a' }, (p) => {
        prepared = p;
        return approval.promise;
      })
      .then(
        () => 'resolved',
        (error: unknown) => error,
      );
    await until(() => prepared !== null);
    const revoking = b.runtime.selfRevoke();
    const data = new Uint8Array(37);
    data[32] = 0x05;
    approval.resolve({
      webauthn: {
        credId: toBase64Url(Uint8Array.of(9, 8, 7, 6)),
        nonce: (prepared as unknown as PreparedConfirmation).nonce,
        authenticatorData: toBase64Url(data),
        clientDataJSON: toBase64Url(utf8('{}')),
        signature: toBase64Url(new Uint8Array(70).fill(3)),
      },
    });
    expect(await signed).toMatchObject({ name: 'LiveError', message: 'sealed' });
    expect(b.gateways[0].requests.filter((request) => request.method === 'decision.resolve')).toHaveLength(1);
    // 封禁之后结算的签批静默丢弃：不发 failed、不路由 IX-3 动作。
    expect(b.r.phases()).toEqual(['requesting', 'awaiting-user']);
    expect(b.r.of('errorAction')).toEqual([]);
    await b.clock.advance(SELF_REVOKE_TIMEOUT_MS);
    await revoking;
  });
});

// ── MAJOR 7：全部收件箱快照经唯一串行队列 ────────────────────────────────────────────

describe('R3 MAJOR 7: every inbox.list snapshot goes through one serial queue', () => {
  function holdInbox(b: Booted) {
    const held: Request[] = [];
    b.responder.current = (request) => {
      if (request.method !== 'inbox.list') return undefined;
      held.push(request);
      return null;
    };
    const reply = (index: number, body: Record<string, unknown>): void =>
      b.gateways[0].send({ jsonrpc: '2.0', id: held[index].id, ...body });
    return { held, reply };
  }
  const event = (b: Booted, seq: number, kind: string, runId: string): void =>
    b.gateways[0].send({
      jsonrpc: '2.0',
      method: 'inbox.event',
      params: { seq, kind, projectId: 'demo-api', runId, summary: { type: kind, runId } },
    });
  const runIds = (b: Booted): string[][] =>
    b.r.of('inboxSnapshot').map((args) => (args[0] as InboxCard[]).map((card) => card.runId));

  it('a manual refresh overlapping an event re-list never runs concurrently and waits for its own (later) fetch', async () => {
    const b = await boot();
    const { held, reply } = holdInbox(b);
    const base = runIds(b).length;
    event(b, 1, 'decision.resolved', 'run-1');
    await until(() => held.length === 1);

    let manualDone = false;
    const manual = b.runtime.refreshInbox().then(() => {
      manualDone = true;
    });
    await flushMicrotasks();
    // 串行：手动刷新排在在途重拉之后，绝不并发第二个 inbox.list。
    expect(held).toHaveLength(1);

    // 在途的那次（仍含已决的 run-1）先到：按序写入；手动刷新不因它兑现，而是等它之后才开始的尾随拉取。
    reply(0, { result: { cards: CARDS, nextCursor: null } });
    await until(() => held.length === 2);
    expect(manualDone).toBe(false);
    reply(1, { result: { cards: [CARDS[1]], nextCursor: null } });
    await manual;
    expect(runIds(b).slice(base)).toEqual([
      ['run-1', 'run-2'],
      ['run-2'],
    ]);
    // 最终快照即最新一次请求的结果（已决卡退场后不会被旧分页放回）。
    await flushMicrotasks();
    expect(held).toHaveLength(2);
    expect(runIds(b).slice(-1)).toEqual([['run-2']]);
  });

  it('a failed in-flight fetch still runs the trailing re-list queued behind it, and its waiters resolve from that fetch', async () => {
    const b = await boot();
    const { held, reply } = holdInbox(b);
    const base = runIds(b).length;
    event(b, 1, 'decision.pending', 'run-new');
    await until(() => held.length === 1);
    // 在途期间又到一条集合变化事件 + 一次手动刷新：合并为同一次尾随拉取。
    event(b, 2, 'decision.resolved', 'run-1');
    await until(() => b.r.of('inboxEvents').length === 2);
    const manual = b.runtime.refreshInbox().then(
      () => 'ok',
      (error: unknown) => error,
    );
    await flushMicrotasks();
    expect(held).toHaveLength(1);

    reply(0, { error: { code: RPC_BUSINESS_ERROR, message: 'boom', data: { code: 'INTERNAL_ERROR' } } });
    await until(() => held.length === 2);
    reply(1, { result: { cards: [CARDS[1]], nextCursor: null } });
    expect(await manual).toBe('ok');
    expect(runIds(b).slice(base)).toEqual([['run-2']]);
    await flushMicrotasks();
    expect(held).toHaveLength(2);
  });
});

// ── MAJOR 9：companion.paths 只认最新请求的应答 ──────────────────────────────────────

describe('R3 MAJOR 9: companion.paths replies are only adopted for the latest request', () => {
  it('a late, older reply never writes a withdrawn relay back into memory or the session ticket', async () => {
    const b = await boot({
      candidates: [TAILNET, RELAY],
      responder: (request) => (request.method === 'companion.paths' ? { result: { candidates: [TAILNET, RELAY] } } : undefined),
    });
    expect(b.runtime.paths().map((item) => item.candidate.url)).toEqual([TAILNET.url, RELAY.url]);
    const held: Request[] = [];
    b.responder.current = (request) => {
      if (request.method !== 'companion.paths') return undefined;
      held.push(request);
      // 第一次（中继尚在时发出的请求）悬挂；第二次（新列表已撤下中继）立即应答。
      return held.length === 1 ? null : { result: { candidates: [TAILNET] } };
    };
    const gw = b.gateways[0];
    gw.send({ jsonrpc: '2.0', method: 'paths.changed', params: { epoch: 1 } });
    gw.send({ jsonrpc: '2.0', method: 'paths.changed', params: { epoch: 2 } });
    await until(() => held.length === 2);
    await until(async () => ((await b.store.loadSessionTicket())?.candidates ?? []).length === 1);
    expect(b.runtime.paths().map((item) => item.candidate.url)).toEqual([TAILNET.url]);

    // 旧请求的应答此刻才到（仍含已撤下的中继）：直接丢弃。
    gw.send({ jsonrpc: '2.0', id: held[0].id, result: { candidates: [TAILNET, RELAY] } });
    await flushMicrotasks();
    await settleIo();
    expect(b.runtime.paths().map((item) => item.candidate.url)).toEqual([TAILNET.url]);
    expect((await b.store.loadSessionTicket())?.candidates).toEqual([TAILNET]);
    expect(b.runtime.connected).toBe(true);
    await b.clock.advance(60_000);
    expect(b.gateways).toHaveLength(1);
  });
});

// ── MINOR #12：refreshInbox() / previewMerge() 的方法级冷却 ─────────────────────────────

describe('R3 MINOR #12: refreshInbox() and previewMerge() honour the per-method RATE_LIMITED cooldown', () => {
  it('registers the cooldown on the method that was limited and sends nothing until it expires, then catches up once', async () => {
    const limited = new Set(['inbox.list', 'merge.preview']);
    const b = await boot();
    b.responder.current = (request) => {
      if (!limited.has(request.method)) return undefined;
      limited.delete(request.method);
      return rateLimited(5_000);
    };
    const count = (method: string): number => b.gateways[0].requests.filter((request) => request.method === method).length;
    const lists = count('inbox.list');

    await expect(b.runtime.refreshInbox()).rejects.toBeInstanceOf(CcpRpcError);
    expect(b.r.of('errorAction')).toEqual([[{ kind: 'backoff', retryAfterMs: 5_000 }]]);
    expect(count('inbox.list')).toBe(lists + 1);

    b.time.now += 1_000;
    const refused = await b.runtime.refreshInbox().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(LiveCooldownError);
    expect((refused as LiveCooldownError).retryAfterMs).toBe(4_000);
    // inbox.event 触发的重拉同样不发请求。
    b.gateways[0].send({
      jsonrpc: '2.0',
      method: 'inbox.event',
      params: { seq: 1, kind: 'decision.resolved', projectId: 'demo-api', runId: 'run-1', summary: { type: 'decision.resolved' } },
    });
    await until(() => b.r.of('inboxEvents').length === 1);
    await flushMicrotasks();
    expect(count('inbox.list')).toBe(lists + 1);

    const preview = { runId: 'run-2', taskCardId: 'card-2' };
    await expect(b.runtime.previewMerge(preview)).rejects.toBeInstanceOf(CcpRpcError);
    expect(count('merge.preview')).toBe(1);
    await expect(b.runtime.previewMerge(preview)).rejects.toBeInstanceOf(LiveCooldownError);
    expect(count('merge.preview')).toBe(1);
    // 冷却只针对被限流的方法。
    await expect(b.runtime.call('companion.ping', {})).resolves.toEqual({});

    // 冷却到期：冷却期内被拒的快照补拉一次（无需新事件），手动刷新与预览恢复。
    b.time.now += 4_000;
    await b.clock.advance(4_000);
    await until(() => count('inbox.list') === lists + 2);
    await expect(b.runtime.refreshInbox()).resolves.toBeUndefined();
    expect(count('inbox.list')).toBe(lists + 3);
    // merge.preview 的冷却从它自己被限流的时刻（+1 s）起算：此刻还剩 1 s，仍不发请求。
    await expect(b.runtime.previewMerge(preview)).rejects.toMatchObject({ name: 'LiveCooldown', retryAfterMs: 1_000 });
    expect(count('merge.preview')).toBe(1);
    b.time.now += 1_000;
    await expect(b.runtime.previewMerge(preview)).resolves.toMatchObject({ nextCursor: null, targetState: 'clean' });
  });
});

// ══ Phase 1 R4：最终收口 ═══════════════════════════════════════════════════════════════

const internalError = (): Record<string, unknown> => ({
  error: { code: RPC_BUSINESS_ERROR, message: 'boom', data: { code: 'INTERNAL_ERROR' } },
});

const pushEvent = (gw: SessionGateway, seq: number, kind: string, runId: string): void =>
  gw.send({ jsonrpc: '2.0', method: 'inbox.event', params: { seq, kind, projectId: 'demo-api', runId, summary: { type: kind, runId } } });

// ── MAJOR 2：resume() 的拒绝出口同样复查代次 ────────────────────────────────────────────

describe('R4 MAJOR 2: a superseded resume() whose KeyStore / ticket / mailbox read rejects stays silent', () => {
  function runtimeWith(openKeyStore: () => Promise<KeyStore>, dialer: Dialer<FrameLink>) {
    const r = recordingSink();
    const clock = new FakeClock(NOW);
    const runtime = createLiveRuntime({
      sink: r.sink,
      rpId: RP_ID,
      clientVersion: '0.2.0-public',
      openKeyStore,
      dialer,
      clock,
      now: () => NOW,
    });
    return { runtime, r, clock };
  }
  const noDial = () =>
    vi.fn<Dialer<FrameLink>['dial']>(async () => {
      throw new Error('must not dial');
    });

  it('a KeyStore open that rejects after stop() settles as stopped without throwing and emits nothing', async () => {
    const opening = deferred<KeyStore>();
    const dial = noDial();
    const { runtime, r } = runtimeWith(() => opening.promise, { dial });
    const outcome = runtime.resume();
    runtime.stop();
    opening.reject(new Error('IndexedDB blocked'));
    expect(await outcome).toBe('stopped');
    expect(r.calls).toEqual([]);
    expect(dial).not.toHaveBeenCalled();
  });

  it('a session-ticket read that rejects after the revocation settles as revoked: no paired(null), no connection, no dial', async () => {
    const { store } = await provisioned();
    const gate = deferred<void>();
    let asked = false;
    (store as { loadSessionTicket: KeyStore['loadSessionTicket'] }).loadSessionTicket = async () => {
      asked = true;
      await gate.promise;
      throw new Error('transaction aborted');
    };
    const dial = noDial();
    const { runtime, r } = runtimeWith(async () => store, { dial });
    const outcome = runtime.resume();
    await until(() => asked);
    void runtime.revocation.revoke({ source: 'session-closing', revokedAt: null });
    gate.resolve();
    expect(await outcome).toBe('revoked');
    expect(r.of('paired')).toEqual([]);
    expect(r.of('connection')).toEqual([]);
    expect(dial).not.toHaveBeenCalled();
  });

  it('a relay mailbox-key unwrap that rejects after stop() settles as stopped: never paired, never dialled', async () => {
    const { store, gatewayKeys } = await provisioned();
    const { dialer, gateways } = gatewayDialer(gatewayKeys);
    const gate = deferred<void>();
    let asked = false;
    (store as { loadMailboxKey: KeyStore['loadMailboxKey'] }).loadMailboxKey = async () => {
      asked = true;
      await gate.promise;
      throw new Error('unwrap failed');
    };
    const { runtime, r, clock } = runtimeWith(async () => store, dialer);
    const outcome = runtime.resume();
    await until(() => asked);
    runtime.stop();
    gate.resolve();
    expect(await outcome).toBe('stopped');
    await clock.advance(60_000);
    expect(gateways).toHaveLength(0);
    expect(r.of('paired')).toEqual([]);
    expect(r.of('inboxReset')).toEqual([]);
  });

  it('a rejection that was not superseded still surfaces (genuine failures are never swallowed)', async () => {
    const { runtime } = runtimeWith(
      async () => {
        throw new Error('IndexedDB unavailable');
      },
      { dial: noDial() },
    );
    await expect(runtime.resume()).rejects.toThrow('IndexedDB unavailable');
  });
});

// ── MAJOR 7：首个快照失败不阻断同一连接上的订阅与路径同步 ───────────────────────────────────

describe('R4 MAJOR 7: a failed first snapshot never blocks inbox.subscribe or companion.paths on that connection', () => {
  const methods = (gw: SessionGateway): string[] => gw.requests.map((request) => request.method);
  const count = (gw: SessionGateway, method: string): number => methods(gw).filter((name) => name === method).length;

  it('subscribes and syncs paths right after the failed snapshot; a later manual refresh lands while live events keep flowing', async () => {
    let failFirst = true;
    // boot() 只在 companion.paths 发出且已连接后才返回：快照失败即跳过订阅与路径同步的实现会在这里等不到而失败。
    const b = await boot({
      responder: (request) => {
        if (request.method !== 'inbox.list' || !failFirst) return undefined;
        failFirst = false;
        return internalError();
      },
    });
    const gw = b.gateways[0];
    expect(count(gw, 'inbox.list')).toBe(1);
    expect(count(gw, 'inbox.subscribe')).toBe(1);
    expect(count(gw, 'companion.paths')).toBe(1);
    expect(methods(gw).indexOf('inbox.subscribe')).toBeGreaterThan(methods(gw).indexOf('inbox.list'));
    expect(b.r.of('inboxSnapshot')).toEqual([]);
    expect(b.r.of('errorAction')).toHaveLength(1);

    // 随后手动补刷成功：写入快照；当前连接上的订阅仍是建连时那一次（不重连、不重复订阅）。
    await b.runtime.refreshInbox();
    expect(b.r.of('inboxSnapshot')).toHaveLength(1);
    // 实时事件照常到达，且（快照已就绪）集合变化事件触发重拉。
    pushEvent(gw, 1, 'decision.resolved', 'run-1');
    await until(() => b.r.of('inboxSnapshot').length === 2);
    expect(b.r.of('inboxEvents')).toHaveLength(1);
    expect(count(gw, 'inbox.subscribe')).toBe(1);
    expect(b.gateways).toHaveLength(1);
    expect(b.runtime.connected).toBe(true);
  });

  it('a gap snapshot that fails after inbox.subscribe still syncs companion.paths', async () => {
    let lists = 0;
    const b = await boot({
      responder: (request) => {
        if (request.method === 'inbox.subscribe') return { result: { gap: true } };
        if (request.method === 'inbox.list' && (lists += 1) === 2) return internalError();
        return undefined;
      },
    });
    const gw = b.gateways[0];
    expect(count(gw, 'inbox.list')).toBe(2);
    expect(count(gw, 'inbox.subscribe')).toBe(1);
    expect(count(gw, 'companion.paths')).toBe(1);
    expect(b.r.of('inboxSnapshot')).toHaveLength(1);
    expect(b.r.of('errorAction')).toHaveLength(1);
  });
});

// ── MINOR #12：RATE_LIMITED 同步登记、尾随批次与 companion.paths 的冷却拦截 ─────────────────────

describe('R4 MINOR #12: RATE_LIMITED is registered synchronously; trailing inbox.list and companion.paths honour the cooldown', () => {
  const count = (b: Booted, method: string): number =>
    b.gateways[0].requests.filter((request) => request.method === method).length;

  it('a rate-limited in-flight inbox.list stops the trailing batch before it is sent, then catches up exactly once', async () => {
    const b = await boot();
    const gw = b.gateways[0];
    const held: Request[] = [];
    b.responder.current = (request) => {
      if (request.method !== 'inbox.list') return undefined;
      held.push(request);
      return null;
    };
    const lists = count(b, 'inbox.list');
    const snapshots = b.r.of('inboxSnapshot').length;
    pushEvent(gw, 1, 'decision.resolved', 'run-1');
    await until(() => held.length === 1);
    // 在途期间排队的手动刷新 = 尾随批次。
    const manual = b.runtime.refreshInbox().then(
      () => 'ok',
      (error: unknown) => error,
    );
    await flushMicrotasks();
    expect(held).toHaveLength(1);

    // 在途那次被限流：冷却在拒绝处同步登记，尾随批次在 coolDown() 处即被拦下——一个 inbox.list 都不再发出。
    gw.send({ jsonrpc: '2.0', id: held[0].id, ...rateLimited(5_000) });
    await flushMicrotasks();
    expect(count(b, 'inbox.list')).toBe(lists + 1);
    const refused = await manual;
    expect(refused).toBeInstanceOf(LiveCooldownError);
    expect((refused as LiveCooldownError).retryAfterMs).toBe(5_000);
    expect(b.r.of('errorAction')).toEqual([[{ kind: 'backoff', retryAfterMs: 5_000 }]]);

    // 冷却到期：无需新事件即补拉一次，且只补一次。
    b.responder.current = undefined;
    b.time.now += 5_000;
    await b.clock.advance(5_000);
    await until(() => b.r.of('inboxSnapshot').length === snapshots + 1);
    await flushMicrotasks();
    expect(count(b, 'inbox.list')).toBe(lists + 2);
  });

  it('companion.paths honours its cooldown: paths.changed inside it sends nothing and is caught up exactly once after expiry', async () => {
    const b = await boot();
    const gw = b.gateways[0];
    const before = count(b, 'companion.paths');
    let limited = true;
    b.responder.current = (request) => {
      if (request.method !== 'companion.paths' || !limited) return undefined;
      limited = false;
      return rateLimited(5_000);
    };
    gw.send({ jsonrpc: '2.0', method: 'paths.changed', params: { epoch: 1 } });
    await until(() => b.r.of('errorAction').length === 1);
    expect(b.r.of('errorAction')).toEqual([[{ kind: 'backoff', retryAfterMs: 5_000 }]]);
    expect(count(b, 'companion.paths')).toBe(before + 1);

    // 冷却期内再来两次 paths.changed：一个请求都不发，也不重复路由提示。
    b.time.now += 1_000;
    gw.send({ jsonrpc: '2.0', method: 'paths.changed', params: { epoch: 2 } });
    gw.send({ jsonrpc: '2.0', method: 'paths.changed', params: { epoch: 3 } });
    await flushMicrotasks();
    expect(count(b, 'companion.paths')).toBe(before + 1);
    expect(b.r.of('errorAction')).toHaveLength(1);

    // 到期后补拉恰好一次（两次被拒的 paths.changed 只占一个计时器）。
    b.time.now += 4_000;
    await b.clock.advance(4_000);
    await until(() => count(b, 'companion.paths') === before + 2);
    await flushMicrotasks();
    expect(count(b, 'companion.paths')).toBe(before + 2);
    expect(b.runtime.connected).toBe(true);
  });
});
