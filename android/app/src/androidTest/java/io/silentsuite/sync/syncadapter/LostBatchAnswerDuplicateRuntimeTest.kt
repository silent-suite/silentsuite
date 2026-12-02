package io.silentsuite.sync.syncadapter

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentProviderClient
import android.content.ContentResolver
import android.content.Context
import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Reminders
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import at.bitfire.ical4android.TaskProvider
import com.etebase.client.Client
import com.etebase.client.Collection
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.externalcaldav.ExternalCalDavWire
import io.silentsuite.sync.externalcaldav.ReplicaMembership
import io.silentsuite.sync.externalcaldav.ReplicaJournal
import io.silentsuite.sync.externalcaldav.ReplicaWriter
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.utils.AndroidCompat
import io.silentsuite.sync.widgets.WidgetEventReader
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.net.URI
import java.time.Instant
import java.time.ZoneId
import java.util.TimeZone
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * A new item whose upload answer is lost after the server applied it. The real [CalendarSyncManager]
 * runs against the in-process [FakeEtebaseServer] (the app's [HttpClient.testInterceptor]);
 * [FakeEtebaseServer.loseAnswer] applies the upload and then drops the connection: the server has the
 * item, the device never heard so.
 *
 * SyncManager.prepareLocalItemForUpload writes the new item's uid A into the provider row before the
 * upload, and pushItems caches the item only after batch() returns. With the answer lost, A is on the
 * server but not in the cache, and the row stays dirty. The next run pushes before it lists. It used to
 * miss A in the cache and create a second item B, and the listing then brought A back as a second
 * event. Now a new item is kept on the device (EtebaseLocalCache.pendingCreateSave) until its upload is
 * confirmed, and the next run uploads that same item A again: a batch updates A when the server has it
 * and creates it when the server does not, so there is never a second item.
 */
@RunWith(AndroidJUnit4::class)
class LostBatchAnswerDuplicateRuntimeTest {
    @get:Rule
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private var fake = FakeEtebaseServer()
    private var fixtureSession: String? = null
    private val session get() = fixtureSession ?: defaultSession
    private val names = mutableSetOf<String>()
    private var previousMasterSync = true
    private var provider: ContentProviderClient? = null
    private val adapterAuthorities = TaskProvider.TASK_PROVIDERS.map { it.authority } +
        listOf(CalendarContract.AUTHORITY, App.addressBooksAuthority)

    private val server by lazy {
        com.etebase.client.Account.restore(Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
    }

    @Before fun setUp() {
        previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        ContentResolver.setMasterSyncAutomatically(false)
        HttpClient.testInterceptor = fake
        requestSyncDispatchOverride = { _, _, _ -> }
        provider = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
    }

    @After fun tearDown() {
        fake.releaseAll()
        fake.clearAnswers()
        val problems = mutableListOf<Throwable>()
        try {
            for (name in names) {
                val account = Account(name, App.accountType)
                runCatching {
                    provider?.delete(asSyncAdapter(Calendars.CONTENT_URI, account),
                        "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
                }.exceptionOrNull()?.let(problems::add)
                runCatching { removeAccount(account) }.exceptionOrNull()?.let(problems::add)
                runCatching {
                    EtebaseLocalCache.clearUserCache(context, name)
                    CollectionListRefresh.collectionLastFetchMap.keys.filter { it.startsWith("$name\u0000") }
                        .forEach { CollectionListRefresh.collectionLastFetchMap.remove(it) }
                }.exceptionOrNull()?.let(problems::add)
            }
        } finally {
            runCatching { provider?.let { if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) it.close() else @Suppress("DEPRECATION") it.release() } }
                .exceptionOrNull()?.let(problems::add)
            HttpClient.testInterceptor = null
            requestSyncDispatchOverride = null
            ContentResolver.setMasterSyncAutomatically(previousMasterSync)
        }
        problems.firstOrNull()?.let { throw it }
    }

    @Test fun anExistingInstallDiscoversLinkedCalendarsFromAnOldCursorAndKeepsNativeRows() {
        val generation = "existing-linked-discovery"
        val phase = InstrumentationRegistry.getArguments().getString("linkedDiscoveryPhase")
        val proof = context.getSharedPreferences("linked-discovery-fixture", Context.MODE_PRIVATE)
        val type = io.silentsuite.sync.externalcaldav.ExternalCalDavWire.COLLECTION_TYPE
        val oldTypes = "etebase.vcard,etebase.vevent,etebase.vtodo,etebase.md.note"
        @Suppress("DEPRECATION")
        val install = context.packageManager.getPackageInfo(context.packageName, 0)
        if (phase == "read") {
            val name = requireNotNull(proof.getString("account", null))
            val account = Account(name, App.accountType)
            names += name
            assertTrue(account in manager.getAccountsByType(account.type))
            assertEquals(proof.getLong("firstInstallTime", -1), install.firstInstallTime)
            val previousUpdate = proof.getLong("lastUpdateTime", -1)
            assertTrue("The target APK must be reinstalled in place before discovery", previousUpdate > 0 && install.lastUpdateTime > previousUpdate)
            val settings = AccountSettings(context, account)
            fixtureSession = requireNotNull(settings.etebaseSession)
            val colMgr = server.collectionManager
            // Restore only the synthetic remote side. The account, SDK cache, cursor and native
            // rows must all come from the writer process's on-device stores.
            val personalUid = requireNotNull(proof.getString("personal", null))
            val linkedUid = requireNotNull(proof.getString("linked", null))
            val oldCursor = requireNotNull(proof.getString("cursor", null))
            fake.restoreDiscoveryFixture(java.util.Base64.getDecoder().decode(requireNotNull(proof.getString("remote", null))))
            assertEquals(setOf(requireNotNull(proof.getString("item", null))), fake.itemUids(personalUid))
            val delta = colMgr.list(Constants.SYNCED_COLLECTION_TYPES, com.etebase.client.FetchOptions().stoken(oldCursor))
            assertTrue(delta.isDone && delta.data.isEmpty())
            assertEquals(oldCursor, delta.stoken)
            val cache = EtebaseLocalCache.getInstance(context, name)
            assertEquals(oldCursor, cache.loadStoken())
            assertEquals(oldTypes, AccountSettings.collectionListTypes(manager, account))
            assertEquals(personalUid, cache.collections(colMgr, type = Constants.ETEBASE_TYPE_CALENDAR).single().uid)
            assertTrue(cache.collections(colMgr, type = type).isEmpty())
            HttpClient.Builder(context, settings).setForeground(false).build().use {
                CollectionListRefresh.run(context, account, settings, it.okHttpClient, false, generation)
            }
            updateLocalCalendars(context, checkNotNull(provider), account, settings)
            assertEquals(linkedUid, cache.collections(colMgr, type = type).single().uid)
            val kept = requireNotNull(LocalCalendar.findByName(account, checkNotNull(provider), LocalCalendar.Factory, personalUid))
            assertEquals(proof.getLong("calendar", -1), kept.id)
            assertEquals(Row(proof.getLong("row", -1), proof.getString("item", null), "Existing event", 0), localRows(kept).single())
            assertEquals(CollectionListRefresh.discoveryTypesKey, AccountSettings.collectionListTypes(manager, account))
            check(proof.edit().clear().commit())
            return
        }
        val (account, personal, local) = syncedEmptyCalendar(generation)
        insertAsCalendarApp(local, "Existing event")
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        val before = localRows(local).single()
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        check(AccountSettings.writeCollectionListTypes(manager, account, oldTypes))
        val remote = server.collectionManager.create(type, ItemMetadata().apply { name = "Work" }, "")
        server.collectionManager.upload(remote)
        // The previous release really lists with its four-type filter. Its cursor postdates the
        // linked collection, while its inventory contains only the ordinary calendar.
        val old = server.collectionManager.list(oldTypes.split(",").toTypedArray(), com.etebase.client.FetchOptions())
        assertTrue(old.isDone)
        assertEquals(listOf(personal.uid), old.data.map { it.uid })
        val oldCursor = requireNotNull(old.stoken)
        cache.saveStoken(oldCursor)
        if (phase == "write") {
            val encoder = java.util.Base64.getEncoder()
            val remoteBodies = fake.snapshotDiscoveryFixture(personal.uid, remote.uid)
            check(proof.edit().putString("account", account.name).putString("cursor", oldCursor)
                .putString("remote", encoder.encodeToString(remoteBodies))
                .putString("personal", personal.uid).putString("linked", remote.uid)
                .putLong("firstInstallTime", install.firstInstallTime).putLong("lastUpdateTime", install.lastUpdateTime)
                .putLong("calendar", local.id).putLong("row", before.id).putString("item", before.syncId).commit())
            names.remove(account.name) // the separate reader owns cleanup
            return
        }
        val settings = AccountSettings(context, account)
        val client = checkNotNull(provider)
        fun restartRefresh() {
            CollectionListRefresh.collectionLastFetchMap.remove("${account.name}\u0000$generation")
            HttpClient.Builder(context, settings).setForeground(false).build().use {
                CollectionListRefresh.run(context, account, settings, it.okHttpClient, false, generation)
            }
            updateLocalCalendars(context, client, account, settings)
        }
        assertEquals(oldCursor, cache.loadStoken())
        repeat(2) {
            restartRefresh()
            assertEquals(remote.uid, cache.collections(server.collectionManager, type = type).single().uid)
            assertEquals(CollectionListRefresh.discoveryTypesKey, AccountSettings.collectionListTypes(manager, account))
            val restored = checkNotNull(LocalCalendar.findByName(account, client, LocalCalendar.Factory, personal.uid))
            assertEquals(local.id, restored.id)
            assertEquals(before, localRows(restored).single())
        }
        assertFalse(type in Constants.COLLECTION_TYPES)
    }

    private data class LinkedFixture(val account: Account, val calendar: LocalCalendar, val remote: Collection,
        val header: ExternalCalDavWire.ReplicaHeader, val item: com.etebase.client.Item, val frame: ByteArray)

    private fun linkedCalendar(generation: String, meeting: Boolean = false): LinkedFixture {
        val account = newAccount(generation)
        val manager = server.collectionManager
        val remote = manager.create(ExternalCalDavWire.COLLECTION_TYPE, ItemMetadata().apply { name = "Work" }, "")
        val items = manager.getItemManager(remote)
        val control = items.create(ItemMetadata(), "")
        val connection = java.util.UUID.randomUUID().toString()
        val header = ExternalCalDavWire.ReplicaHeader(connection, control.uid)
        remote.setContent(ReplicaWriter.json(mapOf("v" to 1, "connectionId" to connection, "controlUid" to control.uid)))
        manager.upload(remote)
        fake.setMembers(remote.uid, listOf(AccountSettings(context, account).username() to 1L))
        val shared = mapOf("v" to 1, "connectionId" to connection, "epoch" to 1)
        val caps = listOf("read", "create", "update", "delete").associateWith { true }
        val ctl = shared + mapOf("capabilities" to caps, "ownerHostId" to java.util.UUID.randomUUID().toString(),
            "sourceKey" to "a".repeat(64), "state" to "active", "lastConfirmedExchange" to null)
        control.setContent(ReplicaWriter.frame(header, control.uid, shared + ("externalKind" to "control"),
            ReplicaWriter.json(ctl).toByteArray()))
        val item = items.create(ItemMetadata(), "")
        val raw = listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:synthetic", "X-PROVIDER:preserve",
            "BEGIN:VEVENT", "UID:event@example.invalid", "DTSTART:20300301T120000Z", "DTEND:20300301T130000Z",
            "DTSTAMP:20300301T100000Z", "SUMMARY:Workshop") +
            (if (meeting) listOf("ORGANIZER:mailto:owner@example.invalid", "ATTENDEE:mailto:guest@example.invalid") else emptyList()) +
            listOf("END:VEVENT", "END:VCALENDAR")
        val frame = ReplicaWriter.frame(header, item.uid, shared + mapOf("externalKind" to "event",
            "capabilities" to caps, "visibility" to "live", "providerVersion" to java.util.UUID.randomUUID().toString()),
            raw.joinToString("\r\n", postfix = "\r\n").toByteArray())
        item.setContent(frame)
        items.transaction(arrayOf(control, item))
        val settings = AccountSettings(context, account)
        HttpClient.Builder(context, settings).setForeground(false).build().use {
            CollectionListRefresh.run(context, account, settings, it.okHttpClient, true, generation)
        }
        updateLocalCalendars(context, checkNotNull(provider), account, settings)
        val local = requireNotNull(LocalCalendar.findByName(account, checkNotNull(provider), LocalCalendar.Factory, remote.uid))
        assertTrue(local.linked)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        assertEquals(listOf("Workshop"), localRows(local).map { it.title })
        return LinkedFixture(account, local, remote, header, item, frame)
    }

    private fun linkedOps(f: LinkedFixture): List<ExternalCalDavWire.Record.Operation> {
        val items = server.collectionManager.getItemManager(f.remote)
        return fake.itemUids(f.remote.uid).mapNotNull { ExternalCalDavWire.readReplicaRecord(f.header,
            items.fetch(it)) as? ExternalCalDavWire.Record.Operation }
    }

    private fun linkedJournal(f: LinkedFixture, generation: String): ReplicaJournal {
        val cache = EtebaseLocalCache.getInstance(context, f.account.name)
        return ReplicaJournal(cache.replicaJournalFile(fake.baseUrl.toHttpUrl().toString(), generation, f.remote.uid),
            server.collectionManager.getItemManager(f.remote))
    }

    private fun providerEvent(f: LinkedFixture) =
        ExternalCalDavWire.readReplicaRecord(f.header, f.item) as ExternalCalDavWire.Record.Event

    private fun revise(f: LinkedFixture, item: com.etebase.client.Item, body: String): String {
        val version = java.util.UUID.randomUUID().toString()
        item.setContent(ReplicaWriter.frame(f.header, item.uid, providerEvent(f).meta + ("providerVersion" to version),
            body.toByteArray()))
        return version
    }

    private fun applyReceipt(f: LinkedFixture, op: ExternalCalDavWire.Record.Operation, body: String) {
        val items = server.collectionManager.getItemManager(f.remote)
        val event = items.fetch(op.body["eventUid"] as String)
        val version = revise(f, event, body)
        val receipt = items.fetch(op.uid)
        receipt.setContent(ReplicaWriter.operation(f.header, receipt.uid, op.body + mapOf(
            "state" to "applied", "appliedAt" to "2030-03-01T10:00:00Z", "resultProviderVersion" to version)))
        items.transaction(arrayOf(event, receipt))
    }

    @Test fun anAppliedLinkedEditProjectsOnceAndLaterProviderRefreshesStayClean() {
        val gen = "linked-applied"
        val f = linkedCalendar(gen)
        val original = ExternalCalDavWire.calendarText(providerEvent(f).body)
        assertEquals(1, editAsCalendarApp(localRows(f.calendar).single().id, "Revised"))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val op = linkedOps(f).single()
        applyReceipt(f, op, original.replace("SUMMARY:Workshop", "SUMMARY:Revised"))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val accepted = localRows(f.calendar).single()
        assertEquals("Revised", accepted.title)
        assertEquals(0L, accepted.dirty)
        assertEquals(f.item.uid, accepted.syncId)
        linkedJournal(f, gen).use {
            assertNull(it.edit(op.uid))
            assertTrue(it.keys("drafts").isEmpty())
        }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        assertEquals(accepted, localRows(f.calendar).single())
        val items = server.collectionManager.getItemManager(f.remote)
        val refreshed = items.fetch(f.item.uid)
        revise(f, refreshed, original.replace("SUMMARY:Workshop", "SUMMARY:Provider revision"))
        items.transaction(arrayOf(refreshed))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val next = localRows(f.calendar).single()
        assertEquals("Provider revision", next.title)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        assertEquals(next, localRows(f.calendar).single())
        assertEquals(op.uid, linkedOps(f).single().uid)
    }

    @Test fun aCreateReceiptPreservesANewerDeviceEditWithoutDuplicatingTheNativeEvent() {
        val gen = "linked-create-receipt"
        val f = linkedCalendar(gen)
        val id = insertAsCalendarApp(f.calendar, "First proposal")
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val op = linkedOps(f).single()
        val target = op.body["eventUid"] as String
        assertEquals(target, localRows(f.calendar).single { it.id == id }.syncId)
        linkedJournal(f, gen).use { assertTrue(it.statusIf(op.uid, "needs-confirmation", "confirm-requested")) }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val queued = linkedOps(f).single()
        assertEquals("queued", queued.body["state"])
        val component = String(java.util.Base64.getDecoder().decode(queued.body["createVevent"] as String), Charsets.UTF_8)
        assertEquals(1, editAsCalendarApp(id, "Newer device edit"))
        applyReceipt(f, queued, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:synthetic\r\n${component}END:VCALENDAR\r\n")
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val accepted = localRows(f.calendar).single { it.syncId == target }
        assertEquals("First proposal", accepted.title)
        assertEquals(0L, accepted.dirty)
        linkedJournal(f, gen).use {
            assertNull(it.edit(op.uid))
            val draft = requireNotNull(it.draft(it.keys("drafts").single()))
            assertEquals(target, draft.target)
            assertEquals("conflict", draft.reason)
            assertTrue(draft.proposal.contains("SUMMARY:Newer device edit"))
        }
        repeat(2) {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
            assertEquals(accepted, localRows(f.calendar).single { it.syncId == target })
            assertEquals(2, localRows(f.calendar).size)
            assertEquals(op.uid, linkedOps(f).single().uid)
        }
    }

    @Test fun aMeetingDraftSurvivesRefreshAndAMalformedEventCannotBlockItsSibling() {
        val gen = "linked-held-meeting"
        val f = linkedCalendar(gen, meeting = true)
        assertEquals(1, editAsCalendarApp(localRows(f.calendar).single().id, "Device meeting"))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val original = ExternalCalDavWire.calendarText(providerEvent(f).body)
        val items = server.collectionManager.getItemManager(f.remote)
        val meeting = items.fetch(f.item.uid)
        revise(f, meeting, original.replace("SUMMARY:Workshop", "SUMMARY:Provider meeting"))
        items.transaction(arrayOf(meeting))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val before = localRows(f.calendar).single()
        assertEquals("Provider meeting", before.title)
        val broken = items.fetch(f.item.uid)
        revise(f, broken, original.replace("DTSTART:20300301T120000Z\r\n", ""))
        val sibling = items.create(ItemMetadata(), "")
        revise(f, sibling, original.replace("event@example.invalid", "sibling@example.invalid").replace("SUMMARY:Workshop", "SUMMARY:Sibling"))
        items.transaction(arrayOf(broken, sibling))
        repeat(2) {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
            val rows = localRows(f.calendar)
            assertEquals(before, rows.single { it.syncId == f.item.uid })
            assertEquals("Sibling", rows.single { it.syncId == sibling.uid }.title)
            assertTrue(linkedOps(f).isEmpty())
        }
        val damaged = items.fetch(f.item.uid)
        // Keep the validated live-event header and truncate the calendar's closing line.
        damaged.setContent(damaged.content.copyOf(damaged.content.size - "END:VCALENDAR\r\n".length))
        val changedSibling = items.fetch(sibling.uid)
        revise(f, changedSibling, original.replace("event@example.invalid", "sibling@example.invalid")
            .replace("SUMMARY:Workshop", "SUMMARY:Updated sibling"))
        items.transaction(arrayOf(damaged, changedSibling))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        assertEquals(before, localRows(f.calendar).single { it.syncId == f.item.uid })
        assertEquals("Updated sibling", localRows(f.calendar).single { it.syncId == sibling.uid }.title)
        linkedJournal(f, gen).use {
            val uid = it.keys("drafts").single()
            val draft = requireNotNull(it.draft(uid))
            assertEquals("unsupported", draft.reason)
            assertTrue(draft.proposal.contains("SUMMARY:Device meeting"))
            assertTrue(it.discardDraft(uid))
            assertFalse(it.discardDraft(uid))
        }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        assertEquals(before, localRows(f.calendar).single { it.syncId == f.item.uid })
    }

    @Test fun aMovedNativeProjectionKeepsTheOriginalAndCannotUploadFromItsDestination() {
        val gen = "linked-moved"
        val f = linkedCalendar(gen)
        val manager = server.collectionManager
        val remote = manager.create(Constants.ETEBASE_TYPE_CALENDAR, ItemMetadata().apply { name = "Personal" }, "")
        manager.upload(remote)
        val client = requireNotNull(provider)
        val settings = AccountSettings(context, f.account)
        HttpClient.Builder(context, settings).setForeground(false).build().use {
            CollectionListRefresh.run(context, f.account, settings, it.okHttpClient, true, gen)
        }
        updateLocalCalendars(context, client, f.account, settings)
        val destination = requireNotNull(LocalCalendar.findByName(f.account, client, LocalCalendar.Factory, remote.uid))
        // Seed the result of an in-place move. Providers differ on whether clients can
        // directly UPDATE CALENDAR_ID. Only the surviving source marker proves origin.
        val old = localRows(f.calendar).single()
        val moved = insertAsCalendarApp(destination, "Moved on device")
        assertEquals(1, client.update(asSyncAdapter(ContentUris.withAppendedId(Events.CONTENT_URI, moved), f.account),
            ContentValues().apply {
                put(Events._SYNC_ID, f.item.uid)
                put(io.silentsuite.sync.resource.LocalEvent.COLUMN_LINKED_ORIGIN, "linked-v1:" + f.remote.uid)
            }, null, null))
        assertEquals(1, client.delete(asSyncAdapter(ContentUris.withAppendedId(Events.CONTENT_URI, old.id), f.account), null, null))
        repeat(2) {
            assertTrue(f.calendar.hasMovedLinkedRows())
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, destination))
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
            assertTrue(liveServerItems(remote).isEmpty())
            assertTrue(linkedOps(f).isEmpty())
            assertEquals("Workshop", localRows(f.calendar).single().title)
            assertEquals("Moved on device", localRows(destination).single().title)
        }
        assertEquals(1, context.contentResolver.delete(ContentUris.withAppendedId(Events.CONTENT_URI, moved), null, null))
        assertFalse(f.calendar.hasMovedLinkedRows())
    }

    @Test fun aLinkedEditWhoseTransactionAnswerIsLostKeepsItsOperationAndProviderBytes() {
        val f = linkedCalendar("linked-retry")
        val id = localRows(f.calendar).single().id
        assertEquals(1, editAsCalendarApp(id, "New title"))
        fake.loseAnswer("POST", Regex("collection/${f.remote.uid}/item/transaction/"))
        assertEquals(SyncManager.ProviderOutcome.FAILURE, sync(f.account, f.calendar))
        val op = linkedOps(f).single()
        assertEquals("queued", op.body["state"])
        assertEquals(listOf(mapOf("field" to "SUMMARY", "before" to "Workshop", "after" to "New title")), op.body["changes"])
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        assertEquals(op.uid, linkedOps(f).single().uid)
        val items = server.collectionManager.getItemManager(f.remote)
        org.junit.Assert.assertArrayEquals(f.frame, items.fetch(f.item.uid).content)
        assertEquals("New title", localRows(f.calendar).single().title)
    }

    @Test fun aLinkedDeleteWaitsForConfirmationAndASchedulingObjectCannotQueueADelete() {
        for (meeting in listOf(false, true)) {
            val gen = "linked-delete-$meeting"
            val f = linkedCalendar(gen, meeting)
            val row = localRows(f.calendar).single()
            assertEquals(1, context.contentResolver.delete(ContentUris.withAppendedId(Events.CONTENT_URI, row.id), null, null))
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
            val items = server.collectionManager.getItemManager(f.remote)
            if (meeting) assertTrue(linkedOps(f).isEmpty())
            else {
                val op = linkedOps(f).single()
                assertEquals("needs-confirmation", op.body["state"])
                val cache = EtebaseLocalCache.getInstance(context, f.account.name)
                ReplicaJournal(cache.replicaJournalFile(fake.baseUrl.toHttpUrl().toString(), gen, f.remote.uid), items).use {
                    assertTrue(it.statusIf(op.uid, "needs-confirmation", "confirm-requested"))
                }
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
                assertEquals("queued", linkedOps(f).single().body["state"])
            }
            org.junit.Assert.assertArrayEquals(f.frame, items.fetch(f.item.uid).content)
        }
    }

    @Test fun aNativeInsertNeedsConfirmationAndARevokedCreatePermissionKeepsItsDraft() {
        val gen = "linked-native-insert"
        val f = linkedCalendar(gen)
        val row = insertAsCalendarApp(f.calendar, "Local proposal")
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val op = linkedOps(f).single()
        assertEquals("create", op.body["action"])
        assertEquals("needs-confirmation", op.body["state"])
        val items = server.collectionManager.getItemManager(f.remote)
        val target = op.body["eventUid"] as String
        val placeholder = ExternalCalDavWire.readReplicaRecord(f.header, items.fetch(target)) as ExternalCalDavWire.Record.Event
        assertEquals("pending", placeholder.meta["visibility"])
        assertTrue(placeholder.body.isEmpty())
        val ctl = items.fetch(f.header.controlUid)
        val control = ExternalCalDavWire.readReplicaRecord(f.header, ctl) as ExternalCalDavWire.Record.Control
        val reduced = mapOf("read" to true, "create" to false, "update" to false, "delete" to false)
        ctl.setContent(ReplicaWriter.frame(f.header, ctl.uid, control.meta,
            ReplicaWriter.json(control.body + ("capabilities" to reduced)).toByteArray()))
        items.transaction(arrayOf(ctl))
        val cache = EtebaseLocalCache.getInstance(context, f.account.name)
        val file = cache.replicaJournalFile(fake.baseUrl.toHttpUrl().toString(), gen, f.remote.uid)
        ReplicaJournal(file, items).use { assertTrue(it.statusIf(op.uid, "needs-confirmation", "confirm-requested")) }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        assertEquals("needs-confirmation", linkedOps(f).single().body["state"])
        ReplicaJournal(file, items).use { assertEquals("denied", it.edit(op.uid)?.status) }
        assertEquals("Local proposal", localRows(f.calendar).single { it.id == row }.title)
        org.junit.Assert.assertArrayEquals(f.frame, items.fetch(f.item.uid).content)
        verifyLocalMembershipRetirement(f, gen, row)
    }

    private fun verifyLocalMembershipRetirement(f: LinkedFixture, gen: String, pendingRow: Long) {
        val manager = server.collectionManager
        val cache = EtebaseLocalCache.getInstance(context, f.account.name)
        val settings = AccountSettings(context, f.account)
        val directory = cache.replicaDirectory(fake.baseUrl.toHttpUrl().toString(), gen)
        val client = requireNotNull(provider)
        fun refresh() = HttpClient.Builder(context, settings).setForeground(false).build().use {
            CollectionListRefresh.run(context, f.account, settings, it.okHttpClient, true, gen)
        }
        // An explicitly disconnected host still has a membership and retains its local replica.
        val items = manager.getItemManager(f.remote)
        val ctl = items.fetch(f.header.controlUid)
        val control = ExternalCalDavWire.readReplicaRecord(f.header, ctl) as ExternalCalDavWire.Record.Control
        ctl.setContent(ReplicaWriter.frame(f.header, ctl.uid, control.meta,
            ReplicaWriter.json(control.body + ("state" to "disconnected")).toByteArray()))
        items.transaction(arrayOf(ctl))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(f.account, f.calendar))
        val before = localRows(f.calendar)
        assertEquals(2, before.size)
        ReplicaMembership(directory).use { assertFalse(it.removed(f.remote.uid)) }
        fake.answer("POST", Regex("collection/list_multi/"), null)
        assertTrue(runCatching { refresh() }.isFailure)
        fake.clearAnswers()
        assertEquals(before, localRows(f.calendar))
        ReplicaMembership(directory).use { assertFalse(it.removed(f.remote.uid)) }

        fake.stalledCollectionList = FakeEtebaseServer.Stall.SAME_CURSOR
        try {
            assertTrue(runCatching { refresh() }.isFailure)
            assertEquals(before, localRows(f.calendar))
            ReplicaMembership(directory).use { assertFalse(it.removed(f.remote.uid)) }
        } finally { fake.stalledCollectionList = null }

        // Two Android accounts can legitimately project the same SDK UID on this device.
        val other = newAccount("separate-membership")
        LocalCalendar.create(other, client, cache.collectionGet(manager, f.remote.uid))
        val otherCalendar = requireNotNull(LocalCalendar.findByName(other, client, LocalCalendar.Factory, f.remote.uid))
        insertAsCalendarApp(otherCalendar, "Other account draft")
        val unrelated = localRows(otherCalendar)

        val pendingUri = asSyncAdapter(ContentUris.withAppendedId(Events.CONTENT_URI, pendingRow), f.account)
        assertEquals(1, client.update(pendingUri, ContentValues().apply {
            put(Events.TITLE, "Later local proposal")
            put(Events.DIRTY, 1)
        }, null, null))
        fake.removeMembership(f.remote.uid)
        val firstRequest = fake.requests.size
        refresh()
        val exchange = fake.requests.drop(firstRequest)
        assertTrue(exchange.isNotEmpty())
        assertTrue(exchange.all { it.startsWith("POST collection/list_multi/") })
        assertTrue(localRows(f.calendar).isEmpty())
        assertEquals(unrelated, localRows(otherCalendar))
        val file = cache.replicaJournalFile(fake.baseUrl.toHttpUrl().toString(), gen, f.remote.uid)
        assertTrue(cache.collections(manager).none { it.uid == f.remote.uid })
        // Re-open both stores as after process death. Recovery needs no collection fetch.
        val requests = fake.requests.size
        ReplicaMembership(directory).use { links ->
            assertTrue(links.removed(f.remote.uid))
            links.retire(f.account, client, manager)
            val archived = requireNotNull(links.recoveryCollection(manager, f.remote.uid))
            ReplicaJournal(file, manager.getItemManager(archived)).use { journal ->
                assertTrue(journal.keys("edits").isEmpty())
                assertTrue(journal.keys("records").isEmpty())
                val drafts = journal.keys("drafts").associateWith { requireNotNull(journal.draft(it)) }
                assertTrue(drafts.values.any { it.proposal.contains("SUMMARY:Local proposal") })
                assertTrue(drafts.values.any { it.proposal.contains("SUMMARY:Later local proposal") })
                for (id in drafts.keys) assertTrue(journal.discardDraft(id))
            }
        }
        assertEquals(requests, fake.requests.size)
        assertEquals(unrelated, localRows(otherCalendar))

        // A restart with an unfinished native cleanup must drain it before the next
        // network request. Seed an unsent local row after the first cleanup to stand
        // for the remaining work, then run with the authenticated inventory offline.
        val local = requireNotNull(client.insert(f.calendar.eventsSyncURI(), ContentValues().apply {
            put(Events.CALENDAR_ID, f.calendar.id)
            put(Events.DTSTART, EVENT_START)
            put(Events.DTEND, EVENT_START + 3_600_000L)
            put(Events.EVENT_TIMEZONE, "UTC")
            put(Events.TITLE, "Remaining draft")
            put(Events.DIRTY, 1)
        }))
        assertTrue(ContentUris.parseId(local) > 0L)
        fake.answer("POST", Regex("collection/list_multi/"), 500)
        try { assertTrue(runCatching { refresh() }.isFailure) } finally { fake.clearAnswers() }
        assertTrue(localRows(f.calendar).isEmpty())
        ReplicaMembership(directory).use { links ->
            assertTrue(links.removed(f.remote.uid))
            val archived = requireNotNull(links.recoveryCollection(manager, f.remote.uid))
            ReplicaJournal(file, manager.getItemManager(archived)).use { journal ->
                val key = journal.keys("drafts").single()
                assertTrue(requireNotNull(journal.draft(key)).proposal.contains("Remaining draft"))
                assertTrue(journal.discardDraft(key))
            }
        }
        assertEquals(unrelated, localRows(otherCalendar))
        // A pre-index journal may be all that remains of the original collection.
        val legacy = File(directory, "legacy-test").apply { check(mkdirs() || isDirectory) }
        val legacyFile = File(legacy, f.remote.uid + ".db")
        val oldDraft = ReplicaJournal(legacyFile, items).use {
            it.hold(12L, null, "original device snapshot", "", "unsupported").also(it::detachDraft)
        }
        ReplicaMembership(legacy).use { links ->
            links.confirmRemoval(cache, manager, f.remote.uid)
            val key = requireNotNull(links.recoveryCollection(manager, f.remote.uid))
            assertTrue(key.uid != f.remote.uid)
            ReplicaJournal(legacyFile, manager.getItemManager(key), localKey = true).use { journal ->
                assertEquals("", requireNotNull(journal.draft(oldDraft)).proposal)
                journal.holdRemoved(13L, null, "later device snapshot", "")
                journal.retire()
            }
            // A positive listing permits a fresh sync. A pending pre-removal edit
            // never returns to the dispatch queue when the collection key returns.
            links.listed(manager, f.remote)
            links.retire(f.account, client, manager)
            assertFalse(links.removed(f.remote.uid))
            ReplicaJournal(legacyFile, items).use { journal ->
                val drafts = journal.keys("drafts").map { requireNotNull(journal.draft(it)).proposal }.toSet()
                assertEquals(setOf("original device snapshot", "later device snapshot"), drafts)
                assertTrue(journal.keys("edits").isEmpty())
            }
        }
    }

    /** CONTROL: a creation whose answer arrives makes one server item and one local event, stable on resync. */
    @Test fun controlACreationWithItsAnswerMakesOneItemAndOneEvent() {
        val (account, remote, local) = syncedEmptyCalendar("lost-batch-control")
        insertAsCalendarApp(local, "Dentist")

        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))

        assertEquals("one server item", 1, liveServerItems(remote).size)
        assertEquals("one local event: ${localRows(local)}", 1, localRows(local).size)
    }

    @Test fun nativeCalendarSyncReminderAndWidgetReadWithWebCalendarOffAndOn() {
        // The OkHttp interceptor owns every request to this fixture, including requests using the hosted URI.
        fake = FakeEtebaseServer("https://server.silentsuite.io/")
        HttpClient.testInterceptor = fake
        fixtureSession = signUpFixture(fake)
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        WebAppActivity.assetsOverride = instrumentation.context.assets
        val creationId = "native-with-web"
        val calendar = WebCalendar.get()
        val (account, remote, local) = syncedEmptyCalendar(creationId)
        val row = ExactAccountIdentity(account.type, account.name, creationId)
        try {
            assertTrue(AccountSettings.writeWidgetsEnabled(manager, account, true))
            val eventId = insertAsCalendarApp(local, "Native reminder")
            checkNotNull(context.contentResolver.insert(Reminders.CONTENT_URI, ContentValues().apply {
                put(Reminders.EVENT_ID, eventId)
                put(Reminders.MINUTES, 10)
                put(Reminders.METHOD, Reminders.METHOD_ALERT)
            }))
            val widgetDay = Instant.ofEpochMilli(EVENT_START).atZone(ZoneId.systemDefault()).toLocalDate()
            fun verifyNativeCalendar(title: String) {
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
                val remoteContent = serverContent(remote, liveServerItems(remote).single())
                assertTrue(remoteContent.contains("BEGIN:VALARM"))
                assertTrue(remoteContent.contains("SUMMARY:$title"))
                val found = WidgetEventReader.read(context, widgetDay, 1)
                assertFalse(found.failed)
                assertEquals(title, found.days.flatMap { it.events }
                    .single { it.accountName == account.name && it.eventId == eventId }.title)
                context.contentResolver.query(Reminders.CONTENT_URI, arrayOf(Reminders.MINUTES, Reminders.METHOD),
                    "${Reminders.EVENT_ID}=?", arrayOf(eventId.toString()), null).use { reminders ->
                    val reminder = checkNotNull(reminders)
                    assertTrue(reminder.moveToFirst())
                    assertEquals(10, reminder.getInt(0))
                    assertEquals(Reminders.METHOD_ALERT, reminder.getInt(1))
                }
            }
            assertNull(calendar.enabledProfile(row))
            verifyNativeCalendar("Native reminder")
            instrumentation.runOnMainSync {
                if (calendar.availability(row) == WebCalendar.Availability.UNSUPPORTED_WEBVIEW)
                    assertFalse(calendar.enable(row))
                else {
                    assertTrue(calendar.enable(row))
                    assertTrue(calendar.enabledProfile(row) != null)
                }
            }
            assertEquals(1, editAsCalendarApp(eventId, "Native reminder updated"))
            verifyNativeCalendar("Native reminder updated")
        } finally {
            instrumentation.runOnMainSync {
                calendar.beginChoice(row)?.let { checkNotNull(calendar.settleChoice(it, delete = true)) }
            }
            WebAppActivity.assetsOverride = null
        }
    }

    /** CONTROL: an already-cached edit whose answer is lost reuses its item, so no duplicate appears. */
    @Test fun controlACachedEditWithALostAnswerReusesItsItem() {
        val (account, remote, local) = syncedEmptyCalendar("lost-batch-edit")
        val id = insertAsCalendarApp(local, "Dentist")
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        val itemUid = liveServerItems(remote).single()

        editAsCalendarApp(id, "Dentist (moved)")
        fake.loseAnswer("POST", batchOf(remote.uid))
        assertEquals("the lost answer fails the run", SyncManager.ProviderOutcome.FAILURE, sync(account, local))
        assertEquals("the scripted loss was used", 0, fake.pendingAnswers())
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))

        assertEquals("still the one original item", listOf(itemUid), liveServerItems(remote))
        assertEquals("one local event: ${localRows(local)}", 1, localRows(local).size)
    }

    /** A new event whose batch() answer is lost after the server applied it is not created twice. */
    @Test fun aNewEventWhoseBatchAnswerIsLostIsNotDuplicated() {
        val (account, remote, local) = syncedEmptyCalendar("lost-batch-create")
        val id = insertAsCalendarApp(local, "Dentist")
        val committed = loseTheCreationAnswer(account, remote, local)
        editAsCalendarApp(id, "Dentist (moved)")

        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))

        val items = liveServerItems(remote)
        val rows = localRows(local)
        val icalUids = items.map { serverEventUid(remote, it) }
        assertEquals("one server item for one event; items=$items iCalendar UIDs=$icalUids", 1, items.size)
        assertEquals("one local event; rows=$rows", 1, rows.size)
        assertEquals("the local event keeps item A", committed, rows.single().syncId)
        assertEquals("the local event is uploaded", 0L, rows.single().dirty)
        assertEquals("the server holds only item A", setOf(committed), fake.itemUids(remote.uid))
        assertTrue("item A has the edit made after the loss",
            serverContent(remote, committed).lineSequence().any { it.trim() == "SUMMARY:Dentist (moved)" })
        assertTrue("the kept copy of A is gone once A is cached", committed !in pendingCreates())
    }

    /** A new event deleted on the device after its creation answer was lost is deleted on the server too. */
    @Test fun aNewEventDeletedAfterItsBatchAnswerWasLostIsDeletedOnTheServer() {
        val (account, remote, local) = syncedEmptyCalendar("lost-batch-delete")
        val id = insertAsCalendarApp(local, "Dentist")
        val committed = loseTheCreationAnswer(account, remote, local)

        context.contentResolver.delete(ContentUris.withAppendedId(Events.CONTENT_URI, id), null, null)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))

        assertEquals("no live server item", emptyList<String>(), liveServerItems(remote))
        assertEquals("item A itself was deleted, no other item made", setOf(committed), fake.itemUids(remote.uid))
        assertTrue("no local event: ${localRows(local)}", localRows(local).isEmpty())
        assertTrue("the kept copy of A is gone once its deletion is uploaded", committed !in pendingCreates())
    }

    /** A new event whose upload never reached the server is uploaded on the next run as the same item, once. */
    @Test fun aNewEventWhoseUploadNeverArrivedIsUploadedOnce() {
        val (account, remote, local) = syncedEmptyCalendar("lost-batch-unsent")
        insertAsCalendarApp(local, "Dentist")

        fake.answer("POST", batchOf(remote.uid), code = null)
        assertEquals("the dropped upload fails the run", SyncManager.ProviderOutcome.FAILURE, sync(account, local))
        assertEquals("the scripted drop was used", 0, fake.pendingAnswers())
        assertTrue("nothing reached the server", fake.itemUids(remote.uid).isEmpty())
        val unsent = checkNotNull(localRows(local).single().syncId) { "the row carries the unsent item's uid" }

        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sync(account, local))

        val items = liveServerItems(remote)
        val rows = localRows(local)
        assertEquals("the same item was uploaded, once; items=$items", listOf(unsent), items)
        assertEquals("one local event; rows=$rows", 1, rows.size)
        assertEquals("the local event names the uploaded item", unsent, rows.single().syncId)
        assertEquals("the local event is uploaded", 0L, rows.single().dirty)
        assertTrue("the kept copy is gone once the item is cached", unsent !in pendingCreates())
    }

    // ---- fixture ----

    /** Uploads the calendar's one new event with its answer lost, and returns the item uid the server keeps. */
    private fun loseTheCreationAnswer(account: Account, remote: Collection, local: LocalCalendar): String {
        fake.loseAnswer("POST", batchOf(remote.uid))
        assertEquals("the lost answer fails the run", SyncManager.ProviderOutcome.FAILURE, sync(account, local))
        assertEquals("the scripted loss was used", 0, fake.pendingAnswers())
        val committed = liveServerItems(remote)
        assertEquals("the server applied the creation (item A)", 1, committed.size)
        val afterLoss = localRows(local).single()
        assertEquals("the row already carries A as its file name", committed.single(), afterLoss.syncId)
        val marker = checkNotNull(checkNotNull(provider).query(
            asSyncAdapter(ContentUris.withAppendedId(Events.CONTENT_URI, afterLoss.id), local.account),
            arrayOf(Events.SYNC_DATA2), null, null, null,
        )).use {
            check(it.moveToFirst())
            it.getString(0)
        }
        assertTrue("the row is still queued for upload", afterLoss.dirty != 0L ||
            marker?.startsWith(io.silentsuite.sync.resource.UPLOAD_MARKER_PREFIX) == true)
        assertTrue("A is kept on the device until its upload is confirmed", committed.single() in pendingCreates())
        return committed.single()
    }

    /** The item uids of every new item kept on the device until its upload is confirmed, all accounts. */
    private fun pendingCreates(): List<String> =
        File(context.noBackupFilesDir, "etebase-pending-creates").walkTopDown().filter { it.isFile }.map { it.name }.toList()

    private fun serverContent(calendar: Collection, itemUid: String): String {
        val itemMgr = server.collectionManager.getItemManager(server.collectionManager.fetch(calendar.uid))
        return String(itemMgr.fetch(itemUid).content, Charsets.UTF_8)
    }

    private data class Row(val id: Long, val syncId: String?, val title: String?, val dirty: Long)

    private fun batchOf(calendarUid: String) = Regex(Regex.escape("collection/$calendarUid/item/batch/"))

    private fun syncedEmptyCalendar(generation: String): Triple<Account, Collection, LocalCalendar> {
        val colMgr = server.collectionManager
        val remote = colMgr.create(Constants.ETEBASE_TYPE_CALENDAR, ItemMetadata().apply { name = "Personal" }, "")
        colMgr.upload(remote)
        val account = newAccount(generation)
        val settings = AccountSettings(context, account)
        HttpClient.Builder(context, settings).setForeground(false).build().use {
            CollectionListRefresh.run(context, account, settings, it.okHttpClient, forceRefresh = true, creationId = generation)
        }
        val cached = EtebaseLocalCache.getInstance(context, account.name).let { synchronized(it) { it.collectionGet(colMgr, remote.uid) } }
        LocalCalendar.create(account, checkNotNull(provider), cached)
        val local = checkNotNull(LocalCalendar.findByName(account, checkNotNull(provider), LocalCalendar.Factory, remote.uid))
        assertEquals("the first sync succeeds", SyncManager.ProviderOutcome.SUCCESS, sync(account, local))
        return Triple(account, remote, local)
    }

    private fun sync(account: Account, calendar: LocalCalendar): SyncManager.ProviderOutcome =
        CalendarSyncManager(context, account, AccountSettings(context, account), Bundle(), CalendarContract.AUTHORITY, SyncResult(),
            calendar, fake.baseUrl.toHttpUrl()).use { it.performSync() }

    /** A new event as a calendar app inserts it (not as the sync adapter), so it is dirty with no file name. */
    private fun insertAsCalendarApp(calendar: LocalCalendar, title: String): Long {
        val start = EVENT_START
        val uri = checkNotNull(context.contentResolver.insert(Events.CONTENT_URI, ContentValues().apply {
            put(Events.CALENDAR_ID, calendar.id)
            put(Events.TITLE, title)
            put(Events.DTSTART, start)
            put(Events.DTEND, start + 3_600_000L)
            put(Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
        }))
        return ContentUris.parseId(uri)
    }

    private fun editAsCalendarApp(eventId: Long, title: String) = context.contentResolver.update(
        ContentUris.withAppendedId(Events.CONTENT_URI, eventId), ContentValues().apply { put(Events.TITLE, title) }, null, null)

    private fun localRows(calendar: LocalCalendar): List<Row> =
        checkNotNull(checkNotNull(provider).query(asSyncAdapter(Events.CONTENT_URI, calendar.account),
            arrayOf(Events._ID, Events._SYNC_ID, Events.TITLE, Events.DIRTY),
            "${Events.CALENDAR_ID}=? AND ${Events.DELETED}=0", arrayOf(calendar.id.toString()), null)).use {
            val rows = mutableListOf<Row>()
            while (it.moveToNext()) rows += Row(it.getLong(0), it.getString(1), it.getString(2), it.getLong(3))
            rows
        }

    private fun liveServerItems(calendar: Collection): List<String> {
        val itemMgr = server.collectionManager.getItemManager(server.collectionManager.fetch(calendar.uid))
        return fake.itemUids(calendar.uid).filter { !itemMgr.fetch(it).isDeleted }.sorted()
    }

    private fun serverEventUid(calendar: Collection, itemUid: String): String? {
        val itemMgr = server.collectionManager.getItemManager(server.collectionManager.fetch(calendar.uid))
        return String(itemMgr.fetch(itemUid).content, Charsets.UTF_8).lineSequence()
            .firstOrNull { it.startsWith("UID:") }?.removePrefix("UID:")?.trim()
    }

    private fun newAccount(generation: String): Account {
        val account = Account("lost-batch-${System.nanoTime()}@example.invalid", App.accountType)
        names += account.name
        check(manager.addAccountExplicitly(account, null, null))
        for (authority in adapterAuthorities) ContentResolver.setIsSyncable(account, authority, 0)
        AccountSettings.setUserData(manager, account, URI(fake.baseUrl), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        AccountSettings(context, account).etebaseSession = session
        return account
    }

    private fun removeAccount(account: Account) {
        if (account !in manager.getAccountsByType(account.type)) return
        val removed = CountDownLatch(1)
        var confirmed = false
        AndroidCompat.removeAccount(manager, account) {
            confirmed = it
            removed.countDown()
        }
        assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
        assertTrue("account removal was not confirmed", confirmed)
    }

    private fun asSyncAdapter(uri: Uri, account: Account): Uri = uri.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type)
        .build()

    companion object {
        private const val EVENT_START = 1_900_000_000_000L
        private val username = "lost-batch-${System.nanoTime()}"

        /** The fixture session retains the hostname it was issued for. */
        private val defaultSession: String by lazy { signUpFixture(FakeEtebaseServer()) }

        private fun signUpFixture(fake: FakeEtebaseServer): String {
            val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            return com.etebase.client.Account.signup(client, User(username, "lost-batch@example.invalid"), "stand-in-server-only").save(null)
        }
    }
}
