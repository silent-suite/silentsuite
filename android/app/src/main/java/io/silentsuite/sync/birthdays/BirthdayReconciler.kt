package io.silentsuite.sync.birthdays

import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.CollectionManager
import com.etebase.client.FetchOptions
import com.etebase.client.Item
import com.etebase.client.ItemManager
import com.etebase.client.ItemMetadata
import com.etebase.client.exceptions.ConflictException
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.EtebaseException
import com.etebase.client.exceptions.ServerErrorException
import com.etebase.client.exceptions.TemporaryServerErrorException
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.syncadapter.PagedListingGuard
import io.silentsuite.sync.syncadapter.PagedListingStalledException
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.util.TreeMap

/**
 * The Birthdays calendar reconciler: the fenced write step and one fresh-read pass ([reconcile]),
 * including duplicate copies, retirement of extra active calendars and repair of retired ones, and
 * a post-commit source check and conflict recovery, both by bounded fresh reruns. Retries of unknown
 * write outcomes, coalescing and the trigger controller are not here yet.
 */
object BirthdayReconciler {
    enum class WriteOutcome { COMMITTED, CONFLICT, UNKNOWN, SKIPPED }

    /** The most items one fenced transaction carries. */
    const val MAX_CHUNK = 50

    /**
     * Writes [items] into [calendar] in one item transaction whose dependency is [calendar]'s root
     * item as this client last read it. The server rejects the whole transaction when the calendar
     * changed since (for example its marker was retired): that is [WriteOutcome.CONFLICT], and
     * nothing was written. An answer that never arrived or a server error leaves the outcome
     * [WriteOutcome.UNKNOWN]; the caller reads afresh instead of sending it again. There is no
     * unfenced fallback. Nothing to write is [WriteOutcome.SKIPPED].
     */
    fun writeFenced(itemManager: ItemManager, calendar: Collection, items: List<Item>): WriteOutcome {
        if (items.isEmpty()) return WriteOutcome.SKIPPED
        require(items.size <= MAX_CHUNK) { "at most $MAX_CHUNK items per fenced transaction" }
        val root = calendar.asItem()
        return try {
            itemManager.transaction(items.toTypedArray(), arrayOf(root))
            WriteOutcome.COMMITTED
        } catch (e: ConflictException) {
            WriteOutcome.CONFLICT
        } catch (e: ConnectionException) {
            WriteOutcome.UNKNOWN
        } catch (e: TemporaryServerErrorException) {
            WriteOutcome.UNKNOWN
        } catch (e: ServerErrorException) {
            WriteOutcome.UNKNOWN
        }
    }

    /** How a reconcile run ended; only [DONE] means the calendar matched the source at its end. */
    enum class RunStatus { DONE, SKIPPED, PENDING, FAILED }

    /** A run's outcome, as Bridge reports it: the status, every calendar uid written or possibly written, and why. */
    data class RunResult(val status: RunStatus, val written: List<String>, val reason: String? = null)

    /**
     * One fresh-read pass over the generated Birthdays calendar for the account [etebase], signed
     * in as the SDK user [username]. Never throws.
     *
     * Everything is read fresh and completely before anything is written:
     * - the collection inventory (calendars and address books, deleted ones left out);
     * - the active destinations (C3): calendars with the active marker, Admin access and a fully
     *   paged member list that is exactly [username]; the one with the smallest uid is canonical;
     * - the retired calendars this user can write to (F3: Admin or ReadWrite, whatever the members);
     * - the generated items (parsed `ss-bday1-` UID) of all of these;
     * - the source (C2): every listed address book at any access level, every item fully paged.
     * A listing that does not finish, or content that cannot be decrypted or is not UTF-8, ends the
     * pass with [RunStatus.SKIPPED] and nothing written: it is never evidence that something is gone.
     * This is the passive run (after a sync or refresh): without a qualifying active calendar in this
     * fresh read it is [RunStatus.SKIPPED] "no-active-calendar" with nothing written, retired calendars
     * included (C4). A calendar is never created or adopted by its name.
     *
     * Then, in this order:
     * - F2/F4: each other active calendar is retired with a conditional calendar update
     *   (`CollectionManager.transaction`), its retired state and new root are read back, and only
     *   then are its generated items deleted, fenced on that new root;
     * - F3: generated leftovers in retired calendars are deleted, fenced on each root as read;
     * - in the canonical calendar: missing events are created; of several copies of one wanted event
     *   the one with the smallest storage uid is kept and rewritten in place if its fields differ
     *   (same storage item, canonical text, new mtime) and the others are deleted; generated events
     *   whose contact is gone are deleted; all fenced on its root as read.
     * Item writes go in [writeFenced] chunks. Ordinary items and calendars are never touched, and
     * nothing is generated into a retired calendar. An unknown outcome of any write is
     * [RunStatus.PENDING] and nothing is resent. [RunResult.written] lists every calendar a write
     * was attempted on, across passes.
     *
     * A write or conditional retirement the server rejects as a conflict (a calendar changed after
     * the pass read it) ends that pass; a fresh full pass then reads and plans everything again from
     * current state, so current eligibility applies and no old item or root is reused.
     *
     * After a pass that ends DONE, the source is checked again from the cursors that pass saved
     * (the collection inventory and each address book it read): a book that appeared, went away or
     * changed its access, or a contact added, changed or deleted, means the pass may have written
     * from an older source, so a fresh full pass runs.
     *
     * Conflicts and source changes share one bound: at most two extra passes (three in all). DONE
     * needs a complete check that finds no change; a check that cannot finish is
     * [RunStatus.PENDING] "post-check", and a run that still meets a conflict or a changing source
     * after its last pass is [RunStatus.PENDING] "conflict" or "post-check" for a later run.
     *
     * [mayContinue] is asked before each request the run would hand to the SDK: at the start of every
     * pass (reruns included), before every page of every listing (the collection inventory, member
     * lists, calendar and address-book items, and the post-check's listings), before each fenced chunk
     * write and before each conditional retirement update (each before that calendar is recorded in
     * [RunResult.written]), and after a retirement update returned, before its read-back. When it
     * answers false, nothing more is sent and the run ends [RunStatus.PENDING] "stopped", also from
     * inside the post-check; a write or retirement that already landed stays recorded in
     * [RunResult.written], and generated leftovers are left for a later repair. A request already
     * handed to the SDK is not called back, and the answer can change right after it is read: these
     * checks bound what a run sends after it is told to stop; they are no cancellation or atomicity
     * guarantee.
     *
     * [admit] checks collection keys against this device's pins (EtebaseLocalCache.admitCollections). Every
     * collection a run lists or fetches goes through it before the run uses it, and a refusal ends the run like
     * any other error, before anything more is written. [enable], [disable] and [state] take it the same way.
     */
    fun reconcile(etebase: com.etebase.client.Account, username: String, admit: (List<Collection>) -> Unit,
        mayContinue: () -> Boolean = { true }): RunResult =
        reconcileRun(etebase, username, admit, mayContinue, passive = true)

    /**
     * [reconcile]'s run. A [passive] run writes nothing without a qualifying active calendar; the turn-on's own
     * fill ([enable]) keeps its existing rule, under which a pass with only writable retired calendars still
     * removes their generated items.
     */
    private fun reconcileRun(etebase: com.etebase.client.Account, username: String, admit: (List<Collection>) -> Unit,
        mayContinue: () -> Boolean, passive: Boolean): RunResult {
        val written = LinkedHashSet<String>()
        return try {
            passes(etebase.collectionManager, admit, username, written, mayContinue, passive)
        } catch (e: Stopped) {
            Logger.log.info("Birthdays reconcile stopped at a request boundary")
            RunResult(RunStatus.PENDING, written.sorted(), "stopped")
        } catch (e: Stop) {
            Logger.log.info("Birthdays reconcile stopped: ${e.reason}")
            RunResult(e.status, written.sorted(), e.reason)
        } catch (e: Exception) {
            Logger.log.warning("Birthdays reconcile failed (${e.javaClass.simpleName})")
            RunResult(RunStatus.FAILED, written.sorted(), "error")
        }
    }

    /**
     * Turn on (plan3 §3) for the account [etebase], signed in as the SDK user [username]. The collection
     * inventory and the C3 qualification are read fresh and completely, exactly as a reconcile pass reads
     * them. Only when no calendar qualifies is ONE new calendar created: named "Birthdays", its content the
     * active marker. An ordinary calendar of that name, a received one, or an active one without Admin
     * access or with another member is never adopted. The calendar is then filled by a [reconcile] run
     * (without its passive rule), whose pass verifies its membership before any write. An unreadable calendar or an incomplete listing ends
     * the run with nothing created. A create whose outcome is unknown ends it [RunStatus.PENDING]
     * "create-outcome-unknown", recorded in [RunResult.written], and is not sent again in this run.
     * [mayContinue] is asked as in [reconcile], and before the create. Never throws.
     */
    fun enable(etebase: com.etebase.client.Account, username: String, admit: (List<Collection>) -> Unit,
        mayContinue: () -> Boolean = { true }): RunResult {
        val written = LinkedHashSet<String>()
        val colMgr = etebase.collectionManager
        val prepared = endSwitch("turn-on", written) {
            if (!mayContinue()) throw Stopped()
            val inventory = readInventory(colMgr, admit, mayContinue)
            if (destinations(colMgr, inventory.calendars, username, mayContinue).first.isEmpty()) {
                if (!mayContinue()) throw Stopped()
                val calendar = colMgr.create(Constants.ETEBASE_TYPE_CALENDAR, ItemMetadata().apply { name = CALENDAR_NAME }, ACTIVE_MARKER)
                // Pinned before upload, so a later listing has to present the key created here.
                admit(listOf(calendar))
                // Recorded before the upload: an uncertain create may still have landed.
                written += calendar.uid
                try {
                    colMgr.upload(calendar)
                } catch (e: ConnectionException) {
                    throw Stop(RunStatus.PENDING, "create-outcome-unknown")
                } catch (e: TemporaryServerErrorException) {
                    throw Stop(RunStatus.PENDING, "create-outcome-unknown")
                } catch (e: ServerErrorException) {
                    throw Stop(RunStatus.PENDING, "create-outcome-unknown")
                }
            }
            RunResult(RunStatus.DONE, written.sorted())
        }
        if (prepared.status != RunStatus.DONE) return prepared
        val filled = reconcileRun(etebase, username, admit, mayContinue, passive = false)
        return RunResult(filled.status, (written + filled.written).sorted(), filled.reason)
    }

    /**
     * Turn off (plan3 §3) for the account [etebase], signed in as the SDK user [username]: every calendar
     * that qualifies under C3 now, read fresh and completely, is retired in the F2 order, the conditional
     * retirement first and then its generated items, fenced on the new root read back from the server.
     * As every run does (F3), it also removes the generated items left in each retired calendar this user
     * can write to (for example one an earlier turn-off retired whose cleanup did not finish), fenced on
     * that calendar's root as read now; a retired calendar is not updated again. The generated items of
     * every calendar it writes are read completely before anything is written; an unreadable calendar or
     * item, or an incomplete listing, ends the run with nothing written. Calendars are never deleted;
     * ordinary items and calendars that neither qualify nor are writable retired ones are never touched. A
     * conflict or an unknown outcome ends the run [RunStatus.PENDING] and nothing is resent. [mayContinue]
     * is asked as in [reconcile]. Never throws.
     */
    fun disable(etebase: com.etebase.client.Account, username: String, admit: (List<Collection>) -> Unit,
        mayContinue: () -> Boolean = { true }): RunResult {
        val written = LinkedHashSet<String>()
        val colMgr = etebase.collectionManager
        return endSwitch("turn-off", written) {
            if (!mayContinue()) throw Stopped()
            val inventory = readInventory(colMgr, admit, mayContinue)
            val (active, retired) = destinations(colMgr, inventory.calendars, username, mayContinue)
            val qualifying = active.sortedBy { it.uid }
            val repairs = retired.sortedBy { it.uid }
            if (qualifying.isEmpty() && repairs.isEmpty()) throw Stop(RunStatus.SKIPPED, "no-active-calendar")
            // Every calendar this run may write, read completely before anything is written.
            val deletes = qualifying.map { calendar -> calendar to deleteAll(generatedItems(colMgr.getItemManager(calendar), mayContinue)) }
            val leftovers = repairs.map { calendar -> calendar to deleteAll(generatedItems(colMgr.getItemManager(calendar), mayContinue)) }
            for ((calendar, items) in deletes) retire(colMgr, admit, calendar, items, written, mayContinue)
            // F3: generated leftovers in retired calendars, fenced on each calendar's root as read; never retired again.
            for ((calendar, items) in leftovers) commitFenced(colMgr.getItemManager(calendar), calendar, items, written, mayContinue)
            RunResult(RunStatus.DONE, written.sorted())
        }
    }

    /**
     * The read-only state check for the Settings switch, for the account [etebase], signed in as the SDK user
     * [username]: true when a calendar qualifies under C3 now (the active marker, Admin, a complete member list
     * that is exactly [username]), false when none does. The collection inventory and the member lists are read
     * fresh and completely, exactly as [enable] and [disable] read them. Null (unknown) when a listing does not
     * finish, a calendar cannot be read, [mayContinue] answers false before a request, or anything fails. Sends
     * no write. Never throws.
     */
    fun state(etebase: com.etebase.client.Account, username: String, admit: (List<Collection>) -> Unit,
        mayContinue: () -> Boolean = { true }): Boolean? = try {
        if (!mayContinue()) throw Stopped()
        val colMgr = etebase.collectionManager
        val inventory = readInventory(colMgr, admit, mayContinue)
        destinations(colMgr, inventory.calendars, username, mayContinue).first.isNotEmpty()
    } catch (e: Exception) {
        Logger.log.info("Birthdays state not known (${e.javaClass.simpleName})")
        null
    }

    /** How a turn-on or turn-off step ends, as [reconcile] ends its runs; a conflict is left for a later run. */
    private fun endSwitch(action: String, written: MutableSet<String>, step: () -> RunResult): RunResult = try {
        step()
    } catch (e: Stopped) {
        Logger.log.info("Birthdays $action stopped at a request boundary")
        RunResult(RunStatus.PENDING, written.sorted(), "stopped")
    } catch (e: Stop) {
        Logger.log.info("Birthdays $action stopped: ${e.reason}")
        RunResult(e.status, written.sorted(), e.reason)
    } catch (e: Conflict) {
        Logger.log.info("Birthdays $action met a newer calendar; left for a later run")
        RunResult(RunStatus.PENDING, written.sorted(), "conflict")
    } catch (e: Exception) {
        Logger.log.warning("Birthdays $action failed (${e.javaClass.simpleName})")
        RunResult(RunStatus.FAILED, written.sorted(), "error")
    }

    private val INVENTORY_TYPES = arrayOf(Constants.ETEBASE_TYPE_CALENDAR, Constants.ETEBASE_TYPE_ADDRESS_BOOK)
    private val GENERATED_UID = Regex("ss-bday1-[0-9a-f]{32}")

    /** Ends a pass early with nothing (more) written. */
    private class Stop(val status: RunStatus, val reason: String) : Exception(reason)

    /**
     * The [reconcile] gate answered false before a request: at the start of a pass ([pass]), before a
     * listing page ([pagedListing]), before a fenced chunk write ([commitFenced]), or before a
     * conditional retirement update or a landed retirement's read-back (in [pass], outside the
     * retirement update's own catch). Nothing more is sent. Not a [Stop]: [passes] catches only
     * [Conflict], and [postCheck] rethrows it ahead of its own catch, so it always reaches [reconcile].
     */
    private class Stopped : Exception("stopped")

    /** A fenced write or conditional retirement was rejected by the server as a conflict; the pass ends. */
    private class Conflict : Exception("conflict")

    private class Page<T>(val data: List<T>, val cursor: String?, val done: Boolean)

    /** A complete listing and the cursor its done page gave, from which later changes can be listed. */
    private class Listing<T>(val entries: List<T>, val cursor: String?)

    /** Extra full passes after the first when the source changed while a pass ran (three passes at most). */
    private const val MAX_RERUNS = 2

    /** What a pass read from one address book: its access, its item cursor, and every live item's text. */
    private class BookRead(
        val collection: Collection,
        val accessLevel: CollectionAccessLevel,
        val cursor: String?,
        val contents: Map<String, String>,
    )

    /** What a pass read of the source (C2): the inventory cursor and every address book it read completely. */
    private class SourceRead(val inventoryCursor: String?, val books: Map<String, BookRead>)

    private enum class SourceCheck { STABLE, CHANGED, INCOMPLETE }

    /**
     * Plan3 §4: the source may change after a pass read it. Only a complete check that finds no
     * change ends the run as DONE; a changed source gets a fresh full pass, at most [MAX_RERUNS]
     * times, and a check that cannot finish is never taken as "unchanged". No cross-collection
     * atomicity is claimed: a later change is left to the next trigger.
     */
    private fun passes(colMgr: CollectionManager, admit: (List<Collection>) -> Unit, username: String,
        written: MutableSet<String>, mayContinue: () -> Boolean, passive: Boolean): RunResult {
        var reruns = 0
        while (true) {
            val (result, source) = try {
                pass(colMgr, admit, username, written, mayContinue, passive)
            } catch (e: Conflict) {
                // The server rejected a fenced write: a calendar changed after this pass read it.
                // Nothing of the old pass is reused or resent; a fresh full pass reads and plans again
                // from current state, sharing the same bound as source-change reruns.
                if (reruns >= MAX_RERUNS) return RunResult(RunStatus.PENDING, written.sorted(), "conflict")
                reruns++
                Logger.log.info("Birthdays write met a newer calendar; reading everything again")
                continue
            }
            if (result.status != RunStatus.DONE) return result
            when (postCheck(colMgr, admit, source, mayContinue)) {
                SourceCheck.STABLE -> return result
                SourceCheck.INCOMPLETE -> return RunResult(RunStatus.PENDING, written.sorted(), "post-check")
                SourceCheck.CHANGED -> {
                    if (reruns >= MAX_RERUNS) return RunResult(RunStatus.PENDING, written.sorted(), "post-check")
                    reruns++
                    Logger.log.info("Birthdays source changed during the pass; reading it again")
                }
            }
        }
    }

    private fun pass(colMgr: CollectionManager, admit: (List<Collection>) -> Unit, username: String,
        written: MutableSet<String>, mayContinue: () -> Boolean, passive: Boolean): Pair<RunResult, SourceRead> {
        // C1: before the pass sends anything, reruns included.
        if (!mayContinue()) throw Stopped()
        val inventory = readInventory(colMgr, admit, mayContinue)
        val calendars = inventory.calendars
        val books = inventory.books

        // C3 for the active destinations and F3 for repair, read as [destinations] reads them.
        val (active, retired) = destinations(colMgr, calendars, username, mayContinue)
        // C4: a passive pass writes only with a qualifying active calendar in this fresh read; without one it
        // writes nothing at all, not even the cleanup of retired calendars.
        if (active.isEmpty() && (passive || retired.isEmpty())) throw Stop(RunStatus.SKIPPED, "no-active-calendar")
        // F4: the active calendar with the smallest uid stays canonical; the others are retired.
        active.sortBy { it.uid }
        val canonical = active.firstOrNull()
        val duplicates = active.drop(1)

        // Every calendar this pass may write, read completely before anything is written.
        val itemMgr = canonical?.let { colMgr.getItemManager(it) }
        val generated = itemMgr?.let { generatedItems(it, mayContinue) } ?: LinkedHashMap()
        val duplicateLeftovers = duplicates.map { calendar -> calendar to generatedItems(colMgr.getItemManager(calendar), mayContinue) }
        val retiredLeftovers = retired.map { calendar -> calendar to generatedItems(colMgr.getItemManager(calendar), mayContinue) }

        // C2: every listed address book, every contact, read completely.
        val wanted = TreeMap<String, BirthdayCalendar.BirthdayEvent>()
        val bookReads = LinkedHashMap<String, BookRead>()
        for (book in books) {
            val listing = listItemsFrom(colMgr.getItemManager(book), "incomplete-book", null, mayContinue)
            val contents = LinkedHashMap<String, String>()
            for (item in listing.entries) {
                if (item.isDeleted) continue
                val text = readText { item.content } ?: throw Stop(RunStatus.SKIPPED, "unreadable-contact")
                contents[item.uid] = text
                val birthday = BirthdayCalendar.birthdayOf(text) ?: continue
                val uid = BirthdayCalendar.eventUid(book.uid, item.uid)
                wanted[uid] = BirthdayCalendar.BirthdayEvent(uid, birthday.name, birthday.month, birthday.day)
            }
            bookReads[book.uid] = BookRead(book, book.accessLevel, listing.cursor, contents)
        }
        val source = SourceRead(inventory.cursor, bookReads)

        // The whole plan is built locally before the first write, so metadata that cannot be read
        // fails the pass with nothing written.
        val now = System.currentTimeMillis()
        val changes = ArrayList<Item>()
        for ((uid, copies) in generated) {
            val event = wanted[uid]
            // The copy with the smallest storage uid is kept, as core and Bridge keep it.
            val ordered = copies.sortedBy { it.first.uid }
            if (event == null) {
                // Its contact is gone from a complete source: every copy goes.
                for ((item, _) in ordered) {
                    item.delete()
                    changes += item
                }
                continue
            }
            for ((item, _) in ordered.drop(1)) {
                item.delete()
                changes += item
            }
            val (kept, keptFields) = ordered[0]
            if (keptFields != BirthdayCalendar.fieldsOf(event)) {
                // The same storage item gets the canonical text: no delete and recreate, no second copy.
                // Its existing metadata is kept except for the mtime.
                val meta = kept.meta
                meta.mtime = now
                kept.setContent(BirthdayCalendar.eventIcs(event).toByteArray(Charsets.UTF_8))
                kept.meta = meta
                changes += kept
            }
        }
        if (itemMgr != null) {
            for (event in wanted.values) {
                if (event.uid in generated) continue
                val meta = ItemMetadata().apply {
                    name = event.uid
                    mtime = now
                }
                changes += itemMgr.create(meta, BirthdayCalendar.eventIcs(event).toByteArray(Charsets.UTF_8))
            }
        }
        // Retirement and repair only ever delete generated items; nothing is created there.
        val duplicateDeletes = duplicateLeftovers.map { (calendar, leftovers) -> calendar to deleteAll(leftovers) }
        val retiredDeletes = retiredLeftovers.map { (calendar, leftovers) -> calendar to deleteAll(leftovers) }

        // F2: each extra active calendar is retired with a conditional calendar update first, then
        // loses its generated items, fenced on the new root read back from the server.
        for ((calendar, deletes) in duplicateDeletes) retire(colMgr, admit, calendar, deletes, written, mayContinue)
        // F3: generated leftovers in retired calendars, fenced on each calendar's root as read.
        for ((calendar, deletes) in retiredDeletes) {
            commitFenced(colMgr.getItemManager(calendar), calendar, deletes, written, mayContinue)
        }
        if (canonical == null || itemMgr == null) {
            // No active calendar (only in the turn-on's fill): repair only, and nothing is generated anywhere.
            return (if (written.isEmpty()) RunResult(RunStatus.SKIPPED, emptyList(), "no-active-calendar")
            else RunResult(RunStatus.DONE, written.sorted())) to source
        }
        commitFenced(itemMgr, canonical, changes, written, mayContinue)
        return RunResult(RunStatus.DONE, written.sorted()) to source
    }

    /**
     * Whether the source (C2) changed after [source] was read: an address book appeared, went away
     * (deleted or no longer shared), or changed its access, or an item of a book that was read was
     * added, changed or deleted. Listed from the cursors the pass saved, with the pinned SDK's own
     * stoken listings. A listing that does not finish, content that cannot be read, or any error is
     * [SourceCheck.INCOMPLETE], never "unchanged". A [Stopped] gate answer is not such an error: it is
     * rethrown, so a run told to stop during the check ends "stopped", not "post-check".
     */
    private fun postCheck(colMgr: CollectionManager, admit: (List<Collection>) -> Unit, source: SourceRead,
        mayContinue: () -> Boolean): SourceCheck = try {
        if (sourceChanged(colMgr, admit, source, mayContinue)) SourceCheck.CHANGED else SourceCheck.STABLE
    } catch (e: Stopped) {
        throw e
    } catch (e: Exception) {
        SourceCheck.INCOMPLETE
    }

    private fun sourceChanged(colMgr: CollectionManager, admit: (List<Collection>) -> Unit, source: SourceRead,
        mayContinue: () -> Boolean): Boolean {
        val removed = ArrayList<String>()
        val changes = pagedListing("incomplete-post-check", PagedListingGuard.MAX_COLLECTION_PAGES, source.inventoryCursor, mayContinue) { cursor ->
            colMgr.list(INVENTORY_TYPES, FetchOptions().stoken(cursor)).let { page ->
                page.removedMemberships.mapTo(removed) { it.uid() }
                Page(page.data.toList(), page.stoken, page.isDone)
            }
        }.entries
        admit(changes)
        if (removed.any { it in source.books }) return true
        val listedBooks = HashSet<String>()
        for (collection in changes) {
            if (collection.collectionType != Constants.ETEBASE_TYPE_ADDRESS_BOOK) continue
            val known = source.books[collection.uid]
            if (collection.isDeleted || known == null || known.accessLevel != collection.accessLevel) return true
            listedBooks += collection.uid
        }
        // Listed from scratch (no cursor to start from): every book read must still be listed.
        if (source.inventoryCursor == null && listedBooks != source.books.keys) return true
        for (book in source.books.values) {
            val itemChanges = listItemsFrom(colMgr.getItemManager(book.collection), "incomplete-post-check", book.cursor, mayContinue).entries
            for (item in itemChanges) {
                val known = book.contents[item.uid]
                // A deleted item the pass never saw live (a tombstone, or one added and removed since) changes nothing.
                if (item.isDeleted) {
                    if (known != null) return true
                    continue
                }
                if (known == null || readText { item.content } != known) return true
            }
        }
        return false
    }

    /** The contract's retired marker, in its byte form. */
    private val RETIRED_MARKER = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"retired\"}".toByteArray(Charsets.UTF_8)

    /** The contract's active marker, in its byte form (shared-v1 marker vector 1). */
    private val ACTIVE_MARKER = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"active\"}".toByteArray(Charsets.UTF_8)

    /** The name a turn-on gives the calendar it creates, as Bridge does. */
    private const val CALENDAR_NAME = "Birthdays"

    /** The collection inventory, read completely: its done cursor, and its live calendars and address books. */
    private class Inventory(val cursor: String?, val calendars: List<Collection>, val books: List<Collection>)

    /** The calendars and address books listed now (deleted ones left out), every page read (C2 asked before each). */
    private fun readInventory(colMgr: CollectionManager, admit: (List<Collection>) -> Unit, mayContinue: () -> Boolean): Inventory {
        val listing = pagedListing("incomplete-inventory", PagedListingGuard.MAX_COLLECTION_PAGES, null, mayContinue) { cursor ->
            colMgr.list(INVENTORY_TYPES, FetchOptions().stoken(cursor)).let { Page(it.data.toList(), it.stoken, it.isDone) }
        }
        // Events are written into listed calendars: every listed key, deleted collections' too, must pass its pin.
        admit(listing.entries)
        val calendars = ArrayList<Collection>()
        val books = ArrayList<Collection>()
        for (collection in listing.entries) {
            if (collection.isDeleted) continue
            when (collection.collectionType) {
                Constants.ETEBASE_TYPE_CALENDAR -> calendars += collection
                Constants.ETEBASE_TYPE_ADDRESS_BOOK -> books += collection
            }
        }
        return Inventory(listing.cursor, calendars, books)
    }

    /**
     * The active destinations (C3) and the calendars to repair (F3), in listing order. C3: the active marker,
     * Admin, and a complete member list that is exactly [username]. F3: every retired calendar this user can
     * write to (Admin or ReadWrite), whatever its members; no member listing is asked of it. A calendar whose
     * content cannot be read stops the run with nothing written.
     */
    private fun destinations(colMgr: CollectionManager, calendars: List<Collection>, username: String,
        mayContinue: () -> Boolean): Pair<ArrayList<Collection>, ArrayList<Collection>> {
        val active = ArrayList<Collection>()
        val retired = ArrayList<Collection>()
        for (calendar in calendars) {
            val content = readBytes { calendar.content } ?: throw Stop(RunStatus.SKIPPED, "unreadable-calendar")
            val state = BirthdayCalendar.markerState(content)
            if (state == BirthdayCalendar.MarkerState.RETIRED) {
                if (calendar.accessLevel == CollectionAccessLevel.Admin || calendar.accessLevel == CollectionAccessLevel.ReadWrite) {
                    retired += calendar
                }
            } else if (state == BirthdayCalendar.MarkerState.ACTIVE && calendar.accessLevel == CollectionAccessLevel.Admin) {
                val memberManager = colMgr.getMemberManager(calendar)
                val members = paged("incomplete-members", PagedListingGuard.MAX_COLLECTION_PAGES, mayContinue) { cursor ->
                    memberManager.list(FetchOptions().iterator(cursor)).let { page -> Page(page.data.map { it.username }, page.stoken, page.isDone) }
                }
                if (members == listOf(username)) active += calendar
            }
        }
        return active to retired
    }

    /**
     * F2 for one calendar: a conditional calendar update retires it, its retired state and new root are
     * read back from the server, and only then are [deletes], its generated items, removed, fenced on that
     * new root. [mayContinue] is asked before the update and again after it returned, before the read-back.
     */
    private fun retire(colMgr: CollectionManager, admit: (List<Collection>) -> Unit, calendar: Collection, deletes: List<Item>,
        written: MutableSet<String>, mayContinue: () -> Boolean) {
        val previousRoot = calendar.etag
        // Before the update is handed to the SDK: a refused calendar is neither recorded nor changed.
        if (!mayContinue()) throw Stopped()
        // Recorded before the write: an uncertain update may still have landed.
        written += calendar.uid
        calendar.setContent(RETIRED_MARKER)
        try {
            colMgr.transaction(calendar)
        } catch (e: ConflictException) {
            throw Conflict()
        } catch (e: ConnectionException) {
            throw Stop(RunStatus.PENDING, "write-outcome-unknown")
        } catch (e: TemporaryServerErrorException) {
            throw Stop(RunStatus.PENDING, "write-outcome-unknown")
        } catch (e: ServerErrorException) {
            throw Stop(RunStatus.PENDING, "write-outcome-unknown")
        }
        // The update returned: before its read-back. A stop here leaves the landed retirement
        // recorded and its generated leftovers for a later repair.
        if (!mayContinue()) throw Stopped()
        val fresh = colMgr.fetch(calendar.uid)
        admit(listOf(fresh))
        val freshContent = readBytes { fresh.content }
        if (freshContent == null || BirthdayCalendar.markerState(freshContent) != BirthdayCalendar.MarkerState.RETIRED ||
            fresh.etag == previousRoot) {
            throw Stop(RunStatus.PENDING, "retirement-unconfirmed")
        }
        commitFenced(colMgr.getItemManager(fresh), fresh, deletes, written, mayContinue)
    }

    /** A calendar's live generated items by parsed event UID, read completely; unreadable content stops the pass. */
    private fun generatedItems(itemMgr: ItemManager, mayContinue: () -> Boolean): LinkedHashMap<String, MutableList<Pair<Item, BirthdayCalendar.EventFields>>> {
        val generated = LinkedHashMap<String, MutableList<Pair<Item, BirthdayCalendar.EventFields>>>()
        for (item in listItems(itemMgr, "incomplete-calendar", mayContinue)) {
            if (item.isDeleted) continue
            val text = readText { item.content } ?: throw Stop(RunStatus.SKIPPED, "unreadable-calendar-item")
            val fields = BirthdayCalendar.eventFields(text) ?: continue
            if (!GENERATED_UID.matches(fields.uid)) continue
            generated.getOrPut(fields.uid) { ArrayList() } += item to fields
        }
        return generated
    }

    /** Marks every generated item for deletion, locally. */
    private fun deleteAll(leftovers: Map<String, List<Pair<Item, BirthdayCalendar.EventFields>>>): List<Item> =
        leftovers.values.flatten().map { (item, _) -> item.also { it.delete() } }

    /**
     * Writes [items] into [calendar] in [writeFenced] chunks. A conflict ends the pass for a fresh
     * one ([Conflict]); an unknown outcome stops the run as pending, and nothing is resent.
     * Before each chunk is recorded and handed to the SDK, [mayContinue] is asked; false ends the
     * run with [Stopped], so that chunk and the ones after it are never sent.
     */
    private fun commitFenced(itemMgr: ItemManager, calendar: Collection, items: List<Item>, written: MutableSet<String>,
        mayContinue: () -> Boolean) {
        for (chunk in items.chunked(MAX_CHUNK)) {
            if (!mayContinue()) throw Stopped()
            // Recorded before the write: an uncertain write may still have landed.
            written += calendar.uid
            when (writeFenced(itemMgr, calendar, chunk)) {
                WriteOutcome.COMMITTED, WriteOutcome.SKIPPED -> Unit
                WriteOutcome.CONFLICT -> throw Conflict()
                WriteOutcome.UNKNOWN -> throw Stop(RunStatus.PENDING, "write-outcome-unknown")
            }
        }
    }

    private fun listItems(itemMgr: ItemManager, reason: String, mayContinue: () -> Boolean): List<Item> =
        listItemsFrom(itemMgr, reason, null, mayContinue).entries

    /** Every item changed after [start] (from scratch when null), and the cursor the done page gave. */
    private fun listItemsFrom(itemMgr: ItemManager, reason: String, start: String?, mayContinue: () -> Boolean): Listing<Item> =
        pagedListing(reason, PagedListingGuard.MAX_ITEM_PAGES, start, mayContinue) { cursor ->
            itemMgr.list(FetchOptions().stoken(cursor)).let { Page(it.data.toList(), it.stoken, it.isDone) }
        }

    /** Every entry of a cursor-paged listing; one that cannot finish stops the pass with [reason]. */
    private fun <T> paged(reason: String, maxPages: Int, mayContinue: () -> Boolean, fetch: (String?) -> Page<T>): List<T> =
        pagedListing(reason, maxPages, null, mayContinue, fetch).entries

    /**
     * Every entry of a cursor-paged listing from [start], and the cursor of its done page. [mayContinue]
     * is asked before each page is requested (C2); false ends the run with [Stopped].
     */
    private fun <T> pagedListing(reason: String, maxPages: Int, start: String?, mayContinue: () -> Boolean,
        fetch: (String?) -> Page<T>): Listing<T> {
        val guard = PagedListingGuard("Birthdays", start, maxPages)
        val entries = ArrayList<T>()
        var cursor: String? = start
        while (true) {
            if (!mayContinue()) throw Stopped()
            val page = fetch(cursor)
            entries.addAll(page.data)
            try {
                guard.pageApplied(page.cursor, page.done)
            } catch (e: PagedListingStalledException) {
                throw Stop(RunStatus.SKIPPED, reason)
            }
            if (page.done) return Listing(entries, page.cursor)
            cursor = page.cursor
        }
    }

    /** Content as bytes, or null when it cannot be decrypted or is not UTF-8 text. */
    private fun readBytes(read: () -> ByteArray): ByteArray? {
        val bytes = try {
            read()
        } catch (e: EtebaseException) {
            return null
        }
        return if (strictUtf8(bytes) == null) null else bytes
    }

    private fun readText(read: () -> ByteArray): String? = readBytes(read)?.let { strictUtf8(it) }

    private fun strictUtf8(bytes: ByteArray): String? = try {
        Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes))
            .toString()
    } catch (e: CharacterCodingException) {
        null
    }
}
