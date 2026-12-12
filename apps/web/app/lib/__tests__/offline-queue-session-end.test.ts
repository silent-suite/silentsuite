// A session end holds the queue from keeping its records until it clears them, and marks the
// account's session as ended so no write from any tab lands in between or after (#1267).
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import {
  clearAll,
  clearExpiredSessionEnded,
  clearOtherAccounts,
  enqueue,
  getAll,
  holdQueueForSessionEnd,
  holdReplayLock,
  insertIfNoOutstanding,
  reopenAfterSessionEnd,
  replaceStub,
  _resetForTests,
} from '../offline-queue'
import { installLocks } from './web-locks-test-utils'

const ACCOUNT = 'synthetic session-end account'
const OTHER = 'another synthetic account'
const guard = (accountFingerprint = ACCOUNT) => ({ accountEpoch: getAccountEpoch(), accountFingerprint })
const edit = (itemUid: string) => ({ type: 'delete' as const, collectionType: 'tasks' as const, collectionUid: 'list-1', itemUid })
const sealed = { iv: [1, 2, 3], ct: [4, 5, 6] }

/** What a write did: queued, or the name of the error it was refused with. */
function outcome(write: Promise<unknown>): Promise<string> {
  return write.then(() => 'queued', (err: Error) => err.name)
}

let uninstallLocks: () => void

beforeEach(async () => {
  await _resetForTests()
  uninstallLocks = installLocks()
  await clearAll()
})

afterEach(() => uninstallLocks())

describe('a session end holds the queue (#1267)', () => {
  it('refuses every write that adds to the queue once the account\'s session ended, and only that account\'s', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    expect(hold).not.toBeNull()
    hold!.release()

    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(insertIfNoOutstanding({ type: 'sealed-update', collectionType: 'notes', itemUid: 'note-1', sealed, rev: 1 }, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(replaceStub({ collectionType: 'notes', itemUid: 'note-1' }, { id: 'any', rev: 1 }, sealed, guard()))).toBe('OfflineQueueRefusedError')
    expect(await outcome(enqueue(edit('task-2'), guard(OTHER)))).toBe('queued')
    // The record that the session ended is never a queue record.
    expect((await getAll()).map((record) => record.accountFingerprint)).toEqual([OTHER])
  })

  it('makes a write that waits for it run after it, and refuses it there', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    const waiting = outcome(enqueue(edit('task-1'), guard()))
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Nothing reached the queue while it was held.
    expect(await getAll()).toEqual([])

    await clearAll(undefined, true)
    hold!.release()

    expect(await waiting).toBe('OfflineQueueRefusedError')
    expect(await getAll()).toEqual([])
  })

  it('outlives the clear of a session end, but not a Log out\'s', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()

    await clearAll(undefined, true)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')

    await clearAll()
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })

  it('stays when the same account signs in, and goes when another one does', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()

    await clearOtherAccounts(ACCOUNT)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')

    await clearOtherAccounts(OTHER)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })

  it('goes when a session of the account starts again, and when the session stays after all', async () => {
    const ended = await holdQueueForSessionEnd(ACCOUNT, 1000)
    ended!.release()
    await reopenAfterSessionEnd(ACCOUNT)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')

    const stays = await holdQueueForSessionEnd(ACCOUNT, 1000)
    await stays!.reopen()
    stays!.release()
    expect(await outcome(enqueue(edit('task-2'), guard()))).toBe('queued')
  })

  it('goes 30 days after the session ended, at the next start, and takes nothing else', async () => {
    const month = 30 * 24 * 60 * 60 * 1000
    const endedAt = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(endedAt)
    try {
      await enqueue(edit('task-9'), guard(OTHER))
      const ended = await holdQueueForSessionEnd(ACCOUNT, 1000)
      ended!.release()
      clock.mockReturnValue(endedAt + 1_000)
      const later = await holdQueueForSessionEnd(OTHER, 1000)
      later!.release()
    } finally {
      clock.mockRestore()
    }
    await clearExpiredSessionEnded(month)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('OfflineQueueRefusedError')

    // A month after the first session end: the other account's, a second later, stays.
    await clearExpiredSessionEnded(month, endedAt + month)
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
    expect(await outcome(enqueue(edit('task-2'), guard(OTHER)))).toBe('OfflineQueueRefusedError')
    // A queued record is never taken for a session end, whatever its age.
    expect((await getAll()).map((record) => record.itemUid).sort()).toEqual(['task-1', 'task-9'])
  })

  it('keeps the lock until its tracked work settles, even past release', async () => {
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    let finish!: () => void
    hold!.track(new Promise<void>((resolve) => { finish = resolve }))
    hold!.release()

    expect(await holdReplayLock('exclusive', 20)).toBeNull()
    finish()
    const lock = await holdReplayLock('exclusive', 1000)
    expect(lock).not.toBeNull()
    lock!()
  })

  it('waits for a write already under way, whose record is then in the queue it keeps', async () => {
    const writing = outcome(enqueue(edit('task-1'), guard()))
    const hold = await holdQueueForSessionEnd(ACCOUNT, 1000)
    hold!.release()

    expect((await getAll()).map((record) => record.itemUid)).toEqual(['task-1'])
    expect(await writing).toBe('queued')
  })

  it('is not taken while a replay holds the lock past the wait, and writes nothing then', async () => {
    const replaying = await holdReplayLock('shared')

    expect(await holdQueueForSessionEnd(ACCOUNT, 20)).toBeNull()

    replaying!()
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })

  it('is never taken without Web Locks, so nothing is kept there', async () => {
    uninstallLocks()
    uninstallLocks = () => {}

    expect(await holdQueueForSessionEnd(ACCOUNT, 1000)).toBeNull()
    expect(await outcome(enqueue(edit('task-1'), guard()))).toBe('queued')
  })
})
