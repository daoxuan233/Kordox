// 设备密钥保管（IndexedDB）：
// - 设备 P-256 签名密钥：WebCrypto 生成，私钥 extractable = false；签名为 IEEE-P1363 r‖s 64 B，
//   ECDSA{hash: 'SHA-256'} 在算法内只做一次 SHA-256（与 arr-ccp 的 ECDSA_P256_SHA256_FIXED 同口径）；
// - Noise X25519 静态私钥：由不可导出的 AES-256-GCM KEK 包裹后存放，明文私钥只在内存中短暂存在；
// - 会话票据（重连所需的非密钥元数据）与 WebAuthn 凭据缓存（credId / rpId）同库存放；
// - 中继 mailboxAuthKey 与 Noise 静态私钥同一 KEK 包裹（不同 AAD）；
// - 吊销擦除路径（只认经 Noise 认证的 session.closing{DEVICE_REVOKED} / RPC DEVICE_REVOKED，以及本机自吊销；
//   未加密的裸 close 帧绝不触发）：DeviceRevocation 先同步执行「立即」步骤（KeyStore 置吊销态拒签、覆写内存秘密、
//   断开活跃链路），再执行「持久」步骤（清空 IndexedDB）；幂等：重复信号返回同一结果；吊销后才登记的步骤立即执行；
// - R2 竞态：sign() / 解包在每个 await 之后复查吊销态，迟到的签名或明文秘密立即覆写并拒绝返回。

import type { PathCandidate } from '../ccp/bindings/PathCandidate';
import type { RevocationSignal } from '../ccp/errors';
import { toArrayBuffer, utf8, wipe } from './bytes';

export const KEY_DB_NAME = 'kordox-companion-keys';
const KEY_DB_VERSION = 1;
const STORE = 'keys';
const SIGNING_RECORD = 'device-signing';
const KEK_RECORD = 'noise-kek';
const NOISE_STATIC_RECORD = 'noise-static';
const SESSION_TICKET_RECORD = 'session-ticket';
const WEBAUTHN_CREDENTIAL_RECORD = 'webauthn-credential';
const MAILBOX_KEY_RECORD = 'relay-mailbox-key';
const NOISE_WRAP_AAD = utf8('kordox-companion/noise-static/v1');
const MAILBOX_WRAP_AAD = utf8('kordox-companion/relay-mailbox/v1');

const ECDSA_P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDSA_SHA256 = { name: 'ECDSA', hash: 'SHA-256' } as const;

export class KeyStoreError extends Error {
  override readonly name = 'KeyStoreError';
}

interface SigningRecord {
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly spki: ArrayBuffer;
}

interface WrappedStaticRecord {
  readonly iv: ArrayBuffer;
  readonly ciphertext: ArrayBuffer;
}

export interface DeviceSigningKey {
  readonly publicKey: CryptoKey;
  /** 91 B 的 P-256 SPKI DER。 */
  readonly spki: Uint8Array;
}

/** 会话票据：重连所需的非密钥元数据（不含任何私钥或会话密钥）。 */
export interface SessionTicket {
  readonly deviceId: string;
  /** 网关 Noise 静态公钥（无填充 base64url，32 B）。 */
  readonly gatewayStatic: string;
  readonly afterSeq: number;
  /** 最近一次 companion.paths（或配对码）给出的候选路径；缺省为空（等待配对码重新下发）。 */
  readonly candidates?: readonly PathCandidate[];
}

/** 已注册 Passkey 的本地缓存（只存标识，不存任何认证器秘密）。 */
export interface WebAuthnCredentialRecord {
  readonly credId: string;
  readonly rpId: string;
}

/** 请求签名器（ccp/client.ts 的鉴权信封经此签名）。 */
export interface RequestSigner {
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export interface KeyStoreOptions {
  readonly indexedDB?: IDBFactory;
  readonly subtle?: SubtleCrypto;
  readonly random?: (bytes: Uint8Array) => Uint8Array;
  readonly databaseName?: string;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new KeyStoreError('IndexedDB request failed'));
  });
}

/**
 * 读写事务提交：只在 IDBTransaction.oncomplete（整个事务已提交落盘）时兑现；onabort / onerror 一律拒绝。
 * 单个 IDBRequest 的 onsuccess 只代表请求已执行，事务仍可能随后中止——写入与擦除绝不以它为完成判据。
 */
export function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new KeyStoreError('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new KeyStoreError('IndexedDB transaction failed'));
  });
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, KEY_DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new KeyStoreError('cannot open key database'));
    req.onblocked = () => reject(new KeyStoreError('key database upgrade blocked'));
  });
}

export class KeyStore implements RequestSigner {
  private revokedFlag = false;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly subtle: SubtleCrypto,
    private readonly random: (bytes: Uint8Array) => Uint8Array,
  ) {}

  static async open(options: KeyStoreOptions = {}): Promise<KeyStore> {
    const factory = options.indexedDB ?? globalThis.indexedDB;
    const subtle = options.subtle ?? globalThis.crypto?.subtle;
    if (!factory) throw new KeyStoreError('IndexedDB is unavailable');
    if (!subtle) throw new KeyStoreError('WebCrypto is unavailable');
    const random =
      options.random ?? ((bytes: Uint8Array) => globalThis.crypto.getRandomValues(bytes));
    const db = await openDatabase(factory, options.databaseName ?? KEY_DB_NAME);
    return new KeyStore(db, subtle, random);
  }

  /** 已进入吊销态：此后一切签名 / 解包 / 写入均被拒绝（擦除完成前即生效）。 */
  get revoked(): boolean {
    return this.revokedFlag;
  }

  /** 同步置吊销态（DeviceRevocation 的「立即」步骤）。 */
  markRevoked(): void {
    this.revokedFlag = true;
  }

  private ensureUsable(): void {
    if (this.revokedFlag) throw new KeyStoreError('device has been revoked');
  }

  private async get<T>(id: string): Promise<T | undefined> {
    const tx = this.db.transaction(STORE, 'readonly');
    return (await request(tx.objectStore(STORE).get(id))) as T | undefined;
  }

  /** 读写事务：发起变更后严格等到事务提交（oncomplete）；中止或出错即拒绝。 */
  private async write(mutate: (store: IDBObjectStore) => void): Promise<void> {
    const tx = this.db.transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    try {
      mutate(tx.objectStore(STORE));
    } catch (error) {
      done.catch(() => undefined);
      throw error;
    }
    await done;
  }

  private async put(id: string, value: unknown): Promise<void> {
    this.ensureUsable();
    await this.write((store) => store.put(value, id));
  }

  /** 读取或首次生成设备签名密钥（私钥不可导出）。 */
  async getOrCreateSigningKey(): Promise<DeviceSigningKey> {
    this.ensureUsable();
    const existing = await this.get<SigningRecord>(SIGNING_RECORD);
    if (existing) return { publicKey: existing.publicKey, spki: new Uint8Array(existing.spki) };
    const pair = (await this.subtle.generateKey(ECDSA_P256, false, ['sign', 'verify'])) as CryptoKeyPair;
    if (pair.privateKey.extractable) throw new KeyStoreError('signing key must be non-extractable');
    const spki = await this.subtle.exportKey('spki', pair.publicKey);
    await this.put(SIGNING_RECORD, { privateKey: pair.privateKey, publicKey: pair.publicKey, spki });
    return { publicKey: pair.publicKey, spki: new Uint8Array(spki) };
  }

  /**
   * 设备签名：IEEE-P1363 r‖s（64 B）。
   * R2：subtle.sign() 返回后复查吊销态——签名期间已被吊销则覆写迟到的签名并拒绝（不得流出到线上）。
   */
  async sign(message: Uint8Array): Promise<Uint8Array> {
    this.ensureUsable();
    const record = await this.get<SigningRecord>(SIGNING_RECORD);
    if (!record) throw new KeyStoreError('device signing key not provisioned');
    this.ensureUsable();
    const signature = new Uint8Array(await this.subtle.sign(ECDSA_SHA256, record.privateKey, toArrayBuffer(message)));
    if (this.revokedFlag) {
      wipe(signature);
      throw new KeyStoreError('device has been revoked');
    }
    return signature;
  }

  private async getOrCreateKek(): Promise<CryptoKey> {
    const existing = await this.get<CryptoKey>(KEK_RECORD);
    if (existing) return existing;
    const kek = (await this.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ])) as CryptoKey;
    await this.put(KEK_RECORD, kek);
    return kek;
  }

  /** 以不可导出的 AES-GCM KEK 包裹 32 B 秘密后存入 IndexedDB。 */
  private async wrapSecret(id: string, aad: Uint8Array, secret: Uint8Array): Promise<void> {
    this.ensureUsable();
    const kek = await this.getOrCreateKek();
    const iv = this.random(new Uint8Array(12));
    const ciphertext = await this.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      kek,
      toArrayBuffer(secret),
    );
    await this.put(id, { iv: toArrayBuffer(iv), ciphertext });
  }

  /**
   * 解包秘密；调用方用完须 wipe()。
   * R2：每个 await 之后复查吊销态；解密返回时已被吊销则立即覆写明文并拒绝返回（迟到的秘密不得流出）。
   */
  private async unwrapSecret(id: string, aad: Uint8Array, label: string): Promise<Uint8Array | null> {
    this.ensureUsable();
    const record = await this.get<WrappedStaticRecord>(id);
    this.ensureUsable();
    if (!record) return null;
    const kek = await this.get<CryptoKey>(KEK_RECORD);
    this.ensureUsable();
    if (!kek) throw new KeyStoreError('noise key-encryption key missing');
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(
        await this.subtle.decrypt({ name: 'AES-GCM', iv: record.iv, additionalData: toArrayBuffer(aad) }, kek, record.ciphertext),
      );
    } catch {
      throw new KeyStoreError(`cannot unwrap ${label}`);
    }
    if (this.revokedFlag) {
      wipe(plain);
      throw new KeyStoreError('device has been revoked');
    }
    return plain;
  }

  /** 以不可导出的 AES-GCM KEK 包裹 Noise 静态私钥后存入 IndexedDB。 */
  async storeNoiseStatic(privateKey: Uint8Array): Promise<void> {
    this.ensureUsable();
    if (privateKey.length !== 32) throw new KeyStoreError('X25519 private key must be 32 bytes');
    await this.wrapSecret(NOISE_STATIC_RECORD, NOISE_WRAP_AAD, privateKey);
  }

  /** 解包 Noise 静态私钥；调用方用完须 wipe()。 */
  async loadNoiseStatic(): Promise<Uint8Array | null> {
    return this.unwrapSecret(NOISE_STATIC_RECORD, NOISE_WRAP_AAD, 'noise static key');
  }

  /** 中继 mailboxAuthKey（配对握手哈希派生，32 B）：与 Noise 静态私钥同一 KEK 包裹、不同 AAD。 */
  async storeMailboxKey(key: Uint8Array): Promise<void> {
    this.ensureUsable();
    if (key.length !== 32) throw new KeyStoreError('mailbox auth key must be 32 bytes');
    await this.wrapSecret(MAILBOX_KEY_RECORD, MAILBOX_WRAP_AAD, key);
  }

  /** 解包 mailboxAuthKey；未配置中继时返回 null。调用方用完须 wipe()。 */
  async loadMailboxKey(): Promise<Uint8Array | null> {
    return this.unwrapSecret(MAILBOX_KEY_RECORD, MAILBOX_WRAP_AAD, 'mailbox auth key');
  }

  async storeSessionTicket(ticket: SessionTicket): Promise<void> {
    if (!Number.isSafeInteger(ticket.afterSeq) || ticket.afterSeq < 0) {
      throw new KeyStoreError('afterSeq must be a non-negative safe integer');
    }
    await this.put(SESSION_TICKET_RECORD, { ...ticket });
  }

  async loadSessionTicket(): Promise<SessionTicket | null> {
    this.ensureUsable();
    return (await this.get<SessionTicket>(SESSION_TICKET_RECORD)) ?? null;
  }

  async storeWebAuthnCredential(credential: WebAuthnCredentialRecord): Promise<void> {
    await this.put(WEBAUTHN_CREDENTIAL_RECORD, { credId: credential.credId, rpId: credential.rpId });
  }

  async loadWebAuthnCredential(): Promise<WebAuthnCredentialRecord | null> {
    this.ensureUsable();
    return (await this.get<WebAuthnCredentialRecord>(WEBAUTHN_CREDENTIAL_RECORD)) ?? null;
  }

  /** 已存记录的标识（诊断与测试用，不含任何密钥材料）。 */
  async recordIds(): Promise<string[]> {
    const tx = this.db.transaction(STORE, 'readonly');
    const keys = await request(tx.objectStore(STORE).getAllKeys());
    return keys.map(String).sort();
  }

  /**
   * 擦除本机全部记录（签名密钥、KEK 与包裹的 Noise 静态私钥、会话票据、WebAuthn 凭据缓存）：
   * 只在 clear() 所在事务提交（oncomplete）后兑现；事务中止或出错即拒绝（调用方据此显式报错，绝不假成功）。
   */
  async wipe(): Promise<void> {
    await this.write((store) => store.clear());
  }

  close(): void {
    this.db.close();
  }
}

/** 使用后覆写解包出的私钥。 */
export function discardSecret(bytes: Uint8Array | null): void {
  wipe(bytes);
}

// ── 吊销擦除 ───────────────────────────────────────────────────────────────────────

export interface RevocationReport {
  readonly signal: RevocationSignal;
  /** 执行失败的步骤数（失败不阻断其余步骤）。 */
  readonly failures: number;
  readonly completedAt: number;
}

type ImmediateStep = () => void;
type DurableStep = () => Promise<void>;

/**
 * 吊销擦除协调器：任一来源的吊销信号只生效一次。
 * revoke() 在返回 Promise 之前已同步完成全部「立即」步骤（拒签、覆写内存秘密、断链）。
 */
export class DeviceRevocation {
  private readonly secrets = new Set<Uint8Array>();
  private readonly immediate = new Set<ImmediateStep>();
  private readonly durable = new Set<DurableStep>();
  private readonly listeners = new Set<(report: RevocationReport) => void>();
  private signalValue: RevocationSignal | null = null;
  private result: Promise<RevocationReport> | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {}

  get revoked(): boolean {
    return this.signalValue !== null;
  }

  get signal(): RevocationSignal | null {
    return this.signalValue;
  }

  /** 登记一段内存秘密（会话密钥、解包后的私钥等）；吊销时就地覆写为 0。 */
  trackSecret(bytes: Uint8Array): () => void {
    if (this.revoked) {
      wipe(bytes);
      return () => undefined;
    }
    this.secrets.add(bytes);
    return () => this.secrets.delete(bytes);
  }

  /** 同步步骤（断开链路、销毁 Noise 传输态等）。吊销后登记的步骤立即执行。 */
  onImmediate(step: ImmediateStep): () => void {
    if (this.revoked) {
      runQuietly(step);
      return () => undefined;
    }
    this.immediate.add(step);
    return () => this.immediate.delete(step);
  }

  /** 异步步骤（清空 IndexedDB 等）。吊销后登记的步骤立即执行。 */
  onDurable(step: DurableStep): () => void {
    if (this.revoked) {
      void step().catch(() => undefined);
      return () => undefined;
    }
    this.durable.add(step);
    return () => this.durable.delete(step);
  }

  /** 擦除完成回调（测试与界面回到配对页用）；已完成则立即回调。 */
  onRevoked(listener: (report: RevocationReport) => void): () => void {
    if (this.result) {
      void this.result.then(listener);
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 把 KeyStore 接入擦除路径：立即拒签，随后清空全部持久记录。 */
  attachKeyStore(store: KeyStore): () => void {
    const detachImmediate = this.onImmediate(() => store.markRevoked());
    const detachDurable = this.onDurable(() => store.wipe());
    return () => {
      detachImmediate();
      detachDurable();
    };
  }

  /** 幂等吊销：首个信号生效，其后的信号直接返回同一结果。 */
  revoke(signal: RevocationSignal): Promise<RevocationReport> {
    if (this.result) return this.result;
    this.signalValue = signal;
    let failures = 0;
    for (const bytes of this.secrets) wipe(bytes);
    this.secrets.clear();
    for (const step of [...this.immediate]) if (!runQuietly(step)) failures += 1;
    this.immediate.clear();
    const durable = [...this.durable];
    this.durable.clear();
    this.result = Promise.allSettled(durable.map((step) => step())).then((outcomes) => {
      failures += outcomes.filter((outcome) => outcome.status === 'rejected').length;
      const report: RevocationReport = { signal, failures, completedAt: this.now() };
      for (const listener of [...this.listeners]) listener(report);
      return report;
    });
    return this.result;
  }
}

function runQuietly(step: ImmediateStep): boolean {
  try {
    step();
    return true;
  } catch {
    return false;
  }
}
