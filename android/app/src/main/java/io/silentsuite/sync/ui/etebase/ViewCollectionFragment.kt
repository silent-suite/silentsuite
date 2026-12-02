package io.silentsuite.sync.ui.etebase

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.view.*
import android.widget.TextView
import android.widget.Toast
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import androidx.fragment.app.Fragment
import androidx.fragment.app.activityViewModels
import androidx.fragment.app.commit
import androidx.lifecycle.lifecycleScope
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.exceptions.EtebaseException
import io.silentsuite.sync.CachedCollection
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.birthdays.BirthdayCalendar
import io.silentsuite.sync.birthdays.BirthdayCollections
import io.silentsuite.sync.dataexport.AndroidDataExporter
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.ui.importlocal.ImportActivity
import io.silentsuite.sync.ui.importlocal.ImportFragment
import io.silentsuite.sync.utils.TaskProviderHandling
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.logging.Level

class ViewCollectionFragment : Fragment() {
    private val accountModel: AccountViewModel by activityViewModels()
    private val collectionModel: CollectionViewModel by activityViewModels()
    private val itemsModel: ItemsViewModel by activityViewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val identity = CollectionLifecycleIdentity.from(arguments)
        if (identity?.collectionUid == null || !identity.validate(requireContext()))
            requireActivity().finish()
    }

    override fun onCreateView(inflater: LayoutInflater, container: ViewGroup?, savedInstanceState: Bundle?): View? {
        val ret = inflater.inflate(R.layout.view_collection_fragment, container, false)
        setHasOptionsMenu(true)

        return ret
    }

    override fun onResume() {
        super.onResume()
        val root = view ?: return
        runtimeFixture(requireContext(), requireIdentity())?.let { initFixtureUi(root, it) }
    }

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        hideNameInHeader(view)
        hideItemsForNotebook(view, requireIdentity().collectionType)
        runtimeFixture(requireContext(), requireIdentity())?.let { fixture ->
            initFixtureUi(view, fixture)
            return
        }
        collectionModel.observe(viewLifecycleOwner) {
            val identity = CollectionLifecycleIdentity.from(arguments)
            if (identity == null || identity.account != accountModel.value?.account ||
                identity.collectionUid != it.col.uid || identity.collectionType != it.collectionType) {
                requireActivity().finish()
                return@observe
            }
            (activity as? BaseActivity?)?.supportActionBar?.title = it.meta.name
            initUi(view, it)
            // The menu hides two controls for a calendar until its model is known; prepare it again now.
            requireActivity().invalidateOptionsMenu()
        }
        itemsModel.observe(viewLifecycleOwner) {
            val stats = view.findViewById<TextView>(R.id.stats)
            view.findViewById<View>(R.id.progressBar).visibility = View.GONE
            showCountRow(view, it.size)
            if (it.isNotEmpty()) {
                val status = resources.getQuantityString(R.plurals.collection_recent_activity_items, it.size, it.size)
                if (stats.text != status) stats.text = status
            }
            hideItemsForNotebook(view, requireIdentity().collectionType)
        }
    }

    /** The toolbar already shows the name; the header keeps the colour, description and owner. */
    private fun hideNameInHeader(container: View) {
        container.findViewById<View>(R.id.display_name).visibility = View.GONE
        (container.findViewById<View>(R.id.color).layoutParams as? ViewGroup.MarginLayoutParams)?.marginStart = 0
    }

    /** With no activity the list below shows the one empty message, so the count row hides. */
    private fun showCountRow(container: View, count: Int) {
        container.findViewById<View>(R.id.stats_row).visibility = if (count == 0) View.GONE else View.VISIBLE
    }

    /**
     * A notebook shows no heading, count or item list here: they read the cache without the Notes overlay
     * (design 3.5), so they would show the server's text, and deleted notes, where the notebook list shows a
     * change waiting on this device. Notes are read in the Notes screens. The type comes from the identity, as
     * for the menu, so this holds before the collection loads.
     */
    private fun hideItemsForNotebook(container: View, type: String?) {
        if (type != Constants.ETEBASE_TYPE_NOTES) return
        for (id in listOf(R.id.recent_activity_title, R.id.stats_row, R.id.stats, R.id.progressBar, R.id.list_entries_container)) {
            container.findViewById<View>(id)?.visibility = View.GONE
        }
    }

    private fun initFixtureUi(container: View, fixture: RuntimeCollectionFixture) {
        (activity as? BaseActivity?)?.supportActionBar?.title = fixture.name
        container.findViewById<TextView>(R.id.display_name).text = fixture.name
        container.findViewById<TextView>(R.id.description).text = fixture.description
        container.findViewById<View>(R.id.color).apply {
            visibility = if (fixture.type == Constants.ETEBASE_TYPE_ADDRESS_BOOK) View.GONE else View.VISIBLE
            setBackgroundColor(fixture.color)
        }
        container.findViewById<TextView>(R.id.owner).visibility =
            if (fixture.accessLevel == CollectionAccessLevel.Admin) View.GONE else View.VISIBLE
        val count = fixture.itemContents.size
        showCountRow(container, count)
        if (count > 0) container.findViewById<TextView>(R.id.stats).text =
            resources.getQuantityString(R.plurals.collection_recent_activity_items, count, count)
        container.findViewById<View>(R.id.progressBar).visibility = View.GONE
        hideItemsForNotebook(container, fixture.type)
    }

    private fun initUi(container: View, cachedCollection: CachedCollection) {
        val title = container.findViewById<TextView>(R.id.display_name)

        val col = cachedCollection.col
        val meta = cachedCollection.meta
        val isAdmin = col.accessLevel == CollectionAccessLevel.Admin

        val colorSquare = container.findViewById<View>(R.id.color)
        val color = LocalCalendar.parseColorOrNull(meta.color) ?: LocalCalendar.defaultColor
        when (cachedCollection.collectionType) {
            Constants.ETEBASE_TYPE_CALENDAR -> {
                colorSquare.setBackgroundColor(color)
            }
            Constants.ETEBASE_TYPE_TASKS -> {
                colorSquare.setBackgroundColor(color)
                val tasksNotShowing = container.findViewById<View>(R.id.tasks_not_showing)
                tasksNotShowing.visibility = if (TaskProviderHandling.getWantedTaskSyncProvider(requireContext()) == null) {
                    View.VISIBLE
                } else {
                    View.GONE
                }
            }
            Constants.ETEBASE_TYPE_ADDRESS_BOOK -> {
                colorSquare.visibility = View.GONE
            }
            Constants.ETEBASE_TYPE_NOTES -> {
                colorSquare.setBackgroundColor(color)
            }
        }

        title.text = meta.name

        val desc = container.findViewById<TextView>(R.id.description)
        desc.text = meta.description

        val owner = container.findViewById<TextView>(R.id.owner)
        if (isAdmin) {
            owner.visibility = View.GONE
        } else {
            owner.visibility = View.VISIBLE
            owner.text = getString(R.string.collection_shared_with_us)
        }
        hideItemsForNotebook(container, requireIdentity().collectionType)
    }

    override fun onCreateOptionsMenu(menu: Menu, inflater: MenuInflater) {
        super.onCreateOptionsMenu(menu, inflater)
        inflater.inflate(R.menu.fragment_view_collection, menu)
    }

    override fun onPrepareOptionsMenu(menu: Menu) {
        super.onPrepareOptionsMenu(menu)
        // Notebooks have no import or export in this version: a generic text export would drop
        // note titles and the notebook structure, so the actions stay hidden rather than misleading.
        // The identity carries the type from the start; the loaded collection can still be null
        // here, for example right after the activity is restored.
        val fixture = runtimeFixture(requireContext(), requireIdentity())
        val type = fixture?.type ?: requireIdentity().collectionType
        val notebook = type == Constants.ETEBASE_TYPE_NOTES
        val calendar = if (fixture == null && type == Constants.ETEBASE_TYPE_CALENDAR) loadedCalendar() else LoadedCalendar.ORDINARY
        // A Birthdays calendar (active or retired) offers no import and no edit or delete; an active one
        // no member management either (plan2 §4, plan3 §1).
        menu.findItem(R.id.on_edit)?.isVisible = calendar == LoadedCalendar.ORDINARY
        menu.findItem(R.id.on_import)?.isVisible = !notebook && calendar == LoadedCalendar.ORDINARY
        menu.findItem(R.id.on_export)?.isVisible = !notebook
        menu.findItem(R.id.on_manage_members)?.isVisible = calendar == LoadedCalendar.ORDINARY || calendar == LoadedCalendar.RETIRED
    }

    private enum class LoadedCalendar { ORDINARY, ACTIVE, RETIRED, UNKNOWN }

    /**
     * The loaded calendar's Birthdays marker. Before the model is loaded, or when its content cannot be read, it is
     * UNKNOWN, so the controls above stay hidden until the menu is prepared again with a readable model.
     */
    private fun loadedCalendar(): LoadedCalendar {
        val loaded = collectionModel.value ?: return LoadedCalendar.UNKNOWN
        val content = try {
            loaded.col.content
        } catch (e: EtebaseException) {
            return LoadedCalendar.UNKNOWN
        }
        return when (BirthdayCalendar.markerState(content)) {
            null -> LoadedCalendar.ORDINARY
            BirthdayCalendar.MarkerState.ACTIVE -> LoadedCalendar.ACTIVE
            BirthdayCalendar.MarkerState.RETIRED -> LoadedCalendar.RETIRED
        }
    }

    override fun onOptionsItemSelected(item: MenuItem): Boolean {
        val fixture = runtimeFixture(requireContext(), requireIdentity())
        if (fixture != null) return onFixtureOption(item, fixture)
        val cachedCollection = collectionModel.value
        if (cachedCollection == null) {
            Toast.makeText(context, R.string.loading_error_title, Toast.LENGTH_LONG).show()
            return super.onOptionsItemSelected(item)
        }

        when (item.itemId) {
            R.id.on_edit -> {
                // Never offered for a Birthdays calendar; refused here too, in case the menu was older.
                if (cachedCollection.collectionType == Constants.ETEBASE_TYPE_CALENDAR &&
                    !BirthdayCollections.allowsCollectionActions(cachedCollection.col)) {
                    return true
                }
                if (cachedCollection.col.accessLevel == CollectionAccessLevel.Admin) {
                    parentFragmentManager.commit {
                        replace(R.id.fragment_container, EditCollectionFragment.newInstance(requireIdentity(), false))
                        addToBackStack(EditCollectionFragment::class.java.name)
                    }
                } else {
                    val dialog = MaterialAlertDialogBuilder(requireContext())
                            .setIcon(R.drawable.ic_info_dark)
                            .setTitle(R.string.not_allowed_title)
                            .setMessage(R.string.edit_owner_only_anon)
                            .setPositiveButton(android.R.string.yes) { _, _ -> }.create()
                    dialog.show()
                }
            }
            R.id.on_manage_members -> {
                parentFragmentManager.commit {
                    replace(R.id.fragment_container, CollectionMembersFragment.newInstance(requireIdentity(), cachedCollection.col.accessLevel == CollectionAccessLevel.Admin))
                    addToBackStack(null)
                }
            }
            R.id.on_import -> {
                startImport(cachedCollection)
                return true
            }
            R.id.on_export -> {
                createExportDocument(cachedCollection)
                return true
            }
        }
        return super.onOptionsItemSelected(item)
    }

    private fun onFixtureOption(item: MenuItem, fixture: RuntimeCollectionFixture): Boolean {
        when (item.itemId) {
            R.id.on_edit -> if (fixture.accessLevel == CollectionAccessLevel.Admin) parentFragmentManager.commit {
                replace(R.id.fragment_container, EditCollectionFragment.newInstance(requireIdentity(), false))
                addToBackStack(EditCollectionFragment::class.java.name)
            }
            R.id.on_manage_members -> parentFragmentManager.commit {
                replace(R.id.fragment_container, CollectionMembersFragment.newInstance(requireIdentity(), fixture.accessLevel == CollectionAccessLevel.Admin))
                addToBackStack(null)
            }
            R.id.on_export -> createFixtureExportDocument(fixture)
            else -> return super.onOptionsItemSelected(item)
        }
        return true
    }

    private fun createFixtureExportDocument(fixture: RuntimeCollectionFixture) {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = AndroidDataExporter.collectionMimeType(fixture.type)
            putExtra(Intent.EXTRA_TITLE, AndroidDataExporter.suggestedCollectionFileName(fixture.type, fixture.name))
        }
        collectionExportDocumentLauncherOverride?.invoke(this, intent, REQUEST_CREATE_COLLECTION_EXPORT_DOCUMENT)
            ?: startActivityForResult(intent, REQUEST_CREATE_COLLECTION_EXPORT_DOCUMENT)
    }

    private fun startImport(cachedCollection: CachedCollection) {
        if (cachedCollection.col.accessLevel == CollectionAccessLevel.ReadOnly) {
            val dialog = MaterialAlertDialogBuilder(requireContext())
                    .setIcon(R.drawable.ic_info_dark)
                    .setTitle(R.string.not_allowed_title)
                    .setMessage(R.string.edit_owner_only_anon)
                    .setPositiveButton(android.R.string.yes) { _, _ -> }.create()
            dialog.show()
            return
        }

        if (!requireIdentity().validate(requireContext())) {
            requireActivity().finish()
            return
        }
        val accountHolder = accountModel.value
        if (accountHolder == null) {
            Toast.makeText(context, R.string.loading_error_title, Toast.LENGTH_LONG).show()
            return
        }

        val identity = requireIdentity()
        val deviceImportType = when (identity.collectionType) {
            Constants.ETEBASE_TYPE_CALENDAR -> CollectionInfo.Type.CALENDAR
            Constants.ETEBASE_TYPE_ADDRESS_BOOK -> CollectionInfo.Type.ADDRESS_BOOK
            else -> null
        }
        if (deviceImportType != null) {
            // Calendars and address books offer a choice: a file, or an account on this phone (#48).
            val info = CollectionInfo().apply {
                uid = identity.collectionUid
                enumType = deviceImportType
            }
            startActivity(ImportActivity.newIntent(requireContext(), identity.account, identity.creationId, info))
            return
        }
        parentFragmentManager.commit {
            add(ImportFragment.newInstance(identity), null)
        }
    }

    private fun createExportDocument(cachedCollection: CachedCollection) {
        if (!requireIdentity().validate(requireContext())) {
            requireActivity().finish()
            return
        }
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = AndroidDataExporter.collectionMimeType(cachedCollection.collectionType)
            putExtra(Intent.EXTRA_TITLE, AndroidDataExporter.suggestedCollectionFileName(cachedCollection.collectionType, cachedCollection.meta.name))
        }
        collectionExportDocumentLauncherOverride?.invoke(this, intent, REQUEST_CREATE_COLLECTION_EXPORT_DOCUMENT)
            ?: startActivityForResult(intent, REQUEST_CREATE_COLLECTION_EXPORT_DOCUMENT)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_CREATE_COLLECTION_EXPORT_DOCUMENT) return

        val uri = if (resultCode == Activity.RESULT_OK) data?.data else null
        if (uri == null) return

        val identity = requireIdentity()
        if (!identity.validate(requireContext())) {
            requireActivity().finish()
            return
        }

        val accountHolder = accountModel.value

        val applicationContext = requireContext().applicationContext
        viewLifecycleOwner.lifecycleScope.launch {
            try {
                val exported = withContext(Dispatchers.IO) {
                    if (!identity.validate(applicationContext)) return@withContext false
                    val holder = requireNotNull(accountHolder)
                    check(holder.account == identity.account)
                    val uid = requireNotNull(identity.collectionUid)
                    val cache = holder.etebaseLocalCache
                    val itemContents = synchronized(cache) {
                        if (!identity.validate(applicationContext)) return@withContext false
                        val collection = cache.collectionGet(holder.colMgr, uid)
                        check(collection.col.uid == uid && !collection.col.isDeleted &&
                            collection.collectionType == identity.collectionType)
                        val itemMgr = holder.colMgr.getItemManager(collection.col)
                        val contents = cache.itemList(itemMgr, uid, withDeleted = false).map { it.content }
                        // The active Birthdays calendar exports generated birthdays only, as it shows them.
                        if (collection.collectionType != Constants.ETEBASE_TYPE_CALENDAR) contents
                        else BirthdayCollections.presentedItems(BirthdayCollections.marker(collection.col), contents) { it }
                    }
                    ensureActive()
                    if (!identity.validate(applicationContext)) return@withContext false
                    val completed = collectionExportOverride?.invoke(applicationContext, identity, identity.collectionType, itemContents, uri)
                        ?: run {
                            AndroidDataExporter.writeCollectionExport(
                                applicationContext,
                                identity.account,
                                identity.creationId,
                                identity.collectionType,
                                itemContents,
                                uri,
                            )
                        }
                    AndroidDataExporter.finalizePublishedExport(
                        committed = completed,
                        clearDestination = {
                            AndroidDataExporter.clearExportDestination(applicationContext, uri)
                        },
                        exactGenerationStillCurrent = { identity.validate(applicationContext) },
                    )
                }
                if (!exported) {
                    activity?.finish()
                    return@launch
                }
                Toast.makeText(requireContext(), R.string.export_data_success, Toast.LENGTH_LONG).show()
                // Process-only observation point for runtime tests; production behavior
                // remains the Toast above when no observer is installed.
                collectionExportCompletionOverride?.invoke(identity)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                io.silentsuite.sync.log.Logger.log.warning("Collection data export failed: ${e.javaClass.name}")
                Toast.makeText(requireContext(), R.string.export_data_failed, Toast.LENGTH_LONG).show()
                collectionExportFailureOverride?.invoke(identity)
            }
        }
    }

    companion object {
        private const val REQUEST_CREATE_COLLECTION_EXPORT_DOCUMENT = 6385
        @Volatile internal var collectionExportDocumentLauncherOverride: ((ViewCollectionFragment, Intent, Int) -> Unit)? = null
        @Volatile internal var collectionExportOverride: ((android.content.Context, CollectionLifecycleIdentity, String, List<String>, android.net.Uri) -> Boolean)? = null
        @Volatile internal var collectionExportCompletionOverride: ((CollectionLifecycleIdentity) -> Unit)? = null
        @Volatile internal var collectionExportFailureOverride: ((CollectionLifecycleIdentity) -> Unit)? = null

        fun newInstance(identity: CollectionLifecycleIdentity) = ViewCollectionFragment().apply {
            arguments = identity.toBundle()
        }
    }

    private fun requireIdentity() = requireNotNull(CollectionLifecycleIdentity.from(arguments))
}
