// globalSetup（只执行一次）：
// ① cargo build --locked -p companion-test-gateway；② cargo build --locked --manifest-path relay/Cargo.toml
//    （二进制只构建一次；已经以 TEST_GATEWAY_BIN / KORDOX_RELAY_BIN 指定时不再构建）；构建失败或二进制缺失 → 失败；
// ③ VITE_COMPANION_RP_ID=pwa-preview.example.com npm run build → target/companion-dist/（含 sw.js、build-info.json）；
// ④ 运行期生成 TLS 身份（target/companion-e2e/tls/），不入库任何证书 / 私钥；
// ⑤ 以 vite 构建测试专用页内驱动包（target/companion-e2e/harness/harness.js，只供 E2E 注入，不进入产品构建）；
// ⑥ 写出 setup.json 供各 worker 读取。全部产物只在 target/ 下。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  binaryOverride,
  COMPANION_ROOT,
  DIST_DIR,
  E2E_DIR,
  HARNESS_DIR,
  LOG_DIR,
  locateBinary,
  METRICS_DIR,
  PID_DIR,
  REPO_ROOT,
  RP_ID,
  RUN_DIR,
  SETUP_FILE,
  TARGET_DIR,
  TLS_DIR,
} from './paths';
import { generateIdentity, saveIdentity } from './tls';

export interface E2ESetup {
  readonly gatewayBin: string;
  readonly relayBin: string;
  readonly spkiPin: string;
  readonly distDir: string;
  readonly harnessDir: string;
  readonly buildHash: string;
  readonly precache: readonly string[];
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env, shell = false): void {
  const result = spawnSync(command, [...args], { cwd, env, stdio: 'inherit', shell, windowsHide: true });
  if (result.error) throw new Error(`${command} could not start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${String(result.status)}`);
}

/** 回收上一次异常中断残留的子进程（PID 文件仍在即视为残留）。 */
export function reapLeftovers(): void {
  if (!existsSync(PID_DIR)) return;
  for (const name of readdirSync(PID_DIR)) {
    const pid = Number.parseInt(name, 10);
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid);
      } catch {
        // 已退出。
      }
    }
    rmSync(join(PID_DIR, name), { force: true });
  }
}

async function buildHarness(): Promise<void> {
  const { build } = await import('vite');
  await build({
    configFile: false,
    root: COMPANION_ROOT,
    logLevel: 'warn',
    publicDir: false,
    cacheDir: join(TARGET_DIR, 'companion-vite-cache-e2e'),
    build: {
      outDir: HARNESS_DIR,
      emptyOutDir: true,
      copyPublicDir: false,
      target: 'es2022',
      minify: false,
      sourcemap: false,
      reportCompressedSize: false,
      lib: {
        entry: join(COMPANION_ROOT, 'tests', 'e2e', 'support', 'harness', 'entry.ts'),
        formats: ['iife'],
        name: 'kordoxE2E',
        fileName: () => 'harness.js',
      },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  if (!existsSync(join(HARNESS_DIR, 'harness.js'))) throw new Error('E2E harness bundle was not produced');
}

export default async function globalSetup(): Promise<void> {
  reapLeftovers();
  for (const dir of [RUN_DIR, METRICS_DIR, LOG_DIR]) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  for (const dir of [E2E_DIR, RUN_DIR, METRICS_DIR, LOG_DIR, PID_DIR]) mkdirSync(dir, { recursive: true });

  const skipCargo = process.env.KORDOX_E2E_SKIP_CARGO === '1';
  if (!skipCargo && !binaryOverride('gateway')) {
    run('cargo', ['build', '--locked', '-p', 'companion-test-gateway'], REPO_ROOT);
  }
  if (!skipCargo && !binaryOverride('relay')) {
    run('cargo', ['build', '--locked', '--manifest-path', join('relay', 'Cargo.toml')], REPO_ROOT);
  }
  const gatewayBin = locateBinary('gateway');
  const relayBin = locateBinary('relay');

  const reuseDist = process.env.KORDOX_E2E_REUSE_DIST === '1' && existsSync(join(DIST_DIR, 'build-info.json'));
  if (!reuseDist) {
    run('npm run build', [], COMPANION_ROOT, { ...process.env, VITE_COMPANION_RP_ID: RP_ID }, true);
  }
  const info = JSON.parse(readFileSync(join(DIST_DIR, 'build-info.json'), 'utf8')) as { buildHash?: unknown; precache?: unknown };
  if (typeof info.buildHash !== 'string' || !Array.isArray(info.precache)) throw new Error('build-info.json is malformed');
  if (existsSync(join(COMPANION_ROOT, 'dist'))) throw new Error('companion/dist must never exist (PWA-1)');

  const identity = generateIdentity([RP_ID], [[127, 0, 0, 1]]);
  rmSync(TLS_DIR, { recursive: true, force: true });
  saveIdentity(TLS_DIR, identity);

  await buildHarness();

  const setup: E2ESetup = {
    gatewayBin,
    relayBin,
    spkiPin: identity.spkiPin,
    distDir: DIST_DIR,
    harnessDir: HARNESS_DIR,
    buildHash: info.buildHash,
    precache: info.precache.filter((item): item is string => typeof item === 'string'),
  };
  writeFileSync(SETUP_FILE, `${JSON.stringify(setup, null, 2)}\n`);
}

export function readSetup(): E2ESetup {
  if (!existsSync(SETUP_FILE)) throw new Error('E2E setup.json is missing (globalSetup did not run)');
  return JSON.parse(readFileSync(SETUP_FILE, 'utf8')) as E2ESetup;
}
