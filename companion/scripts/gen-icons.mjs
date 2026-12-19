#!/usr/bin/env node
// 生成 PWA 图标（只产出 .png）：深色底 + 浅色「K」字形，4×4 超采样抗锯齿。
// 用法：node scripts/gen-icons.mjs（输出到 public/icons/，结果确定、可复现）。

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

const OUT_DIR = fileURLToPath(new URL('../public/icons/', import.meta.url));
const BACKGROUND = [16, 19, 24];
const FOREGROUND = [232, 235, 240];
const ACCENT = [126, 162, 255];
const SAMPLES = 4;

/** 「K」字形（单位坐标），整体位于 80% 安全区内，适用于 maskable。 */
const STROKES = [
  { a: [0.33, 0.24], b: [0.33, 0.76], width: 0.1, color: FOREGROUND },
  { a: [0.38, 0.53], b: [0.69, 0.24], width: 0.1, color: FOREGROUND },
  { a: [0.45, 0.46], b: [0.71, 0.76], width: 0.1, color: ACCENT },
];

function segmentDistance(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function pixel(size, x, y) {
  const acc = [0, 0, 0];
  for (let sy = 0; sy < SAMPLES; sy += 1) {
    for (let sx = 0; sx < SAMPLES; sx += 1) {
      const u = (x + (sx + 0.5) / SAMPLES) / size;
      const v = (y + (sy + 0.5) / SAMPLES) / size;
      let color = BACKGROUND;
      for (const stroke of STROKES) {
        if (segmentDistance(u, v, stroke.a, stroke.b) <= stroke.width / 2) color = stroke.color;
      }
      for (let c = 0; c < 3; c += 1) acc[c] += color[c];
    }
  }
  return acc.map((value) => Math.round(value / (SAMPLES * SAMPLES)));
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      const [r, g, b] = pixel(size, x, y);
      raw.set([r, g, b, 255], row + 1 + x * 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT_DIR, { recursive: true });
for (const [name, size] of [
  ['icon-180.png', 180],
  ['icon-192.png', 192],
  ['icon-512.png', 512],
  ['icon-maskable-512.png', 512],
]) {
  const bytes = png(size);
  writeFileSync(join(OUT_DIR, name), bytes);
  console.log(`[gen-icons] ${name} ${size}x${size} ${bytes.length} B`);
}
