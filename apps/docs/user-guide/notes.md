# How to Manage Your Notes

Your notes are end-to-end encrypted: the server stores them encrypted and cannot read them. Only your devices can, and people you share a notebook with can read the notes in that notebook.

Notes is an experimental feature and is off by default. You can use it in the web app, including in a phone's browser, and in the Android app. Most of this page describes the web app; [Notes on Android](./apps/android.md#notes-experimental) covers the Android app.

Notes use the [Etebase Markdown notes](https://docs.etebase.com/type-specs/notes) collection type (`etebase.md.note`), so existing EteSync Notes notebooks on the same account appear in SilentSuite without conversion.

## Turn On Notes

1. Open **Settings → Experimental**.
2. Turn on **Enable Notes**. The switch becomes available once your account has finished syncing.
3. Open **Notes** from the navigation.

The setting is remembered for your account in this browser only, so turn it on in each browser where you want Notes. While it is off, the Notes page shows **Notes is experimental** with an **Open Experimental settings** link.

If your account has no notebooks yet, turning on Notes creates one named **Personal Notes**. No notebook is created when you sign in.

Turning Notes off hides it again. It does not delete notes or stop them from syncing.

## Notebooks

Notes are grouped into notebooks. Each notebook is its own encrypted collection, and you can share one the same way you share a calendar or task list.

- With more than one visible notebook, a row of notebook chips above the list narrows it. **All** shows every visible notebook, and each row then names its notebook.
- The sidebar lists your notebooks. To create one, select the **+** button (**Add notebook**) next to the **Notebooks** heading. Select a notebook's name or color square to show or hide it. Its actions menu has **Rename**, **Set as default**, **Change color**, and **Delete notebook**. The default notebook is marked with a star. A notebook you create becomes the default at once, so your next new note goes there, unless the list is narrowed to another notebook (see [Create a Note](#create-a-note)). Choose **Set as default** on another notebook to change it.
- When the sidebar is collapsed, the folder button next to **New note** opens it. On a phone, that button opens the notebooks sheet.
- A notebook's name and color sync to your other devices. Which notebooks are hidden, and which one is the default, is kept in this browser only: until you log out if you chose "Keep me signed in on this device" or use a self-hosted server, and otherwise only in the current tab.
- A note whose title and details this browser cannot decrypt is left out of the list, and the other notes still load, also when another device changes it later. The list does not say that a note was left out; an export does count it. A notebook that holds such a note cannot be deleted from the web app; see [Delete a Notebook](#delete-a-notebook).

### Delete a Notebook

Deleting a notebook removes it and every note in it from your apps. The server keeps them, encrypted; see [What the Server Sees in Notes](./notes-server-sees.md#deleting). The confirmation says how many notes this browser shows in it.

- You cannot delete your last notebook. Create another one first.
- Only an admin of a shared notebook can delete it. For other members, **Delete notebook** is turned off; they can leave the notebook instead: select it in **Settings → Sharing**, then **Leave**. A self-hosted SilentSuite server enforces this only from v0.5.22-beta. An older server also accepts the delete from members who can write to the notebook, for example from an earlier version of the web app, so on such a server, share a notebook read-only with anyone who should not be able to delete it.
- The web app does not delete a notebook while a note in it has changes that are not on the server yet, such as a note marked **Not saved**. It also refuses while this browser cannot confirm that it shows everything in the notebook, for example after a change on another device or for a note just moved there. Nor does it delete a notebook that holds a note this browser cannot read, because a delete cannot be undone and the web app cannot show you that note. In each case a message says why, and nothing is deleted.
- Deleting a notebook needs a connection.

## Create a Note

1. Open **Notes**.
2. Select **New note**. The new note is titled "Untitled", with the title selected, so you can type a title over it.
3. Write the body in Markdown or plain text.

The note saves automatically (see [Saving](#saving)). Creating a note needs a connection.

New notes go to the notebook the list is narrowed to. With **All** selected, they go to the default notebook, or, if there is none, to the notebook of the note you are reading, or else to the first notebook by name. Hidden and read-only notebooks are skipped.

The words under the **New note** button, for example "in Personal Notes", name the notebook the next note goes to. They change when you narrow the list or set another default, and, while there is no default that is shown and can be written to, when you open a note. A long name is cut short there; pointing at it shows the whole name, and a screen reader reads the whole name as the button's description. Nothing is shown there while the button is turned off for lack of a subscription, or when no notebook you can write to is shown. If that notebook is shared, other members can read the new note.

## Edit a Note

Select a note in the list to open it. The list shows the most recently edited notes first, and each row shows when its note was last edited.

The editor highlights Markdown as you type and continues lists and quotes when you press Enter. Tab and Shift+Tab indent and outdent the current line or the selected lines. The undo history survives switching to the preview and back. It starts again when the editor takes in a newer version of the note's text saved somewhere else, so undo cannot bring back the text that version replaced. Press Ctrl+F (Cmd+F on macOS) to find or replace text inside the note.

Ctrl+B and Ctrl+I (Cmd+B and Cmd+I on macOS) put `**` or `*` around the selected text to make it bold or italic. With nothing selected, they insert the pair and place the cursor between them. Press the same key again to take the markup off: from the selected text, from the bold or italic text the cursor is in, or from an empty pair at the cursor. Ctrl+K (Cmd+K on macOS) turns the selected text into a link, `[text](url)`, and selects `url` so you can type the address over it. Square brackets in the text, outside code and images, get a backslash so the link stays intact. If the selected text is a web address starting with `http://` or `https://`, or a `mailto:` link, it becomes the link's address instead, and the cursor goes between the brackets for the link text. With nothing selected, Ctrl+K inserts `[](url)` with the cursor between the brackets. Spaces at either end of the selection, list, task, quote and heading markers at the start of the line, and a heading's closing `#` marks stay outside the markup. In a table, the markup stays inside one cell, so the `|` between cells stays outside. These keys change nothing when the selected text spans more than one line or more than one table cell, on the row of dashes under a table's header or outside a row's outer `|`, on a heading with no text, a heading underline or a code fence line, or where a backslash would escape the markup and make it show as plain characters. Ctrl+Z (Cmd+Z on macOS) undoes. Ctrl+Shift+Z and Ctrl+Y both redo, also with Caps Lock on; on macOS, Cmd+Shift+Z redoes.

Because Tab indents, moving keyboard focus out of the editor takes an extra step: press Escape and then Tab within two seconds, or press Ctrl+M (Shift+Alt+M on macOS) to make Tab move focus until you press it again.

The editor stores your text as you typed it and does not reformat it. The one exception is pasting an address that starts with `http://`, `https://`, `www.`, `mailto:` or `xmpp:` while plain text is selected: the selection becomes a Markdown link to that address, and a `www.` address gets `https://` in front.

Images and other files cannot be added to a note yet. In these cases the note does not change, any text you had selected stays, and a notice under the editor says so:

- You paste an image or a file, or content copied only as HTML.
- You drop an image, or a file that is not text.
- You drop text files together with an image or a file that is not text.

Text files dropped on their own go in where you drop them. When you paste an image or a file that comes with text, such as its name or web address, the text goes in, as with any paste of text. Dragging an image from a web page works the same way in browsers that send its address as text, such as Firefox.

Browser spellcheck is turned off in the title and the body, and autocorrect and writing suggestions are turned off in the body, because those features can send your text to third-party services. For the same reason, the note list, the body, and the preview ask the browser not to translate them. Notebook names in the sidebar, the notebook chips and the notebook menu are not marked this way.

Notes in a read-only notebook open read-only and have no **Delete** button. On the hosted service, notes also open read-only, and **New note** is turned off, while your account has no active subscription.

## Move a Note

In the web app, the notebook menu below the note's title shows which notebook the note is in. Choose another notebook there, then select **Move** to move the note. Choosing a notebook alone moves nothing, so you can go through the menu with the arrow keys first; Escape puts the menu back to the note's notebook. The menu lists the notebooks you can write to that are not hidden, and it is turned off for a read-only note or when there is no other such notebook. The note keeps its text and its last-edited time. Moving needs a connection.

In the Android app, open the note, open the menu in the top bar, and choose **Move to notebook**. A move there works offline and is sent at the next sync. [Notes on Android](./apps/android.md#move-a-note) says what happens when something gets in the way, such as a change on another device.

A note cannot change notebooks on the server, so a move creates the note again in the other notebook and then deletes the original. Other devices see the note appear in the new notebook and leave the old one, and its revision history starts over.

## Saving

Changes save automatically 1.5 seconds after you stop typing, when you switch to another note or leave Notes, and when the browser tab is hidden, for example when you switch tabs. Each save is encrypted on your device before it is sent.

A label next to the editor shows **Unsaved changes**, **Saving…**, **Saved**, or **Not saved**, and **Saved as a copy** on a note that **Save as a copy** just made. **Not saved** means the last save failed, for example while offline without local storage, or was refused because the note changed somewhere else (see [When a Note Changes in Two Places](#when-a-note-changes-in-two-places)) or its notebook was deleted somewhere else (see [When a Notebook Is Deleted Somewhere Else](#when-a-notebook-is-deleted-somewhere-else)).

### Text That Was Not Saved

Text that was not saved stays in this browser when you switch notes or leave Notes, and comes back when you open the note again. Text whose save was refused or failed is also kept, encrypted, in this browser's offline storage for your account, so it comes back after you reload the tab. It also comes back after you close the tab if you chose "Keep me signed in on this device" or use a self-hosted server. On the hosted service with that setting off (the default), opening SilentSuite in a new tab while you are online and no other tab is signed in to the same account signs you out and deletes the text. A tab the browser restores, or a duplicated tab, can keep the sign-in and the text (see [What a Signed-In Browser Keeps](./encryption-explained.md#what-a-signed-in-browser-keeps)). Refused text comes back with **Save as a copy**; text whose save failed is saved again when you open the note. Reopened this way, the text counts as unsaved until it is saved or copied.

The key that encrypts this text is stored with it in this browser's profile, so while you are signed in, anyone who can use this browser profile, or who has a copy of its files, can read it. Logging out deletes it.

When your session ends without **Log out**, the browser deletes this key too, once the app notices, which can be the next time you open SilentSuite in this browser. Before that, the app keeps the text under your account's own key when it can (see [When Your Session Ends](#when-your-session-ends)).

When it cannot and the sync server no longer accepted the session, you stay signed in, and the text and this key stay, as that section describes.

Text the browser has not stored yet, such as typing in the last moments before the tab closes, is lost when the tab closes or reloads. The page asks the browser to confirm first, but not every browser shows that question.

A note whose last save is still running opens read-only until that save ends.

Safari can delete the text this browser keeps, which includes edits waiting to sync:

- **The rule.** Safari deletes a website's stored data after seven days of Safari use without a tap, click or key press on that website. Scrolling does not count.
- **The Home Screen app.** On iPhone and iPad, SilentSuite opened from the Home Screen as a web app is exempt from that rule. See [Safari or the Home Screen app](./apps/web.md#safari-or-the-home-screen-app).
- **The notice.** In Safari, and in other browsers built on Apple's WebKit engine, such as Chrome and Firefox on iPhone, a note marked **Not saved** shows a notice that says so and offers **Save as a copy**.

### Log Out

Logging out deletes this browser's offline storage, and the account key and notebook names the browser keeps while you are signed in ([What a Signed-In Browser Keeps](./encryption-explained.md#what-a-signed-in-browser-keeps) explains where they are kept).

Before deleting anything, the app counts the changes that are only on this device: edits waiting to sync, changes that failed or are held, and note text that was not saved in that tab. It does this for **Log out** in the menu at the top right, and for **Sign out of this device** in Security settings on a self-hosted server.

If there are any, or if they cannot be counted, the app says how many and offers **Sync now**, **Cancel**, and **Log out and delete**, which asks once more before deleting them. The count includes changes still kept from an earlier session end, for any account, which **Log out** deletes too.

### When Your Session Ends

Your session can end without **Log out**: it expires, it is ended on another device (changing your password does that), or the server no longer accepts it. The app then signs you out in this browser.

Before it deletes your account's data from the browser, the tab that notices keeps the changes that are only on this device: edits waiting to sync, changes that failed or are held, and note text not yet saved in that tab.

It encrypts them with your account's own encryption key, together with this browser's copy of each item a change needs to be sent, an item waiting to be deleted included.

The browser then deletes its copy of that key with the rest, so once every tab signed in to that account has signed out (a closed tab the browser can restore has not), nothing left in this browser can decrypt them until you sign in again as the same account. None of this is sent to the server.

- The exception: if the browser could not read its saved session as the session ended, or could not delete it when only that tab signed out, it leaves that session in place, and with it the key to those changes, until a later session end or Log out in this browser deletes it.
  - If it cannot delete that session while clearing the rest, it deletes this account's kept changes, and any the session could open, instead.

If the browser cannot keep them, for example because its storage is full or it does not support Web Locks (Safari before 15.4), those it could not keep are deleted with the rest, and the sign-in page says so. When the sync server no longer accepted the session, nothing is deleted (see the end of this section).

Note text not yet saved is the exception. When the sync server no longer accepts the session and the browser cannot store that text, you stay signed in, with the text in its editor, and a message asks you to copy it before you log out; until then, each save shows an error.

When the session ends for another reason, that text is not kept: the sign-in page says so, and does not count it.

In a second tab of the same account that notices after another tab already ended the session, the browser cannot store that text either: that end recorded that the session ended, which stops this browser from storing more changes for the account, and usually also deleted the key the text would be encrypted with. The second tab does as described above.

The sign-in page then says how many changes are kept and until when they can be sent, and offers **Delete now**.

- **Signing in to the same account** puts them back with the changes waiting to sync, and they are sent from there. Kept note text whose save failed is sent once you open that note in this browser; text the server refused comes back with **Save as a copy**. If the browser cannot check its local data for that account then, they wait for a later start.
  - If you changed an item again in this browser since its changes were kept, that newer change replaces a kept deletion, move, or edit of a calendar event or task, which is never sent.
  - Until that newer change is sent or you discard it, the kept one it replaces stays kept. It is deleted at the next start after that.
  - A kept note edit or contact change is put back and sent before the newer change.
  - A kept new item is put back with the edits made to it since. If it was deleted since, neither is sent.
  - A kept change this browser cannot decrypt stays listed at the top of the page, and is never sent, until you discard it or it expires.
  - Before it puts back an edit, move or deletion of an item the page had loaded, the app asks the server for that item's current version.
  - If that version differs from the version the page last read from the server, or the item was deleted, the change stays listed at the top of the page and is never sent, so it does not replace that newer version, until you discard it or it expires.
  - A change saved after that check, in another tab or on another device, can still be lost to a kept edit, move or deletion of a calendar event or task, which carries no version. The kept change is sent when this browser syncs, which can be much later if it goes offline or its sync keeps failing.
  - An edit that carries the version it was made on, as contact and note edits do, is not asked about: it is checked against that version when it syncs.
  - If the server cannot be asked, or does not answer within 10 seconds (one limit for all of these changes), the change waits for a later start.
  - Until those answers arrive, the sign-in holds this browser's offline queue. A save in another tab that has to wait for that queue shows an error after 10 seconds and is not saved; save it again.
  - While a change waits or stays listed, the other kept changes of its item stay kept with it.
  - A change to an item the page had not loaded when the session ended is put back without this check.
- **Signing in to another account**, or signing up, deletes them when that account opens in this browser, as does reloading a tab still signed in to another account. A sign-up left unfinished keeps them.
- **A failed sign-in** keeps them.
- **Delete now** deletes the changes it counted, after one confirmation, then says they were deleted. **Log out** deletes them too.
  - Changes kept after it counted, for example when a session ends in another tab, stay kept, and the notice then shows them.
  - If a sign-in in another tab put them back first, to be sent, nothing is deleted, and the page says so.
- They are deleted **30 days** after the session ended, the next time SilentSuite opens in this browser. Safari can delete them sooner: it deletes a website's storage after seven days of Safari use without a tap, click or key press on that website, unless on iPhone or iPad the website runs from the Home Screen.

A note save refused because the session ended takes you to the sign-in page, which says what was kept, unless the browser could not store the note's text or keep the changes, as described in this section.

On the hosted service with "Keep me signed in on this device" off, closing the last SilentSuite tab ends the session on purpose. The next tab has no key to keep the changes with, so it deletes them, as [Text That Was Not Saved](#text-that-was-not-saved) describes.

When the sync server no longer accepts the session, the page keeps the changes before it signs you out. While it does, notes are read-only and a save in any tab shows an error.

If the browser could not keep every change, you stay signed in, with every change still in this browser, this browser's key for them included, and a message says they could not be kept for your next sign-in. Each save then shows an error.

Any it kept before it stopped are handled like other kept changes, as described above. **Log out** counts them and deletes them after its confirmation. If the session later ends another way, the app tries again to keep them.

If you signed in again in another tab since, a tab still using the refused session does one of these:

- **Same account**, and this browser keeps you signed in (on a self-hosted server, or with "Keep me signed in on this device" on): that tab keeps nothing and stays signed in, and each save in it shows an error. Your new session and its changes stay as they are.
- **Same account**, with "Keep me signed in on this device" off: that tab cannot see your new session. It keeps the changes and signs out as described above, those made in your new tab included.
  - Its sign-out also ends the session your new tab uses, which the two tabs share. Saves there show an error; sign in again, and those changes come back.
- **Another account**: that tab signs out, in that tab only, and the other account's session and changes stay as they are. Changes it had already kept stay kept for your next sign-in, unless another account opens in this browser first, in a new tab, a sign-in or a reload, which deletes them.
  - Note text only in its open editor is not kept, and the sign-in page says so.

If the browser cannot read which account its local data belongs to, the tab signs out, in that tab only, and keeps its changes for your next sign-in, unless another account opens in this browser first. It deletes its own saved session, but leaves in place this browser's local copy of your calendar, contacts, tasks and notes, and any other account's changes.

## When a Note Changes in Two Places

If the same note changes in two places, SilentSuite does not overwrite either version.

In the web app, a save that conflicts is refused. The editor shows **Not saved**, keeps your text, and says why: the note changed somewhere else after you started editing, or this browser could not confirm that it did not. Two buttons let you decide what to do:

- **Save as a copy** saves your text as a new note in the same notebook, with a title that ends in "(conflicted copy)", and opens it. The other version stays as it is. If that notebook was deleted somewhere else, the copy goes to another notebook you choose (see [When a Notebook Is Deleted Somewhere Else](#when-a-notebook-is-deleted-somewhere-else)).
- **Show newer version** shows the other version, read-only, and changes nothing in your text. The note's row in the list then shows that version too.

If **Save as a copy** finds that an earlier version of the copy already reached the server, your newer text goes onto the copy and is kept the same way until it is saved there. If the copy was changed somewhere else before this browser could confirm that your latest text reached it, **Save as a copy** says so and keeps your text, and the next **Save as a copy** makes a new copy.

An edit made offline that conflicts is not sent when you reconnect. It stays in this browser, and a banner says it was not saved to the server because the note changed somewhere else after your edit, with **Retry** and **Discard** buttons. The same banner lists text whose save was refused online.

The Android app keeps both versions instead: the other version stays, and your text becomes a separate note whose title ends in "(conflicted copy)". See [Notes on Android](./apps/android.md#conflicts-and-unsynced-text).

### When a Notebook Is Deleted Somewhere Else

The server keeps a deleted notebook and would still accept notes saved into it, out of view. So before each save, the web app reads the note's notebook again. If another device deleted it, or this account can no longer read it (for example after you were removed from a shared notebook), the save is refused: the editor shows **Not saved**, keeps your text, and says the notebook is no longer available to this account.

The notebook then leaves the list. The open web app also notices a notebook deleted somewhere else, or one this account can no longer read, at its next check for changes, about every 30 seconds, and removes it as **Sync now** does. Its notes leave the list with it, except a note with text that was not saved, which stays, read-only.

For such a note, the editor has a **Notebook for the copy** menu instead of **Show newer version**. It lists the notebooks you can write to that are not hidden, and none is chosen for you, because the one you pick may be shared with other people. **Save as a copy** is turned off until you choose one, then saves your text there as a new note. It never saves into the deleted notebook. If no other notebook can take the text, add one or show a hidden one first. If an earlier **Save as a copy** of the same text may already have reached a notebook that the menu still offers, for example when its answer was lost, choosing a different notebook copies nothing: the message names the notebook where the earlier copy may be, and choosing that notebook saves your text onto that copy instead of making a second one. When that notebook is not in the menu, for example because you can no longer write to it or it is hidden, the notebook you choose gets a new copy, so the text may then be in both. After a reload, even with the note's own notebook available again, **Save as a copy** of that text copies nothing either: the message names the notebook where the earlier copy may be, and the menu appears, so the text goes there only when you choose that notebook again. If the menu no longer offers that notebook, or it is no longer in your list, **Save as a copy** makes a new copy as if there were no earlier one, so the text may then be in both.

A move into a notebook deleted somewhere else, or no longer available to this account, is not made: the editor says it could not move the note, the note stays where it was, and that notebook leaves the list.

**New note** in a notebook deleted somewhere else, or no longer available to this account, creates nothing: a message says so, and that notebook leaves the list.

Other apps that use the same notes format may overwrite a newer version without warning, so avoid editing the same note in SilentSuite and in another app at the same time.

## Preview Markdown

Select **Preview** to show the note rendered, and select it again to return to editing. On a narrow screen, such as a phone's, **Preview** and **Delete** show as icons only.

The preview supports standard Markdown, such as headings, lists, links, code blocks, and quotes, plus tables, task lists (`- [ ]` and `- [x]`), and strikethrough (`~~text~~`). Task list checkboxes are read-only in the preview; to check or clear one, change the `[ ]` or `[x]` in the text.

Only links to web addresses (`http://` and `https://`) and to email addresses (`mailto:`) are live, and they open in a new tab. Any other link is shown as its text. A web or email address typed as plain text stays text; put it in angle brackets, as in `<https://example.com>`, to make it a link.

Images are never loaded, so opening a note cannot tell the servers the images come from that you read it. In place of an image, the preview shows "Image not shown", followed by the image's description if it has one. Raw HTML inside a note is shown as text, never run.

Some notes are shown as plain text, with a line saying so, instead of formatted:

- A note that is too complex to format quickly: one nested more than about 100 levels deep, one whose tables hold more than 10,000 cells in all, or one that takes too long to format or would produce too many formatted parts, such as a very large note. For the cell count, the header row counts, and every row counts as wide as the table's header, so 500 columns and 21 rows is over the limit even when most cells are empty.
- Every note, in a browser that does not allow web workers.

Open **Preview** again to try again. When a note is plain text only because formatting it took too long or would produce too many parts, or because web workers are not allowed, a **Format anyway** button under the line formats that note on the page; the browser tab may stop responding while it does. A note nested too deeply or with too many table cells stays plain text. If **Format anyway** cannot format a note, Preview remembers it (the last such note only) and shows it as plain text without trying again until the note is edited, the page is reloaded, or you sign out.

The [Notes Markdown profile](https://github.com/silentsuite-io/silentsuite/blob/main/docs/contributing/notes-markdown.md) gives the exact rules.

## Search

The search box above the list matches note titles and text, within the notebook the list is narrowed to. It runs on your device over notes that are already decrypted, so nothing about your search or your notes is sent to the server. Hidden notebooks are not searched.

Search ignores case and accents: "cafe" finds "Café", and "strasse" finds "Straße". It also matches "ø", "ł", "đ", "æ" and "œ" to "o", "l", "d", "ae" and "oe".

## Delete a Note

1. Open the note.
2. Select **Delete** in the row below the title.
3. Confirm with **Delete note**.

The deletion syncs to your other devices. If the note changed somewhere else after this browser loaded it, nothing is deleted and the note stays in the list; no message says why. The server keeps the note's earlier versions, encrypted; see [What the Server Sees in Notes](./notes-server-sees.md#deleting).

In the Android app, open the note, open the menu in the top bar, and choose **Delete note**. See [Notes on Android](./apps/android.md#delete-a-note) for what happens to text that has not synced.

## Linked Contacts

In the web app, you can link a note to one or more contacts. The note then lists those contacts, and each contact's card lists its notes under **Linked notes** (see [Contacts](./contacts.md#linked-notes)).

To link contacts:

1. Open the note.
2. Select **Link contacts**, below the row with **Preview** and **Delete**.
3. Check the contacts to link. **Search contacts** narrows the list. The list shows contacts in address books that are not hidden, except those already linked to the note.
4. Select the button that counts the contacts you checked, such as **Link 2 contacts**.

Linked contacts appear next to **Link contacts**. Select one to open it in Contacts. To remove a link, select the **X** beside the contact. Linking and removing a link change neither the note nor the contact.

- Links are private to your account. They are kept in a separate encrypted collection that the web app never shares, so people you share a notebook or address book with do not see them. You can also link notes and contacts that others shared with you, including read-only ones.
- Links are in the web app only, while Notes is turned on in this browser. The Android app and the [SilentSuite Bridge](./apps/dav-bridge.md) do not show them.
- Linking and removing a link need a connection. On the hosted service, they also need an active subscription. While either is missing, **Link contacts** is turned off and the **X** buttons are hidden.
- A note does not show links to contacts in hidden address books.
- If links cannot be loaded, the note shows **Could not load links.** with a **Reload links** button.
- Exports leave links out: the Markdown files and the `.vcf` file do not mention them.

What happens to a note's links:

- **Moving the note in the web app:** the links move with it, right after the move. If the connection drops during the move, they stay with the original note, as they do after a move in the Android app. They also stay if the tab closes, you sign out, or you turn Notes off before this browser has moved them, for example while the connection is down.
- **Moving the note in the Android app:** the links stay with the original note. Once it is gone, linked contacts show **Unavailable note** in its place, with an **X** to remove that link.
- **Deleting the note:** its links stay. Linked contacts show **Unavailable note**, with an **X** to remove that link.
- **Deleting a linked contact:** the note shows **Unavailable contact**, with an **X** to remove that link.
- **Deleting a notebook or address book, or losing access to a shared one:** links to its notes or contacts are no longer shown.

**Unavailable note** and **Unavailable contact** appear only once the web app has checked with the server that the item is gone from a notebook or address book you can still read.

## Offline

Edits made while offline to a note that is already open are encrypted locally and sent when you reconnect, unless the note changed somewhere else in the meantime. Then your edit stays in this browser and is not sent (see [When a Note Changes in Two Places](#when-a-note-changes-in-two-places)). A note you delete while offline leaves the list at once, and the delete is sent when you reconnect. If the note has changes still waiting in this browser, the delete does not happen while you are offline, and no message says why. On the hosted service with "Keep me signed in on this device" off (the default), edits and deletes still waiting when you close the tab can be lost: opening SilentSuite in a new tab while you are online and no other tab is signed in to the same account signs you out and deletes them, as it does text that was not saved (see [Text That Was Not Saved](#text-that-was-not-saved)).

In Safari and other WebKit-based browsers, such as Chrome and Firefox on iPhone, the offline banner adds that the browser can delete edits kept on this device after seven days of browsing without using SilentSuite. See [Text That Was Not Saved](#text-that-was-not-saved).

In the web app, creating a note, moving one to another notebook, saving one as a copy, and deleting a notebook need a connection. While you are offline, **New note** and the notebook menu in the editor are turned off, and the page says why. They turn on again when the connection returns. In the Android app, a move works offline and is sent at the next sync.

Reloading the web app while offline opens the app ([Offline](./apps/web.md#offline) in the web app guide), but it cannot show your note list.

## Sharing

Share a notebook from **Settings → Sharing**: select **+ Share**, enter the other person's username or email address, choose an access level, tick the notebooks to share, and compare fingerprints before the invitations are sent. Select a shared notebook there to change someone's access, remove them, or cancel a pending invitation. An invitation sent to you appears at the top of the page; select **Review** to compare the sender's fingerprint before you accept. Members see the same notebook, end-to-end encrypted to the public keys you confirm. Before you share or accept, compare security fingerprints with each person over a separate channel, such as in person or on a call. The server supplies usernames and keys, so an unverified fingerprint gives no assurance about who receives access.

Read-only members can read notes but cannot change them. Only an admin can delete a shared notebook; a self-hosted SilentSuite server enforces this from v0.5.22-beta (see [Delete a Notebook](#delete-a-notebook)). See also [what happens when you remove a member](./collections.md#removing-a-member).

## Export

In the web app, **Settings → Export** saves notes as Markdown files in a `.zip`, with one folder per notebook and one `.md` file per note. Pick one notebook or **All notebooks**, which includes hidden notebooks. **Export All Data (.zip)** puts the same folders under `silentsuite-notes/`, next to your calendars, tasks, and contacts. Notes are included whenever your account has a notebook, even while Notes is turned off under **Settings → Experimental**. The Android app does not export notebooks yet.

Each file starts with a YAML header (frontmatter) holding the note's `title` and `modified` (when it was last edited), when the note has them, followed by the body exactly as stored. The header keeps the full title, but the file name may not. File names and notebook folder names follow these rules:

- A note whose title is empty, or has nothing left after the rules below, is saved as `Untitled.md`. A notebook folder in the same case is named `Notebook`.
- Characters that file systems refuse, such as `/` and `:`, and look-alikes of `/` and `\` become `_`. Invisible characters are removed.
- Names that Windows reserves, such as `CON`, get a leading `_`.
- Names longer than 60 bytes (60 unaccented letters, or 20 Chinese or Japanese characters) are cut.
- Names that would be the same get a number, such as `Ideas (2).md`.

The export lists your notebooks and notes from the server again, so it needs a connection, and decrypts every note in your browser: no note title, text, or notebook name is sent anywhere. A note that cannot be decrypted is left out, and a message says how many were left out. Changes to notes that are still waiting to sync on that device are not included until they sync. The `.zip` itself is not encrypted, so anyone who gets the file can read your notes. Links to contacts are not exported (see [Linked Contacts](#linked-contacts)).

## Keyboard and Screen Readers

In the web app:

- The note list is one Tab stop. Up Arrow and Down Arrow move between notes, Home and End go to the first and last note, and Enter or Space opens the note that has focus. With NVDA, the arrow keys read the list in browse mode; to move between notes with them, switch to focus mode with NVDA+Space.
- On a narrow screen, where the open note takes the place of the list, opening a note with the keyboard moves focus to its title. **Back** returns focus to that note in the list.
- Tab indents in the editor. To leave it with the keyboard, see [Edit a Note](#edit-a-note); while the editor has focus, a line below it says how. With NVDA, press Escape twice before Tab, or use Ctrl+M: NVDA takes the first Escape.
- To move a note, choose the notebook in the notebook menu, press Tab to reach **Move**, and press Enter. Focus then sits on the notebook menu of the moved note.
- After you delete a note, focus goes to the next note in the list, or to the one before it when the deleted note was last. If you moved focus somewhere else while the delete ran, it stays there.
- After Enter adds a notebook in the sidebar, or Escape closes the new notebook's name field, focus returns to the **Add notebook** button.
- Screen readers announce **Not saved**, **Could not move note** and **Saved as a copy**, and **Saved** only when it follows **Not saved**. **Unsaved changes**, **Saving…** and any other **Saved** are shown but not announced, so typing is not interrupted. Going offline is announced once.

## Not Available Yet

Attachments, importing notes, rich-text editing, and notes in the [SilentSuite Bridge](./apps/dav-bridge.md) are not available yet. In the Android app, notes are edited without a formatted view and are not part of the export.

## What the Server Can See

Note titles, note text, and notebook names are encrypted, but the server still sees some facts, such as how many notes you have, how often each one was saved, and who is in a shared notebook. [What the Server Sees in Notes](./notes-server-sees.md) lists them.
