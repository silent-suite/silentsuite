package io.silentsuite.sync.notes

import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import org.junit.Assert.assertEquals
import org.junit.Test

class NotesEditorPolicyTest {
    @Test fun onlyAnAbsentValueOrAnExactKnownOwnerIsUsable() {
        assertEquals(NotesEditor.NATIVE, AccountSettings.decodeNotesEditor("row", null))
        assertEquals(NotesEditor.NATIVE, AccountSettings.decodeNotesEditor("row", "row:native"))
        assertEquals(NotesEditor.WEB, AccountSettings.decodeNotesEditor("row", "row:web"))
        for (invalid in listOf("", "web", "row:android", "row:web:", "other:web", "other:native")) {
            assertEquals(invalid, NotesEditor.UNKNOWN, AccountSettings.decodeNotesEditor("row", invalid))
        }
    }
}
