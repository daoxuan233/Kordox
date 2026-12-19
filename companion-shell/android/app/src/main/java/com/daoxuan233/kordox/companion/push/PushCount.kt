// companion-shell —— 推送计数：companion/src/sw.ts parsePushCount（:108-129）与 renderPushNotification（:140-145）的
// Kotlin 逐条端口（w2 §0.4「推送接收与计数」、S01-D5）。期望与 TS 共用 w2 §0.6 冻结向量
// （src/test/resources/push-count-vectors.json，PushCountTest 逐项核对）。
//
// 逐条对应：
//   ① typeof text !== 'string' 或 TextEncoder 字节数 > MAX_PUSH_BYTES → null（utf8Length 与 TextEncoder 同口径：
//      孤立代理按 U+FFFD 计 3 字节）；
//   ② CANONICAL_PUSH 原文形状（JS 的 \s 是 ECMAScript WhiteSpace ∪ LineTerminator，Java 正则的 \s 不同，下面逐字符写出；
//      整串匹配 matchEntire 等价于无 m 标志的 ^…$），在解析之前拒绝重复键与转义键；
//   ③ JSON.parse：ECMA-404 只把 SP / HT / LF / CR 当空白，数字整数部分不得有前导零（{"n":01} 拒绝）；
//      数值按 IEEE 754 最近舍入解析（ECMAScript 与 java.lang.Double.parseDouble 一致，{"n":1e400} → 无穷 → 拒绝）；
//   ④ 恰一个键 "n"，且 Number.isSafeInteger(count) && count >= 0（-0 通过并按 0 计）；
//   ⑤ 显示值 > 99 为 "99+"，标题 "Kordox：<N> 项待你处理"，tag = "kordox-pending"。

package com.daoxuan233.kordox.companion.push

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction

object PushCount {
    /** sw.ts:18 MAX_PUSH_BYTES。 */
    const val MAX_PUSH_BYTES: Int = 64

    /** sw.ts:17 NOTIFICATION_TAG。 */
    const val NOTIFICATION_TAG: String = "kordox-pending"

    /** Number.MAX_SAFE_INTEGER（2^53 − 1）。 */
    const val MAX_SAFE_INTEGER: Long = 9007199254740991L

    /** ECMAScript \s：TAB、LF、VT、FF、CR、SP、NBSP、U+1680、U+2000–U+200A、U+2028、U+2029、U+202F、U+205F、U+3000、U+FEFF。 */
    private const val JS_SPACE =
        """[\t\n\x{0B}\f\r\x{20}\x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]"""

    /** sw.ts:108 的数字形状 -?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?（\d 只含 ASCII 数字）。 */
    private const val NUMBER_SHAPE = """-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?"""

    /** sw.ts:108 CANONICAL_PUSH：^\s*\{\s*"n"\s*:\s*<数字>\s*\}\s*$。 */
    private val CANONICAL_PUSH = Regex(
        JS_SPACE + "*\\{" + JS_SPACE + "*\"n\"" + JS_SPACE + "*:" + JS_SPACE + "*(" + NUMBER_SHAPE + ")" +
            JS_SPACE + "*\\}" + JS_SPACE + "*",
    )

    /** 通过 CANONICAL_PUSH 后，JSON.parse 仍接受的全部字符：结构字符、数字字符与 JSON 空白（SP / HT / LF / CR）。 */
    private const val JSON_PARSEABLE = "{}\":n0123456789+-.eE \t\n\r"

    /** sw.ts parsePushCount：合法则返回计数（0..2^53−1），否则 null。 */
    @JvmStatic
    fun parsePushCount(text: String?): Long? {
        if (text == null || utf8Length(text) > MAX_PUSH_BYTES) return null
        val match = CANONICAL_PUSH.matchEntire(text) ?: return null
        if (!text.all { it in JSON_PARSEABLE }) return null
        val number = match.groupValues[1]
        val integerDigits = number.removePrefix("-").takeWhile { it in '0'..'9' }
        if (integerDigits.length > 1 && integerDigits[0] == '0') return null
        val value = number.toDouble()
        if (value.isNaN() || value.isInfinite() || value != Math.floor(value)) return null
        if (value < 0.0 || value > MAX_SAFE_INTEGER.toDouble()) return null
        return value.toLong()
    }

    /** sw.ts renderPushNotification 的通知部分：只含计数的标题与固定 tag；非法载荷返回 null（调用方静默丢弃）。 */
    class PushRendering(val title: String, val tag: String)

    @JvmStatic
    fun renderPushNotification(text: String?): PushRendering? {
        val count = parsePushCount(text) ?: return null
        val shown = if (count > 99) "99+" else count.toString()
        return PushRendering(title = "Kordox：$shown 项待你处理", tag = NOTIFICATION_TAG)
    }

    /**
     * connector 解密后的明文字节 → 文本，与 sw.ts 的 event.data.text()（Push API：WHATWG“UTF-8 decode”）同口径：
     * 去掉至多一个前导 BOM（EF BB BF），其后的字节数即 sw.ts 以 TextEncoder 计得的字节数，> 64 B 静默丢弃（w2 §0.4）；
     * 严格 UTF-8（S01 §4.2 P10）：畸形序列直接丢弃——浏览器会替换为 U+FFFD，而 U+FFFD 必然使 CANONICAL_PUSH 不匹配，
     * 两端结果同为 null。
     */
    @JvmStatic
    fun decodePlaintext(content: ByteArray): String? {
        val start = if (hasUtf8Bom(content)) UTF8_BOM_BYTES else 0
        if (content.size - start > MAX_PUSH_BYTES) return null
        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        return try {
            decoder.decode(ByteBuffer.wrap(content, start, content.size - start)).toString()
        } catch (error: CharacterCodingException) {
            null
        }
    }

    private const val UTF8_BOM_BYTES = 3

    private fun hasUtf8Bom(content: ByteArray): Boolean =
        content.size >= UTF8_BOM_BYTES &&
            content[0] == 0xEF.toByte() &&
            content[1] == 0xBB.toByte() &&
            content[2] == 0xBF.toByte()

    /** 明文校验先于任何通知展示：解码、解析、渲染任一步失败都返回 null。 */
    @JvmStatic
    fun renderPlaintext(content: ByteArray): PushRendering? = decodePlaintext(content)?.let { renderPushNotification(it) }

    /** 与 TextEncoder.encode(text).length 相同的 UTF-8 字节数（孤立代理按 U+FFFD 计 3 字节）。 */
    @JvmStatic
    fun utf8Length(text: String): Int {
        var bytes = 0
        var index = 0
        while (index < text.length) {
            val unit = text[index]
            when {
                unit.code < 0x80 -> bytes += 1
                unit.code < 0x800 -> bytes += 2
                Character.isHighSurrogate(unit) && index + 1 < text.length && Character.isLowSurrogate(text[index + 1]) -> {
                    bytes += 4
                    index++
                }
                else -> bytes += 3
            }
            index++
        }
        return bytes
    }
}
