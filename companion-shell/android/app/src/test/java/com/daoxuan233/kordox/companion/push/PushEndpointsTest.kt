// companion-shell —— 端点与公钥校验的 JVM 单测（w2 §0.4 pushTakeEndpoint：端点必须 https://；p256dh 65 B、auth 16 B，
// 均 base64url 无填充；pushEnable 的 vapidPublicKey 为 65 B 未压缩 P-256 公钥）。

package com.daoxuan233.kordox.companion.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushEndpointsTest {
    private val p256dh = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
    private val auth = "BTBZMqHH6r4Tts7J_aSIgg"
    private val endpoint = "https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV"

    @Test
    fun httpsEndpointWithWellFormedKeysIsNormalized() {
        val normalized = PushEndpoints.normalize(endpoint, p256dh, "$auth==")
        assertNotNull(normalized)
        assertEquals(endpoint, normalized!!.endpoint)
        assertEquals(p256dh, normalized.p256dh)
        assertEquals(auth, normalized.auth)
    }

    @Test
    fun nonHttpsEndpointsAreRejected() {
        for (candidate in listOf("http://push.example.net/x", "HTTPS://push.example.net/x", "https://", "https:///x", "wss://push.example.net/x", "https://push.example.net/a b", "")) {
            assertNull(candidate, PushEndpoints.normalize(candidate, p256dh, auth))
        }
        assertNull(PushEndpoints.normalize(null, p256dh, auth))
    }

    @Test
    fun keysMustHaveTheWebPushShape() {
        val compressed = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(33) { 0x02 })
        assertNull(PushEndpoints.normalize(endpoint, compressed, auth))
        assertNull(PushEndpoints.normalize(endpoint, p256dh, "BTBZMqHH6r4Tts7J_aSI"))
        assertNull(PushEndpoints.normalize(endpoint, p256dh.replace('_', '/').replace('-', '+'), auth))
        assertNull(PushEndpoints.normalize(endpoint, null, auth))
        assertNull(PushEndpoints.normalize(endpoint, p256dh, null))
    }

    @Test
    fun vapidPublicKeyMustBeAnUncompressedP256Point() {
        assertTrue(PushEndpoints.isVapidPublicKey("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"))
        assertFalse(PushEndpoints.isVapidPublicKey(null))
        assertFalse(PushEndpoints.isVapidPublicKey(""))
        assertFalse(PushEndpoints.isVapidPublicKey(auth))
        assertFalse(PushEndpoints.isVapidPublicKey("not base64!"))
    }
}
