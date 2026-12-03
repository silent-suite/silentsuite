package io.silentsuite.sync.syncadapter

import android.accounts.Account
import io.silentsuite.sync.syncadapter.SyncStatusStore.ChildResult
import io.silentsuite.sync.syncadapter.SyncStatusStore.ChildWrite
import io.silentsuite.sync.syncadapter.SyncStatusStore.FailureCategory
import io.silentsuite.sync.syncadapter.SyncStatusStore.MutationResult
import io.silentsuite.sync.syncadapter.SyncStatusStore.ReportOwners
import io.silentsuite.sync.syncadapter.SyncStatusStore.Service
import org.junit.Assert.*
import org.junit.Test

class SyncFailureHistoryTest {
    private class Storage : SyncStatusStore.Storage {
        val records = mutableMapOf<String, String>()
        var fail = false
        override fun get(key: String) = records[key]
        override fun keys() = records.keys.toSet()
        override fun commit(puts: Map<String, String>, removes: Set<String>): Boolean {
            if (fail) return false
            removes.forEach(records::remove)
            records.putAll(puts)
            return true
        }
    }

    private val status = Storage()
    private val history = Storage()
    private val account = Account("private-user@example.invalid", "synthetic")
    private val owner = requireNotNull(SyncStatusStore.exactIdentityOf("synthetic", "private-user@example.invalid", "gen-a"))
    private val replacement = requireNotNull(SyncStatusStore.exactIdentityOf("synthetic", "private-user@example.invalid", "gen-b"))
    private var owners: ReportOwners? = ReportOwners(setOf(owner), true)
    private var failEnumeration = false
    private var now = 5_000_000L
    private fun store() = SyncStatusStore(status, mainAccountKey = { owner.storageKey }, reportStorage = history,
        reportOwners = { if (failEnumeration) error("synthetic enumeration failure") else owners }, reportClock = { now })
    private val store = store()

    private fun ref(service: Service) = store.reportFailure(owner, service, store.status(owner, service))
    private fun snapshot(service: Service) = requireNotNull(store.reportSnapshot(requireNotNull(ref(service))))

    private fun fail(service: Service, id: String) {
        assertEquals(MutationResult.RECORDED, store.beginAttemptResult(owner, service, id, now - 20, null))
        assertEquals(MutationResult.RECORDED,
            store.recordFailureResult(owner, service, id, null, FailureCategory.NETWORK, now))
    }

    @Test
    fun expiryReportsOnlyPlatformIdleObservationsAndClassifiesSchedulerEvidence() {
        val requestedAt = now - 100
        assertTrue(store.recordRequested(owner, setOf(Service.CALENDAR, Service.CONTACTS, Service.NOTES), "private-request", requestedAt))
        assertTrue(store.expireStale(owner, Service.CALENDAR, { now }, true, false, 1))
        assertTrue(store.expireStale(owner, Service.CALENDAR, { now }, false, true, 1))
        assertTrue(history.records.isEmpty())
        assertTrue(store.expireStale(owner, Service.CALENDAR, { now }, false, false, 1))
        val scheduled = snapshot(Service.CALENDAR).json()
        assertTrue(scheduled.contains("\"stage\": \"scheduled\""))
        assertTrue(scheduled.contains("\"request_started\": \"no\""))
        assertFalse(scheduled.contains("duration"))

        assertEquals(MutationResult.RECORDED,
            store.beginAttemptResult(owner, Service.CONTACTS, "private-parent", requestedAt, "private-request"))
        val child = store.childIdentity(Account("private-child", "child"), "child-generation")
        assertTrue(store.attachContactsChildren(owner, "private-parent", setOf(child), requestedAt, "private-request") is
            SyncStatusStore.ContactsStart.Started)
        assertTrue(store.expireStale(owner, Service.CONTACTS, { now }, false, false, 1))
        val started = snapshot(Service.CONTACTS).json()
        assertTrue(started.contains("\"stage\": \"status_check\""))
        assertTrue(started.contains("\"request_started\": \"yes\""))
        assertFalse(started.contains("duration"))

        assertEquals(MutationResult.RECORDED,
            store.beginAttemptResult(owner, Service.NOTES, "private-notes", requestedAt, "private-request"))
        assertTrue(store.recordRequested(owner, setOf(Service.NOTES), "private-follow-up", requestedAt))
        assertTrue(store.expireStale(owner, Service.NOTES, { now }, false, false, 1))
        assertEquals("private-follow-up", store.status(owner, Service.NOTES).activeRequestId)
        val ambiguous = snapshot(Service.NOTES).json()
        assertTrue(ambiguous.contains("\"request_started\": \"unknown\""))
        listOf("private-request", "private-parent", "private-child", "private-notes", "private-follow-up",
            owner.storageKey, account.name, now.toString(), "duration").forEach {
            assertFalse(ambiguous, ambiguous.contains(it))
        }
    }

    @Test
    fun exactContactsOutcomeAndRecoveryKeepFrozenPreviewPinned() {
        val child = store.childIdentity(Account("private-child", "child"), "child-generation")
        fun begin(id: String) {
            assertEquals(MutationResult.RECORDED, store.beginAttemptResult(owner, Service.CONTACTS, id, now, null))
            assertTrue(store.attachContactsChildren(owner, id, setOf(child), now) is SyncStatusStore.ContactsStart.Started)
        }
        begin("contacts-first")
        assertEquals(ChildWrite.RECORDED, store.recordContactsChild(owner, "contacts-first", child,
            ChildResult.FAILURE, FailureCategory.NETWORK, now))
        val frozen = snapshot(Service.CONTACTS)
        val locator = ref(Service.CONTACTS)!!
        now += 1
        begin("contacts-second")
        assertEquals(ChildWrite.REJECTED, store.recordContactsChild(owner, "contacts-first", child,
            ChildResult.FAILURE, FailureCategory.PROVIDER, now))
        assertEquals(ChildWrite.RECORDED, store.recordContactsChild(owner, "contacts-second", child,
            ChildResult.SUCCESS, timestamp = now))
        val restarted = store()
        assertNull(restarted.reportSnapshot(locator))
        assertTrue(restarted.reportStillAvailable(SyncFailureHistory.Snapshot.decode(frozen.encode())!!))
        assertFalse(frozen.json().contains("recovered"))
        val recovered = snapshot(Service.CONTACTS)
        assertEquals(frozen.failure, recovered.failure)
        assertTrue(recovered.json().contains("\"kind\": \"recovered\""))
        val recoveredRef = ref(Service.CONTACTS)!!
        now += 1
        begin("contacts-third")
        assertEquals(ChildWrite.RECORDED, store.recordContactsChild(owner, "contacts-third", child,
            ChildResult.SUCCESS, timestamp = now))
        assertEquals(recoveredRef, ref(Service.CONTACTS))
        assertEquals(1, snapshot(Service.CONTACTS).rows.count { it.observation.reason == null })
        fail(Service.CALENDAR, "later")
        assertTrue(snapshot(Service.CALENDAR).json().contains("\"kind\": \"recovered\""))
        assertTrue(store.clearReportHistory(recovered))
        assertNull(ref(Service.CONTACTS))
        assertNull(restarted.reportSnapshot(recoveredRef))
        assertFalse(restarted.reportStillAvailable(recovered))
    }

    @Test
    fun clearRevokesSavedPreviewAndDoesNotReviveInFlightWrites() {
        fail(Service.CALENDAR, "failed")
        val frozen = snapshot(Service.CALENDAR)
        assertEquals(MutationResult.RECORDED, store.beginAttemptResult(owner, Service.TASKS, "before-clear", now, null))
        assertTrue(store.recordRequested(owner, setOf(Service.NOTES), "before-clear-request", now))
        assertTrue(store.clearReportHistory(frozen))
        assertFalse(store().reportStillAvailable(frozen))
        assertEquals(FailureCategory.NETWORK, store.status(owner, Service.CALENDAR).lastFailureCategory)
        assertEquals(MutationResult.RECORDED,
            store().recordFailureResult(owner, Service.TASKS, "before-clear", null, FailureCategory.NETWORK, now))
        assertNull(ref(Service.TASKS))
        assertEquals(MutationResult.RECORDED,
            store().beginAttemptResult(owner, Service.NOTES, "delivered-after-clear", now, "before-clear-request"))
        assertEquals(MutationResult.RECORDED, store().recordFailureResult(owner, Service.NOTES,
            "delivered-after-clear", "before-clear-request", FailureCategory.NETWORK, now))
        assertNull(ref(Service.NOTES))
        fail(Service.TASKS, "after-clear")
        assertEquals(1, snapshot(Service.TASKS).rows.size)
    }

    @Test
    fun oldStatusAndFailedReportStorageDoNotSynthesizeContextOrChangeStatus() {
        status.records["status.${owner.storageKey}.CALENDAR"] = "1||${now - 1}|NETWORK"
        assertEquals(FailureCategory.NETWORK, store.status(owner, Service.CALENDAR).lastFailureCategory)
        assertNull(ref(Service.CALENDAR))
        history.fail = true
        fail(Service.CALENDAR, "accepted")
        assertEquals(FailureCategory.NETWORK, store.status(owner, Service.CALENDAR).lastFailureCategory)
        assertFalse(store.status(owner, Service.CALENDAR).structuralStorageFailure)
        assertNull(ref(Service.CALENDAR))
        history.fail = false
        status.fail = true
        assertEquals(MutationResult.STORAGE_FAILURE, store.beginAttemptResult(owner, Service.CALENDAR, "unadmitted", now, null))
        status.fail = false
        assertEquals(MutationResult.RECORDED,
            store.recordFailureResult(owner, Service.CALENDAR, "unadmitted", null, FailureCategory.PROVIDER, now))
        assertNull(ref(Service.CALENDAR))
    }

    @Test
    fun removalAndUnresolvedEnumerationProtectOwnershipAndPruneAge() {
        repeat(34) { fail(Service.CALENDAR, "repeat-$it") }
        val frozen = snapshot(Service.CALENDAR)
        assertEquals(32, frozen.rows.size)
        failEnumeration = true
        store.sweepReportHistory()
        assertFalse(history.records.isEmpty())
        assertFalse(store.reportStillAvailable(frozen))
        failEnumeration = false
        owners = ReportOwners(emptySet(), false)
        store.sweepReportHistory()
        assertFalse(history.records.isEmpty())
        owners = ReportOwners(setOf(replacement), true)
        store().sweepReportHistory()
        assertTrue(history.records.isEmpty())
        assertFalse(store().reportStillAvailable(frozen))
        owners = ReportOwners(setOf(owner), true)
        fail(Service.CALENDAR, "new")
        now += 168 * 3_600_000L
        failEnumeration = true
        store().sweepReportHistory()
        assertTrue(history.records.isEmpty())
    }
}
