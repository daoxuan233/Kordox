/**
 * M2-F01 · 自研零依赖 QR 编码器（ISO/IEC 18004 · Model 2，字节模式，版本 1–40，纠错 L / M / Q / H）。
 *
 * - 只做「字节串 → 模块矩阵 → SVG 路径」，不依赖任何第三方库（UI-4）；由「手机远程」页签的配对二维码懒块引用。
 * - 流程：字节模式分段 → 终止符与填充 → 按版本分块的 Reed–Solomon 纠错（GF(256)，本原多项式 0x11D）→ 交织 →
 *   功能图形（定位 / 分隔 / 定时 / 校正 / 格式 / 版本信息）→ 之字形放置 → 8 种掩模按规范罚分选最优（亦可指定）。
 * - 选版本：在 [minVersion, 40] 中取能容纳数据的最小版本；纠错等级保持调用方给定值（不自动提升）。
 */

export type QrEcc = 'L' | 'M' | 'Q' | 'H';

export interface QrOptions {
  /** 纠错等级，缺省 M。 */
  readonly ecc?: QrEcc;
  /** 最小版本（1–40），缺省 1。 */
  readonly minVersion?: number;
  /** 指定掩模（0–7）；缺省按罚分自动选择。 */
  readonly mask?: number;
}

export interface QrCode {
  readonly version: number;
  readonly ecc: QrEcc;
  readonly mask: number;
  /** 边长（模块数）= version * 4 + 17。 */
  readonly size: number;
  /** 行优先：modules[y * size + x] = 1 为深色模块。 */
  readonly modules: Uint8Array;
}

const ECC_ORDER: readonly QrEcc[] = ['L', 'M', 'Q', 'H'];
/** 格式信息中的纠错等级编码（L=01、M=00、Q=11、H=10）。 */
const ECC_FORMAT_BITS: Readonly<Record<QrEcc, number>> = { L: 1, M: 0, Q: 3, H: 2 };

/* 每块纠错码字数 / 纠错块数：下标 = 版本（0 位不用），按 L / M / Q / H 分行，以逗号分隔的紧凑串存放。 */
const ECC_PER_BLOCK = [
  '7,10,15,20,26,18,20,24,30,18,20,24,26,30,22,24,28,30,28,28,28,28,30,30,26,28,30,30,30,30,30,30,30,30,30,30,30,30,30,30',
  '10,16,26,18,24,16,18,22,22,26,30,22,22,24,24,28,28,26,26,26,26,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28,28',
  '13,22,18,26,18,24,18,22,20,24,28,26,24,20,30,24,28,28,26,30,28,30,30,30,30,28,30,30,30,30,30,30,30,30,30,30,30,30,30,30',
  '17,28,22,16,22,28,26,26,24,28,24,28,22,24,24,30,28,28,26,28,30,24,30,30,30,30,30,30,30,30,30,30,30,30,30,30,30,30,30,30',
].map((row) => [0, ...row.split(',').map(Number)]);
const EC_BLOCKS = [
  '1,1,1,1,1,2,2,2,2,4,4,4,4,4,6,6,6,6,7,8,8,9,9,10,12,12,12,13,14,15,16,17,18,19,19,20,21,22,24,25',
  '1,1,1,2,2,4,4,4,5,5,5,8,9,9,10,10,11,13,14,16,17,17,18,20,21,23,25,26,28,29,31,33,35,37,38,40,43,45,47,49',
  '1,1,2,2,4,4,6,6,8,8,8,10,12,16,12,17,16,18,21,20,23,23,25,27,29,34,34,35,38,40,43,45,48,51,53,56,59,62,65,68',
  '1,1,2,4,4,4,5,6,8,8,11,11,16,16,18,16,19,21,25,25,25,34,30,32,35,37,40,42,45,48,51,54,57,60,63,66,70,74,77,81',
].map((row) => [0, ...row.split(',').map(Number)]);

/** 某版本可放置数据（含纠错）的模块数：总面积减去全部功能图形与格式 / 版本信息。 */
function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    result -= (25 * align - 10) * align - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function dataCodewords(version: number, ecc: number): number {
  return Math.floor(rawDataModules(version) / 8) - ECC_PER_BLOCK[ecc][version] * EC_BLOCKS[ecc][version];
}

/** GF(256) 乘法（本原多项式 x^8 + x^4 + x^3 + x^2 + 1）。 */
function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 2);
  }
  return result;
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ (result.shift() as number);
    result.push(0);
    for (let i = 0; i < result.length; i++) result[i] ^= gfMul(divisor[i], factor);
  }
  return result;
}

/** 字节模式分段 → 码字序列（含终止符、补齐到字节与 0xEC / 0x11 交替填充）。 */
function buildCodewords(bytes: Uint8Array, version: number, ecc: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(4, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  const capacity = dataCodewords(version, ecc) * 8;
  push(0, Math.min(4, capacity - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
  return out;
}

/** 分块、计算各块纠错码字并按规范交织。 */
function interleave(data: readonly number[], version: number, ecc: number): number[] {
  const blocks = EC_BLOCKS[ecc][version];
  const eccLen = ECC_PER_BLOCK[ecc][version];
  const raw = Math.floor(rawDataModules(version) / 8);
  const shortBlocks = blocks - (raw % blocks);
  const shortLen = Math.floor(raw / blocks);
  const divisor = rsDivisor(eccLen);
  const all: number[][] = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const chunk = data.slice(k, k + shortLen - eccLen + (i < shortBlocks ? 0 : 1));
    k += chunk.length;
    const tail = rsRemainder(chunk, divisor);
    if (i < shortBlocks) chunk.push(0);
    all.push(chunk.concat(tail));
  }
  const out: number[] = [];
  for (let i = 0; i < all[0].length; i++) {
    all.forEach((block, j) => {
      if (i !== shortLen - eccLen || j >= shortBlocks) out.push(block[i]);
    });
  }
  return out;
}

function alignmentPositions(version: number, size: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < count; pos -= step) result.splice(1, 0, pos);
  return result;
}

const MASKS: ReadonlyArray<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

class Grid {
  readonly size: number;
  readonly modules: Uint8Array;
  readonly fixed: Uint8Array;
  constructor(size: number) {
    this.size = size;
    this.modules = new Uint8Array(size * size);
    this.fixed = new Uint8Array(size * size);
  }
  set(x: number, y: number, dark: boolean): void {
    this.modules[y * this.size + x] = dark ? 1 : 0;
    this.fixed[y * this.size + x] = 1;
  }
  get(x: number, y: number): number {
    return this.modules[y * this.size + x];
  }
}

function drawFormat(grid: Grid, ecc: QrEcc, mask: number): void {
  const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number): boolean => ((bits >>> i) & 1) !== 0;
  const n = grid.size;
  for (let i = 0; i <= 5; i++) grid.set(8, i, bit(i));
  grid.set(8, 7, bit(6));
  grid.set(8, 8, bit(7));
  grid.set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) grid.set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) grid.set(n - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) grid.set(8, n - 15 + i, bit(i));
  grid.set(8, n - 8, true);
}

function drawFunctionPatterns(grid: Grid, version: number, ecc: QrEcc): void {
  const n = grid.size;
  for (let i = 0; i < n; i++) {
    grid.set(6, i, i % 2 === 0);
    grid.set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [n - 4, 3],
    [3, n - 4],
  ]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < n && y >= 0 && y < n) grid.set(x, y, dist !== 2 && dist !== 4);
      }
    }
  }
  const align = alignmentPositions(version, n);
  const last = align.length - 1;
  align.forEach((ay, i) => {
    align.forEach((ax, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) grid.set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    });
  });
  drawFormat(grid, ecc, 0);
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      grid.set(a, b, dark);
      grid.set(b, a, dark);
    }
  }
}

function drawCodewords(grid: Grid, codewords: readonly number[]): void {
  const n = grid.size;
  let i = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? n - 1 - vert : vert;
        const at = y * n + x;
        if (!grid.fixed[at] && i < codewords.length * 8) {
          grid.modules[at] = (codewords[i >>> 3] >>> (7 - (i & 7))) & 1;
          i++;
        }
      }
    }
  }
}

function applyMask(grid: Grid, mask: number): void {
  const fn = MASKS[mask];
  for (let y = 0; y < grid.size; y++) {
    for (let x = 0; x < grid.size; x++) {
      const at = y * grid.size + x;
      if (!grid.fixed[at] && fn(x, y)) grid.modules[at] ^= 1;
    }
  }
}

/** 规范罚分（N1 = 3、N2 = 3、N3 = 40、N4 = 10）；行列外侧按浅色边界计。 */
function penalty(grid: Grid): number {
  const n = grid.size;
  let score = 0;
  const countFinder = (h: number[]): number => {
    const m = h[1];
    const core = m > 0 && h[2] === m && h[3] === m * 3 && h[4] === m && h[5] === m;
    return (core && h[0] >= m * 4 && h[6] >= m ? 1 : 0) + (core && h[6] >= m * 4 && h[0] >= m ? 1 : 0);
  };
  const addHistory = (length: number, h: number[]): void => {
    h.pop();
    h.unshift(h[0] === 0 ? length + n : length);
  };
  for (let pass = 0; pass < 2; pass++) {
    for (let a = 0; a < n; a++) {
      let color = 0;
      let run = 0;
      const history = [0, 0, 0, 0, 0, 0, 0];
      for (let b = 0; b < n; b++) {
        const cell = pass === 0 ? grid.get(b, a) : grid.get(a, b);
        if (cell === color) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score++;
        } else {
          addHistory(run, history);
          if (!color) score += countFinder(history) * 40;
          color = cell;
          run = 1;
        }
      }
      if (color) {
        addHistory(run, history);
        run = 0;
      }
      addHistory(run + n, history);
      score += countFinder(history) * 40;
    }
  }
  let dark = 0;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const c = grid.get(x, y);
      dark += c;
      if (x < n - 1 && y < n - 1 && c === grid.get(x + 1, y) && c === grid.get(x, y + 1) && c === grid.get(x + 1, y + 1)) {
        score += 3;
      }
    }
  }
  const total = n * n;
  return score + (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
}

/** 编码字符串（UTF-8）或字节串为 QR 码；数据超过版本 40 容量时抛错。 */
export function encodeQr(input: string | Uint8Array, options: QrOptions = {}): QrCode {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const ecc = options.ecc ?? 'M';
  const level = ECC_ORDER.indexOf(ecc);
  if (level < 0) throw new RangeError(`未知纠错等级：${String(ecc)}`);
  const mask = options.mask;
  if (mask !== undefined && !(Number.isInteger(mask) && mask >= 0 && mask <= 7)) throw new RangeError('掩模须为 0–7');
  let version = Math.max(1, Math.min(40, Math.floor(options.minVersion ?? 1)));
  const needBits = (v: number): number => 4 + (v < 10 ? 8 : 16) + bytes.length * 8;
  while (needBits(version) > dataCodewords(version, level) * 8) {
    if (version >= 40) throw new RangeError('数据超出 QR 版本 40 的容量');
    version++;
  }
  const size = version * 4 + 17;
  const grid = new Grid(size);
  drawFunctionPatterns(grid, version, ecc);
  drawCodewords(grid, interleave(buildCodewords(bytes, version, level), version, level));
  let chosen = mask ?? 0;
  if (mask === undefined) {
    let best = Infinity;
    for (let m = 0; m < 8; m++) {
      applyMask(grid, m);
      drawFormat(grid, ecc, m);
      const score = penalty(grid);
      if (score < best) {
        best = score;
        chosen = m;
      }
      applyMask(grid, m);
    }
  }
  applyMask(grid, chosen);
  drawFormat(grid, ecc, chosen);
  return { version, ecc, mask: chosen, size, modules: grid.modules };
}

/** 深色模块的 SVG 路径（每行相邻深色模块合并为一个矩形；坐标含 `margin` 个模块的静区偏移）。 */
export function qrSvgPath(code: QrCode, margin = 4): string {
  const parts: string[] = [];
  for (let y = 0; y < code.size; y++) {
    for (let x = 0; x < code.size; ) {
      if (!code.modules[y * code.size + x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < code.size && code.modules[y * code.size + x]) x++;
      parts.push(`M${start + margin} ${y + margin}h${x - start}v1h-${x - start}z`);
    }
  }
  return parts.join('');
}
