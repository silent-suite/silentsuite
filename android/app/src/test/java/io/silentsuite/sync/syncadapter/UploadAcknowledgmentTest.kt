package io.silentsuite.sync.syncadapter

import io.silentsuite.sync.resource.GroupUploadCapability
import io.silentsuite.sync.resource.GroupUploadGuard
import io.silentsuite.sync.resource.GroupUploadState
import io.silentsuite.sync.resource.MarkerState
import io.silentsuite.sync.resource.MarkerUpload
import io.silentsuite.sync.resource.UPLOAD_MARKER_PREFIX
import io.silentsuite.sync.resource.UploadSnapshot
import org.junit.Assert.*
import org.junit.Test

class UploadAcknowledgmentTest {
    private class MarkerRow(
        storedValue: String? = null,
        dirty: Boolean = true,
        allowLegacyContactHash: Boolean = false,
    ) {
        var row = MarkerState(marker = storedValue, dirty = dirty, etag = "old")
        var cleanMetadata: Int? = null
        var beforeAckWrite: () -> Unit = {}
        val guard = MarkerUpload<Int>(
            read = { row },
            claimWrite = { previous, marker ->
                if (row.marker != previous) 0
                else {
                    row = row.copy(marker = marker, dirty = false)
                    1
                }
            },
            acknowledgeWrite = { marker, dirty, etag, sequence ->
                beforeAckWrite()
                if (row.marker != marker || row.dirty != dirty) 0
                else {
                    if (!dirty) cleanMetadata = sequence
                    row = row.copy(marker = null, etag = etag)
                    1
                }
            },
            failure = { IllegalStateException("Guard rejected") },
            allowLegacyContactHash = allowLegacyContactHash,
        )
    }

    @Test fun interruptedClaimCanBeReplacedAndQuietAcknowledgmentStoresSequence() {
        val row = MarkerRow()
        val abandoned = checkNotNull(row.guard.claim())
        assertTrue(abandoned.startsWith(UPLOAD_MARKER_PREFIX))
        assertFalse(row.row.dirty)
        val retry = checkNotNull(row.guard.claim())
        assertNotEquals(abandoned, retry)
        assertFalse(row.guard.acknowledge(abandoned, "stale", 1))
        assertEquals(retry, row.row.marker)
        assertTrue(row.guard.acknowledge(retry, "accepted", 2))
        assertEquals(MarkerState(null, false, "accepted"), row.row)
        assertEquals(2, row.cleanMetadata)
    }

    @Test fun dirtyContactClaimsTheExactLegacyHashAndCleanContactLeavesItAlone() {
        val hash = Int.MIN_VALUE.toString()
        val clean = MarkerRow(hash, dirty = false, allowLegacyContactHash = true)
        assertNull(clean.guard.claim())
        assertEquals(hash, clean.row.marker)

        val dirty = MarkerRow(hash, allowLegacyContactHash = true)
        val marker = checkNotNull(dirty.guard.claim())
        assertTrue(marker.startsWith(UPLOAD_MARKER_PREFIX))
        assertEquals(MarkerState(marker, false, "old"), dirty.row)
        assertTrue(dirty.guard.acknowledge(marker, "accepted", 2))
        assertNull(dirty.row.marker)
    }

    @Test fun unexpectedContactValuesAndHashesOnOtherResourcesAreRejected() {
        for (value in listOf("unknown", "2147483648", "001")) {
            val contact = MarkerRow(value, allowLegacyContactHash = true)
            assertThrows(IllegalStateException::class.java) { contact.guard.claim() }
            assertEquals(MarkerState(value, true, "old"), contact.row)
        }
        val otherResource = MarkerRow("-123")
        assertThrows(IllegalStateException::class.java) { otherResource.guard.claim() }
        assertEquals(MarkerState("-123", true, "old"), otherResource.row)
    }

    @Test fun editDuringConditionalAcknowledgmentKeepsDirtyAndOmitsOlderSequence() {
        val row = MarkerRow()
        val marker = checkNotNull(row.guard.claim())
        row.beforeAckWrite = { row.row = row.row.copy(dirty = true) }
        assertFalse(row.guard.acknowledge(marker, "accepted", 2))
        assertEquals(MarkerState(null, true, "accepted"), row.row)
        assertNull(row.cleanMetadata)
    }

    @Test fun onlyExactEchoIsKeptWhileTheRowIsPendingAndDeferredRowsStayOutOfTheNextChunk() {
        val run = UploadRun()
        var pending = true
        repeat(30) {
            run.record("item-$it", "accepted", UploadSnapshot("sent", { pending }) { false })
        }
        assertEquals(30, run.deferred.size)
        assertTrue((0 until 30).map { "item-$it" }.filterNot { it in run.deferred }.isEmpty())
        assertTrue(run.keepPending("item-0", "accepted"))
        assertFalse(run.keepPending("item-0", "later"))
        assertFalse(run.keepPending("different-item", "accepted"))
        pending = false
        assertFalse(run.keepPending("item-0", "accepted"))
    }

    private class GroupRow {
        var state = GroupUploadState(1, true, "previous")
        var rejects = false
        val guard = GroupUploadGuard(
            read = { state },
            write = { expected, dirty, etag ->
                if (rejects || state.version != expected.version) 0
                else {
                    state = GroupUploadState(state.version + 1, dirty, etag)
                    1
                }
            },
            failure = { IllegalStateException("A matching group update was rejected") },
        )
    }

    @Test fun changedGroupVersionIsAnEditRaceAndQuietRetryClearsTheGroup() {
        val row = GroupRow()
        var held = false
        val capability = GroupUploadCapability({ held }, { held = it })
        val original = checkNotNull(capability.admit(row.guard))
        row.state = row.state.copy(version = 2)
        assertFalse(capability.acknowledge(row.guard, original, "sent"))
        assertFalse(held)
        assertTrue(row.state.dirty)
        val retry = checkNotNull(capability.admit(row.guard))
        assertTrue(capability.acknowledge(row.guard, retry, "newest"))
        assertEquals(GroupUploadState(3, false, "newest"), row.state)
    }

    @Test fun persistentlyRejectingGroupIsHeldAcrossNewRunsAndCapabilityObjectRecreation() {
        val row = GroupRow()
        var heldOnDisk = false
        fun reloaded() = GroupUploadCapability({ heldOnDisk }, { heldOnDisk = it })
        val first = reloaded()
        val original = checkNotNull(first.admit(row.guard))
        row.rejects = true
        assertThrows(IllegalStateException::class.java) { first.acknowledge(row.guard, original, "accepted") }
        assertTrue(heldOnDisk)
        repeat(2) {
            assertThrows(IllegalStateException::class.java) { reloaded().admit(row.guard) }
            assertTrue(heldOnDisk)
            assertTrue(row.state.dirty)
        }
        row.rejects = false
        val recovered = checkNotNull(reloaded().admit(row.guard))
        assertEquals(GroupUploadState(2, true, "previous"), recovered)
        assertFalse(heldOnDisk)
    }
}
