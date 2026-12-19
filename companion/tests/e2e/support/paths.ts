// E2E 路径、常量与子进程二进制定位（运行于 Node：Playwright 主进程、globalSetup 与各 worker）。
// - 一切产物（PWA 构建、报告、trace、证书、网关夹具目录、日志、时延数据）只落仓库根 target/ 下，绝不写入 companion/；
// - 二进制只认真实构建物：环境变量 KORDOX_RELAY_BIN / TEST_GATEWAY_BIN 优先，否则依次查 CARGO_TARGET_DIR、
//   relay/target（kordox-relay 为独立 workspace）与仓库根 target 下的 debug/；Windows 自动追加 .exe；缺失即抛错（不跳过）。

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COMPANION_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const REPO_ROOT = resolve(COMPANION_ROOT, '..');
export const TARGET_DIR = join(REPO_ROOT, 'target');
/** vite build 产物（companion/vite.config.ts 的 OUT_DIR）。 */
export const DIST_DIR = join(TARGET_DIR, 'companion-dist');
/** E2E 全部运行期输出的根目录（报告、trace、证书、日志、时延）。 */
export const E2E_DIR = join(TARGET_DIR, 'companion-e2e');
export const SETUP_FILE = join(E2E_DIR, 'setup.json');
export const TLS_DIR = join(E2E_DIR, 'tls');
export const HARNESS_DIR = join(E2E_DIR, 'harness');
export const RUN_DIR = join(E2E_DIR, 'run');
export const LOG_DIR = join(E2E_DIR, 'logs');
export const PID_DIR = join(E2E_DIR, 'pids');
export const METRICS_DIR = join(E2E_DIR, 'metrics');
export const RESULTS_DIR = join(E2E_DIR, 'results');
export const REPORT_DIR = join(E2E_DIR, 'report');

/** 构建期 WebAuthn RP ID（VITE_COMPANION_RP_ID）与 PWA 测试源的主机名。 */
export const RP_ID = 'pwa-preview.example.com';
export const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';

export type BinaryKind = 'relay' | 'gateway';

const BINARIES: Readonly<Record<BinaryKind, { readonly env: string; readonly file: string; readonly roots: readonly string[] }>> = {
  relay: {
    env: 'KORDOX_RELAY_BIN',
    file: `kordox-relay${EXE_SUFFIX}`,
    roots: [join(REPO_ROOT, 'relay', 'target'), TARGET_DIR],
  },
  gateway: {
    env: 'TEST_GATEWAY_BIN',
    file: `test_gateway${EXE_SUFFIX}`,
    roots: [TARGET_DIR],
  },
};

/** 已显式指定（环境变量）的二进制路径；未指定返回 null。 */
export function binaryOverride(kind: BinaryKind): string | null {
  const value = process.env[BINARIES[kind].env];
  return value ? resolve(value) : null;
}

/** 定位真实二进制；任何缺失一律抛错（E2E 失败而非跳过）。 */
export function locateBinary(kind: BinaryKind): string {
  const spec = BINARIES[kind];
  const override = binaryOverride(kind);
  if (override) {
    if (!existsSync(override)) throw new Error(`${spec.env} points to a missing ${spec.file}`);
    return override;
  }
  const roots = [process.env.CARGO_TARGET_DIR, ...spec.roots].filter((root): root is string => Boolean(root));
  for (const root of roots) {
    const candidate = join(resolve(root), 'debug', spec.file);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`missing ${spec.file}: build it with cargo or set ${spec.env} (searched ${roots.length} target directories)`);
}
