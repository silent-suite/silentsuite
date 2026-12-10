package io.silentsuite.sync.externalcaldav

import android.content.ContentValues
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import at.bitfire.ical4android.InvalidCalendarException
import at.bitfire.ical4android.Event
import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.CollectionInvitationManager
import com.etebase.client.CollectionManager
import com.etebase.client.FetchOptions
import com.etebase.client.Item
import com.etebase.client.ItemManager
import com.etebase.client.ItemMetadata
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.syncadapter.PagedListingGuard
import io.silentsuite.sync.syncadapter.SyncManager.ProviderOutcome
import io.silentsuite.sync.syncadapter.SyncRunGuard
import java.io.StringReader
import java.util.UUID

internal class ReplicaCalendarSync(private val calendar: LocalCalendar, private val collections: CollectionManager,
    private val items: ItemManager, private val journal: ReplicaJournal, private val username: String,
    private val invitations: CollectionInvitationManager, private val guard: SyncRunGuard, private val cache: EtebaseLocalCache) {
    private lateinit var header: ExternalCalDavWire.ReplicaHeader
    private lateinit var collection: Collection
    private lateinit var controlItem: Item
    private lateinit var control: ExternalCalDavWire.Record.Control
    private val epoch get() = control.meta.getValue("epoch") as Long

    private fun ownMemberOnly(): Boolean {
        if (collection.accessLevel != CollectionAccessLevel.Admin) return false
        // At most one member can qualify. An incomplete first page proves no exclusive audience.
        val page = collections.getMemberManager(collection).list(FetchOptions().limit(2))
        if (!page.isDone || page.data.singleOrNull()?.username != username) return false
        var token: String? = null
        val paging = PagedListingGuard("linked calendar invitations", null, PagedListingGuard.MAX_COLLECTION_PAGES)
        do {
            guard.check()
            val sent = invitations.listOutgoing(FetchOptions().iterator(token))
            if (sent.data.any { it.collection == collection.uid }) return false
            token = sent.stoken
            paging.pageApplied(token, sent.isDone)
        } while (!sent.isDone)
        return true
    }

    private fun allowed(meta: Map<String, Any?>, action: String) = (meta["capabilities"] as? Map<*, *>)?.get(action) == true
    private fun access(writable: Boolean) = calendar.update(ContentValues().apply {
        put(Calendars.CALENDAR_ACCESS_LEVEL, if (writable) Calendars.CAL_ACCESS_CONTRIBUTOR else Calendars.CAL_ACCESS_READ)
    })

    fun run(): ProviderOutcome {
        guard.write(cache) { access(false); journal.mark("state", "paused") }
        collection = collections.fetch(requireNotNull(calendar.name))
        synchronized(cache) { cache.admitCollections(collections, listOf(collection)) }
        header = ExternalCalDavWire.readReplicaHeader(collection) ?: return ProviderOutcome.SKIPPED
        if (!ownMemberOnly()) return ProviderOutcome.SKIPPED
        controlItem = items.fetch(header.controlUid)
        control = ExternalCalDavWire.readReplicaRecord(header, controlItem) as? ExternalCalDavWire.Record.Control
            ?: return ProviderOutcome.SKIPPED
        if (!allowed(control.body, "read")) return ProviderOutcome.SKIPPED
        val active = control.body["state"] == "active"
        guard.write(cache) {
            journal.mark("control", header.controlUid)
            journal.mark("connection", header.connectionId)
            journal.mark("state", control.body["state"] as String)
            access(active && listOf("create", "update", "delete").any { allowed(control.body, it) })
        }

        var cursor = journal.marker("cursor")
        val paging = PagedListingGuard("linked calendar", cursor, PagedListingGuard.MAX_ITEM_PAGES)
        do {
            guard.check()
            val page = items.list(FetchOptions().stoken(cursor))
            paging.pageApplied(page.stoken, page.isDone)
            guard.write(cache) { journal.page(page.data.toList(), page.stoken) }
            cursor = page.stoken
        } while (!page.isDone)

        for (uid in journal.attachedDrafts()) guard.write(cache) { restoreDraftRow(uid) }
        // The CalendarProvider may have unreported changes even when the SDK cursor didn't move.
        val local = calendar.linkedMasters()
        for (row in local) {
            val id = requireNotNull(row.id)
            if (calendar.hasPendingUpload(id) && journal.editAt(id) == null)
                guard.write(cache) { capture(row) }
        }
        for (uid in journal.keys("edits")) reconcile(uid, active)
        // Unknown/hidden revisions, epoch changes and SDK tombstones remove clean projections only.
        for (row in local) {
            val uid = row.fileName ?: continue
            var damagedLiveEvent = false
            val record = journal.record(uid)?.let { item ->
                ExternalCalDavWire.readReplicaRecord(header, item) { meta ->
                    damagedLiveEvent = meta["epoch"] == epoch && meta["visibility"] == "live" && allowed(meta, "read")
                }
            }
            if (damagedLiveEvent) continue
            if (!ExternalCalDavWire.isListedEvent(record, epoch.toInt()) ||
                !allowed(requireNotNull(record).meta, "read")) {
                guard.write(cache) {
                    val current = calendar.findByFilename(uid) ?: return@write
                    val id = requireNotNull(current.id)
                    if (!calendar.hasPendingUpload(id) && journal.editAt(id) == null)
                        calendar.replaceLinkedIfClean(current, null)
                }
            }
        }
        for (uid in journal.keys("records")) {
            guard.check()
            val item = journal.record(uid) ?: continue
            val record = ExternalCalDavWire.readReplicaRecord(header, item) as? ExternalCalDavWire.Record.Event ?: continue
            if (record.meta["epoch"] != epoch || !allowed(record.meta, "read")) continue
            guard.write(cache) {
                val row = calendar.findByFilename(uid)
                if (row?.id?.let { calendar.hasPendingUpload(it) || journal.editAt(it) != null } == true) return@write
                when (record.meta["visibility"]) {
                    "deleted" -> row?.let { calendar.replaceLinkedIfClean(it, null) }
                    "live" -> project(item, record, row)
                }
            }
        }
        return ProviderOutcome.SUCCESS
    }

    // The wire checks the envelope. A single syntactically valid frame may still contain
    // an invalid VEVENT (for example one without DTSTART). Keep its last good projection.
    private fun parseEvent(record: ExternalCalDavWire.Record.Event): Event? = try {
        Event.eventsFromReader(StringReader(ExternalCalDavWire.calendarText(record.body))).singleOrNull()
    } catch (_: InvalidCalendarException) {
        null
    } catch (_: IllegalArgumentException) {
        null
    }

    private fun project(item: Item, record: ExternalCalDavWire.Record.Event, row: LocalEvent?) {
        val version = record.meta["providerVersion"] as String
        if (row?.eTag == version && journal.base(item.uid)?.source?.etag == item.etag) return
        val event = parseEvent(record) ?: return
        val replacement = LocalEvent(calendar, event, item.uid, version)
        calendar.replaceLinkedIfClean(row, replacement)
        val readback = calendar.findByFilename(item.uid) ?: return
        val projection = readback.content
        if (!calendar.hasPendingUpload(requireNotNull(readback.id))) journal.saveBase(item, projection)
    }

    private fun newItem() = items.create(ItemMetadata(), "")

    private fun capture(row: LocalEvent) {
        val id = requireNotNull(row.id)
        val uid = row.fileName
        val base = uid?.let(journal::base)
        val original = base?.source?.let { ExternalCalDavWire.readReplicaRecord(header, it) } as? ExternalCalDavWire.Record.Event
        val raw = original?.let { ExternalCalDavWire.calendarText(it.body) }
        val removedInstances = calendar.queryEvents("${Events.ORIGINAL_ID}=? AND ${Events.DELETED}!=0", arrayOf(id.toString()))
        val deleted = calendar.queryEvents("${Events._ID}=? AND ${Events.DELETED}!=0", arrayOf(id.toString())).isNotEmpty()
        val deletions = if (deleted) "master" else removedInstances.mapNotNull { it.id }.sorted().joinToString(",")
        val placeholder = if (uid == null && !deleted) newItem() else null
        // A newly inserted local event may have no iCalendar UID yet. Allocate it once in the proposal.
        if (placeholder != null && row.event?.uid.isNullOrBlank()) {
            val stable = UUID.randomUUID().toString()
            if (calendar.provider.update(calendar.eventsSyncURI(), ContentValues().apply { put(Events.UID_2445, stable) },
                    "${Events._ID}=? AND ${Events.CALENDAR_ID}=? AND (${Events.UID_2445} IS NULL OR ${Events.UID_2445}='')",
                    arrayOf(id.toString(), calendar.id.toString())) != 1) return
            row.event?.uid = stable
        }
        val device = row.content
        fun hold(reason: String) = restoreDraftRow(journal.hold(id, uid, device, deletions, reason))
        if (uid != null && (original == null || original.meta["providerVersion"] != row.eTag || original.meta["epoch"] != epoch)) {
            hold("conflict")
            return
        }
        if (raw?.let(ReplicaChanges::scheduling) == true || ReplicaChanges.scheduling(device)) {
            hold("unsupported")
            return
        }
        val proposal = if (deleted) "" else device
        try {
            val action: String
            val component: ReplicaChanges.Part
            var changes: List<Map<String, Any?>> = emptyList()
            var create: String? = null
            when {
                deleted -> {
                    action = "delete"
                    component = ReplicaChanges.parts(requireNotNull(raw)).single { it.rid == null }
                }
                removedInstances.isNotEmpty() -> {
                    // A delete and a separate edit in one series cannot form one v1 transaction.
                    require(ReplicaChanges.sameProjection(requireNotNull(base).projection, proposal))
                    action = "delete"
                    val removed = removedInstances.single()
                    val recurrence = requireNotNull(removed.event?.recurrenceId)
                    component = ReplicaChanges.parts(requireNotNull(raw)).single {
                        it.rid?.get("value") == recurrence.value && it.rid?.get("tzid") == recurrence.timeZone?.id
                    }
                }
                placeholder != null -> {
                    action = "create"
                    val data = requireNotNull(row.event)
                    if (data.rRules.isEmpty() && data.rDates.isEmpty() && data.exceptions.isEmpty()) {
                        listOfNotNull<net.fortuna.ical4j.model.property.DateProperty>(data.dtStart, data.dtEnd).forEach {
                            if (it.date is net.fortuna.ical4j.model.DateTime && it.timeZone != null) it.isUtc = true
                        }
                    }
                    val draft = ReplicaChanges.create(row.content)
                    component = draft.first
                    create = draft.second
                }
                else -> {
                    action = "update"
                    val edit = ReplicaChanges.edit(requireNotNull(raw), requireNotNull(base).projection, proposal)
                    if (edit == null) {
                        require(ReplicaChanges.sameDeviceSnapshot(base.projection, proposal))
                        calendar.claimLinkedChanges(id)
                        val current = calendar.findById(id)
                        if (!calendar.hasPendingUpload(id) && !ReplicaChanges.sameDeviceSnapshot(base.projection, current.content))
                            calendar.provider.update(calendar.eventsSyncURI(), ContentValues().apply { put(Events.DIRTY, 1) },
                                "${Events._ID}=? AND ${Events.CALENDAR_ID}=?", arrayOf(id.toString(), calendar.id.toString()))
                        journal.mark("row-$id", "no-change")
                        return
                    }
                    component = edit.component
                    changes = edit.changes
                }
            }
            val target = uid ?: requireNotNull(placeholder).uid
            val permitted = allowed(control.body, action) && (original == null ||
                (allowed(original.meta, "read") && allowed(original.meta, action)))
            val state = when {
                !permitted -> "denied"
                action in setOf("create", "delete") -> "needs-confirmation"
                else -> "queued"
            }
            val body = mutableMapOf<String, Any?>("v" to 1, "connectionId" to header.connectionId,
                "epoch" to epoch, "eventUid" to target, "baseProviderVersion" to original?.meta?.get("providerVersion"),
                "predecessorOpUid" to null, "action" to action, "componentKey" to component.key,
                "changes" to changes, "state" to state)
            create?.let { body["createVevent"] = it }
            val op = newItem()
            op.setContent(ReplicaWriter.operation(header, op.uid, body))
            placeholder?.setContent(ReplicaWriter.placeholder(header, target, epoch))
            journal.stage(id, op, placeholder, device, deletions)
            journal.mark("row-$id", "device-pending")
        } catch (_: IllegalArgumentException) {
            hold("unsupported")
        } catch (_: NoSuchElementException) {
            hold("unsupported")
        }
    }

    private fun deletionSnapshot(id: Long): String {
        if (calendar.queryEvents("${Events._ID}=? AND ${Events.DELETED}!=0", arrayOf(id.toString())).isNotEmpty())
            return "master"
        return calendar.queryEvents("${Events.ORIGINAL_ID}=? AND ${Events.DELETED}!=0", arrayOf(id.toString()))
            .mapNotNull { it.id }.sorted().joinToString(",")
    }

    private fun markDirty(id: Long) {
        calendar.provider.update(calendar.eventsSyncURI(), ContentValues().apply { put(Events.DIRTY, 1) },
            "${Events._ID}=? AND ${Events.CALENDAR_ID}=?", arrayOf(id.toString(), calendar.id.toString()))
    }

    private fun restoreDraftRow(uid: String) {
        val draft = journal.draft(uid) ?: return
        val id = draft.row ?: return
        val row = calendar.queryEvents("${Events._ID}=?", arrayOf(id.toString())).singleOrNull()
        if (row != null) {
            fun matches(): Boolean {
                val fresh = calendar.queryEvents("${Events._ID}=?", arrayOf(id.toString())).singleOrNull() ?: return false
                return (fresh.fileName == draft.target || fresh.fileName == null) && draft.deletions == deletionSnapshot(id) &&
                    ReplicaChanges.sameDeviceSnapshot(draft.proposal, fresh.content)
            }
            if (matches()) {
                calendar.claimLinkedChanges(id)
                if (matches()) {
                    val prior = draft.target?.let(journal::base)?.source
                    val original = prior?.let { ExternalCalDavWire.readReplicaRecord(header, it) } as? ExternalCalDavWire.Record.Event
                    val restored = original?.takeIf { calendar.findByFilename(it.uid)?.id == id }?.let { record -> parseEvent(record)?.let {
                        LocalEvent(calendar, it, record.uid, record.meta["providerVersion"] as String)
                    } }
                    calendar.replaceLinkedIfClean(row, restored, allowDeleted = true)
                } else markDirty(id)
            } else markDirty(id)
        }
        journal.detachDraft(uid)
    }

    private fun reconcile(uid: String, active: Boolean) {
        val edit = journal.edit(uid) ?: return
        if (edit.status == "superseded") return
        val pending = ExternalCalDavWire.readReplicaRecord(header, edit.op) as? ExternalCalDavWire.Record.Operation
            ?: return journal.status(uid, "paused")
        val remote = journal.record(uid)
        val seen = remote?.let { ExternalCalDavWire.readReplicaRecord(header, it) } as? ExternalCalDavWire.Record.Operation
        val target = pending.body["eventUid"] as String
        // The journal reserves this SDK identity before dispatch. Repair the native binding on
        // replay too, so projecting the eventual provider event cannot insert a second master.
        if (edit.placeholder != null) guard.write(cache) {
            if (calendar.findByFilename(target) == null)
                calendar.provider.update(calendar.eventsSyncURI(), ContentValues().apply {
                    put(Events._SYNC_ID, target)
                    put(LocalEvent.COLUMN_LINKED_ORIGIN, "linked-v1:" + calendar.name)
                }, "${Events._ID}=? AND ${Events.CALENDAR_ID}=? AND ${Events._SYNC_ID} IS NULL",
                    arrayOf(edit.row.toString(), calendar.id.toString()))
        }
        val latest = journal.record(target)
        val event = latest?.let { ExternalCalDavWire.readReplicaRecord(header, it) } as? ExternalCalDavWire.Record.Event
        val state = seen?.body?.get("state") as? String
        val action = pending.body["action"] as String
        if (seen != null && seen.body.filterKeys { it !in mutableOperationFields } != pending.body.filterKeys { it !in mutableOperationFields }) {
            journal.status(uid, "conflict")
            return
        }
        if (state == "applied" && (event == null || seen?.body?.get("resultProviderVersion") != event.meta["providerVersion"])) {
            journal.status(uid, "conflict")
            return
        }
        if (state == "applied" || state == "discarded") {
            guard.write(cache) { acknowledge(uid, edit, event, latest, state == "discarded") }
            return
        }
        val confirming = edit.status == "confirm-requested" && state == "needs-confirmation"
        val decision = edit.status.substringBefore('@')
        if (decision in setOf("keep-provider", "apply-mine") &&
            (state == null || state in setOf("denied", "unsupported", "conflict", "needs-confirmation"))) {
            if (latest?.etag != edit.status.substringAfter('@') || event == null ||
                latest == null || event.meta["epoch"] != epoch || !allowed(event.meta, "read")) {
                journal.status(uid, "conflict")
                return
            }
            if (!proposalStillCurrent(edit)) { journal.status(uid, "conflict"); return }
            if (decision == "keep-provider") {
                if (seen != null && remote != null) {
                    if (!active || !ownMemberOnly()) return
                    remote.setContent(ReplicaWriter.operation(header, uid, seen.body + ("state" to "discarded")))
                    guard.check()
                    items.transaction(arrayOf(remote), arrayOf(controlItem, collection.asItem(), latest))
                }
                guard.write(cache) { acknowledge(uid, edit, event, latest, true) }
                return
            }
            if (active && action == "update" && allowed(control.body, action) && allowed(event.meta, action) &&
                event.meta["visibility"] == "live") {
                val source = ExternalCalDavWire.calendarText(event.body)
                if (ReplicaChanges.scheduling(source)) { journal.status(uid, "unsupported"); return }
                val part = ReplicaChanges.parts(source).singleOrNull { it.key == pending.body["componentKey"] } ?: return
                val revised = (pending.body["changes"] as List<*>).map { raw ->
                    val change = raw as Map<*, *>
                    val field = change["field"] as String
                    mapOf("field" to field, "before" to part.values[field], "after" to change["after"])
                }.filter { it["before"] != it["after"] }
                if (revised.isEmpty()) { journal.status(uid, "conflict"); return }
                val next = newItem()
                next.setContent(ReplicaWriter.operation(header, next.uid, pending.body + mapOf(
                    "baseProviderVersion" to event.meta["providerVersion"], "changes" to revised, "state" to "queued")))
                guard.write(cache) { journal.replaceEdit(uid, edit, next) }
                return
            }
            journal.status(uid, "denied")
            return
        }
        if (state != null && !confirming) {
            journal.statusIf(uid, edit.status, if (state == "queued") "provider-pending" else state)
            return
        }
        val blocked = when {
            !active || pending.meta["epoch"] != epoch -> "paused"
            !allowed(control.body, action) -> "denied"
            action != "create" && (event?.meta?.get("providerVersion") != pending.body["baseProviderVersion"] ||
                event?.meta?.get("visibility") != "live" || event?.meta?.get("epoch") != epoch) -> "conflict"
            action != "create" && event != null && (!allowed(event.meta, "read") || !allowed(event.meta, action)) -> "denied"
            event != null && ReplicaChanges.scheduling(ExternalCalDavWire.calendarText(event.body)) -> "unsupported"
            pending.body["state"] in setOf("denied", "unsupported") -> pending.body["state"] as String
            remote != null && seen == null -> "conflict"
            else -> null
        }
        if (blocked != null) { journal.status(uid, blocked); return }
        guard.check()
        if (!ownMemberOnly()) { journal.status(uid, "paused"); return }
        val dependencies = listOfNotNull(controlItem, collection.asItem(), latest).toTypedArray()
        if (!proposalStillCurrent(edit)) { journal.status(uid, "conflict"); return }
        val writes = if (confirming) {
            val confirmed = requireNotNull(remote)
            confirmed.setContent(ReplicaWriter.operation(header, uid, requireNotNull(seen).body + ("state" to "queued")))
            arrayOf(confirmed)
        } else listOfNotNull(edit.placeholder, edit.op).toTypedArray()
        guard.check()
        items.transaction(writes, dependencies)
        guard.write(cache) {
            journal.status(uid, if (!confirming && pending.body["state"] == "needs-confirmation") "needs-confirmation" else "provider-pending")
        }
    }

    private fun proposalStillCurrent(edit: ReplicaJournal.Edit): Boolean {
        if (deletionSnapshot(edit.row) != edit.deletions) return false
        val current = calendar.queryEvents("${Events._ID}=?", arrayOf(edit.row.toString())).singleOrNull() ?: return false
        return (edit.deletions == "master" && edit.proposal.isEmpty()) ||
            ReplicaChanges.sameDeviceSnapshot(edit.proposal, current.content)
    }

    private fun acknowledge(uid: String, edit: ReplicaJournal.Edit, event: ExternalCalDavWire.Record.Event?, item: Item?, discard: Boolean) {
        val row = calendar.queryEvents("${Events._ID}=?", arrayOf(edit.row.toString())).singleOrNull()
        if (row == null) { journal.finish(uid); return }
        if (event == null || item == null || event.meta["epoch"] != epoch) { journal.status(uid, "conflict"); return }
        val replacement = if (event.meta["visibility"] == "live") {
            val data = parseEvent(event) ?: return
            LocalEvent(calendar, data, event.uid, event.meta["providerVersion"] as String)
        } else null
        // Only the staged proposal has a receipt. Keep a later edit as a separate draft,
        // including after a crash between clearing dirty bits and replacing the series.
        fun holdNewer() {
            val fresh = calendar.findById(edit.row)
            val draft = journal.holdAfterReceipt(uid, edit.row, event.uid, fresh.content, deletionSnapshot(edit.row))
            restoreDraftRow(draft)
        }
        if (!proposalStillCurrent(edit)) { holdNewer(); return }
        calendar.claimLinkedChanges(edit.row)
        if (!proposalStillCurrent(edit)) { holdNewer(); return }
        val existing = calendar.findByFilename(event.uid)
        // Older builds may already have projected a pending create into a different row.
        if (existing != null && existing.id != edit.row) {
            calendar.replaceLinkedIfClean(row, null, allowDeleted = true)
            journal.finish(uid)
            return
        }
        calendar.replaceLinkedIfClean(row, replacement, allowDeleted = true)
        if (replacement != null) {
            val stored = calendar.findByFilename(event.uid) ?: return
            val projection = stored.content
            if (!calendar.hasPendingUpload(requireNotNull(stored.id))) journal.saveBase(item, projection)
        }
        journal.finish(uid)
        journal.mark("row-${edit.row}", if (discard) "discarded" else "confirmed")
    }

    companion object {
        private val mutableOperationFields = setOf("state", "resultProviderVersion", "appliedAt")
    }
}
