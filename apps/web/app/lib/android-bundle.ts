import appPages from './android-pages.json'

// True only in the static copy bundled into the Android app.
export const isAndroidBundle = process.env.NEXT_PUBLIC_ANDROID_BUNDLE === 'true'

export function isAndroidAppPage(path: string): boolean {
  return appPages.includes(path.replace(/\/?$/, '/'))
}

export function appPageHref(path: string): string {
  return isAndroidBundle ? path.replace(/\/?$/, '/') : path
}

export const androidNotesSettingsHref = '/settings/experimental/#notes'

export const androidOfflineMessage = 'Opening the web app offline shows no items until you reconnect. Creating and editing need a connection. Deletions saved offline are sent when you’re back online with the web app open.'

let loginQueueOwner: { epoch: number; fingerprint: string | undefined } | undefined

/** Record the proof for a fresh login in this document. A restored session proves its own key. */
export function rememberAndroidLoginFingerprint(epoch: number, fingerprint: string | undefined): void {
  loginQueueOwner = { epoch, fingerprint }
}

export function allowsAndroidQueueReplay(epoch: number, fingerprint: string): boolean {
  return loginQueueOwner?.epoch !== epoch || loginQueueOwner.fingerprint === fingerprint
}

const BOUND_ACCOUNT_KEY = 'silentsuite-android-account'
const BOUND_ACCOUNT_HASH = '#android-account='

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * The Android account this view was opened for. The app passes it once in the
 * start URL's fragment and erases the view's storage whenever the account
 * changes, so a remembered value always names the current account.
 */
export function androidBoundAccount(): string | null {
  if (!isAndroidBundle || typeof window === 'undefined') return null
  try {
    const hash = window.location.hash
    if (hash.startsWith(BOUND_ACCOUNT_HASH)) {
      const fromApp = normalize(decodeURIComponent(hash.slice(BOUND_ACCOUNT_HASH.length)))
      if (fromApp) window.localStorage.setItem(BOUND_ACCOUNT_KEY, fromApp)
    }
    return window.localStorage.getItem(BOUND_ACCOUNT_KEY) || null
  } catch {
    return null
  }
}

export type AndroidSessionCheck = 'allowed' | 'unknown' | 'mismatch'

/**
 * Whether a signed-in session may be shown inside the Android app.
 * `unknown` means the session's email or the bound account is not known yet
 * (billing can be unreachable on restore): the content stays hidden, but
 * nothing is signed out, so edits waiting to sync are kept. Only a known
 * email that differs from the bound account is a `mismatch`.
 */
export function checkAndroidSession(email: string | null | undefined, boundAccount: string | null): AndroidSessionCheck {
  if (!isAndroidBundle) return 'allowed'
  const known = email ? normalize(email) : ''
  if (!known || boundAccount === null) return 'unknown'
  return known === boundAccount ? 'allowed' : 'mismatch'
}

/** Whether a login for `email` may proceed. Always true outside the Android bundle. */
export function isLoginAllowedForAndroidAccount(email: string, boundAccount: string | null): boolean {
  if (!isAndroidBundle) return true
  return boundAccount !== null && normalize(email) === boundAccount
}
