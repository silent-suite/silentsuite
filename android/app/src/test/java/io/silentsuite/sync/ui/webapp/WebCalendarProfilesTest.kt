package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebCalendarProfilesTest {
    private val row = ExactAccountIdentity("app", "calendar@example.invalid", "first")
    private val replacement = row.copy(creationId = "second")
    private val sibling = row.copy(name = "sibling@example.invalid")

    @Test fun consentIsAnExplicitWriteForTheExactRowAndGeneration() {
        val f = Fixture(row, sibling)
        assertNull(f.profiles.enabledProfile(row))
        assertFalse(f.profiles.enable(row) { false })
        assertTrue(f.profiles.enable(row) { true })
        val profile = f.enabled(row)
        assertEquals("first:${profile.generation}", f.consent(row))
        assertNull(f.profiles.enabledProfile(sibling))
        assertNull(f.profiles.enabledProfile(replacement))
        f.consent[row.name] = "first:${profile.generation + 1}"
        assertNull(f.profiles.enabledProfile(row))
    }

    @Test fun enabledProfileSkipsAvailabilityWithoutConsent() {
        val f = Fixture(row)
        assertTrue(f.profiles.enable(row) { true })
        val profile = f.enabled(row)
        assertEquals(profile, f.profiles.enabledProfile(row) { true })
        assertNull(f.profiles.enabledProfile(row) { false })

        f.consent.remove(row.name)
        assertNull(f.profiles.enabledProfile(row) {
            throw AssertionError("Checked WebView availability without stored consent")
        })
    }

    @Test fun aReplacementDuringTheWriteCannotInheritConsent() {
        val f = Fixture(row, sibling)
        assertTrue(f.profiles.enable(sibling) { true })
        val siblingProfile = f.enabled(sibling)
        f.onWrite = { target, value ->
            if (target == row && value != null) f.rows[row.name] = replacement
        }
        assertFalse(f.profiles.enable(row) { true })
        assertNull(f.consent(replacement))
        assertNull(f.profiles.enabledProfile(replacement))
        assertEquals(siblingProfile, f.enabled(sibling))
    }

    @Test fun removalAfterAdmissionKeepsTheOldProfileAndRequiresAnExplicitRecovery() {
        val f = Fixture(row)
        assertTrue(f.profiles.enable(row) { true })
        val active = f.enabled(row)
        f.rows[row.name] = replacement
        f.consent.remove(row.name)
        f.profiles.reconcileRows()
        assertEquals(listOf(active.name), f.closed)
        val kept = f.profiles.records().single()
        assertEquals(WebCalendarProfileState.KEPT, kept.state)
        assertFalse(f.profiles.enable(replacement) { true })
        assertFalse(f.profiles.recover(kept.offer(), row) { true })
        assertFalse(f.profiles.recover(kept.offer(), replacement) { false })
        assertTrue(f.profiles.recover(kept.offer(), replacement) { true })
        assertEquals(active.name, f.enabled(replacement).name)
        assertEquals(active.generation, f.enabled(replacement).generation)
        assertFalse(f.profiles.deleteKept(kept.offer()))
    }

    @Test fun rollbackAndUpgradeAllowExplicitRecoveryByTheSameRow() {
        val f = Fixture(row)
        assertTrue(f.profiles.enable(row) { true })
        val active = f.enabled(row)
        f.profiles.reconcileAtStart(bundlePresent = false, readProfileNames = { listOf(active.name) }) { error("unconfirmed deletion") }
        val kept = f.profiles.records().single()
        assertNull(f.consent(row))
        assertFalse(f.profiles.enable(row) { true })
        f.profiles.reconcileAtStart(bundlePresent = true, readProfileNames = { listOf(active.name) }) { error("unconfirmed deletion") }
        assertTrue(f.profiles.recover(kept.offer(), row) { true })
        assertEquals(active.name, f.enabled(row).name)
        f.profiles.reconcileAtStart(bundlePresent = false, readProfileNames = { listOf(active.name) }) { error("unconfirmed deletion") }
        val keptAgain = f.profiles.records().single()
        assertEquals(kept.keptCount + 1, keptAgain.keptCount)
        assertFalse(f.profiles.deleteKept(kept.offer()))
        assertTrue(f.profiles.deleteKept(keptAgain.offer()))
        assertTrue(f.profiles.enable(row) { true })
        assertNotEquals(active.name, f.enabled(row).name)
        val deleted = mutableListOf<String>()
        f.profiles.reconcileAtStart(bundlePresent = true, readProfileNames = { listOf(active.name) }) {
            deleted += it
        }
        assertEquals(listOf(active.name), deleted)
        assertEquals(WebCalendarProfileState.DELETE, f.profiles.records().first().state)
        // An unavailable catalog cannot prove that the previous startup finished the deletion.
        f.profiles.reconcileAtStart(bundlePresent = true, readProfileNames = { null }) { error("catalog unavailable") }
        assertEquals(WebCalendarProfileState.DELETE, f.profiles.records().first().state)
        // The provider may list it again if it had only acknowledged the first deletion in memory.
        f.profiles.reconcileAtStart(bundlePresent = true, readProfileNames = { listOf(active.name) }) { deleted += it }
        assertEquals(listOf(active.name, active.name), deleted)
        assertEquals(WebCalendarProfileState.DELETE, f.profiles.records().first().state)
        f.profiles.reconcileAtStart(bundlePresent = true, readProfileNames = { emptyList() }) { error("profile already absent") }
        assertEquals(f.enabled(row), f.profiles.records().single())
    }

    @Test fun startRestoresInterruptedChoicesAndKeepsUncommittedActiveRecords() {
        val f = Fixture(row, sibling)
        assertTrue(f.profiles.enable(row) { true })
        assertTrue(f.profiles.enable(sibling) { true })
        val first = f.enabled(row)
        val second = f.enabled(sibling)
        f.ledger = f.ledger.copy(profiles = listOf(
            first.copy(state = WebCalendarProfileState.ASKING_ACTIVE),
            second.kept().copy(state = WebCalendarProfileState.ASKING_KEPT),
        ))
        f.profiles.reconcileRows()
        assertEquals(WebCalendarProfileState.ASKING_KEPT, f.profiles.records().last().state)
        f.profiles.reconcileAtStart(bundlePresent = true, readProfileNames = { emptyList() }) { error("unconfirmed deletion") }
        assertEquals(WebCalendarProfileState.ACTIVE, f.enabled(row).state)
        assertEquals(WebCalendarProfileState.KEPT, f.profiles.records().last().state)
        assertNull(f.consent(sibling))
        f.consent.remove(row.name) // Death after the record was promoted, before consent was written.
        f.profiles.reconcileAtStart(bundlePresent = true, readProfileNames = { emptyList() }) { error("unconfirmed deletion") }
        assertEquals(WebCalendarProfileState.KEPT, f.profiles.records().first().state)
    }

    @Test fun legacyProfilesArePreservedAndOnlyProvableOwnershipIsAdopted() {
        val f = Fixture(row)
        val owned = WebAppAccountBinding.profileName(row.type, row.name, row.creationId)!!
        val unowned = WebAppAccountBinding.profileName(sibling.type, sibling.name, sibling.creationId)!!
        f.profiles.reconcileAtStart(bundlePresent = true, readProfileNames = { listOf(owned, unowned, "Default") }) {
            error("unconfirmed deletion")
        }
        val records = f.profiles.records().associateBy { it.name }
        assertEquals(setOf(owned, unowned), records.keys)
        assertEquals(row, records.getValue(owned).owner)
        assertNull(records.getValue(unowned).owner)
        assertEquals(WebCalendarProfileState.KEPT, records.getValue(owned).state)
        assertNull(f.profiles.enabledProfile(row))
        assertTrue(f.profiles.recover(records.getValue(owned).offer(), row) { true })
        assertEquals(owned, f.enabled(row).name)
    }

    @Test fun startOnlyOpensTheProfileCatalogForAdoptionOrPendingDeletion() {
        val f = Fixture(row)
        f.profiles.reconcileAtStart(true, readProfileNames = { null }) { error("catalog unavailable") }
        assertFalse(f.ledger.legacyProfilesAdopted)
        f.profiles.reconcileAtStart(true, readProfileNames = { emptyList() }) { error("unexpected deletion") }
        assertTrue(f.ledger.legacyProfilesAdopted)

        assertTrue(f.profiles.enable(row) { true })
        val active = f.enabled(row)
        f.profiles.reconcileAtStart(true, readProfileNames = { error("normal start opened WebView") }) {
            error("unexpected deletion")
        }
        val choice = checkNotNull(f.profiles.beginChoice(row))
        f.profiles.settleChoice(choice, delete = true)
        val deleted = mutableListOf<String>()
        f.profiles.reconcileAtStart(true, readProfileNames = { listOf(active.name) }) { deleted += it }
        assertEquals(listOf(active.name), deleted)
        assertEquals(WebCalendarProfileState.DELETE, f.profiles.records().single().state)
        f.profiles.reconcileAtStart(true, readProfileNames = { emptyList() }) { error("already deleted") }
        f.profiles.reconcileAtStart(true, readProfileNames = { error("normal start opened WebView") }) {
            error("unexpected deletion")
        }
    }

    @Test fun aLiveChoiceSurvivesAnAccountChangeAndOnlyDeleteClosesTheView() {
        val f = Fixture(row, sibling)
        assertTrue(f.profiles.enable(row) { true })
        val active = f.enabled(row)
        val first = checkNotNull(f.profiles.beginChoice(row))
        assertEquals(WebCalendarProfileState.ASKING_ACTIVE, f.enabled(row).state)
        f.rows.remove(sibling.name)
        f.profiles.reconcileRows()
        assertEquals(WebCalendarProfileState.ASKING_ACTIVE, f.enabled(row).state)
        assertTrue(f.closed.isEmpty())
        assertEquals(active, f.profiles.settleChoice(first, delete = false))
        val second = checkNotNull(f.profiles.beginChoice(row))
        assertNull(f.profiles.settleChoice(first, delete = true))
        f.onWrite = { target, value ->
            if (target == row && value == null) {
                assertEquals(WebCalendarProfileState.DELETE, f.ledger.profiles.single().state)
                assertTrue(f.closed.isEmpty())
            }
        }
        assertEquals(WebCalendarProfileState.DELETE, f.profiles.settleChoice(second, delete = true)?.state)
        assertEquals(listOf(active.name), f.closed)
        assertNull(f.consent(row))
        assertNull(f.profiles.enabledProfile(row))
        f.profiles.reconcileRows()
        assertEquals(WebCalendarProfileState.DELETE, f.profiles.records().single().state)
    }

    @Test fun cancelingAKeptChoiceDoesNotActivateItOrRestoreConsent() {
        val f = Fixture(row)
        assertTrue(f.profiles.enable(row) { true })
        f.profiles.reconcileAtStart(bundlePresent = false, readProfileNames = { emptyList() }) { error("unconfirmed deletion") }
        val kept = f.profiles.records().single()
        val choice = checkNotNull(f.profiles.beginChoice(row, kept.offer()))
        assertEquals(WebCalendarProfileState.ASKING_KEPT, f.profiles.records().single().state)
        assertNull(f.profiles.enabledProfile(row))
        assertEquals(WebCalendarProfileState.KEPT, f.profiles.settleChoice(choice, delete = false)?.state)
        assertNull(f.consent(row))
        assertFalse(f.profiles.deleteKept(kept.offer()))
    }

    private class Fixture(vararg identities: ExactAccountIdentity) : WebCalendarProfiles.Accounts {
        var ledger = WebCalendarLedger()
        val rows = identities.associateBy { it.name }.toMutableMap()
        val consent = mutableMapOf<String, String>()
        val closed = mutableListOf<String>()
        var onWrite: (ExactAccountIdentity, String?) -> Unit = { _, _ -> }
        val profiles = WebCalendarProfiles({ ledger }, { ledger = it }, this) { closed += it }

        override fun identities() = rows.values.toList()
        override fun current(row: ExactAccountIdentity) = rows[row.name] == row
        override fun consent(row: ExactAccountIdentity) = consent[row.name]
        override fun writeConsent(row: ExactAccountIdentity, value: String?): Boolean {
            onWrite(row, value)
            if (value == null) consent.remove(row.name) else consent[row.name] = value
            return true
        }
        fun enabled(row: ExactAccountIdentity) = checkNotNull(profiles.enabledProfile(row))
    }
}
