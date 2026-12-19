// @vitest-environment node
// 框架无关加密层单测：Noise XXpsk3 / IK（TS 双端互通、失败路径、prologue 角色绝对序、rekey）、
// HKDF / SAS / roleProof、严格编码、IndexedDB 密钥保管（fake-indexeddb + Node WebCrypto）与 WebAuthn 选项构造。
// 与 Rust 黄金向量（noise-*.json、sas.json 等）的逐字节对拍在 vectors.test.ts 中进行。

import { IDBFactory as FakeIDBFactory } from 'fake-indexeddb';
import { sha256 } from '@noble/hashes/sha2';
import { describe, expect, it } from 'vitest';
import {
  EncodingError,
  fromBase64Url,
  fromHex,
  fromUtf8,
  toBase64Url,
  toHex,
  u64be,
  utf8,
} from '../../src/crypto/bytes';
import {
  hkdfSha256,
  mailboxAuthKey,
  parseMailboxId,
  roleProof,
  roleProofQuery,
  sessionIdFromHandshake,
} from '../../src/crypto/kdf';
import { KeyStore } from '../../src/crypto/keys';
import {
  CCP_MAX_PLAINTEXT,
  createPairingInitiator,
  createSessionInitiator,
  encodeIkInitPayload,
  encodeIkPrologue,
  encodeIkPrologueFromView,
  encodePairingDevicePayload,
  generateKeyPair,
  keyPairFromPrivate,
  NoiseError,
  NoiseHandshake,
  PATH_TAG,
  PROTOCOL_IK,
  PROTOCOL_XXPSK3,
  REKEY_INTERVAL,
  ZERO_FINGERPRINT,
  type CcpTransport,
} from '../../src/crypto/noise';
import { formatSas, sasCode, sasNumber } from '../../src/crypto/sas';
import {
  assertPasskey,
  buildAssertionOptions,
  buildRegistrationOptions,
  COSE_ALG_ES256,
  isP256Spki,
  registerPasskey,
  WebAuthnError,
  type CredentialsApi,
} from '../../src/crypto/webauthn';
import { encodeFrame } from '../../src/ccp/frame';
import { requestMessage, webauthnChallenge } from '../../src/ccp/digest';

const filled = (length: number, value: number): Uint8Array => new Uint8Array(length).fill(value);
const sequence = (length: number, start: number): Uint8Array =>
  Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);

function runXX(options: {
  initiatorPsk?: Uint8Array;
  responderPsk?: Uint8Array;
  initiatorPrologue?: Uint8Array;
  responderPrologue?: Uint8Array;
  fixed?: boolean;
}) {
  const psk = filled(32, 0x42);
  const initiatorStatic = keyPairFromPrivate(sequence(32, 1));
  const responderStatic = keyPairFromPrivate(sequence(32, 101));
  const initiator = new NoiseHandshake({
    pattern: 'XXpsk3',
    initiator: true,
    prologue: options.initiatorPrologue ?? utf8('kordox-pair/test'),
    staticKeyPair: initiatorStatic,
    psk: options.initiatorPsk ?? psk,
    fixedEphemeralForTesting: options.fixed ? sequence(32, 201) : undefined,
  });
  const responder = new NoiseHandshake({
    pattern: 'XXpsk3',
    initiator: false,
    prologue: options.responderPrologue ?? utf8('kordox-pair/test'),
    staticKeyPair: responderStatic,
    psk: options.responderPsk ?? psk,
    fixedEphemeralForTesting: options.fixed ? sequence(32, 151) : undefined,
  });
  const devicePayload = encodePairingDevicePayload({ deviceName: 'demo-phone-1', signPubSpki: 'AAAA' });
  const m1 = initiator.writeMessage();
  responder.readMessage(m1);
  const m2 = responder.writeMessage(utf8('gateway-hello'));
  const p2 = initiator.readMessage(m2);
  const m3 = initiator.writeMessage(devicePayload);
  const p3 = responder.readMessage(m3);
  return { initiator, responder, initiatorStatic, responderStatic, m1, m2, m3, p2, p3, devicePayload };
}

function runIK(options: {
  initiatorPrologue: Uint8Array;
  responderPrologue: Uint8Array;
  responderStaticForInitiator?: Uint8Array;
}) {
  const phone = generateKeyPair();
  const gateway = generateKeyPair();
  const initiator = new NoiseHandshake({
    pattern: 'IK',
    initiator: true,
    prologue: options.initiatorPrologue,
    staticKeyPair: phone,
    remoteStatic: options.responderStaticForInitiator ?? gateway.publicKey,
  });
  const responder = new NoiseHandshake({
    pattern: 'IK',
    initiator: false,
    prologue: options.responderPrologue,
    staticKeyPair: gateway,
  });
  return { phone, gateway, initiator, responder };
}

function roundTrip(a: CcpTransport, b: CcpTransport, text: string): string {
  return fromUtf8(b.decrypt(a.encrypt(utf8(text))));
}

describe('Noise XXpsk3 (pairing, phone = initiator, psk position 3)', () => {
  it('uses the protocol name hashed into h (name longer than 32 bytes)', () => {
    expect(utf8(PROTOCOL_XXPSK3).length).toBeGreaterThan(32);
    expect(utf8(PROTOCOL_IK).length).toBe(32);
  });

  it('completes with equal handshake hashes and learns both static keys', () => {
    const run = runXX({});
    expect(run.initiator.isComplete).toBe(true);
    expect(run.responder.isComplete).toBe(true);
    expect(toHex(run.initiator.handshakeHash)).toBe(toHex(run.responder.handshakeHash));
    expect(toHex(run.initiator.remoteStaticKey as Uint8Array)).toBe(toHex(run.responderStatic.publicKey));
    expect(toHex(run.responder.remoteStaticKey as Uint8Array)).toBe(toHex(run.initiatorStatic.publicKey));
    expect(fromUtf8(run.p2)).toBe('gateway-hello');
    expect(JSON.parse(fromUtf8(run.p3))).toEqual({ deviceName: 'demo-phone-1', signPubSpki: 'AAAA' });
    // e | e, ee, s, es | s, se, psk —— 消息长度符合模式（含 16 B 标签）。
    expect(run.m1.length).toBe(32 + 16);
    expect(run.m2.length).toBe(32 + 48 + 'gateway-hello'.length + 16);
    expect(run.m3.length).toBe(48 + run.devicePayload.length + 16);
  });

  it('derives working transport keys in both directions', () => {
    const run = runXX({});
    const phone = run.initiator.intoTransport();
    const gateway = run.responder.intoTransport();
    expect(roundTrip(phone, gateway, '{"jsonrpc":"2.0"}')).toBe('{"jsonrpc":"2.0"}');
    expect(roundTrip(gateway, phone, 'pong')).toBe('pong');
    expect(toHex(phone.handshakeHash)).toBe(toHex(gateway.handshakeHash));
  });

  it('is deterministic with injected ephemeral keys (golden-transcript replay hook)', () => {
    const a = runXX({ fixed: true });
    const b = runXX({ fixed: true });
    expect(toHex(a.m1)).toBe(toHex(b.m1));
    expect(toHex(a.m2)).toBe(toHex(b.m2));
    expect(toHex(a.m3)).toBe(toHex(b.m3));
    expect(toHex(a.initiator.handshakeHash)).toBe(toHex(b.initiator.handshakeHash));
  });

  it('fails when the psk differs', () => {
    expect(() => runXX({ responderPsk: filled(32, 0x43) })).toThrow(NoiseError);
  });

  it('fails when the prologue differs', () => {
    expect(() => runXX({ responderPrologue: utf8('kordox-pair/other') })).toThrow(NoiseError);
  });

  it('rejects psk of the wrong size and out-of-turn messages', () => {
    expect(() =>
      createPairingInitiator({ prologue: utf8('x'), psk: filled(31, 1), staticKeyPair: generateKeyPair() }),
    ).toThrow(NoiseError);
    const hs = createPairingInitiator({ prologue: utf8('x'), psk: filled(32, 1), staticKeyPair: generateKeyPair() });
    expect(() => hs.readMessage(new Uint8Array(48))).toThrow(NoiseError);
    hs.writeMessage();
    expect(() => hs.writeMessage()).toThrow(NoiseError);
  });

  it('wipes the ephemeral private key and the psk as soon as the handshake fails', () => {
    interface Secrets {
      readonly e: { readonly privateKey: Uint8Array } | null;
      readonly psk: Uint8Array | null;
    }
    const zeroed = (bytes: Uint8Array | null | undefined): boolean =>
      bytes !== null && bytes !== undefined && bytes.length === 32 && bytes.every((byte) => byte === 0);

    // readMessage 失败分支：对端临时公钥全零（X25519 拒绝全零共享密钥）。
    const reader = createPairingInitiator({ prologue: utf8('x'), psk: filled(32, 0x42), staticKeyPair: generateKeyPair() });
    reader.writeMessage();
    const readerSecrets = reader as unknown as Secrets;
    expect(zeroed(readerSecrets.e?.privateKey)).toBe(false);
    expect(zeroed(readerSecrets.psk)).toBe(false);
    expect(() => reader.readMessage(new Uint8Array(96))).toThrow(NoiseError);
    expect(zeroed(readerSecrets.e?.privateKey)).toBe(true);
    expect(zeroed(readerSecrets.psk)).toBe(true);
    expect(() => reader.readMessage(new Uint8Array(96))).toThrow('handshake already failed');

    // writeMessage 失败分支：握手消息超过 65,535 B。
    const writer = createPairingInitiator({ prologue: utf8('x'), psk: filled(32, 0x42), staticKeyPair: generateKeyPair() });
    expect(() => writer.writeMessage(new Uint8Array(70_000))).toThrow('handshake message too large');
    const writerSecrets = writer as unknown as Secrets;
    expect(zeroed(writerSecrets.e?.privateKey)).toBe(true);
    expect(zeroed(writerSecrets.psk)).toBe(true);
    expect(() => writer.writeMessage()).toThrow('handshake already failed');
  });

  it('rejects a pairing device name longer than 64 bytes', () => {
    expect(() => encodePairingDevicePayload({ deviceName: 'x'.repeat(65), signPubSpki: 'A' })).toThrow(NoiseError);
    expect(() => encodePairingDevicePayload({ deviceName: '手'.repeat(22), signPubSpki: 'A' })).toThrow(NoiseError);
  });
});

describe('IK prologue (role-absolute fingerprint order, UTF-8 byte length)', () => {
  const phoneFp = sequence(32, 0x10);
  const gatewayFp = sequence(32, 0x80);

  it('encodes label ‖ 0x1f ‖ u16_be(byteLen) ‖ deviceId ‖ pathTag ‖ fpInitiator ‖ fpResponder', () => {
    const prologue = encodeIkPrologue({
      deviceId: 'demo-phone-1',
      pathTag: PATH_TAG.lan,
      dtlsFpInitiator: phoneFp,
      dtlsFpResponder: gatewayFp,
    });
    const expected = [
      toHex(utf8('kordox-ccp/1')),
      '1f',
      '000c',
      toHex(utf8('demo-phone-1')),
      '01',
      toHex(phoneFp),
      toHex(gatewayFp),
    ].join('');
    expect(toHex(prologue)).toBe(expected);
  });

  it('counts UTF-8 bytes rather than characters or UTF-16 code units', () => {
    const deviceId = 'demo-手机-😀';
    const prologue = encodeIkPrologue({
      deviceId,
      pathTag: PATH_TAG.relay,
      dtlsFpInitiator: ZERO_FINGERPRINT,
      dtlsFpResponder: ZERO_FINGERPRINT,
    });
    const byteLength = utf8(deviceId).length;
    expect(byteLength).toBe(5 + 6 + 1 + 4);
    expect(deviceId.length).not.toBe(byteLength);
    expect((prologue[13] << 8) | prologue[14]).toBe(byteLength);
    expect(prologue.length).toBe(12 + 1 + 2 + byteLength + 1 + 64);
  });

  it.each([
    ['webrtc (distinct non-zero fingerprints)', 'demo-phone-1', PATH_TAG.lan, phoneFp, gatewayFp],
    ['tailnet / relay (zero fingerprints)', 'demo-phone-2', PATH_TAG.tailnet, ZERO_FINGERPRINT, ZERO_FINGERPRINT],
    ['multi-byte device id', 'demo-手机-3', PATH_TAG.relay, phoneFp, gatewayFp],
  ] as const)('initiator and responder views encode identically: %s', (_name, deviceId, pathTag, fpI, fpR) => {
    const fromInitiator = encodeIkPrologueFromView('initiator', {
      deviceId,
      pathTag,
      localFingerprint: fpI,
      remoteFingerprint: fpR,
    });
    const fromResponder = encodeIkPrologueFromView('responder', {
      deviceId,
      pathTag,
      localFingerprint: fpR,
      remoteFingerprint: fpI,
    });
    expect(toHex(fromInitiator)).toBe(toHex(fromResponder));
    expect(toHex(fromInitiator)).toBe(
      toHex(encodeIkPrologue({ deviceId, pathTag, dtlsFpInitiator: fpI, dtlsFpResponder: fpR })),
    );
  });

  it('rejects empty or oversized device ids, bad path tags and fingerprint sizes', () => {
    const base = { pathTag: PATH_TAG.lan, dtlsFpInitiator: phoneFp, dtlsFpResponder: gatewayFp } as const;
    expect(() => encodeIkPrologue({ ...base, deviceId: '' })).toThrow(NoiseError);
    expect(() => encodeIkPrologue({ ...base, deviceId: 'x'.repeat(65_536) })).toThrow(NoiseError);
    expect(encodeIkPrologue({ ...base, deviceId: 'x'.repeat(65_535) }).length).toBe(12 + 3 + 65_535 + 65);
    expect(() => encodeIkPrologue({ ...base, deviceId: 'a', pathTag: 4 as 1 })).toThrow(NoiseError);
    expect(() => encodeIkPrologue({ ...base, deviceId: 'a', dtlsFpInitiator: new Uint8Array(31) })).toThrow(
      NoiseError,
    );
  });
});

describe('Noise IK (session, phone = initiator)', () => {
  const prologueInput = {
    deviceId: 'demo-phone-1',
    pathTag: PATH_TAG.lan,
    dtlsFpInitiator: sequence(32, 0x10),
    dtlsFpResponder: sequence(32, 0x80),
  } as const;

  it('completes and carries exactly {deviceId, afterSeq, clientNonce} in message 1', () => {
    const prologue = encodeIkPrologue(prologueInput);
    const { phone, initiator, responder } = runIK({ initiatorPrologue: prologue, responderPrologue: prologue });
    const payload = encodeIkInitPayload({ deviceId: 'demo-phone-1', afterSeq: 42, clientNonce: 'bm9uY2U' });
    const p1 = responder.readMessage(initiator.writeMessage(payload));
    // JCS 键序（与网关 serde 输出、noise-ik.json 载荷逐字节一致）。
    expect(Object.keys(JSON.parse(fromUtf8(p1)))).toEqual(['afterSeq', 'clientNonce', 'deviceId']);
    expect(toHex(responder.remoteStaticKey as Uint8Array)).toBe(toHex(phone.publicKey));
    initiator.readMessage(responder.writeMessage());
    expect(toHex(initiator.handshakeHash)).toBe(toHex(responder.handshakeHash));
    const a = initiator.intoTransport();
    const b = responder.intoTransport();
    expect(roundTrip(a, b, 'hello')).toBe('hello');
    expect(sessionIdFromHandshake(a.handshakeHash)).toHaveLength(16);
  });

  it('fails when the two sides swap fingerprint order (node-relative encoding bug)', () => {
    const good = encodeIkPrologue(prologueInput);
    const swapped = encodeIkPrologue({
      ...prologueInput,
      dtlsFpInitiator: prologueInput.dtlsFpResponder,
      dtlsFpResponder: prologueInput.dtlsFpInitiator,
    });
    const { initiator, responder } = runIK({ initiatorPrologue: good, responderPrologue: swapped });
    expect(() => responder.readMessage(initiator.writeMessage())).toThrow(NoiseError);
  });

  it('fails against the wrong gateway static key', () => {
    const prologue = encodeIkPrologue(prologueInput);
    const { initiator, responder } = runIK({
      initiatorPrologue: prologue,
      responderPrologue: prologue,
      responderStaticForInitiator: generateKeyPair().publicKey,
    });
    expect(() => responder.readMessage(initiator.writeMessage())).toThrow(NoiseError);
  });

  it('requires the gateway static key and a valid afterSeq', () => {
    expect(
      () =>
        new NoiseHandshake({
          pattern: 'IK',
          initiator: true,
          prologue: new Uint8Array(0),
          staticKeyPair: generateKeyPair(),
        }),
    ).toThrow(NoiseError);
    expect(() => encodeIkInitPayload({ deviceId: 'a', afterSeq: -1, clientNonce: '' })).toThrow(NoiseError);
    expect(() => encodeIkInitPayload({ deviceId: 'a', afterSeq: 2 ** 53, clientNonce: '' })).toThrow(NoiseError);
    const hs = createSessionInitiator({
      prologue: prologueInput,
      staticKeyPair: generateKeyPair(),
      gatewayStatic: generateKeyPair().publicKey,
    });
    expect(hs.isMyTurn).toBe(true);
  });
});

describe('CCP transport', () => {
  function pair(rekeyInterval?: number): { phone: CcpTransport; gateway: CcpTransport } {
    const run = runXX({});
    return {
      phone: run.initiator.intoTransport({ rekeyInterval }),
      gateway: run.responder.intoTransport({ rekeyInterval }),
    };
  }

  it('uses monotonic nonces and rejects replay or tampering', () => {
    const { phone, gateway } = pair();
    const c0 = phone.encrypt(utf8('a'));
    const c1 = phone.encrypt(utf8('a'));
    expect(toHex(c0)).not.toBe(toHex(c1));
    expect(phone.sendNonce).toBe(2);
    expect(fromUtf8(gateway.decrypt(c0))).toBe('a');
    expect(() => gateway.decrypt(c0)).toThrow(NoiseError);
    const tampered = c1.slice();
    tampered[0] ^= 1;
    expect(() => gateway.decrypt(tampered)).toThrow(NoiseError);
    expect(fromUtf8(gateway.decrypt(c1))).toBe('a');
    expect(gateway.receiveNonce).toBe(2);
  });

  it('caps plaintext at 65,517 bytes so a transport frame stays within 65,535 bytes', () => {
    const { phone } = pair();
    const max = phone.encrypt(new Uint8Array(CCP_MAX_PLAINTEXT));
    expect(encodeFrame('noise_transport', max).length).toBe(65_535);
    expect(() => phone.encrypt(new Uint8Array(CCP_MAX_PLAINTEXT + 1))).toThrow(NoiseError);
  });

  it('signals rekey after 2^20 messages in total (both directions, like arr-ccp) and rekeys compatibly', () => {
    expect(REKEY_INTERVAL).toBe(1_048_576);
    const { phone, gateway } = pair(3);
    for (let i = 0; i < 3; i += 1) gateway.decrypt(phone.encrypt(utf8(String(i))));
    expect(phone.needsRekey()).toBe(true);
    expect(gateway.needsRekey()).toBe(true);
    phone.rekeyOutgoing();
    gateway.rekeyIncoming();
    expect(phone.needsRekey()).toBe(false);
    expect(phone.sendNonce).toBe(3);
    expect(roundTrip(phone, gateway, 'after-rekey')).toBe('after-rekey');
    phone.rekeyOutgoing();
    expect(() => gateway.decrypt(phone.encrypt(utf8('desync')))).toThrow(NoiseError);
  });
});

describe('HKDF / SAS / roleProof', () => {
  it('matches RFC 5869 test case 3 (zero-length salt and info)', () => {
    const okm = hkdfSha256(filled(22, 0x0b), new Uint8Array(0), 42);
    expect(toHex(okm)).toBe(
      '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8',
    );
  });

  it('derives session id and mailbox key with distinct labels', () => {
    const h = sequence(32, 1);
    expect(toHex(sessionIdFromHandshake(h))).toBe(toHex(hkdfSha256(h, 'kordox-session-v1', 16)));
    expect(toHex(mailboxAuthKey(h))).toBe(toHex(hkdfSha256(h, 'kordox-relay-mailbox-v1', 32)));
    expect(toHex(mailboxAuthKey(h)).slice(0, 32)).not.toBe(toHex(sessionIdFromHandshake(h)));
    expect(() => sessionIdFromHandshake(new Uint8Array(31))).toThrow();
  });

  it('formats SAS as six zero-padded digits, including leading zeros', () => {
    let h = sha256(utf8('sas-0'));
    let i = 0;
    while (sasNumber(h) >= 100_000) {
      i += 1;
      h = sha256(utf8(`sas-${i}`));
    }
    const code = sasCode(h);
    expect(code).toMatch(/^0\d{5}$/);
    expect(Number(code)).toBe(sasNumber(h));
    expect(formatSas('012345')).toBe('012 345');
    expect(() => formatSas('12345')).toThrow();
  });

  it('builds relay query parameters with a 43-character unpadded proof', () => {
    const key = sequence(32, 7);
    const query = roleProofQuery(key, 'dev', 29_500_000 * 60_000 + 59_999);
    expect(query.minute).toBe('29500000');
    expect(query.proof).toHaveLength(43);
    expect(toHex(fromBase64Url(query.proof, 32))).toBe(toHex(roleProof(key, 'dev', 29_500_000)));
    expect(() => roleProof(key, 'gw ' as 'gw', 1)).toThrow();
    expect(() => roleProof(new Uint8Array(16), 'gw', 1)).toThrow();
  });

  it('parses mailbox ids strictly (22 chars, no padding)', () => {
    expect(parseMailboxId('AAAAAAAAAAAAAAAAAAAAAA')).toHaveLength(16);
    expect(() => parseMailboxId('AAAAAAAAAAAAAAAAAAAAAA==')).toThrow();
    expect(() => parseMailboxId('AAAAAAAAAAAAAAAAAAAA+A')).toThrow();
  });
});

describe('strict encodings', () => {
  it('round-trips base64url and rejects padding, standard alphabet and non-canonical tails', () => {
    for (let length = 0; length < 40; length += 1) {
      const bytes = sequence(length, length * 7);
      expect(toHex(fromBase64Url(toBase64Url(bytes)))).toBe(toHex(bytes));
      expect(toBase64Url(bytes)).not.toContain('=');
    }
    expect(() => fromBase64Url('AA==')).toThrow(EncodingError);
    expect(() => fromBase64Url('A+')).toThrow(EncodingError);
    expect(() => fromBase64Url('AB')).toThrow(EncodingError);
    expect(() => fromBase64Url('A')).toThrow(EncodingError);
    expect(() => fromBase64Url('AAAA', 2)).toThrow(EncodingError);
  });

  it('encodes u64 big-endian within the safe range', () => {
    expect(toHex(u64be(29_500_000))).toBe('0000000001c22260');
    expect(toHex(u64be(2 ** 53 - 1))).toBe('001fffffffffffff');
    expect(() => u64be(2 ** 53)).toThrow(EncodingError);
    expect(() => fromHex('abc')).toThrow(EncodingError);
  });
});

describe('KeyStore (IndexedDB + non-extractable WebCrypto keys)', () => {
  async function openStore(): Promise<{ store: KeyStore; factory: IDBFactory }> {
    const factory = new FakeIDBFactory() as unknown as IDBFactory;
    return { store: await KeyStore.open({ indexedDB: factory }), factory };
  }

  async function rawRecord(factory: IDBFactory, id: string): Promise<unknown> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open('kordox-companion-keys', 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const value = await new Promise<unknown>((resolve, reject) => {
      const req = db.transaction('keys', 'readonly').objectStore('keys').get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return value;
  }

  it('creates a non-extractable P-256 signing key and signs IEEE-P1363 r‖s', async () => {
    const { store, factory } = await openStore();
    const key = await store.getOrCreateSigningKey();
    expect(key.spki).toHaveLength(91);
    expect(isP256Spki(key.spki)).toBe(true);
    const record = (await rawRecord(factory, 'device-signing')) as { privateKey: CryptoKey };
    expect(record.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', record.privateKey)).rejects.toThrow();

    const message = utf8('kordox.ccp.req.v1\x1f{}');
    const signature = await store.sign(message);
    expect(signature).toHaveLength(64);
    const publicKey = await crypto.subtle.importKey(
      'spki',
      key.spki.slice().buffer as ArrayBuffer,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      signature.slice().buffer as ArrayBuffer,
      message.slice().buffer as ArrayBuffer,
    );
    expect(ok).toBe(true);
    store.close();
  });

  it('persists the signing key across reopen', async () => {
    const { store, factory } = await openStore();
    const first = await store.getOrCreateSigningKey();
    store.close();
    const reopened = await KeyStore.open({ indexedDB: factory });
    const second = await reopened.getOrCreateSigningKey();
    expect(toHex(second.spki)).toBe(toHex(first.spki));
    reopened.close();
  });

  it('wraps the Noise static key under a non-extractable AES-GCM KEK and round-trips it', async () => {
    const { store, factory } = await openStore();
    const secretKey = sequence(32, 9);
    await store.storeNoiseStatic(secretKey);
    const stored = (await rawRecord(factory, 'noise-static')) as { ciphertext: ArrayBuffer; iv: ArrayBuffer };
    expect(new Uint8Array(stored.iv)).toHaveLength(12);
    expect(toHex(new Uint8Array(stored.ciphertext))).not.toContain(toHex(secretKey));
    const kek = (await rawRecord(factory, 'noise-kek')) as CryptoKey;
    expect(kek.extractable).toBe(false);
    const loaded = await store.loadNoiseStatic();
    expect(toHex(loaded as Uint8Array)).toBe(toHex(secretKey));
    await expect(store.storeNoiseStatic(new Uint8Array(31))).rejects.toThrow();
    store.close();
  });

  it('wipes every record', async () => {
    const { store } = await openStore();
    await store.getOrCreateSigningKey();
    await store.storeNoiseStatic(sequence(32, 3));
    expect(await store.recordIds()).toEqual(['device-signing', 'noise-kek', 'noise-static']);
    await store.wipe();
    expect(await store.recordIds()).toEqual([]);
    await expect(store.sign(utf8('x'))).rejects.toThrow();
    expect(await store.loadNoiseStatic()).toBeNull();
    store.close();
  });
});

describe('WebAuthn option construction and local checks', () => {
  async function p256Spki(): Promise<Uint8Array> {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    return new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  }

  function credentialsReturning(response: object, rawId = Uint8Array.of(1, 2, 3, 4)) {
    const calls: { create: CredentialCreationOptions[]; get: CredentialRequestOptions[] } = { create: [], get: [] };
    const credential = { rawId: rawId.slice().buffer, response } as unknown as Credential;
    const api: CredentialsApi = {
      create: async (options) => {
        calls.create.push(options);
        return credential;
      },
      get: async (options) => {
        calls.get.push(options);
        return credential;
      },
    };
    return { api, calls };
  }

  const registration = {
    rpId: 'pwa-preview.example.com',
    rpName: 'Kordox',
    userId: sequence(16, 1),
    userName: 'demo-phone-1',
    userDisplayName: 'demo-phone-1',
    challenge: sequence(32, 2),
  };

  it('requests ES256 only with required user verification', () => {
    const options = buildRegistrationOptions(registration);
    expect(options.pubKeyCredParams).toEqual([{ type: 'public-key', alg: COSE_ALG_ES256 }]);
    expect(options.authenticatorSelection).toEqual({ userVerification: 'required', residentKey: 'preferred' });
    expect(options.rp).toEqual({ id: 'pwa-preview.example.com', name: 'Kordox' });
  });

  it('returns device.webauthn_register fields for an ES256 P-256 credential', async () => {
    const spki = await p256Spki();
    const { api } = credentialsReturning({
      getPublicKey: () => spki.slice().buffer,
      getPublicKeyAlgorithm: () => -7,
      getTransports: () => ['internal', 'hybrid'],
    });
    const result = await registerPasskey(api, registration);
    expect(result).toEqual({
      credId: toBase64Url(Uint8Array.of(1, 2, 3, 4)),
      publicKeySpki: toBase64Url(spki),
      alg: -7,
      transports: ['hybrid', 'internal'],
    });
  });

  it('rejects alg ≠ -7 locally with WEBAUTHN_ALG_UNSUPPORTED', async () => {
    const spki = await p256Spki();
    const { api } = credentialsReturning({
      getPublicKey: () => spki.slice().buffer,
      getPublicKeyAlgorithm: () => -257,
    });
    await expect(registerPasskey(api, registration)).rejects.toMatchObject({ code: 'WEBAUTHN_ALG_UNSUPPORTED' });
  });

  it.each([
    ['90 bytes', (s: Uint8Array) => s.slice(0, 90)],
    ['92 bytes', (s: Uint8Array) => Uint8Array.from([...s, 0])],
    ['compressed point marker', (s: Uint8Array) => Uint8Array.from(s, (b, i) => (i === 26 ? 0x02 : b))],
  ])('rejects a non-P-256 SPKI (%s)', async (_name, mutate) => {
    const spki = mutate(await p256Spki());
    expect(isP256Spki(spki)).toBe(false);
    const { api } = credentialsReturning({
      getPublicKey: () => spki.slice().buffer,
      getPublicKeyAlgorithm: () => -7,
    });
    await expect(registerPasskey(api, registration)).rejects.toBeInstanceOf(WebAuthnError);
  });

  it('builds assertions with a 32-byte challenge and maps the response to the wire type', async () => {
    expect(() =>
      buildAssertionOptions({ rpId: 'pwa-preview.example.com', challenge: new Uint8Array(31), credId: 'AQID' }),
    ).toThrow(WebAuthnError);
    const nonce = toBase64Url(sequence(32, 5));
    const { api, calls } = credentialsReturning({
      authenticatorData: sequence(37, 0).buffer,
      clientDataJSON: utf8('{"type":"webauthn.get"}').slice().buffer,
      signature: sequence(70, 3).buffer,
    });
    const challenge = webauthnChallenge({
      method: 'merge.apply',
      action: 'SandboxMerge',
      tier: 't2',
      confirmDigest: 'a'.repeat(64),
      paramsDigest: 'b'.repeat(64),
      nonce,
      deviceId: 'demo-phone-1',
      sessionId: '00112233445566778899aabbccddeeff',
      requestId: 'req-1',
    });
    expect(challenge).toHaveLength(32);
    const assertion = await assertPasskey(api, {
      rpId: 'pwa-preview.example.com',
      challenge,
      credId: toBase64Url(Uint8Array.of(1, 2, 3, 4)),
      nonce,
    });
    expect(assertion).toEqual({
      credId: toBase64Url(Uint8Array.of(1, 2, 3, 4)),
      nonce,
      authenticatorData: toBase64Url(sequence(37, 0)),
      clientDataJSON: toBase64Url(utf8('{"type":"webauthn.get"}')),
      signature: toBase64Url(sequence(70, 3)),
    });
    const options = calls.get[0].publicKey as PublicKeyCredentialRequestOptions;
    expect(options.userVerification).toBe('required');
    expect(toHex(new Uint8Array(options.challenge as ArrayBuffer))).toBe(toHex(challenge));
    await expect(assertPasskey(api, { rpId: 'x', challenge, credId: 'AQID', nonce: 'short' })).rejects.toThrow();
  });
});

describe('ccp/digest', () => {
  const base = {
    method: 'decision.resolve',
    params: { runId: 'r1', choice: 'approve', auth: { requestId: 'x', ts: 1, sig: 'y' } },
    requestId: 'req-1',
    sessionIdHex: '00112233445566778899aabbccddeeff',
    deviceId: 'demo-phone-1',
    ts: 1_765_250_000_000,
  };

  it('builds the domain-separated JCS request message without auth', () => {
    const text = fromUtf8(requestMessage(base));
    expect(text).toBe(
      'kordox.ccp.req.v1\x1f{"did":"demo-phone-1","m":"decision.resolve","p":{"choice":"approve","runId":"r1"},' +
        '"rid":"req-1","sid":"00112233445566778899aabbccddeeff","ts":1765250000000}',
    );
  });

  it('validates session id, request id and ts', () => {
    expect(() => requestMessage({ ...base, sessionIdHex: '0011' })).toThrow();
    expect(() => requestMessage({ ...base, sessionIdHex: base.sessionIdHex.toUpperCase() })).toThrow();
    expect(() => requestMessage({ ...base, requestId: '' })).toThrow();
    expect(() => requestMessage({ ...base, requestId: 'x'.repeat(129) })).toThrow();
    expect(() => requestMessage({ ...base, ts: 2 ** 53 })).toThrow();
  });

  it('binds every challenge component', () => {
    const input = {
      method: 'merge.apply',
      action: 'SandboxMerge',
      tier: 't2',
      confirmDigest: 'a'.repeat(64),
      paramsDigest: 'b'.repeat(64),
      nonce: 'n',
      deviceId: 'd',
      sessionId: 's',
      requestId: 'r',
    } as const;
    const reference = toHex(webauthnChallenge(input));
    for (const field of Object.keys(input) as (keyof typeof input)[]) {
      const changed = { ...input, [field]: field === 'tier' ? 't3' : `${input[field]}x` };
      expect(toHex(webauthnChallenge(changed)), field).not.toBe(reference);
    }
  });
});
