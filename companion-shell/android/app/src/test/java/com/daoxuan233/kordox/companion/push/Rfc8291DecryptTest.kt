// companion-shell —— RFC 8291 解密路径的 JVM 单测（S01 §4.4 建议：以附录 A 已知答案向量验证 connector 解密）。
//
// 被测实现是 UnifiedPush connector 3.3.6 内置、KordoxPushService 收到的明文所经过的同一个解密器
// （com.google.crypto.tink.apps.fixed_webpush.WebPushHybridDecrypt：ECDH P-256 → HKDF(auth_secret, ecdh_secret,
// "WebPush: info\0" ‖ ua_public ‖ as_public) → HKDF(salt, IKM) 派生 CEK / NONCE → AES-128-GCM，单记录、分隔符 0x02）。
// 向量逐字取自 RFC 8291 §5 与附录 A。

package com.daoxuan233.kordox.companion.push

import com.google.crypto.tink.apps.fixed_webpush.WebPushHybridDecrypt
import com.google.crypto.tink.apps.fixed_webpush.WebPushHybridEncrypt
import java.security.GeneralSecurityException
import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class Rfc8291DecryptTest {
    private fun base64Url(value: String): ByteArray = Base64.getUrlDecoder().decode(value)

    private val uaPublic = base64Url("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
    private val uaPrivate = base64Url("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94")
    private val authSecret = base64Url("BTBZMqHH6r4Tts7J_aSIgg")
    private val asPublic = base64Url("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8")
    private val salt = base64Url("DGv6ra1nlYgDCS1FRnbzlw")

    /**
     * RFC 8291 §5 的 aes128gcm 消息体：86 B 头部 + 58 B 密文（41 B 明文 + 分隔符 0x02 + 16 B GCM 标签）= 144 B
     * （§5 示例写的 Content-Length: 145 与其正文不符，以正文为准）。
     */
    private val message = base64Url(
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
            "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
            "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    )

    private fun decrypter(auth: ByteArray = authSecret): WebPushHybridDecrypt =
        WebPushHybridDecrypt.Builder()
            .withAuthSecret(auth)
            .withRecipientPublicKey(uaPublic)
            .withRecipientPrivateKey(uaPrivate)
            .build()

    @Test
    fun appendixAHeaderMatchesDesktopParameters() {
        assertEquals(144, message.size)
        // 头部：salt(16) ‖ rs = 4096（大端 4 B）‖ idlen = 65 ‖ keyid = as_public（与桌面 push.rs 的 rs / keyid 一致）。
        assertArrayEquals(salt, message.copyOfRange(0, 16))
        assertArrayEquals(byteArrayOf(0, 0, 0x10, 0), message.copyOfRange(16, 20))
        assertEquals(65, message[20].toInt())
        assertArrayEquals(asPublic, message.copyOfRange(21, 86))
    }

    @Test
    fun appendixAMessageDecryptsToKnownPlaintext() {
        val plaintext = decrypter().decrypt(message, null)
        assertEquals("When I grow up, I want to be a watermelon", String(plaintext, Charsets.UTF_8))
        // 明文 41 B 不是规范计数载荷：解密成功也不得弹出通知。
        assertNull(PushCount.renderPlaintext(plaintext))
    }

    @Test
    fun wrongAuthSecretIsRejected() {
        val wrong = authSecret.copyOf().also { it[0] = (it[0].toInt() xor 1).toByte() }
        assertThrows(GeneralSecurityException::class.java) { decrypter(wrong).decrypt(message, null) }
    }

    @Test
    fun tamperedCiphertextIsRejected() {
        val tampered = message.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 1).toByte() }
        assertThrows(GeneralSecurityException::class.java) { decrypter().decrypt(tampered, null) }
    }

    @Test
    fun countPayloadRoundTripsThroughTheSameCipher() {
        val encrypter = WebPushHybridEncrypt.Builder()
            .withAuthSecret(authSecret)
            .withRecipientPublicKey(uaPublic)
            .withRecordSize(4096)
            .build()
        val ciphertext = encrypter.encrypt("{\"n\":3}".toByteArray(Charsets.UTF_8), null)
        val plaintext = decrypter().decrypt(ciphertext, null)
        assertEquals("Kordox：3 项待你处理", PushCount.renderPlaintext(plaintext)?.title)
    }
}
