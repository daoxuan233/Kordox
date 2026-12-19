// companion-shell —— UnifiedPush 端点与公钥的纯函数校验（无 Android 依赖，JVM 单测直接覆盖）。
//
// 与 companion/src/app/live-ui.ts 的 pushSubscriptionWire 同口径：endpoint 必须以 https:// 开头（K4-23，
// 0012 的 endpoint LIKE 'https://%'）；p256dh 为 65 B 未压缩 P-256 公钥、auth 为 16 B，两者一律输出 base64url 无填充
// （w2 §0.4 pushTakeEndpoint）。connector 3.3.6 本身即以 URL_SAFE | NO_WRAP | NO_PADDING 编码，这里只做形状校验与规范化。

package com.daoxuan233.kordox.companion.push

import java.net.URI
import java.net.URISyntaxException
import java.util.Base64

object PushEndpoints {
    private const val P256_UNCOMPRESSED_BYTES = 65
    private const val AUTH_SECRET_BYTES = 16

    /** w2 §0.2 NativePushEndpoint。 */
    class Endpoint(val endpoint: String, val p256dh: String, val auth: String)

    /** 端点与密钥全部合规时返回规范化结果，否则 null（调用方不上报，并经 pushState 报 failed）。 */
    @JvmStatic
    fun normalize(endpoint: String?, p256dh: String?, auth: String?): Endpoint? {
        if (endpoint == null || !isHttpsEndpoint(endpoint)) return null
        val publicKey = decodeBase64Url(p256dh) ?: return null
        val secret = decodeBase64Url(auth) ?: return null
        if (!isUncompressedP256(publicKey) || secret.size != AUTH_SECRET_BYTES) return null
        return Endpoint(endpoint, encodeBase64Url(publicKey), encodeBase64Url(secret))
    }

    /** pushEnable 的 vapidPublicKey：电脑下发的 VAPID 公钥（65 B 未压缩 P-256，base64url）。 */
    @JvmStatic
    fun isVapidPublicKey(value: String?): Boolean = decodeBase64Url(value)?.let(::isUncompressedP256) ?: false

    @JvmStatic
    fun isHttpsEndpoint(endpoint: String): Boolean {
        if (!endpoint.startsWith("https://") || endpoint.any { it.isWhitespace() || it.isISOControl() }) return false
        return try {
            val uri = URI(endpoint)
            uri.scheme == "https" && !uri.host.isNullOrEmpty()
        } catch (error: URISyntaxException) {
            false
        }
    }

    private fun isUncompressedP256(bytes: ByteArray): Boolean = bytes.size == P256_UNCOMPRESSED_BYTES && bytes[0] == 0x04.toByte()

    private fun decodeBase64Url(value: String?): ByteArray? {
        if (value.isNullOrEmpty()) return null
        return try {
            Base64.getUrlDecoder().decode(value)
        } catch (error: IllegalArgumentException) {
            null
        }
    }

    private fun encodeBase64Url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
}
