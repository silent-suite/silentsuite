import { beforeEach, expect, it, vi } from 'vitest'
import type { Grant, OwnerControl } from '../control'
import type { NativeAccount } from '../wire'

const approval = vi.hoisted(() => ({ write: vi.fn(), remove: vi.fn() }))
vi.mock('../approval', () => ({ writeGrantApproval: approval.write, deleteGrantApproval: approval.remove }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: {} }))
vi.mock('@/app/stores/use-etebase-store', () => ({ useEtebaseStore: {} }))
vi.mock('@/app/stores/use-sync-store', () => ({ useSyncStore: {} }))

import { approvingControl } from '../session'

const grant = { id: 'new-grant', mode: 'full', accessLevel: 'read_only', sources: [{ uid: 'source', token: 'token', kind: 'notes' }] } as Grant
const input = { mode: 'full', label: 'Recipient', zone: 'UTC', accessLevel: 'read_only', sources: [{ uid: 'source', kind: 'notes' }] } as const
const account = { serverUrl: 'https://native.fixture.invalid/', authToken: 'synthetic' } as NativeAccount
const assertCurrent = () => undefined

function fakeOwner() {
  return {
    create: vi.fn(async () => ({ grant, username: 'recipient', password: 'synthetic-secret', davUrl: 'https://dav.fixture.invalid/' })),
    revoke: vi.fn(async () => undefined),
  }
}

function control(owner: ReturnType<typeof fakeOwner>) {
  return approvingControl({ account, assertCurrent, signal: new AbortController().signal }, owner as unknown as OwnerControl)
}

beforeEach(() => {
  approval.write.mockReset().mockResolvedValue(undefined)
  approval.remove.mockReset().mockResolvedValue(undefined)
})

it('approves a new share for the grant the server confirmed', async () => {
  const owner = fakeOwner()
  await expect(control(owner).create(input)).resolves.toMatchObject({ grant })
  expect(approval.write).toHaveBeenCalledWith(grant, expect.objectContaining({ account, assertCurrent }))
  expect(owner.revoke).not.toHaveBeenCalled()
})

it('revokes a new share whose approval could not be saved', async () => {
  const owner = fakeOwner()
  approval.write.mockRejectedValue(new Error('approval upload failed'))
  await expect(control(owner).create(input)).rejects.toThrow('approval upload failed')
  expect(owner.revoke).toHaveBeenCalledWith('new-grant')
})

it('deletes the approval after the server revokes a share, and only then', async () => {
  const owner = fakeOwner()
  await control(owner).revoke('old-grant')
  expect(owner.revoke).toHaveBeenCalledWith('old-grant')
  expect(approval.remove).toHaveBeenCalledWith('old-grant', expect.objectContaining({ account }))
  // A failed cleanup does not turn a completed revoke into an error.
  approval.remove.mockRejectedValue(new Error('offline'))
  await expect(control(owner).revoke('old-grant')).resolves.toBeUndefined()
  approval.remove.mockClear()
  owner.revoke.mockRejectedValue(new Error('server refused'))
  await expect(control(owner).revoke('old-grant')).rejects.toThrow('server refused')
  expect(approval.remove).not.toHaveBeenCalled()
})
