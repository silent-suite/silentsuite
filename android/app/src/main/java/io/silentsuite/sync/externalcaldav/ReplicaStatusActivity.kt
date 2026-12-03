package io.silentsuite.sync.externalcaldav

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.os.Bundle
import android.provider.CalendarContract
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.R
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Opens from the account's calendar list. Only the exact generation and SDK collection UID travel in the intent. */
class ReplicaStatusActivity : BaseActivity() {
    private lateinit var account: Account
    private lateinit var generation: String
    private lateinit var collection: String
    private lateinit var layout: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        account = intent.getParcelableExtra<Account>("account") ?: return finish()
        generation = intent.getStringExtra("creationId") ?: return finish()
        collection = intent.getStringExtra("collectionUid") ?: return finish()
        if (!current()) return finish()
        layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val pad = (16 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad, pad, pad)
        }
        setContentView(ScrollView(this).apply { addView(layout) })
    }

    override fun onResume() {
        super.onResume()
        if (::layout.isInitialized) load()
    }

    private fun current() = ExactAccountRouting.validate(account, generation, App.accountType, AccountManager.get(this)) != null
    private data class Line(val state: String, val detail: String, val uid: String? = null, val revision: String? = null,
        val update: Boolean = false, val draftAction: Int? = null)
    private data class Screen(val title: String, val state: String, val changes: List<Line>)

    private fun <T : Any> readJournal(read: (ReplicaJournal, Boolean) -> T): T {
        check(current())
        val settings = AccountSettings(this, account)
        val cache = EtebaseLocalCache.getInstance(this, account.name)
        val server = requireNotNull(settings.uri?.toHttpUrlOrNull()).toString()
        HttpClient.Builder(this, settings).build().use { http ->
            val manager = EtebaseLocalCache.getEtebase(this, http.okHttpClient, settings).collectionManager
            val file = cache.replicaJournalFile(server, generation, collection)
            return synchronized(cache) {
                var result: T? = null
                check(cache.writeIfCurrent(::current) {
                    ReplicaMembership(requireNotNull(file.parentFile)).use { links ->
                        links.retireIfPermitted(this, account) { manager }
                        val recovery = links.recoveryCollection(manager, collection)
                        val col = recovery ?: cache.collectionGet(manager, collection).col
                        check(col.collectionType == ExternalCalDavWire.COLLECTION_TYPE)
                        ReplicaJournal(file, manager.getItemManager(col), col.uid != collection).use { journal ->
                            result = read(journal, recovery != null)
                        }
                    }
                })
                requireNotNull(result)
            }
        }
    }

    private fun load(): kotlinx.coroutines.Job = lifecycleScope.launch {
        val screen = withContext(Dispatchers.IO) {
            runCatching { readJournal { journal, removed ->
                if (removed) {
                    val drafts = journal.keys("drafts").mapNotNull { uid -> journal.draft(uid)?.let { draft ->
                        val detail = listOfNotNull(getString(R.string.linked_delete).takeIf { draft.deletions.isNotEmpty() },
                            if (draft.proposal.isEmpty()) getString(R.string.linked_archived_draft)
                            else getString(R.string.linked_device_version, draft.proposal)).joinToString("\n")
                        Line("device-pending", detail, uid,
                            draftAction = R.string.linked_discard_draft.takeIf { draft.row == null })
                    } }
                    return@readJournal Screen(getString(R.string.linked_calendar), "removed", drafts)
                }
                val info = journal.marker("connection")?.let { connection -> journal.marker("control")?.let {
                    ExternalCalDavWire.ReplicaHeader(connection, it)
                } }
                val lines = mutableListOf<Line>()
                if (info != null) for (uid in journal.keys("drafts")) {
                    val draft = journal.draft(uid) ?: continue
                    val provider = draft.target?.let(journal::record)?.let {
                        ExternalCalDavWire.readReplicaRecord(info, it) as? ExternalCalDavWire.Record.Event
                    }
                    val detail = listOfNotNull(
                        if (draft.deletions.isNotEmpty()) getString(R.string.linked_delete) else null,
                        provider?.takeIf { it.meta["visibility"] == "live" }?.let {
                            getString(R.string.linked_provider_version, ExternalCalDavWire.calendarText(it.body))
                        }, getString(R.string.linked_device_version, draft.proposal)
                    ).joinToString("\n")
                    val action = if (draft.reason == "removed" || draft.target == null) R.string.linked_discard_draft else R.string.linked_keep_provider
                    lines += Line(draft.reason, detail, uid, draftAction = action.takeIf { draft.row == null })
                }
                if (info != null) for (uid in journal.keys("edits")) {
                    val edit = journal.edit(uid) ?: continue
                    val op = ExternalCalDavWire.readReplicaRecord(info, edit.op) as? ExternalCalDavWire.Record.Operation ?: continue
                    val target = op.body["eventUid"] as String
                    val currentItem = journal.record(target)
                    val provider = currentItem?.let { ExternalCalDavWire.readReplicaRecord(info, it) } as? ExternalCalDavWire.Record.Event
                    val providerText = provider?.takeIf { it.meta["visibility"] != "pending" }?.let {
                        ExternalCalDavWire.calendarText(it.body)
                    }.orEmpty()
                    val action = when (op.body["action"]) {
                        "create" -> R.string.linked_create
                        "delete" -> R.string.linked_delete
                        else -> R.string.linked_update
                    }
                    val details = listOf(getString(action),
                        providerText.takeIf { it.isNotEmpty() }?.let { getString(R.string.linked_provider_version, it) },
                        edit.proposal.takeIf { it.isNotEmpty() }?.let { getString(R.string.linked_device_version, it) }
                    ).filterNotNull().joinToString("\n")
                    lines += Line(edit.status, details, uid, currentItem?.etag, op.body["action"] == "update")
                }
                // Operations authored by another enrolled client live only in the SDK inventory.
                if (info != null) {
                    val control = journal.record(info.controlUid)?.let {
                        ExternalCalDavWire.readReplicaRecord(info, it) as? ExternalCalDavWire.Record.Control
                    }
                    val mine = journal.keys("edits").toSet()
                    if (control != null) for (uid in journal.keys("records")) {
                        if (uid in mine) continue
                        val op = journal.record(uid)?.let {
                            ExternalCalDavWire.readReplicaRecord(info, it) as? ExternalCalDavWire.Record.Operation
                        } ?: continue
                        if (op.meta["epoch"] != control.meta["epoch"]) continue
                        val state = op.body["state"] as String
                        if (state in setOf("applied", "discarded")) continue
                        val detail = if (op.body["action"] == "create") {
                            val bytes = java.util.Base64.getDecoder().decode(op.body["createVevent"] as String)
                            ExternalCalDavWire.calendarText(bytes)
                        } else ReplicaWriter.json(op.body["componentKey"]) + "\n" + ReplicaWriter.json(op.body["changes"])
                        lines += Line(if (state == "queued") "provider-pending" else state, detail)
                    }
                }
                var name = getString(R.string.linked_calendar)
                contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY)?.let { client ->
                    try {
                        LocalCalendar.findByName(account, client, LocalCalendar.Factory, collection)?.let { calendar ->
                            name = calendar.displayName ?: name
                            if (calendar.hasMovedLinkedRows())
                                lines += Line("moved", getString(R.string.linked_move_detail))
                            for (row in calendar.linkedMasters()) {
                                val id = requireNotNull(row.id)
                                if (calendar.hasPendingUpload(id) && journal.editAt(id) == null)
                                    lines += Line(journal.marker("row-$id") ?: "device-pending", row.event?.summary.orEmpty())
                            }
                        }
                    } finally { @Suppress("DEPRECATION") client.release() }
                }
                Screen(name, journal.marker("state") ?: "paused", lines)
            } }.getOrNull()
        }
        if (!current()) return@launch finish()
        layout.removeAllViews()
        title = screen?.title ?: getString(R.string.linked_calendar)
        fun text(value: String) {
            layout.addView(TextView(this@ReplicaStatusActivity).apply { this.text = value; setTextIsSelectable(true) })
        }
        text(label(screen?.state ?: "paused"))
        for (line in screen?.changes.orEmpty()) {
            text(label(line.state))
            text(line.detail)
            fun decision(label: Int, next: String) {
                val uid = line.uid ?: return
                layout.addView(Button(this@ReplicaStatusActivity).apply {
                    setText(label)
                    setOnClickListener {
                        isEnabled = false
                        lifecycleScope.launch {
                            val changed = withContext(Dispatchers.IO) {
                                runCatching { readJournal { journal, removed ->
                                    if (line.draftAction != null) journal.discardDraft(uid)
                                    else !removed && journal.statusIf(uid, line.state, next)
                                } }.getOrDefault(false)
                            }
                            if (changed && line.draftAction == null && current()) ContentResolver.requestSync(account, CalendarContract.AUTHORITY,
                                Bundle().apply { putBoolean(ContentResolver.SYNC_EXTRAS_MANUAL, true) })
                            load()
                        }
                    }
                })
            }
            line.draftAction?.let { decision(it, "discarded") }
            if (line.state == "needs-confirmation") decision(R.string.linked_confirm, "confirm-requested")
            if (line.state in setOf("conflict", "denied", "unsupported") && line.revision != null) {
                decision(R.string.linked_keep_provider, "keep-provider@${line.revision}")
                if (line.state == "conflict" && line.update) decision(R.string.linked_apply_mine, "apply-mine@${line.revision}")
            }
        }
        layout.addView(Button(this@ReplicaStatusActivity).apply {
            setText(R.string.linked_refresh)
            setOnClickListener { load() }
        }, ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }

    private fun label(state: String) = getString(when (state) {
        "active" -> R.string.linked_active
        "provider-pending" -> R.string.linked_provider_pending
        "device-pending", "confirm-requested" -> R.string.linked_device_pending
        "superseded" -> R.string.linked_previous_proposal
        "conflict" -> R.string.linked_conflict
        "denied" -> R.string.linked_denied
        "needs-confirmation" -> R.string.linked_needs_confirmation
        "unsupported" -> R.string.linked_unsupported
        "removed" -> R.string.linked_membership_removed
        "moved" -> R.string.linked_move
        "confirmed", "no-change" -> R.string.linked_confirmed
        else -> R.string.linked_paused
    })
}
