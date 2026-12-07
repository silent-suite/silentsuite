import { isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { pauseAndroidDomainWrites, settleRevokedAndroidNotes } from '@/app/lib/android-presentation'
import { AndroidSettingsError, type AndroidSettingsClient } from '@/app/lib/android-settings-channel'
import { getAll } from '@/app/lib/offline-queue'
import { captureOfflineQueueAccountGuard } from '@/app/lib/offline-queue-account'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { hasUnsettledNoteText } from '@/app/stores/use-note-store'

export async function finishWebNotesHandoff(
  client: AndroidSettingsClient,
  attemptId: string,
  currentDocument: () => boolean,
): Promise<void> {
  const guard = captureOfflineQueueAccountGuard(useEtebaseStore.getState(), 'notes')
  const writes = pauseAndroidDomainWrites('notes')
  let expired = false
  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      reject(new AndroidSettingsError('stale'))
    }, 60_000)
  })
  // Android independently measures expiry from issuance. Bound the page's own
  // drain and reply waits so a hung local read cannot leave Notes writes paused.
  const current = () => !expired && currentDocument() && !!guard && isCurrentAccountEpoch(guard.accountEpoch)
    && guard.notesAccess?.() === true
  const settle = (result: 'clean' | 'blocked') =>
    client.request({ operation: 'settleWebNotesHandoff', args: { attemptId, result } })
  try {
    await Promise.race([writes.drained, deadline])
    let clean = false
    let failed = false
    if (guard && current()) {
      try {
        const entries = await Promise.race([getAll(guard), deadline])
        clean = current() && !entries.some(entry => entry.collectionType === 'notes') && !hasUnsettledNoteText()
      } catch {
        failed = true
      }
    } else {
      failed = true
    }

    if (clean && current()) {
      // No new Notes writer can enter between the local check and Android's commit.
      await settleRevokedAndroidNotes(async () => { await Promise.race([settle('clean'), deadline]) })
      return
    }
    if (!expired && currentDocument()) {
      try {
        await Promise.race([settle('blocked'), deadline])
      } catch (error) {
        if (!failed) throw error
      }
    }
    throw new AndroidSettingsError(failed ? 'failed' : 'blocked')
  } finally {
    clearTimeout(timer!)
    writes.resume()
  }
}
