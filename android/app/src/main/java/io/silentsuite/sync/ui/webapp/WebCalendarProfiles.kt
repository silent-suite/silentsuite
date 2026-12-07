/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity

internal enum class WebCalendarProfileState {
    ACTIVE, ASKING_ACTIVE, KEPT, ASKING_KEPT, DELETE
}

internal data class WebCalendarProfile(
    val name: String,
    val owner: ExactAccountIdentity?,
    val generation: Long,
    val state: WebCalendarProfileState,
    val keptCount: Long = 0,
) {
    val live get() = state != WebCalendarProfileState.DELETE
    val allowsCalendar get() = state == WebCalendarProfileState.ACTIVE || state == WebCalendarProfileState.ASKING_ACTIVE
    val consent get() = owner?.let { "${it.creationId}:$generation" }

    fun kept(): WebCalendarProfile = if (state == WebCalendarProfileState.KEPT) this else
        copy(state = WebCalendarProfileState.KEPT, keptCount = Math.incrementExact(keptCount))

    fun restoreChoice(): WebCalendarProfile = when (state) {
        WebCalendarProfileState.ASKING_ACTIVE -> copy(state = WebCalendarProfileState.ACTIVE)
        WebCalendarProfileState.ASKING_KEPT -> kept()
        else -> this
    }
}

internal data class WebCalendarLedger(
    val lastGeneration: Long = 0,
    val profiles: List<WebCalendarProfile> = emptyList(),
    val legacyProfilesAdopted: Boolean = false,
)

internal data class WebCalendarOffer(val profileName: String, val generation: Long, val keptCount: Long) {
    fun matches(profile: WebCalendarProfile) =
        profile.name == profileName && profile.generation == generation && profile.keptCount == keptCount
}

internal fun WebCalendarProfile.offer() = WebCalendarOffer(name, generation, keptCount)

/** An open removal or disable prompt, valid only in the process that created it. */
internal class WebCalendarChoice(val profile: WebCalendarProfile)

/**
 * Serializes ledger updates and their AccountManager writes. The lock coordinates this process;
 * Android can still remove or replace an account between AccountManager calls.
 */
internal class WebCalendarProfiles(
    private val read: () -> WebCalendarLedger,
    private val save: (WebCalendarLedger) -> Unit,
    private val accounts: Accounts,
    private val closeViews: (String) -> Unit,
) {
    private val choices = mutableMapOf<String, WebCalendarChoice>()

    interface Accounts {
        fun identities(): List<ExactAccountIdentity>
        fun current(row: ExactAccountIdentity): Boolean
        fun consent(row: ExactAccountIdentity): String?
        fun writeConsent(row: ExactAccountIdentity, value: String?): Boolean
    }

    @Synchronized
    fun records(): List<WebCalendarProfile> = read().profiles

    @Synchronized
    fun enabledProfile(row: ExactAccountIdentity): WebCalendarProfile? {
        if (!accounts.current(row)) return null
        val consent = accounts.consent(row) ?: return null
        return read().profiles.singleOrNull { it.owner == row && it.allowsCalendar && it.consent == consent }
            ?.takeIf { accounts.current(row) }
    }

    // Checking availability can load WebView. Resolve consent and the ledger first.
    fun enabledProfile(row: ExactAccountIdentity, available: () -> Boolean): WebCalendarProfile? =
        enabledProfile(row)?.takeIf { available() }

    @Synchronized
    fun enable(row: ExactAccountIdentity, eligible: () -> Boolean): Boolean {
        val ledger = read()
        if (!accounts.current(row) || !eligible()) return false
        if (enabledProfile(row) != null) return true
        if (ledger.profiles.any {
                (it.live && it.owner == row) || (it.state == WebCalendarProfileState.KEPT && it.sameAccount(row))
            })
            return false
        val generation = Math.incrementExact(ledger.lastGeneration)
        val name = WebAppAccountBinding.profileName(row.type, row.name, row.creationId, generation) ?: return false
        val profile = WebCalendarProfile(name, row, generation, WebCalendarProfileState.ACTIVE)
        // A crash after this write leaves a recoverable record. No view can open without consent.
        save(ledger.copy(lastGeneration = generation, profiles = ledger.profiles + profile))
        if (writeConsentFor(profile)) return true
        save(ledger.copy(lastGeneration = generation))
        return false
    }

    @Synchronized
    fun recover(offer: WebCalendarOffer, row: ExactAccountIdentity, eligible: () -> Boolean): Boolean {
        val ledger = read()
        val kept = ledger.profiles.singleOrNull { offer.matches(it) && it.state == WebCalendarProfileState.KEPT }
            ?: return false
        if (!kept.sameAccount(row) || !accounts.current(row) || !eligible() ||
            ledger.profiles.any { it.name != kept.name && it.live && it.owner == row }
        ) return false
        val active = kept.copy(owner = row, state = WebCalendarProfileState.ACTIVE)
        save(ledger.replacing(active))
        if (writeConsentFor(active)) return true
        save(ledger.replacing(active.kept()))
        return false
    }

    @Synchronized
    fun reconcileAtStart(
        bundlePresent: Boolean,
        allowLegacyAdoption: Boolean = bundlePresent,
        readProfileNames: () -> Collection<String>?,
        deletionVerified: (WebCalendarProfile) -> Boolean = { true },
        deleteProfile: (String) -> Unit,
    ) {
        val ledger = read()
        val adoptLegacy = allowLegacyAdoption && !ledger.legacyProfilesAdopted
        val profileNames = if (adoptLegacy || ledger.profiles.any { it.state == WebCalendarProfileState.DELETE })
            readProfileNames() else null
        val rows = accounts.identities()
        val restored = ledger.profiles.map { it.restoreChoice() }.map { profile ->
            val owner = profile.owner
            if (profile.state == WebCalendarProfileState.ACTIVE &&
                (!bundlePresent || owner == null || owner !in rows || accounts.consent(owner) != profile.consent)
            ) profile.kept() else profile
        }.toMutableList()
        var generation = ledger.lastGeneration
        val legacyOwners = rows.associateBy { WebAppAccountBinding.profileName(it.type, it.name, it.creationId) }
        for (name in if (adoptLegacy) profileNames.orEmpty() else emptyList()) {
            if (!WebAppAccountBinding.legacyProfile.matches(name) || restored.any { it.name == name }) continue
            val owner = legacyOwners[name]
            // A generation already bound to this row takes precedence. Preserve both on disk.
            val unclaimedOwner = owner?.takeUnless { row -> restored.any { it.live && it.owner == row } }
            generation = Math.incrementExact(generation)
            restored += WebCalendarProfile(name, unclaimedOwner, generation, WebCalendarProfileState.KEPT, keptCount = 1)
        }
        val reconciled = ledger.copy(
            lastGeneration = generation,
            profiles = restored,
            legacyProfilesAdopted = ledger.legacyProfilesAdopted || (adoptLegacy && profileNames != null),
        )
        if (reconciled != ledger) save(reconciled)

        for (row in rows) {
            val consent = accounts.consent(row) ?: continue
            if (restored.none { it.owner == row && it.allowsCalendar && it.consent == consent })
                clearConsentIfMatches(row, consent)
        }
        // The catalog was read before any deletion this process. WebView can acknowledge a
        // deletion before persisting its catalog, so the request alone cannot clear the ledger.
        if (profileNames == null) return
        val remaining = restored.filterNot {
            it.state == WebCalendarProfileState.DELETE && it.name !in profileNames && deletionVerified(it)
        }
        if (remaining.size != restored.size) save(reconciled.copy(profiles = remaining))
        for (profile in remaining) {
            if (profile.state == WebCalendarProfileState.DELETE && profile.name in profileNames) deleteProfile(profile.name)
        }
    }

    @Synchronized
    fun reconcileRows() {
        val ledger = read()
        val rows = accounts.identities()
        val profiles = ledger.profiles.map {
            if (it.state == WebCalendarProfileState.ACTIVE && it.owner !in rows) {
                closeViews(it.name)
                it.kept()
            } else it
        }
        if (profiles != ledger.profiles) save(ledger.copy(profiles = profiles))
    }

    @Synchronized
    fun deleteKept(offer: WebCalendarOffer): Boolean {
        val ledger = read()
        val profile = ledger.profiles.singleOrNull { offer.matches(it) && it.state == WebCalendarProfileState.KEPT }
            ?: return false
        save(ledger.replacing(profile.copy(state = WebCalendarProfileState.DELETE)))
        return true
    }

    @Synchronized
    fun beginChoice(row: ExactAccountIdentity, expected: WebCalendarOffer? = null): WebCalendarChoice? {
        if (!accounts.current(row)) return null
        val ledger = read()
        val profile = ledger.profiles.singleOrNull { it.owner == row && it.live } ?: return null
        if (expected != null && !expected.matches(profile)) return null
        val asking = when (profile.state) {
            WebCalendarProfileState.ACTIVE -> WebCalendarProfileState.ASKING_ACTIVE
            WebCalendarProfileState.KEPT -> WebCalendarProfileState.ASKING_KEPT
            else -> return null
        }
        save(ledger.replacing(profile.copy(state = asking)))
        return WebCalendarChoice(profile).also { choices[profile.name] = it }
    }

    @Synchronized
    fun settleChoice(choice: WebCalendarChoice, delete: Boolean): WebCalendarProfile? {
        val name = choice.profile.name
        if (choices[name] !== choice) return null
        val ledger = read()
        val asking = ledger.profiles.singleOrNull { it.name == name } ?: return null
        val next = if (delete) asking.copy(state = WebCalendarProfileState.DELETE) else asking.restoreChoice()
        save(ledger.replacing(next))
        choices.remove(name)
        if (delete) {
            try {
                val row = checkNotNull(asking.owner)
                val consent = checkNotNull(asking.consent)
                if (!clearConsentIfMatches(row, consent)) return null
            } finally {
                closeViews(name)
            }
        }
        return next
    }

    private fun writeConsentFor(profile: WebCalendarProfile): Boolean {
        val row = checkNotNull(profile.owner)
        val consent = checkNotNull(profile.consent)
        if (!accounts.current(row)) return false
        val written = accounts.writeConsent(row, consent)
        if (written && accounts.current(row)) return true
        // If the row was replaced during the write, remove only our attempted value.
        clearConsentIfMatches(row, consent, requireCurrent = false)
        return false
    }

    private fun clearConsentIfMatches(row: ExactAccountIdentity, consent: String, requireCurrent: Boolean = true): Boolean =
        (requireCurrent && !accounts.current(row)) || accounts.consent(row) != consent ||
            accounts.writeConsent(row, null)

    private fun WebCalendarLedger.replacing(profile: WebCalendarProfile) =
        copy(profiles = profiles.map { if (it.name == profile.name) profile else it })
}

internal fun WebCalendarProfile.sameAccount(row: ExactAccountIdentity) =
    owner?.let { it.type == row.type && it.name == row.name } == true
