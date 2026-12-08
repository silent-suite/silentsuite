package io.silentsuite.sync.notes.edit

import com.etebase.client.exceptions.ConflictException
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.EtebaseException
import com.etebase.client.exceptions.HttpException
import com.etebase.client.exceptions.MsgPackException
import com.etebase.client.exceptions.NotFoundException
import com.etebase.client.exceptions.PermissionDeniedException
import com.etebase.client.exceptions.ServerErrorException
import com.etebase.client.exceptions.TemporaryServerErrorException
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.notes.edit.NotePushPolicy.ConflictOutcome
import io.silentsuite.sync.notes.edit.NotePushPolicy.FailureKind
import io.silentsuite.sync.notes.edit.NotePushPolicy.ServerCopy
import io.silentsuite.sync.syncadapter.StaleSyncRunException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.io.InterruptedIOException

class NotePushPolicyTest {
    private fun upsert(revision: String, sent: List<String> = emptyList(), isCreate: Boolean = false) =
        PendingEntry("n", "b", PendingEntry.State.UPSERT, 1, revision, isCreate, sent, blob = ByteArray(0))

    // ---- the conflict table (design section 3.4) ----

    @Test fun `our own landed upload with nothing newer is done`() {
        // Spike 3a: the response was lost, the upload had landed, and the resend conflicts with it.
        assertEquals(ConflictOutcome.DONE, NotePushPolicy.decide(upsert("r1", listOf("r1")), ServerCopy("r1", false)))
    }

    @Test fun `our own landed upload with a newer save is rebased`() {
        assertEquals(ConflictOutcome.REBASE, NotePushPolicy.decide(upsert("r2", listOf("r1", "r2")), ServerCopy("r1", false)))
    }

    @Test fun `a create whose first send landed is recognized as ours`() {
        // Spike 3c: a create can conflict with its own landed first send.
        assertEquals(ConflictOutcome.REBASE, NotePushPolicy.decide(upsert("c2", listOf("c1", "c2"), isCreate = true), ServerCopy("c1", false)))
    }

    @Test fun `a landed upload counts as ours only through the sent list`() {
        // A save built on this device's own landed upload carries its revision in the sent list (the store adds it), and is
        // rebased onto it. A save not built on it, while it may be another editor's save on this device that landed, keeps
        // both: no landed record makes a copy ours, so no rebase writes over that save.
        assertEquals(ConflictOutcome.REBASE, NotePushPolicy.decide(upsert("r3", listOf("r1", "r3")), ServerCopy("r1", false)))
        assertEquals(ConflictOutcome.KEEP_BOTH, NotePushPolicy.decide(upsert("r3", listOf("r3")), ServerCopy("r1", false)))
    }

    @Test fun `an edit against an edit made elsewhere keeps both`() {
        assertEquals(ConflictOutcome.KEEP_BOTH, NotePushPolicy.decide(upsert("r2", listOf("r2")), ServerCopy("web-1", false)))
    }

    @Test fun `an edit against a delete made elsewhere becomes a new note`() {
        assertEquals(ConflictOutcome.RECREATE_AS_NEW_NOTE, NotePushPolicy.decide(upsert("r2", listOf("r2")), ServerCopy("web-del", true)))
    }

    // ---- a pending delete (design section 3.4) ----

    private fun delete(revision: String, sent: List<String> = emptyList(), fromConflict: Boolean = false) =
        PendingEntry("n", "b", PendingEntry.State.DELETE, 1, revision, false, sent, fromConflict = fromConflict, blob = ByteArray(0))

    @Test fun `a delete whose own upload landed is done`() {
        assertEquals(ConflictOutcome.DONE, NotePushPolicy.decide(delete("d1", listOf("d1")), ServerCopy("d1", true)))
    }

    @Test fun `a delete against a copy deleted elsewhere, or by an earlier upload of ours, is already done`() {
        assertEquals(ConflictOutcome.ALREADY_DELETED, NotePushPolicy.decide(delete("d1", listOf("d1")), ServerCopy("web-del", true)))
        assertEquals(ConflictOutcome.ALREADY_DELETED, NotePushPolicy.decide(delete("d2", listOf("d1", "d2")), ServerCopy("d1", true)))
    }

    @Test fun `a delete is rebased onto an earlier upload of our own text only through its sent list`() {
        assertEquals(ConflictOutcome.REBASE, NotePushPolicy.decide(delete("d1", listOf("r1", "d1")), ServerCopy("r1", false)))
        // A delete built on the landed record has it in its sent list, the row above; one that was not is not over our text.
        assertEquals("only through the sent list", ConflictOutcome.RESTORE_SERVER_NOTE,
            NotePushPolicy.decide(delete("d1", listOf("d1")), ServerCopy("r1", false)))
    }

    @Test fun `a delete against an edit made elsewhere restores the note, also for a note made from a conflict`() {
        assertEquals(ConflictOutcome.RESTORE_SERVER_NOTE, NotePushPolicy.decide(delete("d1", listOf("d1")), ServerCopy("web-1", false)))
        assertEquals("the mark of a note made from a conflict does not apply", ConflictOutcome.RESTORE_SERVER_NOTE,
            NotePushPolicy.decide(delete("d1", listOf("d1"), fromConflict = true), ServerCopy("web-1", false)))
    }

    @Test fun `a delete dropped where an edit would be held says why, unless the notebook is gone`() {
        assertEquals(NotePushPolicy.DeleteNotDone.READ_ONLY, NotePushPolicy.deleteNotDoneFor(HeldReason.READ_ONLY))
        assertEquals(NotePushPolicy.DeleteNotDone.REJECTED, NotePushPolicy.deleteNotDoneFor(HeldReason.REJECTED))
        assertEquals(NotePushPolicy.DeleteNotDone.NOT_BUILT, NotePushPolicy.deleteNotDoneFor(HeldReason.NOT_BUILT))
        assertNull(NotePushPolicy.deleteNotDoneFor(HeldReason.NOTEBOOK_DELETED))
        assertNull(NotePushPolicy.deleteNotDoneFor(HeldReason.LOST_ACCESS))
    }

    @Test fun `a move's delete sent before and dropped for a read-only notebook says the original may already be deleted`() {
        for (reason in HeldReason.values()) {
            // Only read-only can stop it with no answer to it; every other reason follows an answer that shows the original.
            val expected = when (reason) {
                HeldReason.NOTEBOOK_DELETED, HeldReason.LOST_ACCESS -> null
                HeldReason.READ_ONLY -> NotePushPolicy.DeleteNotDone.MOVED_ORIGINAL_KEPT_DELETE_SENT
                else -> NotePushPolicy.DeleteNotDone.MOVED_ORIGINAL_KEPT
            }
            assertEquals("$reason", expected, NotePushPolicy.deleteNotDoneFor(reason, moved = true, sent = true))
            assertEquals("an ordinary delete's notice is the same: $reason", NotePushPolicy.deleteNotDoneFor(reason),
                NotePushPolicy.deleteNotDoneFor(reason, sent = true))
        }
    }

    @Test fun `a move's delete dropped that way says the original stays, for every reason, unless the notebook is gone`() {
        for (reason in HeldReason.values()) {
            val expected = if (reason == HeldReason.NOTEBOOK_DELETED || reason == HeldReason.LOST_ACCESS) null
                else NotePushPolicy.DeleteNotDone.MOVED_ORIGINAL_KEPT
            assertEquals("$reason", expected, NotePushPolicy.deleteNotDoneFor(reason, moved = true))
        }
        // The notice is stored by name: the names stay.
        assertEquals(listOf("CHANGED_ELSEWHERE", "READ_ONLY", "REJECTED", "NOT_BUILT", "MOVED_CHANGED_ELSEWHERE",
            "MOVED_ORIGINAL_KEPT", "MOVE_NOT_DONE", "MOVED_COPY_DELETED", "MOVE_NOT_DONE_DELETE_SENT",
            "MOVED_ORIGINAL_KEPT_DELETE_SENT", "MOVE_NOT_DONE_TEXT_HELD", "MOVE_NOT_DONE_TEXT_HELD_DELETE_SENT"),
            NotePushPolicy.DeleteNotDone.values().map { it.name })
    }

    // ---- a note made from a conflict that conflicts again (design section 3.8) ----

    @Test fun `a marked note whose server copy is not ours is held, not copied again`() {
        // The server answers every push with a 409 and a copy the client never sent, edited or deleted.
        val marked = upsert("c1", listOf("c1"), isCreate = true).copy(fromConflict = true)
        assertEquals(ConflictOutcome.HOLD_REPEATED_CONFLICT, NotePushPolicy.decide(marked, ServerCopy("srv-1", false)))
        assertEquals(ConflictOutcome.HOLD_REPEATED_CONFLICT, NotePushPolicy.decide(marked, ServerCopy("srv-del", true)))
        assertEquals("an older upload of its own in the sent list does not make the copy ours",
            ConflictOutcome.HOLD_REPEATED_CONFLICT, NotePushPolicy.decide(marked.copy(sent = listOf("c0", "c1")), ServerCopy("srv-1", false)))
    }

    @Test fun `a marked note whose server copy is ours is handled like any other`() {
        // A healthy server: the copy's upload landed and its response was lost.
        val marked = upsert("c1", listOf("c1"), isCreate = true).copy(fromConflict = true)
        assertEquals(ConflictOutcome.DONE, NotePushPolicy.decide(marked, ServerCopy("c1", false)))
        val savedAgain = upsert("c2", listOf("c1", "c2"), isCreate = true).copy(fromConflict = true)
        assertEquals(ConflictOutcome.REBASE, NotePushPolicy.decide(savedAgain, ServerCopy("c1", false)))
        // Saved again after it landed: the save on its landed upload carries that revision in its sent list.
        assertEquals(ConflictOutcome.REBASE, NotePushPolicy.decide(upsert("c3", listOf("c1", "c3")).copy(fromConflict = true), ServerCopy("c1", false)))
        assertEquals("a landed copy the save was not built on is not ours", ConflictOutcome.HOLD_REPEATED_CONFLICT,
            NotePushPolicy.decide(upsert("c3", listOf("c3")).copy(fromConflict = true), ServerCopy("c1", false)))
    }

    @Test fun `an unmarked note is never held for a repeated conflict`() {
        // The bound must not fire in an ordinary sequence: every row of the table as it was.
        val servers = listOf(ServerCopy("web-1", false), ServerCopy("web-del", true), ServerCopy("r1", false), ServerCopy("r2", false))
        for (entry in listOf(upsert("r2", listOf("r1", "r2")), upsert("c1", listOf("c1"), isCreate = true))) {
            for (server in servers) {
                assertTrue(NotePushPolicy.decide(entry, server) != ConflictOutcome.HOLD_REPEATED_CONFLICT)
            }
        }
    }

    @Test fun `no failure kind leads to the repeated conflict reason`() {
        // Only the conflict decision leads to it; heldReasonFor, which maps failures, never does.
        assertEquals("entry files store this name", "REPEATED_CONFLICT", HeldReason.REPEATED_CONFLICT.name)
        for (kind in FailureKind.values()) {
            for (previous in listOf(null, FailureKind.REJECTED.name, FailureKind.CONFLICT.name)) {
                for (check in listOf(null, NotePushPolicy.NotebookCheck.Gone, NotePushPolicy.NotebookCheck.Found(readOnly = true, deleted = false))) {
                    assertTrue(NotePushPolicy.heldReasonFor(kind, check, previous) != HeldReason.REPEATED_CONFLICT)
                }
            }
        }
    }

    @Test fun `without the server copy nothing is decided`() {
        assertEquals(ConflictOutcome.RETRY_LATER, NotePushPolicy.decide(upsert("r1", listOf("r1")), null))
    }

    @Test fun `held text is never pushed so it is never decided`() {
        val held = PendingEntry("n", "b", PendingEntry.State.HELD, 1, "r", false, held = PendingEntry.Held(HeldReason.READ_ONLY, 1), blob = ByteArray(0))
        assertThrows(IllegalArgumentException::class.java) { NotePushPolicy.decide(held, ServerCopy("x", false)) }
    }

    // ---- failures ----

    @Test fun `each server answer maps to its handling`() {
        assertEquals(FailureKind.CONFLICT, NotePushPolicy.classify(ConflictException("Items failed to validate")))
        assertEquals(FailureKind.READ_ONLY, NotePushPolicy.classify(PermissionDeniedException("no write access")))
        assertEquals(FailureKind.LOST_ACCESS, NotePushPolicy.classify(NotFoundException("does not exist")))
        assertEquals(FailureKind.AUTHENTICATION, NotePushPolicy.classify(UnauthorizedException("Invalid token.")))
        assertEquals(FailureKind.TRANSIENT, NotePushPolicy.classify(TemporaryServerErrorException("503")))
        assertEquals(FailureKind.TRANSIENT, NotePushPolicy.classify(ServerErrorException("500")))
        assertEquals(FailureKind.TRANSIENT, NotePushPolicy.classify(ConnectionException("offline")))
        // A raw IOException comes from this device (the pending store, a full disk), not the network.
        assertEquals(FailureKind.LOCAL, NotePushPolicy.classify(IOException("no space left on device")))
        // Statuses without their own exception class, in the binding's own message format.
        assertEquals(FailureKind.REJECTED, NotePushPolicy.classify(HttpException("HTTP error 413! Code: 'too_large'. Detail: ''")))
        assertEquals(FailureKind.REJECTED, NotePushPolicy.classify(HttpException("HTTP error 400! Code: 'bad'. Detail: 'x'")))
        assertEquals(FailureKind.TRANSIENT, NotePushPolicy.classify(HttpException("HTTP error 429! Code: 'throttled'. Detail: ''")))
        assertEquals(FailureKind.TRANSIENT, NotePushPolicy.classify(HttpException("HTTP error 408! Code: ''. Detail: ''")))
        assertEquals(FailureKind.TRANSIENT, NotePushPolicy.classify(HttpException("HTTP error 502! Code: ''. Detail: ''")))
        assertEquals("an unreadable status is retried, not held", FailureKind.TRANSIENT, NotePushPolicy.classify(HttpException("something else")))
        assertEquals("a redirect is not lost access", FailureKind.TRANSIENT, NotePushPolicy.classify(NotFoundException("Got a redirect - should never happen")))
        assertEquals(FailureKind.CANCELLED, NotePushPolicy.classify(InterruptedException()))
        assertEquals(FailureKind.CANCELLED, NotePushPolicy.classify(InterruptedIOException("timeout interrupted")))
        assertEquals("a run that is no longer current is not a failure", FailureKind.CANCELLED, NotePushPolicy.classify(StaleSyncRunException()))
        assertEquals(FailureKind.LOCAL, NotePushPolicy.classify(MsgPackException("encode")))
        assertEquals(FailureKind.LOCAL, NotePushPolicy.classify(EtebaseException("other")))
    }

    @Test fun `only permanent refusals move text to the holding area`() {
        for (kind in listOf(FailureKind.CONFLICT, FailureKind.AUTHENTICATION, FailureKind.TRANSIENT, FailureKind.LOCAL, FailureKind.CANCELLED)) {
            assertFalse(kind.name, NotePushPolicy.needsNotebookCheck(kind))
            assertNull(kind.name, NotePushPolicy.heldReasonFor(kind))
            assertNull(kind.name, NotePushPolicy.heldReasonFor(kind, previousFailure = kind.name))
        }
    }

    @Test fun `a rejection holds text only when the same content was rejected the time before too`() {
        assertFalse(NotePushPolicy.needsNotebookCheck(FailureKind.REJECTED))
        assertNull("one odd answer moves nothing", NotePushPolicy.heldReasonFor(FailureKind.REJECTED))
        assertNull(NotePushPolicy.heldReasonFor(FailureKind.REJECTED, previousFailure = FailureKind.TRANSIENT.name))
        assertEquals(HeldReason.REJECTED, NotePushPolicy.heldReasonFor(FailureKind.REJECTED, previousFailure = FailureKind.REJECTED.name))
    }

    @Test fun `a notebook takes pushes only when it is neither deleted nor read-only`() {
        assertTrue(NotePushPolicy.acceptsWrites(deleted = false, readOnly = false))
        assertFalse(NotePushPolicy.acceptsWrites(deleted = true, readOnly = false))
        assertFalse(NotePushPolicy.acceptsWrites(deleted = false, readOnly = true))
        assertFalse(NotePushPolicy.acceptsWrites(deleted = true, readOnly = true))
    }

    @Test fun `a 403 or 404 holds text only once a fetch of the notebook confirms it`() {
        val found = { readOnly: Boolean, deleted: Boolean -> NotePushPolicy.NotebookCheck.Found(readOnly, deleted) }
        for (kind in listOf(FailureKind.READ_ONLY, FailureKind.LOST_ACCESS)) {
            assertTrue(NotePushPolicy.needsNotebookCheck(kind))
            assertNull("not checked yet", NotePushPolicy.heldReasonFor(kind))
            assertNull("the check itself failed", NotePushPolicy.heldReasonFor(kind, NotePushPolicy.NotebookCheck.Unknown))
            // This server also answers 403 for the whole account; a writable notebook means passing trouble.
            assertNull("the notebook is still writable", NotePushPolicy.heldReasonFor(kind, found(false, false)))
            assertEquals(HeldReason.READ_ONLY, NotePushPolicy.heldReasonFor(kind, found(true, false)))
            assertEquals(HeldReason.NOTEBOOK_DELETED, NotePushPolicy.heldReasonFor(kind, found(false, true)))
            assertEquals(HeldReason.NOTEBOOK_DELETED, NotePushPolicy.heldReasonFor(kind, found(true, true)))
            assertEquals(HeldReason.LOST_ACCESS, NotePushPolicy.heldReasonFor(kind, NotePushPolicy.NotebookCheck.Gone))
        }
    }

    @Test fun `backoff doubles from a minute and stops at six hours`() {
        assertEquals(0L, NotePushPolicy.backoffMillis(0))
        assertEquals(60_000L, NotePushPolicy.backoffMillis(1))
        assertEquals(120_000L, NotePushPolicy.backoffMillis(2))
        assertEquals(240_000L, NotePushPolicy.backoffMillis(3))
        assertEquals(256 * 60_000L, NotePushPolicy.backoffMillis(9))
        assertEquals(NotePushPolicy.BACKOFF_MAX_MILLIS, NotePushPolicy.backoffMillis(10))
        assertEquals(NotePushPolicy.BACKOFF_MAX_MILLIS, NotePushPolicy.backoffMillis(1_000))
    }

    @Test fun `an entry is skipped only inside its backoff window`() {
        val failedTwice = upsert("r1").copy(failureCount = 2, lastFailureAt = 1_000)
        assertTrue(NotePushPolicy.inBackoff(failedTwice, now = 1_000 + 119_999, userInitiated = false))
        assertFalse(NotePushPolicy.inBackoff(failedTwice, now = 1_000 + 120_000, userInitiated = false))
        assertFalse(NotePushPolicy.inBackoff(upsert("r1"), now = 0, userInitiated = false))
        // The clock went back after the failure was recorded: retry rather than wait out the difference.
        assertFalse(NotePushPolicy.inBackoff(failedTwice, now = 500, userInitiated = false))
    }

    @Test fun `backoff is decided from a failure count and time alone, as the push step reads them from entry headers`() {
        // Two failures, the last at 1000: the window is two minutes.
        assertFalse("the clock went back", NotePushPolicy.inBackoff(2, 1_000, now = 500, userInitiated = false))
        assertTrue(NotePushPolicy.inBackoff(2, 1_000, now = 1_000, userInitiated = false))
        assertTrue(NotePushPolicy.inBackoff(2, 1_000, now = 120_999, userInitiated = false))
        assertFalse(NotePushPolicy.inBackoff(2, 1_000, now = 121_000, userInitiated = false))
        for (now in listOf(500L, 1_000L, 120_999L, 121_000L)) {
            assertFalse("a run the user started", NotePushPolicy.inBackoff(2, 1_000, now, userInitiated = true))
        }
        assertFalse("never failed", NotePushPolicy.inBackoff(0, null, now = 5, userInitiated = false))
    }

    @Test fun `only a connection error or a temporary server error ends the push step`() {
        assertTrue(NotePushPolicy.endsPushStep(ConnectionException("timeout")))
        assertTrue(NotePushPolicy.endsPushStep(TemporaryServerErrorException("503")))
        // About one entry: the others are still tried.
        assertFalse(NotePushPolicy.endsPushStep(ServerErrorException("500")))
        assertFalse(NotePushPolicy.endsPushStep(HttpException("HTTP error 429! Code: 'throttled'. Detail: ''")))
        assertFalse(NotePushPolicy.endsPushStep(NotFoundException("Got a redirect - should never happen")))
        assertFalse(NotePushPolicy.endsPushStep(ConflictException("wrong_etag")))
        assertFalse(NotePushPolicy.endsPushStep(IOException("no space left on device")))
        // A 403 or a 401 on a push is settled by the step itself: the notebook confirmation, and the
        // end of the run with the authentication failure.
        assertFalse(NotePushPolicy.endsPushStep(PermissionDeniedException("no_write_access")))
        assertFalse(NotePushPolicy.endsPushStep(UnauthorizedException("Invalid token.")))
    }

    @Test fun `a sync the user asked for tries every entry, backoff or not`() {
        val failedOften = upsert("r1").copy(failureCount = 10, lastFailureAt = 1_000)
        assertTrue(NotePushPolicy.inBackoff(failedOften, now = 2_000, userInitiated = false))
        assertFalse(NotePushPolicy.inBackoff(failedOften, now = 2_000, userInitiated = true))
    }

    // ---- conflicted copy title ----

    @Test fun `conflicted copy titles are built from the displayed title and never stack`() {
        val t = { title: String? -> NotePushPolicy.conflictCopyTitle(title, "Untitled", "(conflicted copy)") }
        assertEquals("Groceries (conflicted copy)", t("Groceries"))
        assertEquals("Groceries (conflicted copy)", t("  Groceries  "))
        assertEquals("Untitled (conflicted copy)", t(""))
        assertEquals("Untitled (conflicted copy)", t(null))
        assertEquals("Groceries (conflicted copy)", t("Groceries (conflicted copy)"))
    }
}
