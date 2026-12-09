# How to Manage Your Tasks

Your tasks are end-to-end encrypted. Only your devices can read them.

In the web app your tasks are at [app.silentsuite.io/tasks](https://app.silentsuite.io/tasks). Title, due date, priority and notes are all encrypted on your device before sync.

## Task Lists

Tasks are organized into task lists (also called collections). You can create multiple lists to separate work, personal, and other categories. Each list syncs independently across your devices.

## Create a Task

1. Open the Tasks view.
2. Tap or click "Add Task."
3. Enter the task details: title, due date, priority (low, medium, high or urgent), and notes.
4. Save. The task is encrypted on your device and synced.

## Complete a Task

1. Tap or click the checkbox next to the task.
2. The completion status syncs across all your devices.

Click the checkbox again to reopen the task.

## Edit a Task

1. Open the task you want to change.
2. Make your changes.
3. Save. The updated task is re-encrypted and synced.

## Delete a Task

1. Open the task.
2. Select delete.
3. The deletion syncs across all your devices.

## Plan Time for a Task (Experimental)

Planning view is experimental and off by default. It lets you block time in your calendar for a task while the task keeps its due date. It works in the web app's week view on a larger screen.

### Turn On Planning View

Go to **Settings → Experimental** and turn on **Planning view**. Two more choices appear:

- **Event length**: how long the new event lasts. It is 30 minutes unless you change it.
- **When a task is added to the calendar**: **Keep it open and add the label "Scheduled"** (the default), **Mark it completed** or **Delete the task**.

These settings are saved for your account in this browser only. They don't sync to your other devices.

### Example: Due Friday, Worked On Earlier

With the default settings:

1. In **Tasks**, type "Draft the workshop agenda" in **Add a task** and press Enter.
2. Open the task and set its due date to Friday.
3. In **Calendar**, switch to **Week** and select **Tasks** at the right edge to open the tasks sidebar.
4. Drag the task to Wednesday at 10:00. You can also select **Place** next to the task and then click the time slot. SilentSuite adds an event with the task's title to the calendar chosen under **Add events to**.
5. Drag the event to Thursday at 12:00. Moving the event doesn't change the task.
6. Back in **Tasks**, the task is still open, labelled "Scheduled", and due Friday. Mark it complete. It keeps its Friday due date, and the Thursday event stays in your calendar.

### Good to Know

- The event is a separate item. It copies the task's title, notes, link, location and labels. Changing or deleting the event later doesn't change the task, and the other way round.
- The sidebar hides tasks labelled "Scheduled". After you place a task, a note at the top of the sidebar says where it went. Select **Show scheduled tasks** in that note, or tick **Show tasks labelled "Scheduled"**, to see them.
- Only open tasks can be planned. Repeating tasks and tasks in read-only lists can't be planned yet.
- The task is changed only after the server has saved the event. If you are offline, the event is saved for later and the task is left as it is.

## Import

**Settings → Import** accepts `.ics` files with `VTODO` entries and Todoist `.csv` exports. The file is parsed in your browser, so its contents never reach the server unencrypted.

If you imported into the wrong place, use **Settings → Import → Manage imported data** to clear a task list's tasks or delete an extra task list and everything inside it.

## Export

**Settings → Export** offers:

- **Tasks (`.ics`)**: all tasks as a single iCalendar file with `VTODO` entries
- **Everything (`.zip`)**: calendars, contacts and tasks together, plus your notebooks as Markdown files when you have any ([Notes](./notes.md#export))

## Standards

Tasks use the VTODO standard (part of the iCalendar specification). SilentSuite supports [Tasks.org](./apps/tasks-org.md) on Android and documented desktop task clients via the [SilentSuite Bridge](./apps/dav-bridge.md), which serves each task list as its own task collection on `localhost:37358`.

## Limits

- Start and due dates are shown and edited as calendar days. Times and time zones (`TZID`) set in other apps or imported from `.ics` files are kept when you rename, complete or otherwise edit a task, but picking a new date in SilentSuite saves it as a date without a time.
- There are no subtasks or dependencies: each task list is flat.
