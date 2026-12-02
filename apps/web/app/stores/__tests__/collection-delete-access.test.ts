import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Only a collection admin may delete a collection: deleting it removes it for
// the owner and every member. Etebase access: 0 read-only, 1 admin, 2 read/write.

const coreMock = vi.hoisted(() => ({ deleteCollection: vi.fn() }))
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))

vi.mock('@silentsuite/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@silentsuite/core')>(),
  ...coreMock,
}))
vi.mock('@/app/stores/use-toast-store', () => toastMock)

import { useEtebaseStore } from '../use-etebase-store'

function collection(uid: string, accessLevel: number | undefined) {
  return { uid, accessLevel, getMeta: () => ({ name: uid }) }
}

function install(target: ReturnType<typeof collection>) {
  useEtebaseStore.setState({
    account: {},
    collections: { calendar: [target, collection('cal-own', 1)], tasks: [], contacts: [], notes: [] },
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' },
  } as any)
}

describe('deleteCollection access', () => {
  beforeEach(() => {
    coreMock.deleteCollection.mockReset().mockResolvedValue(undefined)
    toastMock.showErrorToast.mockReset()
  })

  it.each([
    ['read/write', 2],
    ['read-only', 0],
    ['unknown', undefined],
  ])('refuses to delete a %s shared collection and sends nothing', async (_label, level) => {
    install(collection('cal-shared', level))

    const deleted = await useEtebaseStore.getState().deleteCollection('calendar', 'cal-shared')

    expect(deleted).toBe(false)
    expect(coreMock.deleteCollection).not.toHaveBeenCalled()
    expect(toastMock.showErrorToast).toHaveBeenCalledWith('Only an admin of this shared calendar can delete it.')
    expect(useEtebaseStore.getState().collections.calendar.map((c: any) => c.uid)).toContain('cal-shared')
  })

  it('deletes a collection the user administers', async () => {
    install(collection('cal-admin', 1))

    const deleted = await useEtebaseStore.getState().deleteCollection('calendar', 'cal-admin')

    expect(deleted).toBe(true)
    expect(coreMock.deleteCollection).toHaveBeenCalledTimes(1)
  })
})

describe('whole-collection actions refuse a Birthdays calendar (active or retired)', () => {
  beforeEach(async () => {
    coreMock.deleteCollection.mockReset().mockResolvedValue(undefined)
    toastMock.showErrorToast.mockReset()
    const { getAccountEpoch } = await import('@/app/lib/account-epoch')
    const { useBirthdayMarkerStore } = await import('@/app/lib/birthday-calendar/markers')
    useEtebaseStore.setState({
      account: {},
      accountFingerprint: 'fp-a',
      collections: {
        calendar: [collection('bday-1', 1), collection('bday-old', 1), collection('cal-named', 1), collection('cal-own', 1)],
        tasks: [], contacts: [], notes: [],
      },
      domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded' },
      itemCache: new Map(),
      itemCollectionMap: new Map(),
    } as any)
    useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint: 'fp-a', activeIds: ['bday-1'], retiredIds: ['bday-old'] } })
  })

  it.each(['bday-1', 'bday-old'])('refuses deleting or clearing %s and sends nothing', async (uid) => {
    await expect(useEtebaseStore.getState().deleteCollection('calendar', uid)).resolves.toBe(false)
    await expect(useEtebaseStore.getState().deleteItemsInCollection('calendar', uid)).resolves.toBe(0)
    expect(coreMock.deleteCollection).not.toHaveBeenCalled()
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(expect.stringMatching(/Birthdays calendar is managed in Settings/))
    expect(useEtebaseStore.getState().collections.calendar.map((c: any) => c.uid)).toContain(uid)
  })

  it.each([
    ['default', 'active'],
    ['all', 'active'],
    ['default', 'retired'],
    ['all', 'retired'],
  ])('refuses the %s alias when it resolves to the %s Birthdays calendar', async (alias, state) => {
    const calendars = useEtebaseStore.getState().collections.calendar as any[]
    const first = state === 'active' ? 'bday-1' : 'bday-old'
    useEtebaseStore.setState({
      collections: { ...useEtebaseStore.getState().collections, calendar: [...calendars.filter((c) => c.uid === first), ...calendars.filter((c) => c.uid !== first)] },
      itemCache: new Map([['item-1', { delete: vi.fn() }]]),
      itemCollectionMap: new Map([['item-1', first]]),
    } as any)
    await expect(useEtebaseStore.getState().deleteCollection('calendar', alias)).resolves.toBe(false)
    await expect(useEtebaseStore.getState().deleteItemsInCollection('calendar', alias)).resolves.toBe(0)
    expect(coreMock.deleteCollection).not.toHaveBeenCalled()
    expect(toastMock.showErrorToast).toHaveBeenCalledWith(expect.stringMatching(/Birthdays calendar is managed in Settings/))
    expect(useEtebaseStore.getState().itemCollectionMap.get('item-1')).toBe(first)
  })

  it('still deletes an ordinary calendar named "Birthdays"', async () => {
    await expect(useEtebaseStore.getState().deleteCollection('calendar', 'cal-named')).resolves.toBe(true)
    expect(coreMock.deleteCollection).toHaveBeenCalledTimes(1)
  })
})
