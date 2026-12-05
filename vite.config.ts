/// <reference types="vitest/config" />
import { relative } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** Tauri 2 devUrl 固定为 http://localhost:1420（strictPort，端口被占用时直接失败而不是漂移）。 */
const DEV_PORT = 1420;

/** IPC mock 适配层所在目录；生产产物中出现任何来自此目录的模块即视为泄漏。 */
const IPC_MOCK_MODULE_RE = /[\\/]src[\\/]ipc[\\/]mock[\\/]/;

/**
 * M2-FE-06 · IMG-01 / FA-13：SVG 资产（12 张主题插画 + app-icon.svg）一律作为独立文件产出，绝不内联成 data: URL
 * （CSP img-src 不变；插画不计入入口 JS）。其余资产沿用 Vite 缺省阈值（返回 undefined = 4096 B 规则）。
 * Vite 6 的函数形式签名为 (filePath, content) => boolean | undefined：false = 不内联。
 */
const SVG_ASSET_RE = /\.svg(?:$|\?)/i;

/** fe-bundle-budget.mjs 读取的 chunk → 模块清单（manifest 本身不含 chunk 内的模块列表）。 */
const CHUNK_MODULES_FILE = '.vite/chunk-modules.json';

/**
 * 生产构建护栏（FA-12 的第一道闸）：mock 只允许在开发态经 src/ipc/client.ts 的 DEV 分支动态加载。
 * 第二道闸是构建后执行的 scripts/fe-assert-no-mock.mjs（扫描 dist/ 中的特征串）。
 */
function forbidIpcMockInProduction(): Plugin {
  return {
    name: 'arrangement:forbid-ipc-mock-in-production',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        const leaked = Object.keys(output.modules).find((id) => IPC_MOCK_MODULE_RE.test(id));
        if (leaked) {
          this.error(`IPC mock 模块泄漏进生产产物：${leaked}（chunk ${output.fileName}）`);
        }
      }
    },
  };
}

interface ChunkModuleRecord {
  fileName: string;
  name: string;
  isEntry: boolean;
  isDynamicEntry: boolean;
  facadeModuleId: string | null;
  imports: string[];
  dynamicImports: string[];
  modules: string[];
}

/**
 * FA-13 门禁数据源（M2-FE-06）：把每个 chunk 打包进去的模块 ID（相对项目根、正斜杠）写到
 * dist/.vite/chunk-modules.json。scripts/fe-bundle-budget.mjs 据此断言入口 chunk 及其静态依赖中
 * 不含 src/components/board/ 与 src/components/canvas/ 下的任何模块。只在 build 时生效，不影响 dev / vitest。
 */
function emitChunkModuleMap(): Plugin {
  let root = process.cwd();
  const normalize = (id: string): string => {
    const clean = id.replace(/^\0+/, '').split('?')[0];
    const rel = relative(root, clean);
    return (rel.startsWith('..') ? clean : rel).split('\\').join('/');
  };
  return {
    name: 'arrangement:emit-chunk-module-map',
    apply: 'build',
    configResolved(config) {
      root = config.root;
    },
    generateBundle(_options, bundle) {
      const chunks: ChunkModuleRecord[] = [];
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        chunks.push({
          fileName: output.fileName,
          name: output.name,
          isEntry: output.isEntry,
          isDynamicEntry: output.isDynamicEntry,
          facadeModuleId: output.facadeModuleId ? normalize(output.facadeModuleId) : null,
          imports: [...output.imports],
          dynamicImports: [...output.dynamicImports],
          modules: Object.keys(output.modules).map(normalize).sort(),
        });
      }
      chunks.sort((a, b) => a.fileName.localeCompare(b.fileName));
      this.emitFile({
        type: 'asset',
        fileName: CHUNK_MODULES_FILE,
        source: `${JSON.stringify({ version: 1, chunks }, null, 2)}\n`,
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // `npm run dev:mock` = `vite --mode mock`：跨平台等价于 VITE_IPC_MOCK=1（无需 .env 文件）。
  // 也可直接在 shell 中设置 VITE_IPC_MOCK=1 后运行 `npm run dev`（Vite 会读取进程环境中的 VITE_* 变量）。
  // Vite 在执行完本配置函数之后才调用 loadEnv，并会合并进程环境中的 VITE_* 变量，因此在这里写入即可生效。
  if (mode === 'mock') {
    process.env.VITE_IPC_MOCK = '1';
  }

  return {
    plugins: [react(), forbidIpcMockInProduction(), emitChunkModuleMap()],
    clearScreen: false,
    envPrefix: ['VITE_', 'TAURI_ENV_'],
    server: {
      port: DEV_PORT,
      strictPort: true,
      watch: {
        ignored: ['**/src-tauri/**', '**/target/**'],
      },
    },
    preview: {
      port: DEV_PORT,
      strictPort: true,
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      target: 'es2022',
      sourcemap: false,
      reportCompressedSize: true,
      // M2-FE-06 · FA-13：dist/.vite/manifest.json 供 scripts/fe-bundle-budget.mjs 识别入口与动态 chunk
      manifest: true,
      rollupOptions: {
        output: {
          // 保持无外部值依赖的 workflowModel 独立成 chunk，避免 WorkflowEditor 与 TopologyCanvas 互相牵连改写入口 key
          manualChunks: (id: string) => {
            if (/[\\/]src[\\/]components[\\/]canvas[\\/]workflowModel\.ts(?:$|\?)/.test(id)) {
              return 'workflow-model';
            }
            return undefined;
          },
        },
      },
      assetsInlineLimit: (filePath: string) => (SVG_ASSET_RE.test(filePath) ? false : undefined),
    },
    test: {
      environment: 'jsdom',
      include: ['src/**/*.test.{ts,tsx}'],
      restoreMocks: true,
      unstubEnvs: true,
    },
  };
});
