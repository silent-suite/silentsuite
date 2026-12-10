package io.silentsuite.sync.ui.etebase

import androidx.annotation.StringRes
import androidx.annotation.WorkerThread
import com.etebase.client.Collection
import com.etebase.client.CollectionManager
import com.etebase.client.FetchOptions
import com.etebase.client.Item
import com.etebase.client.exceptions.ConflictException
import com.etebase.client.exceptions.EtebaseException
import io.silentsuite.sync.CachedItem
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.PagedListingGuard
import io.silentsuite.sync.ui.notes.NotesLoader
import java.io.IOException

/**
 * The check a Notes notebook's delete makes on the server right before it sends the deletion: the notebook holds
 * nothing this device cannot show. A delete cannot be undone, so an item the note list leaves out, such as a note
 * whose metadata another app wrote in a shape this client cannot decode, is never deleted with its notebook unseen.
 * The web refuses the same delete.
 *
 * The notebook the server sends is checked, and its key admitted by the key pins, before its items are listed
 * ([fetch]), and the screen's own copy, which the delete re-encrypts, before it is decoded ([own]). The items are
 * listed from the server, not read from the local cache, which is only as new as the last Notes run. The deletion is
 * sent with the notebook's sync token read before the listing ([ifUnchanged]), so the server refuses it when anything
 * in the notebook changed after that read, during the listing included.
 */
internal object NotebookDeleteCheck {
    enum class Refusal(@param:StringRes val text: Int) {
        /** A live item the note list does not show. */
        UNSHOWN(R.string.notes_notebook_not_deleted_unshown),

        /** The notebook changed on the server after its check began, or gave no sync token to send the delete with. */
        CHANGED(R.string.notes_notebook_not_deleted_changed),
    }

    /** Ends the delete before the server has it: nothing was deleted or discarded. */
    class Refused(val refusal: Refusal) : Exception("Notebook delete refused: $refusal")

    /**
     * The server answered the fetch of a notebook with another collection, one that does not verify, or one that is not
     * a Notes notebook ([fetch]). An [EtebaseException], so the delete ends in its failure dialog, like a request that
     * fails.
     */
    class NotTheNotebook :
        EtebaseException("The server answered with another collection, one that does not verify, or one that is not a notebook")

    /**
     * The key pin admission could not read or keep this device's key pins ([cause]). An [EtebaseException] too, so the
     * delete ends in its failure dialog instead of ending the app.
     */
    class PinsUnavailable(cause: IOException) : EtebaseException("The collection key pins could not be read or kept") {
        init {
            initCause(cause)
        }
    }

    /** One page of a listing: its items, the cursor of the next page, and whether the listing is done. */
    class Page<T>(val items: List<T>, val cursor: String?, val done: Boolean)

    /**
     * What [check] found, which only [ifUnchanged] reads: the sync token to send the deletion with, or a notebook the
     * server holds deleted already, so nothing can take one for the other.
     */
    sealed class Checked<out C> {
        /** The notebook is there and shows everything: its deletion is sent with [stoken]. */
        class Send(val stoken: String) : Checked<Nothing>()

        /** The server holds [notebook] deleted already: nothing was listed, and nothing is sent. */
        class Deleted<C>(val notebook: C) : Checked<C>()
    }

    /**
     * What the check reads of the server: a notebook [C] and its items [I]. The binding's collections and items are
     * native, so [Binding] reads them from a [CollectionManager], and the tests give their own.
     */
    interface Remote<C, I> {
        fun fetch(uid: String): C
        fun uid(notebook: C): String
        fun verifies(notebook: C): Boolean
        fun type(notebook: C): String
        fun stoken(notebook: C): String?
        fun notebookDeleted(notebook: C): Boolean

        /** The listing of [notebook]'s items, one page for each cursor. */
        fun items(notebook: C): (cursor: String?) -> Page<I>
        fun itemDeleted(item: I): Boolean

        /** Whether the note list shows [item] ([NotebookDeleteCheck.shows]). */
        fun shows(item: I): Boolean
    }

    /** [Remote] through the binding. */
    class Binding(private val colMgr: CollectionManager) : Remote<Collection, Item> {
        override fun fetch(uid: String): Collection = colMgr.fetch(uid)
        override fun uid(notebook: Collection): String = notebook.uid
        override fun verifies(notebook: Collection): Boolean = notebook.verify()
        override fun type(notebook: Collection): String = notebook.collectionType
        override fun stoken(notebook: Collection): String? = notebook.stoken
        override fun notebookDeleted(notebook: Collection): Boolean = notebook.isDeleted

        override fun items(notebook: Collection): (cursor: String?) -> Page<Item> {
            val itemMgr = colMgr.getItemManager(notebook)
            return { cursor ->
                val response = itemMgr.list(FetchOptions().stoken(cursor))
                Page(response.data.toList(), response.stoken, response.isDone)
            }
        }

        override fun itemDeleted(item: Item): Boolean = item.isDeleted
        override fun shows(item: Item): Boolean = NotebookDeleteCheck.shows(item)
    }

    /**
     * Lists every page from scratch through [list], and throws [Refused] with [Refusal.UNSHOWN] at the first page that
     * holds an item that is not [deleted] and that [shows] says the note list leaves out. The server decides when the
     * listing is done, so it is bounded ([PagedListingGuard]): a page that is not done and gives no cursor, or one it
     * gave before, and [maxPages] pages that are not done, throw
     * [io.silentsuite.sync.syncadapter.PagedListingStalledException] before anything is deleted.
     */
    fun <T> requireShown(
        list: (cursor: String?) -> Page<T>,
        deleted: (T) -> Boolean,
        shows: (T) -> Boolean,
        maxPages: Int = PagedListingGuard.MAX_ITEM_PAGES,
    ) {
        var cursor: String? = null
        val paging = PagedListingGuard("notebook item", cursor, maxPages)
        do {
            val page = list(cursor)
            if (page.items.any { !deleted(it) && !shows(it) }) throw Refused(Refusal.UNSHOWN)
            cursor = page.cursor
            paging.pageApplied(cursor, page.done)
        } while (!page.done)
    }

    /**
     * The notebook [notebookUid], fetched from [remote] and checked in the order the Notes push step checks a notebook
     * it fetches (io.silentsuite.sync.notes.edit.EtebasePushRemote.requireFetchedNotebook): it has to be that notebook
     * ([Remote.uid]), as the server signed it ([Remote.verifies]), and a Notes notebook ([Remote.type]), or
     * [NotTheNotebook] is thrown. Only then does [admit] check its key against the key pins, which every collection
     * read from the server passes ([io.silentsuite.sync.EtebaseLocalCache.admitCollections]) and throws for a key that
     * changed; pins it cannot read or keep throw [PinsUnavailable]. So the signature check, and the type read, which
     * for a collection made before types existed decodes its metadata, use the key the server sent before the pins
     * have checked it. Nothing lists the notebook's items, or decodes them, before the pins have.
     */
    @WorkerThread
    fun <C> fetch(remote: Remote<C, *>, notebookUid: String, admit: (C) -> Unit): C {
        val notebook = remote.fetch(notebookUid)
        if (remote.uid(notebook) != notebookUid || !remote.verifies(notebook) ||
            remote.type(notebook) != Constants.ETEBASE_TYPE_NOTES) {
            throw NotTheNotebook()
        }
        pinsKept { admit(notebook) }
        return notebook
    }

    /**
     * The notebook's sync token, read before its items are listed from the server ([requireShown]); the deletion is
     * sent with it ([ifUnchanged]). The notebook is fetched and checked first ([fetch]). A notebook the server holds
     * deleted already is neither listed nor sent a deletion ([Checked.Deleted]): that deletion may be another device's
     * or member's, so [ifUnchanged] treats it as one found after a conflict. A notebook with no token is refused as
     * changed. A request or a check that fails throws its [EtebaseException], and nothing is deleted.
     */
    @WorkerThread
    fun <C, I> check(remote: Remote<C, I>, notebookUid: String, admit: (C) -> Unit): Checked<C> {
        val notebook = fetch(remote, notebookUid, admit)
        if (remote.notebookDeleted(notebook)) return Checked.Deleted(notebook)
        val stoken = remote.stoken(notebook) ?: throw Refused(Refusal.CHANGED)
        requireShown(remote.items(notebook), remote::itemDeleted, remote::shows)
        return Checked.Send(stoken)
    }

    /**
     * [send], the upload of the notebook's deletion with the sync token [check] gave ([Checked.Send]); for a notebook
     * [check] found deleted already ([Checked.Deleted]), [taken] alone, with nothing sent. The server answers a token
     * that is no longer the notebook's with a conflict. A conflict alone does not show that the deletion was not taken:
     * when the answer to an upload the server took is lost, the HTTP client can send the upload again, and the server
     * answers the repeat with a conflict. So the notebook is fetched once more, with the same checks ([fetch]). When
     * the server holds it deleted, [taken] gives the result. That deletion may be this one or another device's or
     * member's, which cannot be told apart, so the caller counts the delete as done without discarding anything
     * ([NotebookLeaveOrDelete.ServerCall.FOUND_DELETED]). Otherwise the delete ends as [Refusal.CHANGED]: nothing was
     * deleted. A fetch or check that fails throws its own exception, which says nothing about whether the deletion
     * went through.
     *
     * Both [send] and [taken] cache the notebook, and every cache write passes the key pins
     * ([io.silentsuite.sync.EtebaseLocalCache.collectionSet]), which throw an IOException when they cannot be read or
     * kept: that becomes [PinsUnavailable], so it ends in the delete's failure dialog instead of ending the app. The
     * server may have the deletion by then.
     */
    @WorkerThread
    fun <C, R> ifUnchanged(
        remote: Remote<C, *>,
        notebookUid: String,
        admit: (C) -> Unit,
        checked: Checked<C>,
        send: (stoken: String) -> R,
        taken: (C) -> R,
    ): R {
        val stoken = when (checked) {
            is Checked.Deleted -> return pinsKept { taken(checked.notebook) }
            is Checked.Send -> checked.stoken
        }
        try {
            return pinsKept { send(stoken) }
        } catch (e: ConflictException) {
            val now = fetch(remote, notebookUid, admit)
            if (!remote.notebookDeleted(now)) throw Refused(Refusal.CHANGED)
            return pinsKept { taken(now) }
        }
    }

    /**
     * [col], the screen's own copy of the notebook [notebookUid], which the delete re-encrypts and sends: it has to be
     * that notebook, or [NotTheNotebook] is thrown, and its key passes the key pins ([admit]) as the fetched notebook's
     * did ([fetch]), before it is decoded or re-encrypted.
     */
    @WorkerThread
    fun <C> own(remote: Remote<C, *>, notebookUid: String, admit: (C) -> Unit, col: C): C {
        if (remote.uid(col) != notebookUid) throw NotTheNotebook()
        pinsKept { admit(col) }
        return col
    }

    /** [block], with an IOException of the key pins thrown as [PinsUnavailable]. */
    private inline fun <R> pinsKept(block: () -> R): R = try {
        block()
    } catch (e: IOException) {
        throw PinsUnavailable(e)
    }

    /**
     * Whether the note list shows [item] ([NotesLoader.notebook]): its metadata and content decode, as the cache's list
     * decodes them ([io.silentsuite.sync.EtebaseLocalCache.decodableItemList]), it is a Markdown note, and its title
     * reads from its raw metadata. Only an [EtebaseException] means the item cannot be read, as in the list.
     */
    fun shows(item: Item): Boolean {
        try {
            val decoded = CachedItem(item, item.meta, item.contentString)
            if (!NotesLoader.isMarkdownNote(decoded.meta.itemType)) return false
            NotesLoader.titleOf(decoded.item.metaRaw)
        } catch (e: EtebaseException) {
            return false
        }
        return true
    }
}
