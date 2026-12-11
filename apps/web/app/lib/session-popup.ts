/**
 * At most one unrequested popup per page load, so a user is never asked two things in a row.
 * The What's new notes appear as soon as preferences load and take the slot; the feedback card
 * waits, checks here, and leaves the session to them.
 */
let shown = false

export function sessionPopupShown(): boolean {
  return shown
}

export function markSessionPopupShown(): void {
  shown = true
}

/** Tests only. */
export function resetSessionPopupForTests(): void {
  shown = false
}
