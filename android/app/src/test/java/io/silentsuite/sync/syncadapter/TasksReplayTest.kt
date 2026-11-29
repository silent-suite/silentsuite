package io.silentsuite.sync.syncadapter

import io.silentsuite.sync.resource.TaskListListing
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TasksReplayTest {

    @Test fun `outside a listing from the start every item is applied`() {
        assertFalse(replayKeepsStoredRevision(false, false, "a", "a"))
        assertFalse(replayKeepsStoredRevision(false, true, "a", "a"))
    }

    @Test fun `a listing from the start adds a task the list is missing`() {
        assertFalse(replayKeepsStoredRevision(true, false, null, "a"))
    }

    @Test fun `a listing from the start rewrites a task holding another revision`() {
        assertFalse(replayKeepsStoredRevision(true, false, "a", "b"))
    }

    @Test fun `a listing from the start leaves a task holding the listed revision alone`() {
        assertTrue(replayKeepsStoredRevision(true, false, "a", "a"))
    }

    @Test fun `a listing from the start still applies a server deletion`() {
        assertFalse(replayKeepsStoredRevision(true, true, "a", "a"))
    }

    @Test fun `returning destination replays what the other task list applied including a deletion`() {
        var a = TaskListListing(false, null)
        var b = TaskListListing(false, null)
        assertTrue(a.needsReplay(null))
        completeAppliedListing(true, "1") { a = TaskListListing(true, it) }
        assertFalse(a.needsReplay("1"))

        assertTrue(b.needsReplay("1"))
        completeAppliedListing(true, "2") { b = TaskListListing(true, it) }
        assertFalse(b.needsReplay("2"))

        val returning = a.needsReplay("2")
        assertTrue(returning)
        assertEquals(ReplayLocalChange.APPLY, replayLocalChange(returning, remoteDeleted = true, localPending = false))
        assertEquals(ReplayLocalChange.SKIP_APPLY_AND_CACHE, replayLocalChange(returning, remoteDeleted = true, localPending = true))
        completeAppliedListing(true, "2") { a = TaskListListing(true, it) }
        assertFalse(a.needsReplay("2"))
    }

    @Test fun `legacy and recreated lists require replay and incomplete listings cannot certify them`() {
        assertTrue(TaskListListing(true, null).needsReplay("2"))
        assertTrue(TaskListListing(false, null).needsReplay("2"))

        var lastComplete = TaskListListing(true, "1")
        completeAppliedListing(false, "2") { lastComplete = TaskListListing(true, it) }
        completeAppliedListing(null, "2") { lastComplete = TaskListListing(true, it) }
        assertEquals(TaskListListing(true, "1"), lastComplete)
        assertTrue(lastComplete.needsReplay("2"))
    }

    @Test fun `an ordinary done listing advances the destination token too`() {
        var lastComplete = TaskListListing(true, "2")
        assertFalse(lastComplete.needsReplay("2"))
        completeAppliedListing(true, "3") { lastComplete = TaskListListing(true, it) }
        assertEquals(TaskListListing(true, "3"), lastComplete)
        assertFalse(lastComplete.needsReplay("3"))
    }
}
