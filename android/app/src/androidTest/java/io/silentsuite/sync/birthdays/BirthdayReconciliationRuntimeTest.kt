package io.silentsuite.sync.birthdays

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.etebase.client.Client
import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.Item
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import com.etebase.client.exceptions.ConflictException
import io.silentsuite.sync.CollectionKeyPins
import io.silentsuite.sync.Constants
import io.silentsuite.sync.notes.FakeEtebaseServer
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The Birthdays reconcile run ([BirthdayReconciler.reconcile]) through the pinned Etebase Java
 * binding (real JNI), against the stateful in-process [FakeEtebaseServer] the boundary tests use:
 * its listings, member lists, root-dependency check and stalled listings. Every expectation is read
 * back through the SDK (fresh fetches and listings) or from the fake's captured wire (upload
 * dependencies, request lines), never from the run's own return value alone. No Android account,
 * provider or process-wide seam is involved. All data is synthetic.
 *
 * Eligibility as approved (plan3 §1, which supersedes plan2's source rule). C2, the source: every
 * non-deleted address book currently listed for the account, at any access level (every contact the
 * user can currently see), with no ownership or membership claim. C3, the destination: only a
 * calendar whose content is the active marker, with Admin access and a fully paged member list that
 * is currently exactly the SDK user, so the copies never widen the audience. Generated events are
 * recognised by their parsed `ss-bday1-` UID; nothing else in a calendar is ever touched.
 *
 * Methods marked CONTROL are expected to pass against a run that does nothing; FEATURE assertions
 * name missing behaviour. Together they keep a blanket no-op from passing.
 */
@RunWith(AndroidJUnit4::class)
class BirthdayReconciliationRuntimeTest {
    private val fake = FakeEtebaseServer()

    /** The SDK user's own session, talking to this test's stand-in. */
    private val server by lazy {
        com.etebase.client.Account.restore(Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
    }

    /** This test's own collection key pins, checked as the app checks its account's. */
    private val pins by lazy {
        CollectionKeyPins(File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, "key-pins-${UUID.randomUUID()}"))
    }
    private val admit: (List<Collection>) -> Unit = { collections ->
        pins.admit(collections.map { it.uid to CollectionKeyPins.fingerprint(it) })
    }

    @After fun tearDown() {
        fake.releaseAll()
    }

    @Test fun anActiveSoleOwnerCalendarGetsOneFencedEventForAPrivateContactBirthday() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        val events = liveItems(calendar.uid)
        assertEquals("FEATURE: one event is generated for the contact's birthday", 1, events.size)
        val expected = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(
            BirthdayCalendar.eventUid(book.uid, contact.uid), "Ada Lovelace", 12, 10))
        assertEquals("FEATURE: with the shared-v1 UID and fields", expected,
            BirthdayCalendar.eventFields(String(events.single().content, Charsets.UTF_8)))
        assertEquals("FEATURE: written in one transaction whose only dependency is the calendar root",
            listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertEquals("FEATURE: into the calendar, as a transaction",
            listOf("POST collection/${calendar.uid}/item/transaction/"), uploadLines(requestsBefore))
        assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
        assertEquals(listOf(calendar.uid), result.written)
        assertTrue("the contact itself is untouched", fake.itemUids(book.uid) == setOf(contact.uid))
    }

    @Test fun aCompleteEmptySourceTombstonesOnlyGeneratedEventsWithAFencedWrite() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        // Seeded directly through the SDK: a generated event whose contact is gone, and an ordinary one.
        val generated = uploadItem(calendar, GENERATED_UID, GENERATED_ICS)
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val since = fake.uploadDeps.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        val itemMgr = freshItemManager(calendar.uid)
        assertTrue("FEATURE: the generated event of a contact that no longer exists is tombstoned",
            itemMgr.fetch(generated.uid).isDeleted)
        assertFalse("the ordinary event is not deleted", itemMgr.fetch(ordinary.uid).isDeleted)
        assertEquals("the ordinary event is unchanged", ORDINARY_ICS, String(itemMgr.fetch(ordinary.uid).content, Charsets.UTF_8))
        assertEquals("FEATURE: the cleanup is one transaction fenced on the calendar root",
            listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
    }

    /**
     * The address book's item listing never finishes (every page "not done" with the same cursor):
     * the source is incomplete, which is never evidence that a contact is gone. The preservation
     * assertions are CONTROLS (a no-op passes them); the last one is FEATURE: the run must actually
     * have read the source, so the preservation is not vacuous.
     */
    @Test fun aFailedSourceListingLeavesEveryDestinationEventAsItWas() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val generated = uploadItem(calendar, GENERATED_UID, GENERATED_ICS)
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        uploadItem(book, "contact-ada", ADA_VCARD)
        fake.stallItemList(book.uid, FakeEtebaseServer.Stall.SAME_CURSOR)
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        val itemMgr = freshItemManager(calendar.uid)
        assertFalse("the generated event is kept", itemMgr.fetch(generated.uid).isDeleted)
        assertEquals("unchanged", GENERATED_ICS, String(itemMgr.fetch(generated.uid).content, Charsets.UTF_8))
        assertFalse("the ordinary event is kept", itemMgr.fetch(ordinary.uid).isDeleted)
        assertEquals("unchanged", ORDINARY_ICS, String(itemMgr.fetch(ordinary.uid).content, Charsets.UTF_8))
        assertEquals("the calendar holds exactly what was seeded", setOf(generated.uid, ordinary.uid), fake.itemUids(calendar.uid))
        assertEquals("nothing is uploaded", emptyList<List<String>>(), fake.uploadDeps.drop(since))
        assertTrue("nothing is reported written", result.written.isEmpty())
        assertTrue("FEATURE: the run read the address book's listing (and found it incomplete)",
            fake.requests.drop(requestsBefore).any { it.startsWith("GET collection/${book.uid}/item/") })
    }

    /**
     * C2: address books shared with this user are sources at every access level (Admin, ReadWrite,
     * ReadOnly), into the same private active calendar (C3). Each book also has another member, so
     * none is private; the source needs no member listing (a read-only member cannot list members on
     * the real server). The contacts are uploaded while the books are still writable, then access is
     * lowered, and fresh SDK reads confirm the current roles before the run.
     */
    @Test fun everyListedAddressBookAtAnyAccessLevelIsASourceForThePrivateActiveCalendar() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val adminBook = uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Shared with me (admin)", "")
        val readWriteBook = uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Shared with me (read-write)", "")
        val readOnlyBook = uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Shared with me (read-only)", "")
        val ada = uploadItem(adminBook, "contact-ada", ADA_VCARD)
        val grace = uploadItem(readWriteBook, "contact-grace", GRACE_VCARD)
        val lee = uploadItem(readOnlyBook, "contact-lee", LEE_VCARD)
        fake.setMembers(adminBook.uid, listOf(OTHER_USERNAME to ADMIN, username to ADMIN))
        fake.setMembers(readWriteBook.uid, listOf(OTHER_USERNAME to ADMIN, username to READ_WRITE))
        fake.setMembers(readOnlyBook.uid, listOf(OTHER_USERNAME to ADMIN, username to READ_ONLY))
        fake.setAccessLevel(readWriteBook.uid, READ_WRITE)
        fake.setAccessLevel(readOnlyBook.uid, READ_ONLY)

        // Preconditions, read fresh through the SDK: the roles the run will see.
        val colMgr = server.collectionManager
        val roles = mapOf(adminBook.uid to CollectionAccessLevel.Admin, readWriteBook.uid to CollectionAccessLevel.ReadWrite,
            readOnlyBook.uid to CollectionAccessLevel.ReadOnly)
        val listed = colMgr.list(Constants.ETEBASE_TYPE_ADDRESS_BOOK)
        assertTrue("the address book listing is complete", listed.isDone)
        val listedRoles = listed.data.associate { it.uid to it.accessLevel }
        for ((uid, role) in roles) {
            assertEquals("listed role of $uid", role, listedRoles[uid])
            assertEquals("fetched role of $uid", role, colMgr.fetch(uid).accessLevel)
        }
        val sources = mapOf(adminBook.uid to setOf(ada.uid), readWriteBook.uid to setOf(grace.uid), readOnlyBook.uid to setOf(lee.uid))
        val collections = fake.collectionUids()
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        val events = liveItems(calendar.uid)
        assertEquals("FEATURE: one event per contact, from books shared at every access level", 3, events.size)
        val expected = setOf(
            BirthdayCalendar.BirthdayEvent(BirthdayCalendar.eventUid(adminBook.uid, ada.uid), "Ada Lovelace", 12, 10),
            BirthdayCalendar.BirthdayEvent(BirthdayCalendar.eventUid(readWriteBook.uid, grace.uid), "Grace Hopper", 12, 9),
            BirthdayCalendar.BirthdayEvent(BirthdayCalendar.eventUid(readOnlyBook.uid, lee.uid), "Lee", 2, 29),
        ).map { BirthdayCalendar.fieldsOf(it) }.toSet()
        assertEquals("FEATURE: with the shared-v1 UIDs and fields", expected,
            events.map { BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8)) }.toSet())
        assertEquals("FEATURE: written in one transaction whose only dependency is the calendar root",
            listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertEquals("FEATURE: into the calendar only", listOf("POST collection/${calendar.uid}/item/transaction/"), uploadLines(requestsBefore))
        assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
        assertEquals(listOf(calendar.uid), result.written)
        for ((uid, items) in sources) assertEquals("the source book $uid is untouched", items, fake.itemUids(uid))
        assertEquals("no collection is created or removed", collections, fake.collectionUids())
    }

    /** CONTROL: an active Birthdays calendar that has another member is not written, and no copy is made. */
    @Test fun anActiveCalendarWithAnotherMemberGetsNoWrites() {
        val calendar = uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN, OTHER_USERNAME to READ_WRITE))
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        uploadItem(book, "contact-ada", ADA_VCARD)
        val collections = fake.collectionUids()
        val since = fake.uploadDeps.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        assertEquals("the shared calendar gets no event", emptyList<Item>(), liveItems(calendar.uid))
        assertEquals("nothing is uploaded", emptyList<List<String>>(), fake.uploadDeps.drop(since))
        assertEquals("no calendar is created in its place", collections, fake.collectionUids())
        assertTrue("nothing is reported written", result.written.isEmpty())
    }

    /** CONTROL: a calendar merely named "Birthdays" carries no marker and is never adopted. */
    @Test fun anOrdinaryCalendarNamedBirthdaysIsNeverPromotedOrWritten() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", ""))
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        uploadItem(book, "contact-ada", ADA_VCARD)
        val collections = fake.collectionUids()
        val since = fake.uploadDeps.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        assertEquals("no event is generated", emptyList<Item>(), liveItems(calendar.uid))
        assertEquals("its content is still not a marker", 0, server.collectionManager.fetch(calendar.uid).content.size)
        assertEquals("nothing is uploaded", emptyList<List<String>>(), fake.uploadDeps.drop(since))
        assertEquals("no Birthdays calendar is created", collections, fake.collectionUids())
        assertTrue("nothing is reported written", result.written.isEmpty())
    }

    /**
     * Added after the first reconcile pass (an update regression, not part of the original tracer):
     * a generated event that already has the contact's stable UID but stale content, seeded directly
     * through the SDK, is rewritten in place to the current shared-v1 fields: the same storage item,
     * no delete and recreate, no second copy, in one transaction fenced on the calendar root.
     */
    @Test fun aStaleGeneratedEventIsUpdatedInPlaceToTheContactsCurrentBirthday() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val uid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val stale = uploadItem(calendar, uid, BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(uid, "Ada Byron", 1, 1)))
        val expected = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10))
        assertFalse("the seeded event is stale", expected == BirthdayCalendar.eventFields(
            String(freshItemManager(calendar.uid).fetch(stale.uid).content, Charsets.UTF_8)))
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        val events = liveItems(calendar.uid)
        assertEquals("no second copy is made", 1, events.size)
        assertEquals("the same storage item is kept, not deleted and recreated", stale.uid, events.single().uid)
        assertEquals("FEATURE_UPDATE: the event now has the contact's current shared-v1 fields", expected,
            BirthdayCalendar.eventFields(String(events.single().content, Charsets.UTF_8)))
        assertEquals("FEATURE_UPDATE: in one transaction whose only dependency is the calendar root",
            listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertEquals("FEATURE_UPDATE: into the calendar only", listOf("POST collection/${calendar.uid}/item/transaction/"),
            uploadLines(requestsBefore))
        assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
        assertEquals(listOf(calendar.uid), result.written)
        assertEquals("the contact itself is untouched", setOf(contact.uid), fake.itemUids(book.uid))
    }

    /**
     * Lifecycle regression (plan2 §2 step 5, kept by plan3): two stored generated copies of the same
     * wanted event UID collapse to the copy with the smallest storage uid, as core and Bridge keep
     * it, with the contact's current fields; the other copy is tombstoned; the ordinary event is
     * unchanged; all in one transaction fenced on the calendar root. Seeded directly through the SDK.
     */
    @Test fun duplicateGeneratedCopiesOfOneEventCollapseToTheSmallestStorageItem() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val uid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val expected = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10))
        // Two copies under the same event UID: the one with the smaller storage uid is stale, the other current.
        val itemMgr = server.collectionManager.getItemManager(calendar)
        val copies = List(2) { itemMgr.create(ItemMetadata().apply { name = uid; mtime = 1_000L }, "") }.sortedBy { it.uid }
        val (kept, redundant) = copies[0] to copies[1]
        kept.setContent(BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(uid, "Ada Byron", 1, 1)).toByteArray(Charsets.UTF_8))
        redundant.setContent(BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10)).toByteArray(Charsets.UTF_8))
        itemMgr.batch(arrayOf(kept, redundant))
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        assertEquals("both copies are stored", setOf(kept.uid, redundant.uid, ordinary.uid), fake.itemUids(calendar.uid))
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        val live = generatedLive(calendar.uid)
        assertEquals("FEATURE_DUPLICATE: exactly one generated copy of the event remains", 1, live.size)
        assertEquals("FEATURE_DUPLICATE: the copy with the smallest storage uid is kept", kept.uid, live.single().uid)
        assertEquals("FEATURE_DUPLICATE: with the contact's current fields", expected,
            BirthdayCalendar.eventFields(String(live.single().content, Charsets.UTF_8)))
        val fresh = freshItemManager(calendar.uid)
        assertTrue("FEATURE_DUPLICATE: the redundant copy is tombstoned", fresh.fetch(redundant.uid).isDeleted)
        assertFalse("the ordinary event is not deleted", fresh.fetch(ordinary.uid).isDeleted)
        assertEquals("the ordinary event is unchanged", ORDINARY_ICS, String(fresh.fetch(ordinary.uid).content, Charsets.UTF_8))
        assertEquals("FEATURE_DUPLICATE: one transaction fenced on the calendar root",
            listOf("POST collection/${calendar.uid}/item/transaction/" to listOf(calendar.uid)), uploads(requestsBefore, since))
        assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
        assertEquals(listOf(calendar.uid), result.written)
        assertEquals("the contact itself is untouched", setOf(contact.uid), fake.itemUids(book.uid))
    }

    /**
     * Lifecycle regression (plan3 F4 then F2): of two currently qualifying active calendars, the one
     * with the smallest uid stays active and is filled; the other is retired with a conditional
     * calendar update first, and only then loses its generated items, fenced on its new root. User
     * events in both survive byte-for-byte and neither calendar is deleted. Seeded through the SDK.
     */
    @Test fun aSecondActiveCalendarIsRetiredBeforeItsGeneratedEventsAreCleanedUp() {
        val (canonical, duplicate) = listOf(
            soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)),
            soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)),
        ).sortedBy { it.uid }.let { it[0] to it[1] }
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val uid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val expected = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10))
        val leftover = uploadItem(duplicate, uid, BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10)))
        val duplicateOrdinary = uploadItem(duplicate, "ordinary-dentist", ORDINARY_ICS)
        val canonicalOrdinary = uploadItem(canonical, "ordinary-dentist", ORDINARY_ICS)
        val collections = fake.collectionUids()
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size

        val result = BirthdayReconciler.reconcile(server, username, admit)

        val colMgr = server.collectionManager
        assertEquals("FEATURE_RETIRE: the calendar with the larger uid is retired", MARKER_RETIRED,
            String(colMgr.fetch(duplicate.uid).content, Charsets.UTF_8))
        assertEquals("the calendar with the smallest uid stays active", MARKER_ACTIVE, String(colMgr.fetch(canonical.uid).content, Charsets.UTF_8))
        val duplicateItems = freshItemManager(duplicate.uid)
        assertTrue("FEATURE_RETIRE: the retired calendar's generated event is tombstoned", duplicateItems.fetch(leftover.uid).isDeleted)
        assertFalse("its ordinary event is not deleted", duplicateItems.fetch(duplicateOrdinary.uid).isDeleted)
        assertEquals("its ordinary event is unchanged", ORDINARY_ICS, String(duplicateItems.fetch(duplicateOrdinary.uid).content, Charsets.UTF_8))
        val filled = generatedLive(canonical.uid)
        assertEquals("FEATURE_RETIRE: the canonical calendar is filled", listOf(expected),
            filled.map { BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8)) })
        val canonicalItems = freshItemManager(canonical.uid)
        assertFalse("the canonical ordinary event is not deleted", canonicalItems.fetch(canonicalOrdinary.uid).isDeleted)
        assertEquals("the canonical ordinary event is unchanged", ORDINARY_ICS,
            String(canonicalItems.fetch(canonicalOrdinary.uid).content, Charsets.UTF_8))
        val all = uploads(requestsBefore, since)
        assertEquals("FEATURE_RETIRE: the retired calendar gets its conditional update first, then a cleanup fenced on its new root",
            listOf(emptyList(), listOf(duplicate.uid)),
            all.filter { it.first == "POST collection/${duplicate.uid}/item/transaction/" }.map { it.second })
        assertEquals("FEATURE_RETIRE: the canonical calendar's write is fenced on its own root", listOf(listOf(canonical.uid)),
            all.filter { it.first == "POST collection/${canonical.uid}/item/transaction/" }.map { it.second })
        assertEquals("no other upload", all.size, all.count { it.first.endsWith("/item/transaction/") &&
            (it.first.contains(duplicate.uid) || it.first.contains(canonical.uid)) })
        assertFalse("no calendar is deleted", colMgr.fetch(duplicate.uid).isDeleted || colMgr.fetch(canonical.uid).isDeleted)
        assertEquals("no collection is created or removed", collections, fake.collectionUids())
        assertEquals(setOf(canonical.uid, duplicate.uid), result.written.toSet())
        assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
        assertEquals("the contact itself is untouched", setOf(contact.uid), fake.itemUids(book.uid))
    }

    /**
     * C4 with the F3 repair (interrupted retirement): a passive run without a qualifying active calendar writes
     * nothing at all. The account holds generated leftovers in two retired calendars this user can write to (one
     * Admin and private, the other ReadWrite and shared) and a stale active calendar that is Admin but now has a
     * second member, so it no longer qualifies. The passive run sends no write and leaves every leftover; only the
     * explicit turn-off ([BirthdayReconciler.disable]) then deletes the retired calendars' generated leftovers, each
     * fenced on that calendar's current root, and leaves the stale active calendar alone. User events and the
     * calendars stay, markers stay as they were, and no active calendar is created or adopted.
     */
    @Test fun aPassiveRunWithoutAQualifyingActiveCalendarWritesNothingAndAnExplicitTurnOffStillCleans() {
        val privateRetired = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays (old)", MARKER_RETIRED))
        val sharedRetired = uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays (old, shared)", MARKER_RETIRED)
        val stale = uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(stale.uid, listOf(username to ADMIN, OTHER_USERNAME to READ_WRITE))
        val staleLeftover = uploadItem(stale, GENERATED_UID, GENERATED_ICS)
        val privateLeftover = uploadItem(privateRetired, GENERATED_UID, GENERATED_ICS)
        val privateOrdinary = uploadItem(privateRetired, "ordinary-dentist", ORDINARY_ICS)
        val sharedLeftover = uploadItem(sharedRetired, OTHER_GENERATED_UID,
            BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(OTHER_GENERATED_UID, "Lee", 2, 29)))
        val sharedOrdinary = uploadItem(sharedRetired, "ordinary-dentist", ORDINARY_ICS)
        fake.setMembers(sharedRetired.uid, listOf(OTHER_USERNAME to ADMIN, username to READ_WRITE))
        fake.setAccessLevel(sharedRetired.uid, READ_WRITE)
        assertEquals("the shared retired calendar is ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            server.collectionManager.fetch(sharedRetired.uid).accessLevel)
        assertEquals("the stale active calendar is still Admin for this user", CollectionAccessLevel.Admin,
            server.collectionManager.fetch(stale.uid).accessLevel)
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val collections = fake.collectionUids()
        val colMgr = server.collectionManager
        val rootsBefore = listOf(privateRetired, sharedRetired, stale).associate { it.uid to colMgr.fetch(it.uid).etag }
        val passiveDeps = fake.uploadDeps.size
        val passiveRequests = fake.requests.size

        val passive = BirthdayReconciler.reconcile(server, username, admit)

        assertEquals("FEATURE_PASSIVE_GATE: the passive run is skipped", BirthdayReconciler.RunStatus.SKIPPED, passive.status)
        assertEquals("FEATURE_PASSIVE_GATE: for want of a qualifying active calendar", "no-active-calendar", passive.reason)
        assertTrue("FEATURE_PASSIVE_GATE: nothing is reported written", passive.written.isEmpty())
        assertEquals("FEATURE_PASSIVE_GATE: no upload", emptyList<String>(), uploadLines(passiveRequests))
        assertEquals("FEATURE_PASSIVE_GATE: no fenced write", passiveDeps, fake.uploadDeps.size)
        assertTrue("FEATURE_PASSIVE_GATE: no calendar update",
            fake.requests.drop(passiveRequests).none { it.startsWith("POST collection/") && !it.startsWith("POST collection/list_multi/") })
        for ((calendar, leftover) in listOf(privateRetired to privateLeftover, sharedRetired to sharedLeftover, stale to staleLeftover)) {
            assertFalse("FEATURE_PASSIVE_GATE: the generated leftover in ${calendar.uid} stays", freshItemManager(calendar.uid).fetch(leftover.uid).isDeleted)
            assertEquals("the root of ${calendar.uid} did not move", rootsBefore.getValue(calendar.uid), colMgr.fetch(calendar.uid).etag)
        }

        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size

        val result = BirthdayReconciler.disable(server, username, admit)

        val privateItems = freshItemManager(privateRetired.uid)
        val sharedItems = freshItemManager(sharedRetired.uid)
        assertTrue("FEATURE_REPAIR: the private retired calendar's generated leftover is tombstoned", privateItems.fetch(privateLeftover.uid).isDeleted)
        assertTrue("FEATURE_REPAIR: the shared ReadWrite retired calendar's generated leftover is tombstoned", sharedItems.fetch(sharedLeftover.uid).isDeleted)
        for ((items, ordinary) in listOf(privateItems to privateOrdinary, sharedItems to sharedOrdinary)) {
            assertFalse("an ordinary event is not deleted", items.fetch(ordinary.uid).isDeleted)
            assertEquals("an ordinary event is unchanged", ORDINARY_ICS, String(items.fetch(ordinary.uid).content, Charsets.UTF_8))
        }
        for (calendar in listOf(privateRetired, sharedRetired)) {
            assertEquals("the marker stays retired", MARKER_RETIRED, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
            assertFalse("the calendar is not deleted", colMgr.fetch(calendar.uid).isDeleted)
            assertEquals("no event is generated into a retired calendar", emptyList<Item>(), generatedLive(calendar.uid))
        }
        assertEquals("the stale active calendar keeps its marker", MARKER_ACTIVE, String(colMgr.fetch(stale.uid).content, Charsets.UTF_8))
        assertEquals("the stale active calendar's root did not move", rootsBefore.getValue(stale.uid), colMgr.fetch(stale.uid).etag)
        assertFalse("the stale active calendar's generated event is not touched", freshItemManager(stale.uid).fetch(staleLeftover.uid).isDeleted)
        assertEquals("FEATURE_REPAIR: each cleanup is fenced on its own calendar's current root",
            setOf("POST collection/${privateRetired.uid}/item/transaction/" to listOf(privateRetired.uid),
                "POST collection/${sharedRetired.uid}/item/transaction/" to listOf(sharedRetired.uid)),
            uploads(requestsBefore, since).toSet())
        assertEquals("no other upload", 2, uploads(requestsBefore, since).size)
        assertEquals("no active calendar is created or adopted", collections, fake.collectionUids())
        assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
        assertEquals(setOf(privateRetired.uid, sharedRetired.uid), result.written.toSet())
        assertEquals("the contact itself is untouched", setOf(contact.uid), fake.itemUids(book.uid))
    }

    /**
     * CONTROL (pinned SDK and stand-in, no reconcile): a calendar update sent with
     * `CollectionManager.transaction` is conditional on the calendar's root. Two copies are fetched;
     * the first retires the calendar, which moves the root revision; the second, still naming the old
     * revision, is rejected with a conflict and changes nothing. Both reach the server as transactions
     * of the root item itself, with no dependencies.
     */
    @Test fun aCalendarUpdateFromAStaleCopyIsRejectedByTheSdkTransaction() {
        val colMgr = server.collectionManager
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val first = colMgr.fetch(calendar.uid)
        val second = colMgr.fetch(calendar.uid)
        assertEquals("both copies name the same root revision", first.etag, second.etag)
        val transaction = "POST collection/${calendar.uid}/item/transaction/"

        var requestsBefore = fake.requests.size
        var since = fake.uploadDeps.size
        first.setContent(MARKER_RETIRED)
        colMgr.transaction(first)
        assertEquals("the update is a transaction of the root item, with no dependencies",
            listOf(transaction to emptyList<String>()), uploads(requestsBefore, since))
        val retired = colMgr.fetch(calendar.uid)
        assertEquals("the update landed", MARKER_RETIRED, String(retired.content, Charsets.UTF_8))
        assertFalse("the root revision moved", retired.etag == second.etag)

        requestsBefore = fake.requests.size
        since = fake.uploadDeps.size
        second.setContent(MARKER_ACTIVE)
        try {
            colMgr.transaction(second)
            fail("an update from a copy that names the old root revision was accepted")
        } catch (expected: ConflictException) {
        }
        assertEquals("the stale update reached the server as a transaction of the root item",
            listOf(transaction to emptyList<String>()), uploads(requestsBefore, since))
        val after = colMgr.fetch(calendar.uid)
        assertEquals("the rejected update changed nothing", MARKER_RETIRED, String(after.content, Charsets.UTF_8))
        assertEquals("the root revision did not move", retired.etag, after.etag)
        assertEquals("the ordinary event is still the only item", setOf(ordinary.uid), fake.itemUids(calendar.uid))
        assertEquals("and unchanged", ORDINARY_ICS, String(freshItemManager(calendar.uid).fetch(ordinary.uid).content, Charsets.UTF_8))
    }

    /**
     * Post-commit source check (plan3 §4), the first tracer: the contact changes after the run read
     * it and while its first generated-event transaction is in flight. That transaction is applied by
     * the stand-in and its answer is then held ([FakeEtebaseServer.hold] with `answerFirst`, parked
     * outside the stand-in's lock). Meanwhile a separate restored SDK session confirms the old event on
     * the server and changes the same contact (same book and item) to a new name and birthday. Once
     * the answer is released, the run must notice that the source changed after it read it and correct
     * the event with a fresh, bounded rerun: the same storage item, the new fields, a second
     * transaction fenced on the calendar root. Nothing else is touched.
     */
    @Test fun aContactChangedWhileTheFirstWriteIsInFlightIsCorrectedByAFreshRerun() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val uid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val oldFields = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10))
        val newFields = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada King", 12, 11))
        val calendarTransaction = "POST collection/${calendar.uid}/item/transaction/"
        val bookTransaction = "POST collection/${book.uid}/item/transaction/"
        // A second SDK session of the same user against the same stand-in, used only by this thread
        // while the run's own session is busy on the executor.
        val other = com.etebase.client.Account.restore(
            Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
        fun generatedFields(account: com.etebase.client.Account): List<Pair<String, BirthdayCalendar.EventFields?>> {
            val colMgr = account.collectionManager
            val listed = colMgr.getItemManager(colMgr.fetch(calendar.uid)).list()
            assertTrue("the calendar listing is complete", listed.isDone)
            return listed.data.filter { !it.isDeleted }
                .map { it.uid to BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8)) }
                .filter { (_, fields) -> fields?.uid?.let { GENERATED_FORM.matches(it) } == true }
        }
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size
        // The run's first write to the calendar is applied, then its answer is held.
        val firstWrite = fake.hold("POST", Regex("collection/${Regex.escape(calendar.uid)}/item/transaction/"), answerFirst = true)
        val executor = Executors.newSingleThreadExecutor()
        try {
            val run = executor.submit<BirthdayReconciler.RunResult> { BirthdayReconciler.reconcile(server, username, admit) }
            firstWrite.awaitArrival()

            // Preconditions while the answer is held: the old event is on the server, then the contact changes.
            val applied = generatedFields(other)
            assertEquals("the first write was applied with the old fields", listOf(oldFields), applied.map { it.second })
            val storageUid = applied.single().first
            val otherBooks = other.collectionManager
            val bookItems = otherBooks.getItemManager(otherBooks.fetch(book.uid))
            val edited = bookItems.fetch(contact.uid)
            edited.setContent(ADA_RENAMED_VCARD.toByteArray(Charsets.UTF_8))
            bookItems.transaction(arrayOf(edited))
            assertEquals("the contact changed on the server, same book and item", ADA_RENAMED_VCARD,
                String(otherBooks.getItemManager(otherBooks.fetch(book.uid)).fetch(contact.uid).content, Charsets.UTF_8))

            firstWrite.release()
            val result = run.get(60, TimeUnit.SECONDS)

            val afterRun = generatedFields(server)
            assertEquals("FEATURE_POSTCHECK: the event follows the contact as changed after the run read it",
                listOf(newFields), afterRun.map { it.second })
            assertEquals("FEATURE_POSTCHECK: the same storage item, no second copy", listOf(storageUid), afterRun.map { it.first })
            val all = uploads(requestsBefore, since)
            assertEquals("FEATURE_POSTCHECK: the first write and one fresh correction, each fenced on the calendar root",
                listOf(listOf(calendar.uid), listOf(calendar.uid)), all.filter { it.first == calendarTransaction }.map { it.second })
            assertEquals("the only upload to the address book is this test's own change", listOf(bookTransaction to emptyList<String>()),
                all.filter { it.first.startsWith("POST collection/${book.uid}/") })
            assertEquals("no other upload", all.size, all.count { it.first == calendarTransaction || it.first == bookTransaction })
            assertEquals("the contact is as this test left it", ADA_RENAMED_VCARD,
                String(freshItemManager(book.uid).fetch(contact.uid).content, Charsets.UTF_8))
            val calendarItems = freshItemManager(calendar.uid)
            assertFalse("the ordinary event is not deleted", calendarItems.fetch(ordinary.uid).isDeleted)
            assertEquals("the ordinary event is unchanged", ORDINARY_ICS, String(calendarItems.fetch(ordinary.uid).content, Charsets.UTF_8))
            assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
            assertEquals(listOf(calendar.uid), result.written)
        } finally {
            firstWrite.release()
            executor.shutdownNow()
            executor.awaitTermination(30, TimeUnit.SECONDS)
        }
    }

    /**
     * Bounded conflict recovery (plan.md, conflict: list afresh, re-plan, retry at most twice; kept by
     * plan3): the run's first calendar write, an in-place update of a stale generated event, is held
     * BEFORE the stand-in applies it. Meanwhile a separate restored SDK session renames the calendar
     * with a conditional update, which moves its root revision while it stays an active, private
     * Birthdays calendar. Released, the held write names the old root, so the stand-in's dependency
     * check rejects all of it. The run must then read everything afresh, re-plan, and retry once,
     * fenced on the current root: the same storage item gets the contact's fields, nothing is resent
     * blindly, and the rename, members, ordinary event and contact are left as they are.
     */
    @Test fun aStaleRootConflictIsReadAgainFreshAndRetriedOnceOnTheCurrentRoot() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val uid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val staleFields = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada Byron", 1, 1))
        val wantedFields = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10))
        val stale = uploadItem(calendar, uid, BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(uid, "Ada Byron", 1, 1)))
        val renamed = "Birthdays (renamed elsewhere)"
        val calendarTransaction = "POST collection/${calendar.uid}/item/transaction/"
        // A second SDK session of the same user, used only by this thread while the run's session is busy.
        val other = com.etebase.client.Account.restore(
            Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
        val otherColMgr = other.collectionManager
        fun staleOnServer() = BirthdayCalendar.eventFields(String(
            otherColMgr.getItemManager(otherColMgr.fetch(calendar.uid)).fetch(stale.uid).content, Charsets.UTF_8))
        assertEquals("the seeded event is stale", staleFields, staleOnServer())
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size
        // The run's first write to the calendar is held before the stand-in applies it.
        val firstWrite = fake.hold("POST", Regex("collection/${Regex.escape(calendar.uid)}/item/transaction/"))
        val executor = Executors.newSingleThreadExecutor()
        try {
            val run = executor.submit<BirthdayReconciler.RunResult> { BirthdayReconciler.reconcile(server, username, admit) }
            firstWrite.awaitArrival()

            // Preconditions while it is held: another client renames the calendar with a conditional update.
            val before = otherColMgr.fetch(calendar.uid)
            val rootBefore = before.etag
            val meta = before.meta
            meta.name = renamed
            before.meta = meta
            otherColMgr.transaction(before)
            val moved = otherColMgr.fetch(calendar.uid)
            assertFalse("the calendar root moved", moved.etag == rootBefore)
            assertEquals("renamed", renamed, moved.meta.name)
            assertEquals("still the active marker", MARKER_ACTIVE, String(moved.content, Charsets.UTF_8))
            assertEquals("the held write has not been applied: the event is still stale", staleFields, staleOnServer())

            firstWrite.release()
            val result = run.get(60, TimeUnit.SECONDS)

            val live = generatedLive(calendar.uid)
            assertEquals("FEATURE_CONFLICT: after the rejected write the event has the contact's current fields",
                listOf(wantedFields), live.map { BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8)) })
            assertEquals("FEATURE_CONFLICT: the same storage item, no second copy", listOf(stale.uid), live.map { it.uid })
            assertEquals("no item is added to the calendar", setOf(stale.uid, ordinary.uid), fake.itemUids(calendar.uid))
            // Request lines are recorded on arrival; dependencies when the stand-in routes the upload.
            val lines = fake.requests.drop(requestsBefore).map { it.substringBefore('?') }
            val transactions = lines.withIndex().filter { it.value == calendarTransaction }.map { it.index }
            assertEquals("FEATURE_CONFLICT: the rejected first write, this test's rename, and one retry", 3, transactions.size)
            assertTrue("FEATURE_CONFLICT: the run listed everything afresh between the rename and its retry",
                (transactions[1] + 1 until transactions[2]).any { lines[it] == "POST collection/list_multi/" })
            assertEquals("FEATURE_CONFLICT: the rename has no dependency; both run writes name the calendar root",
                listOf(emptyList(), listOf(calendar.uid), listOf(calendar.uid)), fake.uploadDeps.drop(since))
            assertEquals("no upload outside the calendar", 3, lines.count { it.startsWith("POST collection/") && it.contains("/item/") })
            val colMgr = server.collectionManager
            val after = colMgr.fetch(calendar.uid)
            assertEquals("the rename is kept", renamed, after.meta.name)
            assertEquals("the marker is kept", MARKER_ACTIVE, String(after.content, Charsets.UTF_8))
            assertFalse("the calendar is not deleted", after.isDeleted)
            assertEquals("the members are as they were", listOf(username), colMgr.getMemberManager(after).list().data.map { it.username })
            val calendarItems = freshItemManager(calendar.uid)
            assertEquals("the ordinary event is unchanged", ORDINARY_ICS, String(calendarItems.fetch(ordinary.uid).content, Charsets.UTF_8))
            assertEquals("the contact is untouched", setOf(contact.uid), fake.itemUids(book.uid))
            assertEquals("and unchanged", ADA_VCARD, String(freshItemManager(book.uid).fetch(contact.uid).content, Charsets.UTF_8))
            assertEquals(BirthdayReconciler.RunStatus.DONE, result.status)
            assertEquals(listOf(calendar.uid), result.written)
        } finally {
            firstWrite.release()
            executor.shutdownNow()
            executor.awaitTermination(30, TimeUnit.SECONDS)
        }
    }

    /**
     * CONTROL_BOUND (supplementary control of the existing bounded conflict policy, added after it was
     * implemented; not test-first evidence): every calendar write of the run is answered 409 by a
     * scripted stand-in answer that is never applied (a scripted rejection proves the budget branch,
     * not a real concurrent etag conflict, which is covered separately). The run makes its first
     * attempt and exactly two fresh full passes, each listing everything again before its own
     * attempt, then ends PENDING "conflict" without changing anything. Once the three scripted
     * answers are used up, a separate next run converges once and is DONE: the bound is per run, and
     * PENDING does not stop later work.
     */
    @Test fun threeRejectedWritesEndPendingAfterTwoFreshRetriesAndTheNextRunConverges() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val uid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val staleFields = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada Byron", 1, 1))
        val wantedFields = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10))
        val stale = uploadItem(calendar, uid, BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(uid, "Ada Byron", 1, 1)))
        val calendarTransaction = "POST collection/${calendar.uid}/item/transaction/"
        val calendarItemList = "GET collection/${calendar.uid}/item/"
        val inventoryList = "POST collection/list_multi/"
        val rootBefore = server.collectionManager.fetch(calendar.uid).etag
        fun eventFields() = generatedLive(calendar.uid).map { BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8)) }
        assertEquals("the seeded event is stale", listOf(staleFields), eventFields())

        // Three scripted 409 answers for the calendar's item transactions, none of them applied.
        fake.answer("POST", Regex("collection/${Regex.escape(calendar.uid)}/item/transaction/"), 409, times = 3)
        var since = fake.uploadDeps.size
        var requestsBefore = fake.requests.size

        val bounded = BirthdayReconciler.reconcile(server, username, admit)

        var lines = fake.requests.drop(requestsBefore).map { it.substringBefore('?') }
        val attempts = lines.withIndex().filter { it.value == calendarTransaction }.map { it.index }
        assertEquals("CONTROL_BOUND: ends pending on conflict", BirthdayReconciler.RunStatus.PENDING, bounded.status)
        assertEquals("CONTROL_BOUND: the reason is conflict", "conflict", bounded.reason)
        assertEquals("CONTROL_BOUND: the calendar is reported as possibly written", listOf(calendar.uid), bounded.written)
        assertEquals("CONTROL_BOUND: the first attempt and exactly two fresh retries", 3, attempts.size)
        assertEquals("CONTROL_BOUND: exactly three full passes, each listing the inventory once", 3, lines.count { it == inventoryList })
        assertEquals("CONTROL_BOUND: each pass listed the calendar's items afresh", 3, lines.count { it == calendarItemList })
        var previous = -1
        for ((pass, attempt) in attempts.withIndex()) {
            val window = (previous + 1 until attempt).map { lines[it] }
            assertTrue("CONTROL_BOUND: pass ${pass + 1} listed the inventory before its attempt", inventoryList in window)
            assertTrue("CONTROL_BOUND: pass ${pass + 1} listed the calendar's items before its attempt", calendarItemList in window)
            previous = attempt
        }
        assertFalse("CONTROL_BOUND: no fourth pass and no check after the last rejection",
            (attempts.last() + 1 until lines.size).any { lines[it] == inventoryList || lines[it] == calendarTransaction })
        assertEquals("CONTROL_BOUND: no rejected write reached the stand-in's upload route", emptyList<List<String>>(), fake.uploadDeps.drop(since))
        assertEquals("CONTROL_BOUND: the event is still stale", listOf(staleFields), eventFields())
        assertEquals("CONTROL_BOUND: no item added or removed", setOf(stale.uid, ordinary.uid), fake.itemUids(calendar.uid))
        assertEquals("CONTROL_BOUND: the calendar root did not move", rootBefore, server.collectionManager.fetch(calendar.uid).etag)
        assertEquals("CONTROL_BOUND: the ordinary event is unchanged", ORDINARY_ICS,
            String(freshItemManager(calendar.uid).fetch(ordinary.uid).content, Charsets.UTF_8))
        assertEquals("CONTROL_BOUND: the contact is unchanged", ADA_VCARD, String(freshItemManager(book.uid).fetch(contact.uid).content, Charsets.UTF_8))

        // The three scripted answers are used up; a separate next run starts with a fresh budget.
        since = fake.uploadDeps.size
        requestsBefore = fake.requests.size

        val next = BirthdayReconciler.reconcile(server, username, admit)

        lines = fake.requests.drop(requestsBefore).map { it.substringBefore('?') }
        assertEquals("CONTROL_BOUND: the next run is done", BirthdayReconciler.RunStatus.DONE, next.status)
        assertEquals(listOf(calendar.uid), next.written)
        assertEquals("CONTROL_BOUND: the next run wrote once", 1, lines.count { it == calendarTransaction })
        assertEquals("CONTROL_BOUND: fenced on the calendar root", listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
        assertEquals("CONTROL_BOUND: the same storage item now has the contact's fields", listOf(stale.uid to wantedFields),
            generatedLive(calendar.uid).map { it.uid to BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8)) })
        assertEquals("CONTROL_BOUND: no item added or removed", setOf(stale.uid, ordinary.uid), fake.itemUids(calendar.uid))
        val after = server.collectionManager.fetch(calendar.uid)
        assertEquals("CONTROL_BOUND: the root did not move", rootBefore, after.etag)
        assertEquals("CONTROL_BOUND: the marker is kept", MARKER_ACTIVE, String(after.content, Charsets.UTF_8))
        assertEquals("CONTROL_BOUND: the ordinary event is unchanged", ORDINARY_ICS,
            String(freshItemManager(calendar.uid).fetch(ordinary.uid).content, Charsets.UTF_8))
        assertEquals("CONTROL_BOUND: the contact is untouched", setOf(contact.uid), fake.itemUids(book.uid))
        assertEquals("CONTROL_BOUND: and unchanged", ADA_VCARD, String(freshItemManager(book.uid).fetch(contact.uid).content, Charsets.UTF_8))
    }

    /**
     * The stop gate, tests-first (plan amendment G2, T1): the run's last read before its write, the
     * second page of the canonical calendar's item listing (one item a page), is held. While it is
     * parked the test turns the run's gate false, then releases the page. From then on the run may
     * send nothing: the generated leftover stays live, no request follows the held page, and the run
     * ends PENDING "stopped" with nothing reported written. While the gate is not yet consulted the
     * run tombstones the leftover, so the first STOP_FENCE assertion is the intended RED.
     */
    @Test fun aRunToldToStopDuringItsLastCalendarPageWritesNothingAndEndsPendingStopped() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val generated = uploadItem(calendar, GENERATED_UID, GENERATED_ICS)
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        // A second SDK session of the same user, used only by this thread while the run's own is busy.
        val other = com.etebase.client.Account.restore(
            Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
        fun otherCalendarItems() = other.collectionManager.let { it.getItemManager(it.fetch(calendar.uid)) }
        // One item a page: the calendar's listing has two pages, and the second is the run's last read.
        fake.itemPageSize = 1
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size
        val keepGoing = AtomicBoolean(true)
        val lastPage = fake.hold("GET", Regex(Regex.escape("collection/${calendar.uid}/item/")), skip = 1, answerFirst = true)
        val executor = Executors.newSingleThreadExecutor()
        withRestores({
            val run = executor.submit<BirthdayReconciler.RunResult> {
                BirthdayReconciler.reconcile(server, username, admit) { keepGoing.get() }
            }
            lastPage.awaitArrival()

            // Controls while the last page is held: it is that page, and nothing has been written.
            val held = checkNotNull(lastPage.request) { "the held request is recorded" }
            assertEquals("the held request is the calendar's item listing",
                "GET collection/${calendar.uid}/item/", held.substringBefore('?'))
            assertTrue("it is a later page, asked from the first page's cursor", held.contains("stoken=i"))
            assertEquals("no upload before the stop", emptyList<String>(), uploadLines(requestsBefore))
            assertEquals("no upload dependency before the stop", emptyList<List<String>>(), fake.uploadDeps.drop(since))
            assertFalse("the leftover is live before the stop", otherCalendarItems().fetch(generated.uid).isDeleted)

            keepGoing.set(false)
            val requestsAtRelease = fake.requests.size
            val depsAtRelease = fake.uploadDeps.size
            lastPage.release()
            val result = run.get(60, TimeUnit.SECONDS)
            // What the run sent after the release, taken before this test's own reads below.
            val afterRelease = fake.requests.toList().drop(requestsAtRelease)
            val depsAfterRelease = fake.uploadDeps.toList().drop(depsAtRelease)
            fake.itemPageSize = 50

            val itemMgr = freshItemManager(calendar.uid)
            assertFalse("STOP_FENCE: nothing is written after the run was told to stop",
                itemMgr.fetch(generated.uid).isDeleted)
            assertEquals("STOP_FENCE: no request follows the held page", emptyList<String>(), afterRelease)
            assertEquals("STOP_FENCE: no upload after the stop", emptyList<List<String>>(), depsAfterRelease)
            assertEquals("STOP_FENCE: the run ends pending", BirthdayReconciler.RunStatus.PENDING, result.status)
            assertEquals("STOP_FENCE: because it was stopped", "stopped", result.reason)
            assertEquals("STOP_FENCE: nothing is reported written", emptyList<String>(), result.written)
            assertFalse("the ordinary event is not deleted", itemMgr.fetch(ordinary.uid).isDeleted)
            assertEquals("the ordinary event is unchanged", ORDINARY_ICS, String(itemMgr.fetch(ordinary.uid).content, Charsets.UTF_8))
            assertEquals("the calendar holds exactly what was seeded", setOf(generated.uid, ordinary.uid), fake.itemUids(calendar.uid))
        }, { lastPage.release() }, {
            executor.shutdownNow()
            check(executor.awaitTermination(30, TimeUnit.SECONDS)) { "the run did not end" }
        }, { fake.itemPageSize = 50 })
    }

    /**
     * Preservation control for the stop gate (plan amendment G2, T4): a post-check listing that
     * stalls is an incomplete check, PENDING "post-check", as today. The run's post-check inventory
     * request (its second collection listing) is held; meanwhile the address book's item listing is
     * made to stall, so only the post-check's listing of it, from the cursor the pass saved, repeats
     * its cursor. Default gate. Expected to pass before and after the stop gate exists.
     */
    @Test fun aPostCheckListingThatStallsStillEndsPendingPostCheck() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size
        val postCheckInventory = fake.hold("POST", Regex(Regex.escape("collection/list_multi/")), skip = 1)
        val executor = Executors.newSingleThreadExecutor()
        withRestores({
            val run = executor.submit<BirthdayReconciler.RunResult> { BirthdayReconciler.reconcile(server, username, admit) }
            postCheckInventory.awaitArrival()

            // Controls while the post-check's inventory request is held: the pass is complete.
            val held = checkNotNull(postCheckInventory.request) { "the held request is recorded" }
            assertTrue("the held request is a collection listing from the pass's saved cursor",
                held.startsWith("POST collection/list_multi/") && held.contains("stoken=s"))
            assertEquals("the pass wrote its one event, fenced on the calendar root", listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
            assertEquals("the pass listed the address book once", 1,
                fake.requests.drop(requestsBefore).count { it.startsWith("GET collection/${book.uid}/item/") })

            fake.stallItemList(book.uid, FakeEtebaseServer.Stall.SAME_CURSOR)
            val requestsAtRelease = fake.requests.size
            postCheckInventory.release()
            val result = run.get(60, TimeUnit.SECONDS)
            val afterRelease = fake.requests.toList().drop(requestsAtRelease)
            fake.stallItemList(book.uid, null)

            assertTrue("the post-check asked the address book's listing from its saved cursor",
                afterRelease.any { it.startsWith("GET collection/${book.uid}/item/") && it.contains("stoken=") })
            assertEquals("CONTROL_STALL: an incomplete post-check ends pending", BirthdayReconciler.RunStatus.PENDING, result.status)
            assertEquals("CONTROL_STALL: reported as post-check, not as the stalled listing", "post-check", result.reason)
            assertEquals("CONTROL_STALL: the pass's write is reported", listOf(calendar.uid), result.written)
            assertEquals("CONTROL_STALL: no upload after the check", emptyList<String>(), afterRelease.filter { UPLOAD.matches(it) })
            val expected = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(
                BirthdayCalendar.eventUid(book.uid, contact.uid), "Ada Lovelace", 12, 10))
            assertEquals("the pass's event stays", listOf(expected),
                generatedLive(calendar.uid).map { BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8)) })
            assertEquals("the contact is untouched", setOf(contact.uid), fake.itemUids(book.uid))
        }, { postCheckInventory.release() }, { fake.stallItemList(book.uid, null) }, {
            executor.shutdownNow()
            check(executor.awaitTermination(30, TimeUnit.SECONDS)) { "the run did not end" }
        })
    }

    /**
     * The stop gate at a landed retirement (plan amendment G2, T2, C4): of two exactly-self active
     * calendars, the one with the larger uid gets the run's first write, its conditional retirement
     * update (`POST collection/<duplicate>/item/transaction/`, no dependencies). The stand-in applies
     * it and holds its answer. While it is held the retirement is read back through a second session,
     * then the run's gate is turned false and the real answer released. From then on the run may send
     * nothing: no read-back of the retired calendar, no cleanup of its generated leftover (left for a
     * later F3 repair), nothing into the canonical calendar; it ends PENDING "stopped" with the retired
     * calendar reported written. The chunk check (C5) already stops the cleanup chunk today, so the
     * first RETIRE_STOP assertion is the request trace: today the run still reads the calendar back.
     */
    @Test fun aRunToldToStopAfterARetirementLandedSkipsItsReadBackAndCleanup() {
        val (canonical, duplicate) = listOf(
            soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)),
            soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)),
        ).sortedBy { it.uid }.let { it[0] to it[1] }
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val uid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val leftover = uploadItem(duplicate, uid, BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10)))
        val duplicateOrdinary = uploadItem(duplicate, "ordinary-dentist", ORDINARY_ICS)
        val canonicalOrdinary = uploadItem(canonical, "ordinary-dentist", ORDINARY_ICS)
        val collections = fake.collectionUids()
        // A second SDK session of the same user, used only by this thread while the run's own is busy.
        val other = com.etebase.client.Account.restore(
            Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
        val retirementPath = "POST collection/${duplicate.uid}/item/transaction/"
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size
        val keepGoing = AtomicBoolean(true)
        val retirement = fake.hold("POST", Regex(Regex.escape("collection/${duplicate.uid}/item/transaction/")), answerFirst = true)
        val executor = Executors.newSingleThreadExecutor()
        withRestores({
            val run = executor.submit<BirthdayReconciler.RunResult> {
                BirthdayReconciler.reconcile(server, username, admit) { keepGoing.get() }
            }
            retirement.awaitArrival()

            // Controls while its answer is held: the run's first write, a dependency-free calendar update, and it landed.
            val held = checkNotNull(retirement.request) { "the held request is recorded" }
            assertEquals("the held request is the duplicate calendar's transaction", retirementPath, held.substringBefore('?'))
            assertEquals("it is the run's only upload so far", listOf(retirementPath), uploadLines(requestsBefore))
            assertEquals("a calendar update carries no dependency", listOf(emptyList<String>()), fake.uploadDeps.drop(since))
            val otherCalendars = other.collectionManager
            assertEquals("the retirement landed on the server", MARKER_RETIRED,
                String(otherCalendars.fetch(duplicate.uid).content, Charsets.UTF_8))
            assertEquals("the canonical calendar is still active", MARKER_ACTIVE,
                String(otherCalendars.fetch(canonical.uid).content, Charsets.UTF_8))

            keepGoing.set(false)
            val requestsAtRelease = fake.requests.size
            val depsAtRelease = fake.uploadDeps.size
            retirement.release()
            val result = run.get(60, TimeUnit.SECONDS)
            // What the run sent after the release, taken before this test's own reads below.
            val afterRelease = fake.requests.toList().drop(requestsAtRelease)
            val depsAfterRelease = fake.uploadDeps.toList().drop(depsAtRelease)

            assertEquals("RETIRE_STOP: no request follows the landed retirement, not even its read-back",
                emptyList<String>(), afterRelease)
            assertEquals("RETIRE_STOP: no upload after the stop", emptyList<List<String>>(), depsAfterRelease)
            assertEquals("RETIRE_STOP: the run ends pending", BirthdayReconciler.RunStatus.PENDING, result.status)
            assertEquals("RETIRE_STOP: because it was stopped", "stopped", result.reason)
            assertEquals("RETIRE_STOP: only the retired calendar is reported written", listOf(duplicate.uid), result.written)
            val colMgr = server.collectionManager
            assertEquals("the landed retirement stays", MARKER_RETIRED, String(colMgr.fetch(duplicate.uid).content, Charsets.UTF_8))
            assertEquals("the canonical calendar stays active", MARKER_ACTIVE, String(colMgr.fetch(canonical.uid).content, Charsets.UTF_8))
            val duplicateItems = freshItemManager(duplicate.uid)
            assertFalse("the retired calendar's generated leftover stays for a later repair", duplicateItems.fetch(leftover.uid).isDeleted)
            assertFalse("its ordinary event is not deleted", duplicateItems.fetch(duplicateOrdinary.uid).isDeleted)
            assertEquals("its ordinary event is unchanged", ORDINARY_ICS, String(duplicateItems.fetch(duplicateOrdinary.uid).content, Charsets.UTF_8))
            val canonicalItems = freshItemManager(canonical.uid)
            assertFalse("the canonical ordinary event is not deleted", canonicalItems.fetch(canonicalOrdinary.uid).isDeleted)
            assertEquals("the canonical ordinary event is unchanged", ORDINARY_ICS,
                String(canonicalItems.fetch(canonicalOrdinary.uid).content, Charsets.UTF_8))
            assertEquals("nothing is generated into the canonical calendar", emptyList<Item>(), generatedLive(canonical.uid))
            assertEquals("no collection is created or removed", collections, fake.collectionUids())
            assertEquals("the contact itself is untouched", setOf(contact.uid), fake.itemUids(book.uid))
        }, { retirement.release() }, {
            executor.shutdownNow()
            check(executor.awaitTermination(30, TimeUnit.SECONDS)) { "the run did not end" }
        })
    }

    /**
     * The stop gate before a retirement (plan amendment G2, T2, C3): the same two exactly-self active
     * calendars and a complete source. The run's last read before any write, its listing of the address
     * book, is held; then the run's gate is turned false and the listing released. From then on the run
     * may send nothing: the calendar with the larger uid is not retired, nothing is cleaned or generated,
     * and it ends PENDING "stopped" with nothing reported written. Today nothing gates the conditional
     * retirement update, so the first RETIRE_STOP assertion fails on the duplicate's marker.
     */
    @Test fun aRunToldToStopBeforeARetirementLeavesBothCalendarsActiveAndWritesNothing() {
        val (canonical, duplicate) = listOf(
            soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)),
            soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)),
        ).sortedBy { it.uid }.let { it[0] to it[1] }
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val uid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val leftover = uploadItem(duplicate, uid, BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(uid, "Ada Lovelace", 12, 10)))
        val duplicateOrdinary = uploadItem(duplicate, "ordinary-dentist", ORDINARY_ICS)
        val canonicalOrdinary = uploadItem(canonical, "ordinary-dentist", ORDINARY_ICS)
        val collections = fake.collectionUids()
        // A second SDK session of the same user, used only by this thread while the run's own is busy.
        val other = com.etebase.client.Account.restore(
            Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size
        val keepGoing = AtomicBoolean(true)
        val bookListing = fake.hold("GET", Regex(Regex.escape("collection/${book.uid}/item/")), answerFirst = true)
        val executor = Executors.newSingleThreadExecutor()
        withRestores({
            val run = executor.submit<BirthdayReconciler.RunResult> {
                BirthdayReconciler.reconcile(server, username, admit) { keepGoing.get() }
            }
            bookListing.awaitArrival()

            // Controls while the last read is held: it is the book's listing, and nothing has been written.
            val held = checkNotNull(bookListing.request) { "the held request is recorded" }
            assertEquals("the held request is the address book's item listing",
                "GET collection/${book.uid}/item/", held.substringBefore('?'))
            assertEquals("no upload before the stop", emptyList<String>(), uploadLines(requestsBefore))
            assertEquals("no upload dependency before the stop", emptyList<List<String>>(), fake.uploadDeps.drop(since))
            val otherCalendars = other.collectionManager
            assertEquals("the duplicate calendar is active before the stop", MARKER_ACTIVE,
                String(otherCalendars.fetch(duplicate.uid).content, Charsets.UTF_8))
            assertEquals("the canonical calendar is active before the stop", MARKER_ACTIVE,
                String(otherCalendars.fetch(canonical.uid).content, Charsets.UTF_8))

            keepGoing.set(false)
            val requestsAtRelease = fake.requests.size
            val depsAtRelease = fake.uploadDeps.size
            bookListing.release()
            val result = run.get(60, TimeUnit.SECONDS)
            // What the run sent after the release, taken before this test's own reads below.
            val afterRelease = fake.requests.toList().drop(requestsAtRelease)
            val depsAfterRelease = fake.uploadDeps.toList().drop(depsAtRelease)

            val colMgr = server.collectionManager
            assertEquals("RETIRE_STOP: the duplicate calendar is not retired after the stop", MARKER_ACTIVE,
                String(colMgr.fetch(duplicate.uid).content, Charsets.UTF_8))
            assertEquals("RETIRE_STOP: no request follows the held listing", emptyList<String>(), afterRelease)
            assertEquals("RETIRE_STOP: no upload after the stop", emptyList<List<String>>(), depsAfterRelease)
            assertEquals("RETIRE_STOP: the run ends pending", BirthdayReconciler.RunStatus.PENDING, result.status)
            assertEquals("RETIRE_STOP: because it was stopped", "stopped", result.reason)
            assertEquals("RETIRE_STOP: nothing is reported written", emptyList<String>(), result.written)
            assertEquals("the canonical calendar stays active", MARKER_ACTIVE, String(colMgr.fetch(canonical.uid).content, Charsets.UTF_8))
            val duplicateItems = freshItemManager(duplicate.uid)
            assertFalse("the duplicate's generated event is not deleted", duplicateItems.fetch(leftover.uid).isDeleted)
            assertFalse("its ordinary event is not deleted", duplicateItems.fetch(duplicateOrdinary.uid).isDeleted)
            assertEquals("its ordinary event is unchanged", ORDINARY_ICS, String(duplicateItems.fetch(duplicateOrdinary.uid).content, Charsets.UTF_8))
            val canonicalItems = freshItemManager(canonical.uid)
            assertFalse("the canonical ordinary event is not deleted", canonicalItems.fetch(canonicalOrdinary.uid).isDeleted)
            assertEquals("the canonical ordinary event is unchanged", ORDINARY_ICS,
                String(canonicalItems.fetch(canonicalOrdinary.uid).content, Charsets.UTF_8))
            assertEquals("nothing is generated into the canonical calendar", emptyList<Item>(), generatedLive(canonical.uid))
            assertEquals("no collection is created or removed", collections, fake.collectionUids())
            assertEquals("the contact itself is untouched", setOf(contact.uid), fake.itemUids(book.uid))
        }, { bookListing.release() }, {
            executor.shutdownNow()
            check(executor.awaitTermination(30, TimeUnit.SECONDS)) { "the run did not end" }
        })
    }

    /**
     * The stop gate before the first read (plan amendment G2, T3, C1/C2): the run's gate answers false from
     * the start. Nothing may be sent at all, not even the inventory listing, and the run ends PENDING
     * "stopped" with nothing reported written. The fixture is the one
     * [aCompleteEmptySourceTombstonesOnlyGeneratedEventsWithAFencedWrite] uses (with the gate open the run
     * tombstones the generated leftover), so a run that reads here is one that would write. Today the run
     * reads everything first and only its chunk check (C5) stops it, so the first READ_STOP assertion is the
     * request trace.
     */
    @Test fun aRunThatMayNotContinueFromTheStartSendsNoRequest() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val generated = uploadItem(calendar, GENERATED_UID, GENERATED_ICS)
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val collections = fake.collectionUids()
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size

        val result = BirthdayReconciler.reconcile(server, username, admit) { false }
        // What the run sent, taken before this test's own reads below.
        val sent = fake.requests.toList().drop(requestsBefore)
        val deps = fake.uploadDeps.toList().drop(since)

        assertEquals("READ_STOP: a run that may not continue sends no request at all", emptyList<String>(), sent)
        assertEquals("READ_STOP: no upload", emptyList<List<String>>(), deps)
        assertEquals("READ_STOP: the run ends pending", BirthdayReconciler.RunStatus.PENDING, result.status)
        assertEquals("READ_STOP: because it was stopped", "stopped", result.reason)
        assertEquals("READ_STOP: nothing is reported written", emptyList<String>(), result.written)
        val itemMgr = freshItemManager(calendar.uid)
        assertFalse("the generated leftover is not deleted", itemMgr.fetch(generated.uid).isDeleted)
        assertEquals("the generated leftover is unchanged", GENERATED_ICS, String(itemMgr.fetch(generated.uid).content, Charsets.UTF_8))
        assertFalse("the ordinary event is not deleted", itemMgr.fetch(ordinary.uid).isDeleted)
        assertEquals("the ordinary event is unchanged", ORDINARY_ICS, String(itemMgr.fetch(ordinary.uid).content, Charsets.UTF_8))
        assertEquals("the active marker is kept", MARKER_ACTIVE, String(server.collectionManager.fetch(calendar.uid).content, Charsets.UTF_8))
        assertEquals("the calendar holds exactly what was seeded", setOf(generated.uid, ordinary.uid), fake.itemUids(calendar.uid))
        assertEquals("no collection is created or removed", collections, fake.collectionUids())
    }

    /**
     * The stop gate during the post-check (plan amendment G2, T3, C2 and the post-check's own stop): the gate
     * stays open through the pass, which writes the contact's event. The post-check's inventory request (the
     * run's second collection listing, from the cursor the pass saved) is held; then the gate is turned false
     * and the request released. From then on the run may send nothing more (no listing of the address book
     * from its cursor), and it ends PENDING "stopped", neither "post-check" nor DONE, with the pass's write
     * still reported. A post-check listing that stalls stays "post-check"
     * ([aPostCheckListingThatStallsStillEndsPendingPostCheck]). Today the post-check reads on and the run ends
     * DONE, so the first READ_STOP assertion is the request trace.
     */
    @Test fun aRunToldToStopDuringItsPostCheckSendsNothingMoreAndEndsPendingStopped() {
        val calendar = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE))
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val book = soleOwned(uploadCollection(Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", ""))
        val contact = uploadItem(book, "contact-ada", ADA_VCARD)
        val transactionPath = "POST collection/${calendar.uid}/item/transaction/"
        val since = fake.uploadDeps.size
        val requestsBefore = fake.requests.size
        val keepGoing = AtomicBoolean(true)
        val postCheckInventory = fake.hold("POST", Regex(Regex.escape("collection/list_multi/")), skip = 1)
        val executor = Executors.newSingleThreadExecutor()
        withRestores({
            val run = executor.submit<BirthdayReconciler.RunResult> {
                BirthdayReconciler.reconcile(server, username, admit) { keepGoing.get() }
            }
            postCheckInventory.awaitArrival()

            // Controls while the post-check's inventory request is held: the pass is complete, and it wrote.
            val held = checkNotNull(postCheckInventory.request) { "the held request is recorded" }
            assertTrue("the held request is a collection listing from the pass's saved cursor",
                held.startsWith("POST collection/list_multi/") && held.contains("stoken=s"))
            assertEquals("the pass wrote its one event, as one transaction into the calendar",
                listOf(transactionPath), uploadLines(requestsBefore))
            assertEquals("fenced on the calendar root", listOf(listOf(calendar.uid)), fake.uploadDeps.drop(since))
            assertEquals("the pass listed the address book once", 1,
                fake.requests.drop(requestsBefore).count { it.startsWith("GET collection/${book.uid}/item/") })

            keepGoing.set(false)
            val requestsAtRelease = fake.requests.size
            val depsAtRelease = fake.uploadDeps.size
            postCheckInventory.release()
            val result = run.get(60, TimeUnit.SECONDS)
            // What the run sent after the release, taken before this test's own reads below.
            val afterRelease = fake.requests.toList().drop(requestsAtRelease)
            val depsAfterRelease = fake.uploadDeps.toList().drop(depsAtRelease)

            assertEquals("READ_STOP: no request follows the held post-check listing", emptyList<String>(), afterRelease)
            assertEquals("READ_STOP: no upload after the stop", emptyList<List<String>>(), depsAfterRelease)
            assertEquals("READ_STOP: the run ends pending", BirthdayReconciler.RunStatus.PENDING, result.status)
            assertEquals("READ_STOP: because it was stopped, not as an incomplete post-check", "stopped", result.reason)
            assertEquals("READ_STOP: the pass's write is still reported", listOf(calendar.uid), result.written)
            val expected = BirthdayCalendar.fieldsOf(BirthdayCalendar.BirthdayEvent(
                BirthdayCalendar.eventUid(book.uid, contact.uid), "Ada Lovelace", 12, 10))
            assertEquals("the pass's event stays", listOf(expected),
                generatedLive(calendar.uid).map { BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8)) })
            val calendarItems = freshItemManager(calendar.uid)
            assertFalse("the ordinary event is not deleted", calendarItems.fetch(ordinary.uid).isDeleted)
            assertEquals("the ordinary event is unchanged", ORDINARY_ICS, String(calendarItems.fetch(ordinary.uid).content, Charsets.UTF_8))
            assertEquals("the active marker is kept", MARKER_ACTIVE, String(server.collectionManager.fetch(calendar.uid).content, Charsets.UTF_8))
            assertEquals("the contact is untouched", setOf(contact.uid), fake.itemUids(book.uid))
        }, { postCheckInventory.release() }, {
            executor.shutdownNow()
            check(executor.awaitTermination(30, TimeUnit.SECONDS)) { "the run did not end" }
        })
    }

    // ---- fixture ----

    /** The fresh, complete listing's live items whose parsed event UID has the generated form. */
    private fun generatedLive(collectionUid: String): List<Item> = liveItems(collectionUid).filter {
        BirthdayCalendar.eventFields(String(it.content, Charsets.UTF_8))?.uid?.let { uid -> GENERATED_FORM.matches(uid) } == true
    }

    /** Each upload since the marks, as (request line without query, dependency uids), in order. */
    private fun uploads(requestsSince: Int, depsSince: Int): List<Pair<String, List<String>>> {
        val lines = uploadLines(requestsSince)
        val deps = fake.uploadDeps.drop(depsSince)
        assertEquals("every upload line has its recorded dependencies", lines.size, deps.size)
        return lines.zip(deps)
    }

    private fun uploadCollection(type: String, name: String, content: String): Collection {
        val colMgr = server.collectionManager
        val collection = colMgr.create(type, ItemMetadata().apply { this.name = name }, content)
        colMgr.upload(collection)
        return collection
    }

    /** The collection's complete member list is exactly this SDK user, at Admin level. */
    private fun soleOwned(collection: Collection): Collection {
        fake.setMembers(collection.uid, listOf(username to ADMIN))
        return collection
    }

    private fun uploadItem(collection: Collection, name: String, content: String): Item {
        val itemMgr = server.collectionManager.getItemManager(collection)
        val item = itemMgr.create(ItemMetadata().apply {
            this.name = name
            mtime = 1_000L
        }, content)
        itemMgr.batch(arrayOf(item))
        return item
    }

    private fun freshItemManager(collectionUid: String) = server.collectionManager.let { it.getItemManager(it.fetch(collectionUid)) }

    /** A fresh, complete listing of the collection's items that are not deleted. */
    private fun liveItems(collectionUid: String): List<Item> {
        val listed = freshItemManager(collectionUid).list()
        assertTrue("the listing is complete", listed.isDone)
        return listed.data.filter { !it.isDeleted }
    }

    /** The upload request lines since [since], without their query. */
    private fun uploadLines(since: Int) = fake.requests.drop(since).filter { UPLOAD.matches(it) }.map { it.substringBefore('?') }

    /**
     * Runs [body], then every one of [restores] even if an earlier one fails. A failure of [body]
     * stays the reported failure, with restore failures attached as suppressed; otherwise the first
     * restore failure fails the test, with the others suppressed.
     */
    private fun withRestores(body: () -> Unit, vararg restores: () -> Unit) {
        var primary: Throwable? = null
        try {
            body()
        } catch (t: Throwable) {
            primary = t
        }
        val failures = ArrayList<Throwable>()
        for (restore in restores) {
            try {
                restore()
            } catch (t: Throwable) {
                failures += t
            }
        }
        primary?.let { failure ->
            failures.forEach(failure::addSuppressed)
            throw failure
        }
        failures.firstOrNull()?.let { failure ->
            failures.drop(1).forEach(failure::addSuppressed)
            throw failure
        }
    }

    companion object {
        private val UPLOAD = Regex("POST collection/[^/]+/item/(transaction|batch)/.*")

        /** The server's access levels as the fake stores them: 0 read-only, 1 admin, 2 read-write. */
        private const val READ_ONLY = 0L
        private const val ADMIN = 1L
        private const val READ_WRITE = 2L
        private const val OTHER_USERNAME = "birthday-reconcile-other-member"

        /** The shared-v1 marker bytes (`contracts/birthday-calendar/v1-vectors.json`, marker vector 1). */
        private const val MARKER_ACTIVE = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"active\"}"
        private const val MARKER_RETIRED = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"retired\"}"
        private const val OTHER_GENERATED_UID = "ss-bday1-1615be37fbc2437021b9d4f73fdac5e2"
        private val GENERATED_FORM = Regex("ss-bday1-[0-9a-f]{32}")

        private const val ADA_VCARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c-ada\r\nFN:Ada Lovelace\r\nBDAY:1815-12-10\r\nEND:VCARD\r\n"
        private const val ADA_RENAMED_VCARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c-ada\r\nFN:Ada King\r\nBDAY:1815-12-11\r\nEND:VCARD\r\n"
        private const val GRACE_VCARD = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:c-grace\r\nFN:Grace Hopper\r\nBDAY:1906-12-09\r\nEND:VCARD\r\n"
        private const val LEE_VCARD = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:c-lee\r\nFN:Lee\r\nBDAY:--02-29\r\nEND:VCARD\r\n"

        /** Events vector 1's canonical text: a generated event whose source contact does not exist here. */
        private const val GENERATED_UID = "ss-bday1-c8970a5b3457981540f4ee428f84a1f4"
        private const val GENERATED_ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//Birthdays v1//EN\r\n" +
            "BEGIN:VEVENT\r\nUID:ss-bday1-c8970a5b3457981540f4ee428f84a1f4\r\nDTSTAMP:19720101T000000Z\r\n" +
            "DTSTART;VALUE=DATE:19720315\r\nDTEND;VALUE=DATE:19720316\r\nRRULE:FREQ=YEARLY\r\n" +
            "SUMMARY:🎂 Alex Example\r\nTRANSP:TRANSPARENT\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

        private const val ORDINARY_ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Other client//EN\r\n" +
            "BEGIN:VEVENT\r\nUID:ordinary-dentist\r\nDTSTAMP:20261031T120000Z\r\n" +
            "DTSTART:20261105T090000Z\r\nDTEND:20261105T100000Z\r\nSUMMARY:Dentist\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

        private val username = "birthday-reconcile-${System.nanoTime()}"

        /** One Etebase signup for the whole class; the session works against any stand-in server. */
        private val session: String by lazy {
            val fake = FakeEtebaseServer()
            val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            com.etebase.client.Account.signup(client, User(username, "birthday-reconcile@example.invalid"), "stand-in-server-only").save(null)
        }
    }
}
