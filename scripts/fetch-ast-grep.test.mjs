import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { run } from './fetch-ast-grep.mjs';

const windows = 'x86_64-pc-windows-msvc';
const mac = 'aarch64-apple-darwin';
const linux = 'x86_64-unknown-linux-gnu';
const targets = [windows, mac, linux];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const payload = Buffer.from('synthetic release binary\n');

function archive(...names) {
  const files = [];
  const entries = [];
  let offset = 0;
  for (const name of names) {
    const path = Buffer.from(name);
    const bytes = deflateRawSync(payload);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(payload), 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(payload.length, 22);
    local.writeUInt16LE(path.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    local.copy(central, 6, 4);
    central.writeUInt16LE(name === 'link' ? 0o120777 : 0o100755, 40);
    central.writeUInt32LE(offset, 42);
    files.push(local, path, bytes);
    entries.push(central, path);
    offset += local.length + path.length + bytes.length;
  }
  const dir = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, dir, end]);
}

async function lab(t) {
  const root = mkdtempSync(join(tmpdir(), 'ast-test-'));
  const lock = join(root, 'lock.json');
  const out = join(root, 'binaries');
  const data = { [windows]: archive('sg.exe', 'ast-grep.exe'), [mac]: archive('ast-grep'), [linux]: archive('bin/ast-grep', 'sg') };
  const pins = Object.fromEntries(targets.map((target) => [target, sha(data[target])]));
  const server = createServer((req, res) => {
    const target = targets.find((v) => req.url === '/ast-grep/ast-grep/releases/download/0.51.4/app-' + v + '.zip');
    if (!target) res.writeHead(404);
    res.end(data[target]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const request = (url, init) => fetch(url.replace('https://github.com', 'http://127.0.0.1:' + server.address().port), init);
  const update = () => run(['--update-lock', '--lock', lock], request, pins);
  const stage = (target, fetchArchive = request) => run(['--triple', target, '--out', out, '--lock', lock], fetchArchive, pins);
  return { data, pins, update, stage, lock, out, root };
}

test('HTTP review computes both hashes and atomically stages one executable per target', async (t) => {
  const { update, lock, data, stage, out } = await lab(t);
  await update();
  const manifest = JSON.parse(readFileSync(lock));
  assert.deepEqual(Object.keys(manifest.assets), targets);
  for (const target of targets) {
    const a = manifest.assets[target];
    assert.equal(a.archiveBytes, data[target].length);
    assert.equal(a.archiveSha256, sha(data[target]));
    assert.equal(a.binarySha256, sha(payload));
    await stage(target);
    const file = join(out, 'ast-grep-' + target + (target === windows ? '.exe' : ''));
    assert.deepEqual(readFileSync(file), payload);
    if (target !== windows && process.platform !== 'win32') assert.ok(statSync(file).mode & 0o111);
  }
  assert.equal(readdirSync(out).length, 3);
});

test('ZIP extraction ignores an extractor at the front of PATH', async (t) => {
  const { root, update, stage, out } = await lab(t);
  const savedPath = process.env.PATH;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });
  const command = process.platform === 'linux' ? 'unzip' : 'tar';
  // On Windows a non-PE .exe makes a bare-name lookup fail, like an incompatible tar.
  writeFileSync(join(root, process.platform === 'win32' ? 'tar.exe' : command), '#!/bin/sh\nexit 97\n', { mode: 0o755 });
  process.env.PATH = savedPath ? root + delimiter + savedPath : root;
  const versionArg = command === 'unzip' ? '-v' : '--version';
  assert.notEqual(spawnSync(command, [versionArg], { stdio: 'ignore' }).status, 0, 'fake extractor must shadow the bare command');
  await update();
  await stage(windows);
  assert.deepEqual(readFileSync(join(out, 'ast-grep-' + windows + '.exe')), payload);
});

test('unsafe, linked, missing, ambiguous and changed archives never replace a reviewed lock', async (t) => {
  const { data, pins, update, lock } = await lab(t);
  writeFileSync(lock, 'saved');
  data[windows] = archive('ast-grep.exe');
  await assert.rejects(update(), /upstream archiveSha256/);
  for (const entries of [['../outside'], ['C:/dir'], ['/absolute'], ['-flags/sg.exe'], ['link'], ['ast-grep.exe'], ['bin/ast-grep.exe'], ['sg']]) {
    data[windows] = archive(...(entries[0] === 'sg' ? [] : ['ast-grep.exe']), ...entries);
    pins[windows] = sha(data[windows]);
    await assert.rejects(update(), /ZIP|binary/);
    assert.equal(readFileSync(lock, 'utf8'), 'saved');
  }
});

test('archive verification precedes extraction; binary drift leaves no partial files', async (t) => {
  const { data, update, stage, lock, out } = await lab(t);
  await update();
  const good = data[linux];
  data[linux] = Buffer.from('bad zip');
  await assert.rejects(stage(linux), /archiveBytes/);
  data[linux] = Buffer.alloc(good.length);
  await assert.rejects(stage(linux), /archiveSha256/);
  data[linux] = good;
  const manifest = JSON.parse(readFileSync(lock));
  manifest.assets[linux].binarySha256 = sha('changed');
  writeFileSync(lock, JSON.stringify(manifest));
  await assert.rejects(stage(linux), /binarySha256/);
  assert.equal(existsSync(out), false);
});

test('staging rejects a lock archive digest that differs from the independent pin before download', async (t) => {
  const { update, stage, lock, out } = await lab(t);
  await update();
  const manifest = JSON.parse(readFileSync(lock));
  manifest.assets[windows].archiveSha256 = sha('changed');
  writeFileSync(lock, JSON.stringify(manifest));
  await assert.rejects(stage(windows, () => assert.fail('unexpected network access')), /upstream archiveSha256 mismatch/);
  assert.equal(existsSync(out), false);
});

test('CLI rejects a malformed pin in any target before network access', async (t) => {
  const { update, lock, out } = await lab(t);
  await update();
  const original = readFileSync(lock);
  for (const [key, value] of [['archiveBytes', 0], ['archiveBytes', 1.5], ['binarySha256', '<pending-online-fetch>'],
    ['archiveSha256', 'A'.repeat(64)], ['binarySha256', 'fff'], ['url', 'http://localhost/']]) {
    const manifest = JSON.parse(original);
    manifest.assets[mac][key] = value;
    writeFileSync(lock, JSON.stringify(manifest));
    const args = ['--triple', windows, '--out', out, '--lock', lock];
    await assert.rejects(run(args, () => assert.fail('unexpected network access')), /invalid lock asset/);
    const result = spawnSync(process.execPath, ['scripts/fetch-ast-grep.mjs', ...args], { stdio: 'ignore' });
    assert.equal(result.status, 1);
  }
});
