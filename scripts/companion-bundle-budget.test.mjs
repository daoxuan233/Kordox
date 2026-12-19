// scripts/companion-bundle-budget.mjs 的夹具测试（node --test）。
// 每例在临时目录搭一个最小「仓库」：companion/package.json + target/companion-dist/（manifest、chunk 清单、产物文件）。
// 体积用随机字节控制（随机数据几乎不可压缩，gzip -9 后约等于原长 + 固定开销），以便精确越过或留在阈值内。

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { BUDGETS, detectTier } from './companion-bundle-budget.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'companion-bundle-budget.mjs');
const TIER_A_DEPS = { dependencies: { preact: '^10.26.0', '@preact/signals': '^2.0.0' } };
const TIER_A_DEV = { '@preact/preset-vite': '^2.10.0', '@testing-library/preact': '^3.2.4' };

const workspaces = [];
after(() => {
  for (const dir of workspaces) rmSync(dir, { recursive: true, force: true });
});

function write(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/**
 * 搭建夹具仓库。sizes 为随机字节数：entry / shared（入口的静态依赖）/ lazy（每个动态入口）/ css / sw。
 * modules 覆盖入口 chunk 的模块 ID；omit 列出不写入的必需产物；strayDist 在 companion/ 下建 dist/。
 */
function fixture({
  pkg = { ...TIER_A_DEPS, devDependencies: TIER_A_DEV },
  entry = 2_000,
  shared = 1_000,
  lazy = [1_000],
  css = 500,
  sw = 1_000,
  modules = ['src/main.tsx', 'src/app/store.ts', 'node_modules/preact/dist/preact.module.js'],
  omit = [],
  strayDist = false,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'companion-budget-'));
  workspaces.push(root);
  const dist = join(root, 'target', 'companion-dist');
  if (pkg !== null) write(join(root, 'companion', 'package.json'), `${JSON.stringify({ name: 'fixture', private: true, ...pkg }, null, 2)}\n`);
  if (strayDist) write(join(root, 'companion', 'dist', 'index.html'), '<!doctype html>');

  const manifest = {
    'index.html': {
      file: 'assets/index-a1.js',
      name: 'index',
      src: 'index.html',
      isEntry: true,
      imports: ['_shared-b2.js'],
      dynamicImports: lazy.map((_, i) => `src/screens/Lazy${i}.tsx`),
      css: ['assets/index-c3.css'],
    },
    '_shared-b2.js': { file: 'assets/shared-b2.js', name: 'shared' },
  };
  const chunks = [
    {
      fileName: 'assets/index-a1.js',
      name: 'index',
      isEntry: true,
      isDynamicEntry: false,
      imports: ['assets/shared-b2.js'],
      dynamicImports: lazy.map((_, i) => `assets/Lazy${i}-d${i}.js`),
      modules,
    },
    { fileName: 'assets/shared-b2.js', name: 'shared', isEntry: false, isDynamicEntry: false, imports: [], dynamicImports: [], modules: ['src/crypto/bytes.ts'] },
  ];
  write(join(dist, 'assets', 'index-a1.js'), randomBytes(entry));
  write(join(dist, 'assets', 'shared-b2.js'), randomBytes(shared));
  lazy.forEach((bytes, i) => {
    const file = `assets/Lazy${i}-d${i}.js`;
    manifest[`src/screens/Lazy${i}.tsx`] = { file, name: `Lazy${i}`, src: `src/screens/Lazy${i}.tsx`, isDynamicEntry: true, imports: ['index.html'] };
    chunks.push({ fileName: file, name: `Lazy${i}`, isEntry: false, isDynamicEntry: true, imports: ['assets/index-a1.js'], dynamicImports: [], modules: [`src/screens/Lazy${i}.tsx`] });
    write(join(dist, file), randomBytes(bytes));
  });
  write(join(dist, 'assets', 'index-c3.css'), randomBytes(css));
  write(join(dist, '.vite', 'manifest.json'), JSON.stringify(manifest));
  write(join(dist, '.vite', 'chunk-modules.json'), JSON.stringify({ version: 1, chunks }));
  const artifacts = {
    'index.html': '<!doctype html><title>fixture</title>',
    'sw.js': randomBytes(sw),
    'build-info.json': JSON.stringify({ schema: 'kordox.companion-build-info/1', buildHash: '0'.repeat(64), precache: ['index.html'] }),
  };
  for (const [name, content] of Object.entries(artifacts)) if (!omit.includes(name)) write(join(dist, name), content);
  return root;
}

function run(root, extra = []) {
  const result = spawnSync(process.execPath, [SCRIPT, '--root', root, '--json', ...extra], { encoding: 'utf8' });
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = null;
  }
  return { status: result.status, report, stdout: result.stdout, stderr: result.stderr };
}

const check = (report, id) => report.checks.find((item) => item.id === id);

describe('tier detection (exact package names over all dependency fields)', () => {
  it('detects tier A from preact / @preact/signals and passes a small build', () => {
    const { status, report } = run(fixture());
    assert.equal(status, 0);
    assert.equal(report.tier, 'A');
    assert.deepEqual(report.markers, { A: ['preact', '@preact/signals'], B: [] });
    assert.equal(report.budgets.entryJs, 80_000);
    assert.equal(report.pass, true);
  });

  it('detects tier B from react / react-dom / zustand', () => {
    const { status, report } = run(fixture({ pkg: { dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', zustand: '^5.0.0' } } }));
    assert.equal(status, 0);
    assert.equal(report.tier, 'B');
    assert.equal(report.budgets.entryJs, 140_000);
    assert.equal(report.budgets.totalJs, 260_000);
  });

  it('counts react-dom that only appears in devDependencies', () => {
    const { status, report } = run(fixture({ pkg: { devDependencies: { 'react-dom': '^19.0.0' } } }));
    assert.equal(status, 0);
    assert.equal(report.tier, 'B');
    assert.deepEqual(report.markers.B, ['react-dom']);
  });

  it('fails with exit 1 when preact and zustand coexist', () => {
    const { status, report, stderr } = run(fixture({ pkg: { dependencies: { preact: '^10.0.0' }, optionalDependencies: { zustand: '^5.0.0' } } }));
    assert.equal(status, 1);
    assert.equal(report.tier, 'conflict');
    assert.match(stderr, /双框架并存/);
  });

  it('exits 2 when no marker matches; @testing-library/preact and @preact/preset-vite are not tier-A markers', () => {
    const { status, report } = run(fixture({ pkg: { devDependencies: TIER_A_DEV, peerDependencies: { 'preact-render-to-string': '^6.0.0' } } }));
    assert.equal(status, 2);
    assert.equal(report.pass, false);
    assert.equal(detectTier({ devDependencies: TIER_A_DEV }).tier, 'none');
    assert.equal(detectTier({ dependencies: { '@preact/signals-core': '^1.0.0' } }).tier, 'none');
  });
});

describe('budgets', () => {
  it('fails when the entry static-import closure exceeds 80,000 B (entry + shared chunk)', () => {
    const { status, report } = run(fixture({ entry: 50_000, shared: 31_000 }));
    assert.equal(status, 1);
    const entry = check(report, 'entry-js');
    assert.deepEqual(entry.files, ['assets/index-a1.js', 'assets/shared-b2.js']);
    assert.ok(entry.gzip > 80_000);
    assert.equal(entry.pass, false);
  });

  it('fails when total JS exceeds 200,000 B even though every lazy chunk is within budget', () => {
    const { status, report } = run(fixture({ lazy: Array.from({ length: 8 }, () => 28_000) }));
    assert.equal(status, 1);
    assert.equal(check(report, 'total-js').pass, false);
    assert.equal(check(report, 'entry-js').pass, true);
    assert.ok(report.lazyChunks.every((chunk) => chunk.pass));
  });

  it('fails a single lazy chunk above 30,000 B', () => {
    const { status, report } = run(fixture({ lazy: [1_000, 31_000] }));
    assert.equal(status, 1);
    assert.deepEqual(
      report.lazyChunks.map((chunk) => [chunk.file, chunk.pass]),
      [
        ['assets/Lazy0-d0.js', true],
        ['assets/Lazy1-d1.js', false],
      ],
    );
  });

  it('fails CSS above 16,000 B', () => {
    const { status, report } = run(fixture({ css: 16_500 }));
    assert.equal(status, 1);
    assert.equal(check(report, 'css').pass, false);
  });

  it('fails sw.js above 8,000 B', () => {
    const { status, report } = run(fixture({ sw: 8_200 }));
    assert.equal(status, 1);
    assert.equal(check(report, 'sw').pass, false);
    assert.ok(!check(report, 'total-js').files.includes('sw.js'));
  });

  it('tier B only warns between the 120,000 B target and the 140,000 B limit', () => {
    const tierB = { dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } };
    const warned = run(fixture({ pkg: tierB, entry: 125_000, shared: 100 }));
    assert.equal(warned.status, 0);
    assert.equal(check(warned.report, 'entry-js').warn, true);
    assert.equal(warned.report.warnings.length, 1);
    assert.match(warned.stderr, /WARN/);
    const failed = run(fixture({ pkg: tierB, entry: 141_000, shared: 100 }));
    assert.equal(failed.status, 1);
    assert.equal(check(failed.report, 'entry-js').pass, false);
  });

  it('keeps the documented thresholds', () => {
    assert.deepEqual(BUDGETS.A, { entryJs: 80_000, entryJsTarget: null, totalJs: 200_000 });
    assert.deepEqual(BUDGETS.B, { entryJs: 140_000, entryJsTarget: 120_000, totalJs: 260_000 });
    assert.deepEqual(BUDGETS.common, { lazyChunk: 30_000, css: 16_000, sw: 8_000 });
  });
});

describe('isolation', () => {
  for (const id of ['../src/main.tsx', '../relay/src/main.rs', '../crates/arr-ccp/src/lib.rs']) {
    it(`fails when a chunk bundles a module outside companion/ (${id})`, () => {
      const { status, report } = run(fixture({ modules: ['src/main.tsx', id] }));
      assert.equal(status, 1);
      assert.deepEqual(report.outOfRootModules, [{ chunk: 'assets/index-a1.js', id }]);
    });
  }

  it('fails when companion/dist/ exists in the repository', () => {
    const { status, report } = run(fixture({ strayDist: true }));
    assert.equal(status, 1);
    assert.ok(report.violations.some((item) => item.includes('companion/dist')));
  });

  for (const name of ['index.html', 'sw.js', 'build-info.json']) {
    it(`exits 2 when ${name} is missing from target/companion-dist`, () => {
      const { status, stderr } = run(fixture({ omit: [name] }));
      assert.equal(status, 2);
      assert.match(stderr, new RegExp(name.replace('.', '\\.')));
    });
  }

  it('exits 2 without companion/package.json or with an unknown flag', () => {
    assert.equal(run(fixture({ pkg: null })).status, 2);
    const unknown = spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8' });
    assert.equal(unknown.status, 2);
  });

  it('prints a human-readable table without --json', () => {
    const root = fixture();
    const result = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /PASS {2}入口 JS/);
    assert.match(result.stdout, /预算档 A/);
  });
});
