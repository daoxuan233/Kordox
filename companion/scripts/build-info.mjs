#!/usr/bin/env node
// 构建后执行：对 target/companion-dist/ 下全部可部署文件求 SHA-256，写出 build-info.json：
//   { schema, buildHash, files: [{path, bytes, sha256}], precache: [...] }
// - buildHash = SHA-256（按路径排序的 "path\tsha256\n" 清单），不含时间戳，同一产物可复现；
// - precache 只列应用壳：index.html、入口 chunk 及其静态依赖、入口 CSS、manifest.webmanifest、icons/*.png；
// - 不计入 files：build-info.json 自身与 .vite/ 构建元数据。
// 用法：node scripts/build-info.mjs [--dist <dir>]（缺省为 ../target/companion-dist，相对本工程根）。
// 退出码：0 = 成功；2 = 产物缺失或清单不合法。

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const SCHEMA = 'kordox.companion-build-info/1';
const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUTPUT = 'build-info.json';

const slash = (value) => value.split('\\').join('/');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function* walk(dir, root) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = slash(relative(root, full));
    if (statSync(full).isDirectory()) {
      if (rel === '.vite') continue;
      yield* walk(full, root);
    } else if (rel !== OUTPUT) {
      yield rel;
    }
  }
}

/** manifest：入口 chunk + 静态 imports 闭包的 JS 与 CSS。 */
export function entryShellFiles(manifest) {
  const keys = Object.keys(manifest).filter((key) => manifest[key]?.isEntry === true);
  if (keys.length === 0) throw new Error('Vite manifest has no entry chunk');
  const seen = new Set();
  const stack = [...keys];
  const files = new Set();
  while (stack.length > 0) {
    const key = stack.pop();
    if (seen.has(key) || !manifest[key]) continue;
    seen.add(key);
    const entry = manifest[key];
    if (entry.file) files.add(slash(entry.file));
    for (const css of entry.css ?? []) files.add(slash(css));
    for (const next of entry.imports ?? []) stack.push(next);
  }
  return [...files].sort();
}

export function buildInfo(distDir) {
  for (const required of ['index.html', 'sw.js', join('.vite', 'manifest.json')]) {
    if (!existsSync(join(distDir, required))) throw new Error(`missing build output: ${slash(required)}`);
  }
  const files = [...walk(distDir, distDir)].map((path) => {
    const bytes = readFileSync(join(distDir, path));
    return { path, bytes: bytes.length, sha256: sha256(bytes) };
  });
  const listing = files.map((file) => `${file.path}\t${file.sha256}\n`).join('');
  const manifest = JSON.parse(readFileSync(join(distDir, '.vite', 'manifest.json'), 'utf8'));
  const known = new Set(files.map((file) => file.path));
  const precache = [
    'index.html',
    ...entryShellFiles(manifest),
    ...files.map((file) => file.path).filter((path) => path === 'manifest.webmanifest' || /^icons\/[\w.-]+\.png$/.test(path)),
  ];
  const unique = [...new Set(precache)].sort();
  const missing = unique.filter((path) => !known.has(path));
  if (missing.length > 0) throw new Error(`precache entries missing from dist: ${missing.join(', ')}`);
  return { schema: SCHEMA, buildHash: sha256(listing), files, precache: unique };
}

function main() {
  const { values } = parseArgs({ options: { dist: { type: 'string' } } });
  const distDir = resolve(values.dist ?? join(PROJECT_ROOT, '..', 'target', 'companion-dist'));
  const info = buildInfo(distDir);
  writeFileSync(join(distDir, OUTPUT), `${JSON.stringify(info, null, 2)}\n`, 'utf8');
  console.log(
    `[build-info] ${info.files.length} files, buildHash ${info.buildHash.slice(0, 16)}…, ` +
      `precache ${info.precache.length} shell resources -> ${slash(join(distDir, OUTPUT))}`,
  );
}

const entry = process.argv[1];
if (entry && resolve(entry) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`[build-info] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
