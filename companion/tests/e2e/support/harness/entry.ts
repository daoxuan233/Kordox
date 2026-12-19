// 测试专用页内驱动（E2E 注入 /__e2e__/harness.js；产品构建与 SW 预缓存清单均不含本文件）。
// 复用 companion/src 的真实实现：KeyStore（本源 IndexedDB 中的不可导出签名密钥与 KEK 包裹的 Noise 静态私钥）、
// WssDialer（Tailnet WSS）、createCcpSessionHooks（Noise IK + companion.hello）、CcpClient 鉴权信封、
// prepareConfirmation（M7 本地重算）与 CDP 虚拟认证器上的 navigator.credentials.get。
// 用途：服务端负例需要「同一已配对设备的全新外层会话 / 全新签名信封 / 新鲜 ts」，只能在页内以合法密钥构造；
// 不关闭、不绕过任何外层防护，也不改动产品代码的任何行为。

import type { ConfirmationRequiredDetail } from '../../../../src/ccp/bindings/ConfirmationRequiredDetail';
import type { PathCandidate } from '../../../../src/ccp/bindings/PathCandidate';
import type { WebAuthnAssertion } from '../../../../src/ccp/bindings/WebAuthnAssertion';
import { fullPathsFor } from '../../../../src/app/live-runtime';
import { CcpRpcError, type CcpClient, type ConfirmableMethod, type SignedCallExtras } from '../../../../src/ccp/client';
import { fromBase64Url, readU32be, toArrayBuffer, toHex } from '../../../../src/crypto/bytes';
import { KEY_DB_NAME, KeyStore, type RequestSigner, type SessionTicket } from '../../../../src/crypto/keys';
import { keyPairFromPrivate } from '../../../../src/crypto/noise';
import { buildAssertionOptions, parseAssertion, prepareConfirmation, type PreparedConfirmation } from '../../../../src/crypto/webauthn';
import { createCcpSessionHooks, type CcpSession } from '../../../../src/transport/ccp-session';
import { isRelayCandidate } from '../../../../src/transport/path-manager';
import { WssDialer } from '../../../../src/transport/wss';
import type {
  AssertionView,
  FirstStageView,
  HarnessApi,
  InboxEventView,
  LocalErrorView,
  OpenOptions,
  Outcome,
  PreparedView,
  SecondStageOptions,
  TicketView,
} from './api';

const RP_ID = 'pwa-preview.example.com';
const CLIENT_VERSION = '0.2.0-public';

interface Material {
  readonly ticket: SessionTicket;
  readonly signer: RequestSigner;
  readonly noisePrivate: () => Promise<Uint8Array>;
  readonly credId: string | null;
}

interface Held {
  readonly session: CcpSession;
  readonly deviceId: string;
  readonly credId: string | null;
  readonly offset: { value: number };
  /** 经真实传输收到的 inbox.event（只读记录，按到达顺序）。 */
  readonly events: InboxEventView[];
  closingReason: string | null;
}

const sessions = new Map<string, Held>();
const prepareds = new Map<string, { readonly prepared: PreparedConfirmation; readonly credId: string | null }>();
let sessionSeq = 0;
let preparedSeq = 0;
let cached: Material | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function localError(error: unknown): LocalErrorView {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? { name: error.name, message: error.message, code } : { name: error.name, message: error.message };
  }
  return { name: 'Error', message: String(error) };
}

function settle(promise: Promise<unknown>): Promise<Outcome> {
  return promise.then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) =>
      error instanceof CcpRpcError
        ? { ok: false as const, rpc: { code: error.error.code, message: error.error.message, data: error.error.data as never } }
        : { ok: false as const, local: localError(error) },
  );
}

/** 直接读本源 IndexedDB 的一条记录（只读；结构化克隆保留不可导出的 CryptoKey）。 */
function readRecord<T>(id: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(KEY_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains('keys')) request.result.createObjectStore('keys');
    };
    request.onerror = () => reject(request.error ?? new Error('cannot open key database'));
    request.onsuccess = () => {
      const db = request.result;
      const get = db.transaction('keys', 'readonly').objectStore('keys').get(id);
      get.onsuccess = () => {
        resolve(get.result as T | undefined);
        db.close();
      };
      get.onerror = () => {
        reject(get.error ?? new Error('read failed'));
        db.close();
      };
    };
  });
}

async function liveMaterial(): Promise<Material> {
  const store = await KeyStore.open();
  const ticket = await store.loadSessionTicket();
  if (!ticket) throw new Error('device is not paired');
  const credential = await store.loadWebAuthnCredential();
  return {
    ticket,
    signer: store,
    noisePrivate: async () => {
      const key = await store.loadNoiseStatic();
      if (!key) throw new Error('device noise key is missing');
      return key;
    },
    credId: credential?.credId ?? null,
  };
}

function directCandidate(ticket: SessionTicket, url?: string): PathCandidate {
  if (url) return { proto: 'wss', url };
  const candidate = (ticket.candidates ?? []).find((item) => item.proto === 'wss' && !isRelayCandidate(item));
  if (!candidate) throw new Error('session ticket has no direct WSS candidate');
  return candidate;
}

function need(id: string): Held {
  const held = sessions.get(id);
  if (!held) throw new Error(`unknown harness session ${id}`);
  return held;
}

function signedCall(client: CcpClient): (method: string, params: Record<string, unknown>, extras?: SignedCallExtras) => Promise<unknown> {
  return client.callSigned.bind(client) as unknown as (
    method: string,
    params: Record<string, unknown>,
    extras?: SignedCallExtras,
  ) => Promise<unknown>;
}

const harness: HarnessApi = {
  async ticket(): Promise<TicketView | null> {
    const ticket = await (await KeyStore.open()).loadSessionTicket();
    return ticket
      ? { deviceId: ticket.deviceId, afterSeq: ticket.afterSeq, candidates: (ticket.candidates ?? []).map((c) => ({ proto: c.proto, url: c.url })) }
      : null;
  },

  async recordIds(): Promise<string[]> {
    return (await KeyStore.open()).recordIds();
  },

  async cacheKeys(): Promise<void> {
    const live = await liveMaterial();
    const signing = await readRecord<{ privateKey: CryptoKey }>('device-signing');
    if (!signing) throw new Error('device signing key is missing');
    const noise = await live.noisePrivate();
    const privateKey = signing.privateKey;
    cached = {
      ticket: live.ticket,
      credId: live.credId,
      signer: {
        sign: async (message) =>
          new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, toArrayBuffer(message))),
      },
      noisePrivate: async () => noise.slice(),
    };
  },

  async open(options: OpenOptions = {}) {
    const material = options.cached ? cached : await liveMaterial();
    if (!material) throw new Error('no cached device keys (call cacheKeys first)');
    const candidate = directCandidate(material.ticket, options.candidateUrl);
    const offset = { value: options.clockOffsetMs ?? 0 };
    const link = await new WssDialer().dial(candidate, new AbortController().signal);
    const hooks = createCcpSessionHooks({
      deviceId: material.ticket.deviceId,
      gatewayStatic: fromBase64Url(material.ticket.gatewayStatic, 32),
      staticKeyPair: async () => keyPairFromPrivate(await material.noisePrivate()),
      disposeStaticKey: true,
      clientVersion: CLIENT_VERSION,
      features: ['inbox'],
      signer: material.signer,
      now: () => Date.now() + offset.value,
    });
    let session: CcpSession;
    try {
      session = await hooks.openSession(link, { afterSeq: material.ticket.afterSeq, path: 'direct', candidate });
    } catch (error) {
      link.close();
      throw error;
    }
    sessionSeq += 1;
    const id = `s${sessionSeq}`;
    const held: Held = { session, deviceId: material.ticket.deviceId, credId: material.credId, offset, events: [], closingReason: null };
    session.client.onNotification((notification) => {
      if (notification.method === 'session.closing') held.closingReason = notification.params.reason;
      if (notification.method !== 'inbox.event') return;
      const { seq, kind, projectId, runId, summary } = notification.params;
      held.events.push({ seq, kind, projectId, runId: runId ?? null, summary });
    });
    sessions.set(id, held);
    return { id, sessionIdHex: toHex(session.sessionId), hello: session.hello };
  },

  setClockOffset(id, offsetMs) {
    need(id).offset.value = offsetMs;
  },

  newRequestId(id) {
    return need(id).session.client.newRequestId();
  },

  call(id, method, params) {
    const { client } = need(id).session;
    const call = client.call.bind(client) as unknown as (m: string, p: Record<string, unknown>) => Promise<unknown>;
    return settle(call(method, params));
  },

  signed(id, method, params, requestId) {
    return settle(signedCall(need(id).session.client)(method, params, requestId ? { requestId } : {}));
  },

  async firstStage(id, method, params): Promise<FirstStageView> {
    const { client } = need(id).session;
    const requestId = client.newRequestId();
    const outcome = await settle(signedCall(client)(method, params, { requestId }));
    const data = !outcome.ok ? outcome.rpc?.data : undefined;
    return { requestId, outcome, detail: data?.code === 'CONFIRMATION_REQUIRED' ? (data.detail ?? null) : null };
  },

  async prepare(id, method, params, first, rpId = RP_ID): Promise<PreparedView | { readonly error: LocalErrorView }> {
    const held = need(id);
    try {
      if (!isRecord(first.detail)) throw new Error('first stage did not return CONFIRMATION_REQUIRED');
      const detail = first.detail as unknown as ConfirmationRequiredDetail;
      const summary: unknown = detail.confirm.summary;
      const truncated = isRecord(summary) && 'pathsDigest' in summary;
      const full = truncated ? await fullPathsFor(held.session.client, method as ConfirmableMethod, params, detail) : undefined;
      const prepared = prepareConfirmation({
        method,
        params,
        detail,
        requestId: first.requestId,
        deviceId: held.deviceId,
        sessionIdHex: toHex(held.session.sessionId),
        rpId,
        now: Date.now() + held.offset.value,
        fullPaths: full,
      });
      preparedSeq += 1;
      const key = `p${preparedSeq}`;
      prepareds.set(key, { prepared, credId: held.credId });
      return {
        key,
        method,
        requestId: prepared.requestId,
        nonce: prepared.nonce,
        expiresAt: prepared.expiresAt,
        rpId: prepared.rpId,
        tier: prepared.tier,
        needsConfirmCode: prepared.needsConfirmCode,
        paramsDigest: prepared.paramsDigest,
        serverParamsDigest: detail.params.digest,
        confirmDigest: prepared.confirm.digest,
        secondStageParams: JSON.parse(JSON.stringify(prepared.secondStageParams)) as Record<string, unknown>,
        fullPathCounts: Object.fromEntries(Object.entries(full ?? {}).map(([name, list]) => [name, list.length])),
      };
    } catch (error) {
      return { error: localError(error) };
    }
  },

  async assert(key, options = {}): Promise<AssertionView> {
    const entry = prepareds.get(key);
    if (!entry) return { ok: false, local: { name: 'Error', message: `unknown prepared confirmation ${key}` } };
    try {
      if (!entry.credId) throw new Error('no passkey is registered on this device');
      const publicKey = buildAssertionOptions({
        rpId: options.rpId ?? entry.prepared.rpId,
        challenge: entry.prepared.challenge,
        credId: entry.credId,
      });
      const credential = await navigator.credentials.get({
        publicKey: { ...publicKey, userVerification: options.userVerification ?? 'required' },
      });
      const assertion: WebAuthnAssertion = parseAssertion(credential, entry.prepared.nonce);
      const data = fromBase64Url(assertion.authenticatorData);
      return {
        ok: true,
        assertion: { ...assertion },
        userVerified: (data[32] & 0x04) !== 0,
        signCount: readU32be(data, 33),
      };
    } catch (error) {
      return { ok: false, local: localError(error) };
    }
  },

  secondStage(id, key, assertion, options: SecondStageOptions = {}) {
    const held = need(id);
    const entry = prepareds.get(key);
    if (!entry) return Promise.resolve<Outcome>({ ok: false, local: { name: 'Error', message: `unknown prepared confirmation ${key}` } });
    const params = options.paramsOverride ?? (entry.prepared.secondStageParams as Record<string, unknown>);
    const extras: SignedCallExtras = {
      requestId: options.requestId ?? entry.prepared.requestId,
      webauthn: assertion as unknown as WebAuthnAssertion,
      ...(options.confirmCode !== undefined ? { confirmCode: options.confirmCode } : {}),
    };
    return settle(signedCall(held.session.client)(entry.prepared.method, params, extras));
  },

  events(id) {
    return need(id).events.map((event) => ({ ...event }));
  },

  closingReason(id) {
    return need(id).closingReason;
  },

  close(id) {
    const held = sessions.get(id);
    sessions.delete(id);
    held?.session.close();
    held?.session.link.close();
  },

  closeAll() {
    for (const id of [...sessions.keys()]) harness.close(id);
  },
};

export default harness;
