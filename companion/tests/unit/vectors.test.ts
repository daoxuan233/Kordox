// @vitest-environment node
// Rust↔TS 黄金向量全量互证：crates/arr-ccp/vectors/ 下 8 份 JSON 与 docs/V1.2/m2/vectors/frame-v1.json。
// - 向量一律在运行期以 node:fs 读取（不经 import），断言逐字节相等，零 skip / todo / only；
// - Noise 三份向量在 TS 双端（发起方与响应方各自固定临时私钥）上重放：每条握手 / 传输密文、握手哈希、
//   派生值（session_id、mailbox_auth、SAS）与 rekey 后密文全部对拍，并抽查篡改密文必被拒绝；
// - request-sig：消息由 ccp/digest.ts 重建，签名以 WebCrypto 与 @noble/curves 两套实现分别验签；
// - webauthn：以 TS 参考校验器按 crates/arr-ccp/src/webauthn.rs 的协议顺序复核每个失败原因，
//   并经 crypto/webauthn.ts 的 parseAssertion 回编为线类型字段；
// - jcs / frame-v1 / sas / challenge：规范化、帧编解码、role_proof、SAS 与 WebAuthn challenge 逐值对拍。

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { p256 } from '@noble/curves/nist';
import { sha256 } from '@noble/hashes/sha2';
import { describe, expect, it } from 'vitest';
import {
  concatBytes,
  equalBytes,
  fromBase64Url,
  fromHex,
  fromUtf8,
  toArrayBuffer,
  toBase64Url,
  toHex,
  utf8,
} from '../../src/crypto/bytes';
import { canonicalize, canonicalizeText } from '../../src/crypto/jcs';
import { mailboxAuthKey, roleProof, sessionIdFromHandshake, type RelayRole } from '../../src/crypto/kdf';
import {
  encodeIkInitPayload,
  encodeIkPrologue,
  encodeIkPrologueFromView,
  encodePairingDevicePayload,
  keyPairFromPrivate,
  NoiseError,
  NoiseHandshake,
  PROTOCOL_IK,
  PROTOCOL_XXPSK3,
  type CcpTransport,
  type HandshakePattern,
  type PathTag,
} from '../../src/crypto/noise';
import { sasCode } from '../../src/crypto/sas';
import { isP256Spki, P256_SPKI_PREFIX, parseAssertion } from '../../src/crypto/webauthn';
import {
  abbreviate,
  challengeAction,
  compareUtf8,
  CONFIRM_GATE_DOMAIN,
  confirmGateDigest,
  confirmGateDigestOf,
  DigestError,
  NORMALIZABLE_METHODS,
  normalize,
  PARAMS_DOMAIN,
  paramsDigest,
  parseWireSafeInteger,
  PATHS_DOMAIN,
  pathsDigest,
  REQUEST_DOMAIN,
  requestMessage,
  restoreAbbreviated,
  webauthnChallenge,
  type WebAuthnChallengeInput,
} from '../../src/ccp/digest';
import { CCP_METHODS, findUnsafeInteger } from '../../src/ccp/client';
import {
  decodeFrame,
  encodeFrame,
  FRAME_KIND,
  FrameError,
  type FrameErrorCode,
  type FrameKind,
} from '../../src/ccp/frame';

const REPO_ROOT = new URL('../../../', import.meta.url);
const CCP_VECTOR_DIR = 'crates/arr-ccp/vectors/';

function readVector<T>(relativePath: string): T {
  return JSON.parse(readFileSync(fileURLToPath(new URL(relativePath, REPO_ROOT)), 'utf8')) as T;
}

/** 本文件对拍的全部 CCP 向量文件；目录中出现未登记的 .json 即失败，防止新向量静默漏测。 */
const CCP_VECTOR_FILES = [
  'challenge.json',
  'frame-v1.json',
  'jcs.json',
  'noise-ik.json',
  'noise-upstream.json',
  'noise-xxpsk3.json',
  'request-sig.json',
  'sas.json',
  'webauthn.json',
] as const;

// ── 向量形状 ─────────────────────────────────────────────────────────────────────────

interface NoiseMessage {
  readonly payload: string;
  readonly ciphertext: string;
}

interface NoiseVector {
  readonly protocol_name: string;
  readonly init_prologue: string;
  readonly resp_prologue?: string;
  readonly init_psks?: readonly string[];
  readonly resp_psks?: readonly string[];
  readonly init_static: string;
  readonly init_ephemeral: string;
  readonly init_remote_static?: string;
  readonly resp_static: string;
  readonly resp_ephemeral: string;
  readonly handshake_hash: string;
  readonly messages: readonly NoiseMessage[];
}

interface XxPsk3Vector extends NoiseVector {
  readonly mailbox_auth_hex: string;
  readonly sas_code: string;
}

interface PrologueCase {
  readonly device_id: string;
  readonly dtls_fp_initiator_hex: string;
  readonly dtls_fp_responder_hex: string;
  readonly path_tag: number;
  readonly prologue_hex?: string;
}

interface IkVector extends NoiseVector {
  readonly prologue: PrologueCase;
  readonly prologue_hex: string;
  readonly prologue_cases: readonly (PrologueCase & { readonly prologue_hex: string })[];
  readonly rekey_before_transport_index: number;
  readonly session_id_hex: string;
  readonly transport_messages: readonly NoiseMessage[];
}

interface SasCase {
  readonly handshake_hash_hex: string;
  readonly sas_code: string;
}

interface RequestSigCase {
  readonly name: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly request_id: string;
  readonly session_id_hex: string;
  readonly device_id: string;
  readonly ts: number;
  readonly message_hex: string;
  readonly sig_b64url: string;
  readonly spki_b64url: string;
  readonly valid: boolean;
}

type WebAuthnOutcome =
  | 'ok'
  | 'ClientData'
  | 'Type'
  | 'Origin'
  | 'CrossOrigin'
  | 'Challenge'
  | 'AuthenticatorData'
  | 'RpIdHash'
  | 'UserPresence'
  | 'UserVerification'
  | 'CredentialId'
  | 'Signature';

interface WebAuthnCase {
  readonly name: string;
  readonly allowed_origins: readonly string[];
  readonly rp_id: string;
  readonly expected_challenge_hex: string;
  readonly credential_id_b64url: string;
  readonly presented_id_b64url: string;
  readonly credential_spki: string;
  readonly authenticator_data_b64url: string;
  readonly client_data_json_b64url: string;
  readonly signature_b64url: string;
  readonly expect: WebAuthnOutcome;
}

interface ChallengeVector {
  readonly challenge_hex: string;
  readonly input: WebAuthnChallengeInput;
}

interface JcsCase {
  readonly name: string;
  readonly input?: unknown;
  readonly input_text?: string;
  readonly canonical: string;
  readonly encoded?: string;
  readonly sha256_hex?: string;
}

interface FrameCase {
  readonly name: string;
  readonly hex?: string;
  readonly prefix_hex?: string;
  readonly fill_hex?: string;
  readonly len?: number;
  readonly valid: boolean;
  readonly kind?: FrameKind;
  readonly error?: FrameErrorCode;
}

interface RoleProofCase {
  readonly name: string;
  readonly h_pair_hex: string;
  readonly mailbox_auth_hex: string;
  readonly role: RelayRole;
  readonly minute: number;
  readonly role_proof_hex: string;
}

interface FrameVectors {
  readonly schema: string;
  readonly frames: readonly FrameCase[];
  readonly role_proof: readonly RoleProofCase[];
}

const upstream = readVector<{ vectors: NoiseVector[] }>(`${CCP_VECTOR_DIR}noise-upstream.json`);
const xxpsk3 = readVector<XxPsk3Vector>(`${CCP_VECTOR_DIR}noise-xxpsk3.json`);
const ik = readVector<IkVector>(`${CCP_VECTOR_DIR}noise-ik.json`);
const sasCases = readVector<SasCase[]>(`${CCP_VECTOR_DIR}sas.json`);
const requestSigCases = readVector<RequestSigCase[]>(`${CCP_VECTOR_DIR}request-sig.json`);
const webauthnCases = readVector<WebAuthnCase[]>(`${CCP_VECTOR_DIR}webauthn.json`);
const challenge = readVector<ChallengeVector>(`${CCP_VECTOR_DIR}challenge.json`);
const jcsCases = readVector<JcsCase[]>(`${CCP_VECTOR_DIR}jcs.json`);
const frameVectors = readVector<FrameVectors>(`${CCP_VECTOR_DIR}frame-v1.json`);

// ── Noise 重放 ───────────────────────────────────────────────────────────────────────

function patternOf(protocolName: string): HandshakePattern {
  if (protocolName === PROTOCOL_XXPSK3) return 'XXpsk3';
  if (protocolName === PROTOCOL_IK) return 'IK';
  throw new Error(`unsupported Noise protocol ${protocolName}`);
}

interface HandshakeReplay {
  readonly initiator: CcpTransport;
  readonly responder: CcpTransport;
  readonly flights: number;
  readonly payloads: readonly Uint8Array[];
}

/** 两端各自固定临时私钥，逐条写 / 读握手消息：密文与对端解出的载荷都必须与向量逐字节一致。 */
function replayHandshake(vector: NoiseVector): HandshakeReplay {
  const pattern = patternOf(vector.protocol_name);
  const initiatorStatic = keyPairFromPrivate(fromHex(vector.init_static));
  const responderStatic = keyPairFromPrivate(fromHex(vector.resp_static));
  if (vector.init_remote_static !== undefined) {
    expect(toHex(responderStatic.publicKey), 'init_remote_static = X25519(resp_static)').toBe(vector.init_remote_static);
  }
  const initiatorPsk = vector.init_psks?.[0];
  const responderPsk = vector.resp_psks?.[0] ?? initiatorPsk;
  const initiator = new NoiseHandshake({
    pattern,
    initiator: true,
    prologue: fromHex(vector.init_prologue),
    staticKeyPair: initiatorStatic,
    remoteStatic: pattern === 'IK' ? responderStatic.publicKey : undefined,
    psk: initiatorPsk === undefined ? undefined : fromHex(initiatorPsk),
    fixedEphemeralForTesting: fromHex(vector.init_ephemeral),
  });
  const responder = new NoiseHandshake({
    pattern,
    initiator: false,
    prologue: fromHex(vector.resp_prologue ?? vector.init_prologue),
    staticKeyPair: responderStatic,
    psk: responderPsk === undefined ? undefined : fromHex(responderPsk),
    fixedEphemeralForTesting: fromHex(vector.resp_ephemeral),
  });

  const flights = pattern === 'IK' ? 2 : 3;
  const payloads: Uint8Array[] = [];
  for (let index = 0; index < flights; index += 1) {
    const message = vector.messages[index];
    const [writer, reader] = index % 2 === 0 ? [initiator, responder] : [responder, initiator];
    expect(writer.isMyTurn, `flight ${index} writer turn`).toBe(true);
    const ciphertext = writer.writeMessage(fromHex(message.payload));
    expect(toHex(ciphertext), `${vector.protocol_name} handshake flight ${index}`).toBe(message.ciphertext);
    const payload = reader.readMessage(ciphertext);
    expect(toHex(payload), `${vector.protocol_name} handshake payload ${index}`).toBe(message.payload);
    payloads.push(payload);
  }
  expect(initiator.isComplete && responder.isComplete).toBe(true);
  expect(toHex(initiator.handshakeHash)).toBe(vector.handshake_hash);
  expect(toHex(responder.handshakeHash)).toBe(vector.handshake_hash);
  expect(toHex(initiator.remoteStaticKey as Uint8Array)).toBe(toHex(responderStatic.publicKey));
  expect(toHex(responder.remoteStaticKey as Uint8Array)).toBe(toHex(initiatorStatic.publicKey));
  return { initiator: initiator.intoTransport(), responder: responder.intoTransport(), flights, payloads };
}

/** 传输态一条消息：发送方加密须等于向量密文，接收方解密须还原载荷。 */
function transportStep(
  sender: CcpTransport,
  receiver: CcpTransport,
  message: NoiseMessage,
  label: string,
): void {
  const ciphertext = sender.encrypt(fromHex(message.payload));
  expect(toHex(ciphertext), label).toBe(message.ciphertext);
  expect(toHex(receiver.decrypt(ciphertext)), `${label} plaintext`).toBe(message.payload);
}

function flipLastBit(hex: string): Uint8Array {
  const bytes = fromHex(hex);
  bytes[bytes.length - 1] ^= 0x01;
  return bytes;
}

function handshakeWith(vector: NoiseVector, overrides: { prologue?: Uint8Array; psk?: Uint8Array }): NoiseHandshake {
  const pattern = patternOf(vector.protocol_name);
  const psk = vector.resp_psks?.[0] ?? vector.init_psks?.[0];
  return new NoiseHandshake({
    pattern,
    initiator: false,
    prologue: overrides.prologue ?? fromHex(vector.resp_prologue ?? vector.init_prologue),
    staticKeyPair: keyPairFromPrivate(fromHex(vector.resp_static)),
    psk: overrides.psk ?? (psk === undefined ? undefined : fromHex(psk)),
    fixedEphemeralForTesting: fromHex(vector.resp_ephemeral),
  });
}

// ── WebAuthn 参考校验器（协议顺序同 crates/arr-ccp/src/webauthn.rs::verify_assertion） ─────────────

interface VerifiedAssertion {
  readonly outcome: WebAuthnOutcome;
  readonly counter?: number;
  readonly flags?: number;
}

function decodeOrNull(text: string): Uint8Array | null {
  try {
    return fromBase64Url(text);
  } catch {
    return null;
  }
}

function verifyAssertionReference(item: WebAuthnCase): VerifiedAssertion {
  const clientBytes = decodeOrNull(item.client_data_json_b64url);
  if (clientBytes === null) return { outcome: 'ClientData' };
  let client: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(fromUtf8(clientBytes));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { outcome: 'ClientData' };
    client = parsed as Record<string, unknown>;
  } catch {
    return { outcome: 'ClientData' };
  }
  if (client.type !== 'webauthn.get') return { outcome: 'Type' };
  if (typeof client.origin !== 'string' || !item.allowed_origins.includes(client.origin)) return { outcome: 'Origin' };
  const crossOrigin = Object.prototype.hasOwnProperty.call(client, 'crossOrigin') ? client.crossOrigin : false;
  if (crossOrigin !== false) return { outcome: 'CrossOrigin' };
  const presentedChallenge = typeof client.challenge === 'string' ? decodeOrNull(client.challenge) : null;
  if (presentedChallenge === null || !equalBytes(presentedChallenge, fromHex(item.expected_challenge_hex))) {
    return { outcome: 'Challenge' };
  }
  const auth = decodeOrNull(item.authenticator_data_b64url);
  if (auth === null || auth.length < 37) return { outcome: 'AuthenticatorData' };
  if (!equalBytes(auth.subarray(0, 32), sha256(utf8(item.rp_id)))) return { outcome: 'RpIdHash' };
  const flags = auth[32];
  if ((flags & 0x01) === 0) return { outcome: 'UserPresence' };
  if ((flags & 0x04) === 0) return { outcome: 'UserVerification' };
  const presentedId = decodeOrNull(item.presented_id_b64url);
  if (presentedId === null || !equalBytes(presentedId, fromBase64Url(item.credential_id_b64url))) {
    return { outcome: 'CredentialId' };
  }
  const signature = decodeOrNull(item.signature_b64url);
  const spki = fromBase64Url(item.credential_spki);
  if (signature === null || !isP256Spki(spki)) return { outcome: 'Signature' };
  const signed = concatBytes(auth, sha256(clientBytes));
  const point = spki.subarray(P256_SPKI_PREFIX.length);
  let ok: boolean;
  try {
    // 与 ring 的 ECDSA_P256_SHA256_ASN1 同口径：非法 DER（如外层标签不是 SEQUENCE）一律视为验签失败。
    ok = p256.verify(signature, signed, point, { prehash: true, lowS: false, format: 'der' });
  } catch {
    ok = false;
  }
  if (!ok) return { outcome: 'Signature' };
  const counter = new DataView(auth.buffer, auth.byteOffset, auth.byteLength).getUint32(33);
  return { outcome: 'ok', counter, flags };
}

async function webCryptoVerify(spki: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'spki',
    toArrayBuffer(spki),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, toArrayBuffer(signature), toArrayBuffer(message));
}

// ── 用例 ─────────────────────────────────────────────────────────────────────────────

describe('vector inventory', () => {
  it('covers every JSON file in crates/arr-ccp/vectors/', () => {
    const files = readdirSync(fileURLToPath(new URL(CCP_VECTOR_DIR, REPO_ROOT)))
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(files).toEqual([...CCP_VECTOR_FILES]);
  });

  it('every vector file parses and is non-empty', () => {
    expect(upstream.vectors).toHaveLength(2);
    expect(xxpsk3.messages).toHaveLength(3);
    expect(ik.messages).toHaveLength(2);
    expect(ik.transport_messages.length).toBeGreaterThan(ik.rekey_before_transport_index);
    expect(sasCases.length).toBeGreaterThanOrEqual(5);
    expect(requestSigCases.filter((item) => item.valid)).toHaveLength(1);
    expect(webauthnCases.filter((item) => item.expect === 'ok')).toHaveLength(1);
    expect(challenge.challenge_hex).toMatch(/^[0-9a-f]{64}$/);
    expect(jcsCases.length).toBeGreaterThanOrEqual(8);
    expect(frameVectors.frames.length).toBeGreaterThanOrEqual(10);
  });
});

describe('noise-upstream.json (Cacophony corpus via snow)', () => {
  it.each(upstream.vectors.map((vector) => [vector.protocol_name, vector] as const))(
    '%s replays byte-for-byte on both TS peers',
    (_name, vector) => {
      const { initiator, responder, flights } = replayHandshake(vector);
      // 其余消息为传输态：全局序号偶数 = 发起方发出（与握手方向交替一致）。
      for (let index = flights; index < vector.messages.length; index += 1) {
        const [sender, receiver] = index % 2 === 0 ? [initiator, responder] : [responder, initiator];
        transportStep(sender, receiver, vector.messages[index], `${vector.protocol_name} transport message ${index}`);
      }
      const transportCount = vector.messages.length - flights;
      expect(initiator.sendNonce + responder.sendNonce).toBe(transportCount);
    },
  );

  it('rejects a tampered first flight on the responder', () => {
    for (const vector of upstream.vectors) {
      const responder = handshakeWith(vector, {});
      expect(() => responder.readMessage(flipLastBit(vector.messages[0].ciphertext)), vector.protocol_name).toThrow(
        NoiseError,
      );
    }
  });
});

describe('noise-xxpsk3.json (pairing, phone = initiator, psk position 3)', () => {
  it('replays the three flights, handshake hash, SAS and mailbox auth key', () => {
    expect(xxpsk3.protocol_name).toBe(PROTOCOL_XXPSK3);
    const { initiator, responder, payloads } = replayHandshake(xxpsk3);
    const handshakeHash = initiator.handshakeHash;
    expect(toHex(responder.handshakeHash)).toBe(toHex(handshakeHash));
    expect(sasCode(handshakeHash)).toBe(xxpsk3.sas_code);
    expect(toHex(mailboxAuthKey(handshakeHash))).toBe(xxpsk3.mailbox_auth_hex);
    expect(payloads[0]).toHaveLength(0);
    expect(payloads[1]).toHaveLength(0);
  });

  it('flight 3 payload is exactly the TS PairingDevicePayload encoding with a P-256 SPKI', () => {
    const payload = fromUtf8(fromHex(xxpsk3.messages[2].payload));
    const parsed = JSON.parse(payload) as { deviceName: string; signPubSpki: string };
    expect(Object.keys(parsed)).toEqual(['deviceName', 'signPubSpki']);
    expect(parsed.deviceName).toBe('demo-phone-1');
    expect(isP256Spki(fromBase64Url(parsed.signPubSpki))).toBe(true);
    expect(toHex(encodePairingDevicePayload(parsed))).toBe(xxpsk3.messages[2].payload);
  });

  it('a wrong psk or prologue makes the responder reject flight 3', () => {
    const run = (overrides: { prologue?: Uint8Array; psk?: Uint8Array }): (() => void) => () => {
      const responder = handshakeWith(xxpsk3, overrides);
      responder.readMessage(fromHex(xxpsk3.messages[0].ciphertext));
      responder.writeMessage(fromHex(xxpsk3.messages[1].payload));
      responder.readMessage(fromHex(xxpsk3.messages[2].ciphertext));
    };
    expect(run({})).not.toThrow();
    expect(run({ psk: new Uint8Array(32).fill(0x42) })).toThrow(NoiseError);
    expect(run({ prologue: utf8('x') })).toThrow(NoiseError);
  });
});

describe('noise-ik.json (session, phone = initiator)', () => {
  const prologueBytes = (item: PrologueCase): Uint8Array =>
    encodeIkPrologue({
      deviceId: item.device_id,
      pathTag: item.path_tag as PathTag,
      dtlsFpInitiator: fromHex(item.dtls_fp_initiator_hex),
      dtlsFpResponder: fromHex(item.dtls_fp_responder_hex),
    });

  it('prologue encoding matches every case from both node views', () => {
    expect(toHex(prologueBytes(ik.prologue))).toBe(ik.prologue_hex);
    expect(ik.init_prologue).toBe(ik.prologue_hex);
    expect(ik.prologue_cases.length).toBeGreaterThanOrEqual(3);
    for (const item of ik.prologue_cases) {
      expect(toHex(prologueBytes(item)), item.device_id).toBe(item.prologue_hex);
      const initiatorFp = fromHex(item.dtls_fp_initiator_hex);
      const responderFp = fromHex(item.dtls_fp_responder_hex);
      const base = { deviceId: item.device_id, pathTag: item.path_tag as PathTag };
      const fromInitiator = encodeIkPrologueFromView('initiator', {
        ...base,
        localFingerprint: initiatorFp,
        remoteFingerprint: responderFp,
      });
      const fromResponder = encodeIkPrologueFromView('responder', {
        ...base,
        localFingerprint: responderFp,
        remoteFingerprint: initiatorFp,
      });
      expect(toHex(fromInitiator)).toBe(item.prologue_hex);
      expect(toHex(fromResponder)).toBe(item.prologue_hex);
    }
  });

  it('replays the handshake and derives the session id', () => {
    expect(ik.protocol_name).toBe(PROTOCOL_IK);
    const { initiator } = replayHandshake(ik);
    expect(toHex(sessionIdFromHandshake(initiator.handshakeHash))).toBe(ik.session_id_hex);
  });

  it('message 1 payload is byte-identical to the TS encoding of {deviceId, afterSeq, clientNonce}', () => {
    const payload = fromUtf8(fromHex(ik.messages[0].payload));
    const parsed = JSON.parse(payload) as { deviceId: string; afterSeq: number; clientNonce: string };
    expect(parsed.deviceId).toBe(ik.prologue.device_id);
    expect(Number.isSafeInteger(parsed.afterSeq)).toBe(true);
    expect(fromBase64Url(parsed.clientNonce)).toHaveLength(32);
    expect(toHex(encodeIkInitPayload(parsed))).toBe(ik.messages[0].payload);
    expect(canonicalize(parsed)).toBe(payload);
    expect(ik.messages[1].payload).toBe('');
  });

  it('transport messages match before and after the both-direction rekey, without resetting nonces', () => {
    const { initiator, responder } = replayHandshake(ik);
    ik.transport_messages.forEach((message, index) => {
      if (index === ik.rekey_before_transport_index) {
        const nonces = [initiator.sendNonce, initiator.receiveNonce, responder.sendNonce, responder.receiveNonce];
        initiator.rekeyOutgoing();
        initiator.rekeyIncoming();
        responder.rekeyOutgoing();
        responder.rekeyIncoming();
        expect([initiator.sendNonce, initiator.receiveNonce, responder.sendNonce, responder.receiveNonce]).toEqual(
          nonces,
        );
      }
      const [sender, receiver] = index % 2 === 0 ? [initiator, responder] : [responder, initiator];
      transportStep(sender, receiver, message, `IK transport ${index}`);
    });
    const fromInitiator = Math.ceil(ik.transport_messages.length / 2);
    expect(initiator.sendNonce).toBe(fromInitiator);
    expect(responder.sendNonce).toBe(ik.transport_messages.length - fromInitiator);
  });

  it('skipping the rekey breaks the post-rekey transport message', () => {
    const { initiator, responder } = replayHandshake(ik);
    ik.transport_messages.forEach((message, index) => {
      const [sender, receiver] = index % 2 === 0 ? [initiator, responder] : [responder, initiator];
      if (index < ik.rekey_before_transport_index) {
        transportStep(sender, receiver, message, `IK transport ${index}`);
      } else if (index === ik.rekey_before_transport_index) {
        expect(toHex(sender.encrypt(fromHex(message.payload)))).not.toBe(message.ciphertext);
      }
    });
  });

  it('the gateway rejects a first flight bound to a different prologue', () => {
    const swapped = encodeIkPrologue({
      deviceId: ik.prologue.device_id,
      pathTag: ik.prologue.path_tag as PathTag,
      dtlsFpInitiator: fromHex(ik.prologue.dtls_fp_responder_hex),
      dtlsFpResponder: fromHex(ik.prologue.dtls_fp_initiator_hex),
    });
    const responder = handshakeWith(ik, { prologue: swapped });
    expect(() => responder.readMessage(fromHex(ik.messages[0].ciphertext))).toThrow(NoiseError);
  });
});

describe('sas.json', () => {
  it.each(sasCases.map((item) => [item.handshake_hash_hex.slice(0, 8), item] as const))(
    'handshake hash %s… → SAS',
    (_label, item) => {
      expect(sasCode(fromHex(item.handshake_hash_hex))).toBe(item.sas_code);
      expect(item.sas_code).toMatch(/^\d{6}$/);
    },
  );

  it('keeps leading zeros', () => {
    expect(sasCases.some((item) => item.sas_code.startsWith('0'))).toBe(true);
  });
});

describe('request-sig.json', () => {
  it.each(requestSigCases.map((item) => [item.name, item] as const))(
    '%s: request message is rebuilt byte-for-byte',
    (_name, item) => {
      const message = requestMessage({
        method: item.method,
        params: item.params,
        requestId: item.request_id,
        sessionIdHex: item.session_id_hex,
        deviceId: item.device_id,
        ts: item.ts,
      });
      expect(toHex(message)).toBe(item.message_hex);
      expect(fromUtf8(message).startsWith(REQUEST_DOMAIN)).toBe(true);
      // auth 字段不进入签名消息。
      const withAuth = requestMessage({
        method: item.method,
        params: { ...item.params, auth: { requestId: item.request_id, ts: item.ts, sig: item.sig_b64url } },
        requestId: item.request_id,
        sessionIdHex: item.session_id_hex,
        deviceId: item.device_id,
        ts: item.ts,
      });
      expect(toHex(withAuth)).toBe(item.message_hex);
    },
  );

  it.each(requestSigCases.map((item) => [item.name, item] as const))(
    '%s: fixed 64-byte P-256 signature verifies only for the valid case (WebCrypto + noble)',
    async (_name, item) => {
      const spki = fromBase64Url(item.spki_b64url);
      const signature = fromBase64Url(item.sig_b64url, 64);
      const message = fromHex(item.message_hex);
      expect(isP256Spki(spki)).toBe(true);
      expect(await webCryptoVerify(spki, signature, message)).toBe(item.valid);
      const point = spki.subarray(P256_SPKI_PREFIX.length);
      expect(p256.verify(signature, message, point, { prehash: true, lowS: false, format: 'compact' })).toBe(item.valid);
    },
  );

  it('every invalid case differs from the valid one in exactly the field it names', () => {
    const valid = requestSigCases.find((item) => item.valid) as RequestSigCase;
    for (const item of requestSigCases.filter((entry) => !entry.valid)) {
      const changed = item.name === 'sig' ? item.sig_b64url !== valid.sig_b64url : item.message_hex !== valid.message_hex;
      expect(changed, item.name).toBe(true);
    }
  });
});

describe('webauthn.json', () => {
  it.each(webauthnCases.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    const result = verifyAssertionReference(item);
    expect(result.outcome).toBe(item.expect);
    if (item.expect === 'ok') {
      expect(result.counter).toBe(0x01020304);
      expect((result.flags ?? 0) & 0x05).toBe(0x05);
    }
  });

  it('the valid assertion also verifies with WebCrypto after DER → fixed conversion', async () => {
    const item = webauthnCases.find((entry) => entry.expect === 'ok') as WebAuthnCase;
    const auth = fromBase64Url(item.authenticator_data_b64url);
    const clientBytes = fromBase64Url(item.client_data_json_b64url);
    const fixed = p256.Signature.fromDER(fromBase64Url(item.signature_b64url)).toCompactRawBytes();
    const signed = concatBytes(auth, sha256(clientBytes));
    expect(await webCryptoVerify(fromBase64Url(item.credential_spki), fixed, signed)).toBe(true);
    expect(await webCryptoVerify(fromBase64Url(item.credential_spki), fixed, concatBytes(signed, utf8('x')))).toBe(false);
  });

  it('the valid assertion is bound to the challenge.json transaction digest', () => {
    const item = webauthnCases.find((entry) => entry.expect === 'ok') as WebAuthnCase;
    expect(item.expected_challenge_hex).toBe(challenge.challenge_hex);
    const client = JSON.parse(fromUtf8(fromBase64Url(item.client_data_json_b64url))) as { challenge: string };
    expect(toHex(fromBase64Url(client.challenge))).toBe(toHex(webauthnChallenge(challenge.input)));
  });

  it('parseAssertion maps the authenticator response onto the wire fields unchanged', () => {
    const item = webauthnCases.find((entry) => entry.expect === 'ok') as WebAuthnCase;
    const credential = {
      rawId: toArrayBuffer(fromBase64Url(item.presented_id_b64url)),
      response: {
        authenticatorData: toArrayBuffer(fromBase64Url(item.authenticator_data_b64url)),
        clientDataJSON: toArrayBuffer(fromBase64Url(item.client_data_json_b64url)),
        signature: toArrayBuffer(fromBase64Url(item.signature_b64url)),
      },
    } as unknown as Credential;
    expect(parseAssertion(credential, challenge.input.nonce)).toEqual({
      credId: item.presented_id_b64url,
      nonce: challenge.input.nonce,
      authenticatorData: item.authenticator_data_b64url,
      clientDataJSON: item.client_data_json_b64url,
      signature: item.signature_b64url,
    });
  });

  it('covers every failure reason of the gateway verifier', () => {
    const outcomes = new Set(webauthnCases.map((item) => item.expect));
    for (const outcome of [
      'ok',
      'Type',
      'Origin',
      'CrossOrigin',
      'Challenge',
      'AuthenticatorData',
      'RpIdHash',
      'UserPresence',
      'UserVerification',
      'CredentialId',
      'Signature',
    ] as const) {
      expect(outcomes.has(outcome), outcome).toBe(true);
    }
  });
});

describe('challenge.json', () => {
  it('webauthnChallenge reproduces the 32-byte challenge', () => {
    const value = webauthnChallenge(challenge.input);
    expect(value).toHaveLength(32);
    expect(toHex(value)).toBe(challenge.challenge_hex);
    expect(toBase64Url(value)).toBe(toBase64Url(fromHex(challenge.challenge_hex)));
  });

  it('any single field change produces a different challenge', () => {
    const fields = Object.keys(challenge.input) as (keyof WebAuthnChallengeInput)[];
    expect(fields.length).toBe(9);
    for (const field of fields) {
      const changed = { ...challenge.input, [field]: field === 'tier' ? 't3' : `${challenge.input[field]}x` };
      expect(toHex(webauthnChallenge(changed)), field).not.toBe(challenge.challenge_hex);
    }
  });
});

describe('jcs.json', () => {
  it('contains the required cases', () => {
    const names = jcsCases.map((item) => item.name);
    expect(names).toContain('confirm-gate-golden');
    expect(names).toContain('rfc8785-numbers');
    expect(jcsCases.filter((item) => item.input_text !== undefined).length).toBeGreaterThanOrEqual(5);
    expect(jcsCases.length).toBe(new Set(names).size);
  });

  it.each(jcsCases.map((item) => [item.name, item] as const))('%s canonicalizes identically', (_name, item) => {
    const hasInput = Object.prototype.hasOwnProperty.call(item, 'input');
    expect(hasInput || item.input_text !== undefined).toBe(true);
    const actual = hasInput ? canonicalize(item.input) : canonicalizeText(item.input_text as string);
    expect(actual).toBe(item.canonical);
    if (hasInput && item.input_text === undefined) {
      // 同一输入经 JSON 文本往返后规范化结果不变。
      expect(canonicalizeText(JSON.stringify(item.input))).toBe(item.canonical);
    }
  });

  it('confirm-gate-golden reproduces the domain-separated encoding and SHA-256', () => {
    const golden = jcsCases.find((item) => item.name === 'confirm-gate-golden');
    expect(golden?.encoded).toBeDefined();
    expect(golden?.sha256_hex).toMatch(/^[0-9a-f]{64}$/);
    const canonical = canonicalize(golden?.input);
    expect(CONFIRM_GATE_DOMAIN + canonical).toBe(golden?.encoded);
    expect(toHex(sha256(utf8(golden?.encoded as string)))).toBe(golden?.sha256_hex);
    expect(confirmGateDigest(golden?.input)).toBe(golden?.sha256_hex);
  });

  it('every case with sha256_hex matches SHA-256 of its encoded or canonical form', () => {
    for (const item of jcsCases.filter((entry) => entry.sha256_hex !== undefined)) {
      const preimage = item.encoded ?? item.canonical;
      expect(toHex(sha256(utf8(preimage))), item.name).toBe(item.sha256_hex);
    }
  });
});

function frameBytes(item: FrameCase): Uint8Array {
  if (item.hex !== undefined) return fromHex(item.hex);
  if (item.prefix_hex === undefined || item.fill_hex === undefined || item.len === undefined) {
    throw new Error(`frame case ${item.name} lacks an input representation`);
  }
  const prefix = fromHex(item.prefix_hex);
  const fill = fromHex(item.fill_hex);
  if (fill.length !== 1) throw new Error(`frame case ${item.name}: fill_hex must be one byte`);
  const out = new Uint8Array(item.len);
  out.set(prefix);
  out.fill(fill[0], prefix.length);
  return out;
}

describe('frame-v1.json · frames', () => {
  it('declares the v1 schema and covers the required boundaries', () => {
    expect(frameVectors.schema).toBe('kordox.ccp-frame/1');
    const lengths = new Set(frameVectors.frames.map((item) => frameBytes(item).length));
    for (const length of [0, 1, 2, 65_535, 65_536]) expect(lengths.has(length), `length ${length}`).toBe(true);
    const kinds = new Set(frameVectors.frames.filter((item) => item.valid).map((item) => item.kind));
    expect([...kinds].sort()).toEqual(['close', 'noise_handshake', 'noise_transport']);
    const errors = new Set(frameVectors.frames.filter((item) => !item.valid).map((item) => item.error));
    for (const code of ['Empty', 'Short', 'BadVersion', 'UnknownKind', 'TooLarge']) {
      expect(errors.has(code as FrameErrorCode), code).toBe(true);
    }
  });

  it.each(frameVectors.frames.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    const bytes = frameBytes(item);
    if (item.valid) {
      const frame = decodeFrame(bytes);
      expect(frame.kind).toBe(item.kind);
      expect(bytes[1]).toBe(FRAME_KIND[frame.kind]);
      expect(toHex(encodeFrame(frame.kind, frame.body))).toBe(toHex(bytes));
    } else {
      let caught: unknown = null;
      try {
        decodeFrame(bytes);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FrameError);
      expect((caught as FrameError).code).toBe(item.error);
    }
  });

  it('refuses to encode a body that would exceed 65,535 bytes including the header', () => {
    expect(encodeFrame('noise_transport', new Uint8Array(65_533)).length).toBe(65_535);
    expect(() => encodeFrame('noise_transport', new Uint8Array(65_534))).toThrow(FrameError);
  });
});

describe('frame-v1.json · role_proof', () => {
  it('covers gw, dev and adjacent minutes', () => {
    const roles = new Set(frameVectors.role_proof.map((item) => item.role));
    expect(roles).toEqual(new Set(['gw', 'dev']));
    const gwMinutes = frameVectors.role_proof.filter((item) => item.role === 'gw').map((item) => item.minute);
    expect(gwMinutes.some((minute) => gwMinutes.includes(minute + 1))).toBe(true);
  });

  it.each(frameVectors.role_proof.map((item) => [item.name, item] as const))('%s', (_name, item) => {
    expect(Number.isSafeInteger(item.minute)).toBe(true);
    const key = mailboxAuthKey(fromHex(item.h_pair_hex));
    expect(toHex(key)).toBe(item.mailbox_auth_hex);
    expect(toHex(roleProof(fromHex(item.mailbox_auth_hex), item.role, item.minute))).toBe(item.role_proof_hex);
  });

  it('role proof message is label ‖ 0x1f ‖ role ‖ 0x1f ‖ u64_be(minute)', () => {
    const item = frameVectors.role_proof[0];
    const key = fromHex(item.mailbox_auth_hex);
    const other = roleProof(key, item.role === 'gw' ? 'dev' : 'gw', item.minute);
    expect(toHex(other)).not.toBe(item.role_proof_hex);
    expect(toHex(roleProof(key, item.role, item.minute + 1))).not.toBe(item.role_proof_hex);
  });
});

// ── W2 共享向量（C-54）：params-digest-v1.json 与 params-digest-v1-budget-wire.json ─────────────
// 以 node:fs 读取 crates/arr-kernel/tests/fixtures/v12_m2/ 下的入库文件，传入 src/ccp/digest.ts 的浏览器纯函数，
// 与 crates/arr-kernel/src/approval/params_digest.rs 及 tests/v12_m2_wysiwys_params_digest.rs 三方对拍。

const PARAMS_VECTOR_FILE = 'crates/arr-kernel/tests/fixtures/v12_m2/params-digest-v1.json';
const BUDGET_WIRE_VECTOR_FILE = 'crates/arr-kernel/tests/fixtures/v12_m2/params-digest-v1-budget-wire.json';

interface ParamsDigestCase {
  readonly name: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly normalized: Record<string, unknown>;
  readonly params_digest_hex: string;
}

interface BudgetWireCase {
  readonly raw: string;
  readonly expected: number | null;
}

const paramsVectors = readVector<{ schema: string; cases: ParamsDigestCase[] }>(PARAMS_VECTOR_FILE);
const m4Vectors = readVector<{
  schema: string;
  cases: ParamsDigestCase[];
  invalid: Pick<ParamsDigestCase, 'name' | 'method' | 'params'>[];
}>('crates/arr-kernel/tests/fixtures/v12_m4/params-digest-m4.json');
const m4Methods = [
  'merge.queue.get',
  'merge.queue.apply',
  'race.report.get',
  'memory.candidates.list',
  'memory.candidate.resolve',
];
const budgetVectors = readVector<{ schema: string; cases: BudgetWireCase[] }>(BUDGET_WIRE_VECTOR_FILE);

function digestCode(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof DigestError ? error.code : 'other';
  }
}

describe('params-digest-v1.json (normalize / paramsDigest, kordox.ccp.params.v1)', () => {
  it('declares the shared schema and every case the Rust regenerator emits', () => {
    expect(paramsVectors.schema).toBe('kordox.ccp-params/1');
    expect(paramsVectors.cases.map((item) => item.name)).toEqual([
      'paths',
      'removed',
      'missing',
      'null',
      'utf8',
      'nested',
      'numbers',
    ]);
  });

  it.each(paramsVectors.cases.map((item) => [item.name, item] as const))(
    '%s: normalized JCS and params_digest_hex match byte for byte',
    (_name, item) => {
      const normalized = normalize(item.method, item.params);
      expect(canonicalize(normalized)).toBe(canonicalize(item.normalized));
      expect(paramsDigest(item.method, item.params)).toBe(item.params_digest_hex);
      const manual = sha256(utf8(PARAMS_DOMAIN + canonicalize(item.normalized)));
      expect(toHex(manual)).toBe(item.params_digest_hex);
    },
  );

  it('reads the raw file so the 1.0 / 1e21 / -0 spellings reach normalize as written', () => {
    const text = readFileSync(fileURLToPath(new URL(PARAMS_VECTOR_FILE, REPO_ROOT)), 'utf8');
    expect(text).toContain('"numbers":[1.0,1e21,-0]');
    const numbers = paramsVectors.cases.find((item) => item.name === 'numbers');
    expect(canonicalize(normalize('orch.start', numbers?.params))).toBe('{"numbers":[1,1e+21,0],"refs":[]}');
  });

  it('sorts path sets by UTF-8 bytes, which inverts the UTF-16 order for this pair', () => {
    expect('｡' > '😀').toBe(true);
    expect(compareUtf8('｡', '😀')).toBeLessThan(0);
    expect(normalize('run.start', { refs: ['😀', '｡', '😀'] }).refs).toEqual(['｡', '😀']);
    expect(compareUtf8('a', 'ab')).toBeLessThan(0);
    expect(compareUtf8('b', 'b')).toBe(0);
  });

  it('strips top-level auth / confirm and null members but keeps nested auth and null array items', () => {
    const nested = paramsVectors.cases.find((item) => item.name === 'nested');
    expect(normalize('decision.resolve', nested?.params)).toEqual({ options: { auth: 1, items: [null, {}] } });
    expect(normalize('worktree.discard', { worktreeId: 'demo', snapshot: true, auth: {}, confirm: {} })).toEqual({
      worktreeId: 'demo',
      snapshot: true,
    });
  });

  it('rejects exactly the invalid requests of the Rust test with INVALID_ARGUMENT', () => {
    for (const [method, value] of [
      ['run.start', { refs: [null] }],
      ['merge.apply', { approvedOutOfScopePaths: 'a' }],
      ['orch.start', { refs: [1] }],
      ['unknown', {}],
      ['run.start', []],
      ['run.start', null],
      ['run.start', { refs: ['\ud800'] }],
      ['decision.resolve', { amount: Number.NaN }],
    ] as const) {
      expect(digestCode(() => normalize(method, value))).toBe('INVALID_ARGUMENT');
    }
  });

  it('covers all 25 gateway methods including the M4 additions ahead of client dispatch', () => {
    expect(NORMALIZABLE_METHODS).toEqual([...new Set([...CCP_METHODS, ...m4Methods])].sort());
    expect(NORMALIZABLE_METHODS).toHaveLength(25);
  });

  it('binds the snapshot flag and the remerge flag into the digest (v12_m2_wysiwys_params_digest.rs)', () => {
    const snapshot = (flag: boolean): string => paramsDigest('worktree.discard', { worktreeId: 'demo', snapshot: flag });
    expect(snapshot(true)).not.toBe(snapshot(false));
    const merge = (paths: string[], allowRemerge: boolean): Record<string, unknown> => ({
      runId: 'run',
      taskCardId: 'card',
      expectedOutputsDigest: 'hash',
      expectedTargetHead: 'base',
      expectedTargetState: 'clean',
      idempotencyKey: 'demo-request',
      approvedOutOfScopePaths: paths,
      allowRemerge,
      auth: { requestId: 'demo-request', sig: 'demo', ts: 0 },
    });
    const original = paramsDigest('merge.apply', merge(['b', 'a', 'b'], false));
    expect(paramsDigest('merge.apply', merge(['a', 'b'], false))).toBe(original);
    for (const changed of [merge(['a'], false), merge(['a', 'b'], true), merge(['a', 'b', 'c'], false)]) {
      expect(paramsDigest('merge.apply', changed)).not.toBe(original);
    }
  });
});

describe('params-digest-m4.json', () => {
  it('covers both valid and invalid cases for every changed method', () => {
    expect(m4Vectors.schema).toBe('kordox.ccp-params/1');
    for (const rows of [m4Vectors.cases, m4Vectors.invalid]) {
      expect(new Set(rows.map((row) => row.method))).toEqual(new Set([...m4Methods, 'merge.preview']));
    }
    expect(challengeAction('merge.queue.apply')).toBe('merge.apply');
  });

  it.each(m4Vectors.cases)('$name: normalized JCS and SHA-256 match Rust', (row) => {
    expect(canonicalize(normalize(row.method, row.params))).toBe(canonicalize(row.normalized));
    expect(paramsDigest(row.method, row.params)).toBe(row.params_digest_hex);
    expect(toHex(sha256(utf8(PARAMS_DOMAIN + canonicalize(row.normalized))))).toBe(row.params_digest_hex);
  });

  it.each(m4Vectors.invalid)('$name: rejects invalid intent before hashing', (row) => {
    expect(digestCode(() => normalize(row.method, row.params))).toBe('INVALID_ARGUMENT');
    expect(digestCode(() => paramsDigest(row.method, row.params))).toBe('INVALID_ARGUMENT');
  });
});

describe('params-digest-v1-budget-wire.json (safe-integer wire amounts)', () => {
  it('declares the shared schema and includes the 2^53 boundary', () => {
    expect(budgetVectors.schema).toBe('kordox.ccp-params/1');
    expect(budgetVectors.cases.map((item) => item.raw)).toContain('9007199254740992');
    expect(budgetVectors.cases.map((item) => item.raw)).toContain('9007199254740991.0');
  });

  it.each(budgetVectors.cases.map((item) => [item.raw, item.expected] as const))('%s → %s', (raw, expected) => {
    expect(parseWireSafeInteger(raw)).toBe(expected);
  });

  it('every accepted spelling of 2 normalizes and digests identically; other amounts differ', () => {
    const request = (amount: number): Record<string, unknown> => ({
      runId: 'demo-run',
      decisionId: 'demo-choice',
      expectedRev: 0,
      choice: 'raise_budget',
      newMaxTokens: amount,
      auth: { requestId: 'demo-request', sig: 'demo', ts: 0 },
    });
    const accepted = budgetVectors.cases.filter((item) => item.expected !== null);
    const twos = accepted.filter((item) => item.expected === 2);
    expect(twos).toHaveLength(3);
    const reference = paramsDigest('decision.resolve', request(2));
    for (const item of accepted) {
      const amount = parseWireSafeInteger(item.raw) as number;
      const digest = paramsDigest('decision.resolve', request(amount));
      if (item.expected === 2) expect(digest).toBe(reference);
      else expect(digest).not.toBe(reference);
    }
  });

  it('the client refuses to send or accept an unsafe newMaxTokens', () => {
    expect(findUnsafeInteger({ newMaxTokens: 9007199254740992 })).toBe('$.newMaxTokens');
    expect(findUnsafeInteger({ newMaxTokens: 0.1 })).toBe('$.newMaxTokens');
    expect(findUnsafeInteger({ newMaxTokens: 9007199254740991 })).toBeNull();
  });
});

describe('pathsDigest (kordox.paths.v1) and the 50-path summary view', () => {
  const paths = Array.from({ length: 55 }, (_, n) => `path-${String(n).padStart(2, '0')}`);

  it('truncates every list above 50 and digests the complete lists (challenge.rs::abbreviated)', () => {
    const view = abbreviate({ approvedOutOfScopePaths: paths, refs: paths, other: 1 }) as Record<string, unknown>;
    expect((view.approvedOutOfScopePaths as string[]).length).toBe(50);
    expect((view.refs as string[]).length).toBe(50);
    expect(view.other).toBe(1);
    const expected = toHex(sha256(utf8(PATHS_DOMAIN + canonicalize({ approvedOutOfScopePaths: paths, refs: paths }))));
    expect(view.pathsDigest).toBe(expected);
    expect(pathsDigest({ approvedOutOfScopePaths: paths, refs: paths })).toBe(expected);
  });

  it('a change beyond the first 50 keeps the view but changes the digest', () => {
    const changed = [...paths];
    changed[52] = 'zzz';
    const a = abbreviate({ approvedOutOfScopePaths: paths }) as Record<string, unknown>;
    const b = abbreviate({ approvedOutOfScopePaths: changed }) as Record<string, unknown>;
    expect(a.approvedOutOfScopePaths).toEqual(b.approvedOutOfScopePaths);
    expect(a.pathsDigest).not.toBe(b.pathsDigest);
  });

  it('leaves lists of at most 50 untouched and adds no pathsDigest', () => {
    const fifty = paths.slice(0, 50);
    expect(abbreviate({ refs: fifty })).toEqual({ refs: fifty });
  });

  it('restores the full payload only when the complete lists reproduce the digest', () => {
    const payload = { approvedOutOfScopePaths: paths, mode: 'merge' };
    const view = abbreviate(payload);
    expect(restoreAbbreviated(view, { approvedOutOfScopePaths: paths })).toEqual(payload);
    const missing = paths.slice(0, 54);
    const duplicated = [...paths.slice(0, 54), paths[0]];
    const tampered: Readonly<Record<string, readonly string[]>>[] = [
      { approvedOutOfScopePaths: missing },
      { approvedOutOfScopePaths: duplicated },
      {},
    ];
    for (const full of tampered) {
      expect(digestCode(() => restoreAbbreviated(view, full))).toBe('DIGEST_MISMATCH');
    }
  });
});

describe('confirm_gate over {reason, tier, payload} (confirm.rs::issue)', () => {
  it('reproduces the Rust golden for RemoteRedispatch / T2 with JCS number rules and UTF-16 key order', () => {
    const golden = readVector<{ name: string; sha256_hex?: string }[]>(`${CCP_VECTOR_DIR}jcs.json`).find(
      (item) => item.name === 'confirm-gate-golden',
    );
    const payload = { '': null, '\u{10000}': [1e30, 1e-7, 1e-6, -0] };
    expect(confirmGateDigestOf('remote_redispatch', 't2', payload)).toBe(golden?.sha256_hex);
    const encoded =
      `${CONFIRM_GATE_DOMAIN}{"payload":{"\u{10000}":[1e+30,1e-7,0.000001,0],"":null},` +
      '"reason":"remote_redispatch","tier":"t2"}';
    expect(confirmGateDigestOf('remote_redispatch', 't2', payload)).toBe(toHex(sha256(utf8(encoded))));
    expect(confirmGateDigestOf('remote_redispatch', 't3', payload)).not.toBe(golden?.sha256_hex);
  });
});
