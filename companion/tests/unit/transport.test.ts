// @vitest-environment node
// A′ 三路真传输（以可注入的 WebSocket / RTCPeerConnection 替身驱动，零网络 I/O）：
// - link / wss：只接受 wss://、二进制一帧一消息、文本或坏帧即协议关闭、open 前失败与 abort；
// - relay：/v1/mailbox/<id> 识别（L2 以 proto 'wss' 下发）、kordox-relay.v1 子协议、每次拨号重算 roleProof、关闭码映射；
// - webrtc-direct：A′ 经加密信令交换 SDP，answer 指纹须等于配对时预知指纹，ICE failed 立即上抛；
// - ccp-session：在内存链路上与 TS 网关响应方完成 Noise IK + companion.hello{afterSeq}，prologue 路径标签绑定，
//   经 Noise 认证的 session.closing{DEVICE_REVOKED} 触发擦除并断链；裸 close 帧（含 DEVICE_REVOKED 原因）只断链（R2）；
// - PathManager：直连静默丢包 1,000 ms + 500 ms 快速探测、致命错误立即终止竞速且不再重连（R2）、CompositeDialer 分派。

import { describe, expect, it } from 'vitest';
import type { CompanionHelloResult } from '../../src/ccp/bindings/CompanionHelloResult';
import type { PathCandidate } from '../../src/ccp/bindings/PathCandidate';
import { decodeFrame, encodeCloseBody, encodeFrame } from '../../src/ccp/frame';
import { fromUtf8, toArrayBuffer, toHex, utf8 } from '../../src/crypto/bytes';
import { roleProofQuery, sessionIdFromHandshake } from '../../src/crypto/kdf';
import { DeviceRevocation } from '../../src/crypto/keys';
import {
  encodeIkPrologue,
  generateKeyPair,
  NoiseHandshake,
  PATH_TAG,
  ZERO_FINGERPRINT,
  type CcpTransport,
  type PathTag,
} from '../../src/crypto/noise';
import { createCcpSessionHooks, pathTagFor, SessionError, type CcpSession } from '../../src/transport/ccp-session';
import { FakeClock, FakeDialer, type FakeLink } from '../../src/transport/fake-transport';
import {
  DialError,
  PortLink,
  type FrameLink,
  type PortAdapter,
  type PortHandlers,
  type TransportKind,
  type WebSocketFactory,
  type WebSocketLike,
} from '../../src/transport/link';
import {
  CompositeDialer,
  isRelayCandidate,
  PathManager,
  pathKindOf,
  SILENT_PROBE_TIMEOUT_MS,
  SILENT_THRESHOLD_MS,
  transportOf,
  type PathEvent,
  type SessionHooks,
} from '../../src/transport/path-manager';
// 文件名 relay.ts 与 eslint 的 relay/ 许可边界模式（**/relay）同名：以 .js 后缀引用本工程自有的传输模块。
import {
  isRetryableRelayClose,
  RELAY_SUBPROTOCOL,
  RelayDialer,
  relayCloseReason,
  relayDialUrl,
} from '../../src/transport/relay.js';
import {
  parseDirectCandidate,
  sdpFingerprint,
  WebRtcDirectDialer,
  type DataChannelLike,
  type PeerConnectionLike,
  type SessionDescriptionLike,
} from '../../src/transport/webrtc-direct';
import { WssDialer } from '../../src/transport/wss';

const MAILBOX = 'AAECAwQFBgcICQoLDA0ODw';
const SERVER_CANDIDATES: PathCandidate[] = [
  { proto: 'webrtc', url: `webrtc://192.0.2.10:47000#${'ab'.repeat(32)}` },
  { proto: 'wss', url: 'wss://demo-host.example-tailnet.ts.net:47001' },
  { proto: 'wss', url: `wss://relay.example.com/v1/mailbox/${MAILBOX}` },
];
const [WEBRTC, TAILNET, RELAY] = SERVER_CANDIDATES;
const MAILBOX_KEY = new Uint8Array(32).fill(0x42);
const NOW = 1_765_250_000_000;

// ── WebSocket 替身 ────────────────────────────────────────────────────────────────

class FakeSocket implements WebSocketLike {
  binaryType = 'blob';
  protocol = '';
  readyState = 0;
  readonly sent: Uint8Array[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {}

  send(data: ArrayBuffer): void {
    this.sent.push(new Uint8Array(data));
  }

  close(code?: number, reason?: string): void {
    if (this.closedWith) return;
    this.closedWith = { code, reason };
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  open(protocol = ''): void {
    this.protocol = protocol;
    this.readyState = 1;
    this.emit('open');
  }
}

function sockets(): { list: FakeSocket[]; factory: WebSocketFactory } {
  const list: FakeSocket[] = [];
  return {
    list,
    factory: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      list.push(socket);
      return socket;
    },
  };
}

async function failure(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

describe('candidate classification (L2 sends the relay mailbox as proto wss)', () => {
  it('recognises webrtc / Tailnet wss / relay mailbox candidates', () => {
    expect(SERVER_CANDIDATES.map(transportOf)).toEqual(['webrtc', 'wss', 'relay']);
    expect(SERVER_CANDIDATES.map(pathKindOf)).toEqual(['direct', 'direct', 'relay']);
    expect(isRelayCandidate({ proto: 'relay', url: 'wss://relay.example.com/v1/mailbox/x' })).toBe(true);
    expect(isRelayCandidate({ proto: 'wss', url: 'wss://relay.example.com/v1/mailbox/short' })).toBe(false);
    expect(transportOf({ proto: 'quic', url: 'quic://192.0.2.1' })).toBeNull();
  });

  it('CompositeDialer routes each candidate to its transport and fails unknown ones', async () => {
    const seen: string[] = [];
    const make = (name: string) => ({
      dial: (candidate: PathCandidate) => {
        seen.push(`${name}:${candidate.url}`);
        return Promise.reject(new Error('stub'));
      },
    });
    const dialer = new CompositeDialer({ webrtc: make('webrtc'), wss: make('wss'), relay: make('relay') });
    for (const candidate of SERVER_CANDIDATES) {
      await failure(() => dialer.dial(candidate, new AbortController().signal));
    }
    expect(seen).toEqual([`webrtc:${WEBRTC.url}`, `wss:${TAILNET.url}`, `relay:${RELAY.url}`]);
    const missing = await failure(() => new CompositeDialer({}).dial(TAILNET, new AbortController().signal));
    expect(String(missing)).toMatch(/no dialer/);
  });
});

describe('Tailnet WSS link', () => {
  it('never dials plaintext ws://', async () => {
    const s = sockets();
    const error = await failure(() =>
      new WssDialer({ factory: s.factory }).dial({ proto: 'wss', url: 'ws://192.0.2.1:80' }, new AbortController().signal),
    );
    expect(error).toBeInstanceOf(DialError);
    expect(s.list).toHaveLength(0);
  });

  it('opens a binary link, carries one frame per message and reports remote close codes', async () => {
    const s = sockets();
    const pending = new WssDialer({ factory: s.factory }).dial(TAILNET, new AbortController().signal);
    const [socket] = s.list;
    expect(socket.binaryType).toBe('arraybuffer');
    socket.open();
    const link = await pending;
    expect(link.transport).toBe('wss');
    expect(link.fingerprints).toBeNull();
    const frames: string[] = [];
    link.onFrame((frame) => frames.push(`${frame.kind}:${frame.body.length}`));
    link.send('noise_transport', new Uint8Array(5));
    expect([...socket.sent[0].subarray(0, 2)]).toEqual([0x01, 0x20]);
    socket.emit('message', { data: toArrayBuffer(encodeFrame('noise_transport', new Uint8Array(3))) });
    expect(frames).toEqual(['noise_transport:3']);
    const closes: unknown[] = [];
    link.onCloseInfo((info) => closes.push(info));
    socket.emit('close', { code: 1006, reason: 'gone' });
    expect(closes).toEqual([{ cause: 'remote', code: 1006, reason: 'gone' }]);
    expect(link.closed).toBe(true);
    expect(() => link.send('noise_transport')).toThrow(/link closed/);
    expect(socket.listenerCount()).toBe(0);
  });

  it.each([
    ['a text message', 'hello'],
    ['a bad version byte', toArrayBuffer(Uint8Array.of(0x02, 0x20))],
    ['an unknown kind', toArrayBuffer(Uint8Array.of(0x01, 0x99))],
  ])('closes immediately on %s', async (_name, data) => {
    const s = sockets();
    const pending = new WssDialer({ factory: s.factory }).dial(TAILNET, new AbortController().signal);
    s.list[0].open();
    const link = await pending;
    s.list[0].emit('message', { data });
    expect(link.closeInfo?.cause).toBe('protocol');
    expect(s.list[0].closedWith?.code).toBe(4400);
  });

  it('fails the dial on close before open and on abort', async () => {
    const s = sockets();
    const first = new WssDialer({ factory: s.factory }).dial(TAILNET, new AbortController().signal);
    s.list[0].emit('close', { code: 1015, reason: 'tls' });
    expect(((await failure(() => first)) as DialError).code).toBe(1015);
    const controller = new AbortController();
    const second = new WssDialer({ factory: s.factory }).dial(TAILNET, controller.signal);
    controller.abort();
    expect(((await failure(() => second)) as Error).name).toBe('AbortError');
    expect(s.list[1].closedWith).not.toBeNull();
  });
});

describe('relay mailbox tunnel', () => {
  it('builds role=dev / minute / proof from the current minute on every dial', () => {
    const url = new URL(relayDialUrl(`${RELAY.url}?stale=1#frag`, MAILBOX_KEY, NOW));
    const expected = roleProofQuery(MAILBOX_KEY, 'dev', NOW);
    expect(url.pathname).toBe(`/v1/mailbox/${MAILBOX}`);
    expect([...url.searchParams.keys()].sort()).toEqual(['minute', 'proof', 'role']);
    expect(url.searchParams.get('role')).toBe('dev');
    expect(url.searchParams.get('minute')).toBe(expected.minute);
    expect(url.searchParams.get('proof')).toBe(expected.proof);
    expect(url.searchParams.get('proof')).toHaveLength(43);
    expect(url.hash).toBe('');
    const next = new URL(relayDialUrl(RELAY.url, MAILBOX_KEY, NOW + 60_000));
    expect(next.searchParams.get('proof')).not.toBe(expected.proof);
    expect(() => relayDialUrl('ws://relay.example.com/v1/mailbox/' + MAILBOX, MAILBOX_KEY, NOW)).toThrow(DialError);
  });

  it('requires the kordox-relay.v1 subprotocol and echo', async () => {
    const s = sockets();
    let now = NOW;
    const dialer = new RelayDialer({ mailboxKey: () => MAILBOX_KEY, now: () => now, factory: s.factory });
    const ok = dialer.dial(RELAY, new AbortController().signal);
    expect(s.list[0].protocols).toBe(RELAY_SUBPROTOCOL);
    s.list[0].open(RELAY_SUBPROTOCOL);
    expect((await ok).transport).toBe('relay');

    now += 60_000;
    const bad = dialer.dial(RELAY, new AbortController().signal);
    expect(new URL(s.list[1].url).searchParams.get('minute')).toBe(String(Math.floor(now / 60_000)));
    s.list[1].open('');
    expect(String(await failure(() => bad))).toMatch(/subprotocol/);
    expect(s.list[1].closedWith).not.toBeNull();
  });

  it('maps relay close codes and refuses to dial without a mailbox key', async () => {
    const s = sockets();
    const dialer = new RelayDialer({ mailboxKey: () => MAILBOX_KEY, now: () => NOW, factory: s.factory });
    const pending = dialer.dial(RELAY, new AbortController().signal);
    s.list[0].emit('close', { code: 4404, reason: '' });
    const error = (await failure(() => pending)) as DialError;
    expect(error.code).toBe(4404);
    expect(error.message).toMatch(/mailbox-missing/);
    expect(isRetryableRelayClose(4404)).toBe(true);
    expect(isRetryableRelayClose(4401)).toBe(true);
    expect(isRetryableRelayClose(4403)).toBe(false);
    expect(relayCloseReason(4409)).toBe('replaced');
    expect(relayCloseReason(1000)).toBeNull();
    const none = new RelayDialer({ mailboxKey: () => null, factory: s.factory });
    await failure(() => none.dial(RELAY, new AbortController().signal));
    expect(s.list).toHaveLength(1);
  });
});

// ── WebRTC 替身 ─────────────────────────────────────────────────────────────────────

const LOCAL_FP = new Uint8Array(32).fill(0x11);
const REMOTE_FP = new Uint8Array(32).fill(0xab);

function sdpWith(fingerprint: Uint8Array): string {
  const hex = [...fingerprint].map((byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join(':');
  // R2：指纹必须落在承载 DataChannel 的 m=application 段（会话级或段内）。
  return (
    'v=0\r\no=- 1 2 IN IP4 192.0.2.1\r\ns=-\r\nt=0 0\r\n' +
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=mid:0\r\n' +
    `a=fingerprint:sha-256 ${hex}\r\na=sctp-port:5000\r\n`
  );
}

class Emitter {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  addEventListener(type: string, listener: (event: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)?.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string, event: unknown = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

class FakeChannel extends Emitter implements DataChannelLike {
  binaryType = 'blob';
  readyState = 'connecting';
  readonly sent: Uint8Array[] = [];
  send(data: ArrayBuffer): void {
    this.sent.push(new Uint8Array(data));
  }
  close(): void {
    this.readyState = 'closed';
  }
}

class FakePeer extends Emitter implements PeerConnectionLike {
  localDescription: SessionDescriptionLike | null = null;
  connectionState = 'new';
  channel: FakeChannel | null = null;
  label = '';
  closed = false;
  createDataChannel(label: string): DataChannelLike {
    this.label = label;
    this.channel = new FakeChannel();
    return this.channel;
  }
  createOffer(): Promise<SessionDescriptionLike> {
    return Promise.resolve({ type: 'offer', sdp: sdpWith(LOCAL_FP) });
  }
  setLocalDescription(description: SessionDescriptionLike): Promise<void> {
    this.localDescription = description;
    return Promise.resolve();
  }
  setRemoteDescription(): Promise<void> {
    globalThis.setTimeout(() => {
      this.connectionState = 'connected';
      if (this.channel) {
        this.channel.readyState = 'open';
        this.channel.emit('open');
      }
    }, 0);
    return Promise.resolve();
  }
  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

describe('WebRTC direct (A′: SDP over the encrypted channel)', () => {
  it('parses candidates and SDP fingerprints strictly', () => {
    expect(parseDirectCandidate(WEBRTC.url)).toEqual({ host: '192.0.2.10', port: 47000, fingerprint: REMOTE_FP });
    expect(parseDirectCandidate('webrtc-direct://192.0.2.10:47000').fingerprint).toBeNull();
    expect(() => parseDirectCandidate('webrtc://192.0.2.10:47000#abcd')).toThrow(DialError);
    expect(() => parseDirectCandidate('https://192.0.2.10:47000')).toThrow(DialError);
    expect(sdpFingerprint(sdpWith(LOCAL_FP))).toEqual(LOCAL_FP);
    expect(sdpFingerprint('a=fingerprint:sha-1 AA:BB\r\n')).toBeNull();
  });

  it('refuses to dial without encrypted signaling or without a pinned fingerprint', async () => {
    const peers: FakePeer[] = [];
    const dialer = new WebRtcDirectDialer({ signaling: () => null, createPeerConnection: () => new FakePeer() });
    expect(String(await failure(() => dialer.dial(WEBRTC, new AbortController().signal)))).toMatch(/signaling/);
    const pinned = new WebRtcDirectDialer({
      signaling: () => ({ exchange: () => Promise.resolve({ type: 'answer', sdp: sdpWith(REMOTE_FP) }) }),
      createPeerConnection: () => {
        const peer = new FakePeer();
        peers.push(peer);
        return peer;
      },
    });
    await failure(() => pinned.dial({ proto: 'webrtc', url: 'webrtc://192.0.2.10:47000' }, new AbortController().signal));
    expect(peers).toHaveLength(0);
  });

  it('opens the kordox-ccp DataChannel when the answer carries the paired fingerprint', async () => {
    const peer = new FakePeer();
    const offers: string[] = [];
    const dialer = new WebRtcDirectDialer({
      signaling: () => ({
        exchange: (offer) => {
          offers.push(offer.sdp);
          return Promise.resolve({ type: 'answer', sdp: sdpWith(REMOTE_FP) });
        },
      }),
      createPeerConnection: () => peer,
    });
    const link = await dialer.dial(WEBRTC, new AbortController().signal);
    expect(peer.label).toBe('kordox-ccp');
    expect(offers).toEqual([sdpWith(LOCAL_FP)]);
    expect(link.transport).toBe('webrtc');
    expect(link.fingerprints).toEqual({ local: LOCAL_FP, remote: REMOTE_FP });
    const closes: string[] = [];
    link.onCloseInfo((info) => closes.push(`${info.cause}:${info.reason}`));
    peer.connectionState = 'failed';
    peer.emit('connectionstatechange');
    expect(closes).toEqual(['error:ice failed']);
  });

  it('rejects an answer whose DTLS fingerprint differs from the paired one', async () => {
    const peer = new FakePeer();
    const dialer = new WebRtcDirectDialer({
      signaling: () => ({ exchange: () => Promise.resolve({ type: 'answer', sdp: sdpWith(LOCAL_FP) }) }),
      createPeerConnection: () => peer,
    });
    expect(String(await failure(() => dialer.dial(WEBRTC, new AbortController().signal)))).toMatch(/fingerprint/);
    expect(peer.closed).toBe(true);
  });
});

// ── CCP 会话（Noise IK + companion.hello）───────────────────────────────────────────

const DEVICE_ID = 'demo-phone-1';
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

interface MemoryPair {
  readonly link: FrameLink;
  deliver(bytes: Uint8Array): void;
  onClientBytes(listener: (bytes: Uint8Array) => void): void;
}

function memoryPair(transport: TransportKind, candidate: PathCandidate): MemoryPair {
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

interface FakeGateway {
  readonly requests: { method: string; params: unknown }[];
  initPayload: Record<string, unknown> | null;
  transport: CcpTransport | null;
  notify(message: unknown): void;
  closeFrame(body?: Uint8Array): void;
}

function fakeGateway(pair: MemoryPair, pathTag: PathTag, gatewayKeys = generateKeyPair()): FakeGateway {
  const responder = new NoiseHandshake({
    pattern: 'IK',
    initiator: false,
    prologue: encodeIkPrologue({
      deviceId: DEVICE_ID,
      pathTag,
      dtlsFpInitiator: ZERO_FINGERPRINT,
      dtlsFpResponder: ZERO_FINGERPRINT,
    }),
    staticKeyPair: gatewayKeys,
  });
  const gw: FakeGateway = {
    requests: [],
    initPayload: null,
    transport: null,
    notify: (message) => {
      if (gw.transport) pair.deliver(encodeFrame('noise_transport', gw.transport.encrypt(utf8(JSON.stringify(message)))));
    },
    closeFrame: (body = new Uint8Array(0)) => pair.deliver(encodeFrame('close', body)),
  };
  pair.onClientBytes((bytes) => {
    const frame = decodeFrame(bytes);
    if (frame.kind === 'noise_handshake') {
      try {
        gw.initPayload = JSON.parse(fromUtf8(responder.readMessage(frame.body))) as Record<string, unknown>;
      } catch {
        gw.closeFrame(encodeCloseBody(4400, 'handshake rejected'));
        return;
      }
      const reply = responder.writeMessage(new Uint8Array(0));
      gw.transport = responder.intoTransport();
      pair.deliver(encodeFrame('noise_handshake', reply));
      return;
    }
    if (frame.kind === 'noise_transport' && gw.transport) {
      const request = JSON.parse(fromUtf8(gw.transport.decrypt(frame.body))) as { id: string; method: string; params: unknown };
      gw.requests.push({ method: request.method, params: request.params });
      gw.notify({ jsonrpc: '2.0', id: request.id, result: request.method === 'companion.hello' ? HELLO : {} });
    }
  });
  return gw;
}

function sessionSetup(transport: TransportKind, gatewayTag: PathTag = pathTagFor(transport)) {
  const gatewayKeys = generateKeyPair();
  const deviceKeys = generateKeyPair();
  const candidate = transport === 'relay' ? RELAY : transport === 'wss' ? TAILNET : WEBRTC;
  const pair = memoryPair(transport, candidate);
  const gw = fakeGateway(pair, gatewayTag, gatewayKeys);
  const revocation = new DeviceRevocation(() => NOW);
  const revokedSignals: unknown[] = [];
  const hooks = createCcpSessionHooks({
    deviceId: DEVICE_ID,
    gatewayStatic: gatewayKeys.publicKey,
    staticKeyPair: () => deviceKeys,
    clientVersion: '0.2.0-public',
    features: ['inbox'],
    revocation,
    hooks: { onDeviceRevoked: (signal) => revokedSignals.push(signal) },
  });
  return { pair, gw, revocation, revokedSignals, hooks, candidate };
}

describe('CCP session over a frame link (new IK session + companion.hello{afterSeq})', () => {
  it('handshakes with the path tag, sends exactly {deviceId, afterSeq, clientNonce} and says hello', async () => {
    const t = sessionSetup('relay');
    const session = await t.hooks.openSession(t.pair.link, { afterSeq: 7, path: 'relay', candidate: t.candidate });
    expect(Object.keys(t.gw.initPayload ?? {}).sort()).toEqual(['afterSeq', 'clientNonce', 'deviceId']);
    expect(t.gw.initPayload?.afterSeq).toBe(7);
    expect(t.gw.initPayload?.deviceId).toBe(DEVICE_ID);
    expect(String(t.gw.initPayload?.clientNonce)).toHaveLength(22);
    expect(t.gw.requests[0]).toEqual({
      method: 'companion.hello',
      params: { afterSeq: 7, clientVersion: '0.2.0-public', features: ['inbox'] },
    });
    expect(session.hello).toEqual(HELLO);
    const gatewayTransport = t.gw.transport as CcpTransport;
    expect(toHex(session.sessionId)).toBe(toHex(sessionIdFromHandshake(gatewayTransport.handshakeHash)));
    await t.hooks.ping(session);
    expect(t.gw.requests.map((r) => r.method)).toEqual(['companion.hello', 'companion.ping']);
    t.hooks.closeSession(session);
    expect(session.transport.isDestroyed).toBe(true);
  });

  it('maps transports to prologue path tags and fails when the gateway expects another path', async () => {
    expect(pathTagFor('webrtc')).toBe(PATH_TAG.lan);
    expect(pathTagFor('wss')).toBe(PATH_TAG.tailnet);
    expect(pathTagFor('relay')).toBe(PATH_TAG.relay);
    const t = sessionSetup('relay', PATH_TAG.tailnet);
    const error = await failure(() => t.hooks.openSession(t.pair.link, { afterSeq: 0, path: 'relay', candidate: t.candidate }));
    expect(error).toBeInstanceOf(SessionError);
    expect((error as SessionError).revoked).toBe(false);
    expect(t.pair.link.closed).toBe(true);
  });

  it('wipes and disconnects on session.closing{DEVICE_REVOKED} followed by the empty close frame', async () => {
    const t = sessionSetup('wss');
    const session: CcpSession = await t.hooks.openSession(t.pair.link, { afterSeq: 0, path: 'direct', candidate: t.candidate });
    t.gw.notify({ jsonrpc: '2.0', method: 'session.closing', params: { reason: 'DEVICE_REVOKED' } });
    t.gw.closeFrame();
    expect(t.revocation.revoked).toBe(true);
    expect(t.revocation.signal).toEqual({ source: 'session-closing', revokedAt: null });
    expect(t.revokedSignals).toEqual([{ source: 'session-closing', revokedAt: null }]);
    expect(session.transport.isDestroyed).toBe(true);
    expect(t.pair.link.closed).toBe(true);
    const again = await failure(() => t.hooks.openSession(t.pair.link, { afterSeq: 0, path: 'direct', candidate: t.candidate }));
    expect((again as SessionError).revoked).toBe(true);
  });

  it('never revokes on an unauthenticated close frame, even when its reason is DEVICE_REVOKED (R2)', async () => {
    const t = sessionSetup('wss');
    await t.hooks.openSession(t.pair.link, { afterSeq: 0, path: 'direct', candidate: t.candidate });
    t.gw.closeFrame(encodeCloseBody(1, 'DEVICE_REVOKED'));
    expect(t.revocation.revoked).toBe(false);
    expect(t.revokedSignals).toEqual([]);
    expect(t.pair.link.closed).toBe(true);
  });

  it('forwards only the first revocation signal and reports inbound traffic', async () => {
    const gatewayKeys = generateKeyPair();
    const pair = memoryPair('wss', TAILNET);
    const gw = fakeGateway(pair, PATH_TAG.tailnet, gatewayKeys);
    const signals: unknown[] = [];
    let inbound = 0;
    const hooks = createCcpSessionHooks({
      deviceId: DEVICE_ID,
      gatewayStatic: gatewayKeys.publicKey,
      staticKeyPair: () => generateKeyPair(),
      clientVersion: '0.2.0-public',
      hooks: { onDeviceRevoked: (signal) => signals.push(signal) },
      onInbound: () => {
        inbound += 1;
      },
    });
    await hooks.openSession(pair.link, { afterSeq: 0, path: 'direct', candidate: TAILNET });
    expect(inbound).toBe(1);
    gw.notify({ jsonrpc: '2.0', method: 'session.closing', params: { reason: 'DEVICE_REVOKED' } });
    gw.closeFrame(encodeCloseBody(1, 'DEVICE_REVOKED'));
    expect(signals).toEqual([{ source: 'session-closing', revokedAt: null }]);
    expect(inbound).toBe(2);
    expect(pair.link.closed).toBe(true);
  });

  it('a plain close frame only ends the session', async () => {
    const t = sessionSetup('wss');
    await t.hooks.openSession(t.pair.link, { afterSeq: 0, path: 'direct', candidate: t.candidate });
    t.gw.closeFrame(encodeCloseBody(2, 'path_switch'));
    expect(t.revocation.revoked).toBe(false);
    expect(t.pair.link.closed).toBe(true);
  });
});

// ── PathManager：静默丢包快速探测与致命停止 ───────────────────────────────────────────

describe('PathManager silent-drop probe and fatal stop', () => {
  const DIRECT = { proto: 'webrtc-direct', url: 'webrtc-direct://192.0.2.10:47000' };
  const RELAY_DEMO = { proto: 'relay', url: 'wss://relay.example.com/v1/mailbox/AAAAAAAAAAAAAAAAAAAAAA' };

  function harness(options: { busy: boolean; answerPings: boolean }) {
    const clock = new FakeClock();
    const dialer = new FakeDialer(clock, { [DIRECT.url]: { delayMs: 10 }, [RELAY_DEMO.url]: { delayMs: 10 } });
    const events: PathEvent[] = [];
    let pings = 0;
    let busy = options.busy;
    const hooks: SessionHooks<{ link: FakeLink }, FakeLink> = {
      openSession: (link) => Promise.resolve({ link }),
      ping: () => {
        pings += 1;
        return options.answerPings ? Promise.resolve() : new Promise<void>(() => undefined);
      },
      closeSession: () => undefined,
    };
    const manager = new PathManager({
      dialer,
      hooks,
      candidates: () => [DIRECT, RELAY_DEMO],
      clock,
      activity: { busy: () => busy },
      onEvent: (event) => events.push(event),
    });
    return { clock, dialer, events, manager, pings: () => pings, setBusy: (value: boolean) => (busy = value) };
  }

  it('declares a busy, silent direct path dead after 1,000 ms + 500 ms and reconnects', async () => {
    const h = harness({ busy: true, answerPings: false });
    h.manager.start();
    await h.clock.advance(10);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'direct' });
    await h.clock.advance(SILENT_THRESHOLD_MS);
    expect(h.events.filter((e) => e.type === 'silent-probe')).toHaveLength(1);
    await h.clock.advance(SILENT_PROBE_TIMEOUT_MS - 1);
    expect(h.events.some((e) => e.type === 'path-dead')).toBe(false);
    await h.clock.advance(1);
    expect(h.events.filter((e) => e.type === 'path-dead')).toEqual([{ type: 'path-dead', reason: 'silent' }]);
    expect(h.dialer.dialsTo(DIRECT.url)).toHaveLength(2);
    h.manager.stop();
  });

  it('only re-arms while idle and resets on inbound traffic', async () => {
    const h = harness({ busy: false, answerPings: false });
    h.manager.start();
    await h.clock.advance(10);
    await h.clock.advance(SILENT_THRESHOLD_MS * 3);
    expect(h.events.some((e) => e.type === 'silent-probe')).toBe(false);
    h.setBusy(true);
    await h.clock.advance(SILENT_THRESHOLD_MS - 100);
    h.manager.markInbound();
    await h.clock.advance(SILENT_THRESHOLD_MS - 1);
    expect(h.events.some((e) => e.type === 'silent-probe')).toBe(false);
    await h.clock.advance(1);
    expect(h.events.filter((e) => e.type === 'silent-probe')).toHaveLength(1);
    h.manager.stop();
  });

  it('keeps the path when the probe is answered', async () => {
    const h = harness({ busy: true, answerPings: true });
    h.manager.start();
    await h.clock.advance(10);
    await h.clock.advance(SILENT_THRESHOLD_MS + SILENT_PROBE_TIMEOUT_MS + 10);
    expect(h.events.some((e) => e.type === 'path-dead')).toBe(false);
    expect(h.manager.state).toMatchObject({ phase: 'connected', path: 'direct' });
    h.manager.stop();
  });

  it('stops instead of backing off when openSession fails fatally (revoked device)', async () => {
    const clock = new FakeClock();
    const dialer = new FakeDialer(clock, { [DIRECT.url]: { delayMs: 10 }, [RELAY_DEMO.url]: { delayMs: 10 } });
    const events: PathEvent[] = [];
    const manager = new PathManager({
      dialer,
      hooks: {
        openSession: () => Promise.reject(new SessionError('device revoked', true)),
        ping: () => Promise.resolve(),
        closeSession: () => undefined,
      },
      candidates: () => [DIRECT, RELAY_DEMO],
      clock,
      isFatal: (error) => error instanceof SessionError && error.revoked,
      onEvent: (event) => events.push(event),
    });
    manager.start();
    await clock.advance(400);
    expect(manager.state).toEqual({ phase: 'closed' });
    expect(events.some((e) => e.type === 'fatal')).toBe(true);
    await clock.advance(60_000);
    // R2：直连在 10 ms 报致命错即终止本轮——300 ms 的中继延后起拨被取消，此后也不再退避重拨。
    expect(dialer.dials.map((d) => d.url)).toEqual([DIRECT.url]);
  });
});
