/// <reference types="vitest/config" />
import { isAbsolute, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import preact from '@preact/preset-vite';
import { defineConfig, type Plugin } from 'vite';

/** companion/ 根目录：相对路径（outDir、cacheDir）一律相对于它解析，与执行命令时的 cwd 无关。 */
const ROOT = fileURLToPath(new URL('.', import.meta.url));

/** 产物与缓存只落仓库根 target/ 下（禁止出现 companion/dist/）。 */
export const OUT_DIR = '../target/companion-dist';
export const CACHE_DIR = '../target/companion-vite-cache';

/** scripts/companion-bundle-budget.mjs 读取的 chunk → 模块清单（manifest 不含 chunk 内的模块列表）。 */
const CHUNK_MODULES_FILE = '.vite/chunk-modules.json';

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
 * 把每个 chunk 打包进去的模块 ID 写到 .vite/chunk-modules.json。
 * 模块 ID 一律相对 companion/ 根（正斜杠），越出根目录的模块保留 `..` 前缀，
 * 供预算脚本做模块越界断言；没有绝对路径的虚拟模块以 `virtual:` 前缀标出。
 */
function emitChunkModuleMap(): Plugin {
  let root = ROOT;
  const normalize = (id: string): string => {
    const clean = id.replace(/^\0+/, '').split('?')[0];
    if (!isAbsolute(clean)) return `virtual:${clean}`;
    return relative(root, clean).split('\\').join('/');
  };
  return {
    name: 'kordox-companion:emit-chunk-module-map',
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

export default defineConfig({
  root: ROOT,
  // 托管源由构建配置决定（M2-UD-01）；源码中不出现任何真实域名。
  base: process.env.KORDOX_COMPANION_BASE || '/',
  cacheDir: CACHE_DIR,
  envPrefix: ['VITE_'],
  clearScreen: false,
  plugins: [
    preact({ prefreshEnabled: !process.env.VITEST, reactAliasesEnabled: false }),
    emitChunkModuleMap(),
  ],
  build: {
    outDir: OUT_DIR,
    emptyOutDir: true,
    manifest: true,
    target: 'es2022',
    sourcemap: false,
    reportCompressedSize: true,
  },
  test: {
    environment: 'jsdom',
    include: ['tests/unit/**/*.test.{ts,tsx}'],
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
