// companion-shell —— UnifiedPush 注册状态：待上报端点的本地存放与插件事件转发（S01 §4.2 P6–P7、P14–P15，§4.5）。
//
// - 只存待上报的端点三元组 {endpoint, p256dh, auth}，不存任何 CCP 数据。endpoint（推送 URL）与 p256dh（订阅公钥）是
//   要交给电脑的公开值；auth 是 RFC 8291 的 16 B 认证 secret（auth_secret），属于保密值而非公开值：只经 pushEndpoint /
//   pushTakeEndpoint 交给页面、再由页面经会话签名的 push.register 交给电脑（推送发送方用它加密），不得写日志或外发给第三方。
//   三者只存于应用私有 SharedPreferences（MODE_PRIVATE，受 Android 应用沙箱隔离，其他应用不可读）；清单
//   android:allowBackup="false"、android:fullBackupContent="false"，data_extraction_rules.xml 把云备份与设备迁移的全部域
//   排除，因而不随备份或换机离开本机。订阅私钥由 connector 3.3.6 以 AndroidKeyStore 包裹自行保存，本类不触碰。
// - KordoxPushService（分发器回调）→ 本对象 → 已加载的 KordoxPlatformPlugin（事件 pushEndpoint / pushState）；
//   WebView 不在前台时没有监听者，JS 在 resume 后经 pushTakeEndpoint 取当前端点（P7）。

package com.daoxuan233.kordox.companion.push

import android.content.Context
import android.content.SharedPreferences
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.UnifiedPush

object PushRegistration {
    /** UnifiedPush 注册实例名（本应用只有一个订阅）。 */
    const val INSTANCE_NAME: String = "default"

    // w2 §0.2 PushOutcome 中原生侧会报告的取值；reason 取 PushUnavailableReason。
    const val STATE_PENDING: String = "pending"
    const val STATE_NO_DISTRIBUTOR: String = "no-distributor"
    const val STATE_DENIED: String = "denied"
    const val STATE_FAILED: String = "failed"
    const val STATE_NO_KEY: String = "no-key"
    const val STATE_UNREGISTERED: String = "unregistered"
    const val REASON_NO_DISTRIBUTOR: String = "no-distributor"

    private const val PREFERENCES = "kordox.push.endpoint"
    private const val KEY_ENDPOINT = "endpoint"
    private const val KEY_P256DH = "p256dh"
    /** RFC 8291 auth secret（保密值，见文件头）：只存于本应用私有、禁备份的 SharedPreferences。 */
    private const val KEY_AUTH = "auth"

    /** 插件侧监听者（KordoxPlatformPlugin 实现）。 */
    interface Listener {
        fun onPushEndpoint(endpoint: PushEndpoints.Endpoint)

        fun onPushState(state: String, reason: String?)
    }

    @Volatile
    private var listener: Listener? = null

    @JvmStatic
    @Synchronized
    fun setListener(value: Listener) {
        listener = value
    }

    @JvmStatic
    @Synchronized
    fun clearListener(value: Listener) {
        if (listener === value) listener = null
    }

    /** 当前待上报端点；存量不合规（非 https:// 或密钥形状不符）时清除、经 pushState 报 failed 并返回 null。 */
    @JvmStatic
    fun current(context: Context): PushEndpoints.Endpoint? {
        val preferences = preferences(context)
        val endpoint = preferences.getString(KEY_ENDPOINT, null) ?: return null
        val normalized = PushEndpoints.normalize(endpoint, preferences.getString(KEY_P256DH, null), preferences.getString(KEY_AUTH, null))
        if (normalized == null) {
            clear(context)
            dispatchState(STATE_FAILED, null)
        }
        return normalized
    }

    @JvmStatic
    fun clear(context: Context) {
        preferences(context).edit().clear().apply()
    }

    /** 分发器给出新端点或轮换（P6、P15）。临时端点不上报，状态为 pending，等待持久端点。 */
    fun onNewEndpoint(context: Context, url: String, p256dh: String?, auth: String?, temporary: Boolean) {
        if (temporary) {
            dispatchState(STATE_PENDING, null)
            return
        }
        val endpoint = PushEndpoints.normalize(url, p256dh, auth)
        if (endpoint == null) {
            clear(context)
            dispatchState(STATE_FAILED, null)
            return
        }
        preferences(context).edit()
            .putString(KEY_ENDPOINT, endpoint.endpoint)
            .putString(KEY_P256DH, endpoint.p256dh)
            .putString(KEY_AUTH, endpoint.auth)
            .apply()
        listener?.onPushEndpoint(endpoint)
    }

    /** P14：VAPID_REQUIRED → no-key；其余（含 ACTION_REQUIRED、NETWORK、INTERNAL_ERROR）→ failed。 */
    fun onRegistrationFailed(context: Context, reason: FailedReason) {
        clear(context)
        dispatchState(if (reason == FailedReason.VAPID_REQUIRED) STATE_NO_KEY else STATE_FAILED, null)
    }

    /** 注销或分发器被卸载（§4.5）：清除端点；已无任何分发器时降为 no-distributor，否则报 unregistered。 */
    fun onUnregistered(context: Context) {
        clear(context)
        val distributors = try {
            UnifiedPush.getDistributors(context)
        } catch (error: RuntimeException) {
            emptyList()
        }
        if (distributors.isEmpty()) {
            dispatchState(STATE_NO_DISTRIBUTOR, REASON_NO_DISTRIBUTOR)
        } else {
            dispatchState(STATE_UNREGISTERED, null)
        }
    }

    private fun dispatchState(state: String, reason: String?) {
        listener?.onPushState(state, reason)
    }

    private fun preferences(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
}
