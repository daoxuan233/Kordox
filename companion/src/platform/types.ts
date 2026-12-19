// companion/src/platform/types.ts —— 平台适配层接口（M4-D00 R1 冻结，契约版本 1）。
//
// 浏览器 PWA 与 Android Capacitor 壳（companion-shell/）共用同一套 Preact 代码；平台差异只经本接口收口。
// 能力枚举与原生插件方法 / 事件表逐项对齐 M4-S01 §6.4（S01-D10）；主名按 F4-18，统一方案 §5.2 与 S01 的 Port 名在文末导出为别名。
// - 本文件只含类型与四个常量；只允许 import type（类型擦除后零字节）；不得 import 任何 @capacitor/*、companion-shell/**、
//   relay/** 或运行期模块。
// - 身份与能力分两步判定（F4-47）：先以原生宿主标记锁定 kind——一经判定为 'android-shell'，绝不回退 'browser'、绝不注册
//   Service Worker；再独立探测 KordoxPlatform 插件与 getCapabilities()，插件缺失、调用失败、超时或契约不符一律 fail-closed。
// - browser.ts 是现状行为的原样封装（零行为变化）；android-shell.ts 经注入的原生插件实现，按需动态导入。
// - 任何改动须另立任务卡，并同时修改 companion-shell/ 的原生插件实现与 PLATFORM_BRIDGE_CONTRACT。

import type { CredentialsApi } from '../crypto/webauthn';
import type { PushSubscription as WirePushSubscription } from '../ccp/bindings/PushSubscription';

/** 运行平台：浏览器 PWA，或 Android Capacitor 壳（M4 只有 Android 壳；任何原生宿主一律按壳处理）。 */
export type PlatformKind = 'browser' | 'android-shell';

/** 原生桥契约版本：getCapabilities().contract 必须严格等于此值，否则整壳 fail-closed。 */
export const PLATFORM_BRIDGE_CONTRACT = 1 as const;

/** 原生插件 ID：globalThis.Capacitor.Plugins[KORDOX_PLATFORM_PLUGIN]（由原生层注入，Web 包不 import @capacitor/core，S01-F8）。 */
export const KORDOX_PLATFORM_PLUGIN = 'KordoxPlatform' as const;

/** 壳 WebView 的 User-Agent 追加标记（capacitor.config.ts 的 appendUserAgent）；只用于身份判定，与插件是否注册无关。 */
export const KORDOX_SHELL_UA_MARKER = 'KordoxShell/1' as const;

/** getCapabilities() 的等待上限（毫秒）；超时按插件调用失败处理（fail-closed）。 */
export const PLATFORM_HANDSHAKE_TIMEOUT_MS = 3000 as const;

/** 平台层统一错误码（原生插件以 call.reject(message, code) 返回，JS 侧读取 error.code）。 */
export type PlatformErrorCode =
  | 'UNAVAILABLE'
  | 'CANCELLED'
  | 'NOT_ALLOWED'
  | 'INVALID_REQUEST'
  | 'INVALID_RESPONSE'
  | 'CONTRACT_MISMATCH'
  | 'BRIDGE_UNAVAILABLE'
  | 'INTERNAL';

// ── 能力枚举（逐项对齐 S01 §6.4）──

/** 'browser' = navigator.credentials；'webview' = 路径 A；'credential-manager' = 路径 B；'none' = 本设备不可用。 */
export type WebAuthnPath = 'browser' | 'webview' | 'credential-manager' | 'none';

/** S01 §6.4 的三项，加 'bridge-unavailable'（壳内插件缺失 / 调用失败 / 超时 / 契约不符，F4-47）。 */
export type WebAuthnUnavailableReason = 'unsupported-runtime' | 'no-device-lock' | 'downgraded' | 'bridge-unavailable';

export type PushMode = 'webpush' | 'unifiedpush' | 'none';

export type PushUnavailableReason = 'unsupported' | 'no-distributor' | 'bridge-unavailable';

/** 在 app/live-ui.ts 的 LivePushOutcome 之上追加 'no-distributor' 与 'pending'（S01 §6.4）。 */
export type PushOutcome =
  | 'registered'
  | 'unregistered'
  | 'unsupported'
  | 'denied'
  | 'no-key'
  | 'failed'
  | 'no-distributor'
  | 'pending';

export type ShareMode = 'web-share' | 'native-sheet' | 'clipboard' | 'none';

export interface PlatformCapabilities {
  readonly kind: PlatformKind;
  readonly webauthn: { readonly path: WebAuthnPath; readonly reason?: WebAuthnUnavailableReason };
  readonly push: { readonly mode: PushMode; readonly reason?: PushUnavailableReason };
  readonly share: ShareMode;
}

// ── Passkey（WebAuthn）──

/**
 * 就是 crypto/webauthn.ts 的 CredentialsApi：create / get 的返回值必须能被既有 parseRegistration 与断言解析原样消费
 * （rawId: ArrayBuffer；注册 response 提供 getPublicKey() / getPublicKeyAlgorithm() / getTransports()；断言 response 提供
 * authenticatorData / clientDataJSON / signature 三个 ArrayBuffer）。capabilities.webauthn.path === 'none' 时 create / get
 * 一律以 code = 'UNAVAILABLE' 拒绝，T2 / T3 入口显示“请在桌面确认”，T0 / T1 不受影响（R4-01）。
 */
export type PasskeyAdapter = CredentialsApi;

/** 路径 B 注册响应（WebAuthn L3 RegistrationResponseJSON 的最小子集；二进制一律 base64url 无填充）。 */
export interface PasskeyRegistrationJson {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string;
    readonly attestationObject: string;
    /** 91 B P-256 SPKI 的 base64url；缺失即 INVALID_RESPONSE（JS 侧不解析 CBOR）。 */
    readonly publicKey: string;
    /** 必须为 -7（ES256）。 */
    readonly publicKeyAlgorithm: number;
    readonly transports: readonly string[];
  };
}

/** 路径 B 断言响应（WebAuthn L3 AuthenticationResponseJSON 的最小子集）。 */
export interface PasskeyAssertionJson {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly userHandle: string | null;
  };
}

// ── 推送 ──

/** 与 CCP 线类型 PushSubscription 同形：endpoint 必须以 https:// 开头，keys.p256dh / keys.auth 为 base64url。 */
export type PushSubscriptionWire = WirePushSubscription;

export type SubscribeResult =
  | { readonly kind: 'subscription'; readonly subscription: PushSubscriptionWire }
  | { readonly kind: 'unavailable'; readonly outcome: Exclude<PushOutcome, 'registered' | 'unregistered'> };

/**
 * 推送只负责“本机侧”：取得 / 撤销订阅；push.register 仍由 live-ui.ts 以会话签名发送（逻辑不变）。
 * 载荷契约两端一致：明文 ≤ 64 B，计数解析与显示一律按 sw.ts 的 parsePushCount / renderPushNotification（w2 §0.6 共享向量）；
 * 通知只渲染计数，点开去向固定为 #/inbox（不读取任何载荷内容）。capabilities.push.mode === 'none' 时界面显示“推送未启用”。
 * 系统授权（Android 13+ 的 POST_NOTIFICATIONS）只在用户开启推送时由 subscribe 触发。
 */
export interface PushAdapter {
  /** applicationServerKey 为电脑下发的 VAPID 公钥（base64url）；为 null 时返回 { kind: 'unavailable', outcome: 'no-key' }。 */
  subscribe(applicationServerKey: string | null): Promise<SubscribeResult>;
  /** 当前本机订阅；无则 null。 */
  current(): Promise<PushSubscriptionWire | null>;
  /** 撤销本机订阅；沿用现状的限时语义，超时或失败以 PlatformErrorCode 拒绝（不静默假成功）。 */
  unsubscribe(): Promise<void>;
  /** UnifiedPush 端点轮换；浏览器实现为空操作。返回取消函数。 */
  onSubscriptionChange(listener: (subscription: PushSubscriptionWire) => void): () => void;
}

// ── 分享 / 复制（D-05：只由 reportState 驱动）──

export type ReportState = 'enabled' | 'disabled';

/** text 为宿主下发的纯事实文本（race.report.get 的 shareText 或 evidence.get 的 markdown），本端不得改写或补字。 */
export interface ShareRequest {
  readonly reportState: ReportState;
  readonly text: string | null;
  readonly title: string | null;
}

export type ShareOutcome = 'shared' | 'copied' | 'dismissed' | 'disabled' | 'unavailable' | 'failed';

/**
 * 双重闸：reportState !== 'enabled'、text 为 null 或空串时，share / copy 立即返回 'disabled'，且不得触达
 * navigator.share、navigator.clipboard、原生插件 KordoxPlatform.share 或任何网络 API（零外发，V4-05 ③）。
 * text 的 UTF-8 字节数超过 65,536 时返回 'failed'（不截断、不改写）；mode === 'none' 时返回 'unavailable'。
 */
export interface ShareAdapter {
  readonly mode: ShareMode;
  share(request: ShareRequest): Promise<ShareOutcome>;
  copy(request: ShareRequest): Promise<ShareOutcome>;
}

// ── 存储 ──

export type StoragePersistence = 'persisted' | 'best-effort' | 'unavailable';

/**
 * indexedDB() 是 KeyStore.open({ indexedDB }) 的唯一工厂来源；返回 null 与现状 'IndexedDB is unavailable' 同处理。
 * persist() 只在调用方显式调用时执行；浏览器实现不新增任何自动调用点（零行为变化）。
 */
export interface StorageAdapter {
  indexedDB(): IDBFactory | null;
  persist(): Promise<StoragePersistence>;
}

// ── 前后台与原生入口 ──

/** 浏览器实现两者皆为空操作（不注册任何监听，零行为变化，F4-17）；壳由原生 resume / openRoute 事件驱动。 */
export interface LifecycleAdapter {
  /** 回调内只允许触发既有 PathManager 重连与 afterSeq 补齐。 */
  onResume(listener: () => void): () => void;
  /** 通知点按等原生入口的固定路由；只有 'inbox'。 */
  onOpenRoute(listener: (route: 'inbox') => void): () => void;
}

// ── 平台聚合 ──

/**
 * getPlatform() 的返回值；capabilities 与各适配器行为必须一致。
 * serviceWorker：kind === 'android-shell' 时恒为 false（main.tsx 跳过 SW 注册）；浏览器为 'serviceWorker' in navigator。
 * fail-closed（F4-47）：kind === 'android-shell' 而插件缺失、getCapabilities() 拒绝或超时、contract !== PLATFORM_BRIDGE_CONTRACT、
 * 或 Capacitor.getPlatform() !== 'android' 时：webauthn = { path: 'none', reason: 'bridge-unavailable' }，
 * push = { mode: 'none', reason: 'bridge-unavailable' }，share = 'none'，serviceWorker = false；kind 仍为 'android-shell'。
 */
export interface KordoxPlatform {
  readonly kind: PlatformKind;
  readonly capabilities: PlatformCapabilities;
  readonly credentials: PasskeyAdapter;
  readonly push: PushAdapter;
  readonly share: ShareAdapter;
  readonly storage: StorageAdapter;
  readonly lifecycle: LifecycleAdapter;
  readonly serviceWorker: boolean;
}

// ── KordoxPlatform 原生插件契约（S01 §6.4 的 8 个方法 + 4 个事件，名称逐字一致）──

export interface PluginListenerHandleLike {
  remove(): Promise<void>;
}

/** getCapabilities() 的返回：S01 §6.4 字段 + contract（与 PLATFORM_BRIDGE_CONTRACT 比对）。 */
export interface NativeCapabilities {
  readonly contract: number;
  readonly sdkInt: number;
  readonly webauthn: { readonly path: WebAuthnPath; readonly reason?: WebAuthnUnavailableReason };
  readonly push: { readonly mode: PushMode; readonly reason?: PushUnavailableReason };
  readonly share: boolean;
}

export interface NativePushEndpoint {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

/** 全部方法只收一个 JSON 对象参数（或无参）、只返回 JSON 安全值；拒绝时 error.code 取 PlatformErrorCode。 */
export interface KordoxPlatformPlugin {
  getCapabilities(): Promise<NativeCapabilities>;
  /** 路径 B 注册：requestJson 为 WebAuthn L3 PublicKeyCredentialCreationOptionsJSON，原样交给 Credential Manager。 */
  credentialsCreate(options: { readonly requestJson: string }): Promise<{ readonly responseJson: string }>;
  /** 路径 B 断言：requestJson 为 PublicKeyCredentialRequestOptionsJSON。 */
  credentialsGet(options: { readonly requestJson: string }): Promise<{ readonly responseJson: string }>;
  /** 取消进行中的路径 B 调用（对应 AbortSignal）。 */
  credentialsCancel(): Promise<void>;
  pushEnable(options: {
    readonly vapidPublicKey: string;
  }): Promise<{ readonly state: 'pending' | 'no-distributor' | 'denied' | 'failed' }>;
  pushTakeEndpoint(): Promise<{ readonly endpoint: NativePushEndpoint | null }>;
  pushDisable(): Promise<{ readonly state: 'unregistered' }>;
  /** 只在 ShareAdapter 双重闸通过后调用（D-05）。 */
  share(options: { readonly text: string }): Promise<{ readonly shared: boolean }>;
  addListener(event: 'pushEndpoint', listener: (data: NativePushEndpoint) => void): Promise<PluginListenerHandleLike>;
  addListener(
    event: 'pushState',
    listener: (data: { readonly state: PushOutcome; readonly reason?: PushUnavailableReason }) => void,
  ): Promise<PluginListenerHandleLike>;
  addListener(event: 'openRoute', listener: (data: { readonly route: 'inbox' }) => void): Promise<PluginListenerHandleLike>;
  addListener(event: 'resume', listener: () => void): Promise<PluginListenerHandleLike>;
}

/** 只读取注入全局对象的这三个成员；不得依赖 @capacitor/core 的任何其他 API。 */
export interface CapacitorGlobalLike {
  isNativePlatform?(): boolean;
  getPlatform?(): string;
  readonly Plugins?: { readonly KordoxPlatform?: KordoxPlatformPlugin };
}

// ── 统一方案 §5.2 / S01 §6.4 的旧名（F4-18，仅类型别名）──

export type Platform = KordoxPlatform;
export type CredentialsPort = PasskeyAdapter;
export type PushPort = PushAdapter;
export type SharePort = ShareAdapter;
export type LifecyclePort = LifecycleAdapter;
