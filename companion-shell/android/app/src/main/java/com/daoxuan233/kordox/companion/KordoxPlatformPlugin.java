// companion-shell —— KordoxPlatform 原生插件（M4-M02；w2 §0.2 KordoxPlatformPlugin、§0.4 原生侧行为契约，契约版本 1）。
//
// JS 面恰为 §0.2 / S01 §6.4 的 8 个方法与 4 个事件（名称、参数与返回字段逐字一致）：
//   方法 getCapabilities、credentialsCreate、credentialsGet、credentialsCancel、pushEnable、pushTakeEndpoint、
//        pushDisable、share；
//   事件 pushEndpoint、pushState、openRoute、resume。
// 基类另导出 Capacitor 的监听管理（addListener / removeListener / removeAllListeners，事件订阅所必需）；基类的
// checkPermissions / requestPermissions 在本类以不带 @PluginMethod 的覆写隐藏，通知权限只经 pushEnable 申请（S01 §4.2 P3）。
//
// 约束（w2 §0.4「禁止」）：不引入任何 Firebase / GMS SDK；除推送接收（由 UnifiedPush connector 在原生侧完成）外不发起
// 任何网络请求；不在原生侧持久化 CCP 数据（只存待上报的推送端点：endpoint / p256dh 是公开值，auth 是 RFC 8291 的保密
// secret，均在应用私有、禁备份的存储中，见 push/PushRegistration）；路径 B 只做 WebAuthn JSON 原文往返，不解析、不改写；
// 拒绝时 error.code 取 §0.2 PlatformErrorCode。
//
// M4-M02·FIX-1：路径 B 的待决调用由单槽状态机 PendingCredentialSlot 持有——credentialsCancel 原子清槽并以 CANCELLED 主动
// 完结原调用，系统回调须先经 claim 认领，被取消或被新请求取代后迟到的回调一律忽略；pushTakeEndpoint 恒以 {endpoint} 包络
// 返回，无端点时 endpoint 为 JSON null（Capacitor 8.7.1 不能在顶层返回 null，w2 §0.2 已按 R-n 同步）。

package com.daoxuan233.kordox.companion;

import android.Manifest;
import android.app.Activity;
import android.app.KeyguardManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.CancellationSignal;
import android.webkit.WebView;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.credentials.CreateCredentialResponse;
import androidx.credentials.CreatePublicKeyCredentialRequest;
import androidx.credentials.CreatePublicKeyCredentialResponse;
import androidx.credentials.Credential;
import androidx.credentials.CredentialManager;
import androidx.credentials.CredentialManagerCallback;
import androidx.credentials.GetCredentialRequest;
import androidx.credentials.GetCredentialResponse;
import androidx.credentials.GetPublicKeyCredentialOption;
import androidx.credentials.PublicKeyCredential;
import androidx.credentials.exceptions.CreateCredentialCancellationException;
import androidx.credentials.exceptions.CreateCredentialException;
import androidx.credentials.exceptions.CreateCredentialNoCreateOptionException;
import androidx.credentials.exceptions.CreateCredentialProviderConfigurationException;
import androidx.credentials.exceptions.CreateCredentialUnsupportedException;
import androidx.credentials.exceptions.GetCredentialCancellationException;
import androidx.credentials.exceptions.GetCredentialException;
import androidx.credentials.exceptions.GetCredentialProviderConfigurationException;
import androidx.credentials.exceptions.GetCredentialUnsupportedException;
import androidx.credentials.exceptions.NoCredentialException;
import androidx.credentials.exceptions.publickeycredential.CreatePublicKeyCredentialDomException;
import androidx.credentials.exceptions.publickeycredential.GetPublicKeyCredentialDomException;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewFeature;
import com.daoxuan233.kordox.companion.push.PushCount;
import com.daoxuan233.kordox.companion.push.PushEndpoints;
import com.daoxuan233.kordox.companion.push.PushNotifier;
import com.daoxuan233.kordox.companion.push.PushRegistration;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.Collections;
import java.util.List;
import kotlin.Unit;
import org.json.JSONObject;
import org.unifiedpush.android.connector.UnifiedPush;

@CapacitorPlugin(
    name = KordoxPlatformPlugin.PLUGIN_ID,
    permissions = { @Permission(alias = KordoxPlatformPlugin.NOTIFICATIONS, strings = { Manifest.permission.POST_NOTIFICATIONS }) }
)
public class KordoxPlatformPlugin extends Plugin implements PushRegistration.Listener {

    /** w2 §0.2 KORDOX_PLATFORM_PLUGIN。 */
    public static final String PLUGIN_ID = "KordoxPlatform";

    /** w2 §0.2 PLATFORM_BRIDGE_CONTRACT：getCapabilities().contract 必须严格等于 1。 */
    public static final int CONTRACT = 1;

    /** 路径 B（系统 Credential Manager，只用 androidx.credentials:credentials）的最低系统版本（S01-D4）。 */
    static final int MIN_SDK_CREDENTIAL_MANAGER = 34;

    /** share 文本的 UTF-8 字节上限（w2 §0.2 ShareAdapter、§0.4 share）。 */
    static final int MAX_SHARE_BYTES = 65536;

    static final String NOTIFICATIONS = "notifications";

    static final String EVENT_PUSH_ENDPOINT = "pushEndpoint";
    static final String EVENT_PUSH_STATE = "pushState";
    static final String EVENT_OPEN_ROUTE = "openRoute";
    static final String EVENT_RESUME = "resume";

    /** 通知点按等原生入口的唯一路由（w2 §0.2 LifecycleAdapter.onOpenRoute）。 */
    static final String ROUTE_INBOX = "inbox";

    // w2 §0.2 PlatformErrorCode 中原生侧会用到的取值。
    static final String UNAVAILABLE = "UNAVAILABLE";
    static final String CANCELLED = "CANCELLED";
    static final String NOT_ALLOWED = "NOT_ALLOWED";
    static final String INVALID_REQUEST = "INVALID_REQUEST";
    static final String INVALID_RESPONSE = "INVALID_RESPONSE";
    static final String INTERNAL = "INTERNAL";

    /** 进行中的路径 B 调用；同一时刻至多一个（与浏览器“已有挂起请求即拒绝”一致）。锁与槽位见 PendingCredentialSlot。 */
    private final PendingCredentialSlot<CancellationSignal, PluginCall> credentialSlot = new PendingCredentialSlot<>();

    @Override
    public void load() {
        PushRegistration.setListener(this);
    }

    @Override
    protected void handleOnDestroy() {
        PushRegistration.clearListener(this);
        cancelPendingCredential();
    }

    /** 事件 resume：Activity.onResume，无数据（JS 只据此触发既有重连与 afterSeq 补齐）。 */
    @Override
    protected void handleOnResume() {
        notifyListeners(EVENT_RESUME, new JSObject());
    }

    /**
     * 事件 openRoute：通知点按把主 Activity 带到前台；保留至被消费（retainUntilConsumed = true）。冷启动同样经过这里：
     * 宿主 Activity 建好 Bridge（插件已加载）后即以启动 Intent 调用一次 onNewIntent，事件保留到页面订阅 openRoute 时送达。
     */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent == null || !PushNotifier.ACTION_OPEN_INBOX.equals(intent.getAction())) {
            return;
        }
        // 从“最近任务”重新进入时系统重放的是原启动 Intent：不再投递路由。
        if ((intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return;
        }
        // 同一 Intent 只投递一次路由。
        intent.setAction(Intent.ACTION_MAIN);
        notifyListeners(EVENT_OPEN_ROUTE, new JSObject().put("route", ROUTE_INBOX), true);
    }

    // ── getCapabilities ─────────────────────────────────────────────────────────────────────

    /**
     * 返回 w2 §0.2 NativeCapabilities。在主线程回读 WebView 设置，因此一定晚于 MainActivity.onCreate 中路径 A 的启用。
     */
    @PluginMethod
    public void getCapabilities(PluginCall call) {
        getBridge()
            .executeOnMainThread(() -> {
                try {
                    JSObject capabilities = new JSObject();
                    capabilities.put("contract", CONTRACT);
                    capabilities.put("sdkInt", Build.VERSION.SDK_INT);
                    capabilities.put("webauthn", webAuthnCapability());
                    capabilities.put("push", pushCapability());
                    capabilities.put("share", true);
                    call.resolve(capabilities);
                } catch (RuntimeException error) {
                    call.reject("capability probe failed", INTERNAL, error);
                }
            });
    }

    /**
     * 路径选择（S01 §3.5 判定顺序）：设备未设锁屏 → none / no-device-lock；WebView 支持 WEB_AUTHENTICATION 且回读为
     * WEB_AUTHENTICATION_SUPPORT_FOR_APP → webview（路径 A，主）；否则 API ≥ 34 → credential-manager（路径 B，后备）；
     * 否则 none / unsupported-runtime。
     */
    private JSObject webAuthnCapability() {
        KeyguardManager keyguard = getContext().getSystemService(KeyguardManager.class);
        if (keyguard == null || !keyguard.isDeviceSecure()) {
            return path("none", "no-device-lock");
        }
        if (isWebViewWebAuthenticationEnabled()) {
            return path("webview", null);
        }
        if (Build.VERSION.SDK_INT >= MIN_SDK_CREDENTIAL_MANAGER) {
            return path("credential-manager", null);
        }
        return path("none", "unsupported-runtime");
    }

    private boolean isWebViewWebAuthenticationEnabled() {
        WebView webView = getBridge().getWebView();
        if (webView == null || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
            return false;
        }
        try {
            return (
                WebSettingsCompat.getWebAuthenticationSupport(webView.getSettings()) == WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP
            );
        } catch (RuntimeException error) {
            return false;
        }
    }

    /** 已安装（因而可选用）UnifiedPush 分发器 → unifiedpush；一个都没有 → none / no-distributor（S01 §4.5，R4-02）。 */
    private JSObject pushCapability() {
        JSObject push = new JSObject();
        if (distributors().isEmpty()) {
            push.put("mode", "none");
            push.put("reason", "no-distributor");
        } else {
            push.put("mode", "unifiedpush");
        }
        return push;
    }

    private static JSObject path(String path, String reason) {
        JSObject webauthn = new JSObject();
        webauthn.put("path", path);
        if (reason != null) {
            webauthn.put("reason", reason);
        }
        return webauthn;
    }

    // ── 路径 B：Credential Manager JSON 原文往返 ──────────────────────────────────────────────

    /** 路径 B 注册：requestJson 原样作为 CreatePublicKeyCredentialRequest，返回系统给出的 registrationResponseJson 原文。 */
    @PluginMethod
    public void credentialsCreate(PluginCall call) {
        String requestJson = credentialRequestJson(call);
        if (requestJson == null) {
            return;
        }
        CreatePublicKeyCredentialRequest request;
        try {
            request = new CreatePublicKeyCredentialRequest(requestJson);
        } catch (RuntimeException error) {
            call.reject("requestJson is not a valid creation request", INVALID_REQUEST, error);
            return;
        }
        Activity activity = getActivity();
        CancellationSignal signal = beginCredentialCall(call, activity);
        if (signal == null) {
            return;
        }
        getBridge()
            .executeOnMainThread(() -> {
                if (signal.isCanceled()) {
                    // 启动前已被 credentialsCancel 取消：原调用已以 CANCELLED 完结，不再拉起系统 UI。
                    return;
                }
                try {
                    CredentialManager.create(activity).createCredentialAsync(
                        activity,
                        request,
                        signal,
                        ContextCompat.getMainExecutor(activity),
                        new CredentialManagerCallback<CreateCredentialResponse, CreateCredentialException>() {
                            @Override
                            public void onResult(CreateCredentialResponse response) {
                                PluginCall claimed = claimCredentialCall(signal);
                                if (claimed == null) {
                                    return;
                                }
                                if (response instanceof CreatePublicKeyCredentialResponse publicKey) {
                                    claimed.resolve(new JSObject().put("responseJson", publicKey.getRegistrationResponseJson()));
                                } else {
                                    claimed.reject("unexpected credential response type", INVALID_RESPONSE);
                                }
                            }

                            @Override
                            public void onError(CreateCredentialException error) {
                                PluginCall claimed = claimCredentialCall(signal);
                                if (claimed == null) {
                                    return;
                                }
                                claimed.reject(error.getType(), credentialErrorCode(error), error);
                            }
                        }
                    );
                } catch (RuntimeException error) {
                    PluginCall claimed = claimCredentialCall(signal);
                    if (claimed != null) {
                        claimed.reject("credential manager unavailable", UNAVAILABLE, error);
                    }
                }
            });
    }

    /** 路径 B 断言：requestJson 原样作为 GetPublicKeyCredentialOption，返回 authenticationResponseJson 原文。 */
    @PluginMethod
    public void credentialsGet(PluginCall call) {
        String requestJson = credentialRequestJson(call);
        if (requestJson == null) {
            return;
        }
        GetCredentialRequest request;
        try {
            request = new GetCredentialRequest(Collections.singletonList(new GetPublicKeyCredentialOption(requestJson)));
        } catch (RuntimeException error) {
            call.reject("requestJson is not a valid assertion request", INVALID_REQUEST, error);
            return;
        }
        Activity activity = getActivity();
        CancellationSignal signal = beginCredentialCall(call, activity);
        if (signal == null) {
            return;
        }
        getBridge()
            .executeOnMainThread(() -> {
                if (signal.isCanceled()) {
                    // 启动前已被 credentialsCancel 取消：原调用已以 CANCELLED 完结，不再拉起系统 UI。
                    return;
                }
                try {
                    CredentialManager.create(activity).getCredentialAsync(
                        activity,
                        request,
                        signal,
                        ContextCompat.getMainExecutor(activity),
                        new CredentialManagerCallback<GetCredentialResponse, GetCredentialException>() {
                            @Override
                            public void onResult(GetCredentialResponse response) {
                                PluginCall claimed = claimCredentialCall(signal);
                                if (claimed == null) {
                                    return;
                                }
                                Credential credential = response.getCredential();
                                if (credential instanceof PublicKeyCredential publicKey) {
                                    claimed.resolve(new JSObject().put("responseJson", publicKey.getAuthenticationResponseJson()));
                                } else {
                                    claimed.reject("unexpected credential type", INVALID_RESPONSE);
                                }
                            }

                            @Override
                            public void onError(GetCredentialException error) {
                                PluginCall claimed = claimCredentialCall(signal);
                                if (claimed == null) {
                                    return;
                                }
                                claimed.reject(error.getType(), credentialErrorCode(error), error);
                            }
                        }
                    );
                } catch (RuntimeException error) {
                    PluginCall claimed = claimCredentialCall(signal);
                    if (claimed != null) {
                        claimed.reject("credential manager unavailable", UNAVAILABLE, error);
                    }
                }
            });
    }

    /**
     * 取消进行中的路径 B 调用（对应 AbortSignal）：原子清槽，以 CancellationSignal 取消系统 UI，并以 CANCELLED 拒绝原调用
     * （不等系统回调）；之后的请求可立即开始。无进行中调用时为空操作。本调用自身总是 resolve。
     */
    @PluginMethod
    public void credentialsCancel(PluginCall call) {
        cancelPendingCredential();
        call.resolve();
    }

    /** sdkInt < 34 → UNAVAILABLE；requestJson 缺失或为空 → INVALID_REQUEST。返回 null 表示已拒绝。 */
    private String credentialRequestJson(PluginCall call) {
        if (Build.VERSION.SDK_INT < MIN_SDK_CREDENTIAL_MANAGER) {
            call.reject("credential manager path requires API " + MIN_SDK_CREDENTIAL_MANAGER, UNAVAILABLE);
            return null;
        }
        String requestJson = call.getString("requestJson");
        if (requestJson == null || requestJson.isEmpty()) {
            call.reject("requestJson is required", INVALID_REQUEST);
            return null;
        }
        return requestJson;
    }

    /**
     * 入账一个路径 B 调用并返回其取消句柄；返回 null 表示已拒绝且槽位未被改动：宿主 Activity 不在 → UNAVAILABLE（先于入账
     * 判定，不留脏状态）；已有进行中调用 → NOT_ALLOWED。
     */
    private CancellationSignal beginCredentialCall(PluginCall call, Activity activity) {
        if (activity == null) {
            call.reject("credential manager needs a foreground activity", UNAVAILABLE);
            return null;
        }
        CancellationSignal signal = new CancellationSignal();
        if (!credentialSlot.begin(signal, call)) {
            call.reject("a credential request is already pending", NOT_ALLOWED);
            return null;
        }
        return signal;
    }

    /**
     * 系统回调或启动失败时认领原调用：仅当槽内仍是 signal 时取出并清槽；已被取消（原调用已以 CANCELLED 完结）或槽位已被
     * 新请求占用时返回 null，调用方直接返回——既不重复完结，也不触碰新请求。
     */
    private PluginCall claimCredentialCall(CancellationSignal signal) {
        return credentialSlot.claim(signal);
    }

    /** credentialsCancel 与宿主销毁：锁内原子取出并清槽；释放锁后取消系统 UI，并以 CANCELLED 主动完结原调用。 */
    private void cancelPendingCredential() {
        credentialSlot.cancel(signal -> signal.cancel(), call -> call.reject("credential request cancelled", CANCELLED));
    }

    /**
     * androidx.credentials 1.6.0 异常 → PlatformErrorCode：用户取消 → CANCELLED；WebAuthn DOM 错误（NotAllowedError 等）与
     * 无可用凭据 → NOT_ALLOWED（与浏览器 NotAllowedError 同等处理，不降级）；提供方未配置 / 不支持 / 无可用创建选项 →
     * UNAVAILABLE（JS 侧据此降级，S01 §3.4）；其余 → INTERNAL。
     */
    static String credentialErrorCode(Exception error) {
        if (error instanceof CreateCredentialCancellationException || error instanceof GetCredentialCancellationException) {
            return CANCELLED;
        }
        if (
            error instanceof CreatePublicKeyCredentialDomException ||
            error instanceof GetPublicKeyCredentialDomException ||
            error instanceof NoCredentialException
        ) {
            return NOT_ALLOWED;
        }
        if (
            error instanceof CreateCredentialProviderConfigurationException ||
            error instanceof GetCredentialProviderConfigurationException ||
            error instanceof CreateCredentialUnsupportedException ||
            error instanceof GetCredentialUnsupportedException ||
            error instanceof CreateCredentialNoCreateOptionException
        ) {
            return UNAVAILABLE;
        }
        return INTERNAL;
    }

    // ── 推送（UnifiedPush connector 3.3.6；密钥生成 / 存储与 RFC 8291 解密均在库内，S01-D5）─────────────

    /**
     * 只由用户开启推送触发：无分发器 → no-distributor（不申请通知权限，S01 §4.5）；Android 13+ 申请 POST_NOTIFICATIONS，
     * 被拒 → denied；否则以 UnifiedPush 注册 → pending（端点经 pushEndpoint 事件送出）；其余失败 → failed。
     */
    @PluginMethod
    public void pushEnable(PluginCall call) {
        if (!PushEndpoints.isVapidPublicKey(call.getString("vapidPublicKey"))) {
            call.reject("vapidPublicKey must be a base64url P-256 public key", INVALID_REQUEST);
            return;
        }
        if (distributors().isEmpty()) {
            resolvePushState(call, PushRegistration.STATE_NO_DISTRIBUTOR);
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState(NOTIFICATIONS) != PermissionState.GRANTED) {
            requestPermissionForAlias(NOTIFICATIONS, call, "onNotificationPermission");
            return;
        }
        registerPush(call);
    }

    @PermissionCallback
    private void onNotificationPermission(PluginCall call) {
        if (getPermissionState(NOTIFICATIONS) != PermissionState.GRANTED) {
            resolvePushState(call, PushRegistration.STATE_DENIED);
            return;
        }
        registerPush(call);
    }

    private void registerPush(PluginCall call) {
        Context context = getContext();
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) {
            resolvePushState(call, PushRegistration.STATE_DENIED);
            return;
        }
        String vapidPublicKey = call.getString("vapidPublicKey");
        Activity activity = getActivity();
        getBridge()
            .executeOnMainThread(() -> {
                try {
                    UnifiedPush.tryUseCurrentOrDefaultDistributor(activity, success -> {
                        if (!Boolean.TRUE.equals(success)) {
                            resolvePushState(call, PushRegistration.STATE_FAILED);
                            return Unit.INSTANCE;
                        }
                        try {
                            // 新注册（可能换了 VAPID 公钥）之前清掉旧端点，避免 pushTakeEndpoint 交出过期订阅。
                            PushRegistration.clear(context);
                            UnifiedPush.register(
                                context,
                                PushRegistration.INSTANCE_NAME,
                                null,
                                vapidPublicKey
                            );
                            resolvePushState(call, PushRegistration.STATE_PENDING);
                        } catch (RuntimeException error) {
                            resolvePushState(call, PushRegistration.STATE_FAILED);
                        }
                        return Unit.INSTANCE;
                    });
                } catch (RuntimeException error) {
                    resolvePushState(call, PushRegistration.STATE_FAILED);
                }
            });
    }

    /**
     * w2 §0.2：Promise<{ readonly endpoint: NativePushEndpoint | null }>，恒以对象包络返回。有端点时 endpoint 为
     * {endpoint, p256dh, auth}（p256dh 65 B 未压缩公钥、auth 16 B，均 base64url 无填充）；无端点时 endpoint 为 JSON null，
     * JS 侧严格 === null。不在顶层返回 null：Capacitor 8.7.1 的 MessageHandler 只会把 data 写成 JSObject 或整个省略
     * （省略时 JS 得到 undefined），见 M4-M02·FIX-1 MAJOR-2。已存端点非 https:// 或密钥形状不符时按无端点返回，并经
     * pushState 报 failed。
     */
    @PluginMethod
    public void pushTakeEndpoint(PluginCall call) {
        PushEndpoints.Endpoint endpoint = PushRegistration.current(getContext());
        call.resolve(new JSObject().put("endpoint", endpoint == null ? JSONObject.NULL : endpointJson(endpoint)));
    }

    /** 注销本机订阅（connector 同时删除该实例的本地密钥）并清除待上报端点。失败以 INTERNAL 拒绝，不静默假成功。 */
    @PluginMethod
    public void pushDisable(PluginCall call) {
        try {
            UnifiedPush.unregister(getContext(), PushRegistration.INSTANCE_NAME);
            PushRegistration.clear(getContext());
            call.resolve(new JSObject().put("state", PushRegistration.STATE_UNREGISTERED));
        } catch (RuntimeException error) {
            call.reject("push unregister failed", INTERNAL, error);
        }
    }

    private List<String> distributors() {
        try {
            return UnifiedPush.getDistributors(getContext());
        } catch (RuntimeException error) {
            return Collections.emptyList();
        }
    }

    private static void resolvePushState(PluginCall call, String state) {
        call.resolve(new JSObject().put("state", state));
    }

    private static JSObject endpointJson(PushEndpoints.Endpoint endpoint) {
        JSObject data = new JSObject();
        data.put("endpoint", endpoint.getEndpoint());
        data.put("p256dh", endpoint.getP256dh());
        data.put("auth", endpoint.getAuth());
        return data;
    }

    /** 事件 pushEndpoint：端点就绪或轮换（KordoxPushService 经 PushRegistration 回调）。 */
    @Override
    public void onPushEndpoint(PushEndpoints.Endpoint endpoint) {
        notifyListeners(EVENT_PUSH_ENDPOINT, endpointJson(endpoint));
    }

    /** 事件 pushState：推送状态变化 {state, reason?}，state 取 §0.2 PushOutcome。 */
    @Override
    public void onPushState(String state, String reason) {
        JSObject data = new JSObject().put("state", state);
        if (reason != null) {
            data.put("reason", reason);
        }
        notifyListeners(EVENT_PUSH_STATE, data);
    }

    // ── 分享 ────────────────────────────────────────────────────────────────────────────────

    /**
     * 系统分享面板（Intent.ACTION_SEND，text/plain）；原样交出 text，不追加任何文字、链接或品牌（不设标题 / 主题）。
     * 只在 JS 侧 ShareAdapter 双重闸通过后被调用（D-05）。text 缺失 / 为空 / UTF-8 超过 65,536 B → INVALID_REQUEST。
     * shared = true 表示系统分享面板已打开；无可处理的应用时为 false。
     */
    @PluginMethod
    public void share(PluginCall call) {
        String text = call.getString("text");
        if (text == null || text.isEmpty()) {
            call.reject("text is required", INVALID_REQUEST);
            return;
        }
        if (PushCount.utf8Length(text) > MAX_SHARE_BYTES) {
            call.reject("text exceeds " + MAX_SHARE_BYTES + " UTF-8 bytes", INVALID_REQUEST);
            return;
        }
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text);
        Intent chooser = Intent.createChooser(send, null);
        Activity activity = getActivity();
        getBridge()
            .executeOnMainThread(() -> {
                try {
                    activity.startActivity(chooser);
                    call.resolve(new JSObject().put("shared", true));
                } catch (ActivityNotFoundException error) {
                    call.resolve(new JSObject().put("shared", false));
                } catch (RuntimeException error) {
                    call.reject("share failed", INTERNAL, error);
                }
            });
    }

    // ── 收窄 JS 面：隐藏基类的权限入口（不带 @PluginMethod 的覆写不会被 Capacitor 导出）────────────────

    @Override
    public void checkPermissions(PluginCall call) {
        call.unimplemented();
    }

    @Override
    public void requestPermissions(PluginCall call) {
        call.unimplemented();
    }
}
