package io.silentsuite.sync.birthdays

import com.etebase.client.Collection
import com.etebase.client.exceptions.EtebaseException

/**
 * The Birthdays marker of a calendar collection as this device holds it. Identity is only the
 * encrypted marker: an ordinary calendar named "Birthdays" is an ordinary calendar.
 */
internal object BirthdayCollections {
    /** The marker of content read by [content]; content that cannot be read is no marker. */
    fun marker(content: () -> ByteArray): BirthdayCalendar.MarkerState? = try {
        BirthdayCalendar.markerState(content())
    } catch (e: EtebaseException) {
        null
    }

    fun marker(col: Collection): BirthdayCalendar.MarkerState? = marker { col.content }

    /** A retired (turned-off) Birthdays calendar: never synced, hidden on the phone and in the app. */
    fun isRetired(col: Collection): Boolean = marker(col) == BirthdayCalendar.MarkerState.RETIRED

    /**
     * Whether a whole-calendar action (edit, delete, restoring an entry into it) is allowed: only
     * for a calendar whose content reads and carries no Birthdays marker, active or retired.
     * Content that cannot be read refuses, so an unreadable marker never opens such an action.
     */
    fun allowsCollectionActions(content: () -> ByteArray): Boolean = try {
        BirthdayCalendar.markerState(content()) == null
    } catch (e: EtebaseException) {
        false
    }

    fun allowsCollectionActions(col: Collection): Boolean = allowsCollectionActions { col.content }

    /**
     * The items a calendar with [marker] presents in the app: for the active Birthdays calendar only
     * generated birthdays (event UID of the generated form), for any other calendar every item. The
     * cache and the server keep every item's bytes; this only decides what is shown or exported.
     */
    fun <T> presentedItems(marker: BirthdayCalendar.MarkerState?, items: List<T>, content: (T) -> String): List<T> =
        if (marker != BirthdayCalendar.MarkerState.ACTIVE) items
        else items.filter { BirthdayCalendar.isGeneratedUid(BirthdayCalendar.eventFields(content(it))?.uid) }
}
