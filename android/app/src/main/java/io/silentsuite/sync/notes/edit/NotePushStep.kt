package io.silentsuite.sync.notes.edit

import com.etebase.client.exceptions.PermissionDeniedException
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.edit.NotePushPolicy.ConflictOutcome
import io.silentsuite.sync.notes.edit.NotePushPolicy.DeleteNotDone
import io.silentsuite.sync.notes.edit.NotePushPolicy.FailureKind
import io.silentsuite.sync.notes.edit.NotePushPolicy.NotebookCheck
import io.silentsuite.sync.notes.edit.PendingNotesStore.HoldOutcome
import io.silentsuite.sync.notes.edit.PendingNotesStore.Read
import io.silentsuite.sync.notes.edit.PendingNotesStore.Refusal
import io.silentsuite.sync.notes.edit.PendingNotesStore.SendOutcome
import io.silentsuite.sync.notes.edit.PendingNotesStore.SendStart
import io.silentsuite.sync.syncadapter.StaleSyncRunException
import java.io.IOException

/**
 * The push step of one Notes run (design 3.3, 3.4 and 3.8): every change waiting in the pending store
 * is sent, one note per request, and each answer is applied through the store and [NotePushPolicy].
 * It is one step for the whole run, across all notebooks, between the collection refresh and the fetch.
 *
 * Whatever the step repeats because of a server answer has a bound here:
 * - an entry is rebased at most once per run, so a run uploads it and fetches its server copy at
 *   most twice;
 * - a conflict whose server copy cannot be fetched is the entry's failure, with backoff;
 * - a note made from a conflict is pushed in the run that makes it, and its mark turns another
 *   conflict into a hold instead of one more note;
 * - a rebase or a new note that cannot be built (a pending change with no readable title, metadata
 *   that cannot be written into, a result that does not read back as written or is larger than the
 *   pending store keeps) holds the text with that reason instead of being tried again;
 * - a 409 that needs a rebase or a new note while a discard that has not finished keeps the pending store from a
 *   new version ([PendingNotesStore.HeldBack]) is the entry's storage failure, with backoff and one line in the
 *   log, and the note waits as it is;
 * - a notebook gets one confirming fetch per run after a 403 or 404, and its result is reused;
 * - a move's delete of the original is sent only right after a fetch in the same run showed its copy alive on the
 *   server, and then one of the copy's notebook showed it there; a run fetches each at most once per send of the delete;
 * - a connection error, a temporary server error, or a 403 on the confirming fetch ends the step, so a
 *   run waits out at most one timeout here.
 *
 * No Etebase item or manager appears: the network and the cryptography sit behind [Remote], so every
 * rule is unit-tested with a stand-in. The instance holds the state of one run, and [pass] is called
 * once on it. A 401 on any request ends the step with no failure, backoff or hold recorded on any
 * entry: the runner ends the run with the authentication failure, and the text stays (design 3.3).
 *
 * Not here: the follow-up rule (NotesSyncPolicy), notifications, and the fetch that follows the step.
 */
internal class NotePushStep(
    private val store: PendingNotesStore,
    private val remote: Remote,
    private val memory: Memory,
    /** A run the user started tries every entry, backoff or not. */
    private val userInitiated: Boolean,
    /** SyncRunGuard.mayWrite: false once the run is cancelled, Notes is off, or the account generation is gone. */
    private val mayWrite: () -> Boolean = { true },
    /**
     * Called once for each pending delete dropped without deleting its note, right after the drop, so the notebook
     * list's notice (NoteDeleteNotices) does not depend on the run reaching its end. It must not throw.
     */
    private val onDeleteNotDone: (DeleteNotDone) -> Unit = {},
    private val now: () -> Long = System::currentTimeMillis,
) {
    /** How the notebook stands in the Etebase cache after this run's refresh step, deleted notebooks included. */
    enum class Notebook { WRITABLE, READ_ONLY, DELETED, MISSING }

    /** An item as the server holds it: the answer to an upload, or the result of fetch(uid). [handle] is the remote's own object. */
    class ServerItem(val revision: String, val deleted: Boolean, val blob: ByteArray, val handle: Any? = null)

    /** A rebased item, ready to be stored as the entry's content. */
    class Built(val revision: String, val blob: ByteArray)

    /**
     * Thrown by [Remote.rebase] and [Remote.newNote], or by the step for a built note too large to store,
     * when the note to upload cannot be built from what is there, with the reason the text is held for.
     * Nothing about it changes by itself before the next run, so the entry is held instead of being tried
     * again (design 3.8). The message goes to the log, so it never holds a title, a notebook name or text.
     */
    class NotBuilt(val reason: HeldReason, message: String) : Exception(message)

    /**
     * The network, the cryptography and the Etebase cache. Every request makes SyncRunGuard.check first,
     * and every cache write goes through SyncRunGuard.write under the cache monitor; the pending lock is
     * never held during a call. Failures are thrown as the binding throws them.
     */
    interface Remote {
        fun notebook(notebookUid: String): Notebook

        /** Uploads the entry's item alone with a transaction and no sync token; returns the saved item. */
        fun upload(entry: PendingEntry): ServerItem

        /** The server's current copy of the entry's note (fetch by uid), deleted or not. */
        fun fetch(entry: PendingEntry): ServerItem

        /**
         * Fetches the notebook itself, to confirm a 403 or 404, and before a move's delete of the original. It must be that
         * notebook, a notes one, and verify; anything else throws.
         */
        fun fetchNotebook(notebookUid: String): NotebookCheck.Found

        /**
         * The server's copy of a move's copy ([PendingEntry.Move]): that note, fetched by uid from its notebook, deleted or
         * not. It must be that note and verify; anything else throws, and so does a 404 (NotFoundException).
         */
        fun fetchMoved(move: PendingEntry.Move): ServerItem

        /** Writes [item], the server's copy of the entry's note, into the Etebase cache. */
        fun cache(entry: PendingEntry, item: ServerItem)

        /** Removes a notebook this account can no longer see from the Etebase cache. */
        fun unsetNotebook(notebookUid: String)

        /**
         * The entry's text and title applied onto [onto]. Throws [NotBuilt] when the entry's own
         * metadata gives no readable title, when [onto]'s metadata cannot be written into, or when the
         * result does not read back as written.
         */
        fun rebase(entry: PendingEntry, onto: ServerItem): Built

        /**
         * A new note in the same notebook that carries the entry's text, with its own uid and fresh
         * metadata, as a pending create. [conflictedCopy] titles it as a conflicted copy; otherwise it
         * keeps the entry's own title (the note was deleted elsewhere). Throws [NotBuilt] when the
         * entry's own metadata gives no readable title, or the note does not read back as written.
         */
        fun newNote(entry: PendingEntry, conflictedCopy: Boolean): PendingEntry
    }

    /**
     * What the runner keeps per identity between runs, in memory only: the note whose request ended the
     * most recent push step. That note is pushed last in the next run, whatever its failure count, so a
     * note that draws such an error by itself cannot keep the others from being tried while the user
     * keeps saving it (a save resets the count).
     *
     * It is lost with the process, which costs one run each time. If every run starts in a new process
     * and the note is saved in between, the rule gives no protection. A 401 is treated as about the
     * whole account, so the request that got one is not remembered here.
     */
    class Memory {
        @Volatile var endedLastStep: String? = null
    }

    enum class Ended {
        /** Every entry was tried, held, or skipped in backoff. */
        COMPLETED,
        /** An error that is not about one entry ended the step; the entries not yet tried recorded nothing. */
        STOPPED,
        /**
         * A request was answered 401. That is about the session, not about one entry: no failure was
         * recorded on any entry, and the runner ends the run with the authentication failure (design 3.3).
         */
        NEEDS_AUTHENTICATION,
    }

    /**
     * What the step did in its run.
     * @property pushed notes that landed, or were found to have landed.
     * @property held texts moved to the holding area.
     * @property conflicts per notebook uid, the conflicts settled with a new note.
     * @property failure the run's own failure: the error that ended the step, else the first entry failure.
     * An entry's failure in this run stays the run's failure even when a later notebook answer holds that entry.
     * A 401 is not recorded here; it is [Ended.NEEDS_AUTHENTICATION].
     * @property carriedFailure the last failure category of the most recently failed entry that was skipped
     * in backoff and is still waiting, so an automatic run does not record success over an entry that is stuck.
     * @property deletesNotDone pending deletes dropped without deleting their note, by the reason the notebook list
     * gives. A dropped delete is not a failure of the run: nothing is lost, and the note shows again.
     */
    data class Result(
        val ended: Ended,
        val pushed: Int,
        val held: Int,
        val conflicts: Map<String, Int>,
        val failure: FailureKind?,
        val carriedFailure: String?,
        val deletesNotDone: Map<DeleteNotDone, Int> = emptyMap(),
    ) {
        /** Every entry the run attempted was pushed or resolved, and none was skipped while stuck. */
        val succeeded: Boolean get() = ended == Ended.COMPLETED && failure == null && carriedFailure == null
    }

    /** Ends the pass from wherever it is. Caught in [pass]; it never leaves this class. */
    private class EndPass(val ended: Ended) : RuntimeException()

    /**
     * Pushed, resolved, held, or recorded as failed in this run. An entry a notebook answer settled
     * before its turn is not sent, and a skipped entry that was settled afterwards is not carried.
     */
    private val settled = HashSet<String>()
    private val rebased = HashSet<String>()
    private val notebookChecks = HashMap<String, NotebookCheck>()
    private val conflicts = HashMap<String, Int>()
    private val deletesNotDone = HashMap<DeleteNotDone, Int>()

    /** Entries skipped in backoff, by uid, with the failure time and category they had then. */
    private val skipped = HashMap<String, Pair<Long, String>>()
    private var pushed = 0
    private var held = 0
    private var failure: FailureKind? = null
    private var ran = false

    /**
     * Runs the step. It is called once per instance; a second call is a programming error
     * (IllegalStateException). A failure of one entry, a failed store write included, is recorded and the
     * step goes on. Thrown instead: cancellation (InterruptedException, InterruptedIOException) and a
     * run that may no longer write (StaleSyncRunException), with nothing more recorded, and a failure
     * to read the store or a notebook's cached state at the start of the pass, before the pass has
     * written anything, which fails the run as a whole.
     */
    fun pass(): Result {
        check(!ran) { "one NotePushStep is one run" }
        ran = true
        val ended = try {
            pushWaiting()
            // A step that ran to its end has nothing to remember.
            memory.endedLastStep = null
            Ended.COMPLETED
        } catch (end: EndPass) {
            end.ended
        }
        return Result(ended, pushed, held, conflicts.toMap(), failure, carriedFailure(), deletesNotDone.toMap())
    }

    private fun pushWaiting() {
        ensureCurrent()
        val snapshot = store.snapshot { false }
        // A file that cannot be read is kept and reported, and the run never records success over it.
        if (snapshot.unreadable.isNotEmpty()) noteFailure(FailureKind.LOCAL)
        // Text a discard that has not finished was confirmed for is never sent ([PendingNotesStore.startSend]),
        // and the run does not record success while it is there, also when the listing came back short without it.
        // One line in the log gives the reason, also while a permit that cannot be read, or one recorded as for an
        // answer that could not be counted, holds back every note, so that each is refused before any upload.
        if (snapshot.discardUnfinished) {
            noteFailure(FailureKind.LOCAL)
            Logger.log.warning("Notes changes wait: a discard that has not finished holds them back")
        }
        // Design 3.3 step 1: a notebook that takes no pushes gets none. The server would accept writes
        // into a deleted notebook that no client shows. Every notebook is looked up before anything is
        // held, so a cache that cannot be read fails the pass before it has written anything.
        val waiting = snapshot.headers.filter { it.state != PendingEntry.State.HELD }
        val refusals = HashMap<String, HeldReason?>()
        for (notebookUid in waiting.map { it.notebookUid }.distinct()) {
            refusals[notebookUid] = when (remote.notebook(notebookUid)) {
                Notebook.WRITABLE -> null
                Notebook.READ_ONLY -> HeldReason.READ_ONLY
                Notebook.DELETED -> HeldReason.NOTEBOOK_DELETED
                Notebook.MISSING -> HeldReason.LOST_ACCESS
            }
        }
        val sendable = ArrayList<PendingNotesStore.EntryHeader>()
        for (header in waiting) {
            val reason = refusals[header.notebookUid]
            if (reason == null) sendable += header else holdForNotebook(header.noteUid, reason)
        }
        // The note that ended the last push step goes last; the others by fewest failures, and among
        // those the oldest change first, so a note that was just saved does not go ahead of changes
        // that have waited longer (design 3.8). A move's delete of the original goes after everything else, so the
        // copy it waits for is tried first in the same run ([confirmMove]).
        val order = compareBy<PendingNotesStore.EntryHeader>(
            { it.noteUid == memory.endedLastStep }, { it.moved }, { it.failureCount }, { it.version })
        for (header in sendable.sortedWith(order)) {
            if (header.noteUid in settled) continue
            if (NotePushPolicy.inBackoff(header.failureCount, header.lastFailureAt, now(), userInitiated)) {
                skip(header)
                continue
            }
            push(header.noteUid)
        }
    }

    /** Sends one entry and applies the answer. A pending-store failure on the way is this entry's failure. */
    private fun push(uid: String) {
        try {
            send(uid)
        } catch (e: IOException) {
            storageFailed(uid, e)
        }
    }

    /** [copyShown]: for a move's delete, the copy this run has just fetched, alive ([confirmMove]). */
    private fun send(uid: String, copyShown: PendingEntry.Move? = null) {
        ensureCurrent()
        val snapshot = when (val start = store.startSend(uid, copyShown)) {
            is SendStart.Ready -> start.entry
            is SendStart.Refused -> {
                when (start.reason) {
                    // Design 3.4: while the original's removal keeps failing, neither note is sent, and
                    // the run records a storage failure for the original.
                    Refusal.UNFINISHED_ORIGINAL -> unfinishedOriginal(uid)
                    // A copy still waiting on its original, or on the write that clears its link, a file
                    // that cannot be read, and text confirmed for a discard that has not finished: the run
                    // does not record success over any of them.
                    Refusal.LINKED_COPY, Refusal.UNREADABLE, Refusal.DISCARD_CONFIRMED, Refusal.WRITER_UNAVAILABLE -> noteFailure(FailureKind.LOCAL)
                    Refusal.NOTHING -> Unit
                }
                settled += uid
                return
            }
            is SendStart.MoveUnconfirmed -> {
                // Pointed at another copy since that fetch (the user moved the copy on): left for the next run.
                if (copyShown == null) confirmMove(start.entry) else settled += uid
                return
            }
        }
        val saved = try {
            remote.upload(snapshot)
        } catch (e: Exception) {
            uploadFailed(snapshot, e)
            return
        }
        ensureCurrent()
        if (!cacheFirst(snapshot, saved)) return
        when (val outcome = store.completeSend(uid, snapshot.version, saved.revision, saved.blob, saved.deleted)) {
            SendOutcome.Done -> Unit
            // The user changed the note during the upload: the newer change is rebased onto the item
            // that just landed (3.3 step 5). The save that made it asks for its own run.
            is SendOutcome.NewerLocalChange -> rebaseOntoLanded(outcome.entry, saved)
            // The upload landed and counts. The entry is kept as it is, and the run does not record success
            // over a file that cannot be read.
            SendOutcome.Unreadable -> noteFailure(FailureKind.LOCAL)
        }
        landed(uid)
    }

    private fun landed(uid: String) {
        pushed++
        settled += uid
        if (memory.endedLastStep == uid) memory.endedLastStep = null
    }

    private fun unfinishedOriginal(uid: String) {
        (store.read(uid) as? Read.Present)?.entry?.let { store.recordFailure(uid, it.version, FailureKind.LOCAL.name, now()) }
        noteFailure(FailureKind.LOCAL)
        settled += uid
    }

    /**
     * A write or removal in the pending store failed while this entry was handled (design 3.3: storage).
     * It is this entry's failure: the run reports it, the entry backs off if that can still be written,
     * and the entries after it are still tried. A cancelled request arrives here too and is thrown on.
     */
    private fun storageFailed(uid: String, error: IOException) {
        classified(error)
        logIfHeldBack(error)
        noteFailure(FailureKind.LOCAL)
        settled += uid
        try {
            (store.read(uid) as? Read.Present)?.entry?.let { store.recordFailure(uid, it.version, FailureKind.LOCAL.name, now()) }
        } catch (e: IOException) {
            // With the disk full this write fails as well. The run still reports the failure.
        }
    }

    private fun rebaseOntoLanded(newer: PendingEntry, saved: ServerItem) {
        if (newer.state == PendingEntry.State.HELD) return
        val built = try {
            remote.rebase(newer, saved).also { requireStorable(it.blob) }
        } catch (e: Exception) {
            if (cancelled(e)) throw e
            // The entry stays on its old base. Its next push gets a 409 whose server copy is ours,
            // and it is rebased then, or held then if it still cannot be built. A file that stopped
            // reading meanwhile is reported all the same.
            failIfUnreadable(newer.noteUid)
            return
        }
        try {
            if (!store.rebase(newer.noteUid, newer.version, onto = saved.revision, revision = built.revision, blob = built.blob)) {
                failIfUnreadable(newer.noteUid)
            }
        } catch (e: IOException) {
            // The same, and the upload itself did land: the push counts, the run reports the storage
            // failure, and nothing is recorded against the newer text, which was never sent.
            classified(e)
            noteFailure(FailureKind.LOCAL)
        }
    }

    private fun uploadFailed(snapshot: PendingEntry, error: Exception) {
        val kind = classified(error)
        when (kind) {
            FailureKind.CONFLICT -> conflict(snapshot)
            // A 401 is about the session, not this entry: no failure is recorded for it, and the step ends (design 3.3).
            FailureKind.AUTHENTICATION -> throw EndPass(Ended.NEEDS_AUTHENTICATION)
            FailureKind.READ_ONLY, FailureKind.LOST_ACCESS -> notebookRefused(snapshot, kind)
            FailureKind.REJECTED -> rejected(snapshot)
            FailureKind.TRANSIENT, FailureKind.LOCAL -> {
                fail(snapshot, kind)
                if (NotePushPolicy.endsPushStep(error)) endStep(snapshot.noteUid, kind)
            }
            FailureKind.CANCELLED -> throw error
        }
    }

    /** A 4xx about this content: one odd answer backs off, a second in a row for the same content holds the text. */
    private fun rejected(snapshot: PendingEntry) {
        val reason = NotePushPolicy.heldReasonFor(FailureKind.REJECTED, previousFailure = snapshot.lastFailureCategory)
        if (reason == null) fail(snapshot, FailureKind.REJECTED) else {
            hold(snapshot.noteUid, reason, sentVersion = snapshot.version)
        }
    }

    /**
     * A 403 or 404 on a request for this note. A single answer moves nothing: the notebook itself is
     * fetched, once per notebook per run, and the result decides. Read-only, deleted or gone is a
     * newer answer to step 1: what a new listing finds pending there is held without an upload, and this entry,
     * by name if left out. One only the first listing showed is held if its own turn draws a 403 or 404 too; one
     * no listing shows waits for the next run's step 1. Still writable or unknown is passing trouble: the entry
     * backs off and the others are still pushed, and a later 403 or 404 in the same notebook reuses the result.
     */
    private fun notebookRefused(snapshot: PendingEntry, kind: FailureKind) {
        val notebookUid = snapshot.notebookUid
        val check = notebookChecks[notebookUid] ?: confirm(snapshot).also { notebookChecks[notebookUid] = it }
        val reason = NotePushPolicy.heldReasonFor(kind, check)
        if (reason == null) {
            fail(snapshot, kind)
            return
        }
        val again = store.snapshot { false }
        for (header in again.headers) {
            if (header.notebookUid == notebookUid && header.state != PendingEntry.State.HELD) {
                holdForNotebook(header.noteUid, reason)
            }
        }
        // A listing can come back short and leave out this entry, which the server just refused. Not held, it would
        // wait neither held nor failed, and the run would record success.
        if (snapshot.noteUid !in settled) holdForNotebook(snapshot.noteUid, reason)
        // A file whose header no longer reads is not among the headers, so it is not held, this entry's own
        // included: its hold by name finds it unreadable. As at the start of the pass, the run does not record
        // success while any file cannot be read.
        if (again.unreadable.isNotEmpty()) noteFailure(FailureKind.LOCAL)
        if (check == NotebookCheck.Gone) {
            // So the notebook does not stay listed as writable until a later run's refresh drops it.
            try {
                remote.unsetNotebook(notebookUid)
            } catch (e: Exception) {
                if (cancelled(e)) throw e
                ensureCurrent()
            }
        }
    }

    /**
     * A fetch of the notebook [notebookUid] (the entry's own, or a move's copy's) and what it showed; one that fails in a way
     * that says nothing about the notebook is [NotebookCheck.Unknown]. After a 403 or 404 on a push, or a 404 on a move's
     * copy, the caller keeps the answer for the rest of the run ([notebookChecks]); a move's copy fetched alive gets a fresh
     * fetch every time, never one kept from earlier in the run ([confirmMove]).
     */
    private fun confirm(snapshot: PendingEntry, notebookUid: String = snapshot.notebookUid): NotebookCheck {
        ensureCurrent()
        return try {
            remote.fetchNotebook(notebookUid)
        } catch (e: Exception) {
            val kind = classified(e)
            when {
                kind == FailureKind.AUTHENTICATION -> throw EndPass(Ended.NEEDS_AUTHENTICATION)
                kind == FailureKind.LOST_ACCESS -> NotebookCheck.Gone
                // The server answers a read with 403 only for the whole account, and a connection or
                // temporary server error is not about this notebook either: the entry whose push led
                // here records its failure, and the step ends.
                e is PermissionDeniedException || NotePushPolicy.endsPushStep(e) -> {
                    fail(snapshot, kind)
                    endStep(snapshot.noteUid, kind)
                }
                else -> NotebookCheck.Unknown
            }
        }
    }

    /** A 409 on the entry's upload: decided against the server's current copy, never without it. */
    private fun conflict(snapshot: PendingEntry) {
        val uid = snapshot.noteUid
        ensureCurrent()
        val server = try {
            remote.fetch(snapshot)
        } catch (e: Exception) {
            when (val kind = classified(e)) {
                FailureKind.AUTHENTICATION -> throw EndPass(Ended.NEEDS_AUTHENTICATION)
                FailureKind.READ_ONLY, FailureKind.LOST_ACCESS -> notebookRefused(snapshot, kind)
                // The failed fetch is the entry's failure, so it backs off and shows its error. It is
                // never a rejection: a refusal to hand over the copy says nothing about the note's
                // content, and a rejection on record would let one later rejection hold the text.
                else -> {
                    fail(snapshot, FailureKind.TRANSIENT)
                    if (NotePushPolicy.endsPushStep(e)) endStep(uid, FailureKind.TRANSIENT)
                }
            }
            return
        }
        ensureCurrent()
        // The result is built from the entry as it is now: the user may have saved during the upload.
        val read = store.read(uid)
        val latest = (read as? Read.Present)?.entry
        if (latest == null || latest.state == PendingEntry.State.HELD) {
            // A file that cannot be read now is kept as it is, and the run does not record success over it.
            if (read is Read.Unreadable) noteFailure(FailureKind.LOCAL)
            settled += uid
            return
        }
        val decision = NotePushPolicy.decide(latest, store.landed(uid)?.revision,
            NotePushPolicy.ServerCopy(server.revision, server.deleted))
        when (decision) {
            // A pending delete whose note is deleted on the server is done as well: the deleted copy goes into the
            // cache, and the entry is dropped.
            ConflictOutcome.DONE, ConflictOutcome.ALREADY_DELETED -> if (cacheFirst(latest, server)) {
                when (val outcome = store.completeSend(uid, latest.version, server.revision, server.blob, server.deleted)) {
                    SendOutcome.Done -> Unit
                    // Saved since the read above: the newer change is rebased onto our copy, as in [send].
                    is SendOutcome.NewerLocalChange -> rebaseOntoLanded(outcome.entry, server)
                    SendOutcome.Unreadable -> noteFailure(FailureKind.LOCAL)
                }
                landed(uid)
            }
            ConflictOutcome.REBASE -> rebaseOnce(latest, server)
            ConflictOutcome.KEEP_BOTH -> replaceWithNewNote(latest, server, conflictedCopy = true)
            ConflictOutcome.RECREATE_AS_NEW_NOTE -> replaceWithNewNote(latest, server, conflictedCopy = false)
            // Held with the version that was sent, so a change made during the upload is not held with it:
            // that entry stays as it is, and nothing is written for it. Text that is held leaves the note's
            // row to the server's version, so the server's copy goes into the cache first (design 3.3).
            ConflictOutcome.HOLD_REPEATED_CONFLICT ->
                if (latest.version != snapshot.version || cacheFirst(latest, server)) {
                    hold(uid, HeldReason.REPEATED_CONFLICT, sentVersion = snapshot.version)
                }
            // The other client's change wins. Its copy goes into the cache before the delete is dropped, so the note
            // shows again with that text, never with the older copy the user saw (design 3.3).
            ConflictOutcome.RESTORE_SERVER_NOTE -> if (cacheFirst(latest, server)) restoreServerNote(latest)
            ConflictOutcome.RETRY_LATER -> error("decided with a server copy")
        }
    }

    /** Drops the pending delete [latest] that met another client's change, and counts it for the notebook list. */
    private fun restoreServerNote(latest: PendingEntry) {
        val uid = latest.noteUid
        val notice = if (latest.move != null) DeleteNotDone.MOVED_CHANGED_ELSEWHERE else DeleteNotDone.CHANGED_ELSEWHERE
        val dropped = try {
            store.dropDelete(uid, latest.version)
        } catch (e: PendingNotesStore.RemovalNotSynced) {
            // The entry is gone until a power loss: the notice is written now, or never, since the next run finds nothing.
            deleteNotDone(notice)
            throw e
        }
        if (dropped) {
            deleteNotDone(notice)
        } else {
            // It moved on, or its file cannot be read now.
            failIfUnreadable(uid)
        }
        settled += uid
    }

    /**
     * A move's delete of the original ([PendingEntry.move]). The original goes only while its copy is on the server, in a
     * notebook that is still there, so a move does not leave the note in neither notebook, unless another device deletes
     * the copy or its notebook between the fetches below and the delete, which no check on this device can see:
     * - the copy still waits to be sent: the delete waits too, and nothing is recorded; the copy's own push reports;
     * - the copy's file cannot be read: the delete waits, and the run records a storage failure;
     * - otherwise (sent and gone from the store, held, or a pending delete of the copy) the copy is fetched, once per send.
     *   Alive, its notebook is fetched right after, and the delete is sent at once, like any other, while that notebook
     *   is there; deleted or gone for this account, the delete is dropped and the copy's text is kept in holding on this
     *   device ([keepCopy]), since the move put the original's text, changes not synced before it included, into the copy.
     *   A notebook this run's refresh shows deleted is not fetched again, but the copy is fetched from it, so a copy that
     *   landed before a run stopped short of the delete keeps its text the same way.
     *   Deleted (on another device: a delete of the copy on this device makes the original's an ordinary delete,
     *   [PendingNotesStore.deleteNote]), the original stays. A 404 that a fetch of the copy's notebook confirms (the notebook
     *   answers, or is gone), or a notebook of the copy that this run's refresh shows gone for this account, means it never
     *   landed where this account can see it: the original stays. Either way the delete is dropped and the notebook list
     *   says why, or, when the delete was sent before, that the original may already be deleted ([moveNotDone]). Any other
     *   failure of either fetch is the delete's own, as a passing one with backoff (a refusal to hand over the copy says
     *   nothing about the delete), and a 401 ends the step.
     */
    private fun confirmMove(entry: PendingEntry) {
        val uid = entry.noteUid
        val move = checkNotNull(entry.move)
        when (val copy = store.read(move.noteUid)) {
            is Read.Unreadable -> {
                noteFailure(FailureKind.LOCAL)
                settled += uid
                return
            }
            is Read.Present -> if (copy.entry.state == PendingEntry.State.UPSERT) {
                settled += uid
                return
            }
            Read.Missing -> Unit
        }
        // A notebook this run's refresh shows deleted still hands out its notes by uid, so the copy is fetched there too: a copy
        // that landed before a run stopped short of the delete has its text kept. One gone for this account hands out nothing.
        val shown = remote.notebook(move.notebookUid)
        val server: ServerItem? = when (shown) {
            Notebook.MISSING -> null
            Notebook.WRITABLE, Notebook.READ_ONLY, Notebook.DELETED -> {
                ensureCurrent()
                try {
                    remote.fetchMoved(move)
                } catch (e: Exception) {
                    when (classified(e)) {
                        FailureKind.AUTHENTICATION -> throw EndPass(Ended.NEEDS_AUTHENTICATION)
                        // The copy, or its notebook, is not there for this account. One 404 says little on its own, so the
                        // notebook itself is fetched first, once per run, as for a refused push; only its answer drops the
                        // delete. A notebook that cannot be fetched leaves the delete waiting, with backoff.
                        FailureKind.LOST_ACCESS -> when (notebookChecks[move.notebookUid]
                            ?: confirm(entry, move.notebookUid).also { notebookChecks[move.notebookUid] = it }) {
                            is NotebookCheck.Found, NotebookCheck.Gone -> null
                            NotebookCheck.Unknown -> {
                                fail(entry, FailureKind.TRANSIENT)
                                return
                            }
                        }
                        else -> {
                            fail(entry, FailureKind.TRANSIENT)
                            if (e is PermissionDeniedException || NotePushPolicy.endsPushStep(e)) endStep(uid, FailureKind.TRANSIENT)
                            return
                        }
                    }
                }
            }
        }
        ensureCurrent()
        when {
            server == null -> moveNotDone(entry, DeleteNotDone.MOVE_NOT_DONE)
            server.deleted -> moveNotDone(entry, DeleteNotDone.MOVED_COPY_DELETED)
            // Deleted as this run's refresh shows it: the copy has no notebook to stay in, and no fetch of it is needed.
            shown == Notebook.DELETED -> keepCopy(entry, move, server, HeldReason.NOTEBOOK_DELETED)
            // The server takes an upload into a deleted notebook and hands out its notes by uid, so the copy counts only in a
            // notebook that is there now: it is fetched again after the copy, never taken from this run's refresh or an
            // earlier check. Deleted or gone keeps the original and the copy's text; a fetch that fails keeps the delete
            // waiting, and one that ends the step or draws a 401 ends it ([confirm]).
            else -> {
                val notebook = confirm(entry, move.notebookUid)
                // That fetch was a network call: a run that stopped being current meanwhile drops nothing and records nothing.
                ensureCurrent()
                when (notebook) {
                    is NotebookCheck.Found ->
                        if (notebook.deleted) keepCopy(entry, move, server, HeldReason.NOTEBOOK_DELETED) else send(uid, copyShown = move)
                    NotebookCheck.Gone -> keepCopy(entry, move, server, HeldReason.LOST_ACCESS)
                    NotebookCheck.Unknown -> fail(entry, FailureKind.TRANSIENT)
                }
            }
        }
    }

    /**
     * Drops the move's delete [entry], whose copy is not on the server for [reason], and counts it for the notebook list.
     * A delete sent before ([PendingEntry.sent] holds its own revision, recorded by [PendingNotesStore.startSend]) may
     * have landed though no answer came back, so its notice says the original may already be deleted, not that it stays.
     * When the copy's text is in holding for a notebook deleted or gone for this account (a run held it before it was sent),
     * a move not done says so instead. Both come from the store as it found them under the lock of the drop
     * ([PendingNotesStore.dropMoveDelete]), never from an earlier read: the user can discard that held text meanwhile.
     */
    private fun moveNotDone(entry: PendingEntry, reason: DeleteNotDone) {
        val uid = entry.noteUid
        val outcome = try {
            store.dropMoveDelete(uid, entry.version)
        } catch (e: PendingNotesStore.RemovalNotSynced) {
            // The delete is gone until a power loss: its notice is written now, or never, since the next run finds nothing.
            e.dropped?.let { deleteNotDone(moveNotice(reason, it)) }
            throw e
        }
        if (outcome is PendingNotesStore.MovedCopy.Dropped) deleteNotDone(moveNotice(reason, outcome)) else failIfUnreadable(uid)
        settled += uid
    }

    /**
     * A move's delete [entry] whose copy [copy] this run fetched alive, in a notebook found deleted or gone for this account
     * ([reason]): the delete is dropped, so the original shows as last synced, and the copy's text is kept in holding first
     * ([PendingNotesStore.keepMovedCopy]), decided under the store lock against what is there now. The notice says where the
     * text is, and, for a delete sent before, that the original may already be deleted. A copy deleted on this device keeps
     * nothing; an original that moved on, or a file that cannot be read, leaves everything as it is.
     */
    private fun keepCopy(entry: PendingEntry, move: PendingEntry.Move, copy: ServerItem, reason: HeldReason) {
        val uid = entry.noteUid
        val outcome = try {
            store.keepMovedCopy(uid, entry.version, move, reason, copy.revision, copy.blob, now())
        } catch (e: PendingNotesStore.RemovalNotSynced) {
            // The delete is gone until a power loss, and the text was held before it: both count now, or never, since the next
            // run finds nothing.
            e.dropped?.let {
                if (it.held) held++
                deleteNotDone(moveNotice(DeleteNotDone.MOVE_NOT_DONE, it))
            }
            throw e
        }
        when (outcome) {
            is PendingNotesStore.MovedCopy.Dropped -> {
                if (outcome.held) held++
                deleteNotDone(moveNotice(DeleteNotDone.MOVE_NOT_DONE, outcome))
            }
            // It moved on (the user moved or deleted the copy since), or its file cannot be read now.
            PendingNotesStore.MovedCopy.NotApplied -> failIfUnreadable(uid)
            // The copy's file may hold newer text: nothing is written over it, and the delete waits.
            PendingNotesStore.MovedCopy.CopyUnreadable -> noteFailure(FailureKind.LOCAL)
        }
        settled += uid
    }

    /**
     * The notice for a move's delete dropped for [reason], as the store answered the drop ([dropped]): for a move not done,
     * the one that says the copy's text is held when it is; for a delete sent before, that the original may already be
     * deleted. A copy deleted on the server keeps its own notice, whatever this device holds.
     */
    private fun moveNotice(reason: DeleteNotDone, dropped: PendingNotesStore.MovedCopy.Dropped): DeleteNotDone = when {
        reason == DeleteNotDone.MOVE_NOT_DONE && dropped.textKept ->
            if (dropped.deleteSent) DeleteNotDone.MOVE_NOT_DONE_TEXT_HELD_DELETE_SENT else DeleteNotDone.MOVE_NOT_DONE_TEXT_HELD
        dropped.deleteSent -> DeleteNotDone.MOVE_NOT_DONE_DELETE_SENT
        else -> reason
    }

    private fun deleteNotDone(reason: DeleteNotDone) {
        deletesNotDone[reason] = (deletesNotDone[reason] ?: 0) + 1
        onDeleteNotDone(reason)
    }

    /**
     * The server copy is an earlier upload of ours. The newer change is rebased onto it and pushed
     * again, once per entry per run. A second 409 gets its own fetch and decision in [conflict]; only a
     * copy that is ours and would need another rebase ends here, as a transient failure with backoff.
     */
    private fun rebaseOnce(latest: PendingEntry, server: ServerItem) {
        val uid = latest.noteUid
        if (!rebased.add(uid)) {
            fail(latest, FailureKind.TRANSIENT)
            return
        }
        val built = try {
            remote.rebase(latest, server).also { requireStorable(it.blob) }
        } catch (e: Exception) {
            notBuilt(latest, server, e)
            return
        }
        if (store.rebase(uid, latest.version, onto = server.revision, revision = built.revision, blob = built.blob)) {
            push(uid)
        } else {
            // Saved again in between; that save asks for its own run. Or the file cannot be read now.
            failIfUnreadable(uid)
            settled += uid
        }
    }

    /**
     * The local text gets a new note, and the server's version stays in place. The new note is pushed
     * here, in the run that makes it: waiting for a later run would leave it on the device alone, with
     * its conflict already reported (design 3.8). Its mark is what ends the sequence under a server
     * that answers every push with such a 409.
     */
    private fun replaceWithNewNote(latest: PendingEntry, server: ServerItem, conflictedCopy: Boolean) {
        val uid = latest.noteUid
        val note = try {
            remote.newNote(latest, conflictedCopy).also { requireStorable(it.blob) }
        } catch (e: Exception) {
            notBuilt(latest, server, e)
            return
        }
        if (!cacheFirst(latest, server)) return
        val replaced = try {
            store.replaceWithNewNote(uid, latest.version, server.revision, note)
        } catch (e: IOException) {
            // The original records a storage failure, and neither note is sent in this run. If the
            // copy's file is there, the text has its new note and recovery finishes the rest, so the
            // conflict is reported now; a later run would push the copy without knowing it was one.
            logIfHeldBack(e)
            fail(latest, FailureKind.LOCAL)
            settled += note.noteUid
            if (store.read(note.noteUid) is Read.Present) countConflict(latest.notebookUid)
            return
        }
        settled += uid
        if (!replaced) {
            // The original moved on, or its file cannot be read now.
            failIfUnreadable(uid)
            return
        }
        countConflict(latest.notebookUid)
        push(note.noteUid)
    }

    /**
     * A rebase or a new note that could not be built. The same inputs give the same result in the next
     * run, so the text is not tried again and again under a storage error: it is held with the reason,
     * where it stays readable and can be tried again by hand. It is held at the version the build
     * started from, so a change saved meanwhile is not held with it. A failure to read or write storage
     * is the one thing left as before: the entry's failure, with backoff, and so is a server copy that
     * cannot be written into the cache first. One line goes to the log, since a hold is not a failure
     * of the run and would otherwise leave no trace of its cause.
     */
    private fun notBuilt(entry: PendingEntry, server: ServerItem, error: Exception) {
        classified(error)
        if (error is IOException) {
            fail(entry, FailureKind.LOCAL)
            return
        }
        // Held text leaves the note's row to the server's version, so the server's copy goes into the
        // cache first (design 3.3).
        if (!cacheFirst(entry, server)) return
        val reason = (error as? NotBuilt)?.reason ?: HeldReason.NOT_BUILT
        // The reason and the kind of error, never a title, a notebook name or text: a NotBuilt's message
        // is written for the log, and another error's message is not used.
        Logger.log.warning("A Notes change could not be built for upload ($reason): " +
            if (error is NotBuilt) error.message else error.javaClass.simpleName)
        hold(entry.noteUid, reason, sentVersion = entry.version)
    }

    /**
     * One line in the log for a note that waits because the pending store declined its new version
     * ([PendingNotesStore.HeldBack]): a storage failure of the run, which would otherwise leave no trace of its cause.
     * The reason only, never a title, a notebook name or text: HeldBack's message is a constant.
     */
    private fun logIfHeldBack(error: IOException) {
        if (error is PendingNotesStore.HeldBack) Logger.log.warning("A Notes change waits as it is: ${error.message}")
    }

    /**
     * A note built for the upload that the pending store would refuse ([PendingCodec.MAX_BLOB]) is not
     * built either. Storing it would fail as a storage error in every run, with the same upload and fetch
     * each time, so the text is held instead.
     */
    private fun requireStorable(blob: ByteArray) {
        if (blob.size > PendingCodec.MAX_BLOB) {
            throw NotBuilt(HeldReason.NOT_BUILT,
                "the note built for upload is larger than the pending store keeps (${blob.size} bytes)")
        }
    }

    /**
     * Design 3.3: the server item is written into the Etebase cache before any store change that lets
     * the note fall back to it, or a load in between would show older server text, or still list a note
     * that was deleted elsewhere. False when that write failed: the entry stays, with the failure recorded.
     */
    private fun cacheFirst(entry: PendingEntry, item: ServerItem): Boolean = try {
        remote.cache(entry, item)
        true
    } catch (e: Exception) {
        classified(e)
        fail(entry, FailureKind.LOCAL)
        false
    }

    /** A hold for a reason about the notebook: whatever is there is held, and a store failure is that entry's own. */
    private fun holdForNotebook(uid: String, reason: HeldReason) {
        try {
            hold(uid, reason, sentVersion = null)
        } catch (e: IOException) {
            storageFailed(uid, e)
        }
    }

    /**
     * Whether a dropped delete was a move's, and sent before, comes from the store, as the entry was when removed: the user
     * can move the note, or delete a move's copy (which makes the original's delete plain), after this step listed the store.
     */
    private fun hold(uid: String, reason: HeldReason, sentVersion: Long?) {
        ensureCurrent()
        val outcome = try {
            store.hold(uid, reason, now(), sentVersion)
        } catch (e: PendingNotesStore.RemovalNotSynced) {
            // Only the drop of a pending delete removes a file here. It is gone until a power loss, so its notice is
            // written now, or never, since the next run finds nothing; the run still records the storage failure.
            NotePushPolicy.deleteNotDoneFor(reason, e.moveDelete, sent = e.deleteSent)?.let(::deleteNotDone)
            throw e
        }
        when (outcome) {
            HoldOutcome.HELD -> held++
            // A pending delete is dropped instead of held, and the note shows again; the notebook list says why, unless the
            // notebook itself is gone for this account. A delete sent before may have landed: the policy says whether a
            // move's notice can still say the original stays.
            HoldOutcome.DELETE_DROPPED, HoldOutcome.SENT_DELETE_DROPPED, HoldOutcome.MOVE_DELETE_DROPPED,
            HoldOutcome.SENT_MOVE_DELETE_DROPPED ->
                NotePushPolicy.deleteNotDoneFor(reason, outcome.moveDelete, sent = outcome.deleteSent)?.let(::deleteNotDone)
            // Its text lives in a conflict copy now, which is held in its own right.
            HoldOutcome.UNFINISHED_ORIGINAL -> {
                unfinishedOriginal(uid)
                return
            }
            // The entry moved on, or is gone. One whose file cannot be read was not held either, and
            // neither the header-only listing nor the read the step started from showed that.
            HoldOutcome.NOT_APPLIED -> failIfUnreadable(uid)
        }
        settled += uid
    }

    /**
     * After a rebase, a new note or a hold that the store did not apply, the store gives the same answer for
     * an entry whose file cannot be read as for one that moved on or is gone; after a rebase onto the landed
     * upload that could not be built, nothing has read the entry since the upload. Such a file is kept as it
     * is, and the run does not record success over it. A read that fails counts the same, and is not thrown,
     * unless the run was canceled or may no longer write ([classified]); otherwise the step goes on.
     */
    private fun failIfUnreadable(uid: String) {
        val unreadable = try {
            store.read(uid) is Read.Unreadable
        } catch (e: IOException) {
            classified(e)
            true
        }
        if (unreadable) noteFailure(FailureKind.LOCAL)
    }

    /**
     * Counts a failed request for the entry as it was sent; a change made since is left to be tried on
     * its own. If the count cannot be written, the request still failed: the run reports it, and what
     * the caller does next, ending the step for one, still happens.
     */
    private fun fail(entry: PendingEntry, kind: FailureKind) {
        ensureCurrent()
        try {
            store.recordFailure(entry.noteUid, entry.version, kind.name, now())
        } catch (e: IOException) {
            classified(e)
        }
        noteFailure(kind)
        settled += entry.noteUid
    }

    private fun noteFailure(kind: FailureKind) {
        if (failure == null) failure = kind
    }

    private fun endStep(uid: String, kind: FailureKind): Nothing {
        memory.endedLastStep = uid
        failure = kind
        throw EndPass(Ended.STOPPED)
    }

    private fun countConflict(notebookUid: String) {
        conflicts[notebookUid] = (conflicts[notebookUid] ?: 0) + 1
    }

    /** A skipped entry keeps its failure count and time, so its backoff does not grow; the run carries its failure. */
    private fun skip(header: PendingNotesStore.EntryHeader) {
        val at = header.lastFailureAt ?: return
        val category = header.lastFailureCategory ?: return
        skipped[header.noteUid] = at to category
    }

    /**
     * The failure to carry: of the entries skipped in backoff that nothing settled afterwards (a
     * notebook confirmation later in the run may hold one), the most recent. A recorded failure stays
     * on record only until the entry is pushed, resolved or held.
     */
    private fun carriedFailure(): String? =
        skipped.filterKeys { it !in settled }.values.maxByOrNull { it.first }?.second

    /**
     * How a thrown error is handled. A cancelled run is rethrown, and so is anything that arrives once
     * the run may no longer write: a cancelled call can surface as any error, and a run that is no
     * longer current records nothing (design 3.7).
     */
    private fun classified(error: Exception): FailureKind {
        val kind = NotePushPolicy.classify(error)
        if (kind == FailureKind.CANCELLED) throw error
        ensureCurrent()
        return kind
    }

    private fun cancelled(error: Exception) = NotePushPolicy.classify(error) == FailureKind.CANCELLED

    private fun ensureCurrent() {
        if (!mayWrite()) throw StaleSyncRunException()
    }
}
