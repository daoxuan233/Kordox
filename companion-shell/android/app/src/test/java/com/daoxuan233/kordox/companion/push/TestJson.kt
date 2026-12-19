// companion-shell —— 单测专用的最小 JSON 读取器（只为读取 push-count-vectors.json；不引入任何测试期 JSON 依赖）。
// 对象 → LinkedHashMap，数组 → List，字符串按 JSON 转义还原，数字保留原文（由调用方按需转 Long），true / false / null。

package com.daoxuan233.kordox.companion.push

internal object TestJson {
    class Number(val text: String)

    fun parse(text: String): Any? {
        val parser = Parser(text)
        val value = parser.value()
        parser.skipSpace()
        require(parser.position == text.length) { "trailing content at ${parser.position}" }
        return value
    }

    private class Parser(private val text: String) {
        var position = 0

        fun skipSpace() {
            while (position < text.length && text[position] in " \t\n\r") position++
        }

        fun value(): Any? {
            skipSpace()
            require(position < text.length) { "unexpected end" }
            return when (val c = text[position]) {
                '{' -> objectValue()
                '[' -> arrayValue()
                '"' -> stringValue()
                't' -> literal("true", true)
                'f' -> literal("false", false)
                'n' -> literal("null", null)
                else -> if (c == '-' || c in '0'..'9') numberValue() else error("unexpected '$c' at $position")
            }
        }

        private fun literal(word: String, result: Any?): Any? {
            require(text.startsWith(word, position)) { "expected $word at $position" }
            position += word.length
            return result
        }

        private fun objectValue(): Map<String, Any?> {
            val result = LinkedHashMap<String, Any?>()
            position++
            skipSpace()
            if (text[position] == '}') {
                position++
                return result
            }
            while (true) {
                skipSpace()
                val key = stringValue()
                skipSpace()
                require(text[position] == ':') { "expected ':' at $position" }
                position++
                require(!result.containsKey(key)) { "duplicate key $key" }
                result[key] = value()
                skipSpace()
                when (text[position++]) {
                    ',' -> continue
                    '}' -> return result
                    else -> error("expected ',' or '}' at ${position - 1}")
                }
            }
        }

        private fun arrayValue(): List<Any?> {
            val result = ArrayList<Any?>()
            position++
            skipSpace()
            if (text[position] == ']') {
                position++
                return result
            }
            while (true) {
                result.add(value())
                skipSpace()
                when (text[position++]) {
                    ',' -> continue
                    ']' -> return result
                    else -> error("expected ',' or ']' at ${position - 1}")
                }
            }
        }

        private fun stringValue(): String {
            require(text[position] == '"') { "expected string at $position" }
            position++
            val out = StringBuilder()
            while (true) {
                val c = text[position++]
                when {
                    c == '"' -> return out.toString()
                    c == '\\' -> {
                        when (val escape = text[position++]) {
                            '"' -> out.append('"')
                            '\\' -> out.append('\\')
                            '/' -> out.append('/')
                            'b' -> out.append('\b')
                            'f' -> out.append(12.toChar())
                            'n' -> out.append('\n')
                            'r' -> out.append('\r')
                            't' -> out.append('\t')
                            'u' -> {
                                out.append(text.substring(position, position + 4).toInt(16).toChar())
                                position += 4
                            }
                            else -> error("bad escape '$escape'")
                        }
                    }
                    c.code < 0x20 -> error("control character in string at ${position - 1}")
                    else -> out.append(c)
                }
            }
        }

        private fun numberValue(): Number {
            val start = position
            while (position < text.length && text[position] in "+-0123456789.eE") position++
            return Number(text.substring(start, position))
        }
    }
}
