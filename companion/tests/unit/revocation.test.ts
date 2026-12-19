// 撤权瞬间清零：DeviceRevocation 同步执行「立即」步骤（KeyStore 拒签、覆写内存秘密、断链），再清空 IndexedDB
// （设备私钥、KEK 与包裹的 Noise 静态私钥、会话票据、WebAuthn 凭据缓存）；任一来源的信号幂等生效。
// 另覆盖：RPC DEVICE_REVOKED / session.closing{DEVICE_REVOKED} 触发客户端撤权钩子、新增错误码的 IX-3 动作映射、
// 已销毁的 Noise 传输态拒绝加解密（不得退化为明文直通）。

import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import type { JsonRpcError } from '../../src/ccp/bindings/JsonRpcError';
import { CcpClient, CcpRpcError } from '../../src/ccp/client';
import {
  DESKTOP_ONLY_MESSAGE,
  dispatchErrorAction,
  isRevocationReason,
  mapCcpError,
  RPC_BUSINESS_ERROR,
  type RevocationSignal,
} from '../../src/ccp/errors';
import { DeviceRevocation, KeyStore, KeyStoreError } from '../../src/crypto/keys';
import { CcpTransport, CipherState, NoiseError } from '../../src/crypto/noise';
import { createFakeRpcPair } from '../../src/transport/fake-transport';

const TS = 1_765_250_000_000;

const business = (code: string, detail?: unknown): JsonRpcError =>
  ({ code: RPC_BUSINESS_ERROR, message: code, data: { code, detail } }) as unknown as JsonRpcError;

async function provisionedStore(): Promise<KeyStore> {
  const store = await KeyStore.open({ indexedDB: new FakeIDBFactory() });
  await store.getOrCreateSigningKey();
  await store.storeNoiseStatic(new Uint8Array(32).fill(7));
  await store.storeSessionTicket({ deviceId: 'demo-phone-1', gatewayStatic: 'A'.repeat(43), afterSeq: 42 });
  await store.storeWebAuthnCredential({ credId: 'AQID', rpId: 'pwa-preview.example.com' });
  return store;
}

describe('DeviceRevocation + KeyStore', () => {
  it('stores keys, the session ticket and the passkey cache in one wipeable store', async () => {
    const store = await provisionedStore();
    expect(await store.recordIds()).toEqual([
      'device-signing',
      'noise-kek',
      'noise-static',
      'session-ticket',
      'webauthn-credential',
    ]);
    expect(await store.loadSessionTicket()).toEqual({ deviceId: 'demo-phone-1', gatewayStatic: 'A'.repeat(43), afterSeq: 42 });
    expect(await store.loadWebAuthnCredential()).toEqual({ credId: 'AQID', rpId: 'pwa-preview.example.com' });
    await expect(store.storeSessionTicket({ deviceId: 'd', gatewayStatic: 'g', afterSeq: 2 ** 53 })).rejects.toThrow(
      KeyStoreError,
    );
  });

  it('refuses to sign synchronously, zeroes memory and drops links before the database is cleared', async () => {
    const store = await provisionedStore();
    const revocation = new DeviceRevocation(() => TS);
    revocation.attachKeyStore(store);
    const sessionKey = new Uint8Array(32).fill(9);
    revocation.trackSecret(sessionKey);
    const log: string[] = [];
    revocation.onImmediate(() => log.push('link closed'));
    revocation.onDurable(async () => {
      log.push('durable');
    });

    const done = revocation.revoke({ source: 'close-frame', revokedAt: null });
    // 同步段：返回 Promise 之前已完成。
    expect(revocation.revoked).toBe(true);
    expect(store.revoked).toBe(true);
    expect(sessionKey.every((byte) => byte === 0)).toBe(true);
    expect(log).toEqual(['link closed', 'durable']);
    await expect(store.sign(new Uint8Array(8))).rejects.toThrow('device has been revoked');
    await expect(store.loadNoiseStatic()).rejects.toThrow(KeyStoreError);

    const report = await done;
    expect(report).toEqual({ signal: { source: 'close-frame', revokedAt: null }, failures: 0, completedAt: TS });
    expect(await store.recordIds()).toEqual([]);
  });

  it('is idempotent across sources and runs late registrations immediately', async () => {
    const revocation = new DeviceRevocation(() => TS);
    let durableRuns = 0;
    revocation.onDurable(async () => {
      durableRuns += 1;
    });
    const first = revocation.revoke({ source: 'session-closing', revokedAt: null });
    const second = revocation.revoke({ source: 'rpc-error', revokedAt: TS });
    expect(second).toBe(first);
    await first;
    expect(durableRuns).toBe(1);
    expect(revocation.signal).toEqual({ source: 'session-closing', revokedAt: null });

    let late = false;
    revocation.onImmediate(() => {
      late = true;
    });
    expect(late).toBe(true);
    const lateSecret = new Uint8Array(4).fill(1);
    revocation.trackSecret(lateSecret);
    expect([...lateSecret]).toEqual([0, 0, 0, 0]);
    const reports: unknown[] = [];
    revocation.onRevoked((report) => reports.push(report));
    await Promise.resolve();
    await Promise.resolve();
    expect(reports).toHaveLength(1);
  });

  it('counts failing steps without skipping the others', async () => {
    const revocation = new DeviceRevocation(() => TS);
    const ran: string[] = [];
    revocation.onImmediate(() => {
      throw new Error('boom');
    });
    revocation.onImmediate(() => ran.push('immediate'));
    revocation.onDurable(() => Promise.reject(new Error('idb')));
    revocation.onDurable(async () => {
      ran.push('durable');
    });
    const report = await revocation.revoke({ source: 'self-revoke', revokedAt: null });
    expect(report.failures).toBe(2);
    expect(ran).toEqual(['immediate', 'durable']);
  });

  it('detached steps do not run', async () => {
    const revocation = new DeviceRevocation();
    let ran = false;
    const detach = revocation.onImmediate(() => {
      ran = true;
    });
    detach();
    await revocation.revoke({ source: 'close-frame', revokedAt: null });
    expect(ran).toBe(false);
  });
});

describe('client revocation and rebuild hooks', () => {
  function setup() {
    const { client: channel, server } = createFakeRpcPair();
    const log: string[] = [];
    const revoked: RevocationSignal[] = [];
    const client = new CcpClient({
      channel,
      now: () => TS,
      hooks: {
        onDeviceRevoked: (signal) => {
          revoked.push(signal);
          log.push('hook');
        },
        onSessionExpired: (reason) => log.push(`expired:${reason}`),
        onRateLimited: (ms) => log.push(`backoff:${ms}`),
      },
    });
    const reply = (error: JsonRpcError): void => {
      const request = JSON.parse(server.received[server.received.length - 1]) as { id: string };
      server.deliver(JSON.stringify({ jsonrpc: '2.0', id: request.id, error }));
    };
    return { client, server, log, revoked, reply };
  }

  it('fires onDeviceRevoked before the caller observes the RPC rejection', async () => {
    const t = setup();
    const pending = t.client.call('inbox.list', {} as never).catch((error: unknown) => {
      t.log.push('rejected');
      return error;
    });
    t.reply(business('DEVICE_REVOKED', { revokedAt: TS }));
    const error = await pending;
    expect(error).toBeInstanceOf(CcpRpcError);
    expect(t.log).toEqual(['hook', 'rejected']);
    expect(t.revoked).toEqual([{ source: 'rpc-error', revokedAt: TS }]);
  });

  it('fires onDeviceRevoked for session.closing{DEVICE_REVOKED} only', () => {
    const t = setup();
    const notifications: string[] = [];
    t.client.onNotification((n) => notifications.push(n.method));
    const closing = (reason: string): string =>
      JSON.stringify({ jsonrpc: '2.0', method: 'session.closing', params: { reason } });
    t.server.deliver(closing('path_switch'));
    expect(t.revoked).toEqual([]);
    t.server.deliver(closing('DEVICE_REVOKED'));
    expect(t.revoked).toEqual([{ source: 'session-closing', revokedAt: null }]);
    expect(notifications).toEqual(['session.closing', 'session.closing']);
    expect(isRevocationReason('device_revoked')).toBe(false);
  });

  it('routes SESSION_EXPIRED and RATE_LIMITED to the rebuild / backoff hooks', async () => {
    const t = setup();
    const a = t.client.call('inbox.list', {} as never).catch(() => undefined);
    t.reply(business('SESSION_EXPIRED', { reason: 'idle' }));
    await a;
    const b = t.client.call('inbox.list', {} as never).catch(() => undefined);
    t.reply(business('RATE_LIMITED', { retryAfterMs: 10_000 }));
    await b;
    expect(t.log).toEqual(['expired:idle', 'backoff:10000']);
  });

  it('a throwing hook does not break response handling', async () => {
    const { client: channel, server } = createFakeRpcPair();
    const client = new CcpClient({
      channel,
      hooks: {
        onDeviceRevoked: () => {
          throw new Error('hook failed');
        },
      },
    });
    const originalError = console.error;
    console.error = () => undefined;
    try {
      const pending = client.call('inbox.list', {} as never);
      const request = JSON.parse(server.received[0]) as { id: string };
      server.deliver(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: business('DEVICE_REVOKED', { revokedAt: TS }) }));
      await expect(pending).rejects.toBeInstanceOf(CcpRpcError);
    } finally {
      console.error = originalError;
    }
  });
});

describe('IX-3 mapping for the M2 error codes', () => {
  it.each([
    ['RUN_STATE_STALE', business('RUN_STATE_STALE', { state: 'running', updatedAt: TS }), { kind: 'run-state-stale', detail: { state: 'running', updatedAt: TS } }],
    [
      'ROLLBACK_TARGET_DRIFTED',
      business('ROLLBACK_TARGET_DRIFTED', { driftedPaths: ['src/a.ts'] }),
      { kind: 'rollback-drifted', driftedPaths: ['src/a.ts'], message: DESKTOP_ONLY_MESSAGE },
    ],
    [
      'SHADOW_MISSING',
      business('SHADOW_MISSING', { shadowRef: 'refs/kordox/shadow/demo' }),
      { kind: 'shadow-missing', shadowRef: 'refs/kordox/shadow/demo', message: DESKTOP_ONLY_MESSAGE },
    ],
    ['WEBAUTHN_ALG_UNSUPPORTED', business('WEBAUTHN_ALG_UNSUPPORTED'), { kind: 'passkey-unsupported' }],
    [
      'RollbackWindowClosed → desktop only',
      business('GUARD_FORBIDDEN', { reason: 'RollbackWindowClosed' }),
      { kind: 'desktop-only', message: DESKTOP_ONLY_MESSAGE },
    ],
  ] as const)('%s', (_name, error, action) => {
    expect(mapCcpError(error)).toEqual(action);
  });

  it.each([
    ['RUN_STATE_STALE', { state: 'running', updatedAt: 2 ** 53 }],
    ['RUN_STATE_STALE', { updatedAt: TS }],
    ['ROLLBACK_TARGET_DRIFTED', { driftedPaths: [1] }],
    ['SHADOW_MISSING', {}],
    ['REQUEST_REPLAYED', undefined],
    ['IDEMPOTENCY_CONFLICT', undefined],
  ] as const)('maps malformed or plain %s to a failure', (code, detail) => {
    expect(mapCcpError(business(code, detail)).kind).toBe('failed');
  });

  it('dispatches only the hook-bearing actions', () => {
    const seen: string[] = [];
    const hooks = {
      onDeviceRevoked: () => seen.push('revoked'),
      onSessionExpired: () => seen.push('expired'),
      onRateLimited: () => seen.push('backoff'),
    };
    expect(dispatchErrorAction(mapCcpError(business('DEVICE_REVOKED', { revokedAt: TS })), hooks)).toBe(true);
    expect(dispatchErrorAction(mapCcpError(business('SHADOW_MISSING', { shadowRef: 'x' })), hooks)).toBe(false);
    expect(dispatchErrorAction(mapCcpError(business('DEVICE_REVOKED', {})), hooks)).toBe(false);
    expect(seen).toEqual(['revoked']);
  });
});

describe('destroyed Noise transport', () => {
  it('refuses to encrypt or decrypt instead of passing plaintext through', () => {
    const send = new CipherState();
    const recv = new CipherState();
    send.initializeKey(new Uint8Array(32).fill(1));
    recv.initializeKey(new Uint8Array(32).fill(2));
    const transport = new CcpTransport(send, recv, new Uint8Array(32), null);
    expect(transport.encrypt(new Uint8Array([1, 2, 3])).length).toBe(3 + 16);
    transport.destroy();
    transport.destroy();
    expect(transport.isDestroyed).toBe(true);
    expect(() => transport.encrypt(new Uint8Array([1, 2, 3]))).toThrow(NoiseError);
    expect(() => transport.decrypt(new Uint8Array(19))).toThrow('transport destroyed');
  });
});
