import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

/** companion/ 根目录：相对路径一律相对于它解析。 */
const ROOT = fileURLToPath(new URL('.', import.meta.url));

/**
 * Service Worker 独立构建：IIFE 单文件 sw.js。
 * outDir / cacheDir 必须显式写成与 vite.config.ts 相同的值（Vite 缺省值会落到 companion/dist/ 与
 * companion/node_modules/.vite）；emptyOutDir: false 保留先行完成的应用构建产物。
 */
export default defineConfig({
  root: ROOT,
  cacheDir: '../target/companion-vite-cache',
  publicDir: false,
  clearScreen: false,
  build: {
    outDir: '../target/companion-dist',
    emptyOutDir: false,
    copyPublicDir: false,
    target: 'es2022',
    sourcemap: false,
    minify: 'esbuild',
    lib: {
      entry: 'src/sw.ts',
      formats: ['iife'],
      name: 'kordoxCompanionSw',
      fileName: () => 'sw.js',
    },
    rollupOptions: {
      output: { inlineDynamicImports: true },
    },
  },
});
