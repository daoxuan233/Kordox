// 屏接线集成单测的网关替身（零网络 I/O）：内存链路 + TS 侧 Noise 响应方。
// - 会话：每次拨号新建一条内存链路与 IK 响应方（同一网关静态密钥），解密 JSON-RPC 请求后按脚本应答并记录；
// - 配对：armPairing(psk) 后的下一次拨号交给 XXpsk3 响应方，confirm(deviceId) 经配对传输态下发设备标识；
// - 两段式：confirmationRequired() 按网关同口径（params.digest / normalized / confirm.digest）构造 CONFIRMATION_REQUIRED；
// - Passkey：fakeCredentials() 提供 navigator.credentials 的最小替身（ES256 注册、UP + UV 断言）。

import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb';
import { webcrypto } from 'node:crypto';
import type { ConfirmationRequiredDetail } from '../../../src/ccp/bindings/ConfirmationRequiredDetail';
import type { PathCandidate } from '../../../src/ccp/bindings/PathCandidate';
import { abbreviate, confirmGateDigestOf, normalize, paramsDigest } from '../../../src/ccp/digest';
import { RPC_BUSINESS_ERROR } from '../../../src/ccp/errors';
import { decodeFrame, encodeFrame } from '../../../src/ccp/frame';
import { fromUtf8, toArrayBuffer, toBase64Url, utf8 } from '../../../src/crypto/bytes';
import { KeyStore } from '../../../src/crypto/keys';
import {
  encodeIkPrologue,
  generateKeyPair,
  NoiseHandshake,
  PATH_TAG,
  ZERO_FINGERPRINT,
  type CcpTransport,
  type NoiseKeyPair,
} from '../../../src/crypto/noise';
import { P256_SPKI_PREFIX, type CredentialsApi } from '../../../src/crypto/webauthn';
import { PortLink, type FrameLink, type PortAdapter, type PortHandlers } from '../../../src/transport/link';
import type { Dialer } from '../../../src/transport/path-manager';

export const DEVICE_ID = 'demo-phone-1';
export const NOW = 1_765_250_000_000;
export const RP_ID = 'pwa-preview.example.com';
export const TAILNET: PathCandidate = { proto: 'wss', url: 'wss://demo-host.example-tailnet.ts.net:47001' };
export const RELAY: PathCandidate = { proto: 'wss', url: 'wss://relay.example.com/v1/mailbox/AAECAwQFBgcICQoLDA0ODw' };
export const CRED_ID = Uint8Array.of(9, 8, 7, 6);
export const NONCE = toBase64Url(new Uint8Array(32).fill(5));

export interface GatewayRequest {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export type Responder = (request: GatewayRequest) => Record<string, unknown> | undefined;

export interface SessionGateway {
  readonly requests: GatewayRequest[];
  transport: CcpTransport | null;
  send(message: unknown): void;
}

interface MemoryPair {
  readonly link: PortLink;
  deliver(bytes: Uint8Array): void;
  onClientBytes(listener: (bytes: Uint8Array) => void): void;
}

function memoryPair(candidate: PathCandidate): MemoryPair {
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

export const HELLO_DEVICE = {
  displayName: 'demo-phone-1',
  tierMax: 't3_guarded',
  scopes: ['demo-api', 'demo-web'],
  allowTaskDispatch: true,
  maxTaskBudgetTokens: 200000,
  grants: [],
  webauthnRegistered: true,
  requireWebauthnT2: true,
} as const;

export function helloResult(device: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: '00112233445566778899aabbccddeeff',
    serverTime: NOW,
    maxSeq: 9,
    gap: false,
    device: { ...HELLO_DEVICE, ...device },
    features: { relay: false, k1: false, k2: false },
    limits: { maxFrameBytes: 65535 },
  };
}

export const CARDS = [
  { runId: 'run-1', segment: 'decide', queuedBehind: 0, externalApprovalOnly: false },
  { runId: 'run-2', segment: 'merge', queuedBehind: 1, externalApprovalOnly: false },
  { runId: 'run-3', segment: 'pc_only', queuedBehind: 0, externalApprovalOnly: true },
] as const;

export function rpcError(code: string, detail?: unknown): Record<string, unknown> {
  return {
    error: {
      code: RPC_BUSINESS_ERROR,
      message: 'server detail that must never be shown',
      data: detail === undefined ? { code } : { code, detail },
    },
  };
}

/** 网关同口径的 CONFIRMATION_REQUIRED：params 取第一段请求（∖ auth），summary 原文经 abbreviate（> 50 条截断）。 */
export function confirmationRequired(
  request: GatewayRequest,
  payload: unknown,
  options: { readonly confirmCode?: boolean; readonly paramsDigest?: string; readonly reason?: string } = {},
): Record<string, unknown> {
  const { auth: _auth, ...params } = request.params;
  const reason = options.reason ?? 'tier_gate';
  const detail: ConfirmationRequiredDetail = {
    confirm: {
      reason,
      digest: confirmGateDigestOf(reason, options.confirmCode ? 't3' : 't2', payload),
      summary: abbreviate(payload),
    },
    params: {
      digest: options.paramsDigest ?? paramsDigest(request.method, params),
      normalized: abbreviate(normalize(request.method, params)),
    },
    webauthn: { nonce: NONCE, rpId: RP_ID, expiresAt: NOW + 60_000 },
    ...(options.confirmCode ? { confirmCode: { length: 4 as const } } : {}),
  };
  return rpcError('CONFIRMATION_REQUIRED', detail);
}

export function isSecondStage(request: GatewayRequest): boolean {
  return typeof request.params.confirm === 'object' && request.params.confirm !== null;
}

function defaultResponse(request: GatewayRequest): Record<string, unknown> {
  switch (request.method) {
    case 'companion.hello':
      return { result: helloResult() };
    case 'inbox.list':
      return { result: { cards: CARDS, nextCursor: null } };
    case 'inbox.subscribe':
      return { result: { gap: false } };
    case 'companion.paths':
      return { result: { candidates: [TAILNET] } };
    default:
      return { result: {} };
  }
}

interface PairingResponder {
  readonly handshake: NoiseHandshake;
  hash: Uint8Array | null;
  transport: CcpTransport | null;
  deliver(bytes: Uint8Array): void;
}

export interface LiveGateway {
  readonly dialer: Dialer<FrameLink>;
  readonly sessions: SessionGateway[];
  readonly keys: NoiseKeyPair;
  /** 当前脚本（undefined 或返回 undefined 时走缺省应答）。 */
  respond: Responder | undefined;
  /** 全部会话上收到的请求（按到达顺序）。 */
  requests(method?: string): GatewayRequest[];
  /** 下一次拨号交给 XXpsk3 配对响应方。 */
  armPairing(psk: Uint8Array): void;
  /** 配对握手哈希（SAS 来源）。 */
  pairingHash(): Uint8Array | null;
  /** 电脑端确认配对：经配对传输态下发 {deviceId}。 */
  confirmPairing(deviceId: string): void;
  /** 当前（最新）会话推送通知。 */
  notify(method: string, params: unknown): void;
}

export function liveGateway(keys: NoiseKeyPair = generateKeyPair()): LiveGateway {
  const sessions: SessionGateway[] = [];
  let pairingPsk: Uint8Array | null = null;
  let pairing: PairingResponder | null = null;

  const dialPairing = (candidate: PathCandidate, psk: Uint8Array): FrameLink => {
    const pair = memoryPair(candidate);
    const responder: PairingResponder = {
      handshake: new NoiseHandshake({ pattern: 'XXpsk3', initiator: false, prologue: new Uint8Array(0), staticKeyPair: keys, psk }),
      hash: null,
      transport: null,
      deliver: (bytes) => pair.deliver(bytes),
    };
    let messages = 0;
    pair.onClientBytes((bytes) => {
      const frame = decodeFrame(bytes);
      if (frame.kind !== 'noise_handshake') return;
      messages += 1;
      if (messages === 1) {
        responder.handshake.readMessage(frame.body);
        pair.deliver(encodeFrame('noise_handshake', responder.handshake.writeMessage(new Uint8Array(0))));
        return;
      }
      responder.handshake.readMessage(frame.body);
      responder.hash = responder.handshake.handshakeHash;
      responder.transport = responder.handshake.intoTransport();
    });
    pairing = responder;
    return pair.link;
  };

  const gateway: LiveGateway = {
    sessions,
    keys,
    respond: undefined,
    dialer: {
      dial: async (candidate) => {
        if (pairingPsk) {
          const psk = pairingPsk;
          pairingPsk = null;
          return dialPairing(candidate, psk);
        }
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
          staticKeyPair: keys,
        });
        const session: SessionGateway = {
          requests: [],
          transport: null,
          send: (message) => {
            if (session.transport) {
              pair.deliver(encodeFrame('noise_transport', session.transport.encrypt(utf8(JSON.stringify(message)))));
            }
          },
        };
        pair.onClientBytes((bytes) => {
          const frame = decodeFrame(bytes);
          if (frame.kind === 'noise_handshake') {
            handshake.readMessage(frame.body);
            const reply = handshake.writeMessage(new Uint8Array(0));
            session.transport = handshake.intoTransport();
            pair.deliver(encodeFrame('noise_handshake', reply));
            return;
          }
          if (frame.kind === 'noise_transport' && session.transport) {
            const request = JSON.parse(fromUtf8(session.transport.decrypt(frame.body))) as GatewayRequest;
            session.requests.push(request);
            const body = gateway.respond?.(request) ?? defaultResponse(request);
            session.send({ jsonrpc: '2.0', id: request.id, ...body });
          }
        });
        sessions.push(session);
        return pair.link;
      },
    },
    requests: (method) =>
      sessions.flatMap((session) => session.requests).filter((request) => method === undefined || request.method === method),
    armPairing: (psk) => {
      pairingPsk = psk;
    },
    pairingHash: () => pairing?.hash ?? null,
    confirmPairing: (deviceId) => {
      const responder = pairing;
      if (!responder?.transport) throw new Error('pairing handshake has not completed');
      responder.deliver(encodeFrame('noise_transport', responder.transport.encrypt(utf8(JSON.stringify({ deviceId })))));
    },
    notify: (method, params) => {
      sessions[sessions.length - 1]?.send({ jsonrpc: '2.0', method, params });
    },
  };
  return gateway;
}

/** Node WebCrypto（jsdom 环境下 KeyStore 的签名与 KEK 包裹一律经它完成）。 */
export const subtle = webcrypto.subtle as unknown as SubtleCrypto;
export const random = (bytes: Uint8Array): Uint8Array => {
  webcrypto.getRandomValues(bytes);
  return bytes;
};

/** 同一 IndexedDB 上每次打开新的 KeyStore 实例（吊销后重新配对需要新实例）。 */
export function keyStoreFactory(): { readonly factory: IDBFactory; open(): Promise<KeyStore> } {
  const factory = new FakeIDBFactory();
  return { factory, open: () => KeyStore.open({ indexedDB: factory, subtle, random }) };
}

/** 已配对设备：设备签名密钥、Noise 静态私钥、会话票据与已注册 Passkey 的凭据缓存。 */
export async function provisionedStore(keys: NoiseKeyPair, afterSeq = 0) {
  const stores = keyStoreFactory();
  const store = await stores.open();
  const deviceKeys = generateKeyPair();
  await store.getOrCreateSigningKey();
  await store.storeNoiseStatic(deviceKeys.privateKey);
  await store.storeSessionTicket({ deviceId: DEVICE_ID, gatewayStatic: toBase64Url(keys.publicKey), afterSeq, candidates: [TAILNET] });
  await store.storeWebAuthnCredential({ credId: toBase64Url(CRED_ID), rpId: RP_ID });
  store.close();
  return stores;
}

export interface FakeCredentials {
  readonly api: CredentialsApi;
  readonly created: CredentialCreationOptions[];
  readonly gets: CredentialRequestOptions[];
  verifyUser: boolean;
}

/** navigator.credentials 替身：注册返回 ES256 / 91 B SPKI；断言按 verifyUser 置 UP + UV（或只置 UP）。 */
export function fakeCredentials(): FakeCredentials {
  const spki = new Uint8Array([...P256_SPKI_PREFIX, 0x04, ...new Uint8Array(64).fill(7)]);
  const fake: FakeCredentials = {
    created: [],
    gets: [],
    verifyUser: true,
    api: {
      create: async (options) => {
        fake.created.push(options);
        return {
          rawId: toArrayBuffer(CRED_ID),
          response: {
            getPublicKey: () => toArrayBuffer(spki),
            getPublicKeyAlgorithm: () => -7,
            getTransports: () => ['internal'],
          },
        } as unknown as Credential;
      },
      get: async (options) => {
        fake.gets.push(options);
        const data = new Uint8Array(37);
        data[32] = fake.verifyUser ? 0x05 : 0x01;
        return {
          rawId: toArrayBuffer(CRED_ID),
          response: {
            authenticatorData: toArrayBuffer(data),
            // TextEncoder 的输出在 jsdom 环境下属于另一个 realm（instanceof ArrayBuffer 为假）：先拷进本 realm 的 Uint8Array。
            clientDataJSON: toArrayBuffer(Uint8Array.from(utf8('{}'))),
            signature: toArrayBuffer(new Uint8Array(70).fill(3)),
          },
        } as unknown as Credential;
      },
    },
  };
  return fake;
}
