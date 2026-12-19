// @vitest-environment node
// CCP JSON-RPC 客户端骨架：单请求（无 batch）、id 长度、64 位安全整数双向校验、60 KiB 响应上限、
// 鉴权信封（WebCrypto 真签名并回验）、IX-3 错误映射、通知白名单与关闭语义。传输层用 fake-transport。

import { describe, expect, it } from 'vitest';
import type { InboxCard } from '../../src/ccp/bindings/InboxCard';
import type { JsonRpcError } from '../../src/ccp/bindings/JsonRpcError';
import type { ServerNotification } from '../../src/ccp/bindings/ServerNotification';
import {
  CcpClient,
  CcpClientError,
  CcpRpcError,
  findUnsafeInteger,
  MAX_RESPONSE_BYTES,
  SIGNED_METHODS,
  type SignedMethod,
} from '../../src/ccp/client';
import { requestMessage } from '../../src/ccp/digest';
import {
  DESKTOP_ONLY_MESSAGE,
  inboxCardAction,
  mapCcpError,
  RPC_BUSINESS_ERROR,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
} from '../../src/ccp/errors';
import { fromBase64Url, toArrayBuffer, toHex } from '../../src/crypto/bytes';
import type { RequestSigner } from '../../src/crypto/keys';
import { createFakeRpcPair, type FakeRpcServer } from '../../src/transport/fake-transport';

const TS = 1_765_250_000_000;
const SESSION_ID = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
const DEVICE_ID = 'demo-phone-1';

function counterRandom(): (bytes: Uint8Array) => Uint8Array {
  let next = 0;
  return (bytes) => {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = next & 0xff;
      next += 1;
    }
    return bytes;
  };
}

async function webCryptoSigner(): Promise<{ signer: RequestSigner; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const signer: RequestSigner = {
    sign: async (message) =>
      new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, toArrayBuffer(message)),
      ),
  };
  return { signer, publicKey: pair.publicKey };
}

interface SentRequest {
  readonly jsonrpc: string;
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

function setup(signer?: RequestSigner): {
  client: CcpClient;
  server: FakeRpcServer;
  protocolErrors: CcpClientError[];
  sent(index?: number): SentRequest;
  respond(result: unknown, index?: number): void;
  fail(error: unknown, index?: number): void;
} {
  const { client: channel, server } = createFakeRpcPair();
  const client = new CcpClient({ channel, signer, now: () => TS, random: counterRandom() });
  const protocolErrors: CcpClientError[] = [];
  client.onProtocolError((error) => protocolErrors.push(error));
  const sent = (index = server.received.length - 1): SentRequest => JSON.parse(server.received[index]) as SentRequest;
  return {
    client,
    server,
    protocolErrors,
    sent,
    respond: (result, index) => server.deliver(JSON.stringify({ jsonrpc: '2.0', id: sent(index).id, result })),
    fail: (error, index) => server.deliver(JSON.stringify({ jsonrpc: '2.0', id: sent(index).id, error })),
  };
}

/** 等待异步签名（WebCrypto 走线程池）完成；超时即失败，不吞错。 */
async function until(condition: () => boolean, attempts = 500): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('condition not reached');
}

const business = (code: string, detail?: unknown): JsonRpcError =>
  ({ code: RPC_BUSINESS_ERROR, message: code, data: { code, detail } }) as unknown as JsonRpcError;

describe('request framing', () => {
  it('sends exactly one JSON-RPC 2.0 request object and resolves its result', async () => {
    const t = setup();
    const pending = t.client.call('companion.ping', {});
    expect(t.server.received).toHaveLength(1);
    expect(t.server.received[0].trimStart().startsWith('{')).toBe(true);
    const request = t.sent();
    expect(Object.keys(request).sort()).toEqual(['id', 'jsonrpc', 'method', 'params']);
    expect(request).toMatchObject({ jsonrpc: '2.0', method: 'companion.ping', params: {} });
    expect(t.client.pendingCount).toBe(1);
    t.respond({});
    await expect(pending).resolves.toEqual({});
    expect(t.client.pendingCount).toBe(0);
  });

  it('uses unique string ids of at most 64 characters', () => {
    const t = setup();
    for (let i = 0; i < 50; i += 1) void t.client.call('companion.ping', {}).catch(() => undefined);
    const ids = t.server.received.map((text) => (JSON.parse(text) as SentRequest).id);
    expect(new Set(ids).size).toBe(50);
    for (const id of ids) {
      expect(typeof id).toBe('string');
      expect(id.length).toBeLessThanOrEqual(64);
    }
    t.client.close();
  });

  it('matches responses by id regardless of arrival order', async () => {
    const t = setup();
    const first = t.client.call('companion.hello', { clientVersion: '0.2.0', features: [] });
    const second = t.client.call('companion.ping', {});
    t.respond({}, 1);
    t.respond({ epoch: 7 }, 0);
    await expect(second).resolves.toEqual({});
    await expect(first).resolves.toEqual({ epoch: 7 });
  });

  it('treats batch arrays as protocol violations and leaves requests pending', () => {
    const t = setup();
    void t.client.call('companion.ping', {}).catch(() => undefined);
    const id = t.sent().id;
    t.server.deliver(JSON.stringify([{ jsonrpc: '2.0', id, result: {} }]));
    t.server.deliver(`  \n[{"jsonrpc":"2.0","id":"${id}","result":{}}]`);
    expect(t.protocolErrors).toHaveLength(2);
    expect(t.protocolErrors.every((error) => error.code === RPC_INVALID_REQUEST)).toBe(true);
    expect(t.client.pendingCount).toBe(1);
    t.client.close();
  });

  it.each([
    ['invalid JSON', '{"jsonrpc":'],
    ['wrong version', JSON.stringify({ jsonrpc: '1.0', id: 'x', result: {} })],
    ['numeric id', JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })],
    ['id longer than 64', JSON.stringify({ jsonrpc: '2.0', id: 'x'.repeat(65), result: {} })],
    ['unknown id', JSON.stringify({ jsonrpc: '2.0', id: 'nobody', result: {} })],
  ])('reports %s as a protocol error', (_name, message) => {
    const t = setup();
    t.server.deliver(message);
    expect(t.protocolErrors).toHaveLength(1);
  });

  it('rejects responses larger than 60 KiB and accepts ones just below', async () => {
    const t = setup();
    const small = t.client.call('companion.ping', {});
    t.respond({ blob: 'x'.repeat(MAX_RESPONSE_BYTES - 200) });
    await expect(small).resolves.toMatchObject({});
    const large = t.client.call('companion.ping', {});
    t.respond({ blob: 'x'.repeat(MAX_RESPONSE_BYTES + 1) });
    await expect(large).rejects.toThrow('60 KiB');
  });

  it('rejects malformed error objects and responses with neither result nor error', async () => {
    const t = setup();
    const a = t.client.call('companion.ping', {});
    t.fail({ code: 'x', message: 'bad' });
    await expect(a).rejects.toBeInstanceOf(CcpClientError);
    const b = t.client.call('companion.ping', {});
    t.server.deliver(JSON.stringify({ jsonrpc: '2.0', id: t.sent().id }));
    await expect(b).rejects.toThrow('neither result nor error');
  });
});

describe('64-bit integer discipline (Number.isSafeInteger)', () => {
  it('refuses to send unsafe or fractional integers', async () => {
    const t = setup();
    await expect(
      t.client.call('companion.hello', { afterSeq: 2 ** 53, clientVersion: '0.2.0', features: [] }),
    ).rejects.toMatchObject({ code: RPC_INVALID_PARAMS, message: 'unsafe integer at $.params.afterSeq' });
    await expect(
      t.client.call('companion.hello', { afterSeq: 1.5, clientVersion: '0.2.0', features: [] }),
    ).rejects.toBeInstanceOf(CcpClientError);
    expect(t.server.received).toHaveLength(0);
  });

  it('rejects results and error data carrying unsafe integers', async () => {
    const t = setup();
    const a = t.client.call('companion.ping', {});
    t.server.deliver(`{"jsonrpc":"2.0","id":"${t.sent().id}","result":{"items":[{"seq":9007199254740993}]}}`);
    await expect(a).rejects.toThrow('$.result.items[0].seq');
    const b = t.client.call('companion.ping', {});
    t.fail({ code: RPC_BUSINESS_ERROR, message: 'x', data: { code: 'RATE_LIMITED', detail: { retryAfterMs: 2 ** 60 } } });
    await expect(b).rejects.toThrow('$.error.data.detail.retryAfterMs');
  });

  it('lets null nullable fields and opaque summary payloads through', async () => {
    const t = setup();
    const pending = t.client.call('companion.ping', {});
    t.respond({ expiresAt: null, summary: { seq: 0.5, ts: 'opaque' } });
    await expect(pending).resolves.toEqual({ expiresAt: null, summary: { seq: 0.5, ts: 'opaque' } });
    expect(findUnsafeInteger({ normalized: { ts: 1.25 } })).toBeNull();
    expect(findUnsafeInteger({ nested: { revokedAt: '1' } })).toBe('$.nested.revokedAt');
  });
});

describe('auth envelope', () => {
  const decision = { runId: 'run-1', decisionId: 'dec-1', expectedRev: 3, choice: 'approve' };

  it('signs request_message with the device key (IEEE-P1363, unpadded base64url)', async () => {
    const { signer, publicKey } = await webCryptoSigner();
    const t = setup(signer);
    t.client.setSession({ sessionId: SESSION_ID, deviceId: DEVICE_ID });
    const pending = t.client.callSigned('decision.resolve', decision);
    await until(() => t.server.received.length === 1);
    const request = t.sent();
    expect(request.method).toBe('decision.resolve');
    const auth = request.params.auth as { requestId: string; ts: number; sig: string };
    expect(Object.keys(auth).sort()).toEqual(['requestId', 'sig', 'ts']);
    expect(auth.ts).toBe(TS);
    expect(auth.requestId).toHaveLength(22);
    expect(auth.sig).not.toContain('=');
    const signature = fromBase64Url(auth.sig, 64);
    const message = requestMessage({
      method: 'decision.resolve',
      params: request.params,
      requestId: auth.requestId,
      sessionIdHex: toHex(SESSION_ID),
      deviceId: DEVICE_ID,
      ts: TS,
    });
    const verified = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      toArrayBuffer(signature),
      toArrayBuffer(message),
    );
    expect(verified).toBe(true);
    t.respond({});
    await expect(pending).resolves.toEqual({});
  });

  it('reuses a supplied requestId and carries webauthn / confirmCode', async () => {
    const { signer } = await webCryptoSigner();
    const t = setup(signer);
    t.client.setSession({ sessionId: SESSION_ID, deviceId: DEVICE_ID });
    const webauthn = {
      credId: 'AQID',
      nonce: 'A'.repeat(43),
      authenticatorData: 'AA',
      clientDataJSON: 'AA',
      signature: 'AA',
    };
    const auth = await t.client.buildAuth('merge.apply', { runId: 'run-1' }, {
      requestId: 'req-fixed',
      webauthn,
      confirmCode: '042137',
    });
    expect(auth).toMatchObject({ requestId: 'req-fixed', ts: TS, webauthn, confirmCode: '042137' });
    await expect(t.client.buildAuth('merge.apply', {}, { requestId: '' })).rejects.toBeInstanceOf(CcpClientError);
    await expect(t.client.buildAuth('merge.apply', {}, { requestId: 'x'.repeat(129) })).rejects.toBeInstanceOf(
      CcpClientError,
    );
    expect((await t.client.buildAuth('merge.apply', {}, { requestId: 'x'.repeat(128) })).requestId).toHaveLength(128);
  });

  it('requires a signer, an active session and a 64-byte signature', async () => {
    const unsigned = setup();
    unsigned.client.setSession({ sessionId: SESSION_ID, deviceId: DEVICE_ID });
    await expect(unsigned.client.callSigned('decision.resolve', decision)).rejects.toThrow('no device signer');

    const { signer } = await webCryptoSigner();
    const noSession = setup(signer);
    await expect(noSession.client.callSigned('decision.resolve', decision)).rejects.toThrow('no active session');
    expect(() => noSession.client.setSession({ sessionId: new Uint8Array(15), deviceId: DEVICE_ID })).toThrow(
      CcpClientError,
    );

    const der = setup({ sign: async () => new Uint8Array(70) });
    der.client.setSession({ sessionId: SESSION_ID, deviceId: DEVICE_ID });
    await expect(der.client.callSigned('decision.resolve', decision)).rejects.toThrow('64 bytes');
    expect(der.server.received).toHaveLength(0);
  });

  it('lists exactly the methods whose params carry an auth envelope', () => {
    const expected: Record<SignedMethod, true> = {
      'run.start': true,
      'orch.start': true,
      'run.stop': true,
      'decision.resolve': true,
      'merge.apply': true,
      'merge.rollback': true,
      'worktree.discard': true,
      'push.register': true,
      'device.self_revoke': true,
      'device.webauthn_register': true,
      // M4-M01：M4 的两个带鉴权信封的方法（merge.queue.apply 为 T2，memory.candidate.resolve 为 T1）。
      'merge.queue.apply': true,
      'memory.candidate.resolve': true,
    };
    expect([...SIGNED_METHODS].sort()).toEqual(Object.keys(expected).sort());
    const t = setup();
    const attempt = () =>
      // @ts-expect-error 带 auth 的方法只能经 callSigned 发送。
      t.client.call('decision.resolve', { ...decision, auth: { requestId: 'r', ts: 1, sig: 's' } });
    expect(typeof attempt).toBe('function');
  });
});

describe('IX-3 error mapping', () => {
  const staleDetail = {
    state: 'resolved',
    currentRev: 4,
    actorChannel: 'desktop',
    actorDeviceId: null,
    actorDeviceName: null,
    actorDeviceRevoked: false,
    actorPath: null,
    resolvedAt: TS,
    choice: 'approve',
  };
  const confirmDetail = {
    confirm: { reason: 'merge', digest: 'a'.repeat(64), summary: {} },
    params: { method: 'merge.apply', normalized: {}, digest: 'b'.repeat(64) },
  };

  it.each([
    ['DECISION_STALE → stale receipt', business('DECISION_STALE', staleDetail), { kind: 'stale-receipt', detail: staleDetail }],
    ['DesktopOnly → desktop only', business('GUARD_FORBIDDEN', { reason: 'DesktopOnly' }), { kind: 'desktop-only', message: DESKTOP_ONLY_MESSAGE }],
    [
      'ExternalApprovalOnlyForbidden → desktop only',
      business('GUARD_FORBIDDEN', { reason: 'ExternalApprovalOnlyForbidden' }),
      { kind: 'desktop-only', message: DESKTOP_ONLY_MESSAGE },
    ],
    ['DEVICE_REVOKED → wipe keys', business('DEVICE_REVOKED', { revokedAt: TS }), { kind: 'wipe-keys-and-repair', revokedAt: TS }],
    ['SESSION_EXPIRED idle → rehandshake', business('SESSION_EXPIRED', { reason: 'idle' }), { kind: 'silent-rehandshake', reason: 'idle' }],
    ['SESSION_EXPIRED max_age → rehandshake', business('SESSION_EXPIRED', { reason: 'max_age' }), { kind: 'silent-rehandshake', reason: 'max_age' }],
    ['RATE_LIMITED → backoff', business('RATE_LIMITED', { retryAfterMs: 2_000 }), { kind: 'backoff', retryAfterMs: 2_000 }],
    ['CONFIRMATION_REQUIRED → confirm flow', business('CONFIRMATION_REQUIRED', confirmDetail), { kind: 'confirmation-required', detail: confirmDetail }],
  ] as const)('%s', (_name, error, action) => {
    expect(mapCcpError(error)).toEqual(action);
  });

  it.each([
    ['other guard reason', business('GUARD_FORBIDDEN', { reason: 'TierExceeded' }), 'GUARD_FORBIDDEN', 'TierExceeded'],
    ['stale without currentRev', business('DECISION_STALE', { state: 'resolved' }), 'DECISION_STALE', null],
    ['revoked without revokedAt', business('DEVICE_REVOKED', {}), 'DEVICE_REVOKED', null],
    ['unknown expiry reason', business('SESSION_EXPIRED', { reason: 'later' }), 'SESSION_EXPIRED', null],
    ['negative retryAfterMs', business('RATE_LIMITED', { retryAfterMs: -1 }), 'RATE_LIMITED', null],
    ['confirmation without params', business('CONFIRMATION_REQUIRED', { confirm: {} }), 'CONFIRMATION_REQUIRED', null],
    ['unlisted business code', business('PROJECT_NOT_FOUND', {}), 'PROJECT_NOT_FOUND', null],
  ] as const)('maps %s to a plain failure', (_name, error, code, reason) => {
    expect(mapCcpError(error)).toEqual({ kind: 'failed', rpcCode: RPC_BUSINESS_ERROR, code, reason, message: code });
  });

  it('maps transport-level JSON-RPC errors to failures without a business code', () => {
    expect(mapCcpError({ code: RPC_METHOD_NOT_FOUND, message: 'nope' })).toEqual({
      kind: 'failed',
      rpcCode: RPC_METHOD_NOT_FOUND,
      code: null,
      reason: null,
      message: 'nope',
    });
    expect(mapCcpError({ code: RPC_BUSINESS_ERROR, message: 'x' }).kind).toBe('failed');
  });

  it('rejects client calls with CcpRpcError carrying the mapped action', async () => {
    const t = setup();
    const pending = t.client.call('companion.ping', {});
    t.fail(business('DEVICE_REVOKED', { revokedAt: TS }));
    const error = await pending.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(CcpRpcError);
    expect((error as CcpRpcError).method).toBe('companion.ping');
    expect((error as CcpRpcError).action).toEqual({ kind: 'wipe-keys-and-repair', revokedAt: TS });
  });

  it('routes pc_only and externalApprovalOnly cards back to the desktop', () => {
    const card = (segment: InboxCard['segment'], externalApprovalOnly: boolean): InboxCard => ({
      runId: 'run-1',
      segment,
      queuedBehind: 0,
      externalApprovalOnly,
    });
    expect(inboxCardAction(card('pc_only', false))).toBe('desktop-only');
    expect(inboxCardAction(card('decide', true))).toBe('desktop-only');
    expect(inboxCardAction(card('decide', false))).toBe('actionable');
    expect(inboxCardAction(card('merge', false))).toBe('actionable');
  });
});

describe('notifications and lifecycle', () => {
  it('dispatches whitelisted notifications and supports unsubscribe', () => {
    const t = setup();
    const seen: ServerNotification[] = [];
    const off = t.client.onNotification((notification) => seen.push(notification));
    const event = { jsonrpc: '2.0', method: 'inbox.event', params: { seq: 5, kind: 'decision', projectId: 'p1', summary: {} } };
    t.server.deliver(JSON.stringify(event));
    t.server.deliver(JSON.stringify({ jsonrpc: '2.0', method: 'session.closing', params: { reason: 'rekey' } }));
    expect(seen.map((notification) => notification.method)).toEqual(['inbox.event', 'session.closing']);
    off();
    t.server.deliver(JSON.stringify(event));
    expect(seen).toHaveLength(2);
    expect(t.protocolErrors).toHaveLength(0);
  });

  it.each([
    ['unknown method', { jsonrpc: '2.0', method: 'inbox.flood', params: {} }],
    ['non-object params', { jsonrpc: '2.0', method: 'paths.changed', params: [] }],
    ['unsafe seq', { jsonrpc: '2.0', method: 'inbox.event', params: { seq: 2 ** 53, kind: 'x', projectId: 'p', summary: {} } }],
  ])('rejects notifications with %s', (_name, message) => {
    const t = setup();
    const seen: ServerNotification[] = [];
    t.client.onNotification((notification) => seen.push(notification));
    t.server.deliver(JSON.stringify(message));
    expect(seen).toHaveLength(0);
    expect(t.protocolErrors).toHaveLength(1);
  });

  it('fails pending calls when the peer closes and refuses new ones', async () => {
    const t = setup();
    const pending = t.client.call('companion.ping', {});
    t.server.close('peer gone');
    await expect(pending).rejects.toThrow('channel closed: peer gone');
    await expect(t.client.call('companion.ping', {})).rejects.toThrow('channel closed');
    expect(t.client.pendingCount).toBe(0);
  });

  it('close() rejects pending calls and detaches from the channel', async () => {
    const t = setup();
    const seen: ServerNotification[] = [];
    t.client.onNotification((notification) => seen.push(notification));
    const pending = t.client.call('companion.ping', {});
    t.client.close();
    await expect(pending).rejects.toThrow('client closed');
    t.server.deliver(JSON.stringify({ jsonrpc: '2.0', method: 'session.closing', params: { reason: 'x' } }));
    expect(seen).toHaveLength(0);
    expect(t.protocolErrors).toHaveLength(0);
  });
});
