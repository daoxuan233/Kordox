// @vitest-environment node
// Stage 1A R2 闭环（Codex L2 七项 MAJOR + 两项 MINOR）：
// - MAJOR-1：裸 close 帧（握手前 / 会话期，含 DEVICE_REVOKED 原因）只断链、绝不擦除；经 Noise 认证的
//   session.closing{DEVICE_REVOKED} 与 RPC DEVICE_REVOKED 才擦除；
// - MAJOR-2：sign() / loadNoiseStatic() 迟到的秘密在撤权后被覆写并拒绝返回；openSession 等密钥后与握手在途时撤权即中止；
// - MAJOR-3：callWithConfirmation 强制 UP + UV，UV = 0 时第二段发送 0 次；
// - MAJOR-4：authorize() 拿到经核验的摘要原文、完整载荷（resolvedAttempt / shadowRef）与 normalized 只读视图；
// - MAJOR-5：DTLS 指纹只取承载 DataChannel 的 m=application 段，缺失 / 矛盾 / 多段即拒绝；
// - MAJOR-6：openSession 致命错即终止竞速（不起中继、不采纳迟到赢家、不探活）；中继 4409 等不可重试关闭码停止重连；
// - MAJOR-7：换钥按双向消息总数原地轮换（与 arr-ccp 一致），双向交错 RPC + 通知跨多次换钥不断链；
// - MINOR：u64 / u32 字段非负（attempt ≤ 2^32 − 1）；close 帧非法 UTF-8 原因串不抛错、立即断链。

import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { CompanionHelloResult } from '../../src/ccp/bindings/CompanionHelloResult';
import type { ConfirmationRequiredDetail } from '../../src/ccp/bindings/ConfirmationRequiredDetail';
import type { PathCandidate } from '../../src/ccp/bindings/PathCandidate';
import { CcpClient, CcpClientError, findUnsafeInteger, type ConfirmationFactors } from '../../src/ccp/client';
import { abbreviate, confirmGateDigestOf, normalize, paramsDigest } from '../../src/ccp/digest';
import { RPC_BUSINESS_ERROR, type RevocationSignal } from '../../src/ccp/errors';
import { decodeFrame, encodeCloseBody, encodeFrame } from '../../src/ccp/frame';
import { fromUtf8, toArrayBuffer, toBase64Url, utf8 } from '../../src/crypto/bytes';
import { DeviceRevocation, KeyStore, KeyStoreError } from '../../src/crypto/keys';
import {
  createSessionInitiator,
  encodeIkPrologue,
  generateKeyPair,
  NoiseError,
  NoiseHandshake,
  PATH_TAG,
  ZERO_FINGERPRINT,
  type CcpTransport,
  type NoiseKeyPair,
} from '../../src/crypto/noise';
import { WebAuthnError, type PreparedConfirmation } from '../../src/crypto/webauthn';
import {
  closeFrameReason,
  createCcpSessionHooks,
  SessionError,
  type CcpSessionOptions,
} from '../../src/transport/ccp-session';
import { isTerminalRelayClose } from '../../src/transport/dialers';
import {
  createFakeRpcPair,
  FakeClock,
  FakeDialer,
  flushMicrotasks,
  type FakeLink,
} from '../../src/transport/fake-transport';
import { PortLink, type PortAdapter, type PortHandlers, type TransportKind } from '../../src/transport/link';
import {
  DIRECT_PROBE_INTERVAL_MS,
  PathManager,
  PathTerminatedError,
  type PathEvent,
  type SessionHooks,
} from '../../src/transport/path-manager';
import {
  sdpFingerprint,
  WebRtcDirectDialer,
  type DataChannelLike,
  type PeerConnectionLike,
  type SessionDescriptionLike,
} from '../../src/transport/webrtc-direct';

const DEVICE_ID = 'demo-phone-1';
const NOW = 1_765_250_000_000;
const TAILNET: PathCandidate = { proto: 'wss', url: 'wss://demo-host.example-tailnet.ts.net:47001' };
const DIRECT: PathCandidate = { proto: 'webrtc-direct', url: 'webrtc-direct://192.0.2.10:47000' };
const RELAY: PathCandidate = { proto: 'relay', url: 'wss://relay.example.com/v1/mailbox/AAAAAAAAAAAAAAAAAAAAAA' };
const HELLO: CompanionHelloResult = {
  sessionId: '00112233445566778899aabbccddeeff',
  serverTime: NOW,
  maxSeq: 9,
  gap: false,
  device: {
    displayName: 'demo-phone-1',
    tierMax: 't2',
    scopes: ['demo-api'],
    allowTaskDispatch: true,
    maxTaskBudgetTokens: 200000,
    grants: [],
    webauthnRegistered: true,
    requireWebauthnT2: true,
  },
  features: { relay: true, k1: false, k2: false },
  limits: { maxFrameBytes: 65535 },
};
const CONTEXT = { afterSeq: 0, path: 'direct' as const, candidate: TAILNET };

function deferred<T = void>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'resolved';
  } catch (error) {
    if (error instanceof WebAuthnError) return error.code;
    if (error instanceof SessionError) return error.revoked ? 'session:revoked' : 'session';
    if (error instanceof KeyStoreError) return `keystore:${error.message}`;
    if (error instanceof CcpClientError) return 'client';
    return `other:${String(error)}`;
  }
}

// ── 内存链路 + 镜像 arr-kernel 的 TS 网关（Live::encrypt / decrypt 之后立即 rekey） ─────────────

interface MemoryPair {
  readonly link: PortLink;
  deliver(bytes: Uint8Array): void;
  onClientBytes(listener: (bytes: Uint8Array) => void): void;
}

function memoryPair(transport: TransportKind = 'wss', candidate: PathCandidate = TAILNET): MemoryPair {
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
    link: new PortLink(candidate, transport, port),
    deliver: (bytes) => handlers?.message(toArrayBuffer(bytes)),
    onClientBytes: (listener) => toGateway.push(listener),
  };
}

interface Gateway {
  readonly keys: NoiseKeyPair;
  readonly requests: { method: string; params: unknown }[];
  transport: CcpTransport | null;
  rekeys: number;
  /** true：应答入队，flush() 时才发出（模拟双向在途）。 */
  defer: boolean;
  /** 握手阶段改为回 close 帧（未认证）。 */
  handshakeClose: Uint8Array | null;
  /** 握手阶段不应答（在途握手）。 */
  holdHandshake: boolean;
  respond: (request: { id: string; method: string }) => Record<string, unknown>;
  send(message: unknown): void;
  flush(): void;
  closeFrame(body?: Uint8Array): void;
}

function gateway(pair: MemoryPair, rekeyInterval?: number): Gateway {
  const keys = generateKeyPair();
  const responder = new NoiseHandshake({
    pattern: 'IK',
    initiator: false,
    prologue: encodeIkPrologue({
      deviceId: DEVICE_ID,
      pathTag: PATH_TAG.tailnet,
      dtlsFpInitiator: ZERO_FINGERPRINT,
      dtlsFpResponder: ZERO_FINGERPRINT,
    }),
    staticKeyPair: keys,
  });
  const queue: unknown[] = [];
  const gw: Gateway = {
    keys,
    requests: [],
    transport: null,
    rekeys: 0,
    defer: false,
    handshakeClose: null,
    holdHandshake: false,
    respond: (request) => ({ result: request.method === 'companion.hello' ? HELLO : {} }),
    send(message) {
      const t = gw.transport as CcpTransport;
      const body = t.encrypt(utf8(JSON.stringify(message)));
      if (t.needsRekey()) {
        t.rekey();
        gw.rekeys += 1;
      }
      pair.deliver(encodeFrame('noise_transport', body));
    },
    flush() {
      for (const message of queue.splice(0)) gw.send(message);
    },
    closeFrame(body = new Uint8Array(0)) {
      pair.deliver(encodeFrame('close', body));
    },
  };
  pair.onClientBytes((bytes) => {
    const frame = decodeFrame(bytes);
    if (frame.kind === 'noise_handshake') {
      if (gw.handshakeClose) {
        gw.closeFrame(gw.handshakeClose);
        return;
      }
      if (gw.holdHandshake) return;
      responder.readMessage(frame.body);
      const reply = responder.writeMessage(new Uint8Array(0));
      gw.transport = responder.intoTransport({ rekeyInterval });
      pair.deliver(encodeFrame('noise_handshake', reply));
      return;
    }
    if (frame.kind === 'noise_transport' && gw.transport) {
      const t = gw.transport;
      const plaintext = t.decrypt(frame.body);
      if (t.needsRekey()) {
        t.rekey();
        gw.rekeys += 1;
      }
      const request = JSON.parse(fromUtf8(plaintext)) as { id: string; method: string; params: unknown };
      gw.requests.push({ method: request.method, params: request.params });
      const response = { jsonrpc: '2.0', id: request.id, ...gw.respond(request) };
      if (gw.defer) queue.push(response);
      else gw.send(response);
    }
  });
  return gw;
}

function hooksFor(gw: Gateway, extra: Partial<CcpSessionOptions> = {}) {
  const revocation = extra.revocation ?? new DeviceRevocation(() => NOW);
  const signals: RevocationSignal[] = [];
  const deviceKeys = generateKeyPair();
  const hooks = createCcpSessionHooks({
    deviceId: DEVICE_ID,
    gatewayStatic: gw.keys.publicKey,
    staticKeyPair: () => deviceKeys,
    clientVersion: '0.2.0-public',
    revocation,
    hooks: { onDeviceRevoked: (signal) => signals.push(signal) },
    ...extra,
  });
  return { hooks, revocation, signals, deviceKeys };
}

async function provisionedStore(): Promise<KeyStore> {
  const store = await KeyStore.open({ indexedDB: new FakeIDBFactory() });
  await store.getOrCreateSigningKey();
  await store.storeNoiseStatic(new Uint8Array(32).fill(7));
  return store;
}

describe('MAJOR-1: unauthenticated close frames never trigger the durable wipe', () => {
  it('a bare close frame with reason DEVICE_REVOKED during the session only disconnects', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    const store = await provisionedStore();
    const t = hooksFor(gw);
    t.revocation.attachKeyStore(store);
    const session = await t.hooks.openSession(pair.link, CONTEXT);
    gw.closeFrame(encodeCloseBody(1, 'DEVICE_REVOKED'));
    expect(pair.link.closed).toBe(true);
    expect(t.revocation.revoked).toBe(false);
    expect(t.signals).toEqual([]);
    expect(store.revoked).toBe(false);
    expect(await store.recordIds()).toEqual(['device-signing', 'noise-kek', 'noise-static']);
    expect(session.client.pendingCount).toBe(0);
  });

  it('a bare close frame answering the IK handshake fails the session without revoking', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    gw.handshakeClose = encodeCloseBody(1, 'DEVICE_REVOKED');
    const t = hooksFor(gw);
    const error = await t.hooks.openSession(pair.link, CONTEXT).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).revoked).toBe(false);
    expect(t.revocation.revoked).toBe(false);
    expect(t.signals).toEqual([]);
    expect(pair.link.closed).toBe(true);
  });

  it('an authenticated session.closing{DEVICE_REVOKED} wipes the key store', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    const store = await provisionedStore();
    const t = hooksFor(gw);
    t.revocation.attachKeyStore(store);
    const session = await t.hooks.openSession(pair.link, CONTEXT);
    gw.send({ jsonrpc: '2.0', method: 'session.closing', params: { reason: 'DEVICE_REVOKED' } });
    expect(t.revocation.signal).toEqual({ source: 'session-closing', revokedAt: null });
    expect(t.signals).toHaveLength(1);
    expect(session.transport.isDestroyed).toBe(true);
    expect(pair.link.closed).toBe(true);
    await t.revocation.revoke({ source: 'session-closing', revokedAt: null });
    expect(await store.recordIds()).toEqual([]);
  });

  it('an authenticated RPC DEVICE_REVOKED error wipes as well', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    const t = hooksFor(gw);
    const session = await t.hooks.openSession(pair.link, CONTEXT);
    gw.respond = () => ({
      error: { code: RPC_BUSINESS_ERROR, message: 'revoked', data: { code: 'DEVICE_REVOKED', detail: { revokedAt: NOW } } },
    });
    await expect(session.client.call('companion.ping', {})).rejects.toThrow();
    expect(t.revocation.signal).toEqual({ source: 'rpc-error', revokedAt: NOW });
    expect(pair.link.closed).toBe(true);
  });
});

describe('MAJOR-2: revocation racing in-flight key operations', () => {
  /** 包一层 SubtleCrypto：指定方法的结果在 gate 打开后才返回，并记录返回的 ArrayBuffer。 */
  function gatedSubtle(method: 'sign' | 'decrypt') {
    const gate = deferred();
    const produced: ArrayBuffer[] = [];
    let armed = false;
    const subtle = new Proxy(globalThis.crypto.subtle, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== 'function') return value;
        const bound = (value as (...args: unknown[]) => unknown).bind(target);
        if (prop !== method) return bound;
        return async (...args: unknown[]) => {
          const result = (await bound(...args)) as ArrayBuffer;
          if (armed) {
            produced.push(result);
            await gate.promise;
          }
          return result;
        };
      },
    });
    return { subtle, gate, produced, arm: () => (armed = true) };
  }

  it('sign(): a signature produced after revocation is zeroed and never returned', async () => {
    const g = gatedSubtle('sign');
    const store = await KeyStore.open({ indexedDB: new FakeIDBFactory(), subtle: g.subtle });
    await store.getOrCreateSigningKey();
    const revocation = new DeviceRevocation(() => NOW);
    revocation.attachKeyStore(store);
    g.arm();
    const pending = store.sign(utf8('late')).then(
      () => 'resolved',
      (error: unknown) => String(error),
    );
    while (g.produced.length === 0) await flushMicrotasks();
    void revocation.revoke({ source: 'rpc-error', revokedAt: NOW });
    g.gate.resolve();
    expect(await pending).toMatch(/revoked/);
    expect(new Uint8Array(g.produced[0]).every((byte) => byte === 0)).toBe(true);
  });

  it('loadNoiseStatic(): plaintext unwrapped after revocation is zeroed and never returned', async () => {
    const g = gatedSubtle('decrypt');
    const store = await KeyStore.open({ indexedDB: new FakeIDBFactory(), subtle: g.subtle });
    await store.storeNoiseStatic(new Uint8Array(32).fill(7));
    g.arm();
    const pending = store.loadNoiseStatic().then(
      () => 'resolved',
      (error: unknown) => String(error),
    );
    while (g.produced.length === 0) await flushMicrotasks();
    expect(new Uint8Array(g.produced[0])[0]).toBe(7);
    store.markRevoked();
    g.gate.resolve();
    expect(await pending).toMatch(/revoked/);
    expect(new Uint8Array(g.produced[0]).every((byte) => byte === 0)).toBe(true);
  });

  it('openSession(): a key pair arriving after revocation is wiped and no handshake is sent', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    const keyGate = deferred<NoiseKeyPair>();
    const late = generateKeyPair();
    const t = hooksFor(gw, { staticKeyPair: () => keyGate.promise });
    const sent: Uint8Array[] = [];
    pair.onClientBytes((bytes) => sent.push(bytes));
    const pending = outcome(() => t.hooks.openSession(pair.link, CONTEXT));
    await flushMicrotasks();
    void t.revocation.revoke({ source: 'session-closing', revokedAt: null });
    keyGate.resolve(late);
    expect(await pending).toBe('session:revoked');
    expect(late.privateKey.every((byte) => byte === 0)).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('openSession(): revocation during an in-flight handshake aborts it and wipes the static key', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    gw.holdHandshake = true;
    const t = hooksFor(gw);
    const pending = outcome(() => t.hooks.openSession(pair.link, CONTEXT));
    await flushMicrotasks();
    expect(pair.link.closed).toBe(false);
    void t.revocation.revoke({ source: 'rpc-error', revokedAt: NOW });
    expect(await pending).toBe('session:revoked');
    expect(pair.link.closed).toBe(true);
    expect(t.deviceKeys.privateKey.every((byte) => byte === 0)).toBe(true);
  });

  it('disposeStaticKey: the unwrapped private key copy is wiped once the handshake ends', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    const copies: NoiseKeyPair[] = [];
    const source = generateKeyPair();
    const t = hooksFor(gw, {
      disposeStaticKey: true,
      staticKeyPair: () => {
        const copy = { privateKey: source.privateKey.slice(), publicKey: source.publicKey };
        copies.push(copy);
        return copy;
      },
    });
    await t.hooks.openSession(pair.link, CONTEXT);
    expect(copies).toHaveLength(1);
    expect(copies[0].privateKey.every((byte) => byte === 0)).toBe(true);
    expect(source.privateKey.some((byte) => byte !== 0)).toBe(true);
  });
});

// ── 两段式（MAJOR-3 / MAJOR-4） ─────────────────────────────────────────────────────

const RP_ID = 'pwa-preview.example.com';
const SESSION_ID = Uint8Array.from({ length: 16 }, (_, i) => i * 7);
const NONCE = toBase64Url(Uint8Array.from({ length: 32 }, (_, i) => 255 - i));
const MERGE_PARAMS = {
  runId: 'demo-run',
  taskCardId: 'demo-card',
  expectedOutputsDigest: 'a'.repeat(64),
  expectedTargetHead: 'b'.repeat(40),
  expectedTargetState: 'clean',
  approvedOutOfScopePaths: ['docs/b.md', 'docs/a.md'],
  allowRemerge: false,
  idempotencyKey: 'demo-key',
};
const MERGE_PAYLOAD = {
  mode: 'merge',
  approvedOutOfScopePaths: ['docs/a.md', 'docs/b.md'],
  resolvedAttempt: 3,
  shadowRef: 'refs/kordox/shadow/demo',
};

async function confirmGateway(payload: unknown) {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const signer = {
    sign: async (message: Uint8Array) =>
      new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, toArrayBuffer(message))),
  };
  const { client: channel, server } = createFakeRpcPair();
  const client = new CcpClient({ channel, signer, now: () => NOW });
  client.setSession({ sessionId: SESSION_ID, deviceId: DEVICE_ID });
  const requests: Record<string, unknown>[] = [];
  let detail: ConfirmationRequiredDetail | null = null;
  server.onRequest((text) => {
    const request = JSON.parse(text) as { id: string; params: Record<string, unknown> };
    requests.push(request.params);
    if (requests.length === 1) {
      const { auth: _auth, ...params } = request.params;
      detail = {
        confirm: {
          reason: 'out_of_scope_merge',
          digest: confirmGateDigestOf('out_of_scope_merge', 't2', payload),
          summary: abbreviate(payload),
        },
        params: { digest: paramsDigest('merge.apply', params), normalized: abbreviate(normalize('merge.apply', params)) },
        webauthn: { nonce: NONCE, rpId: RP_ID, expiresAt: NOW + 60_000 },
      };
      server.deliver(
        JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: RPC_BUSINESS_ERROR, message: 'confirm', data: { code: 'CONFIRMATION_REQUIRED', detail } },
        }),
      );
      return;
    }
    server.deliver(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } }));
  });
  return { client, requests, detail: () => detail };
}

function assertion(flags: number, authenticatorData?: string): ConfirmationFactors {
  const data = new Uint8Array(37);
  data[32] = flags;
  return {
    webauthn: {
      credId: toBase64Url(Uint8Array.of(1, 2, 3, 4)),
      nonce: NONCE,
      authenticatorData: authenticatorData ?? toBase64Url(data),
      clientDataJSON: toBase64Url(utf8('{"type":"webauthn.get"}')),
      signature: toBase64Url(new Uint8Array(70)),
    },
  };
}

describe('MAJOR-3: the second stage requires local UP + UV', () => {
  it.each([
    ['UP only', 0x01],
    ['UV only', 0x04],
    ['neither', 0x00],
  ])('refuses an assertion with %s and sends the second stage 0 times', async (_name, flags) => {
    const g = await confirmGateway(MERGE_PAYLOAD);
    let authorized = 0;
    const result = await outcome(() =>
      g.client.callWithConfirmation('merge.apply', MERGE_PARAMS, {
        rpId: RP_ID,
        authorize: async () => {
          authorized += 1;
          return assertion(flags);
        },
      }),
    );
    expect(result).toBe('USER_NOT_VERIFIED');
    expect(authorized).toBe(1);
    expect(g.requests).toHaveLength(1);
  });

  it.each([
    ['non-base64url authenticatorData', 'not*base64'],
    ['truncated authenticatorData', toBase64Url(new Uint8Array(20))],
  ])('refuses %s', async (_name, data) => {
    const g = await confirmGateway(MERGE_PAYLOAD);
    const result = await outcome(() =>
      g.client.callWithConfirmation('merge.apply', MERGE_PARAMS, { rpId: RP_ID, authorize: async () => assertion(0x05, data) }),
    );
    expect(result).toBe('RESPONSE_INVALID');
    expect(g.requests).toHaveLength(1);
  });

  it('sends the second stage once UP + UV are set', async () => {
    const g = await confirmGateway(MERGE_PAYLOAD);
    const result = await g.client.callWithConfirmation('merge.apply', MERGE_PARAMS, {
      rpId: RP_ID,
      authorize: async () => assertion(0x05),
    });
    expect(result).toEqual({ ok: true });
    expect(g.requests).toHaveLength(2);
  });
});

describe('MAJOR-4: authorize() receives the verified, read-only display view', () => {
  it('exposes the summary, the restored payload and params.normalized, all deep-frozen', async () => {
    const g = await confirmGateway(MERGE_PAYLOAD);
    let seen: PreparedConfirmation | null = null;
    await g.client.callWithConfirmation('merge.apply', MERGE_PARAMS, {
      rpId: RP_ID,
      authorize: async (prepared) => {
        seen = prepared;
        expect(() => {
          (prepared.payload as Record<string, unknown>).resolvedAttempt = 9;
        }).toThrow(TypeError);
        expect(() => {
          (prepared.secondStageParams as Record<string, unknown>).allowRemerge = true;
        }).toThrow(TypeError);
        expect(() => {
          ((prepared.secondStageParams.approvedOutOfScopePaths as string[]) ?? []).push('etc/passwd');
        }).toThrow(TypeError);
        return assertion(0x05);
      },
    });
    const prepared = seen as unknown as PreparedConfirmation;
    expect(prepared.payload).toEqual(MERGE_PAYLOAD);
    expect((prepared.payload as { resolvedAttempt: number }).resolvedAttempt).toBe(3);
    expect((prepared.payload as { shadowRef: string }).shadowRef).toBe('refs/kordox/shadow/demo');
    expect(prepared.summary).toEqual(abbreviate(MERGE_PAYLOAD));
    expect(prepared.normalized).toEqual(g.detail()?.params.normalized);
    for (const value of [prepared, prepared.payload, prepared.summary, prepared.normalized, prepared.secondStageParams]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    // 调用方自己的参数对象不被冻结；第二段按核验时的参数原样发出。
    expect(Object.isFrozen(MERGE_PARAMS)).toBe(false);
    expect(Object.isFrozen(MERGE_PARAMS.approvedOutOfScopePaths)).toBe(false);
    expect(g.requests[1].allowRemerge).toBe(false);
    expect(g.requests[1].approvedOutOfScopePaths).toEqual(MERGE_PARAMS.approvedOutOfScopePaths);
  });

  it('shows the full > 50 path list restored from pagination while the summary stays abbreviated', async () => {
    const paths = Array.from({ length: 73 }, (_, n) => `src/file-${String(n).padStart(3, '0')}.ts`);
    const payload = { mode: 'merge', approvedOutOfScopePaths: paths, resolvedAttempt: 2 };
    const g = await confirmGateway(payload);
    let seen: PreparedConfirmation | null = null;
    await g.client.callWithConfirmation(
      'merge.apply',
      { ...MERGE_PARAMS, approvedOutOfScopePaths: paths },
      {
        rpId: RP_ID,
        fullPaths: async () => ({ approvedOutOfScopePaths: paths }),
        authorize: async (prepared) => {
          seen = prepared;
          return assertion(0x05);
        },
      },
    );
    const prepared = seen as unknown as PreparedConfirmation;
    expect((prepared.summary as { approvedOutOfScopePaths: string[] }).approvedOutOfScopePaths).toHaveLength(50);
    expect(typeof (prepared.summary as { pathsDigest?: unknown }).pathsDigest).toBe('string');
    expect((prepared.payload as { approvedOutOfScopePaths: string[] }).approvedOutOfScopePaths).toEqual(paths);
  });
});

// ── MAJOR-5：m=application 段绑定 ─────────────────────────────────────────────────────

const fp = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const colonHex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join(':');
const fpLine = (bytes: Uint8Array, algorithm = 'sha-256'): string => `a=fingerprint:${algorithm} ${colonHex(bytes)}`;
const HEAD = ['v=0', 'o=- 1 2 IN IP4 192.0.2.1', 's=-', 't=0 0'];
const APP = 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel';
const sdp = (...lines: string[]): string => `${[...HEAD, ...lines].join('\r\n')}\r\n`;

describe('MAJOR-5: the DTLS fingerprint is bound to the m=application section', () => {
  it.each([
    ['media-level fingerprint', sdp(APP, 'a=mid:0', fpLine(fp(0xab)), 'a=sctp-port:5000'), fp(0xab)],
    ['session-level fingerprint applying to the section', sdp(fpLine(fp(0xab)), APP, 'a=mid:0'), fp(0xab)],
    ['identical session- and media-level fingerprints', sdp(fpLine(fp(0xab)), APP, fpLine(fp(0xab))), fp(0xab)],
    ['sha-1 ignored next to sha-256', sdp(APP, fpLine(new Uint8Array(20).fill(1), 'sha-1'), fpLine(fp(0xab))), fp(0xab)],
    [
      'audio fingerprints are never taken',
      sdp('m=audio 9 UDP/TLS/RTP/SAVPF 111', fpLine(fp(0x11)), APP, fpLine(fp(0xab))),
      fp(0xab),
    ],
    ['LF-only line endings', [...HEAD, APP, fpLine(fp(0xab))].join('\n'), fp(0xab)],
  ])('accepts %s', (_name, text, expected) => {
    expect(sdpFingerprint(text)).toEqual(expected);
  });

  it.each([
    ['no m=application section', sdp(fpLine(fp(0xab)))],
    ['a fingerprint only in m=audio', sdp('m=audio 9 UDP/TLS/RTP/SAVPF 111', fpLine(fp(0xab)), APP, 'a=mid:1')],
    ['contradicting fingerprints in the section', sdp(APP, fpLine(fp(0xab)), fpLine(fp(0xcd)))],
    ['session-level contradicting the section', sdp(fpLine(fp(0xcd)), APP, fpLine(fp(0xab)))],
    ['two m=application sections', sdp(APP, fpLine(fp(0xab)), APP, fpLine(fp(0xab)))],
    ['a rejected (port 0) section', sdp('m=application 0 UDP/DTLS/SCTP webrtc-datachannel', fpLine(fp(0xab)))],
    ['a non-SCTP application section', sdp('m=application 9 UDP/BFCP *', fpLine(fp(0xab)))],
    ['a malformed sha-256 value', sdp(APP, fpLine(new Uint8Array(31).fill(0xab)))],
    ['a non-hex sha-256 value', sdp(APP, `a=fingerprint:sha-256 ${'ZZ:'.repeat(31)}ZZ`)],
    ['only sha-1', sdp(APP, fpLine(new Uint8Array(20).fill(1), 'sha-1'))],
  ])('rejects %s', (_name, text) => {
    expect(sdpFingerprint(text)).toBeNull();
  });

  it('refuses to dial when the paired fingerprint appears only outside m=application', async () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const emitter = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(listener);
      },
      removeEventListener: (type: string, listener: (event: unknown) => void) => listeners.get(type)?.delete(listener),
    };
    let closed = false;
    const channel: DataChannelLike = { binaryType: 'blob', readyState: 'connecting', send: () => undefined, close: () => undefined, ...emitter };
    const peer: PeerConnectionLike = {
      localDescription: null,
      connectionState: 'new',
      createDataChannel: () => channel,
      createOffer: () => Promise.resolve({ type: 'offer', sdp: sdp(APP, fpLine(fp(0x11))) }),
      setLocalDescription(description: SessionDescriptionLike) {
        (this as { localDescription: SessionDescriptionLike | null }).localDescription = description;
        return Promise.resolve();
      },
      setRemoteDescription: () => Promise.resolve(),
      close: () => {
        closed = true;
      },
      ...emitter,
    };
    const dialer = new WebRtcDirectDialer({
      signaling: () => ({
        exchange: () =>
          Promise.resolve({ type: 'answer', sdp: sdp('m=audio 9 UDP/TLS/RTP/SAVPF 111', fpLine(fp(0xab)), APP, 'a=mid:1') }),
      }),
      createPeerConnection: () => peer,
    });
    const error = await dialer
      .dial({ proto: 'webrtc', url: `webrtc://192.0.2.10:47000#${'ab'.repeat(32)}` }, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(String(error)).toMatch(/fingerprint/);
    expect(closed).toBe(true);
  });
});

// ── MAJOR-6：致命错与不可重试关闭码 ─────────────────────────────────────────────────

describe('MAJOR-6: fatal errors end the race; non-retryable relay closes stop reconnection', () => {
  type S = { readonly id: string };
  const fatalError = new SessionError('device revoked', true);
  const isFatal = (error: unknown): boolean => error instanceof SessionError && error.revoked;

  function manager(
    clock: FakeClock,
    dialer: FakeDialer,
    hooks: SessionHooks<S, FakeLink>,
    candidates: readonly PathCandidate[],
    extra: { isTerminalClose?: () => boolean } = {},
  ) {
    const events: PathEvent[] = [];
    const pm = new PathManager({
      dialer,
      hooks,
      candidates: () => candidates,
      clock,
      isFatal,
      isTerminalClose: extra.isTerminalClose,
      onEvent: (event) => events.push(event),
    });
    return { pm, events };
  }

  it('stops at the first fatal openSession: the relay is never dialled and nothing is retried', async () => {
    const clock = new FakeClock();
    const dialer = new FakeDialer(clock, { [DIRECT.url]: { delayMs: 10 }, [RELAY.url]: { delayMs: 10 } });
    const { pm, events } = manager(
      clock,
      dialer,
      { openSession: () => Promise.reject(fatalError), ping: () => Promise.resolve(), closeSession: () => undefined },
      [DIRECT, RELAY],
    );
    pm.start();
    await clock.advance(10);
    expect(pm.state).toEqual({ phase: 'closed' });
    expect(events.filter((event) => event.type === 'fatal')).toEqual([{ type: 'fatal', error: fatalError }]);
    await clock.advance(60_000);
    expect(dialer.dials.map((dial) => dial.url)).toEqual([DIRECT.url]);
  });

  it('never adopts a winner that completes after the fatal error', async () => {
    const clock = new FakeClock();
    const dialer = new FakeDialer(clock, { [DIRECT.url]: { delayMs: 400 }, [RELAY.url]: { delayMs: 50 } });
    const relaySession = deferred<S>();
    const closed: string[] = [];
    const { pm } = manager(
      clock,
      dialer,
      {
        openSession: (link) => (link.candidate.url === DIRECT.url ? Promise.reject(fatalError) : relaySession.promise),
        ping: () => Promise.resolve(),
        closeSession: (session) => closed.push(session.id),
      },
      [DIRECT, RELAY],
    );
    pm.start();
    await clock.advance(350);
    expect(dialer.dialsTo(RELAY.url)).toHaveLength(1);
    expect(pm.state.phase).toBe('connecting');
    await clock.advance(50);
    expect(pm.state).toEqual({ phase: 'closed' });
    relaySession.resolve({ id: 'late-relay' });
    await flushMicrotasks();
    expect(closed).toEqual(['late-relay']);
    expect(pm.session).toBeNull();
    expect(dialer.links.every((link) => link.closed)).toBe(true);
  });

  it('a fatal error while probing the direct path stops the manager', async () => {
    const clock = new FakeClock();
    const dialer = new FakeDialer(clock, { [DIRECT.url]: { delayMs: 0, fail: true }, [RELAY.url]: { delayMs: 10 } });
    const { pm, events } = manager(
      clock,
      dialer,
      {
        openSession: (link) => (link.candidate.url === DIRECT.url ? Promise.reject(fatalError) : Promise.resolve({ id: 'relay' })),
        ping: () => Promise.resolve(),
        closeSession: () => undefined,
      },
      [DIRECT, RELAY],
    );
    pm.start();
    await clock.advance(10);
    expect(pm.state).toMatchObject({ phase: 'connected', path: 'relay' });
    dialer.setRoute(DIRECT.url, { delayMs: 10 });
    await clock.advance(DIRECT_PROBE_INTERVAL_MS + 20);
    expect(pm.state).toEqual({ phase: 'closed' });
    expect(events.some((event) => event.type === 'fatal')).toBe(true);
  });

  it.each([
    [true, 'closed', 1],
    [false, 'connected', 2],
  ] as const)('a closed relay link with terminal = %s ends %s after %i dial(s)', async (terminal, phase, dials) => {
    const clock = new FakeClock();
    const dialer = new FakeDialer(clock, { [RELAY.url]: { delayMs: 10 } });
    const { pm, events } = manager(
      clock,
      dialer,
      { openSession: () => Promise.resolve({ id: 'relay' }), ping: () => Promise.resolve(), closeSession: () => undefined },
      [RELAY],
      { isTerminalClose: () => terminal },
    );
    pm.start();
    await clock.advance(10);
    dialer.links[0].drop();
    await clock.advance(60_000);
    expect(pm.state.phase).toBe(phase);
    expect(dialer.dials).toHaveLength(dials);
    const fatal = events.find((event) => event.type === 'fatal');
    if (terminal) expect((fatal as { error: unknown }).error).toBeInstanceOf(PathTerminatedError);
    else expect(fatal).toBeUndefined();
    pm.stop();
  });

  it('isTerminalRelayClose consumes isRetryableRelayClose for remote relay closes only', () => {
    const closedWith = (transport: TransportKind, code: number | null, remote = true): boolean => {
      let handlers: PortHandlers | null = null;
      const port: PortAdapter = {
        send: () => undefined,
        close: () => undefined,
        attach: (h) => {
          handlers = h;
          return () => undefined;
        },
      };
      const link = new PortLink(RELAY, transport, port);
      if (remote) (handlers as PortHandlers | null)?.close(code, '');
      else link.close(code ?? undefined);
      return isTerminalRelayClose(link);
    };
    expect(closedWith('relay', 4409)).toBe(true);
    expect(closedWith('relay', 4403)).toBe(true);
    expect(closedWith('relay', 4415)).toBe(true);
    expect(closedWith('relay', 4404)).toBe(false);
    expect(closedWith('relay', 4401)).toBe(false);
    expect(closedWith('relay', 4429)).toBe(false);
    expect(closedWith('relay', 1006)).toBe(false);
    expect(closedWith('relay', null)).toBe(false);
    expect(closedWith('wss', 4409)).toBe(false);
    expect(closedWith('relay', 4409, false)).toBe(false);
  });
});

// ── MAJOR-7：双向总数换钥 ───────────────────────────────────────────────────────────

function ikTransports(rekeyInterval: number): { phone: CcpTransport; gateway: CcpTransport } {
  const gatewayKeys = generateKeyPair();
  const prologue = {
    deviceId: DEVICE_ID,
    pathTag: PATH_TAG.tailnet,
    dtlsFpInitiator: ZERO_FINGERPRINT,
    dtlsFpResponder: ZERO_FINGERPRINT,
  };
  const initiator = createSessionInitiator({ prologue, staticKeyPair: generateKeyPair(), gatewayStatic: gatewayKeys.publicKey });
  const responder = new NoiseHandshake({
    pattern: 'IK',
    initiator: false,
    prologue: encodeIkPrologue(prologue),
    staticKeyPair: gatewayKeys,
  });
  responder.readMessage(initiator.writeMessage());
  initiator.readMessage(responder.writeMessage());
  return { phone: initiator.intoTransport({ rekeyInterval }), gateway: responder.intoTransport({ rekeyInterval }) };
}

/** arr-kernel Live 的换钥时序：每次 encrypt / decrypt 之后 needs_rekey → rekey。 */
function live(transport: CcpTransport) {
  let rekeys = 0;
  const due = (): void => {
    if (transport.needsRekey()) {
      transport.rekey();
      rekeys += 1;
    }
  };
  return {
    seal(text: string): Uint8Array {
      const body = transport.encrypt(utf8(text));
      due();
      return body;
    },
    open(body: Uint8Array): string {
      const text = fromUtf8(transport.decrypt(body));
      due();
      return text;
    },
    rekeys: () => rekeys,
  };
}

describe('MAJOR-7: rekey on the both-direction message total, in place, like arr-ccp', () => {
  it('counts encrypt + decrypt together and needs a rekey at the shared boundary', () => {
    const { phone, gateway } = ikTransports(4);
    gateway.decrypt(phone.encrypt(utf8('a')));
    phone.decrypt(gateway.encrypt(utf8('b')));
    gateway.decrypt(phone.encrypt(utf8('c')));
    expect(phone.needsRekey()).toBe(false);
    phone.decrypt(gateway.encrypt(utf8('d')));
    // 每个方向只有 2 条：旧的「按方向计数」不会换钥，而 arr-ccp 的总数计数已到 4。
    expect([phone.messagesSinceRekey, gateway.messagesSinceRekey]).toEqual([4, 4]);
    expect(phone.needsRekey()).toBe(true);
    expect(gateway.needsRekey()).toBe(true);
    const nonces = [phone.sendNonce, phone.receiveNonce];
    phone.rekey();
    gateway.rekey();
    expect([phone.sendNonce, phone.receiveNonce]).toEqual(nonces);
    expect(phone.messagesSinceRekey).toBe(0);
    expect(fromUtf8(gateway.decrypt(phone.encrypt(utf8('after'))))).toBe('after');
    expect(fromUtf8(phone.decrypt(gateway.encrypt(utf8('back'))))).toBe('back');
  });

  it('stays in sync across many boundaries with interleaved traffic in both directions', () => {
    const { phone, gateway } = ikTransports(3);
    const p = live(phone);
    const g = live(gateway);
    const pattern = 'ppgpgggpppgpgpgggpgppgpggp';
    for (const [index, direction] of [...pattern].entries()) {
      const text = `m${index}`;
      expect(direction === 'p' ? g.open(p.seal(text)) : p.open(g.seal(text))).toBe(text);
    }
    expect(p.rekeys()).toBe(Math.floor(pattern.length / 3));
    expect(g.rekeys()).toBe(p.rekeys());
  });

  it('a peer that ignores the shared boundary can no longer decrypt (the per-direction bug)', () => {
    const { phone, gateway } = ikTransports(2);
    const g = live(gateway);
    g.open(phone.encrypt(utf8('a')));
    // 网关处理第 2 条（总数 2）后原地换钥；按旧口径不换钥的一端仍能解开这条旧钥消息，下一条即失败。
    expect(fromUtf8(phone.decrypt(g.seal('b')))).toBe('b');
    expect(phone.needsRekey()).toBe(true);
    expect(() => phone.decrypt(g.seal('c'))).toThrow(NoiseError);
  });

  it('keeps a CCP session alive across in-place rekeys with concurrent RPCs and notifications', async () => {
    const pair = memoryPair();
    const gw = gateway(pair, 5);
    const t = hooksFor(gw, { rekeyInterval: 5 });
    const session = await t.hooks.openSession(pair.link, CONTEXT);
    const notes: number[] = [];
    session.client.onNotification((notification) => {
      if (notification.method === 'inbox.event') notes.push(notification.params.seq);
    });
    let seq = 0;
    for (let round = 0; round < 6; round += 1) {
      gw.defer = true;
      const calls = [1, 2, 3].map(() => session.client.call('companion.ping', {}));
      gw.send({ jsonrpc: '2.0', method: 'inbox.event', params: { seq: (seq += 1), kind: 'run.update', projectId: 'demo', summary: {} } });
      gw.flush();
      gw.defer = false;
      await Promise.all(calls);
      gw.send({ jsonrpc: '2.0', method: 'inbox.event', params: { seq: (seq += 1), kind: 'run.update', projectId: 'demo', summary: {} } });
    }
    expect(notes).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(gw.rekeys).toBeGreaterThanOrEqual(8);
    expect(pair.link.closed).toBe(false);
    expect(session.transport.isDestroyed).toBe(false);
    expect(session.transport.messagesSinceRekey).toBe(gw.transport?.messagesSinceRekey);
    expect(t.revocation.revoked).toBe(false);
  });
});

// ── MINOR ──────────────────────────────────────────────────────────────────────────

describe('MINOR: unsigned int64 fields and invalid UTF-8 close reasons', () => {
  it.each([
    [{ newMaxTokens: -1 }, '$.newMaxTokens'],
    [{ attempt: -1 }, '$.attempt'],
    [{ attempt: 2 ** 32 }, '$.attempt'],
    [{ expectedRev: -3 }, '$.expectedRev'],
    [{ nested: [{ seq: -1 }] }, '$.nested[0].seq'],
    [{ retryAfterMs: -10 }, '$.retryAfterMs'],
  ])('rejects %j', (value, path) => {
    expect(findUnsafeInteger(value)).toBe(path);
  });

  it.each([[{ ts: -5 }], [{ serverTime: -1 }], [{ attempt: 2 ** 32 - 1 }], [{ newMaxTokens: 0 }], [{ resolvedAt: null }]])(
    'accepts %j (signed i64 fields may be negative)',
    (value) => {
      expect(findUnsafeInteger(value)).toBeNull();
    },
  );

  it('never sends a negative newMaxTokens', async () => {
    const { client: channel, server } = createFakeRpcPair();
    const client = new CcpClient({ channel, signer: { sign: async () => new Uint8Array(64) }, now: () => NOW });
    client.setSession({ sessionId: SESSION_ID, deviceId: DEVICE_ID });
    await expect(
      client.callSigned('decision.resolve', {
        runId: 'r',
        decisionId: 'd',
        expectedRev: 1,
        choice: 'c',
        newMaxTokens: -1,
      }),
    ).rejects.toBeInstanceOf(CcpClientError);
    expect(server.received).toHaveLength(0);
  });

  it('closeFrameReason returns null for an invalid UTF-8 reason instead of throwing', () => {
    expect(closeFrameReason(Uint8Array.of(0x00, 0x01, 0xff, 0xfe))).toBeNull();
    expect(closeFrameReason(encodeCloseBody(2, 'path_switch'))).toBe('path_switch');
  });

  it('an invalid UTF-8 close reason disconnects the session at once', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    const t = hooksFor(gw);
    await t.hooks.openSession(pair.link, CONTEXT);
    expect(() => gw.closeFrame(Uint8Array.of(0x00, 0x01, 0xc3, 0x28))).not.toThrow();
    expect(pair.link.closed).toBe(true);
    expect(t.revocation.revoked).toBe(false);
  });

  it('an invalid UTF-8 close reason during the handshake fails it at once', async () => {
    const pair = memoryPair();
    const gw = gateway(pair);
    gw.handshakeClose = Uint8Array.of(0x00, 0x01, 0xff);
    const t = hooksFor(gw);
    expect(await outcome(() => t.hooks.openSession(pair.link, CONTEXT))).toBe('session');
    expect(pair.link.closed).toBe(true);
  });
});
