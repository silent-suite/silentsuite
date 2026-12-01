package io.silentsuite.sync.externalcaldav

import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction

private const val MAX_DEPTH = 8
private const val MAX_ENTRIES = 16

internal fun wireRequire(condition: Boolean) {
    require(condition) { "Invalid external calendar wire data" }
}

internal fun wireUtf8(bytes: ByteArray, offset: Int = 0, length: Int = bytes.size - offset): String =
    Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
        .decode(ByteBuffer.wrap(bytes, offset, length)).toString()

/** Read the narrow MessagePack schema before any map decoder can discard duplicates. */
internal class ExternalCalDavMessagePack(bytes: ByteArray, offset: Int, length: Int) {
    private val source = ByteBuffer.wrap(bytes, offset, length)

    fun read(): Any? {
        val result = value(0)
        wireRequire(!source.hasRemaining())
        return result
    }

    private fun u8(): Int = source.get().toInt() and 0xff
    private fun u16(): Int = source.short.toInt() and 0xffff

    private fun string(length: Int): String {
        wireRequire(length in 0..source.remaining())
        val result = wireUtf8(source.array(), source.position(), length)
        source.position(source.position() + length)
        return result
    }

    private fun map(count: Int, depth: Int): Map<String, Any?> {
        wireRequire(count in 0..MAX_ENTRIES)
        val result = mutableMapOf<String, Any?>()
        repeat(count) {
            val key = value(depth + 1) as? String ?: throw IllegalArgumentException()
            wireRequire(!result.containsKey(key))
            result[key] = value(depth + 1)
        }
        return result
    }

    private fun value(depth: Int): Any? {
        wireRequire(depth <= MAX_DEPTH)
        val tag = u8()
        return when {
            tag <= 0x7f -> tag.toLong()
            tag >= 0xe0 -> (tag - 256).toLong()
            (tag and 0xe0) == 0xa0 -> string(tag and 0x1f)
            (tag and 0xf0) == 0x80 -> map(tag and 0x0f, depth)
            else -> when (tag) {
                0xc0 -> null
                0xc2 -> false
                0xc3 -> true
                0xcc -> u8().toLong()
                0xcd -> u16().toLong()
                0xce -> source.int.toLong() and 0xffff_ffffL
                0xcf -> source.long.also { wireRequire(it >= 0) }
                0xd0 -> source.get().toLong()
                0xd1 -> source.short.toLong()
                0xd2 -> source.int.toLong()
                0xd3 -> source.long
                0xd9 -> string(u8())
                0xda -> string(u16())
                0xdb -> string(source.int)
                0xde -> map(u16(), depth)
                0xdf -> map(source.int, depth)
                else -> throw IllegalArgumentException()
            }
        }
    }
}

/** Strict, bounded JSON for the wire's maps, arrays, strings and integer scalars. */
internal class ExternalCalDavJson(bytes: ByteArray) {
    private val source = wireUtf8(bytes)
    private var offset = 0

    fun read(): Any? {
        val result = value(0)
        whitespace()
        wireRequire(offset == source.length)
        return result
    }

    private fun peek(): Char = source.getOrElse(offset) { '\u0000' }

    private fun whitespace() {
        while (peek() in " \t\r\n") offset++
    }

    private fun consume(char: Char): Boolean {
        whitespace()
        if (peek() != char) return false
        offset++
        return true
    }

    private fun value(depth: Int): Any? {
        wireRequire(depth <= MAX_DEPTH)
        whitespace()
        return when (peek()) {
            '{' -> map(depth)
            '[' -> array(depth)
            '"' -> string()
            't' -> literal("true", true)
            'f' -> literal("false", false)
            'n' -> literal("null", null)
            '-', in '0'..'9' -> integer()
            else -> throw IllegalArgumentException()
        }
    }

    private fun map(depth: Int): Map<String, Any?> {
        offset++
        val result = mutableMapOf<String, Any?>()
        if (consume('}')) return result
        do {
            whitespace()
            wireRequire(result.size < MAX_ENTRIES && peek() == '"')
            val key = string()
            wireRequire(!result.containsKey(key) && consume(':'))
            result[key] = value(depth + 1)
        } while (consume(','))
        wireRequire(consume('}'))
        return result
    }

    private fun array(depth: Int): List<Any?> {
        offset++
        val result = mutableListOf<Any?>()
        if (consume(']')) return result
        do {
            wireRequire(result.size < MAX_ENTRIES)
            result.add(value(depth + 1))
        } while (consume(','))
        wireRequire(consume(']'))
        return result
    }

    private fun literal(token: String, result: Any?): Any? {
        wireRequire(source.startsWith(token, offset))
        offset += token.length
        return result
    }

    private fun integer(): Long {
        val start = offset
        if (peek() == '-') offset++
        wireRequire(peek() in '0'..'9')
        if (peek() == '0') offset++
        else while (peek() in '0'..'9') offset++
        return source.substring(start, offset).toLong()
    }

    private fun string(): String {
        offset++
        val result = StringBuilder()
        while (offset < source.length) {
            val char = source[offset++]
            if (char == '"') {
                wireRequire(Charsets.UTF_8.newEncoder().canEncode(result))
                return result.toString()
            }
            wireRequire(char >= ' ')
            result.append(if (char == '\\') escape() else char)
        }
        throw IllegalArgumentException()
    }

    private fun escape(): Char {
        wireRequire(offset < source.length)
        return when (val char = source[offset++]) {
            '"', '\\', '/' -> char
            'b' -> '\b'
            'f' -> '\u000c'
            'n' -> '\n'
            'r' -> '\r'
            't' -> '\t'
            'u' -> {
                wireRequire(source.length - offset >= 4)
                val digits = source.substring(offset, offset + 4)
                wireRequire(digits.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' })
                offset += 4
                digits.toInt(16).toChar()
            }
            else -> throw IllegalArgumentException()
        }
    }
}
