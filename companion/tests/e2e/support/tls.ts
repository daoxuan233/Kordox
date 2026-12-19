// 运行期生成的测试 TLS 身份（ECDSA P-256 自签 X.509 v3）：仓库中不入库任何证书或私钥。
// - 同一身份同时用于：PWA 的 HTTPS 静态源、test_gateway 的 Tailnet WSS（tailnet.cert.der / tailnet.key.der）与
//   中继回环 WSS 终结端点（relay.cert.der / relay.key.der）——Chromium 只需信任这一个 SPKI 指纹；
// - 指纹口径与 test_gateway 就绪行一致：SHA-256(DER SPKI) 的标准 base64（--ignore-certificate-errors-spki-list）；
// - 证书 SAN 含 DNS:pwa-preview.example.com 与 IP:127.0.0.1；PEM 只在内存中由 KeyObject / X509Certificate 导出。

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TlsIdentity {
  readonly certDer: Buffer;
  /** PKCS#8 DER（test_gateway 的 *.key.der 口径）。 */
  readonly keyDer: Buffer;
  /** SHA-256(DER SPKI) 的标准 base64。 */
  readonly spkiPin: string;
}

export interface TlsPem {
  readonly cert: string;
  readonly key: string;
}

function encodeLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  if (length < 0x100) return Buffer.from([0x81, length]);
  if (length < 0x10000) return Buffer.from([0x82, length >> 8, length & 0xff]);
  throw new Error('DER element too long');
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), encodeLength(body.length), body]);
}

const sequence = (...parts: Buffer[]): Buffer => der(0x30, ...parts);
const objectId = (bytes: readonly number[]): Buffer => der(0x06, Buffer.from(bytes));

/** ecdsa-with-SHA256（1.2.840.10045.4.3.2）、commonName（2.5.4.3）、subjectAltName（2.5.29.17）。 */
const ECDSA_WITH_SHA256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02];
const COMMON_NAME = [0x55, 0x04, 0x03];
const SUBJECT_ALT_NAME = [0x55, 0x1d, 0x11];

export function generateIdentity(dnsNames: readonly string[], ipv4: readonly (readonly number[])[]): TlsIdentity {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const keyDer = privateKey.export({ type: 'pkcs8', format: 'der' });
  const algorithm = sequence(objectId(ECDSA_WITH_SHA256));
  const name = sequence(der(0x31, sequence(objectId(COMMON_NAME), der(0x0c, Buffer.from('Kordox E2E fixture', 'utf8')))));
  const validity = sequence(der(0x17, Buffer.from('240101000000Z', 'ascii')), der(0x17, Buffer.from('491231235959Z', 'ascii')));
  const altNames = sequence(
    ...dnsNames.map((dns) => der(0x82, Buffer.from(dns, 'ascii'))),
    ...ipv4.map((ip) => der(0x87, Buffer.from(ip))),
  );
  const extensions = der(0xa3, sequence(sequence(objectId(SUBJECT_ALT_NAME), der(0x04, altNames))));
  const serialBytes = randomBytes(12);
  serialBytes[0] = (serialBytes[0] & 0x7f) | 0x01;
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serialBytes),
    algorithm,
    name,
    validity,
    name,
    spki,
    extensions,
  );
  const signature = sign('sha256', tbs, privateKey);
  const certDer = sequence(tbs, algorithm, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  // 自检：Node 能解析且公钥与私钥成对（与 rustls with_single_cert 的成对校验同口径）。
  const parsed = new X509Certificate(certDer);
  if (!parsed.checkPrivateKey(privateKey)) throw new Error('generated certificate does not match its key');
  return { certDer, keyDer, spkiPin: createHash('sha256').update(spki).digest('base64') };
}

/** HTTPS 服务端所需 PEM（仅在内存中导出）。 */
export function toPem(identity: TlsIdentity): TlsPem {
  return {
    cert: new X509Certificate(identity.certDer).toString(),
    key: createPrivateKey({ key: identity.keyDer, format: 'der', type: 'pkcs8' }).export({ format: 'pem', type: 'pkcs8' }).toString(),
  };
}

const CERT_FILE = 'identity.cert.der';
const KEY_FILE = 'identity.key.der';

/** 写入 target/ 下的运行期身份（globalSetup 生成一次，worker 只读）。 */
export function saveIdentity(dir: string, identity: TlsIdentity): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CERT_FILE), identity.certDer);
  writeFileSync(join(dir, KEY_FILE), identity.keyDer);
}

export function loadIdentity(dir: string): TlsIdentity {
  const certPath = join(dir, CERT_FILE);
  const keyPath = join(dir, KEY_FILE);
  if (!existsSync(certPath) || !existsSync(keyPath)) throw new Error('runtime TLS identity is missing (globalSetup did not run)');
  const certDer = readFileSync(certPath);
  const keyDer = readFileSync(keyPath);
  const spki = new X509Certificate(certDer).publicKey.export({ type: 'spki', format: 'der' });
  return { certDer, keyDer, spkiPin: createHash('sha256').update(spki).digest('base64') };
}

/** 网关夹具目录内的 Tailnet 与中继终结端点身份（test_gateway --fixtures 读取的文件名）。 */
export function installGatewayIdentity(fixturesDir: string, identity: TlsIdentity): void {
  mkdirSync(fixturesDir, { recursive: true });
  for (const name of ['tailnet', 'relay']) {
    writeFileSync(join(fixturesDir, `${name}.cert.der`), identity.certDer);
    writeFileSync(join(fixturesDir, `${name}.key.der`), identity.keyDer);
  }
}
