// @vitest-environment node
// app/live-runtime.ts 与 app/live-pairing.ts 的接线（内存链路 + TS 网关替身，零网络 I/O）：
// - resume：无票据 → unpaired；有票据 → KeyStore 解包静态私钥 → Noise IK + hello{afterSeq} → inbox.list 分页快照 →
//   inbox.subscribe{afterSeq} → companion.paths 更新候选并持久化；inbox.event 推进并持久化 afterSeq；
// - IX-3 错误经 sink.errorAction 上抛；经认证的 session.closing{DEVICE_REVOKED} → sink.revoked + IndexedDB 擦除；
// - callWithConfirmation：截断的 paths 经 merge.preview 分页拉齐后本地核验，sink.signing 依次给出 requesting →
//   awaiting-user（只读视图含 resolvedAttempt / shadowRef）→ done；
// - mergePreviewAll / inboxListAll 的游标与页数防护；fullPathsFor 只为确实截断的字段取完整列表；
// - 配对：XXpsk3 与 TS 响应方逐字节互通、SAS 两端一致、确认后写入静态私钥 / mailboxAuthKey / 会话票据；
//   核对不一致（abort）、电脑拒绝（close 帧）、超时一律不写入任何会话秘密。
// - Phase 2（R4 MINOR #12 收口）：首个快照未载入时被冷却拦截的尾随请求到期后补拉一次；补拉计时器按 (代次, 类别) 隔离，
//   旧代次计时器既不触发也不占位挡住新代次补拉；gap 口径合并纯函数。

import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  dialPairingLink,
  PairingError,
  pairingCandidates,
  parsePairingOffer,
  startPairing,
  type PairingOffer,
} from '../../src/app/live-pairing';
import {
  createLiveRuntime,
  fullPathsFor,
  inboxListAll,
  isFatalSessionError,
  LiveCooldownError,
  LiveError,
  MAX_PAGES,
  mergePreviewAll,
  mergeSnapshotGap,
  type LiveSink,
} from '../../src/app/live-runtime';
import type { CompanionHelloResult } from '../../src/ccp/bindings/CompanionHelloResult';
import type { ConfirmationRequiredDetail } from '../../src/ccp/bindings/ConfirmationRequiredDetail';
import type { MergePreviewResult } from '../../src/ccp/bindings/MergePreviewResult';
import type { PathCandidate } from '../../src/ccp/bindings/PathCandidate';
import { CcpRpcError, type CcpClient, type ConfirmationFactors } from '../../src/ccp/client';
import { abbreviate, confirmGateDigestOf, normalize, paramsDigest } from '../../src/ccp/digest';
import { RPC_BUSINESS_ERROR, type CcpErrorAction } from '../../src/ccp/errors';
import { decodeFrame, encodeCloseBody, encodeFrame } from '../../src/ccp/frame';
import { fromBase64Url, fromUtf8, toArrayBuffer, toBase64Url, utf8 } from '../../src/crypto/bytes';
import { mailboxAuthKey } from '../../src/crypto/kdf';
import { KeyStore, KeyStoreError } from '../../src/crypto/keys';
import {
  encodeIkPrologue,
  generateKeyPair,
  keyPairFromPrivate,
  NoiseHandshake,
  PATH_TAG,
  ZERO_FINGERPRINT,
  type CcpTransport,
  type NoiseKeyPair,
} from '../../src/crypto/noise';
import type { PreparedConfirmation } from '../../src/crypto/webauthn';
import { sasCode } from '../../src/crypto/sas';
import { SessionError } from '../../src/transport/ccp-session';
import { FakeClock, flushMicrotasks } from '../../src/transport/fake-transport';
import { PortLink, type FrameLink, type PortAdapter, type PortHandlers } from '../../src/transport/link';
import type { Dialer } from '../../src/transport/path-manager';

const DEVICE_ID = 'demo-phone-1';
const NOW = 1_765_250_000_000;
const RP_ID = 'pwa-preview.example.com';
const TAILNET: PathCandidate = { proto: 'wss', url: 'wss://demo-host.example-tailnet.ts.net:47001' };
const RELAY: PathCandidate = { proto: 'wss', url: 'wss://relay.example.com/v1/mailbox/AAECAwQFBgcICQoLDA0ODw' };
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
const CARDS = [
  { runId: 'run-1', segment: 'decide', queuedBehind: 0, externalApprovalOnly: false },
  { runId: 'run-2', segment: 'merge', queuedBehind: 1, externalApprovalOnly: false },
  { runId: 'run-3', segment: 'pc_only', queuedBehind: 0, externalApprovalOnly: true },
] as const;
const PATHS = Array.from({ length: 60 }, (_, n) => `src/out-${String(n).padStart(3, '0')}.ts`);

async function until(predicate: () => boolean | Promise<boolean>, rounds = 400): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    if (await predicate()) return;
    await flushMicrotasks();
  }
  throw new Error('condition not reached');
}

interface MemoryPair {
  readonly link: PortLink;
  deliver(bytes: Uint8Array): void;
  onClientBytes(listener: (bytes: Uint8Array) => void): void;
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
  };
}

interface Request {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

/** 返回 null = 网关暂不应答（测试稍后经 gw.send 手动应答）；undefined = 走缺省应答。 */
type Responder = (request: Request) => Record<string, unknown> | null | undefined;

interface SessionGateway {
  readonly requests: Request[];
  transport: CcpTransport | null;
  send(message: unknown): void;
}

function defaultResponse(request: Request): Record<string, unknown> {
  switch (request.method) {
    case 'companion.hello':
      return { result: HELLO };
    case 'inbox.list':
      return request.params.cursor === undefined
        ? { result: { cards: CARDS.slice(0, 2), nextCursor: 'page-2' } }
        : { result: { cards: CARDS.slice(2), nextCursor: null } };
    case 'inbox.subscribe':
      return { result: { gap: false } };
    case 'companion.paths':
      return { result: { candidates: [TAILNET, RELAY] } };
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

/** 拨号器：每次拨号新建内存链路与 IK 响应方（同一网关静态密钥）。 */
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
  return { sink, calls, of };
}

async function provisioned(afterSeq = 5) {
  const store = await KeyStore.open({ indexedDB: new FakeIDBFactory() });
  const deviceKeys = generateKeyPair();
  const gatewayKeys = generateKeyPair();
  await store.getOrCreateSigningKey();
  await store.storeNoiseStatic(deviceKeys.privateKey);
  await store.storeSessionTicket({
    deviceId: DEVICE_ID,
    gatewayStatic: toBase64Url(gatewayKeys.publicKey),
    afterSeq,
    candidates: [TAILNET],
  });
  return { store, deviceKeys, gatewayKeys };
}

function runtimeFor(store: KeyStore, dialer: Dialer<FrameLink>, sink: LiveSink) {
  return createLiveRuntime({
    sink,
    rpId: RP_ID,
    clientVersion: '0.2.0-public',
    features: ['inbox'],
    openKeyStore: async () => store,
    dialer,
    clock: new FakeClock(NOW),
    now: () => NOW,
  });
}

describe('live runtime: resume and session wiring', () => {
  it('reports unpaired without a session ticket and never dials', async () => {
    const store = await KeyStore.open({ indexedDB: new FakeIDBFactory() });
    const { dialer, gateways } = gatewayDialer(generateKeyPair());
    const r = recordingSink();
    const runtime = runtimeFor(store, dialer, r.sink);
    expect(await runtime.resume()).toBe('unpaired');
    expect(r.of('paired')).toEqual([[null]]);
    expect(gateways).toHaveLength(0);
    expect(runtime.connected).toBe(false);
    await expect(runtime.call('companion.ping', {})).rejects.toBeInstanceOf(LiveError);
  });

  it('connects, snapshots, subscribes, follows paths and persists the cursor; revocation wipes', async () => {
    const { store, gatewayKeys } = await provisioned(5);
    const responder: { current?: Responder } = {};
    const { dialer, gateways } = gatewayDialer(gatewayKeys, responder);
    const r = recordingSink();
    const runtime = runtimeFor(store, dialer, r.sink);
    expect(await runtime.resume()).toBe('connecting');
    await until(() => gateways[0]?.requests.some((request) => request.method === 'companion.paths') ?? false);
    const gw = gateways[0];
    expect(gw.requests.map((request) => request.method)).toEqual([
      'companion.hello',
      'inbox.list',
      'inbox.list',
      'inbox.subscribe',
      'companion.paths',
    ]);
    expect(gw.requests[0].params).toEqual({ afterSeq: 5, clientVersion: '0.2.0-public', features: ['inbox'] });
    expect(gw.requests[2].params).toEqual({ segment: 'all', cursor: 'page-2' });
    expect(gw.requests[3].params).toEqual({ afterSeq: 5 });
    expect(r.of('paired')).toEqual([[{ deviceId: DEVICE_ID }]]);
    expect(r.calls.findIndex((call) => call.name === 'inboxReset')).toBeLessThan(
      r.calls.findIndex((call) => call.name === 'connection' && (call.args[0] as { phase: string }).phase === 'connected'),
    );
    expect(r.of('connection').map((args) => args[0])).toContainEqual({ phase: 'connected', path: 'direct', transport: 'wss', since: NOW });
    expect(r.of('hello')).toEqual([[HELLO]]);
    expect(r.of('inboxSnapshot')).toEqual([[CARDS, false]]);
    expect(runtime.connected).toBe(true);
    await until(async () => ((await store.loadSessionTicket())?.candidates ?? []).length === 2);

    gw.send({ jsonrpc: '2.0', method: 'inbox.event', params: { seq: 6, kind: 'run.update', projectId: 'demo-api', summary: {} } });
    expect(r.of('inboxEvents')).toHaveLength(1);
    await until(async () => (await store.loadSessionTicket())?.afterSeq === 6);

    responder.current = (request) =>
      request.method === 'project.list'
        ? { error: { code: RPC_BUSINESS_ERROR, message: 'slow down', data: { code: 'RATE_LIMITED', detail: { retryAfterMs: 2_000 } } } }
        : undefined;
    await expect(runtime.call('project.list', {} as never)).rejects.toBeInstanceOf(CcpRpcError);
    expect(r.of('errorAction')).toEqual([[{ kind: 'backoff', retryAfterMs: 2_000 } satisfies CcpErrorAction]]);

    gw.send({ jsonrpc: '2.0', method: 'session.closing', params: { reason: 'DEVICE_REVOKED' } });
    expect(r.of('revoked')).toEqual([[{ source: 'session-closing', revokedAt: null }]]);
    expect(runtime.connected).toBe(false);
    await runtime.revocation.revoke({ source: 'session-closing', revokedAt: null });
    expect(await store.recordIds()).toEqual([]);
    expect(r.of('connection').map((args) => args[0])).toContainEqual({ phase: 'closed', reason: 'revoked' });
    expect(await runtime.resume()).toBe('revoked');
  });

  it('runs the two-stage signing with merge.preview pagination and reports a read-only view', async () => {
    const { store, gatewayKeys } = await provisioned(0);
    const payload = { mode: 'merge', paths: PATHS, resolvedAttempt: 2, shadowRef: 'refs/kordox/shadow/demo' };
    let stage = 0;
    const responder: { current?: Responder } = {
      current: (request) => {
        if (request.method !== 'merge.apply') return undefined;
        stage += 1;
        if (stage > 1) return { result: { mergeId: 'merge-1' } };
        const { auth: _auth, ...params } = request.params;
        const detail: ConfirmationRequiredDetail = {
          confirm: {
            reason: 'out_of_scope_merge',
            digest: confirmGateDigestOf('out_of_scope_merge', 't2', payload),
            summary: abbreviate(payload),
          },
          params: { digest: paramsDigest('merge.apply', params), normalized: abbreviate(normalize('merge.apply', params)) },
          webauthn: { nonce: toBase64Url(new Uint8Array(32).fill(5)), rpId: RP_ID, expiresAt: NOW + 60_000 },
        };
        return { error: { code: RPC_BUSINESS_ERROR, message: 'confirm', data: { code: 'CONFIRMATION_REQUIRED', detail } } };
      },
    };
    const { dialer, gateways } = gatewayDialer(gatewayKeys, responder);
    const r = recordingSink();
    const runtime = runtimeFor(store, dialer, r.sink);
    await runtime.resume();
    await until(() => runtime.connected);
    const authorize = async (prepared: PreparedConfirmation): Promise<ConfirmationFactors> => {
      const data = new Uint8Array(37);
      data[32] = 0x05;
      return {
        webauthn: {
          credId: toBase64Url(Uint8Array.of(1)),
          nonce: prepared.nonce,
          authenticatorData: toBase64Url(data),
          clientDataJSON: toBase64Url(utf8('{}')),
          signature: toBase64Url(new Uint8Array(70)),
        },
      };
    };
    // 预览中 60 个文件全部越界（inScope = false）：本次签署必须恰好获准这 60 个路径（Phase 1 R2 越界集合核对）。
    const result = await runtime.callWithConfirmation(
      'merge.apply',
      {
        runId: 'run-2',
        taskCardId: 'card-2',
        expectedOutputsDigest: 'a'.repeat(64),
        expectedTargetHead: 'b'.repeat(40),
        expectedTargetState: 'clean',
        approvedOutOfScopePaths: PATHS,
        allowRemerge: false,
        idempotencyKey: 'key-1',
      },
      authorize,
    );
    expect(result).toEqual({ mergeId: 'merge-1' });
    const methods = gateways[0].requests.map((request) => request.method);
    expect(methods.filter((method) => method === 'merge.preview')).toHaveLength(2);
    expect(methods.filter((method) => method === 'merge.apply')).toHaveLength(2);
    const phases = r.of('signing').map((args) => (args[0] as { phase: string }).phase);
    expect(phases).toEqual(['requesting', 'awaiting-user', 'done']);
    const view = (r.of('signing')[1][0] as { prepared: PreparedConfirmation }).prepared;
    expect(view.payload).toEqual(payload);
    expect(Object.isFrozen(view.payload)).toBe(true);
    expect((view.summary as { paths: string[] }).paths).toHaveLength(50);
    runtime.stop();
  });
});

describe('paging guards and full path lists', () => {
  function caller(pages: Record<string, MergePreviewResult>) {
    const seen: unknown[] = [];
    const client = {
      call: (_method: string, params: { cursor?: string }) => {
        seen.push(params);
        return Promise.resolve(pages[params.cursor ?? '']);
      },
    } as unknown as Pick<CcpClient, 'call'>;
    return { client, seen };
  }
  const page = (files: string[], nextCursor: string | null, outputsDigest = 'a'.repeat(64)): MergePreviewResult => ({
    outputsDigest,
    targetHead: 'b'.repeat(40),
    targetState: 'clean',
    files: files.map((path) => ({ path, inScope: true })),
    nextCursor,
  });

  it('concatenates merge.preview pages', async () => {
    const c = caller({ '': page(['a', 'b'], 'x'), x: page(['c'], null) });
    const result = await mergePreviewAll(c.client, { runId: 'r', taskCardId: 't', cursor: 'ignored-start' } as never);
    expect(result.files.map((file) => file.path)).toEqual(['a', 'b', 'c']);
  });

  it.each([
    ['a repeated cursor', { '': page(['a'], 'x'), x: page(['b'], 'x') }, /repeated/],
    ['a preview that changes between pages', { '': page(['a'], 'x'), x: page(['b'], null, 'c'.repeat(64)) }, /changed/],
  ])('refuses %s', async (_name, pages, message) => {
    await expect(mergePreviewAll(caller(pages).client, { runId: 'r', taskCardId: 't' })).rejects.toThrow(message);
  });

  it(`stops after ${MAX_PAGES} pages`, async () => {
    let n = 0;
    // 每页一个按 UTF-8 字节序递增的路径（f000、f001 …），只有页数触发上限。
    const client = {
      call: () => Promise.resolve(page([`f${String(n).padStart(3, '0')}`], `c${(n += 1)}`)),
    } as unknown as Pick<CcpClient, 'call'>;
    await expect(mergePreviewAll(client, { runId: 'r', taskCardId: 't' })).rejects.toThrow(/page limit/);
    expect(n).toBe(MAX_PAGES);
  });

  it('inbox.list paging refuses a repeated cursor', async () => {
    const client = {
      call: () => Promise.resolve({ cards: [], nextCursor: 'same' }),
    } as unknown as Pick<CcpClient, 'call'>;
    await expect(inboxListAll(client)).rejects.toThrow(/repeated/);
  });

  it('fetches full lists only for truncated keys (params for approvedOutOfScopePaths, merge.preview for paths)', async () => {
    const approved = Array.from({ length: 55 }, (_, n) => `docs/${String(54 - n).padStart(2, '0')}.md`);
    // merge.preview 按契约顺序（UTF-8 字节序递增）分页返回；乱序 / 重复见下方拒绝用例（不再被排序去重掩盖）。
    const c = caller({ '': page(PATHS.slice(0, 40), 'x'), x: page(PATHS.slice(40), null) });
    const detail = {
      confirm: { reason: 'r', digest: 'd', summary: abbreviate({ approvedOutOfScopePaths: approved, paths: PATHS, refs: ['a'] }) },
      params: { digest: 'd', normalized: {} },
    } as ConfirmationRequiredDetail;
    const full = await fullPathsFor(c.client, 'merge.apply', { runId: 'r', taskCardId: 't', approvedOutOfScopePaths: approved }, detail);
    expect(Object.keys(full).sort()).toEqual(['approvedOutOfScopePaths', 'paths']);
    expect(full.paths).toEqual(PATHS);
    expect(full.approvedOutOfScopePaths).toEqual([...approved].sort());
    expect(c.seen).toEqual([{ runId: 'r', taskCardId: 't' }, { runId: 'r', taskCardId: 't', cursor: 'x' }]);
    const none = await fullPathsFor(c.client, 'orch.start', { refs: ['a'] }, { ...detail, confirm: { ...detail.confirm, summary: { refs: ['a'] } } });
    expect(none).toEqual({});
  });

  it('classifies device-level fatal errors', () => {
    expect(isFatalSessionError(new SessionError('device revoked', true))).toBe(true);
    expect(isFatalSessionError(new SessionError('handshake timed out'))).toBe(false);
    expect(isFatalSessionError(new KeyStoreError('device noise key is missing'))).toBe(true);
    expect(isFatalSessionError(new Error('dial failed'))).toBe(false);
  });
});

// ── 配对 ─────────────────────────────────────────────────────────────────────────

const PAIRING_ID = 'AAECAwQFBgcICQoLDA0ODw';

function offerText(overrides: Record<string, unknown> = {}, psk = new Uint8Array(32).fill(9)): string {
  return JSON.stringify({
    v: 1,
    id: PAIRING_ID,
    psk: toBase64Url(psk),
    candidates: [TAILNET, RELAY],
    exp: NOW + 60_000,
    ...overrides,
  });
}

describe('pairing offer', () => {
  it('parses a strict v1 pairing code and keeps only direct WSS candidates for pairing', () => {
    const offer = parsePairingOffer(offerText(), NOW);
    expect(offer.pairingId).toBe(PAIRING_ID);
    expect([...offer.psk]).toEqual(new Array(32).fill(9));
    expect(offer.candidates).toEqual([TAILNET, RELAY]);
    expect(offer.expiresAt).toBe(NOW + 60_000);
    expect(pairingCandidates(offer)).toEqual([TAILNET]);
  });

  it.each([
    ['not JSON', 'kordox', 'invalid-offer'],
    ['another version', offerText({ v: 2 }), 'invalid-offer'],
    ['an unknown field', offerText({ project: 'demo' }), 'invalid-offer'],
    ['a short id', offerText({ id: 'abc' }), 'invalid-offer'],
    ['a 16 B psk', offerText({ psk: toBase64Url(new Uint8Array(16)) }), 'invalid-offer'],
    ['no candidates', offerText({ candidates: [] }), 'invalid-offer'],
    ['an unknown transport', offerText({ candidates: [{ proto: 'quic', url: 'quic://192.0.2.1' }] }), 'invalid-offer'],
    ['a fractional exp', offerText({ exp: 1.5 }), 'invalid-offer'],
    ['an expired code', offerText({ exp: NOW }), 'expired'],
  ])('rejects %s', (_name, text, code) => {
    const error = (() => {
      try {
        parsePairingOffer(text, NOW);
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(PairingError);
    expect((error as PairingError).code).toBe(code);
  });

  it('dials the direct candidates in order until one connects', async () => {
    const tried: string[] = [];
    const second: PathCandidate = { proto: 'wss', url: 'wss://192.0.2.20:47001' };
    const offer = parsePairingOffer(offerText({ candidates: [TAILNET, RELAY, second] }), NOW);
    const link = await dialPairingLink(
      {
        dial: async (candidate) => {
          tried.push(candidate.url);
          if (candidate.url === TAILNET.url) throw new Error('unreachable');
          return memoryPair(candidate).link;
        },
      },
      offer,
      new AbortController().signal,
    );
    expect(tried).toEqual([TAILNET.url, second.url]);
    expect(link.candidate).toEqual(second);
  });
});

interface PairingGateway {
  readonly pair: MemoryPair;
  readonly keys: NoiseKeyPair;
  hash: Uint8Array | null;
  transport: CcpTransport | null;
  device: { deviceName: string; signPubSpki: string } | null;
  deviceStatic: Uint8Array | null;
  confirm(deviceId: string): void;
}

function pairingGateway(psk: Uint8Array, options: { rejectFirst?: boolean } = {}): PairingGateway {
  const pair = memoryPair();
  const keys = generateKeyPair();
  const responder = new NoiseHandshake({
    pattern: 'XXpsk3',
    initiator: false,
    prologue: new Uint8Array(0),
    staticKeyPair: keys,
    psk,
  });
  let messages = 0;
  const gw: PairingGateway = {
    pair,
    keys,
    hash: null,
    transport: null,
    device: null,
    deviceStatic: null,
    confirm(deviceId) {
      const t = gw.transport as CcpTransport;
      pair.deliver(encodeFrame('noise_transport', t.encrypt(utf8(JSON.stringify({ deviceId })))));
    },
  };
  pair.onClientBytes((bytes) => {
    const frame = decodeFrame(bytes);
    if (frame.kind !== 'noise_handshake') return;
    messages += 1;
    if (messages === 1) {
      if (options.rejectFirst) {
        pair.deliver(encodeFrame('close', encodeCloseBody(4403, 'pairing expired')));
        return;
      }
      expect(responder.readMessage(frame.body)).toHaveLength(0);
      pair.deliver(encodeFrame('noise_handshake', responder.writeMessage(new Uint8Array(0))));
      return;
    }
    gw.device = JSON.parse(fromUtf8(responder.readMessage(frame.body))) as { deviceName: string; signPubSpki: string };
    gw.hash = responder.handshakeHash;
    gw.deviceStatic = responder.remoteStaticKey;
    gw.transport = responder.intoTransport();
  });
  return gw;
}

async function pairingSetup(options: { rejectFirst?: boolean } = {}) {
  const store = await KeyStore.open({ indexedDB: new FakeIDBFactory() });
  const psk = new Uint8Array(32).fill(0x33);
  const offer: PairingOffer = parsePairingOffer(offerText({}, psk), NOW);
  const gw = pairingGateway(psk, options);
  return { store, offer, gw };
}

describe('XXpsk3 pairing', () => {
  it('derives the same SAS on both sides and persists keys and ticket only after the computer confirms', async () => {
    const { store, offer, gw } = await pairingSetup();
    const handshake = await startPairing({ link: gw.pair.link, offer, keyStore: store, deviceName: 'demo-phone-1' });
    expect(handshake.sas).toMatch(/^\d{6}$/);
    expect(handshake.sas).toBe(sasCode(gw.hash as Uint8Array));
    expect(handshake.gatewayStatic).toEqual(gw.keys.publicKey);
    expect(gw.device?.deviceName).toBe('demo-phone-1');
    expect(fromBase64Url(gw.device?.signPubSpki ?? '')).toHaveLength(91);
    expect(await store.recordIds()).toEqual(['device-signing']);

    gw.confirm('dev-paired-1');
    const result = await handshake.confirm();
    expect(result.deviceId).toBe('dev-paired-1');
    expect(await store.recordIds()).toEqual(['device-signing', 'noise-kek', 'noise-static', 'relay-mailbox-key', 'session-ticket']);
    expect(await store.loadSessionTicket()).toEqual({
      deviceId: 'dev-paired-1',
      gatewayStatic: toBase64Url(gw.keys.publicKey),
      afterSeq: 0,
      candidates: [TAILNET, RELAY],
    });
    expect(await store.loadMailboxKey()).toEqual(mailboxAuthKey(gw.hash as Uint8Array));
    const privateKey = (await store.loadNoiseStatic()) as Uint8Array;
    expect(keyPairFromPrivate(privateKey).publicKey).toEqual(gw.deviceStatic);
    expect(gw.pair.link.closed).toBe(true);
    expect(offer.psk.every((byte) => byte === 0)).toBe(true);
  });

  it('a SAS mismatch (abort) closes the link and stores no session secret', async () => {
    const { store, offer, gw } = await pairingSetup();
    const handshake = await startPairing({ link: gw.pair.link, offer, keyStore: store, deviceName: 'demo-phone-1' });
    handshake.abort();
    expect(gw.pair.link.closed).toBe(true);
    await expect(handshake.confirm()).rejects.toMatchObject({ code: 'closed' });
    expect(await store.recordIds()).toEqual(['device-signing']);
  });

  it('a close frame from the computer ends the pairing as rejected', async () => {
    const { store, offer, gw } = await pairingSetup();
    const handshake = await startPairing({ link: gw.pair.link, offer, keyStore: store, deviceName: 'demo-phone-1' });
    gw.pair.deliver(encodeFrame('close', encodeCloseBody(4403, 'rejected')));
    await expect(handshake.confirm()).rejects.toMatchObject({ code: 'rejected' });
    expect(await store.recordIds()).toEqual(['device-signing']);
  });

  it('a rejected first flight fails before any SAS is shown', async () => {
    const { store, offer, gw } = await pairingSetup({ rejectFirst: true });
    await expect(startPairing({ link: gw.pair.link, offer, keyStore: store, deviceName: 'demo-phone-1' })).rejects.toMatchObject({
      code: 'rejected',
    });
    expect(gw.pair.link.closed).toBe(true);
  });

  it('times out waiting for the computer and stores nothing', async () => {
    const { store, offer, gw } = await pairingSetup();
    const handshake = await startPairing({ link: gw.pair.link, offer, keyStore: store, deviceName: 'demo-phone-1', timeoutMs: 20 });
    await expect(handshake.confirm()).rejects.toMatchObject({ code: 'timeout' });
    expect(await store.recordIds()).toEqual(['device-signing']);
  });

  it('refuses an over-long device name before touching the link', async () => {
    const { store, offer, gw } = await pairingSetup();
    await expect(
      startPairing({ link: gw.pair.link, offer, keyStore: store, deviceName: 'x'.repeat(65) }),
    ).rejects.toBeInstanceOf(PairingError);
    expect(gw.hash).toBeNull();
  });
});

// ── Phase 2：R4 MINOR #12 收口（冷却补拉不丢失、按代次隔离） ─────────────────────────────────

describe('R4 MINOR #12 (Phase 2): cooled catch-ups survive an unloaded snapshot and are isolated per session generation', () => {
  const rateLimited = (retryAfterMs: number): Record<string, unknown> => ({
    error: { code: RPC_BUSINESS_ERROR, message: 'slow', data: { code: 'RATE_LIMITED', detail: { retryAfterMs } } },
  });
  const count = (gateways: readonly SessionGateway[], method: string): number =>
    gateways.reduce((n, gw) => n + gw.requests.filter((request) => request.method === method).length, 0);

  async function timed(responder: { current?: Responder }) {
    const { store, gatewayKeys } = await provisioned(0);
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
    });
    /** 冷却判定用的业务时钟与计时器时钟同步推进。 */
    const tick = async (ms: number): Promise<void> => {
      time.now += ms;
      await clock.advance(ms);
    };
    return { runtime, gateways, r, tick };
  }

  it('merges the gap flags of refused snapshot requests (explicit gap wins; unspecified defers to hello.gap)', () => {
    expect(mergeSnapshotGap(false, false)).toBe(false);
    expect(mergeSnapshotGap(false, true)).toBe(true);
    expect(mergeSnapshotGap(undefined, true)).toBe(true);
    expect(mergeSnapshotGap(false, undefined)).toBeUndefined();
    expect(mergeSnapshotGap(undefined, undefined)).toBeUndefined();
  });

  it('snapshotLoaded === false: a trailing refresh refused by the cooldown is caught up exactly once after expiry', async () => {
    const held: Request[] = [];
    const t = await timed({
      current: (request) => {
        if (request.method === 'companion.paths') return { result: { candidates: [TAILNET] } };
        if (request.method !== 'inbox.list' || held.length > 0) return undefined;
        held.push(request);
        return null;
      },
    });
    expect(await t.runtime.resume()).toBe('connecting');
    await until(() => held.length === 1);
    // 首个快照在途（snapshotLoaded === false）时排队的手动刷新 = 尾随批次。
    const manual = t.runtime.refreshInbox().then(
      () => 'ok',
      (error: unknown) => error,
    );
    await flushMicrotasks();
    // 在途的首个快照被限流：冷却同步登记，尾随批次在发出前即被冷却拦下。
    t.gateways[0].send({ jsonrpc: '2.0', id: held[0].id, ...rateLimited(5_000) });
    const refused = await manual;
    expect(refused).toBeInstanceOf(LiveCooldownError);
    expect((refused as LiveCooldownError).retryAfterMs).toBe(5_000);
    await until(() => count(t.gateways, 'companion.paths') === 1);
    expect(t.r.of('inboxSnapshot')).toEqual([]);
    expect(t.r.of('errorAction')).toEqual([[{ kind: 'backoff', retryAfterMs: 5_000 } satisfies CcpErrorAction]]);
    expect(count(t.gateways, 'inbox.list')).toBe(1);

    // 冷却期内不发请求；到期后无需新事件、无需重连即补拉一次（修复前 snapshotLoaded === false 时永久丢失）。
    await t.tick(4_999);
    expect(count(t.gateways, 'inbox.list')).toBe(1);
    await t.tick(1);
    await until(() => t.r.of('inboxSnapshot').length === 1);
    expect(t.r.of('inboxSnapshot')).toEqual([[CARDS, false]]);
    // 恰好补拉一次（两页 inbox.list），其后不再自触发，也不重连。
    await t.tick(30_000);
    expect(count(t.gateways, 'inbox.list')).toBe(3);
    expect(t.gateways).toHaveLength(1);
    t.runtime.stop();
  });

  it('companion.paths: a catch-up armed in an old generation neither fires nor blocks the new generation catch-up', async () => {
    let limitPaths = 1;
    const t = await timed({
      current: (request) => {
        if (request.method !== 'companion.paths') return undefined;
        if (limitPaths > 0) {
          limitPaths -= 1;
          return rateLimited(5_000);
        }
        return { result: { candidates: [TAILNET] } };
      },
    });
    await t.runtime.resume();
    await until(() => t.r.of('errorAction').length === 1);
    expect(count(t.gateways, 'companion.paths')).toBe(1);
    // 代次 1：冷却期内的 paths.changed 被拦下（不发请求）→ 登记本代次补拉（剩余 4 s）。
    await t.tick(1_000);
    t.gateways[0].send({ jsonrpc: '2.0', method: 'paths.changed', params: { epoch: 1 } });
    await flushMicrotasks();
    expect(count(t.gateways, 'companion.paths')).toBe(1);

    // 停止并恢复 = 新代次（冷却随之清空）；新连接的首个 companion.paths 再次被限流。
    t.runtime.stop();
    limitPaths = 1;
    expect(await t.runtime.resume()).toBe('connecting');
    await until(() => t.r.of('errorAction').length === 2);
    expect(t.gateways).toHaveLength(2);
    expect(count(t.gateways, 'companion.paths')).toBe(2);
    // 代次 2：冷却期内的 paths.changed 同样被拦下 → 必须登记本代次自己的补拉（旧代次计时器不得占位）。
    await t.tick(1_000);
    t.gateways[1].send({ jsonrpc: '2.0', method: 'paths.changed', params: { epoch: 2 } });
    await flushMicrotasks();
    expect(count(t.gateways, 'companion.paths')).toBe(2);

    // 旧代次计时器原定的到点时刻：不发任何请求（stop() 时已精确撤销）。
    await t.tick(3_000);
    expect(count(t.gateways, 'companion.paths')).toBe(2);
    // 新代次冷却到期：恰好补拉一次，且发在新连接上。
    await t.tick(1_000);
    await until(() => count(t.gateways, 'companion.paths') === 3);
    await t.tick(30_000);
    expect(count(t.gateways, 'companion.paths')).toBe(3);
    expect(count([t.gateways[1]], 'companion.paths')).toBe(2);
    t.runtime.stop();
  });

  it('inbox snapshots: an old-generation timer never swallows the catch-up of the new generation', async () => {
    let limitLists = 0;
    const t = await timed({
      current: (request) => {
        if (request.method === 'companion.paths') return { result: { candidates: [TAILNET] } };
        if (request.method !== 'inbox.list' || limitLists === 0) return undefined;
        limitLists -= 1;
        return rateLimited(5_000);
      },
    });
    await t.runtime.resume();
    await until(() => count(t.gateways, 'companion.paths') === 1);
    expect(t.r.of('inboxSnapshot')).toHaveLength(1);

    // 代次 1：手动刷新被限流；冷却期内再次刷新被拦下 → 登记本代次补拉（剩余 4 s）。
    limitLists = 1;
    await expect(t.runtime.refreshInbox()).rejects.toBeInstanceOf(CcpRpcError);
    await t.tick(1_000);
    await expect(t.runtime.refreshInbox()).rejects.toBeInstanceOf(LiveCooldownError);

    // 代次 2：同样被限流、冷却期内被拦下 → 必须登记本代次自己的补拉。
    t.runtime.stop();
    expect(await t.runtime.resume()).toBe('connecting');
    await until(() => count(t.gateways, 'companion.paths') === 2);
    limitLists = 1;
    await expect(t.runtime.refreshInbox()).rejects.toBeInstanceOf(CcpRpcError);
    await t.tick(1_000);
    await expect(t.runtime.refreshInbox()).rejects.toBeInstanceOf(LiveCooldownError);
    const lists = count(t.gateways, 'inbox.list');

    // 旧代次计时器原定的到点时刻：不触发。
    await t.tick(3_000);
    expect(count(t.gateways, 'inbox.list')).toBe(lists);
    // 新代次冷却到期：补拉一次并写入快照。
    await t.tick(1_000);
    await until(() => t.r.of('inboxSnapshot').length === 2);
    expect(count(t.gateways, 'inbox.list')).toBe(lists + 2);
    t.runtime.stop();
  });
});
