package io.silentsuite.sync.externalcaldav

import java.util.Base64
import java.util.Locale

/** Compare two projections made by the same device. Before values come from the retained provider component. */
internal object ReplicaChanges {
    val fields = setOf("SUMMARY", "DESCRIPTION", "LOCATION", "DTSTART", "DTEND")
    private val scheduledField = Regex("(?im)^(?:[A-Z0-9-]+\\.)?(METHOD|ATTENDEE|ORGANIZER|VOTER)(?:;|:)")
    fun scheduling(raw: String) = scheduledField.containsMatchIn(unfold(raw))
    private fun unfold(raw: String) = raw.replace("\r\n", "\n").replace(Regex("\n[ \t]"), "")

    data class Part(val uid: String, val rid: Map<String, String>?, val values: Map<String, Any?>,
                    val other: List<String>, val lines: List<String>) {
        val key get() = mapOf("uid" to uid, "recurrenceId" to rid)
    }

    fun parts(raw: String): List<Part> {
        val result = mutableListOf<Part>()
        var event: MutableList<String>? = null
        for (line in unfold(raw).lineSequence()) {
            if (line.equals("BEGIN:VEVENT", true)) {
                require(event == null)
                event = mutableListOf()
            } else if (line.equals("END:VEVENT", true)) {
                result += part(requireNotNull(event))
                event = null
            } else event?.add(line)
        }
        require(event == null && result.isNotEmpty() && result.count { it.rid == null } == 1 &&
            result.map { it.uid }.distinct().size == 1 && result.distinctBy { it.rid }.size == result.size)
        return result
    }

    private fun part(lines: List<String>): Part {
        val values = mutableMapOf<String, Any?>()
        val other = mutableListOf<String>()
        var depth = 0
        for (line in lines) {
            val label = line.substringBefore(':')
            val name = label.substringBefore(';').uppercase(Locale.ROOT)
            if (name == "END") depth--
            if (depth != 0 || name !in fields + setOf("UID", "RECURRENCE-ID")) {
                if (depth != 0 || name != "DTSTAMP") other += line
            } else {
                require(name !in values && ':' in line)
                val value = line.substringAfter(':')
                values[name] = when (name) {
                    "DTSTART", "DTEND", "RECURRENCE-ID" -> temporal(label, value)
                    "UID" -> value
                    else -> Regex("""\\(.)""").replace(value) {
                        when (val c = it.groupValues[1]) {
                            "n", "N" -> "\n"
                            ",", ";", "\\" -> c
                            else -> throw IllegalArgumentException("Invalid iCalendar text escape")
                        }
                    }
                }
            }
            if (name == "BEGIN") depth++
        }
        @Suppress("UNCHECKED_CAST")
        return Part(values.remove("UID") as? String ?: throw IllegalArgumentException("Missing UID"),
            values.remove("RECURRENCE-ID") as? Map<String, String>, values, other, lines)
    }

    private fun temporal(label: String, value: String): Map<String, String> {
        val params = label.split(';').drop(1)
        require(params.all { it.startsWith("TZID=", true) || it.equals("VALUE=DATE", true) || it.equals("VALUE=DATE-TIME", true) })
        val zone = params.singleOrNull { it.startsWith("TZID=", true) }?.substringAfter('=')?.trim('"')
        val form = when {
            zone != null -> "tzid"
            value.length == 8 -> "date"
            value.endsWith('Z') -> "utc"
            else -> "floating"
        }
        return buildMap { put("form", form); put("value", value); if (zone != null) put("tzid", zone) }
    }

    data class Edit(val component: Part, val changes: List<Map<String, Any?>>)

    fun edit(original: String, rendered: String, proposal: String): Edit? {
        require(!scheduling(original) && !scheduling(proposal))
        val sources = parts(original).associateBy { it.key }
        val before = parts(rendered).associateBy { it.key }
        val after = parts(proposal).associateBy { it.key }
        require(before.keys == after.keys)
        val edits = mutableListOf<Edit>()
        for ((key, local) in after) {
            val old = before.getValue(key)
            require(old.other == local.other)
            val changes = fields.filter { old.values[it] != local.values[it] }.map { field ->
                val source = requireNotNull(sources[key]).values[field]
                // A timezone conversion, truncated text or substituted end is not a faithful editing base.
                require(source == old.values[field])
                mapOf("field" to field, "before" to source, "after" to local.values[field])
            }
            if (changes.isNotEmpty()) edits += Edit(sources.getValue(key), changes)
        }
        require(edits.size <= 1)
        return edits.singleOrNull()
    }

    // Event.write generates a VEVENT timestamp and a calendar PRODID containing the
    // CalendarProvider mutator packages. The provider clears those packages with DIRTY.
    fun sameDeviceSnapshot(a: String, b: String): Boolean {
        fun stable(text: String): List<String> {
            val components = ArrayDeque<String>()
            return unfold(text).lineSequence().map { line ->
                if (line.startsWith("BEGIN:")) components.addLast(line.substringAfter(':'))
                if (line.startsWith("END:")) components.removeLastOrNull()
                when {
                    components.size == 1 && components.last() == "VCALENDAR" && line.startsWith("PRODID:") -> "PRODID:"
                    components.lastOrNull() == "VEVENT" && line.startsWith("DTSTAMP:") -> "DTSTAMP:"
                    else -> line
                }
            }.toList()
        }
        return stable(a) == stable(b)
    }

    fun sameProjection(a: String, b: String): Boolean {
        fun comparable(text: String) = parts(text).associate { it.key to (it.values to it.other) }
        return comparable(a) == comparable(b)
    }

    fun create(raw: String): Pair<Part, String> {
        require(!scheduling(raw))
        val part = parts(raw).single()
        // The wire accepts one VEVENT. Never drop a timezone definition required by the draft.
        require(!unfold(raw).contains("BEGIN:VTIMEZONE", true) || part.lines.none { it.contains("TZID=", true) })
        val event = (listOf("BEGIN:VEVENT") + part.lines + "END:VEVENT").joinToString("\r\n", postfix = "\r\n")
        return part to Base64.getEncoder().encodeToString(event.toByteArray())
    }
}
