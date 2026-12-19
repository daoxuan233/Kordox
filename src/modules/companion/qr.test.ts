/**
 * M2-F01 · qr.ts 自研编码器的已知向量测试。
 *
 * 期望矩阵由两套独立的第三方实现离线生成后固化在本文件（测试运行时不依赖它们）：
 * - Nayuki `qrcodegen`（字节模式、不提升纠错等级）：全部向量的版本、自动掩模与逐模块矩阵；
 * - `segno`：额外核对「满容量 v10-L」向量（无填充码字），两者逐模块一致。
 * 每行以十六进制存放（行尾不足 4 位补 0），逐模块比对；另断言 qr.ts 源码零依赖（无任何 import）。
 */

import { describe, expect, it } from 'vitest';
import { encodeQr, qrSvgPath, type QrEcc } from './qr';

interface Vector {
  readonly name: string;
  readonly data: string;
  readonly ecc: QrEcc;
  readonly mask?: number;
  readonly version: number;
  readonly expectMask: number;
  /** 逐行十六进制，空格分隔。 */
  readonly rows: string;
}

/** 满容量 v10-L：271 字节小写字母序列（无终止符以外的填充码字）。 */
const FULL_V10_L = Array.from({ length: 271 }, (_, i) => String.fromCharCode(97 + ((i * 7) % 26))).join('');

const VECTORS: readonly Vector[] = [
  {
    name: 'URL · M',
    data: 'https://pwa-preview.example.com/pair#v=1',
    ecc: 'M',
    version: 3,
    expectMask: 3,
    rows: 'fea03bf8 82964a08 ba37b2e8 bae7dae8 ba2992e8 82323a08 feaaabf8 008a6000 b779f258 396e9b88 8a18c830 4dd68b88 4aad5060 d1e19f38 1fd4bb38 007b3e90 5a6aa5d0 71610970 83278920 202fe420 7b67dfe0 00e068f8 fe92bad0 82ae08c8 ba684fb8 bac5dcc8 bab45d28 824a88d0 fec53b50',
  },
  {
    name: 'UTF-8 · Q',
    data: '配对 demo-phone-1 · 192.0.2.10',
    ecc: 'Q',
    version: 4,
    expectMask: 6,
    rows: 'fe284e3f8 829528a08 ba1904ae8 ba832aae8 bae8c32e8 825012a08 feaaaabf8 00ef81000 5ea2e16d0 b0b9671f0 6aeb9b528 0c12272d0 e72f54770 e948fc838 ae0d78118 acbfe8ab8 33ad0bfc0 d1fe32a98 4bd5176b8 2cb75b2c8 96ca37c10 c995844c0 9a0c1afd0 a5339a570 db7e20f98 00876c8e0 fe49f9af0 82fac7888 bacb97fc8 bae682d68 ba5df4578 82977afb8 fe2992c00',
  },
  {
    name: 'v7+ version info · M',
    data: 'demo-phone-1@192.0.2.10;demo-phone-2@192.0.2.11;demo-phone-3@192.0.2.12;demo-phone-4@192.0.2.13;demo-phone-5@192.0.2.14;demo-phone-6@192.0.2.15',
    ecc: 'M',
    version: 8,
    expectMask: 2,
    rows: 'fe5f4102d8bf8 821337707fa08 bab854fad1ae8 babc4167692e8 bae17ff2442e8 82b16e3d72208 feaaaaaaaabf8 008c9a2bd2000 be73dbf45fbe0 c0c6401f1d7b0 7fdc492bf2888 204cf91fd0a98 b3a8b4866cb20 8db70586d96c0 bb1f7129e71f8 f5d9c56da73c8 8a5268f01c878 bd5fa25b45290 62bf4f2cb6188 cdca005aa7780 0e1d4fc36df70 c8d35493c8340 5fb913f4affe8 98bbb63ae48d0 2a8786b248af0 68d2d63b148d0 5ffb8bf573fc8 3449661cb2998 8e53a5e66dfe8 14b93cc6d9a20 b635c9c02e678 19edfafb81950 0ad13a72790b0 68bb60bb15b20 0603979053f88 9c31cde9d0188 3adeae644dce8 3df296a7c5020 4737804871278 7175b0aaa4c58 e230dff73dfb0 00a762229c8f0 fe3ed2bdf2ac8 82da5e3dd0888 ba8ed3e40afe8 badf0672c9cc8 baa975a1aa600 826aa0edc23c8 fe823c90585b8',
  },
  {
    name: 'H',
    data: 'demo-phone-2',
    ecc: 'H',
    version: 2,
    expectMask: 5,
    rows: 'fe86bf8 8242208 baf92e8 ba3cae8 baee2e8 826fa08 feaabf8 00c8000 0639aa8 c81a1c0 f7cee98 d0b47d8 a219748 9598160 b773db8 a412f28 ba59ff8 00a68e0 fe0daa8 82a38c8 ba5afb0 ba10228 ba30d48 820e248 fe5dd48',
  },
  {
    name: 'mask 0',
    data: 'demo-phone-1',
    ecc: 'L',
    mask: 0,
    version: 1,
    expectMask: 0,
    rows: 'fe2bf8 820a08 baa2e8 ba0ae8 ba5ae8 827208 feabf8 00a000 efae20 5df398 5bb5f8 88f910 4b5018 00b3b8 fec9f8 82e110 bae890 ba48b0 baefc8 82c450 fed118',
  },
  {
    name: 'mask 1',
    data: 'demo-phone-1',
    ecc: 'L',
    mask: 1,
    version: 1,
    expectMask: 1,
    rows: 'fefbf8 82da08 ba72e8 ba5ae8 ba8ae8 82a208 feabf8 00f000 e6ff98 08a6c8 0ee0a8 ddac40 1e0548 00e6e8 fe1ca8 82b440 ba3dc0 ba1de0 baba98 829100 fe8448',
  },
  {
    name: 'mask 2',
    data: 'demo-phone-1',
    ecc: 'L',
    mask: 2,
    version: 1,
    expectMask: 2,
    rows: 'fe4bf8 829208 ba42e8 ba92e8 ba3ae8 82ea08 feabf8 003800 fbcd50 98efe8 635670 4de560 73b390 00afc8 feaa70 827d60 ba8b18 bad4c0 ba8c40 82d820 feb290',
  },
  {
    name: 'mask 3',
    data: 'demo-phone-1',
    ecc: 'L',
    mask: 3,
    version: 1,
    expectMask: 3,
    rows: 'fecbf8 824a08 baaae8 ba92e8 bae2e8 820208 feabf8 006000 f2a4e8 98efe8 d78d18 9488d0 73b390 00f4a0 fe47c0 827d60 ba5070 bab970 ba8c40 828348 fedf20',
  },
  {
    name: 'mask 4',
    data: 'demo-phone-1',
    ecc: 'L',
    mask: 4,
    version: 1,
    expectMask: 4,
    rows: 'fe8bf8 82d208 bafae8 baaae8 ba7ae8 82aa08 feabf8 000000 ce0978 e928f0 ef6e90 c1dd80 027488 00e8d0 fe1290 82c580 bacc00 ba13d8 ba34a0 82e0c0 fef588',
  },
  {
    name: 'mask 5',
    data: 'demo-phone-1',
    ecc: 'L',
    mask: 5,
    version: 1,
    expectMask: 5,
    rows: 'fe7bf8 825208 ba42e8 baf2e8 babae8 822a08 feabf8 007800 c748c0 a00c60 635670 5da460 1e0548 00eec8 feaa70 829ee8 ba0b18 ba15c0 ba3a98 829920 feb290',
  },
  {
    name: 'mask 6',
    data: 'demo-phone-1',
    ecc: 'L',
    mask: 6,
    version: 1,
    expectMask: 6,
    rows: 'fefbf8 825208 ba62e8 ba72e8 ba2ae8 821a08 feabf8 00f800 da6a08 a00c60 47c438 5194a0 1e0548 00e8d0 fe0ee0 821ee8 ba9950 baa500 ba3a98 829f38 fe9600',
  },
  {
    name: 'mask 7',
    data: 'demo-phone-1',
    ecc: 'L',
    mask: 7,
    version: 1,
    expectMask: 7,
    rows: 'fe2bf8 82aa08 bab2e8 ba0ae8 bafae8 82e208 feabf8 008000 d33bb0 5df398 129168 ac6b58 4b5018 009728 fedbb0 826110 ba4c00 badaf8 ba6fc8 82e0c0 fec350',
  },
  {
    name: 'full capacity v10 · L (segno + qrcodegen)',
    data: FULL_V10_L,
    ecc: 'L',
    version: 10,
    expectMask: 2,
    rows: 'fe7a53df84673f8 82bea9a5aa09208 ba66095ef0ff2e8 ba85e9457e112e8 ba7e57bf84612e8 82b405636282208 feaaaaaaaaaabf8 006e0a62a0fe000 fb84f83f3a74550 a91217d70ce9da8 46275c79279ff70 8c5947cdd5eeaf0 87b5f9231857208 8c5653d615f1d98 979d38542a0f3f0 a841ed4cf0fefe8 4685e8211a75648 d9a257fe15f1d28 5a799c4ce287ff0 9487e7de83dc8e8 02c9e8613a74440 14e8178695f1ce8 be8376b8ee4a710 fdedc7ce83a8af8 ca7cf9237c10418 05de13c61d79c98 6fea673eea16fb0 58bf9923f0f88e8 4ac5e82b5c33a80 888c17e30ce88a8 6f82057ef287fb0 d0c131d083db3f8 f3aee82b7c32dc0 35ec17850ce8608 3a78efe67e4b4b0 b0e5103da1e9370 93f8e83f7c32d90 49ac13878469a40 aaa2456e3f87c60 2c1f11c1c58b370 63abe80b3a742c0 014c53a50ce8058 4279b0fe7a4a550 c5c75670839b2f8 bf11e84918565c8 d9fc17a49d78268 a6237e7e7bcbd50 f95a743ca1a9268 02a4f93f1856f90 00e417e215f98f8 fed75c6b3fc6af0 8276fca392a98e8 bac4f97f1874f98 bad053f815f07e0 bab3f681f317a20 82adfcdff6bd5e0 fe9be8517c32e10',
  },
];

function rowsOf(code: ReturnType<typeof encodeQr>): string[] {
  const rows: string[] = [];
  for (let y = 0; y < code.size; y++) {
    let bits = '';
    for (let x = 0; x < code.size; x++) bits += code.modules[y * code.size + x] ? '1' : '0';
    bits += '0'.repeat((4 - (bits.length % 4)) % 4);
    let hex = '';
    for (let i = 0; i < bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    rows.push(hex);
  }
  return rows;
}

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** node 内置模块以非字面量说明符动态导入（tsconfig 不引入 @types/node，与既有源码约束测试同一写法）。 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

describe('qr.ts · 已知向量逐模块一致', () => {
  it.each(VECTORS)('$name', (vector) => {
    const code = encodeQr(vector.data, { ecc: vector.ecc, mask: vector.mask });
    expect(code.version).toBe(vector.version);
    expect(code.size).toBe(vector.version * 4 + 17);
    expect(code.mask).toBe(vector.expectMask);
    expect(rowsOf(code)).toEqual(vector.rows.split(' '));
  });

  it('版本 ≥ 7 带版本信息块；满容量 v10 使用 16 位字符计数', () => {
    expect(VECTORS.some((vector) => vector.version >= 7)).toBe(true);
    expect(encodeQr(FULL_V10_L, { ecc: 'L' }).version).toBe(10);
    expect(encodeQr(`${FULL_V10_L}a`, { ecc: 'L' }).version).toBe(11);
  });
});

describe('qr.ts · 边界与 SVG', () => {
  it('非法参数与超容量数据抛错', () => {
    expect(() => encodeQr('x', { mask: 8 })).toThrow(RangeError);
    expect(() => encodeQr('x', { ecc: 'X' as QrEcc })).toThrow(RangeError);
    expect(() => encodeQr(new Uint8Array(2954), { ecc: 'L' })).toThrow(RangeError);
    expect(encodeQr(new Uint8Array(2953), { ecc: 'L' }).version).toBe(40);
  });

  it('minVersion 只抬高下限；字节串与等价字符串结果相同', () => {
    expect(encodeQr('demo-phone-1', { ecc: 'M', minVersion: 5 }).version).toBe(5);
    const text = encodeQr('pwa-preview.example.com', { ecc: 'Q' });
    const bytes = encodeQr(new TextEncoder().encode('pwa-preview.example.com'), { ecc: 'Q' });
    expect(Array.from(bytes.modules)).toEqual(Array.from(text.modules));
  });

  it('SVG 路径：按行合并深色游程，计入静区偏移，覆盖的模块数与矩阵一致', () => {
    const code = encodeQr('demo-phone-1', { ecc: 'L', mask: 0 });
    const path = qrSvgPath(code, 4);
    expect(path.startsWith('M4 4h7v1h-7z')).toBe(true);
    const covered = [...path.matchAll(/h(\d+)v1/g)].reduce((sum, match) => sum + Number(match[1]), 0);
    expect(covered).toBe(Array.from(code.modules).filter((value) => value === 1).length);
  });
});

describe('qr.ts · 零依赖', () => {
  it('源码不含任何 import / require（只用语言内置能力）', async () => {
    const source = await readSource('./qr.ts');
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\brequire\(|\bimport\(/);
  });
});
