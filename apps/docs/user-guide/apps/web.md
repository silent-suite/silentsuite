# SilentSuite Web

The SilentSuite web app runs in any modern browser at [app.silentsuite.io](https://app.silentsuite.io). You can also install it, so it opens in its own window with its own icon in your dock, taskbar, app launcher, or home screen.

Installing does not create a new account. You sign in with the same email and password, and your data stays end-to-end encrypted. If you use a self-hosted server, the steps are the same.

## Install on a computer

### Chrome

1. Open [app.silentsuite.io](https://app.silentsuite.io).
2. At the top right of the address bar, select **Install**.
3. Follow the on-screen instructions.

If you don't see **Install** in the address bar, select **More**, then **Cast, save, and share**, then **Install SilentSuite...**.

### Microsoft Edge

1. Open [app.silentsuite.io](https://app.silentsuite.io).
2. At the right of the address bar, select the **App available** icon. The label shows for a moment, then only the icon stays.
3. Select **Install**.

If you don't see the icon, select **Settings and more**, then **Apps**, then **Install SilentSuite**.

### Safari on a Mac

This needs macOS Sonoma 14 or later.

1. Open [app.silentsuite.io](https://app.silentsuite.io).
2. From the menu bar, choose **File**, then **Add to Dock**.
3. Click **Add**.

### Firefox

This needs Firefox 143 or later on Windows. On a Microsoft Store install of Firefox, it needs Firefox 150 or later. Firefox does not offer this on macOS or Linux, so use another browser there or keep using SilentSuite in a Firefox tab.

1. Open [app.silentsuite.io](https://app.silentsuite.io) in a normal window, not a private one.
2. In the address bar, click the **Add tab to taskbar** icon.
3. A new window opens and asks whether to pin it to the taskbar.

## Install on Android

### Chrome

1. Open [app.silentsuite.io](https://app.silentsuite.io).
2. To the right of the address bar, tap **More**.
3. Tap **Install and create shortcut**.
4. Tap **Install** and follow the on-screen instructions.

### Firefox

1. Open [app.silentsuite.io](https://app.silentsuite.io).
2. Open the browser menu and tap **More**.
3. Tap **Add app to Home screen**.
4. In the panel that opens from the bottom of the screen, tap **Add to home screen**.

For your calendar, contacts, and tasks in Android's own apps, use [SilentSuite for Android](./android.md) instead. It syncs your data into those apps, which the web app does not do.

## Install on iPhone or iPad

Use Safari.

### iPhone

1. Open [app.silentsuite.io](https://app.silentsuite.io).
2. Tap the **Share** button. If you don't see it, tap the **More** button first, then **Share**. On iOS 27, tap the **Page Menu** button at the left of the address bar instead of **More**.
3. Scroll down the list and tap **Add to Home Screen**. On iOS 27, tap **View More** first. If it's missing, scroll to the bottom of the list, tap **Edit Actions**, then tap **Add to Home Screen**.
4. On iOS 26 or later, leave **Open as Web App** turned on.
5. Tap **Add**.

### iPad

1. Open [app.silentsuite.io](https://app.silentsuite.io).
2. Tap the **Share** button. On iPadOS 26 tap **More** next, and on iPadOS 27 tap **View More**.
3. Tap **Add to Home Screen**.
4. On iPadOS 26 or later, leave **Open as Web App** turned on.
5. Tap **Add**.

### Safari or the Home Screen app

- **Use the Home Screen app for Notes.** Safari deletes a website's stored data after seven days of Safari use without a tap, click or key press on that website. WebKit says a web app added to the Home Screen is exempt.
- **The two keep separate data.** Text marked **Not saved** in a Safari tab is not in the Home Screen app. In Safari, save it first, or use **Save as a copy**.

The installed web app does not sync SilentSuite data into the native iOS Calendar, Contacts, or Reminders apps. See [SilentSuite for iOS](./ios.md) for what is on the roadmap.

## Offline

Once you have opened SilentSuite online, the browser keeps a copy of each app page you opened, so the web app also opens there without a connection, in a tab or installed. When you move to a page inside the app, the browser fetches that page once more in the background to keep it. A page waits up to 3 seconds for the server, then opens from the copy. Without a connection, the start page opens Calendar. If the server does not answer at all, the start page and then Calendar each wait 3 seconds. A page you have not opened online yet, Calendar included, shows that you are offline. The sign-in pages are not part of the copy.

The copy is the app itself: it holds none of your events, contacts, tasks or notes, and no account details, so logging out leaves it in place, together with the times pages were last saved to it or opened from it. To open your account offline, the browser must still hold your sign-in ([What a Signed-In Browser Keeps](../encryption-explained.md#what-a-signed-in-browser-keeps) says when it does). Your items appear once the app reaches the server again; for notes, see [Offline](../notes.md#offline) in the Notes guide. After an update, or when you change the language, the browser fetches the kept pages again in the background.

On a self-hosted server, this needs HTTPS: browsers keep pages for offline use only on a secure connection, which plain HTTP is not except on `localhost`.
