package io.silentsuite.sync.ui.etebase

import android.accounts.AccountManager
import android.graphics.drawable.ColorDrawable
import android.os.Bundle
import android.text.TextUtils
import android.text.Editable
import android.text.TextWatcher
import android.view.*
import android.widget.EditText
import android.widget.Toast
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputLayout
import androidx.fragment.app.Fragment
import androidx.fragment.app.activityViewModels
import androidx.fragment.app.viewModels
import androidx.lifecycle.ViewModel
import androidx.fragment.app.commit
import com.etebase.client.Collection
import com.etebase.client.FetchOptions
import com.etebase.client.exceptions.EtebaseException
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.CachedCollection
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.birthdays.BirthdayCollections
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.edit.NoteMetaCodec
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.notes.edit.UnsyncedNotes
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.CollectionListRefresh
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.ProcessIncarnation
import io.silentsuite.sync.ui.etebase.NotebookLeaveOrDelete.ServerCall
import io.silentsuite.sync.ui.etebase.NotebookLeaveOrDeletePolicy.After
import io.silentsuite.sync.ui.etebase.NotebookLeaveOrDeletePolicy.Answer
import io.silentsuite.sync.ui.etebase.NotebookLeaveOrDeletePolicy.Ended
import io.silentsuite.sync.ui.etebase.NotebookLeaveOrDeletePolicy.Kind
import io.silentsuite.sync.ui.etebase.NotebookLeaveOrDeletePolicy.Next
import io.silentsuite.sync.ui.etebase.NotebookLeaveOrDeletePolicy.Start
import io.silentsuite.sync.ui.etebase.NotebookLeaveOrDeletePolicy.Step
import org.apache.commons.lang3.StringUtils
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withStarted
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import yuku.ambilwarna.AmbilWarnaDialog
import java.util.UUID

class EditCollectionFragment : Fragment() {
    private val model: AccountViewModel by activityViewModels()
    private val collectionModel: CollectionViewModel by activityViewModels()
    private val itemsModel: ItemsViewModel by activityViewModels()
    private val loadingModel: LoadingViewModel by activityViewModels()
    private val draft: CollectionDraftViewModel by viewModels()

    private var isCreating: Boolean = false

    private val cachedCollection: CachedCollection
        get() = requireNotNull(collectionModel.value) { "Collection is not loaded" }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val identity = CollectionLifecycleIdentity.from(arguments)
        if (identity == null || !identity.validate(requireContext()) ||
            (identity.collectionUid == null) != requireArguments().getBoolean(ARG_IS_CREATING)) {
            requireActivity().finish()
            return
        }
        isCreating = requireArguments().getBoolean(ARG_IS_CREATING)
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View? {
        val ret = inflater.inflate(R.layout.activity_create_collection, container, false)
        setHasOptionsMenu(true)

        return ret
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        runtimeFixture(requireContext(), requireNotNull(CollectionLifecycleIdentity.from(arguments)))?.let {
            initFixtureUi(view, it)
            return
        }
        collectionModel.observe(viewLifecycleOwner) { collection ->
            val identity = CollectionLifecycleIdentity.from(arguments)
            if (identity == null || identity.account != model.value?.account || identity.collectionType != collection.collectionType ||
                (identity.collectionUid != null && identity.collectionUid != collection.col.uid)) {
                requireActivity().finish()
                return@observe
            }
            updateTitle()
            initUi(view)
            // Save and Delete are hidden for a Birthdays calendar, which is only known once it loads.
            requireActivity().invalidateOptionsMenu()
        }
    }

    private fun initFixtureUi(v: View, fixture: RuntimeCollectionFixture) {
        (activity as? BaseActivity?)?.supportActionBar?.setTitle(if (isCreating) createTitleFor(fixture.type) else R.string.edit_collection)
        val title = v.findViewById<EditText>(R.id.display_name)
        val desc = v.findViewById<EditText>(R.id.description)
        title.isSaveEnabled = false
        desc.isSaveEnabled = false
        draft.initialize(fixture.name, fixture.description, fixture.color)
        title.setText(draft.name)
        desc.setText(draft.description)
        title.addTextChangedListener(DraftWatcher { draft.name = it })
        desc.addTextChangedListener(DraftWatcher { draft.description = it })
        val color = v.findViewById<View>(R.id.color)
        if (fixture.type == Constants.ETEBASE_TYPE_ADDRESS_BOOK) v.findViewById<View>(R.id.color_group).visibility = View.GONE
        else color.setBackgroundColor(draft.color)
    }

    private fun createTitleFor(collectionType: String): Int = when (collectionType) {
        Constants.ETEBASE_TYPE_TASKS -> R.string.create_tasklist
        Constants.ETEBASE_TYPE_ADDRESS_BOOK -> R.string.create_addressbook
        Constants.ETEBASE_TYPE_NOTES -> R.string.create_notebook
        else -> R.string.create_calendar
    }

    fun updateTitle() {
        cachedCollection.let {
            val titleId = if (isCreating) createTitleFor(cachedCollection.collectionType) else R.string.edit_collection
            (activity as? BaseActivity?)?.supportActionBar?.setTitle(titleId)
        }
    }

    private fun initUi(v: View) {
        val title = v.findViewById<EditText>(R.id.display_name)
        val titleLayout = v.findViewById<TextInputLayout>(R.id.display_name_layout)
        val desc = v.findViewById<EditText>(R.id.description)
        title.isSaveEnabled = false
        desc.isSaveEnabled = false

        val meta = cachedCollection.meta
        draft.initialize(meta.name.orEmpty(), meta.description, LocalCalendar.parseColorOrNull(meta.color) ?: LocalCalendar.defaultColor)
        title.setText(draft.name)
        desc.setText(draft.description)
        title.addTextChangedListener(DraftWatcher { draft.name = it })
        desc.addTextChangedListener(DraftWatcher { draft.description = it })

        val colorSquare = v.findViewById<View>(R.id.color)
        when (cachedCollection.collectionType) {
            Constants.ETEBASE_TYPE_CALENDAR -> {
                titleLayout.placeholderText = getString(R.string.create_calendar_display_name_hint)

                val color = draft.color
                colorSquare.setBackgroundColor(color)
                colorSquare.setOnClickListener {
                    AmbilWarnaDialog(context, (colorSquare.background as ColorDrawable).color, true, object : AmbilWarnaDialog.OnAmbilWarnaListener {
                        override fun onCancel(dialog: AmbilWarnaDialog) {}

                        override fun onOk(dialog: AmbilWarnaDialog, color: Int) {
                            colorSquare.setBackgroundColor(color)
                            draft.color = color
                        }
                    }).show()
                }
            }
            Constants.ETEBASE_TYPE_TASKS -> {
                titleLayout.placeholderText = getString(R.string.create_tasklist_display_name_hint)

                val color = draft.color
                colorSquare.setBackgroundColor(color)
                colorSquare.setOnClickListener {
                    AmbilWarnaDialog(context, (colorSquare.background as ColorDrawable).color, true, object : AmbilWarnaDialog.OnAmbilWarnaListener {
                        override fun onCancel(dialog: AmbilWarnaDialog) {}

                        override fun onOk(dialog: AmbilWarnaDialog, color: Int) {
                            colorSquare.setBackgroundColor(color)
                            draft.color = color
                        }
                    }).show()
                }
            }
            Constants.ETEBASE_TYPE_ADDRESS_BOOK -> {
                titleLayout.placeholderText = getString(R.string.create_addressbook_display_name_hint)

                val colorGroup = v.findViewById<View>(R.id.color_group)
                colorGroup.visibility = View.GONE
            }
            Constants.ETEBASE_TYPE_NOTES -> {
                titleLayout.placeholderText = getString(R.string.create_notebook_display_name_hint)

                val color = draft.color
                colorSquare.setBackgroundColor(color)
                colorSquare.setOnClickListener {
                    AmbilWarnaDialog(context, (colorSquare.background as ColorDrawable).color, true, object : AmbilWarnaDialog.OnAmbilWarnaListener {
                        override fun onCancel(dialog: AmbilWarnaDialog) {}

                        override fun onOk(dialog: AmbilWarnaDialog, color: Int) {
                            colorSquare.setBackgroundColor(color)
                            draft.color = color
                        }
                    }).show()
                }
            }
        }
    }

    override fun onCreateOptionsMenu(menu: Menu, inflater: MenuInflater) {
        super.onCreateOptionsMenu(menu, inflater)
        inflater.inflate(R.menu.fragment_edit_collection, menu)
        if (isCreating) {
            menu.findItem(R.id.on_delete).setVisible(false)
            menu.findItem(R.id.on_save).setTitle(R.string.create_collection_submit)
        }
    }

    override fun onPrepareOptionsMenu(menu: Menu) {
        super.onPrepareOptionsMenu(menu)
        if (!editsBirthdaysCalendar()) return
        menu.findItem(R.id.on_delete)?.isVisible = false
        menu.findItem(R.id.on_save)?.isVisible = false
    }

    /**
     * Whether this screen edits a calendar that is not known to be ordinary: a Birthdays calendar (active or
     * retired), one whose content cannot be read, or one not loaded yet. Such a calendar is never edited or
     * deleted here, also on a screen Android restored.
     */
    private fun editsBirthdaysCalendar(): Boolean {
        if (isCreating) return false
        val identity = CollectionLifecycleIdentity.from(arguments) ?: return false
        if (identity.collectionType != Constants.ETEBASE_TYPE_CALENDAR || runtimeFixture(requireContext(), identity) != null)
            return false
        val loaded = collectionModel.value ?: return true
        return !BirthdayCollections.allowsCollectionActions(loaded.col)
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        when (item.itemId) {
            R.id.on_delete -> {
                deleteColection()
            }
            R.id.on_save -> {
                saveCollection()
            }
        }
        return super.onOptionsItemSelected(item)
    }

    private fun deleteColection() {
        val identity = CollectionLifecycleIdentity.from(arguments)
        if (identity != null && identity.collectionType == Constants.ETEBASE_TYPE_NOTES) {
            askBeforeNotebookDelete(identity)
            return
        }
        // A Birthdays calendar is never deleted here (the Notes branch above is for notebooks only).
        if (editsBirthdaysCalendar()) return
        val meta = cachedCollection.meta
        val name = meta.name

        MaterialAlertDialogBuilder(requireContext())
                .setTitle(R.string.delete_collection_confirm_title)
                .setMessage(getString(R.string.delete_collection_confirm_warning, name))
                .setPositiveButton(android.R.string.yes) { dialog, _ ->
                    doDeleteCollection()
                    dialog.dismiss()
                }
                .setNegativeButton(android.R.string.no) { _, _ -> }
                .show()
    }

    private fun doDeleteCollection() {
        val identity = requireNotNull(CollectionLifecycleIdentity.from(arguments))
        if (!identity.validate(requireContext())) {
            requireActivity().finish()
            return
        }
        if (loadingModel.isLoading) return
        if (editsBirthdaysCalendar()) return
        loadingModel.setLoading(true)
        val applicationContext = requireContext().applicationContext
        lifecycleScope.launch {
            try {
                val deleted = withContext(Dispatchers.IO) {
                    if (!identity.validate(applicationContext)) return@withContext false
                    // Delete a copy, so a delete that fails leaves the screen's collection as it was for a Save.
                    val onScreen = cachedCollection.col
                    // A Birthdays calendar is never deleted here.
                    if (cachedCollection.collectionType == Constants.ETEBASE_TYPE_CALENDAR &&
                        !BirthdayCollections.allowsCollectionActions(onScreen)) return@withContext false
                    val colMgr = model.value!!.colMgr
                    val col = colMgr.cacheLoad(colMgr.cacheSave(onScreen))
                    val meta = col.meta
                    meta.mtime = System.currentTimeMillis()
                    col.meta = meta
                    col.delete()
                    if (!uploadCollection(identity, applicationContext, col)) return@withContext false
                    // The server has the delete. A screen that outlives this call (after a rotation) keeps
                    // onScreen, so it is marked deleted too and a Save there cannot bring the collection back.
                    onScreen.delete()
                    if (!identity.validate(applicationContext)) return@withContext false
                    requestSync(applicationContext, model.value!!.account, userInitiated = false)
                    true
                }
                if (!deleted) {
                    activity?.finish()
                    return@launch
                }
                activity?.finish()
            } catch (e: EtebaseException) {
                Logger.log.warning("Collection edit failed: ${e.javaClass.name}")
                context?.let { context ->
                    MaterialAlertDialogBuilder(context)
                            .setIcon(R.drawable.ic_info_dark)
                            .setTitle(R.string.exception)
                            .setMessage(e.localizedMessage)
                            .setPositiveButton(android.R.string.yes) { _, _ -> }.show()
                }
            } finally {
                loadingModel.setLoading(false)
            }
        }
    }

    // ---- the delete of a Notes notebook, which counts its unsynced Notes changes first ----

    /**
     * Delete for a Notes notebook. Its unsynced Notes changes are counted on IO first, under the loading guard, which
     * is released before a dialog shows. With none, today's question is asked; otherwise their count, with Sync now
     * or Cancel, and then the separate confirmation ([NotebookLeaveOrDeletePolicy]). Other types never come here.
     */
    private fun askBeforeNotebookDelete(identity: CollectionLifecycleIdentity) {
        if (!identity.validate(requireContext())) {
            requireActivity().finish()
            return
        }
        if (loadingModel.isLoading || !notebookLoaded(identity)) return
        loadingModel.setLoading(true)
        val applicationContext = requireContext().applicationContext
        lifecycleScope.launch {
            val now = try {
                withContext(Dispatchers.IO) { NotebookLeaveOrDelete.count(applicationContext, identity) }
            } finally {
                loadingModel.setLoading(false)
            }
            if (!isAdded) return@launch
            when (val start = NotebookLeaveOrDeletePolicy.start(now)) {
                Start.Plain -> showNotebookStep(identity, Step.PLAIN, UnsyncedNotes.NOTHING)
                is Start.ShowCount -> showNotebookStep(identity, Step.COUNT, start.shown)
            }
        }
    }

    /** Whether this screen's account and collection are loaded, and are the ones [identity] names. */
    private fun notebookLoaded(identity: CollectionLifecycleIdentity): Boolean {
        val collection = collectionModel.value ?: return false
        return identity.account == model.value?.account && identity.collectionType == collection.collectionType &&
            identity.collectionUid == collection.col.uid
    }

    private fun showNotebookStep(
        identity: CollectionLifecycleIdentity,
        step: Step,
        shown: UnsyncedNotes,
        failure: String? = null,
        kept: Boolean = false,
    ) = NotebookLeaveOrDeleteDialogFragment.show(this, identity, Kind.DELETE, step, shown, failure, kept)

    /**
     * Every answer of the notebook dialogs arrives here, and one for another notebook does nothing. The one more
     * question needs only the notebook; any other answer is taken only while this screen's account and collection are
     * loaded and are the ones the dialog was shown for, which after a restart they may not be yet: otherwise it is
     * dropped, and the user taps again. [shownIn] is the token of the app process that made the dialog
     * ([ProcessIncarnation]): an answer from a dialog that Android restored in a new process, or from one with no
     * token, counts the notebook again and asks again, and never syncs, confirms, goes on or discards.
     */
    internal fun onNotebookAnswer(
        identity: CollectionLifecycleIdentity,
        step: Step,
        answer: Answer,
        shown: UnsyncedNotes,
        shownIn: String?,
    ) {
        if (identity != CollectionLifecycleIdentity.from(arguments)) return
        // A dialog made in another app process, as one Android restores after the process ended, or one with no
        // token: whatever its answer, the notebook is counted again and asked again.
        val fromThisProcess = ProcessIncarnation.isCurrent(shownIn)
        if (step == Step.AGAIN) {
            answerAgain(identity, answer, shown, fromThisProcess)
            return
        }
        if (!identity.validate(requireContext())) {
            requireActivity().finish()
            return
        }
        if (!notebookLoaded(identity)) return
        when (val next = NotebookLeaveOrDeletePolicy.answered(answer, shown, fromThisProcess)) {
            Next.SyncNotes -> syncNotebookNow(identity)
            is Next.ShowDiscard -> showNotebookStep(identity, Step.DISCARD, next.shown)
            is Next.Proceed -> deleteNotebook(identity, next.shown)
            Next.Close -> activity?.finish()
            // Counted again on IO, and today's question or the count shown again, in a dialog made in this process.
            Next.CountAgain -> askBeforeNotebookDelete(identity)
        }
    }

    /**
     * The delete of a Notes notebook once [shown] was confirmed, or today's question answered with nothing unsynced,
     * on IO in the order of [NotebookLeaveOrDelete.remove]. The server call deletes a copy of the collection, so a call
     * that fails leaves this screen's collection as it was, and a Save cannot delete it without a count. Once the call
     * went through, the screen's own collection is marked deleted as well, so a Save cannot bring the notebook back.
     * The discard comes after that, and before the Notes run that requestSync starts. A delete that found the notebook
     * deleted already ([NotebookLeaveOrDelete.ServerCall.FOUND_DELETED]) discards nothing, and that run holds the text.
     * The result is posted from inside the IO block, so it can show after the screen is gone too.
     */
    private fun deleteNotebook(identity: CollectionLifecycleIdentity, shown: UnsyncedNotes) {
        if (!identity.validate(requireContext())) {
            requireActivity().finish()
            return
        }
        if (loadingModel.isLoading) return
        loadingModel.setLoading(true)
        val applicationContext = requireContext().applicationContext
        var askAgain: UnsyncedNotes? = null
        // Read on IO right before the server call: while a clear or a discard of the store has stopped in this
        // process, a failure of the call does not say that nothing was deleted.
        var stoppedBefore = false
        // What asks again for the Notes run this delete canceled, if it canceled one: a delete that does not end as
        // done starts that run again, as the same kind of run, and a forced refresh it owed is kept either way.
        var resume: NotesSyncPolicy.Resume? = null
        // Set once the delete ended as done: it then asks for its own sync below, and resumes nothing.
        var endedAsDone = false
        lifecycleScope.launch {
            try {
                val after = withContext(Dispatchers.IO) {
                    val ended = identity.withWriteAdmission(applicationContext) {
                        NotebookLeaveOrDelete.remove(shown,
                            validate = { identity.canWrite(applicationContext) },
                            count = { NotebookLeaveOrDelete.count(applicationContext, identity) },
                            running = { NotebookLeaveOrDelete.running(identity) },
                            cancel = { resume = NotebookLeaveOrDelete.cancel(identity) },
                            server = {
                                stoppedBefore = NotebookLeaveOrDelete.stopped(applicationContext, identity)
                                val holder = model.value!!
                                // The account check uploadCollection makes, before the check below sends any request.
                                if (holder.account != identity.account) return@remove ServerCall.ACCOUNT_CHANGED
                                val colMgr = holder.colMgr
                                val cache = holder.etebaseLocalCache
                                val notebookUid = requireNotNull(identity.collectionUid)
                                val remote = NotebookDeleteCheck.Binding(colMgr)
                                // Every collection read from the server passes its key pin before its key is used, as
                                // on Save.
                                val admit = { notebook: Collection ->
                                    synchronized(cache) { cache.admitCollections(colMgr, listOf(notebook)) }
                                }
                                // The server's listing of the notebook first: one holding an item this device cannot
                                // show is refused, and the deletion is sent only while the notebook is unchanged.
                                val checked = NotebookDeleteCheck.check(remote, notebookUid, admit)
                                // Set once the server may hold the notebook deleted: right before the deletion is
                                // sent, and once a fetch finds it deleted already.
                                var mayBeDeleted = false
                                val send = { stoken: String ->
                                    // The screen's own copy is re-encrypted below: it has to be this notebook, and
                                    // passes its key pin as the fetched one did, before it is decoded.
                                    val col = NotebookDeleteCheck.own(remote, notebookUid, admit,
                                        colMgr.cacheLoad(colMgr.cacheSave(cachedCollection.col)))
                                    val meta = col.meta
                                    meta.mtime = System.currentTimeMillis()
                                    col.meta = meta
                                    col.delete()
                                    mayBeDeleted = true
                                    if (uploadCollection(identity, applicationContext, col, stoken)) ServerCall.TOOK
                                    else ServerCall.ACCOUNT_CHANGED
                                }
                                // A notebook the server holds deleted already, or one a conflict's fresh fetch finds
                                // deleted, counts as done, but that deletion may not be this one, so it discards
                                // nothing (FOUND_DELETED).
                                val call = try {
                                    NotebookDeleteCheck.ifUnchanged(remote, notebookUid, admit, checked, send) {
                                        mayBeDeleted = true
                                        if (cacheDeletedNotebook(identity, applicationContext, it)) ServerCall.FOUND_DELETED
                                        else ServerCall.ACCOUNT_CHANGED
                                    }
                                } catch (e: Exception) {
                                    // Once the deletion was sent, a failure does not say the server did not take it,
                                    // and once a fetch found the notebook deleted, a failure may be the cache's: either
                                    // way the cache may still hold the notebook live. The next run lists the
                                    // collections again, rather than reuse a listing from before, so its push step
                                    // reads the notebook as the server holds it. A refusal after a conflict costs one
                                    // listing more.
                                    if (mayBeDeleted) CollectionListRefresh.forgetRecentListing(identity.account.name, identity.creationId)
                                    throw e
                                }
                                // Once the server holds the notebook deleted, the screen's own collection is marked
                                // deleted too, and never uploaded: a screen this block outlives, after a rotation or
                                // Back, keeps it deleted on a Save.
                                if (call != ServerCall.ACCOUNT_CHANGED) cachedCollection.col.delete()
                                call
                            },
                            discard = { NotebookLeaveOrDelete.discard(applicationContext, identity, it) })
                    } ?: Ended.AccountChanged
                    // As before, once the server call went through. After a delete that found the notebook deleted,
                    // this run is where the push step holds the text that was kept.
                    val removed = ended is Ended.Removed || ended is Ended.DiscardFailed || ended is Ended.FoundDeleted
                    endedAsDone = removed
                    if (removed && identity.validate(applicationContext)) {
                        // A forced refresh the canceled run owed joins this sync, which asks for a Notes run too.
                        requestSync(applicationContext, model.value!!.account,
                            forceCollectionRefresh = resume?.forceRefresh == true, userInitiated = false)
                    }
                    NotebookLeaveOrDeletePolicy.after(ended, askedAgain = false).also {
                        if (it is After.Say) NotebookLeaveOrDelete.postResult(applicationContext, it.text)
                        if (it is After.AskAgainAfter) askAgain = it.now
                    }
                }
                when (after) {
                    is After.ShowCount -> showNotebookStep(identity, Step.COUNT, after.now)
                    is After.AskAgainAfter -> if (!showNotebookStep(identity, Step.AGAIN, after.now)) {
                        NotebookLeaveOrDelete.postResult(applicationContext, R.string.notes_notebook_kept_changed)
                        activity?.finish()
                    }
                    After.Quiet, is After.Say -> activity?.finish()
                }
            } catch (e: CancellationException) {
                // The block ran to its end and this screen is gone, though after a rotation the activity shows a new
                // one, so the one more question cannot be asked.
                if (askAgain != null) {
                    NotebookLeaveOrDelete.postResult(applicationContext, R.string.notes_notebook_kept_changed)
                }
                // Unless the delete ended as done, how it ended is not known here, so the server may hold the notebook
                // deleted.
                if (!endedAsDone) resume?.let {
                    restartNotesRun(applicationContext, identity, it, forceRefresh = true)
                }
                throw e
            } catch (e: NotebookDeleteCheck.Refused) {
                // Refused before the server had the deletion: nothing was deleted or discarded, and the screen stays.
                Logger.log.info("Notebook delete refused: ${e.refusal}")
                // The server did not take the deletion, so the run needs no new listing of the collections. It is asked
                // first, as the dialog below can wait for good, and inside the try: once the screen is destroyed, the
                // return from that request already ends with this coroutine's cancellation, after the run was asked for.
                // A refusal that comes after the app was left waits for this screen to show again, so its dialog says
                // why in full: a message in its place shows two lines at most from Android 12 on. A screen destroyed
                // first, after Back or a rotation, ends the wait, and the message stands in for the dialog then.
                val refuse = {
                    NotebookLeaveOrDeleteDialogFragment.refused(this@EditCollectionFragment, applicationContext, identity,
                        Kind.DELETE, e.refusal.text, kept = shown.anything, stopped = stoppedBefore)
                }
                var said = false
                try {
                    if (!endedAsDone) resume?.let {
                        restartNotesRun(applicationContext, identity, it, forceRefresh = false)
                    }
                    lifecycle.withStarted {
                        said = true
                        refuse()
                    }
                } catch (destroyed: CancellationException) {
                    if (!said) refuse()
                    throw destroyed
                }
            } catch (e: EtebaseException) {
                Logger.log.warning("Notebook delete failed: ${e.javaClass.name}")
                NotebookLeaveOrDeleteDialogFragment.failed(this@EditCollectionFragment, applicationContext, identity,
                    Kind.DELETE, e.localizedMessage, kept = shown.anything, stopped = stoppedBefore)
                // The server may hold the notebook deleted by now, also when the cache could not record that.
                if (!endedAsDone) resume?.let {
                    restartNotesRun(applicationContext, identity, it, forceRefresh = true)
                }
            } finally {
                loadingModel.setLoading(false)
            }
        }
    }

    /**
     * Asks again, once, for the Notes run a delete canceled ([NotebookLeaveOrDelete.cancel]) when the delete did not
     * end as done, so the text the user kept syncs as before, with the trigger in [resume] that keeps that run's kind
     * ([io.silentsuite.sync.notes.NotesSyncPolicy.resume]). It is asked on IO, also when the screen is gone
     * by now, and for this exact generation under its custody, so once that generation is gone or Notes is off for
     * it, nothing is recorded or asked. A run the user started is recorded as Sync now from the count records it
     * ([NotebookLeaveOrDelete.syncNotesNow]); an automatic one is not, as no automatic trigger records one. With
     * [forceRefresh] the run lists the collections again before its push step, also inside the window
     * in which a listing a moment ago would be reused ([io.silentsuite.sync.syncadapter.CollectionListRefresh]):
     * the server may hold the notebook deleted while the cache could not record it, and the push step holds the
     * kept text, instead of sending it into the deleted notebook, only for a notebook the cache holds deleted. The
     * run is forced as well when [resume] carries a forced refresh the canceled run owed.
     */
    private suspend fun restartNotesRun(
        applicationContext: android.content.Context,
        identity: CollectionLifecycleIdentity,
        resume: NotesSyncPolicy.Resume,
        forceRefresh: Boolean,
    ) {
        withContext(NonCancellable + Dispatchers.IO) {
            val account = identity.account
            val admission = NativeNotesCustody.acquire(applicationContext, account, identity.creationId)
                ?: return@withContext
            admission.use {
                if (!AccountSettings.notesEnabled(AccountManager.get(applicationContext), account)) return@withContext
                // A run the user started is recorded for the exact generation, the one the run reports under.
                val manual = resume.trigger == NotesSyncPolicy.Trigger.MANUAL
                val requestId = if (manual) UUID.randomUUID().toString() else null
                if (requestId != null) {
                    val statusStore = SyncStatusStore(applicationContext)
                    statusStore.recordRequested(statusStore.identity(account, identity.creationId),
                        setOf(SyncStatusStore.Service.NOTES), requestId, System.currentTimeMillis())
                }
                NotesSyncCoordinator.request(applicationContext, account, identity.creationId, resume.trigger,
                    requestId, forceRefresh = forceRefresh || resume.forceRefresh)
            }
        }
    }

    /**
     * Caches [notebook], which the server holds deleted, found so by the check or after the server answered the
     * deletion with a conflict ([NotebookDeleteCheck.ifUnchanged]), as [uploadCollection] caches a deletion the
     * server took: only while the screen's account is still there, under the same write admission. False is an
     * account that changed.
     */
    private fun cacheDeletedNotebook(
        identity: CollectionLifecycleIdentity,
        applicationContext: android.content.Context,
        notebook: Collection,
    ): Boolean {
        if (!identity.validate(applicationContext)) return false
        val accountHolder = model.value!!
        if (identity.account != accountHolder.account) return false
        val etebaseLocalCache = accountHolder.etebaseLocalCache
        val colMgr = accountHolder.colMgr
        return identity.withWriteAdmission(applicationContext) {
            synchronized(etebaseLocalCache) {
                etebaseLocalCache.collectionSet(colMgr, notebook)
            }
            true
        } ?: false
    }

    /**
     * The answer to the one more question, after the delete went through: either button closes the screen. One from a
     * dialog made in another app process discards nothing, and the notebook is counted again ([askAgainOnceMore]).
     */
    private fun answerAgain(
        identity: CollectionLifecycleIdentity,
        answer: Answer,
        now: UnsyncedNotes,
        fromThisProcess: Boolean,
    ) {
        val next = NotebookLeaveOrDeletePolicy.answered(answer, now, fromThisProcess)
        if (next == Next.CountAgain) {
            askAgainOnceMore(identity)
            return
        }
        if (next !is Next.Proceed) {
            activity?.finish()
            return
        }
        loadingModel.setLoading(true)
        val applicationContext = requireContext().applicationContext
        lifecycleScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val ended = identity.withWriteAdmission(applicationContext) {
                        NotebookLeaveOrDelete.again(now, validate = { identity.canWrite(applicationContext) },
                            discard = { NotebookLeaveOrDelete.discard(applicationContext, identity, it) })
                    } ?: Ended.AccountChanged
                    val after = NotebookLeaveOrDeletePolicy.after(ended, askedAgain = true)
                    if (after is After.Say) NotebookLeaveOrDelete.postResult(applicationContext, after.text)
                }
            } finally {
                loadingModel.setLoading(false)
                activity?.finish()
            }
        }
    }

    /**
     * The one more question answered in a dialog made in another app process, after the delete went through: nothing is
     * discarded. The notebook is counted again on IO, and the question is asked again for what it holds now, in a
     * dialog made in this process, while the store lists. Otherwise the screen closes, and says that nothing was
     * deleted when anything is there.
     */
    private fun askAgainOnceMore(identity: CollectionLifecycleIdentity) {
        if (!identity.validate(requireContext())) {
            requireActivity().finish()
            return
        }
        if (loadingModel.isLoading) return
        loadingModel.setLoading(true)
        val applicationContext = requireContext().applicationContext
        lifecycleScope.launch {
            val now = try {
                withContext(Dispatchers.IO) { NotebookLeaveOrDelete.count(applicationContext, identity) }
            } finally {
                loadingModel.setLoading(false)
            }
            if (now.anything && now.listed && showNotebookStep(identity, Step.AGAIN, now)) return@launch
            if (now.anything) {
                NotebookLeaveOrDelete.postResult(applicationContext, R.string.notes_notebook_nothing_deleted)
            }
            activity?.finish()
        }
    }

    private fun syncNotebookNow(identity: CollectionLifecycleIdentity) {
        when (NotebookLeaveOrDelete.syncNotesNow(requireContext(), identity)) {
            NotebookLeaveOrDelete.SyncAsked.ASKED ->
                Toast.makeText(requireContext(), R.string.notes_notebook_sync_asked, Toast.LENGTH_LONG).show()
            NotebookLeaveOrDelete.SyncAsked.NOTES_OFF ->
                Toast.makeText(requireContext(), R.string.notes_sync_now_notes_off, Toast.LENGTH_LONG).show()
            NotebookLeaveOrDelete.SyncAsked.NOT_ASKED -> Unit
        }
    }

    private fun saveCollection() {
        val identity = requireNotNull(CollectionLifecycleIdentity.from(arguments))
        if (!identity.validate(requireContext())) {
            requireActivity().finish()
            return
        }
        if (loadingModel.isLoading) return
        if (runtimeFixture(requireContext(), identity) != null) {
            saveFixtureCollection(identity)
            return
        }
        if (editsBirthdaysCalendar()) return

        val view = requireView()
        val name = view.findViewById<EditText>(R.id.display_name).text.toString()
        if (TextUtils.isEmpty(name)) {
            view.findViewById<EditText>(R.id.display_name).error = getString(R.string.create_collection_display_name_required)
            return
        }
        val description = StringUtils.trimToNull(view.findViewById<EditText>(R.id.description).text.toString())
        val color = when (cachedCollection.collectionType) {
            Constants.ETEBASE_TYPE_CALENDAR, Constants.ETEBASE_TYPE_TASKS, Constants.ETEBASE_TYPE_NOTES -> {
                val colorView = view.findViewById<View>(R.id.color)
                val colorInt = (colorView.background as ColorDrawable).color
                String.format("#%06X", 0xFFFFFF and colorInt)
            }
            Constants.ETEBASE_TYPE_ADDRESS_BOOK -> null // Preserve any color written by another client.
            else -> null
        }
        val mtime = System.currentTimeMillis()

        loadingModel.setLoading(true)
        val applicationContext = requireContext().applicationContext
        var refused = false
        lifecycleScope.launch {
            try {
                val colUid = withContext(Dispatchers.IO) {
                    if (!identity.validate(applicationContext)) return@withContext null
                    val colMgr = model.value!!.colMgr
                    // Work on a copy: a refused merge or failed upload must not leave the screen's cached
                    // collection mutated, or let a later Save upload a partially changed object.
                    val onScreen = cachedCollection.col
                    // Fetch the latest shared revision before merging, so a stale cache cannot overwrite
                    // metadata another client added since the last sync.
                    val col = if (isCreating) {
                        colMgr.cacheLoad(colMgr.cacheSave(onScreen))
                    } else {
                        colMgr.fetch(onScreen.uid)
                    }
                    if (col.uid != onScreen.uid || col.collectionType != cachedCollection.collectionType) {
                        throw CollectionMetadataWriteException("The server returned a different collection. Refresh and try again.")
                    }
                    // Its metadata is encrypted under this key below, so the key must pass its pin first.
                    val cache = model.value!!.etebaseLocalCache
                    synchronized(cache) { cache.admitCollections(colMgr, listOf(col)) }
                    // The server's current content decides: a calendar that is a Birthdays calendar there is never
                    // changed here, also from a screen Android restored with an older copy.
                    if (!isCreating && col.collectionType == Constants.ETEBASE_TYPE_CALENDAR &&
                        !BirthdayCollections.allowsCollectionActions(col)) {
                        refused = true
                        return@withContext null
                    }
                    when (val merged = NoteMetaCodec.mergeCollection(col.getMetaRaw(), name, description, mtime, color)) {
                        is NoteMetaCodec.Merge.Merged -> {
                            col.setMetaRaw(merged.bytes)
                            if (!col.getMetaRaw().contentEquals(merged.bytes)) {
                                throw CollectionMetadataWriteException("Raw collection metadata did not read back byte-for-byte; nothing was uploaded.")
                            }
                            val readBack = col.meta
                            if (readBack.name != merged.name || readBack.description != description ||
                                readBack.mtime != mtime || (color != null && readBack.color != color)) {
                                throw CollectionMetadataWriteException("Collection metadata did not read back as written; nothing was uploaded.")
                            }
                        }
                        is NoteMetaCodec.Merge.Refused -> throw CollectionMetadataWriteException(
                            "Collection metadata contains an ambiguous '${merged.key}' field (${merged.why}). Nothing was uploaded; refresh the collection before trying again."
                        )
                        is NoteMetaCodec.Merge.NotAMap -> throw CollectionMetadataWriteException(
                            "Collection metadata is not a valid single MessagePack map (${merged.reason}). Nothing was uploaded."
                        )
                    }
                    if (!uploadCollection(identity, applicationContext, col)) return@withContext null
                    if (!identity.validate(applicationContext)) return@withContext null
                    requestSync(applicationContext, model.value!!.account, userInitiated = false)
                    col.uid
                }
                if (colUid == null) {
                    if (!refused) activity?.finish()
                    return@launch
                }
                // This ViewModel is already initialized for the same UID, so loadCollection() is a no-op.
                // Read the just-uploaded cache entry and publish it explicitly; otherwise the next Edit
                // screen reuses the pre-save CachedCollection and shows stale metadata (including the old name).
                val refreshedCollection = withContext(Dispatchers.IO) {
                    val holder = model.value ?: return@withContext null
                    if (holder.account != identity.account) return@withContext null
                    synchronized(holder.etebaseLocalCache) {
                        holder.etebaseLocalCache.collectionGet(holder.colMgr, colUid)
                    }
                } ?: throw CollectionMetadataWriteException("The saved collection could not be reloaded from the local cache.")
                collectionModel.setCollection(refreshedCollection)
                if (isCreating) {
                    // Load the items since we just created it
                    itemsModel.loadItems(applicationContext, identity.account, identity.creationId, colUid, model.value!!, cachedCollection)
                    val nextIdentity = CollectionLifecycleIdentity.existing(
                        model.value!!.account,
                        identity.creationId,
                        colUid,
                        cachedCollection.collectionType
                    )
                    navigateWhenStarted {
                        parentFragmentManager.commit {
                            replace(R.id.fragment_container, ViewCollectionFragment.newInstance(nextIdentity))
                        }
                    }
                } else {
                    navigateWhenStarted { parentFragmentManager.popBackStack() }
                }
            } catch (e: EtebaseException) {
                Logger.log.warning("Collection edit failed: ${e.javaClass.name}")
                showCollectionSaveError(e.localizedMessage ?: "The collection could not be saved.")
            } catch (e: CollectionMetadataWriteException) {
                Logger.log.warning("Collection metadata save refused: ${e.message}")
                showCollectionSaveError(e.message ?: "Collection metadata could not be saved safely.")
            } finally {
                loadingModel.setLoading(false)
            }
        }
    }

    /**
     * Runs [navigate] while this screen is started. A Save that the server answers after the app was left resumes here
     * with the fragment manager's state saved, where a pop or a replace throws and ends the app after the server took
     * the Save. The navigation then waits for the screen to be shown again, so the user ends on the screen the Save was
     * meant to reach. Starting clears the saved state before the fragments start (the minimum SDK stops before it
     * saves), so the block runs with the state not saved. If the screen is destroyed first the wait is canceled with the
     * coroutine, as it was before.
     */
    private suspend fun navigateWhenStarted(navigate: () -> Unit) {
        lifecycle.withStarted(navigate)
    }

    private fun showCollectionSaveError(message: String) {
        val current = context ?: return
        MaterialAlertDialogBuilder(current)
            .setIcon(R.drawable.ic_info_dark)
            .setTitle(R.string.exception)
            .setMessage(message)
            .setPositiveButton(android.R.string.ok) { _, _ -> }
            .show()
    }

    private class CollectionMetadataWriteException(message: String) : Exception(message)

    private fun saveFixtureCollection(identity: CollectionLifecycleIdentity) {
        val view = requireView()
        val name = view.findViewById<EditText>(R.id.display_name).text.toString()
        if (name.isEmpty()) {
            view.findViewById<EditText>(R.id.display_name).error = getString(R.string.create_collection_display_name_required)
            return
        }
        val description = StringUtils.trimToNull(view.findViewById<EditText>(R.id.description).text.toString())
        val color = view.findViewById<View>(R.id.color).let { (it.background as? ColorDrawable)?.color ?: draft.color }
        loadingModel.setLoading(true)
        val applicationContext = requireContext().applicationContext
        lifecycleScope.launch {
            try {
                val uid = withContext(Dispatchers.IO) {
                    if (!identity.validate(applicationContext)) return@withContext null
                    identity.withWriteAdmission(applicationContext) {
                        collectionMutationOverride?.invoke(
                            applicationContext, identity, RuntimeCollectionMutation(name, description, color, isCreating))
                    }
                }
                if (uid == null || !identity.validate(applicationContext)) { activity?.finish(); return@launch }
                val destination = CollectionLifecycleIdentity.existing(identity.account, identity.creationId, uid, identity.collectionType)
                navigateWhenStarted {
                    if (isCreating) parentFragmentManager.commit {
                        replace(R.id.fragment_container, ViewCollectionFragment.newInstance(destination))
                    } else parentFragmentManager.popBackStack()
                }
            } finally {
                loadingModel.setLoading(false)
            }
        }
    }

    /**
     * Revalidate immediately before the remote upload and local-cache mutation. With [stoken], a sync token the caller
     * read from the server before, the server takes the upload only while the collection is unchanged since then, and
     * answers a conflict otherwise. Only the Notes branch of Delete passes one.
     */
    private fun uploadCollection(
        identity: CollectionLifecycleIdentity,
        applicationContext: android.content.Context,
        col: Collection,
        stoken: String? = null,
    ): Boolean {
        if (!identity.validate(applicationContext)) return false
        val accountHolder = model.value!!
        if (identity.account != accountHolder.account) return false
        val etebaseLocalCache = accountHolder.etebaseLocalCache
        val colMgr = accountHolder.colMgr
        return identity.withWriteAdmission(applicationContext) {
            if (stoken == null) colMgr.upload(col) else colMgr.upload(col, FetchOptions().stoken(stoken))
            if (!identity.validate(applicationContext)) return@withWriteAdmission false
            synchronized(etebaseLocalCache) {
                etebaseLocalCache.collectionSet(colMgr, col)
            }
            true
        } ?: false
    }

    companion object {
        private const val ARG_IS_CREATING = "collection.edit.isCreating"

        fun newInstance(identity: CollectionLifecycleIdentity, isCreating: Boolean = false) =
            EditCollectionFragment().apply {
                arguments = identity.toBundle().apply { putBoolean(ARG_IS_CREATING, isCreating) }
            }
    }
}

class CollectionDraftViewModel : ViewModel() {
    var name = ""
    var description: String? = null
    var color = 0
    private var initialized = false

    fun initialize(name: String, description: String?, color: Int) {
        if (initialized) return
        initialized = true
        this.name = name
        this.description = description
        this.color = color
    }
}

private class DraftWatcher(private val changed: (String) -> Unit) : TextWatcher {
    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = changed(s?.toString().orEmpty())
    override fun afterTextChanged(s: Editable?) = Unit
}
