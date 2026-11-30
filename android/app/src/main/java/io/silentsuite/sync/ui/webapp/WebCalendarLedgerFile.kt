/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.util.AtomicFile
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException

/** Accessed under the profile ledger's process-wide lock. */
internal class WebCalendarLedgerFile(base: File) {
    private val file = AtomicFile(base)
    private var cached: WebCalendarLedger? = null

    fun read(): WebCalendarLedger = cached ?: load().also { cached = it }

    private fun load(): WebCalendarLedger {
        val raw = try {
            file.openRead().use { it.readBytes().toString(Charsets.UTF_8) }
        } catch (missing: FileNotFoundException) {
            if (file.baseFile.exists()) throw missing
            return WebCalendarLedger()
        }
        val root = JSONObject(raw)
        require(root.getInt("version") == 1)
        val entries = root.getJSONArray("profiles")
        val profiles = (0 until entries.length()).map { index ->
            val entry = entries.getJSONObject(index)
            val identity = entry.optJSONObject("owner")?.let {
                ExactAccountIdentity(it.getString("type"), it.getString("name"), it.getString("creationId"))
            }
            WebCalendarProfile(
                name = entry.getString("name"),
                owner = identity,
                generation = entry.getLong("generation"),
                state = WebCalendarProfileState.valueOf(entry.getString("state")),
                keptCount = entry.getLong("keptCount"),
            )
        }
        val last = root.getLong("lastGeneration")
        require(last >= 0 && profiles.all {
            it.generation in 1..last && it.keptCount >= 0 && PROFILE_NAME.matches(it.name) &&
                (it.owner != null || !it.allowsCalendar)
        })
        require(profiles.distinctBy { it.name }.size == profiles.size)
        require(profiles.distinctBy { it.generation }.size == profiles.size)
        val liveOwners = profiles.filter { it.live }.mapNotNull { it.owner }
        require(liveOwners.distinct().size == liveOwners.size)
        return WebCalendarLedger(last, profiles, legacyProfilesAdopted = root.optBoolean("legacyProfilesAdopted"))
    }

    fun save(ledger: WebCalendarLedger) {
        val entries = JSONArray()
        for (profile in ledger.profiles) {
            entries.put(JSONObject().apply {
                put("name", profile.name)
                put("generation", profile.generation)
                put("state", profile.state.name)
                put("keptCount", profile.keptCount)
                profile.owner?.let { owner ->
                    put("owner", JSONObject()
                        .put("type", owner.type).put("name", owner.name).put("creationId", owner.creationId))
                }
            })
        }
        val bytes = JSONObject().put("version", 1).put("lastGeneration", ledger.lastGeneration)
            .put("legacyProfilesAdopted", ledger.legacyProfilesAdopted)
            .put("profiles", entries).toString().toByteArray(Charsets.UTF_8)
        val stream = file.startWrite()
        try {
            stream.write(bytes)
            stream.fd.sync()
        } catch (failure: IOException) {
            file.failWrite(stream)
            throw failure
        }
        file.finishWrite(stream)
        // AtomicFile logs rename failures instead of returning them.
        cached = null
        if (!file.openRead().use { it.readBytes() }.contentEquals(bytes))
            throw IOException("Web calendar ledger write could not be verified")
        cached = ledger
    }

    private companion object {
        val PROFILE_NAME = Regex("webapp-(v2-)?[0-9a-f]{32}")
    }
}
