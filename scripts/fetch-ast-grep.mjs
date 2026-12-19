// Release staging is read-only with respect to the reviewed sidecar lock.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const version = '0.51.4';
// Independent review pins: https://github.com/ast-grep/ast-grep/releases/expanded_assets/0.51.4
const upstream = {
  'x86_64-pc-windows-msvc': '815abb95d923b4468dc5cae419b8e5af337de2622711cff51545539294114295',
  'aarch64-apple-darwin': '84f40ecf1732d4c3adf62a1a5e4b4d02f825f05cf82acdfcd71a85e7100fea2c',
  'x86_64-unknown-linux-gnu': 'd45e3e09868fe7feda84a8d3ea507529c651b5a251e4a39b628a4030180b02e1',
};
const targets = Object.keys(upstream);
const urlFor = (target) => 'https://github.com/ast-grep/ast-grep/releases/download/' + version + '/app-' + target + '.zip';
const suffix = (target) => target.includes('windows') ? '.exe' : '';
const sha = (data) => createHash('sha256').update(data).digest('hex');
const digest = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const maxArchive = 128 * 1024 * 1024;
const maxBinary = 512 * 1024 * 1024;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function validate(lock) {
  check(lock?.version === version && lock.license === 'MIT' && Object.keys(lock.assets ?? {}).length === targets.length, 'invalid lock');
  for (const target of targets) {
    const a = lock.assets[target];
    check(a?.url === urlFor(target) && digest(a.archiveSha256) && digest(a.binarySha256)
      && Number.isSafeInteger(a.archiveBytes) && a.archiveBytes > 0 && a.archiveBytes <= maxArchive, 'invalid lock asset: ' + target);
  }
}

// These release zips contain small sets of ASCII names, no ZIP64, links or split volumes.
// Check both names before asking a system extractor for just one member on stdout.
// Never let an archive supply a destination path, permissions or a link on disk.
function member(zip, name) {
  const end = zip.length - 22;
  check(end >= 0 && zip.readUInt32LE(end) === 0x06054b50 && !zip.readUInt16LE(end + 20)
    && !zip.readUInt32LE(end + 4), 'invalid ZIP');
  const count = zip.readUInt16LE(end + 10);
  let pos = zip.readUInt32LE(end + 16);
  const start = pos;
  check(count < 256 && count === zip.readUInt16LE(end + 8) && pos + zip.readUInt32LE(end + 12) === end, 'invalid ZIP directory');
  const seen = new Set();
  let selected;
  for (let i = 0; i < count; i++) {
    check(pos + 46 <= end && zip.readUInt32LE(pos) === 0x02014b50, 'invalid ZIP entry');
    const len = zip.readUInt16LE(pos + 28);
    const path = zip.toString('latin1', pos + 46, pos + 46 + len);
    const attr = zip.readUInt32LE(pos + 38);
    const kind = attr >>> 28;
    const dir = path.endsWith('/');
    check(/^(?!-)(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/?$/u.test(path)
      && !seen.has(path.toLowerCase()) && (!kind || kind === (dir ? 4 : 8))
      && !(attr & 0x400) && (dir || !(attr & 16)), 'unsafe or duplicate ZIP entry');
    seen.add(path.toLowerCase());
    const local = zip.readUInt32LE(pos + 42);
    check(local + 30 <= start && zip.readUInt32LE(local) === 0x04034b50 && zip.readUInt16LE(local + 26) === len
      && zip.toString('latin1', local + 30, local + 30 + len) === path
      && local + 30 + len + zip.readUInt16LE(local + 28) + zip.readUInt32LE(pos + 20) <= start
      && !(zip.readUInt16LE(pos + 8) & 1), 'invalid ZIP local header');
    if (path.split('/').at(-1) === name) {
      const size = zip.readUInt32LE(pos + 24);
      check(!selected && size > 0 && size <= maxBinary, 'ambiguous or invalid binary');
      selected = { path, size };
    }
    pos += 46 + len + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
  }
  check(pos === end && selected, 'missing binary');
  return selected;
}

function extract(zip, target) {
  const { path, size } = member(zip, 'ast-grep' + suffix(target));
  const platform = process.platform;
  // Git Bash can put GNU tar ahead of Windows' ZIP-capable bsdtar.
  const cmd = platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : platform === 'darwin' ? '/usr/bin/tar'
    : platform === 'linux' ? '/usr/bin/unzip' : null;
  check(cmd, 'unsupported extractor platform: ' + platform);
  const dir = mkdtempSync(join(tmpdir(), 'kdx-ast-'));
  try {
    const file = join(dir, 'release.zip');
    writeFileSync(file, zip, { flag: 'wx' });
    // Info-ZIP treats -- after the ZIP as another member. member() rejects option-like names.
    const args = platform === 'linux' ? ['-p', file, path] : ['-xOf', file, '--', path];
    const output = join(dir, 'member');
    const fd = openSync(output, 'wx');
    try {
      execFileSync(cmd, args, { stdio: ['ignore', fd, 'inherit'], timeout: 60_000, windowsHide: true });
    } finally {
      closeSync(fd);
    }
    check(statSync(output).size === size, 'invalid extracted size');
    return readFileSync(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function publish(path, bytes, executable = false) {
  const base = dirname(path);
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, '.ast-grep-'));
  try {
    const temp = join(dir, 'new');
    writeFileSync(temp, bytes, { flag: 'wx' });
    if (executable) chmodSync(temp, 0o755);
    renameSync(temp, path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function download(url, request, limit = maxArchive) {
  const res = await request(url, { signal: AbortSignal.timeout(120_000) });
  check(res.ok, 'HTTP ' + res.status + ': ' + url);
  const parts = [];
  let bytes = 0;
  for await (const chunk of res.body) {
    bytes += chunk.length;
    check(bytes <= limit, 'archiveBytes exceeded');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

export async function run(args, request = fetch, pins = upstream) {
  const { values } = parseArgs({ args, options: {
    'update-lock': { type: 'boolean' }, triple: { type: 'string' }, out: { type: 'string' },
    lock: { type: 'string', default: 'src-tauri/sidecars/ast-grep.lock.json' },
  } });
  const { triple, out, lock } = values;
  if (values['update-lock']) {
    check(!triple && !out, 'lock review and staging must be separate');
    const assets = {};
    for (const target of targets) {
      const url = urlFor(target);
      const zip = await download(url, request);
      const archiveSha256 = sha(zip);
      check(archiveSha256 === pins[target], 'upstream archiveSha256 mismatch: ' + target);
      const binarySha256 = sha(extract(zip, target));
      assets[target] = { url, archiveSha256, archiveBytes: zip.length, binarySha256 };
      console.log(target, JSON.stringify(assets[target]));
    }
    const updated = { version, license: 'MIT', assets };
    validate(updated);
    publish(lock, JSON.stringify(updated, null, 2) + '\n');
    return;
  }
  check(targets.includes(triple) && out, 'expected --triple <release target> --out <dir>');
  const manifest = JSON.parse(readFileSync(lock, 'utf8'));
  validate(manifest);
  const asset = manifest.assets[triple];
  check(asset.archiveSha256 === pins[triple], 'upstream archiveSha256 mismatch: ' + triple);
  const zip = await download(asset.url, request, asset.archiveBytes);
  check(zip.length === asset.archiveBytes, 'archiveBytes mismatch');
  check(sha(zip) === asset.archiveSha256, 'archiveSha256 mismatch');
  const binary = extract(zip, triple);
  check(sha(binary) === asset.binarySha256, 'binarySha256 mismatch');
  publish(join(out, 'ast-grep-' + triple + suffix(triple)), binary, !suffix(triple));
}

if (import.meta.main) {
  run(process.argv.slice(2)).catch((err) => {
    console.error('ast-grep:', err.message, err.cause?.message ?? '');
    process.exitCode = 1;
  });
}
