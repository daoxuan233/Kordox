// Playwright E2E（M2-P02 · ac1..ac4）：真实 test_gateway + kordox-relay 子进程、vite 构建产物上的已激活 SW、
// Chromium + CDP 虚拟认证器。纪律：retries 0、forbidOnly、单 worker（时延测量不与其他用例争用 CPU）；
// 报告 / trace / 截图 / 结果全部输出到仓库根 target/companion-e2e/，不入库。

import { join } from 'node:path';
import { defineConfig } from '@playwright/test';
import { E2E_DIR, REPORT_DIR, RESULTS_DIR } from './tests/e2e/support/paths';

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: /ac[1-4]\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 15 * 60_000,
  expect: { timeout: 20_000 },
  outputDir: RESULTS_DIR,
  globalSetup: './tests/e2e/support/global-setup.ts',
  globalTeardown: './tests/e2e/support/global-teardown.ts',
  reporter: [
    ['list'],
    ['json', { outputFile: join(E2E_DIR, 'report.json') }],
    ['html', { outputFolder: REPORT_DIR, open: 'never' }],
  ],
  use: {
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
