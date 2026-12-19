// Android Capacitor 壳平台（w2 §0.3；只经 index.ts 的动态 import() 加载，构建产物中为独立懒块 ≤ 30,000 B）：
// - kind 恒为 'android-shell'、serviceWorker 恒为 false；能力探测独立于身份：plugin 缺失、getCapabilities() 在
//   PLATFORM_HANDSHAKE_TIMEOUT_MS 内拒绝或超时、contract !== PLATFORM_BRIDGE_CONTRACT、Capacitor.getPlatform() !== 'android'
//   一律 fail-closed（common.ts 的 failClosedPlatform）；
// - WebAuthn：'webview'（路径 A）= navigator.credentials；'credential-manager'（路径 B）= publicKey 选项转 WebAuthn L3 JSON，
//   经 credentialsCreate / credentialsGet 往返后按 types.ts 的 JSON 子集严格校验，合成可被 crypto/webauthn.ts 的
//   parseRegistration / parseAssertion 原样消费的对象（字段缺失、type 非 public-key 或 publicKeyAlgorithm !== -7 →
//   INVALID_RESPONSE）；AbortSignal → credentialsCancel；'none' → UNAVAILABLE；
// - 推送（UnifiedPush）：subscribe(null) → no-key；pushEnable 返回 pending → 等 pushEndpoint 事件或 pushTakeEndpoint()
//   （{endpoint} 包络），30 s 内未得 → pending；no-distributor / denied / failed 原样映射；端点非 https:// → failed；
//   unsubscribe → pushDisable（限时）；onSubscriptionChange 订阅 pushEndpoint；
// - 分享：share = true → 'native-sheet'（双重闸通过后才调 plugin.share），否则可写剪贴板 → 'clipboard'，否则 'none'；
//   copy 一律在闸通过后经 navigator.clipboard.writeText；
// - lifecycle：onResume 订阅 resume；onOpenRoute 订阅 openRoute；启动时订阅一次 openRoute，只执行 location.hash = '#/inbox'。
// 不 import 任何 @capacitor/*：插件由原生层注入 globalThis.Capacitor.Plugins。

import {
  failClosedPlatform,
  noop,
  PlatformError,
  PUSH_UNSUBSCRIBE_TIMEOUT_MS,
  shareGate,
  storageAdapter,
  unavailable,
} from './common';
import {
  PLATFORM_BRIDGE_CONTRACT,
  PLATFORM_HANDSHAKE_TIMEOUT_MS,
  type CapacitorGlobalLike,
  type KordoxPlatform,
  type KordoxPlatformPlugin,
  type NativeCapabilities,
  type NativePushEndpoint,
  type PasskeyAdapter,
  type PlatformCapabilities,
  type PlatformErrorCode,
  type PluginListenerHandleLike,
  type PushAdapter,
  type PushSubscriptionWire,
  type ShareAdapter,
  type ShareMode,
  type ShareOutcome,
  type ShareRequest,
  type WebAuthnUnavailableReason,
} from './types';
import { clipboardCopy, pushSubscriptionWire } from './web';

/** pushEnable 返回 'pending' 后等待端点的上限（毫秒）。 */
const PUSH_ENDPOINT_WAIT_MS = 30_000;
/** ES256（路径 B 只接受该算法）。 */
const COSE_ALG_ES256 = -7;

const ERROR_CODES: ReadonlySet<string> = new Set<PlatformErrorCode>([
  'UNAVAILABLE',
  'CANCELLED',
  'NOT_ALLOWED',
  'INVALID_REQUEST',
  'INVALID_RESPONSE',
  'CONTRACT_MISMATCH',
  'BRIDGE_UNAVAILABLE',
  'INTERNAL',
]);
const WEBAUTHN_REASONS: ReadonlySet<string> = new Set<WebAuthnUnavailableReason>([
  'unsupported-runtime',
  'no-device-lock',
  'downgraded',
]);

/** 原生拒绝（error.code 取 PlatformErrorCode）→ PlatformError；未知码按 INTERNAL。 */
function platformErrorOf(error: unknown): PlatformError {
  if (error instanceof PlatformError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  return new PlatformError(typeof code === 'string' && ERROR_CODES.has(code) ? (code as PlatformErrorCode) : 'INTERNAL');
}

const invalidResponse = (): PlatformError => new PlatformError('INVALID_RESPONSE');

/** 订阅插件事件，返回同步的取消函数（句柄就绪后移除；订阅失败静默）。 */
function subscription(handle: Promise<PluginListenerHandleLike>): () => void {
  handle.catch(noop);
  return () => {
    handle.then((listener) => listener.remove()).catch(noop);
  };
}

// ── 握手 ────────────────────────────────────────────────────────────────────────

async function handshake(plugin: KordoxPlatformPlugin, g: typeof globalThis): Promise<NativeCapabilities | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const native = await Promise.race([
      plugin.getCapabilities(),
      new Promise<never>((_, reject) => {
        timer = globalThis.setTimeout(() => reject(new PlatformError('BRIDGE_UNAVAILABLE')), PLATFORM_HANDSHAKE_TIMEOUT_MS);
      }),
    ]);
    const capacitor = (g as { readonly Capacitor?: CapacitorGlobalLike }).Capacitor;
    if (native?.contract !== PLATFORM_BRIDGE_CONTRACT || capacitor?.getPlatform?.() !== 'android') return null;
    return native;
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

// ── base64url（路径 B 的 JSON 编解码；无填充） ───────────────────────────────────────

function toBase64Url(source: BufferSource): string {
  const bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return globalThis.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): ArrayBuffer {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw invalidResponse();
  const binary = globalThis.atob(text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '='));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

// ── 路径 B：WebAuthn L3 JSON ─────────────────────────────────────────────────────

type Json = Record<string, unknown>;

const record = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
const text = (value: unknown): value is string => typeof value === 'string' && value !== '';

const descriptor = (item: PublicKeyCredentialDescriptor): Json => ({
  type: item.type,
  id: toBase64Url(item.id),
  transports: item.transports,
});

/** PublicKeyCredentialCreationOptions → PublicKeyCredentialCreationOptionsJSON（undefined 成员由 JSON.stringify 略去）。 */
function creationRequestJson(options: PublicKeyCredentialCreationOptions): string {
  return JSON.stringify({
    rp: { ...options.rp },
    user: { id: toBase64Url(options.user.id), name: options.user.name, displayName: options.user.displayName },
    challenge: toBase64Url(options.challenge),
    pubKeyCredParams: options.pubKeyCredParams.map(({ type, alg }) => ({ type, alg })),
    timeout: options.timeout,
    excludeCredentials: options.excludeCredentials?.map(descriptor),
    authenticatorSelection: options.authenticatorSelection,
    attestation: options.attestation,
  });
}

/** PublicKeyCredentialRequestOptions → PublicKeyCredentialRequestOptionsJSON。 */
function requestRequestJson(options: PublicKeyCredentialRequestOptions): string {
  return JSON.stringify({
    challenge: toBase64Url(options.challenge),
    rpId: options.rpId,
    timeout: options.timeout,
    allowCredentials: options.allowCredentials?.map(descriptor),
    userVerification: options.userVerification,
  });
}

/** 路径 B 注册响应（PasskeyRegistrationJson）严格校验 → 可被 parseRegistration 原样消费的凭据对象。 */
function registrationFromJson(json: unknown): Credential {
  const credential = record(json);
  const response = record(credential?.response);
  const transports = response?.transports;
  if (
    !credential ||
    !response ||
    credential.type !== 'public-key' ||
    !text(credential.id) ||
    !text(credential.rawId) ||
    !text(response.clientDataJSON) ||
    !text(response.attestationObject) ||
    !text(response.publicKey) ||
    response.publicKeyAlgorithm !== COSE_ALG_ES256 ||
    !Array.isArray(transports) ||
    !transports.every((item) => typeof item === 'string')
  ) {
    throw invalidResponse();
  }
  const publicKey = fromBase64Url(response.publicKey);
  const list = [...(transports as string[])];
  return {
    id: credential.id,
    type: 'public-key',
    rawId: fromBase64Url(credential.rawId),
    response: {
      clientDataJSON: fromBase64Url(response.clientDataJSON),
      attestationObject: fromBase64Url(response.attestationObject),
      getPublicKey: () => publicKey,
      getPublicKeyAlgorithm: () => COSE_ALG_ES256,
      getTransports: () => [...list],
    },
  } as unknown as Credential;
}

/** 路径 B 断言响应（PasskeyAssertionJson）严格校验 → 可被 parseAssertion 原样消费的凭据对象。 */
function assertionFromJson(json: unknown): Credential {
  const credential = record(json);
  const response = record(credential?.response);
  if (
    !credential ||
    !response ||
    credential.type !== 'public-key' ||
    !text(credential.id) ||
    !text(credential.rawId) ||
    !text(response.clientDataJSON) ||
    !text(response.authenticatorData) ||
    !text(response.signature) ||
    !(response.userHandle === null || typeof response.userHandle === 'string')
  ) {
    throw invalidResponse();
  }
  return {
    id: credential.id,
    type: 'public-key',
    rawId: fromBase64Url(credential.rawId),
    response: {
      clientDataJSON: fromBase64Url(response.clientDataJSON),
      authenticatorData: fromBase64Url(response.authenticatorData),
      signature: fromBase64Url(response.signature),
      userHandle: response.userHandle === null ? null : fromBase64Url(response.userHandle),
    },
  } as unknown as Credential;
}

function credentialManager(plugin: KordoxPlatformPlugin): PasskeyAdapter {
  /** 一次路径 B 往返：中止即 credentialsCancel；原生拒绝 → PlatformError；响应不是 JSON → INVALID_RESPONSE。 */
  const ceremony = async (
    signal: AbortSignal | null | undefined,
    run: () => Promise<{ readonly responseJson: string }>,
  ): Promise<unknown> => {
    if (signal?.aborted) throw new PlatformError('CANCELLED');
    const cancel = (): void => {
      plugin.credentialsCancel().catch(noop);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let responseJson: unknown;
    try {
      ({ responseJson } = await run());
    } catch (error) {
      throw platformErrorOf(error);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    if (typeof responseJson !== 'string') throw invalidResponse();
    try {
      return JSON.parse(responseJson) as unknown;
    } catch {
      throw invalidResponse();
    }
  };
  return {
    async create(options) {
      if (!options.publicKey) throw new PlatformError('INVALID_REQUEST');
      const requestJson = creationRequestJson(options.publicKey);
      return registrationFromJson(await ceremony(options.signal, () => plugin.credentialsCreate({ requestJson })));
    },
    async get(options) {
      if (!options.publicKey) throw new PlatformError('INVALID_REQUEST');
      const requestJson = requestRequestJson(options.publicKey);
      return assertionFromJson(await ceremony(options.signal, () => plugin.credentialsGet({ requestJson })));
    },
  };
}

// ── 推送（UnifiedPush） ──────────────────────────────────────────────────────────

const wireOf = (endpoint: NativePushEndpoint | null | undefined): PushSubscriptionWire | null =>
  endpoint ? pushSubscriptionWire({ endpoint: endpoint.endpoint, keys: { p256dh: endpoint.p256dh, auth: endpoint.auth } }) : null;

function unifiedPush(plugin: KordoxPlatformPlugin): PushAdapter {
  /** pending 之后：先挂 pushEndpoint 监听，再取一次 pushTakeEndpoint()（端点可能已就绪）；30 s 内未得 → null。 */
  const awaitEndpoint = (): Promise<NativePushEndpoint | null> =>
    new Promise((resolve) => {
      let settled = false;
      let stop = noop;
      const finish = (endpoint: NativePushEndpoint | null): void => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timer);
        stop();
        resolve(endpoint);
      };
      const timer = globalThis.setTimeout(() => finish(null), PUSH_ENDPOINT_WAIT_MS);
      stop = subscription(plugin.addListener('pushEndpoint', (data) => finish(data)));
      plugin.pushTakeEndpoint().then(({ endpoint }) => {
        if (endpoint) finish(endpoint);
      }, noop);
    });
  return {
    async subscribe(applicationServerKey) {
      if (!applicationServerKey) return { kind: 'unavailable', outcome: 'no-key' };
      const { state } = await plugin.pushEnable({ vapidPublicKey: applicationServerKey });
      if (state === 'no-distributor' || state === 'denied' || state === 'failed') return { kind: 'unavailable', outcome: state };
      if (state !== 'pending') return { kind: 'unavailable', outcome: 'failed' };
      const endpoint = await awaitEndpoint();
      if (!endpoint) return { kind: 'unavailable', outcome: 'pending' };
      const wire = wireOf(endpoint);
      return wire ? { kind: 'subscription', subscription: wire } : { kind: 'unavailable', outcome: 'failed' };
    },
    async current() {
      return wireOf((await plugin.pushTakeEndpoint()).endpoint);
    },
    unsubscribe() {
      return new Promise<void>((resolve, reject) => {
        const timer = globalThis.setTimeout(
          () => reject(new PlatformError('INTERNAL', 'push unsubscribe was not confirmed')),
          PUSH_UNSUBSCRIBE_TIMEOUT_MS,
        );
        plugin
          .pushDisable()
          .then(
            ({ state }) => (state === 'unregistered' ? resolve() : reject(new PlatformError('INTERNAL'))),
            (error: unknown) => reject(platformErrorOf(error)),
          )
          .finally(() => globalThis.clearTimeout(timer));
      });
    },
    onSubscriptionChange(listener) {
      return subscription(
        plugin.addListener('pushEndpoint', (data) => {
          const wire = wireOf(data);
          if (wire) listener(wire);
        }),
      );
    },
  };
}

// ── 分享 ────────────────────────────────────────────────────────────────────────

function nativeShare(plugin: KordoxPlatformPlugin, native: boolean): ShareAdapter {
  const mode: ShareMode = native
    ? 'native-sheet'
    : typeof globalThis.navigator?.clipboard?.writeText === 'function'
      ? 'clipboard'
      : 'none';
  return {
    mode,
    async share(request: ShareRequest): Promise<ShareOutcome> {
      const closed = shareGate(request);
      if (closed) return closed;
      if (mode === 'none') return 'unavailable';
      if (mode === 'clipboard') return clipboardCopy(request);
      try {
        return (await plugin.share({ text: request.text as string })).shared ? 'shared' : 'unavailable';
      } catch (error) {
        return platformErrorOf(error).code === 'CANCELLED' ? 'dismissed' : 'failed';
      }
    },
    async copy(request: ShareRequest): Promise<ShareOutcome> {
      const closed = shareGate(request);
      if (closed) return closed;
      return mode === 'none' ? 'unavailable' : clipboardCopy(request);
    },
  };
}

// ── 装配 ────────────────────────────────────────────────────────────────────────

function capabilitiesOf(native: NativeCapabilities, share: ShareMode): PlatformCapabilities {
  const path = native.webauthn?.path;
  const reason = native.webauthn?.reason;
  return {
    kind: 'android-shell',
    webauthn:
      path === 'webview' || path === 'credential-manager'
        ? { path }
        : { path: 'none', reason: typeof reason === 'string' && WEBAUTHN_REASONS.has(reason) ? reason : 'unsupported-runtime' },
    push:
      native.push?.mode === 'unifiedpush'
        ? { mode: 'unifiedpush' }
        : { mode: 'none', reason: native.push?.reason === 'no-distributor' ? 'no-distributor' : 'unsupported' },
    share,
  };
}

export async function createAndroidShellPlatform(
  plugin?: KordoxPlatformPlugin,
  g: typeof globalThis = globalThis,
): Promise<KordoxPlatform> {
  const native = plugin ? await handshake(plugin, g) : null;
  if (!plugin || !native) return failClosedPlatform();
  const share = nativeShare(plugin, native.share === true);
  const capabilities = capabilitiesOf(native, share.mode);
  const webview = (): CredentialsContainer | undefined => g.navigator?.credentials;
  const credentials: PasskeyAdapter =
    capabilities.webauthn.path === 'webview'
      ? {
          create: (options) => webview()?.create(options) ?? unavailable(),
          get: (options) => webview()?.get(options) ?? unavailable(),
        }
      : capabilities.webauthn.path === 'credential-manager'
        ? credentialManager(plugin)
        : { create: unavailable, get: unavailable };
  const platform: KordoxPlatform = {
    kind: 'android-shell',
    capabilities,
    credentials,
    push: unifiedPush(plugin),
    share,
    storage: storageAdapter(),
    lifecycle: {
      onResume: (listener) => subscription(plugin.addListener('resume', () => listener())),
      onOpenRoute: (listener) =>
        subscription(
          plugin.addListener('openRoute', (data) => {
            if (data?.route === 'inbox') listener('inbox');
          }),
        ),
    },
    serviceWorker: false,
  };
  // 通知点按等原生入口：启动时订阅一次，只把路由固定到收件箱（不读取任何载荷内容）。
  platform.lifecycle.onOpenRoute(() => {
    if (g.location) g.location.hash = '#/inbox';
  });
  return platform;
}
