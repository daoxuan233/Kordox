// Playwright 夹具：
// - worker 级：setup.json（globalSetup 产物）、运行期 TLS 身份、HTTPS 静态源（PWA 构建产物）、Chromium（只信任该 SPKI）；
// - 用例级 world：按需拉起真实 test_gateway / kordox-relay 子进程与浏览器上下文（含 CDP 虚拟认证器与页内驱动），
//   用例结束时逆序回收（失败时先截图到 target/companion-e2e/results/）。夹具参数一律以具名 worker 夹具为依赖。

import { test as base, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { HarnessClient, launchChromium, VirtualAuthenticator } from './browser';
import { TestGateway } from './gateway';
import { readSetup, type E2ESetup } from './global-setup';
import { TLS_DIR } from './paths';
import { startRelay, type RelayProcess } from './relay-process';
import { startStaticServer, type StaticServer } from './static-server';
import { loadIdentity, toPem, type TlsIdentity } from './tls';

export interface PwaClient {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly authenticator: VirtualAuthenticator;
  readonly harness: HarnessClient;
}

export interface World {
  readonly setup: E2ESetup;
  readonly identity: TlsIdentity;
  readonly origin: string;
  readonly server: StaticServer;
  startGateway(options?: { readonly label?: string; readonly relayUrl?: string; readonly seed?: number }): Promise<TestGateway>;
  startRelay(label: string): Promise<RelayProcess>;
  openPwa(options?: { readonly notifications?: boolean }): Promise<PwaClient>;
}

interface WorkerFixtures {
  e2eSetup: E2ESetup;
  e2eIdentity: TlsIdentity;
  e2eServer: StaticServer;
  e2eBrowser: Browser;
}

interface TestFixtures {
  world: World;
}

let labelSeq = 0;

export const test = base.extend<TestFixtures, WorkerFixtures>({
  e2eSetup: [
    async ({ playwright: _playwright }, provide) => {
      await provide(readSetup());
    },
    { scope: 'worker' },
  ],
  e2eIdentity: [
    async ({ e2eSetup }, provide) => {
      const identity = loadIdentity(TLS_DIR);
      if (identity.spkiPin !== e2eSetup.spkiPin) throw new Error('runtime TLS identity does not match setup.json');
      await provide(identity);
    },
    { scope: 'worker' },
  ],
  e2eServer: [
    async ({ e2eSetup, e2eIdentity }, provide) => {
      const server = await startStaticServer(toPem(e2eIdentity), { dist: e2eSetup.distDir, harness: e2eSetup.harnessDir });
      await provide(server);
      await server.close();
    },
    { scope: 'worker' },
  ],
  e2eBrowser: [
    async ({ e2eSetup }, provide) => {
      const browser = await launchChromium(e2eSetup.spkiPin);
      await provide(browser);
      await browser.close();
    },
    { scope: 'worker' },
  ],
  world: async ({ e2eSetup, e2eIdentity, e2eServer, e2eBrowser }, provide, testInfo) => {
    const cleanups: (() => Promise<void>)[] = [];
    const pages: Page[] = [];
    const world: World = {
      setup: e2eSetup,
      identity: e2eIdentity,
      origin: e2eServer.origin,
      server: e2eServer,
      async startGateway(options = {}) {
        labelSeq += 1;
        const gateway = await TestGateway.start({
          bin: e2eSetup.gatewayBin,
          label: `${options.label ?? 'gw'}-${testInfo.workerIndex}-${labelSeq}`,
          origin: e2eServer.origin,
          identity: e2eIdentity,
          relayUrl: options.relayUrl,
          seed: options.seed ?? 1,
        });
        if (gateway.ready.certs.tailnetSpki !== e2eIdentity.spkiPin) throw new Error('gateway tailnet SPKI differs from the runtime identity');
        cleanups.push(() => gateway.stop());
        return gateway;
      },
      async startRelay(label) {
        labelSeq += 1;
        const relay = await startRelay(e2eSetup.relayBin, `${label}-${testInfo.workerIndex}-${labelSeq}`);
        cleanups.push(() => relay.stop());
        return relay;
      },
      async openPwa(options = {}) {
        const context = await e2eBrowser.newContext({ serviceWorkers: 'allow', locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
        if (options.notifications) await context.grantPermissions(['notifications'], { origin: e2eServer.origin });
        cleanups.push(() => context.close());
        const page = await context.newPage();
        pages.push(page);
        const authenticator = await VirtualAuthenticator.attach(page);
        return { context, page, authenticator, harness: new HarnessClient(page, e2eServer.origin) };
      },
    };
    await provide(world);
    if (testInfo.status !== testInfo.expectedStatus) {
      for (const [index, page] of pages.entries()) {
        await page.screenshot({ path: testInfo.outputPath(`failure-${index}.png`), fullPage: true }).catch(() => undefined);
      }
    }
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined);
  },
});

export { expect } from '@playwright/test';
