// companion-shell —— UnifiedPush 接收服务（S01-D5、S01 §4.2 P6–P15；清单中 exported="false"，只接收 connector 的
// org.unifiedpush.android.connector.PUSH_EVENT）。
//
// 解密边界（S01 §4.3）：ECDH P-256 密钥对与 16 B auth 秘密由 connector 3.3.6 生成并以 AndroidKeyStore 包裹保存；
// RFC 8291 / RFC 8188 aes128gcm 解密由 connector 内置的 Tink fixed_webpush 在 onMessage 之前完成
// （IKM = HKDF(auth, ECDH(ua_private, as_public), "WebPush: info\0" ‖ ua_public ‖ as_public)，
// CEK / nonce 取 "Content-Encoding: aes128gcm\0" / "Content-Encoding: nonce\0"；附录 A 向量见 Rfc8291DecryptTest）。
// 本服务只接收 decrypted = true 的明文，先按 PushCount（sw.ts parsePushCount 的逐条端口）校验，合法才展示计数通知。

package com.daoxuan233.kordox.companion.push

import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

class KordoxPushService : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        if (instance != PushRegistration.INSTANCE_NAME) return
        val keys = endpoint.pubKeySet
        PushRegistration.onNewEndpoint(applicationContext, endpoint.url, keys?.pubKey, keys?.auth, endpoint.temporary)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (instance != PushRegistration.INSTANCE_NAME) return
        // 未经 connector 解密（或解密失败）的载荷一律丢弃；明文非法（> 64 B、非严格 UTF-8、非规范计数）静默丢弃、不弹通知。
        if (!message.decrypted) return
        val rendering = PushCount.renderPlaintext(message.content) ?: return
        PushNotifier.show(applicationContext, rendering)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        if (instance != PushRegistration.INSTANCE_NAME) return
        PushRegistration.onRegistrationFailed(applicationContext, reason)
    }

    override fun onUnregistered(instance: String) {
        if (instance != PushRegistration.INSTANCE_NAME) return
        PushRegistration.onUnregistered(applicationContext)
    }
}
