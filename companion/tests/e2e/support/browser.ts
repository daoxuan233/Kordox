// Chromium 与 CDP：
// - 启动参数：--host-resolver-rules 把 pwa-preview.example.com 映射到回环；--ignore-certificate-errors-spki-list
//   只信任运行期生成的那一个 SPKI（PWA 静态源、网关 Tailnet WSS 与中继回环 WSS 终结端点共用）——不用 ignoreHTTPSErrors
//   （证书错误态会使 WebAuthn 与 Service Worker 被拒）；
// - 虚拟认证器：WebAuthn.enable + addVirtualAuthenticator{ctap2, internal, residentKey, UV}；负例经 setUserVerified /
//   getCredentials / removeCredential / addCredential 切换 UV、构造错 RP ID 与计数器回退；
// - Service Worker：ServiceWorker.enable 取注册号，deliverPushMessage 投递合成推送载荷；
// - 页内驱动：/__e2e__/harness.js 以同源 <script> 注入，Node 侧经 page.evaluate 按名调用（入参 / 出参均为 JSON）。

import { chromium, type Browser, type CDPSession, type Page } from '@playwright/test';
import type { HarnessApi } from './harness/api';
import { RP_ID } from './paths';

/**
 * Chromium 受限端口表中落在临时端口区间（≥ 1024）的端口：test_gateway 与其中继终结端点在回环上随机取端口，
 * 落到这些端口时浏览器会以 ERR_UNSAFE_PORT 拒绝——显式放行，避免随机端口导致的偶发失败。
 */
const EPHEMERAL_RESTRICTED_PORTS = [1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080];

export async function launchChromium(spkiPin: string): Promise<Browser> {
  return chromium.launch({
    // 完整 Chromium（新 headless）：chromium-headless-shell 在配置了系统代理的宿主机上不遵循 host-resolver-rules，
    // 测试源主机名会被送往代理而非回环；完整 Chromium 与真实浏览器同一网络栈（含 SW / 通知 / WebAuthn）。
    channel: 'chromium',
    headless: process.env.KORDOX_E2E_HEADED !== '1',
    // 全部连接只走回环：不经宿主机系统代理（代理会绕过 host-resolver-rules，使测试源与 WSS 端点不可达）。
    args: [
      `--host-resolver-rules=MAP ${RP_ID} 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${spkiPin}`,
      '--no-proxy-server',
      `--explicitly-allowed-ports=${EPHEMERAL_RESTRICTED_PORTS.join(',')}`,
    ],
  });
}

export interface VirtualCredential {
  readonly credentialId: string;
  readonly isResidentCredential: boolean;
  readonly rpId?: string;
  readonly privateKey: string;
  readonly userHandle?: string;
  readonly signCount: number;
}

export class VirtualAuthenticator {
  private constructor(
    readonly cdp: CDPSession,
    readonly authenticatorId: string,
  ) {}

  static async attach(page: Page): Promise<VirtualAuthenticator> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable', { enableUI: false });
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    return new VirtualAuthenticator(cdp, authenticatorId);
  }

  async setUserVerified(isUserVerified: boolean): Promise<void> {
    await this.cdp.send('WebAuthn.setUserVerified', { authenticatorId: this.authenticatorId, isUserVerified });
  }

  async credentials(): Promise<VirtualCredential[]> {
    const { credentials } = await this.cdp.send('WebAuthn.getCredentials', { authenticatorId: this.authenticatorId });
    return credentials as VirtualCredential[];
  }

  async only(): Promise<VirtualCredential> {
    const list = await this.credentials();
    if (list.length !== 1) throw new Error(`expected exactly one virtual credential, found ${list.length}`);
    return list[0];
  }

  async remove(credentialId: string): Promise<void> {
    await this.cdp.send('WebAuthn.removeCredential', { authenticatorId: this.authenticatorId, credentialId });
  }

  async add(credential: VirtualCredential): Promise<void> {
    await this.cdp.send('WebAuthn.addCredential', {
      authenticatorId: this.authenticatorId,
      credential: {
        credentialId: credential.credentialId,
        isResidentCredential: credential.isResidentCredential,
        rpId: credential.rpId,
        privateKey: credential.privateKey,
        userHandle: credential.userHandle,
        signCount: credential.signCount,
      },
    });
  }

  /** 以同一凭据 ID 与私钥、但较低的 signCount 替换已注册凭据（计数器回退注入）。 */
  async rollbackCounter(signCount: number): Promise<VirtualCredential> {
    const current = await this.only();
    await this.remove(current.credentialId);
    await this.add({ ...current, signCount });
    return current;
  }

  /** 在 run 期间把已注册凭据换成「同 ID、同私钥、另一 RP ID」的克隆，结束后恢复原凭据（计数延续）。 */
  async withForeignRp<T>(rpId: string, run: () => Promise<T>): Promise<T> {
    const original = await this.only();
    await this.remove(original.credentialId);
    await this.add({ ...original, rpId });
    try {
      return await run();
    } finally {
      const after = await this.credentials();
      const used = after.find((credential) => credential.credentialId === original.credentialId);
      if (used) await this.remove(used.credentialId);
      await this.add({ ...original, signCount: Math.max(original.signCount, used?.signCount ?? 0) });
    }
  }
}

export interface PushTarget {
  readonly cdp: CDPSession;
  readonly registrationId: string;
}

/** 取当前源已激活 SW 的注册号（ServiceWorker 域事件）。 */
export async function serviceWorkerRegistration(page: Page, origin: string, timeoutMs = 15_000): Promise<PushTarget> {
  const cdp = await page.context().newCDPSession(page);
  const scope = `${origin}/`;
  const found = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no service worker registration for the PWA scope')), timeoutMs);
    cdp.on('ServiceWorker.workerRegistrationUpdated', (event) => {
      const hit = event.registrations.find((registration) => registration.scopeURL === scope && !registration.isDeleted);
      if (hit) {
        clearTimeout(timer);
        resolve(hit.registrationId);
      }
    });
  });
  await cdp.send('ServiceWorker.enable');
  return { cdp, registrationId: await found };
}

export async function deliverPush(target: PushTarget, origin: string, data: string): Promise<void> {
  await target.cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId: target.registrationId, data });
}

type HarnessMethod = keyof HarnessApi;
type HarnessArgs<K extends HarnessMethod> = Parameters<HarnessApi[K]>;
type HarnessResult<K extends HarnessMethod> = Awaited<ReturnType<HarnessApi[K]>>;

/** 页内驱动的 Node 侧代理：按需以同源 <script> 注入，再按名调用。 */
export class HarnessClient {
  constructor(
    private readonly page: Page,
    private readonly origin: string,
  ) {}

  async inject(): Promise<void> {
    const present = await this.page.evaluate(() => typeof (window as unknown as { kordoxE2E?: unknown }).kordoxE2E === 'object');
    if (!present) await this.page.addScriptTag({ url: `${this.origin}/__e2e__/harness.js` });
  }

  async invoke<K extends HarnessMethod>(method: K, ...args: HarnessArgs<K>): Promise<HarnessResult<K>> {
    await this.inject();
    const result = await this.page.evaluate(
      async ([name, values]) => {
        const api = (window as unknown as { kordoxE2E: Record<string, (...items: unknown[]) => unknown> }).kordoxE2E;
        return (await api[name](...values)) as unknown;
      },
      [method, args as unknown[]] as [string, unknown[]],
    );
    return result as HarnessResult<K>;
  }
}
