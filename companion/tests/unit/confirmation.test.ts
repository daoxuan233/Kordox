// @vitest-environment node
// 两段式所见即所签（WYSIWYS）：第一段 → CONFIRMATION_REQUIRED → 本地重算 params.digest / params.normalized /
// confirm.digest、核对 rpId / expiresAt / nonce → 组装 WebAuthn challenge（action 映射、tier = confirmCode ? t3 : t2）
// → 同 requestId 第二段。任一不符即拒签：authorize（navigator.credentials.get）与第二段各 0 次。
// 网关侧以与 crates/arr-kernel/src/companion/challenge.rs 相同的口径（经 src/ccp/digest.ts）模拟下发挑战。

import { describe, expect, it } from 'vitest';
import type { ConfirmationRequiredDetail } from '../../src/ccp/bindings/ConfirmationRequiredDetail';
import {
  CcpClient,
  CcpClientError,
  CcpRpcError,
  CONFIRMABLE_METHODS,
  type ConfirmationFactors,
} from '../../src/ccp/client';
import {
  abbreviate,
  challengeAction,
  confirmGateDigestOf,
  normalize,
  paramsDigest,
  requestMessage,
  webauthnChallenge,
  type ChallengeTier,
} from '../../src/ccp/digest';
import { RPC_BUSINESS_ERROR } from '../../src/ccp/errors';
import { fromBase64Url, toArrayBuffer, toBase64Url, toHex, utf8 } from '../../src/crypto/bytes';
import type { RequestSigner } from '../../src/crypto/keys';
import {
  assertConfirmation,
  assertUserVerified,
  prepareConfirmation,
  WebAuthnError,
  type CredentialsApi,
  type PreparedConfirmation,
} from '../../src/crypto/webauthn';
import { createFakeRpcPair } from '../../src/transport/fake-transport';

const RP_ID = 'pwa-preview.example.com';
const NOW = 1_765_250_000_000;
const SESSION_ID = Uint8Array.from({ length: 16 }, (_, i) => i * 7);
const SESSION_HEX = toHex(SESSION_ID);
const DEVICE_ID = 'demo-phone-1';
const NONCE = toBase64Url(Uint8Array.from({ length: 32 }, (_, i) => 255 - i));
const CRED_ID = toBase64Url(Uint8Array.of(1, 2, 3, 4));

interface Request {
  readonly id: string;
  readonly method: string;
  readonly params: Record<string, unknown> & { auth: Record<string, unknown> };
}

interface GatewayScript {
  readonly reason: string;
  readonly tier: ChallengeTier;
  readonly payload: unknown;
  readonly expiresAt?: number;
  readonly rpId?: string;
  readonly nonce?: string;
  /** 篡改下发 detail（模拟服务端 / 中间人改写），用于拒签用例。 */
  readonly tamper?: (detail: ConfirmationRequiredDetail) => ConfirmationRequiredDetail;
  /** 第二段的应答；缺省为成功结果。 */
  readonly second?: (request: Request) => unknown;
}

function withoutAuth(params: Record<string, unknown>): Record<string, unknown> {
  const { auth: _auth, ...rest } = params;
  return rest;
}

/** challenge.rs::issue 的口径：confirm 摘要视图 / params 摘要视图均经 abbreviate。 */
function issueDetail(method: string, params: Record<string, unknown>, script: GatewayScript): ConfirmationRequiredDetail {
  const detail: ConfirmationRequiredDetail = {
    confirm: {
      reason: script.reason,
      digest: confirmGateDigestOf(script.reason, script.tier, script.payload),
      summary: abbreviate(script.payload),
    },
    params: { digest: paramsDigest(method, params), normalized: abbreviate(normalize(method, params)) },
    webauthn: { nonce: script.nonce ?? NONCE, rpId: script.rpId ?? RP_ID, expiresAt: script.expiresAt ?? NOW + 120_000 },
  };
  if (script.tier === 't3') detail.confirmCode = { length: 4 };
  return script.tamper ? script.tamper(detail) : detail;
}

async function webCryptoSigner(): Promise<{ signer: RequestSigner; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  return {
    publicKey: pair.publicKey,
    signer: {
      sign: async (message) =>
        new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, toArrayBuffer(message))),
    },
  };
}

function fakeCredentials(flags = 0x05): { api: CredentialsApi; challenges: Uint8Array[] } {
  const challenges: Uint8Array[] = [];
  const api: CredentialsApi = {
    create: () => Promise.resolve(null),
    get: (options) => {
      const publicKey = options.publicKey as PublicKeyCredentialRequestOptions;
      challenges.push(new Uint8Array(publicKey.challenge as ArrayBuffer));
      const authenticatorData = new Uint8Array(37);
      authenticatorData[32] = flags;
      return Promise.resolve({
        id: CRED_ID,
        type: 'public-key',
        rawId: toArrayBuffer(fromBase64Url(CRED_ID)),
        response: {
          authenticatorData: toArrayBuffer(authenticatorData),
          clientDataJSON: toArrayBuffer(utf8('{"type":"webauthn.get"}')),
          signature: toArrayBuffer(new Uint8Array(70)),
        },
      } as unknown as Credential);
    },
  };
  return { api, challenges };
}

async function gateway(method: string, script: GatewayScript) {
  const { signer, publicKey } = await webCryptoSigner();
  const { client: channel, server } = createFakeRpcPair();
  const client = new CcpClient({ channel, signer, now: () => NOW });
  client.setSession({ sessionId: SESSION_ID, deviceId: DEVICE_ID });
  const requests: Request[] = [];
  server.onRequest((text) => {
    const request = JSON.parse(text) as Request;
    requests.push(request);
    const reply = (body: Record<string, unknown>): void =>
      server.deliver(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...body }));
    if (requests.length === 1) {
      const detail = issueDetail(method, withoutAuth(request.params), script);
      reply({ error: { code: RPC_BUSINESS_ERROR, message: 'confirm', data: { code: 'CONFIRMATION_REQUIRED', detail } } });
      return;
    }
    reply(script.second ? (script.second(request) as Record<string, unknown>) : { result: { ok: true } });
  });
  const credentials = fakeCredentials();
  const prepared: PreparedConfirmation[] = [];
  const authorize = async (p: PreparedConfirmation): Promise<ConfirmationFactors> => {
    prepared.push(p);
    return { webauthn: await assertConfirmation(credentials.api, p, CRED_ID, () => NOW) };
  };
  return { client, server, requests, prepared, authorize, credentials, publicKey };
}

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
const MERGE_PAYLOAD = { mode: 'merge', approvedOutOfScopePaths: ['docs/a.md', 'docs/b.md'], resolvedAttempt: 3 };

async function rejection(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof WebAuthnError) return error.code;
    if (error instanceof CcpRpcError) return `rpc:${error.action.kind}`;
    if (error instanceof CcpClientError) return 'CLIENT_REJECTED';
    return `other:${String(error)}`;
  }
  return 'resolved';
}

describe('two-stage signing (T2 merge.apply)', () => {
  it('recomputes the digests, binds the challenge and resends with the same requestId', async () => {
    const g = await gateway('merge.apply', { reason: 'out_of_scope_merge', tier: 't2', payload: MERGE_PAYLOAD });
    const result = await g.client.callWithConfirmation('merge.apply', MERGE_PARAMS, { rpId: RP_ID, authorize: g.authorize });
    expect(result).toEqual({ ok: true });
    expect(g.requests).toHaveLength(2);
    const [first, second] = g.requests;
    expect(first.params.confirm).toBeUndefined();
    expect(first.params.auth.webauthn).toBeUndefined();
    expect(second.params.auth.requestId).toBe(first.params.auth.requestId);
    expect(second.params.confirm).toEqual({
      reason: 'out_of_scope_merge',
      digest: confirmGateDigestOf('out_of_scope_merge', 't2', MERGE_PAYLOAD),
    });
    expect(second.params.auth.confirmCode).toBeUndefined();
    expect((second.params.auth.webauthn as { nonce: string }).nonce).toBe(NONCE);

    const [prepared] = g.prepared;
    expect(prepared.action).toBe('merge.apply');
    expect(prepared.tier).toBe('t2');
    const expected = webauthnChallenge({
      method: 'merge.apply',
      action: 'merge.apply',
      tier: 't2',
      confirmDigest: prepared.confirm.digest,
      paramsDigest: paramsDigest('merge.apply', MERGE_PARAMS),
      nonce: NONCE,
      deviceId: DEVICE_ID,
      sessionId: SESSION_HEX,
      requestId: first.params.auth.requestId as string,
    });
    expect(toHex(prepared.challenge)).toBe(toHex(expected));
    expect(toHex(g.credentials.challenges[0])).toBe(toHex(expected));
    // 第二段参数 ∖ {auth, confirm} 与第一段同摘要（服务端据此复核）。
    expect(paramsDigest('merge.apply', withoutAuth(second.params))).toBe(paramsDigest('merge.apply', MERGE_PARAMS));

    // 第二段的设备签名覆盖含 confirm 的参数。
    const auth = second.params.auth as { requestId: string; ts: number; sig: string };
    const message = requestMessage({
      method: 'merge.apply',
      params: second.params,
      requestId: auth.requestId,
      sessionIdHex: SESSION_HEX,
      deviceId: DEVICE_ID,
      ts: auth.ts,
    });
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      g.publicKey,
      toArrayBuffer(fromBase64Url(auth.sig)),
      toArrayBuffer(message),
    );
    expect(ok).toBe(true);
  });

  it('never re-signs when the second stage asks for confirmation again', async () => {
    const g = await gateway('merge.apply', {
      reason: 'out_of_scope_merge',
      tier: 't2',
      payload: MERGE_PAYLOAD,
      second: () => ({
        error: {
          code: RPC_BUSINESS_ERROR,
          message: 'changed',
          data: { code: 'CONFIRMATION_REQUIRED', detail: issueDetail('merge.apply', MERGE_PARAMS, { reason: 'x', tier: 't2', payload: {} }) },
        },
      }),
    });
    const outcome = await rejection(() =>
      g.client.callWithConfirmation('merge.apply', MERGE_PARAMS, { rpId: RP_ID, authorize: g.authorize }),
    );
    expect(outcome).toBe('rpc:confirmation-required');
    expect(g.requests).toHaveLength(2);
    expect(g.prepared).toHaveLength(1);
  });
});

describe('action and tier mapping', () => {
  it('maps orch.start to run.dispatch and only challenge-capable methods are confirmable', async () => {
    // M4-M01：merge.queue.apply 与 merge.apply 共用守卫动作（challengeAction → 'merge.apply'），一并可确认。
    expect([...CONFIRMABLE_METHODS].sort()).toEqual(
      ['decision.resolve', 'merge.apply', 'merge.queue.apply', 'merge.rollback', 'orch.start', 'worktree.discard'],
    );
    expect(challengeAction('merge.queue.apply')).toBe('merge.apply');
    expect(challengeAction('orch.start')).toBe('run.dispatch');
    const params = { mode: 'sandbox_write', projectId: 'demo-api', prompt: 'demo', refs: ['b', 'a'], maxBudgetTokens: 1000 };
    const g = await gateway('orch.start', { reason: 'task_dispatch', tier: 't2', payload: { execution: 'sandbox' } });
    await g.client.callWithConfirmation('orch.start', params as never, { rpId: RP_ID, authorize: g.authorize });
    expect(g.prepared[0].action).toBe('run.dispatch');
    expect(g.prepared[0].tier).toBe('t2');
  });

  it('uses tier t3 and carries the 4-digit code for a partial-T3 discard', async () => {
    const g = await gateway('worktree.discard', { reason: 'discard_worktree', tier: 't3', payload: { snapshot: true } });
    const authorize = async (p: PreparedConfirmation): Promise<ConfirmationFactors> => ({
      ...(await g.authorize(p)),
      confirmCode: '0427',
    });
    await g.client.callWithConfirmation('worktree.discard', { worktreeId: 'demo-wt', snapshot: true }, { rpId: RP_ID, authorize });
    expect(g.prepared[0].tier).toBe('t3');
    expect(g.prepared[0].needsConfirmCode).toBe(true);
    expect(g.requests[1].params.auth.confirmCode).toBe('0427');
  });

  it.each([undefined, '12a4', '123', '12345'])('refuses the second stage without a valid code (%s)', async (code) => {
    const g = await gateway('worktree.discard', { reason: 'discard_worktree', tier: 't3', payload: { snapshot: true } });
    const authorize = async (p: PreparedConfirmation): Promise<ConfirmationFactors> => ({
      ...(await g.authorize(p)),
      confirmCode: code,
    });
    const outcome = await rejection(() =>
      g.client.callWithConfirmation('worktree.discard', { worktreeId: 'demo-wt', snapshot: true }, { rpId: RP_ID, authorize }),
    );
    expect(outcome).toBe('CONFIRM_CODE_INVALID');
    expect(g.requests).toHaveLength(1);
  });
});

describe('refuses to sign when anything differs (authorize and second stage 0 times)', () => {
  const cases: [string, Partial<GatewayScript>, string][] = [
    ['params digest', { tamper: (d) => ({ ...d, params: { ...d.params, digest: 'c'.repeat(64) } }) }, 'DIGEST_MISMATCH'],
    [
      'normalized view',
      { tamper: (d) => ({ ...d, params: { ...d.params, normalized: { ...(d.params.normalized as object), allowRemerge: true } } }) },
      'DIGEST_MISMATCH',
    ],
    ['confirm digest', { tamper: (d) => ({ ...d, confirm: { ...d.confirm, digest: 'd'.repeat(64) } }) }, 'DIGEST_MISMATCH'],
    [
      'summary content',
      { tamper: (d) => ({ ...d, confirm: { ...d.confirm, summary: { ...MERGE_PAYLOAD, resolvedAttempt: 4 } } }) },
      'DIGEST_MISMATCH',
    ],
    ['tier (server issued t3 gate without a code)', { tier: 't3', tamper: (d) => ({ ...d, confirmCode: undefined }) }, 'DIGEST_MISMATCH'],
    ['rpId', { rpId: 'other.example.com' }, 'RP_ID_MISMATCH'],
    ['expired', { expiresAt: NOW }, 'CHALLENGE_EXPIRED'],
    // 64 位字段越过 2^53 − 1：在入站 Number.isSafeInteger 校验处即被拒（早于任何本地重算）。
    ['unsafe expiresAt', { expiresAt: 2 ** 53 }, 'CLIENT_REJECTED'],
    ['short nonce', { nonce: toBase64Url(new Uint8Array(16)) }, 'CHALLENGE_INVALID'],
    ['missing webauthn', { tamper: (d) => ({ ...d, webauthn: undefined }) }, 'CHALLENGE_INVALID'],
    ['bad code length', { tamper: (d) => ({ ...d, confirmCode: { length: 6 } as unknown as { length: 4 } }) }, 'CHALLENGE_INVALID'],
  ];

  it.each(cases)('%s', async (_name, overrides, code) => {
    const g = await gateway('merge.apply', { reason: 'out_of_scope_merge', tier: 't2', payload: MERGE_PAYLOAD, ...overrides });
    const outcome = await rejection(() =>
      g.client.callWithConfirmation('merge.apply', MERGE_PARAMS, { rpId: RP_ID, authorize: g.authorize }),
    );
    expect(outcome).toBe(code);
    expect(g.prepared).toHaveLength(0);
    expect(g.credentials.challenges).toHaveLength(0);
    expect(g.requests).toHaveLength(1);
  });

  it('refuses methods that never take a WebAuthn challenge', () => {
    const detail = issueDetail('run.stop', { runId: 'r' }, { reason: 'x', tier: 't2', payload: {} });
    expect(() =>
      prepareConfirmation({
        method: 'run.stop',
        params: { runId: 'r' },
        detail,
        requestId: 'rid',
        deviceId: DEVICE_ID,
        sessionIdHex: SESSION_HEX,
        rpId: RP_ID,
        now: NOW,
      }),
    ).toThrow(WebAuthnError);
  });

  it('rejects an assertion without user verification (UV = 0)', () => {
    const data = new Uint8Array(37);
    data[32] = 0x01;
    expect(() => assertUserVerified(data)).toThrow(/did not verify/);
    data[32] = 0x05;
    expect(() => assertUserVerified(data)).not.toThrow();
    expect(() => assertUserVerified(new Uint8Array(36))).toThrow(WebAuthnError);
  });
});

describe('> 50 paths: pagination-bound pathsDigest', () => {
  const paths = Array.from({ length: 73 }, (_, n) => `src/file-${String(n).padStart(3, '0')}.ts`);
  const params = { ...MERGE_PARAMS, approvedOutOfScopePaths: paths };
  const payload = { mode: 'merge', approvedOutOfScopePaths: paths, paths };

  it('requires the full lists before signing', async () => {
    const g = await gateway('merge.apply', { reason: 'out_of_scope_merge', tier: 't3', payload });
    const outcome = await rejection(() =>
      g.client.callWithConfirmation('merge.apply', params, { rpId: RP_ID, authorize: g.authorize }),
    );
    expect(outcome).toBe('PAGINATION_REQUIRED');
    expect(g.requests).toHaveLength(1);
  });

  it('signs once the paged lists reproduce the summary digest', async () => {
    const g = await gateway('merge.apply', { reason: 'out_of_scope_merge', tier: 't3', payload });
    const authorize = async (p: PreparedConfirmation): Promise<ConfirmationFactors> => ({
      ...(await g.authorize(p)),
      confirmCode: '9999',
    });
    let pages = 0;
    await g.client.callWithConfirmation('merge.apply', params, {
      rpId: RP_ID,
      authorize,
      fullPaths: () => {
        pages += 1;
        return Promise.resolve({ approvedOutOfScopePaths: paths, paths });
      },
    });
    expect(pages).toBe(1);
    expect(g.requests).toHaveLength(2);
    expect((g.prepared[0].secondStageParams.approvedOutOfScopePaths as string[]).length).toBe(73);
  });

  it.each([
    ['a duplicated path', [...paths.slice(0, 72), paths[3]]],
    ['a missing path', paths.slice(0, 72)],
    ['a changed path beyond 50', [...paths.slice(0, 60), 'zzz', ...paths.slice(61)]],
  ])('refuses %s', async (_name, tampered) => {
    const g = await gateway('merge.apply', { reason: 'out_of_scope_merge', tier: 't3', payload });
    const outcome = await rejection(() =>
      g.client.callWithConfirmation('merge.apply', params, {
        rpId: RP_ID,
        authorize: g.authorize,
        fullPaths: () => Promise.resolve({ approvedOutOfScopePaths: tampered, paths }),
      }),
    );
    expect(outcome).toBe('DIGEST_MISMATCH');
    expect(g.credentials.challenges).toHaveLength(0);
    expect(g.requests).toHaveLength(1);
  });
});
