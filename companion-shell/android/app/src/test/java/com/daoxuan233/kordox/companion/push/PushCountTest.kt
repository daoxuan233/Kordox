// companion-shell —— Kotlin parsePushCount / renderPushNotification 端口的 JVM 单测（w2 §0.4「推送接收与计数」、§0.6）。
//
// 判定规则逐字取自 w2 §0.6：accept / acceptPadded 每项的计数与 count 数值相等、标题 = titleTemplate 以 shown 替换 {shown}；
// reject / rejectPadded 每项返回 null 且不渲染通知；*Padded 项在 payload 右侧补 ASCII 空格到 padRightToBytes 字节后判定。
// 向量文件与 w2 §0.6 代码块逐字节相同（SHA-256 期望值见 w3 §7.3）。

package com.daoxuan233.kordox.companion.push

import java.security.MessageDigest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PushCountTest {
    private val vectorBytes: ByteArray by lazy {
        val stream = javaClass.classLoader!!.getResourceAsStream(VECTOR_FILE)
        assertNotNull("missing test resource $VECTOR_FILE", stream)
        stream!!.use { it.readBytes() }
    }

    @Suppress("UNCHECKED_CAST")
    private val vectors: Map<String, Any?> by lazy { TestJson.parse(String(vectorBytes, Charsets.UTF_8)) as Map<String, Any?> }

    @Suppress("UNCHECKED_CAST")
    private fun entries(name: String): List<Map<String, Any?>> = vectors[name] as List<Map<String, Any?>>

    private fun count(entry: Map<String, Any?>): Long = (entry["count"] as TestJson.Number).text.toLong()

    private fun padRight(payload: String, bytes: Int): String {
        val missing = bytes - PushCount.utf8Length(payload)
        assertTrue("padRightToBytes smaller than payload", missing >= 0)
        return payload + " ".repeat(missing)
    }

    private fun assertAccepted(payload: String, expectedCount: Long, shown: String) {
        assertEquals("count for <$payload>", expectedCount, PushCount.parsePushCount(payload))
        val rendering = PushCount.renderPushNotification(payload)
        assertNotNull("rendering for <$payload>", rendering)
        val title = (vectors["titleTemplate"] as String).replace("{shown}", shown)
        assertEquals(title, rendering!!.title)
        assertEquals("kordox-pending", rendering.tag)
        // 同一载荷经 connector 明文字节路径（严格 UTF-8 解码）得到同一渲染。
        assertEquals(title, PushCount.renderPlaintext(payload.toByteArray(Charsets.UTF_8))?.title)
    }

    private fun assertRejected(payload: String) {
        assertNull("count for <$payload>", PushCount.parsePushCount(payload))
        assertNull("rendering for <$payload>", PushCount.renderPushNotification(payload))
        assertNull("plaintext rendering for <$payload>", PushCount.renderPlaintext(payload.toByteArray(Charsets.UTF_8)))
    }

    @Test
    fun vectorFileIsTheFrozenCopy() {
        val digest = MessageDigest.getInstance("SHA-256").digest(vectorBytes).joinToString("") { "%02x".format(it) }
        assertEquals(FROZEN_VECTOR_SHA256, digest)
        assertEquals("kordox.push-count-vectors/1", vectors["schema"])
        assertEquals(PushCount.MAX_PUSH_BYTES.toString(), (vectors["maxBytes"] as TestJson.Number).text)
    }

    @Test
    fun acceptVectors() {
        val accept = entries("accept")
        assertEquals(9, accept.size)
        for (entry in accept) assertAccepted(entry["payload"] as String, count(entry), entry["shown"] as String)
    }

    @Test
    fun acceptPaddedVectors() {
        for (entry in entries("acceptPadded")) {
            val bytes = (entry["padRightToBytes"] as TestJson.Number).text.toInt()
            assertAccepted(padRight(entry["payload"] as String, bytes), count(entry), entry["shown"] as String)
        }
    }

    @Test
    fun rejectVectors() {
        @Suppress("UNCHECKED_CAST")
        val reject = vectors["reject"] as List<String>
        assertEquals(18, reject.size)
        for (payload in reject) assertRejected(payload)
    }

    @Test
    fun rejectPaddedVectors() {
        for (entry in entries("rejectPadded")) {
            val bytes = (entry["padRightToBytes"] as TestJson.Number).text.toInt()
            assertRejected(padRight(entry["payload"] as String, bytes))
        }
    }

    @Test
    fun numbersFollowJsonParse() {
        assertEquals(5L, PushCount.parsePushCount("{\"n\":0.5e1}"))
        assertEquals(100L, PushCount.parsePushCount("{\"n\":1E+2}"))
        assertEquals(0L, PushCount.parsePushCount("{\"n\":0.0}"))
        assertEquals(0L, PushCount.parsePushCount("{\"n\":1e-400}"))
        assertEquals(0L, PushCount.parsePushCount("{\"n\":-1e-400}"))
        assertEquals(PushCount.MAX_SAFE_INTEGER, PushCount.parsePushCount("{\"n\":9007199254740991.0}"))
        assertNull(PushCount.parsePushCount("{\"n\":00}"))
        assertNull(PushCount.parsePushCount("{\"n\":-01}"))
        assertNull(PushCount.parsePushCount("{\"n\":+1}"))
        assertNull(PushCount.parsePushCount("{\"n\":1.}"))
        assertNull(PushCount.parsePushCount("{\"n\":.5}"))
        assertNull(PushCount.parsePushCount("{\"n\":-5e-1}"))
        assertNull(PushCount.parsePushCount("{\"n\":-1e400}"))
    }

    @Test
    fun whitespaceFollowsCanonicalShapeThenJsonParse() {
        assertEquals(1L, PushCount.parsePushCount("\t{\r\n\"n\" :\t1 }\r\n"))
        // ECMAScript \s 认可、但 JSON.parse 拒绝的空白：形状通过、解析失败 → null（与 sw.ts 相同）。
        for (code in intArrayOf(0x0B, 0x0C, 0xA0, 0x1680, 0x2000, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF)) {
            val space = code.toChar().toString()
            assertNull("U+%04X".format(code), PushCount.parsePushCount(space + "{\"n\":1}"))
        }
        // 既不是 ECMAScript \s 也不是 JSON 空白的字符：形状即不通过。
        assertNull(PushCount.parsePushCount(0x85.toChar() + "{\"n\":1}"))
        assertNull(PushCount.parsePushCount(0x200B.toChar() + "{\"n\":1}"))
        assertNull(PushCount.parsePushCount("{\"n\":1}" + 0.toChar()))
    }

    @Test
    fun titleShowsCountUpTo99ThenPlus() {
        assertEquals("Kordox：99 项待你处理", PushCount.renderPushNotification("{\"n\":99}")?.title)
        assertEquals("Kordox：99+ 项待你处理", PushCount.renderPushNotification("{\"n\":100}")?.title)
        assertEquals("Kordox：0 项待你处理", PushCount.renderPushNotification("{\"n\":-0}")?.title)
    }

    @Test
    fun plaintextBytesAreBoundedAndStrictUtf8() {
        val sixtyFive = ("{\"n\":1}" + " ".repeat(58)).toByteArray(Charsets.US_ASCII)
        assertEquals(65, sixtyFive.size)
        assertNull(PushCount.renderPlaintext(sixtyFive))
        assertEquals("Kordox：1 项待你处理", PushCount.renderPlaintext(sixtyFive.copyOf(64))?.title)
        // 畸形 UTF-8（孤立续字节、过长编码、截断多字节序列）一律丢弃。
        assertNull(PushCount.decodePlaintext(byteArrayOf(0x7B, 0x80.toByte(), 0x7D)))
        assertNull(PushCount.decodePlaintext(byteArrayOf(0xC0.toByte(), 0xAF.toByte())))
        assertNull(PushCount.decodePlaintext(byteArrayOf(0xE4.toByte(), 0xB8.toByte())))
        assertNull(PushCount.renderPlaintext(ByteArray(0)))
    }

    @Test
    fun plaintextLeadingBomIsStrippedLikePushMessageDataText() {
        // event.data.text() 的 UTF-8 decode 去掉一个前导 BOM，sw.ts 随后才以 TextEncoder 计字节：BOM 不计入 64 B。
        val bom = byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte())
        val padded64 = ("{\"n\":1}" + " ".repeat(57)).toByteArray(Charsets.US_ASCII)
        assertEquals(64, padded64.size)
        assertEquals("{\"n\":7}", PushCount.decodePlaintext(bom + "{\"n\":7}".toByteArray(Charsets.US_ASCII)))
        assertEquals("Kordox：1 项待你处理", PushCount.renderPlaintext(bom + padded64)?.title)
        assertNull(PushCount.renderPlaintext(bom + padded64 + byteArrayOf(0x20)))
        // 只去掉一个：第二个 BOM 作为 U+FEFF 留在文本里（ECMAScript \s 认可、JSON.parse 拒绝）→ 与 sw.ts 同为 null。
        assertNull(PushCount.renderPlaintext(bom + bom + "{\"n\":1}".toByteArray(Charsets.US_ASCII)))
        // BOM 只在开头才被去掉；不完整的 BOM 是畸形 UTF-8。
        assertNull(PushCount.renderPlaintext("{\"n\":1}".toByteArray(Charsets.US_ASCII) + bom))
        assertNull(PushCount.decodePlaintext(bom.copyOf(2) + "{\"n\":1}".toByteArray(Charsets.US_ASCII)))
        assertEquals("", PushCount.decodePlaintext(bom))
        assertNull(PushCount.renderPlaintext(bom))
    }

    @Test
    fun utf8LengthMatchesTextEncoder() {
        assertEquals(1, PushCount.utf8Length("a"))
        assertEquals(2, PushCount.utf8Length(0xE9.toChar().toString()))
        assertEquals(3, PushCount.utf8Length("中"))
        assertEquals(4, PushCount.utf8Length(String(Character.toChars(0x1F600))))
        assertEquals(3, PushCount.utf8Length(0xD800.toChar().toString()))
        assertEquals(3, PushCount.utf8Length(0xDC00.toChar().toString()))
        assertEquals(6, PushCount.utf8Length(0xDC00.toChar().toString() + 0xD800.toChar()))
    }

    private companion object {
        const val VECTOR_FILE = "push-count-vectors.json"

        /** w3 §7.3：w2 §0.6 推送向量（LF、含末尾换行）的 SHA-256。 */
        const val FROZEN_VECTOR_SHA256 = "cfcc12530dbf1e8c62ba305c534be73c76339a0456740f1835c51bf55f7000b9"
    }
}
