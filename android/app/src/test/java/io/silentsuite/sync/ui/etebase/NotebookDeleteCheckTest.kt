package io.silentsuite.sync.ui.etebase

import com.etebase.client.exceptions.ConflictException
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.EtebaseException
import io.silentsuite.sync.CollectionKeyPinException
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.PagedListingGuard
import io.silentsuite.sync.syncadapter.PagedListingStalledException
import io.silentsuite.sync.syncadapter.reusableListing
import io.silentsuite.sync.ui.etebase.NotebookDeleteCheck.Checked
import io.silentsuite.sync.ui.etebase.NotebookDeleteCheck.NotTheNotebook
import io.silentsuite.sync.ui.etebase.NotebookDeleteCheck.Page
import io.silentsuite.sync.ui.etebase.NotebookDeleteCheck.Refusal
import io.silentsuite.sync.ui.etebase.NotebookDeleteCheck.Refused
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.io.IOException

/**
 * The check a notebook's delete makes on the server before it sends the deletion ([NotebookDeleteCheck]): the notebook
 * the server sends is that notebook, signed, a Notes notebook and admitted by its key pin before it is listed; then
 * every page of its server listing, from scratch, bounded and failing closed, and an item the note list does not show
 * refuses the delete. The screen's own copy, which the delete re-encrypts, is that notebook and admitted too. A
 * conflict on the deletion fetches the notebook once more, and a deleted one counts as found deleted. Key pins that
 * cannot be read or kept end the delete in its failure dialog at every step. The binding's collections and items are
 * native, so a fake server stands in for them here, the binding and the screen are pinned by their text, and the
 * screen runs on a device.
 */
class NotebookDeleteCheckTest {
    /** A listed item: whether it is deleted, and whether the note list shows it. */
    private data class Listed(val uid: String, val deleted: Boolean = false, val shown: Boolean = true)

    /** Lists [pages] in order and records the cursor each request was sent with. */
    private class Server(private val pages: List<Page<Listed>>) {
        val asked = mutableListOf<String?>()
        fun list(cursor: String?): Page<Listed> {
            asked += cursor
            return pages.getOrElse(asked.size - 1) { throw AssertionError("asked for page ${asked.size} of ${pages.size}") }
        }
    }

    private fun check(server: Server, maxPages: Int = PagedListingGuard.MAX_ITEM_PAGES) =
        NotebookDeleteCheck.requireShown(server::list, { it.deleted }, { it.shown }, maxPages)

    private fun refusal(block: () -> Unit): Refusal? = try {
        block()
        null
    } catch (e: Refused) {
        e.refusal
    }

    private fun stalled(block: () -> Unit): String = try {
        block()
        fail("the listing went on")
        throw AssertionError()
    } catch (e: PagedListingStalledException) {
        e.message.orEmpty()
    }

    @Test fun `a notebook whose every live item shows is listed from scratch to its last page and goes on`() {
        val server = Server(listOf(Page(listOf(Listed("a"), Listed("b")), "c1", false),
            Page(listOf(Listed("c")), "c2", false), Page(emptyList(), "c3", true)))
        assertEquals(null, refusal { check(server) })
        assertEquals("from scratch, then each cursor the server gave", listOf(null, "c1", "c2"), server.asked)
    }

    @Test fun `an item the note list does not show refuses, also on a later page, and nothing more is listed`() {
        val server = Server(listOf(Page(listOf(Listed("a")), "c1", false),
            Page(listOf(Listed("b"), Listed("unshown", shown = false)), "c2", false),
            Page(listOf(Listed("c")), "c3", true)))
        assertEquals(Refusal.UNSHOWN, refusal { check(server) })
        assertEquals(listOf(null, "c1"), server.asked)
        // One on the only page, which is done, refuses as well.
        assertEquals(Refusal.UNSHOWN, refusal { check(Server(listOf(Page(listOf(Listed("x", shown = false)), "c", true)))) })
    }

    @Test fun `a deleted item is not asked about, so a deleted item that does not show refuses nothing`() {
        val asked = mutableListOf<String>()
        val pages = listOf(Page(listOf(Listed("gone", deleted = true, shown = false), Listed("a")), "c1", true))
        var page = 0
        NotebookDeleteCheck.requireShown({ pages[page++] }, { it.deleted }, { asked += it.uid; it.shown })
        assertEquals(listOf("a"), asked)
    }

    @Test(timeout = 30_000) fun `a page that is not done and gives no cursor fails closed before the delete`() {
        val server = Server(listOf(Page(listOf(Listed("a")), "c1", false), Page(listOf(Listed("b")), null, false)))
        assertTrue(stalled { check(server) }.contains("gave no cursor"))
        assertEquals(listOf(null, "c1"), server.asked)
    }

    @Test(timeout = 30_000) fun `a page that is not done and repeats a cursor fails closed before the delete`() {
        val server = Server(listOf(Page(listOf(Listed("a")), "c1", false), Page(listOf(Listed("b")), "c2", false),
            Page(listOf(Listed("c")), "c1", false)))
        assertTrue(stalled { check(server) }.contains("repeated a cursor"))
        assertEquals(listOf(null, "c1", "c2"), server.asked)
    }

    @Test(timeout = 30_000) fun `a listing that is never done stops at the page cap and fails closed before the delete`() {
        var asked = 0
        val endless = { _: String? -> asked++; Page(listOf(Listed("i$asked")), "c$asked", false) }
        assertTrue(stalled { NotebookDeleteCheck.requireShown(endless, { it.deleted }, { it.shown }, 3) }
            .contains("after 3 pages"))
        assertEquals(3, asked)
        // The default is the cap of an item listing.
        asked = 0
        assertTrue(stalled { NotebookDeleteCheck.requireShown(endless, { it.deleted }, { it.shown }) }
            .contains("after ${PagedListingGuard.MAX_ITEM_PAGES} pages"))
        assertEquals(PagedListingGuard.MAX_ITEM_PAGES, asked)
    }

    // ---- the notebook the server sends, and the deletion's conflict, through a fake server ----

    /** A notebook as the fake server sends it. */
    private data class Notebook(
        val uid: String = UID,
        val verifies: Boolean = true,
        val type: String = Constants.ETEBASE_TYPE_NOTES,
        val stoken: String? = "s1",
        val deleted: Boolean = false,
    )

    /**
     * A server that answers each fetch with the next of [answers] (a throwable is thrown), and lists one done page of
     * [items]. Every read goes into [log], in order, and so does each admission ([admit]) and upload ([send]).
     */
    private class FakeRemote(
        private vararg val answers: Any,
        private val items: List<Listed> = listOf(Listed("a")),
    ) : NotebookDeleteCheck.Remote<Notebook, Listed> {
        val log = mutableListOf<String>()
        private var fetched = 0

        override fun fetch(uid: String): Notebook {
            log += "fetch $uid"
            return when (val answer = answers.getOrElse(fetched++) { throw AssertionError("fetch $fetched") }) {
                is Throwable -> throw answer
                else -> answer as Notebook
            }
        }

        override fun uid(notebook: Notebook) = notebook.uid.also { log += "uid" }
        override fun verifies(notebook: Notebook) = notebook.verifies.also { log += "verify" }
        override fun type(notebook: Notebook) = notebook.type.also { log += "type" }
        override fun stoken(notebook: Notebook) = notebook.stoken.also { log += "stoken" }
        override fun notebookDeleted(notebook: Notebook) = notebook.deleted.also { log += "deleted" }
        override fun items(notebook: Notebook): (String?) -> Page<Listed> {
            log += "items"
            return { cursor -> log += "list $cursor"; Page(items, "c1", true) }
        }
        override fun itemDeleted(item: Listed) = item.deleted
        override fun shows(item: Listed) = item.shown.also { log += "decode ${item.uid}" }

        /** The key pin admission: records it, and throws [refuse] when given. */
        fun admit(refuse: Exception? = null): (Notebook) -> Unit = { log += "admit"; if (refuse != null) throw refuse }

        /** The upload of the deletion: records it, and throws [failure] when given. */
        fun send(failure: Exception? = null): () -> Boolean = { log += "send"; if (failure != null) throw failure; true }
    }

    /**
     * The delete's server steps as the screen runs them: [NotebookDeleteCheck.check], then the upload through
     * [NotebookDeleteCheck.ifUnchanged]. Gives what it threw, or null, and what [taken] was given.
     */
    private fun delete(
        remote: FakeRemote,
        admit: (Notebook) -> Unit,
        send: () -> Boolean = remote.send(),
        take: (Notebook) -> Unit = {},
    ): Pair<Exception?, List<Notebook>> {
        val taken = mutableListOf<Notebook>()
        val thrown = try {
            val checked = NotebookDeleteCheck.check(remote, UID, admit)
            NotebookDeleteCheck.ifUnchanged(remote, UID, admit, checked, { send() }) { taken += it; take(it); true }
            null
        } catch (e: Exception) {
            e
        }
        return thrown to taken
    }

    @Test fun `the notebook is checked as that notebook, signed and of Notes, and admitted, before it is listed`() {
        val remote = FakeRemote(Notebook())
        assertEquals("s1", (NotebookDeleteCheck.check(remote, UID, remote.admit()) as Checked.Send).stoken)
        assertEquals(listOf("fetch $UID", "uid", "verify", "type", "admit", "deleted", "stoken", "items", "list null",
            "decode a"), remote.log)
        // And the deletion goes out once, with nothing fetched after it.
        val sent = FakeRemote(Notebook())
        val (thrown, taken) = delete(sent, sent.admit())
        assertEquals(null, thrown)
        assertEquals(emptyList<Notebook>(), taken)
        assertEquals(1, sent.log.count { it == "send" })
        assertEquals("fetched once", 1, sent.log.count { it.startsWith("fetch") })
    }

    /** [answer] fails the check of the notebook: nothing is admitted, listed, decoded or sent. */
    private fun assertNotTheNotebook(answer: Notebook) {
        val remote = FakeRemote(answer)
        val (thrown, taken) = delete(remote, remote.admit())
        assertTrue("$thrown", thrown is NotTheNotebook)
        assertTrue("the screen's failure dialog catches it", thrown is EtebaseException)
        assertEquals(emptyList<Notebook>(), taken)
        for (step in listOf("admit", "stoken", "items", "list", "decode", "send")) {
            assertFalse("$step in ${remote.log}", remote.log.any { it.startsWith(step) })
        }
    }

    @Test fun `a notebook with another uid ends the delete with nothing listed or sent`() {
        assertNotTheNotebook(Notebook(uid = "another"))
    }

    @Test fun `a notebook that does not verify ends the delete with nothing listed or sent`() {
        assertNotTheNotebook(Notebook(verifies = false))
    }

    @Test fun `a collection that is not a notebook ends the delete with nothing listed or sent`() {
        assertNotTheNotebook(Notebook(type = Constants.ETEBASE_TYPE_CALENDAR))
    }

    @Test fun `a notebook whose key its pin refuses ends the delete with nothing listed or sent`() {
        val remote = FakeRemote(Notebook())
        val refused = CollectionKeyPinException()
        val (thrown, taken) = delete(remote, remote.admit(refused))
        assertSame(refused, thrown)
        assertTrue("the screen's failure dialog catches it", thrown is EtebaseException)
        assertEquals(emptyList<Notebook>(), taken)
        assertEquals(listOf("fetch $UID", "uid", "verify", "type", "admit"), remote.log)
    }

    @Test fun `key pins that cannot be read or kept end the delete in its failure dialog, not a crash`() {
        val remote = FakeRemote(Notebook())
        val unreadable = IOException("The collection key pins are unreadable")
        val (thrown, taken) = delete(remote, remote.admit(unreadable))
        assertTrue("$thrown", thrown is NotebookDeleteCheck.PinsUnavailable)
        assertTrue("the screen's failure dialog catches it", thrown is EtebaseException)
        assertSame(unreadable, thrown?.cause)
        assertEquals(emptyList<Notebook>(), taken)
        assertEquals(listOf("fetch $UID", "uid", "verify", "type", "admit"), remote.log)
        // The same on the fresh fetch after a conflict: nothing counts as taken.
        var admitted = 0
        val again = FakeRemote(Notebook(), Notebook(deleted = true))
        val (afterConflict, takenAfter) = delete(again, { admitted++; if (admitted == 2) throw unreadable },
            again.send(ConflictException("stale_stoken")))
        assertTrue("$afterConflict", afterConflict is NotebookDeleteCheck.PinsUnavailable)
        assertEquals(emptyList<Notebook>(), takenAfter)
        assertEquals("asked by the first check alone", 1, again.log.count { it == "deleted" })
    }

    @Test fun `a notebook the server holds deleted already counts as found deleted, with nothing listed or sent`() {
        val deleted = Notebook(deleted = true)
        val remote = FakeRemote(deleted)
        assertSame(deleted, (NotebookDeleteCheck.check(remote, UID, remote.admit()) as? Checked.Deleted)?.notebook)
        assertEquals("checked and admitted, then nothing listed",
            listOf("fetch $UID", "uid", "verify", "type", "admit", "deleted"), remote.log)
        // The delete takes it as a deletion found after a conflict, and sends nothing.
        val found = FakeRemote(deleted)
        val (thrown, taken) = delete(found, found.admit())
        assertEquals(null, thrown)
        assertEquals(listOf(deleted), taken)
        assertFalse("no deletion is sent", found.log.contains("send"))
        assertEquals("fetched once", 1, found.log.count { it.startsWith("fetch") })
        // A deleted answer that fails a check is not taken.
        for (answer in listOf(Notebook(uid = "another", deleted = true), Notebook(verifies = false, deleted = true),
                Notebook(type = Constants.ETEBASE_TYPE_TASKS, deleted = true))) {
            val wrong = FakeRemote(answer)
            val (wrongThrown, wrongTaken) = delete(wrong, wrong.admit())
            assertTrue("$answer: $wrongThrown", wrongThrown is NotTheNotebook)
            assertEquals(emptyList<Notebook>(), wrongTaken)
            assertFalse("$answer", wrong.log.contains("deleted"))
        }
        // Key pins that cannot be kept as it is cached end the delete in its failure dialog.
        val unwritable = IOException("Could not keep the collection key pins")
        val pins = FakeRemote(deleted)
        val (pinsThrown, _) = delete(pins, pins.admit(), take = { throw unwritable })
        assertTrue("$pinsThrown", pinsThrown is NotebookDeleteCheck.PinsUnavailable)
        assertSame(unwritable, pinsThrown?.cause)
        assertFalse(pins.log.contains("send"))
    }

    @Test fun `key pins that cannot be kept as either tail caches the notebook end the delete in its failure dialog`() {
        val unwritable = IOException("Could not keep the collection key pins")
        // The upload's tail: the server took the deletion, and caching it fails at the pins. Not a conflict, so the
        // notebook is not fetched again.
        val sent = FakeRemote(Notebook())
        val (thrown, taken) = delete(sent, sent.admit(), { sent.log += "send"; throw unwritable })
        assertTrue("$thrown", thrown is NotebookDeleteCheck.PinsUnavailable)
        assertTrue("the screen's failure dialog catches it", thrown is EtebaseException)
        assertSame(unwritable, thrown?.cause)
        assertEquals(emptyList<Notebook>(), taken)
        assertEquals("fetched once", 1, sent.log.count { it.startsWith("fetch") })
        // The tail after a conflict: the notebook is found deleted, and caching it fails at the pins.
        val deleted = Notebook(deleted = true)
        val found = FakeRemote(Notebook(), deleted)
        val (thrownAfter, takenAfter) = delete(found, found.admit(), found.send(ConflictException("stale_stoken")),
            { throw unwritable })
        assertTrue("$thrownAfter", thrownAfter is NotebookDeleteCheck.PinsUnavailable)
        assertSame(unwritable, thrownAfter?.cause)
        assertEquals(listOf(deleted), takenAfter)
        // Any other failure of a tail is the tail's own, as before.
        val other = ConnectionException("offline")
        val (otherThrown, _) = delete(FakeRemote(Notebook(), deleted), { }, { throw ConflictException("stale_stoken") },
            { throw other })
        assertSame(other, otherThrown)
    }

    @Test fun `the screen's own copy is that notebook and passes its key pin before it is decoded`() {
        val remote = FakeRemote()
        val own = Notebook()
        assertSame(own, NotebookDeleteCheck.own(remote, UID, remote.admit(), own))
        assertEquals(listOf("uid", "admit"), remote.log)
        // Another collection is refused before its key is used: nothing is admitted.
        val other = FakeRemote()
        val wrong = runCatching { NotebookDeleteCheck.own(other, UID, other.admit(), Notebook(uid = "another")) }
        assertTrue("$wrong", wrong.exceptionOrNull() is NotTheNotebook)
        assertEquals(listOf("uid"), other.log)
        // A key its pin refuses, and pins that cannot be read or kept, end the delete in its failure dialog.
        val refused = CollectionKeyPinException()
        val pinned = FakeRemote()
        assertSame(refused, runCatching { NotebookDeleteCheck.own(pinned, UID, pinned.admit(refused), own) }
            .exceptionOrNull())
        val unreadable = IOException("The collection key pins are unreadable")
        val io = runCatching { NotebookDeleteCheck.own(FakeRemote(), UID, { throw unreadable }, own) }.exceptionOrNull()
        assertTrue("$io", io is NotebookDeleteCheck.PinsUnavailable && io is EtebaseException)
        assertSame(unreadable, io?.cause)
    }

    @Test fun `a conflict whose fresh fetch finds the notebook deleted counts as a deletion the server took`() {
        val deleted = Notebook(deleted = true)
        val remote = FakeRemote(Notebook(), deleted)
        val (thrown, taken) = delete(remote, remote.admit(), remote.send(ConflictException("stale_stoken")))
        assertEquals(null, thrown)
        assertEquals(listOf(deleted), taken)
        assertEquals("fetched again after the conflict, with the same checks, before it counts as deleted",
            listOf("send", "fetch $UID", "uid", "verify", "type", "admit", "deleted"),
            remote.log.subList(remote.log.indexOf("send"), remote.log.size))
    }

    @Test fun `a conflict whose fresh fetch finds the notebook still there is refused as changed`() {
        val remote = FakeRemote(Notebook(), Notebook(stoken = "s2"))
        val (thrown, taken) = delete(remote, remote.admit(), remote.send(ConflictException("stale_stoken")))
        assertEquals(Refusal.CHANGED, (thrown as? Refused)?.refusal)
        assertEquals(emptyList<Notebook>(), taken)
        assertEquals(listOf("send", "fetch $UID", "uid", "verify", "type", "admit", "deleted"),
            remote.log.subList(remote.log.indexOf("send"), remote.log.size))
    }

    @Test fun `a conflict whose fresh fetch fails passes that failure on, and neither refuses nor counts as taken`() {
        val offline = ConnectionException("offline")
        val remote = FakeRemote(Notebook(), offline)
        val (thrown, taken) = delete(remote, remote.admit(), remote.send(ConflictException("stale_stoken")))
        assertSame("the failure dialog, which does not say that nothing was deleted", offline, thrown)
        assertEquals(emptyList<Notebook>(), taken)
    }

    @Test fun `a fresh fetch after a conflict passes the same checks, so a deleted answer that fails one is not taken`() {
        for (answer in listOf(Notebook(uid = "another", deleted = true), Notebook(verifies = false, deleted = true),
                Notebook(type = Constants.ETEBASE_TYPE_TASKS, deleted = true))) {
            val remote = FakeRemote(Notebook(), answer)
            val (thrown, taken) = delete(remote, remote.admit(), remote.send(ConflictException("stale_stoken")))
            assertTrue("$answer: $thrown", thrown is NotTheNotebook)
            assertEquals(emptyList<Notebook>(), taken)
            assertEquals("$answer", 1, remote.log.count { it == "admit" })
            assertEquals("$answer", 1, remote.log.count { it == "deleted" })
        }
        // A key its pin refuses on the fresh fetch.
        val refused = CollectionKeyPinException()
        var admitted = 0
        val remote = FakeRemote(Notebook(), Notebook(deleted = true))
        val (thrown, taken) = delete(remote, { admitted++; if (admitted == 2) throw refused },
            remote.send(ConflictException("stale_stoken")))
        assertSame(refused, thrown)
        assertEquals(emptyList<Notebook>(), taken)
        assertEquals(1, remote.log.count { it == "deleted" })
    }

    @Test fun `only a conflict fetches again, so a taken deletion and any other failure do not`() {
        assertEquals("sent", NotebookDeleteCheck.ifUnchanged(FakeRemote(), UID, { fail("admitted") },
                Checked.Send("s1"), { assertEquals("sent with the token the check read", "s1", it); "sent" }) {
            fail("taken")
            "taken"
        })
        val offline = ConnectionException("offline")
        val remote = FakeRemote()
        try {
            NotebookDeleteCheck.ifUnchanged(remote, UID, { fail("admitted") }, Checked.Send("s1"), { throw offline }) {
                fail("taken")
            }
            fail("the failure was swallowed")
        } catch (e: ConnectionException) {
            assertSame(offline, e)
        }
        assertEquals(emptyList<String>(), remote.log)
    }

    @Test fun `each refusal has its own words`() {
        assertEquals(R.string.notes_notebook_not_deleted_unshown, Refusal.UNSHOWN.text)
        assertEquals(R.string.notes_notebook_not_deleted_changed, Refusal.CHANGED.text)
    }

    private fun code(path: String) = File("src/main/java/io/silentsuite/sync/$path").readText().replace("\r\n", "\n")
        .replace(Regex("(?s)/\\*.*?\\*/"), "").replace(Regex("//[^\n]*"), "")

    @Test fun `the check lists the server from scratch, reads the token first, and decodes each item as the note list`() {
        val check = code("ui/etebase/NotebookDeleteCheck.kt")
        val run = check.substringAfter(
            "fun <C, I> check(remote: Remote<C, I>, notebookUid: String, admit: (C) -> Unit): Checked<C> {", "")
            .substringBefore("\n    }\n")
        val at = listOf("val notebook = fetch(remote, notebookUid, admit)",
            "if (remote.notebookDeleted(notebook)) return Checked.Deleted(notebook)",
            "val stoken = remote.stoken(notebook) ?: throw Refused(Refusal.CHANGED)",
            "requireShown(remote.items(notebook), remote::itemDeleted, remote::shows)",
            "return Checked.Send(stoken)").map { run.indexOf(it) }
        assertTrue("$at", at.first() >= 0 && at.zipWithNext().all { (a, b) -> a < b })
        // The binding reads each answer from the notebook or item the server sent, and lists from scratch with each
        // cursor the server gave, through one item manager.
        val binding = check.substringAfter(
            "class Binding(private val colMgr: CollectionManager) : Remote<Collection, Item> {", "")
            .substringBefore("\n    }\n")
        for (read in listOf("override fun fetch(uid: String): Collection = colMgr.fetch(uid)",
                "override fun uid(notebook: Collection): String = notebook.uid",
                "override fun verifies(notebook: Collection): Boolean = notebook.verify()",
                "override fun type(notebook: Collection): String = notebook.collectionType",
                "override fun stoken(notebook: Collection): String? = notebook.stoken",
                "override fun notebookDeleted(notebook: Collection): Boolean = notebook.isDeleted",
                "            val itemMgr = colMgr.getItemManager(notebook)\n            return { cursor ->\n" +
                    "                val response = itemMgr.list(FetchOptions().stoken(cursor))\n" +
                    "                Page(response.data.toList(), response.stoken, response.isDone)\n",
                "override fun itemDeleted(item: Item): Boolean = item.isDeleted",
                "override fun shows(item: Item): Boolean = NotebookDeleteCheck.shows(item)")) {
            assertTrue(read, binding.contains(read))
        }
        assertEquals("one item manager", 1, check.split("getItemManager(").size - 1)
        // The server, never the local cache, which is only as new as the last Notes run.
        for (cache in listOf("EtebaseLocalCache", "cache.", "cacheLoad", "itemList(", "fetchUpdates")) {
            assertFalse(cache, check.contains(cache))
        }
        // An item shows when its metadata and content decode as the cache's list decodes them, it is a note, and its
        // title reads; only the binding's exception means it cannot be read.
        val shows = check.substringAfter("fun shows(item: Item): Boolean {", "").substringBefore("\n    }\n")
        assertTrue(shows.contains("CachedItem(item, item.meta, item.contentString)"))
        assertTrue(shows.contains("if (!NotesLoader.isMarkdownNote(decoded.meta.itemType)) return false"))
        assertTrue(shows.contains("NotesLoader.titleOf(decoded.item.metaRaw)"))
        assertTrue(shows.contains("} catch (e: EtebaseException) {\n            return false"))
        assertTrue("the cache's list decodes the same way", code("EtebaseLocalCache.kt")
            .contains("decodeEach(items, { it.uid }, { CachedItem(it, it.meta, it.contentString) }, onUndecodable)"))
    }

    @Test fun `the delete checks the notebook before its copy is made, and sends the deletion only while it is unchanged`() {
        val edit = code("ui/etebase/EditCollectionFragment.kt")
        val run = edit.substringAfter("private fun deleteNotebook(identity: CollectionLifecycleIdentity, shown: ", "")
            .substringBefore("\n    }\n")
        val steps = listOf("server = {", "stoppedBefore = NotebookLeaveOrDelete.stopped(applicationContext, identity)",
            "if (holder.account != identity.account) return@remove ServerCall.ACCOUNT_CHANGED",
            "val colMgr = holder.colMgr",
            "val cache = holder.etebaseLocalCache", "val notebookUid = requireNotNull(identity.collectionUid)",
            "val remote = NotebookDeleteCheck.Binding(colMgr)",
            "val admit = { notebook: Collection ->\n" +
                "                                    synchronized(cache) { cache.admitCollections(colMgr, listOf(notebook)) }\n",
            "val checked = NotebookDeleteCheck.check(remote, notebookUid, admit)",
            "var mayBeDeleted = false\n",
            "val send = { stoken: String ->",
            "val col = NotebookDeleteCheck.own(remote, notebookUid, admit,\n" +
                "                                        colMgr.cacheLoad(colMgr.cacheSave(cachedCollection.col)))\n",
            "val meta = col.meta", "col.delete()\n                                    mayBeDeleted = true\n",
            "if (uploadCollection(identity, applicationContext, col, stoken)) ServerCall.TOOK\n" +
                "                                    else ServerCall.ACCOUNT_CHANGED\n",
            "val call = try {\n" +
                "                                    NotebookDeleteCheck.ifUnchanged(remote, notebookUid, admit, checked, send) {\n" +
                "                                        mayBeDeleted = true\n" +
                "                                        if (cacheDeletedNotebook(identity, applicationContext, it)) " +
                "ServerCall.FOUND_DELETED\n" +
                "                                        else ServerCall.ACCOUNT_CHANGED\n" +
                "                                    }\n" +
                "                                } catch (e: Exception) {\n",
            "if (mayBeDeleted) CollectionListRefresh.forgetRecentListing(identity.account.name, identity.creationId)\n" +
                "                                    throw e\n                                }\n",
            "if (call != ServerCall.ACCOUNT_CHANGED) cachedCollection.col.delete()",
            "discard = { NotebookLeaveOrDelete.discard(applicationContext, identity, it) })")
        val at = steps.map { run.indexOf(it) }
        assertTrue("$at", at.first() >= 0 && at.zipWithNext().all { (a, b) -> a < b })
        assertEquals("checked once", 1, run.split("NotebookDeleteCheck.check(").size - 1)
        // A deletion sent without an answer, or a notebook found deleted that the cache could not record, makes the next
        // run list the collections again: set right before the upload and as the found deletion is cached, and read only
        // by the catch that passes every failure of the call on.
        for ((use, times) in listOf("var mayBeDeleted = false\n" to 1, "mayBeDeleted = true\n" to 2, "if (mayBeDeleted) " to 1)) {
            assertEquals(use, times, run.split(use).size - 1)
        }
        assertEquals("set nowhere else", 3, run.split("mayBeDeleted = ").size - 1)
        assertEquals("the delete forgets the listing once", 1, edit.split("forgetRecentListing(").size - 1)
        assertEquals("one admission, for the check, the screen's copy and the fetch after a conflict", 1,
            run.split("admitCollections(").size - 1)
        // Only a deletion found after a conflict discards nothing; the server call ends with no other outcome.
        for (call in listOf("ServerCall.TOOK", "ServerCall.FOUND_DELETED")) {
            assertEquals(call, 1, edit.split(call).size - 1)
        }
        assertTrue(run.contains(
            "val removed = ended is Ended.Removed || ended is Ended.DiscardFailed || ended is Ended.FoundDeleted\n"))
        // A delete that does not end as done starts the Notes run it canceled again, once, as the same kind of run,
        // and only when it canceled one: after the refusal's dialog, after the failure's, and when the screen is gone
        // before either could show. After a failure or with the screen gone, the server may hold the notebook
        // deleted, so that run lists the collections again before it pushes. A delete that ended as done asked for
        // its own sync, so it resumes nothing, also with the screen gone; a forced refresh the canceled run owed joins
        // that sync instead.
        assertTrue(run.contains("cancel = { resume = NotebookLeaveOrDelete.cancel(identity) },\n"))
        assertEquals("set by the cancel alone", 1, run.split("resume = ").size - 1)
        val done = run.indexOf("                    endedAsDone = removed\n")
        assertTrue("$done", done > run.indexOf("val removed = ") && done < run.indexOf("if (removed && "))
        assertEquals("declared not done, then set once, from the outcome",
            listOf("var endedAsDone = false", "endedAsDone = removed"),
            Regex("""(var )?endedAsDone = \w+""").findAll(run).map { it.value }.toList())
        val restart = "if (!endedAsDone) resume?.let {\n" +
            "                    restartNotesRun(applicationContext, identity, it, forceRefresh = "
        val end = "                }\n"
        val cancellation = run.substringAfter("} catch (e: CancellationException) {", "")
            .substringBefore("} catch (e: NotebookDeleteCheck.Refused) {")
        val refusal = run.substringAfter("} catch (e: NotebookDeleteCheck.Refused) {", "")
            .substringBefore("} catch (e: EtebaseException) {")
        val failure = run.substringAfter("} catch (e: EtebaseException) {", "").substringBefore("} finally {")
        for ((block, steps) in listOf(
            cancellation to listOf("R.string.notes_notebook_kept_changed)", "${restart}true)\n$end", "throw e\n"),
            // The refusal asks for the run first, inside the try whose catch says the refusal if the screen is
            // destroyed, then waits for the screen to start to show its dialog.
            refusal to listOf("NotebookLeaveOrDeleteDialogFragment.refused(", "try {\n",
                "if (!endedAsDone) resume?.let {\n" +
                    "                        restartNotesRun(applicationContext, identity, it, forceRefresh = false)\n" +
                    "                    }\n",
                "lifecycle.withStarted {\n", "if (!said) refuse()\n"),
            failure to listOf("NotebookLeaveOrDeleteDialogFragment.failed(", "${restart}true)\n$end"),
        )) {
            val at = steps.map { block.indexOf(it) }
            assertTrue("$at in $block", at.first() >= 0 && at.zipWithNext().all { (a, b) -> a < b })
        }
        assertEquals("three restarts", 3, run.split("restartNotesRun(").size - 1)
        assertEquals("the sync after a removal is the only other request", 1, run.split("requestSync(").size - 1)
        assertTrue(run.contains("requestSync(applicationContext, model.value!!.account,\n" +
            "                            forceCollectionRefresh = resume?.forceRefresh == true, " +
            "userInitiated = false)\n"))
        // The restart is asked on IO, also with the screen gone, for the exact generation under its custody, with the
        // trigger the cancel gave, and forced when the path forces it or the canceled run owed a forced refresh. A run
        // the user started is recorded for that generation as Sync now from the count
        // records it, before the run is asked for; an automatic one is not recorded.
        val helper = edit.substringAfter("private suspend fun restartNotesRun(", "").substringBefore("\n    }\n")
        assertTrue(helper.contains("        resume: NotesSyncPolicy.Resume,\n        forceRefresh: Boolean,\n"))
        val asked = listOf("withContext(NonCancellable + Dispatchers.IO) {",
            "val admission = NativeNotesCustody.acquire(applicationContext, account, identity.creationId)\n" +
                "                ?: return@withContext\n",
            "admission.use {",
            "if (!AccountSettings.notesEnabled(AccountManager.get(applicationContext), account)) return@withContext\n",
            "val manual = resume.trigger == NotesSyncPolicy.Trigger.MANUAL\n",
            "val requestId = if (manual) UUID.randomUUID().toString() else null\n",
            "if (requestId != null) {\n",
            "statusStore.recordRequested(statusStore.identity(account, identity.creationId),\n" +
                "                        setOf(SyncStatusStore.Service.NOTES), requestId, " +
                "System.currentTimeMillis())\n",
            "NotesSyncCoordinator.request(applicationContext, account, identity.creationId, resume.trigger,\n" +
                "                    requestId, forceRefresh = forceRefresh || resume.forceRefresh)\n")
            .map { helper.indexOf(it) }
        assertTrue("$asked", asked.first() >= 0 && asked.zipWithNext().all { (a, b) -> a < b })
        assertEquals("recorded once", 1, helper.split("recordRequested(").size - 1)
        assertEquals("asked by the restart alone", 1, edit.split("NotesSyncCoordinator.request(").size - 1)
        // The cancel reports the slot it removed, read under the coordinator's lock as it removes it, and the glue
        // turns that into what resumes it as the same kind of run, with the forced refresh it owed.
        val cancel = code("notes/NotesSyncCoordinator.kt")
            .substringAfter("fun cancel(identity: ExactAccountIdentity): NotesSyncPolicy.Slot? {", "")
            .substringBefore("\n    }\n")
        assertTrue(cancel, cancel.contains("        synchronized(lock) {\n" +
            "            future = futures.remove(identity)\n            canceled = slots.remove(identity)\n" +
            "            runs.remove(identity)\n        }\n"))
        assertTrue(cancel, cancel.endsWith("        return canceled"))
        assertEquals("read once", 1, cancel.split("slots").size - 1)
        assertTrue(code("ui/etebase/NotebookLeaveOrDelete.kt").contains(
            "fun cancel(identity: CollectionLifecycleIdentity): NotesSyncPolicy.Resume? =\n" +
                "        NotesSyncPolicy.resume(NotesSyncCoordinator.cancel(exact(identity)))\n"))
        // The upload sends the token only when it is given: every other upload is as before.
        val upload = edit.substringAfter("private fun uploadCollection(", "").substringBefore("\n    }\n")
        assertTrue(upload.contains("        stoken: String? = null,\n"))
        assertTrue(upload.contains(
            "if (stoken == null) colMgr.upload(col) else colMgr.upload(col, FetchOptions().stoken(stoken))"))
        assertEquals("only the notebook's delete passes a token", 1, edit.split("col, stoken)").size - 1)
        // A deletion the server holds after a conflict is cached as uploadCollection caches a deletion the server took,
        // under the same account checks and write admission.
        val taken = edit.substringAfter("private fun cacheDeletedNotebook(", "").substringBefore("\n    }\n")
        val cached = listOf("if (!identity.validate(applicationContext)) return false", "val accountHolder = model.value!!",
            "if (identity.account != accountHolder.account) return false",
            "return identity.withWriteAdmission(applicationContext) {",
            "synchronized(etebaseLocalCache) {\n                etebaseLocalCache.collectionSet(colMgr, notebook)\n",
            "true\n        } ?: false").map { taken.indexOf(it) }
        assertTrue("$cached", cached.first() >= 0 && cached.zipWithNext().all { (a, b) -> a < b })
        assertEquals("called from the delete alone", 2, edit.split("cacheDeletedNotebook(").size - 1)
        // A refusal is caught before any other failure, and shown with the same line a failure adds after a
        // confirmation, so it never says nothing was deleted while a discard of the store has stopped. A check of the
        // notebook that fails is an EtebaseException, shown as a failure.
        val refused = run.indexOf("} catch (e: NotebookDeleteCheck.Refused) {")
        assertTrue(refused >= 0 && refused < run.indexOf("} catch (e: EtebaseException) {"))
        // It waits for the screen to start; a screen destroyed first ends the wait, and the refusal is said then,
        // once, through the same call, which shows a message in place of the dialog while the screen is not added.
        assertTrue(run.substring(refused).substringBefore("} catch (e: EtebaseException) {").contains(
            "                val refuse = {\n" +
            "                    NotebookLeaveOrDeleteDialogFragment.refused(this@EditCollectionFragment, applicationContext, identity,\n" +
            "                        Kind.DELETE, e.refusal.text, kept = shown.anything, stopped = stoppedBefore)\n" +
            "                }\n" +
            "                var said = false\n" +
            "                try {\n" +
            "                    if (!endedAsDone) resume?.let {\n" +
            "                        restartNotesRun(applicationContext, identity, it, forceRefresh = false)\n" +
            "                    }\n" +
            "                    lifecycle.withStarted {\n" +
            "                        said = true\n" +
            "                        refuse()\n" +
            "                    }\n" +
            "                } catch (destroyed: CancellationException) {\n" +
            "                    if (!said) refuse()\n" +
            "                    throw destroyed\n" +
            "                }\n"))
        assertEquals("one refusal call", 1, run.split("NotebookLeaveOrDeleteDialogFragment.refused(").size - 1)
        assertTrue(run.substringAfter("} catch (e: EtebaseException) {").contains(
            "NotebookLeaveOrDeleteDialogFragment.failed(this@EditCollectionFragment, applicationContext, identity,\n" +
            "                    Kind.DELETE, e.localizedMessage, kept = shown.anything, stopped = stoppedBefore)"))
        // Leave is unchanged: it never checks a notebook's items.
        assertFalse(code("ui/etebase/CollectionMembersFragment.kt").contains("NotebookDeleteCheck"))
    }

    @Test fun `a listing that started before the last forget is not reused, so the run after a lost delete lists`() {
        assertEquals("no listing", 0L, reusableListing(null, null, 0L))
        assertEquals("no listing after a forget", 0L, reusableListing(null, 0L, 1L))
        assertEquals("a listing and no forget", 1_000L, reusableListing(1_000L, null, 0L))
        assertEquals("one that started before the forget, also if it ended after it", 0L, reusableListing(1_000L, 0L, 1L))
        assertEquals("one that started after the forget", 1_000L, reusableListing(1_000L, 1L, 1L))
        assertEquals("one that started between two forgets", 0L, reusableListing(1_000L, 1L, 2L))
        // Forgets are counted, not timed, so a clock set back between a listing's start and a forget changes nothing.
        assertEquals("one with a later time that started before the forget", 0L, reusableListing(9_000L, 0L, 1L))
        // The refresh reads its last listing through that rule, under the key it writes it with, with the forgets
        // counted before it lists, and writes that count with the listing. The forget counts before it removes the
        // entry, so a listing whose entry is written after the forget is not reused either.
        val refresh = code("syncadapter/CollectionListRefresh.kt")
        assertTrue(refresh.contains("        val fetchKey = listingKey(account.name, creationId)\n"))
        val read = listOf("            val forgetsAtStart = forgets[fetchKey] ?: 0L\n",
            "            val lastCollectionsFetch =\n" +
                "                reusableListing(collectionLastFetchMap[fetchKey], forgetsAtListing[fetchKey], forgetsAtStart)\n",
            "            if (!forceRefresh && !discoveryChanged && abs(now - lastCollectionsFetch) <= CACHE_AGE_MILLIS) {\n",
            "                    collectionLastFetchMap[fetchKey] = now\n" +
                "                    forgetsAtListing[fetchKey] = forgetsAtStart\n").map { refresh.indexOf(it) }
        assertTrue("$read", read.first() >= 0 && read.zipWithNext().all { (a, b) -> a < b })
        for ((use, times) in listOf("forgets[" to 1, "forgetsAtListing[" to 2, "forgetsAtStart" to 3)) {
            assertEquals(use, times, refresh.split(use).size - 1)
        }
        assertEquals("the key is built in one place, for the refresh and the forget", 3, refresh.split("listingKey(").size - 1)
        val forget = refresh.substringAfter("fun forgetRecentListing(accountName: String, creationId: String?) {", "")
            .substringBefore("\n    }\n")
        assertEquals(listOf("val key = listingKey(accountName, creationId)",
            "forgets.merge(key, 1L) { counted, one -> counted + one }", "collectionLastFetchMap.remove(key)"),
            forget.trim().lines().map { it.trim() })
    }

    private companion object {
        const val UID = "notebook-uid"
    }
}
