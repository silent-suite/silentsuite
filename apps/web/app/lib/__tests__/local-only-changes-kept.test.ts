// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

// One queued record, one note with text only in the page that has the same item,
// two changes kept at an earlier session end (#1267), and one another account kept.
vi.mock('@/app/lib/offline-queue', () => ({
  getAll: async () => [{ id: 'record-1', itemUid: 'note-1', accountFingerprint: 'account-1267' }],
}))
vi.mock('@/app/lib/kept-changes', () => ({
  readKeptChangeIds: async (fingerprint?: string) => (
    fingerprint === undefined ? ['kept-1', 'kept-2', 'kept-other'] : fingerprint === 'account-1267' ? ['kept-1', 'kept-2'] : []
  ),
}))
vi.mock('@/app/stores/use-note-store', () => ({ noteIdsWithTextOnlyInPage: () => new Set<string>(['note-1']) }))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: { getState: () => ({ accountFingerprint: 'account-1267' }) },
}))

import { captureSignOutAccount, readLocalOnlyChanges } from '../local-only-changes'

describe('the Log out count with kept changes (#1267)', () => {
  it('counts every kept change that is not back in the queue, another account\'s too, since Log out deletes them all', async () => {
    const changes = await readLocalOnlyChanges(captureSignOutAccount())

    expect(changes?.count).toBe(4)
    expect([...changes!.keys].sort()).toEqual(['kept:kept-1', 'kept:kept-2', 'kept:kept-other', 'record:record-1'])
  })
})
