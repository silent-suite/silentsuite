import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { birthdayEventContent, birthdayMarkerContent } from '@silentsuite/core'

const transportMock = vi.hoisted(() => ({ createEtebaseBirthdayTransport: vi.fn() }))
vi.mock('../etebase-transport', () => transportMock)

import { bumpAccountEpoch, getAccountEpoch } from '@/app/lib/account-epoch'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'
import { selectQualifyingBirthdayCalendarIds, useBirthdayMarkerStore } from '../markers'
import { resetBirthdayCalendarRuns } from '../orchestrate'
import type { BirthdayGates, BirthdayListedCollection, BirthdayTransport } from '../reconcile'
import {
  checkBirthdayStateFromSession,
  disableBirthdayCalendarFromSession,
  enableBirthdayCalendarFromSession,
} from '../session'

const GENERATED = birthdayEventContent({ uid: 'ss-bday1-c8970a5b3457981540f4ee428f84a1f4', name: 'Alex Example', month: 3, day: 15 })

function calendar(uid: string, content: string | null, extra: Partial<BirthdayListedCollection> = {}): BirthdayListedCollection {
  return {
    uid,
    kind: 'calendar',
    accessLevel: 'admin',
    content,
    members: ['me'],
    membersComplete: true,
    rootRevision: `root-${uid}`,
    root: { uid },
    ...extra,
  }
}

/** A small in-memory server behind the Birthdays transport. */
function fakeServer(initial: BirthdayListedCollection[] = []) {
  const server = {
    calendars: [...initial],
    items: new Map<string, Array<{ itemUid: string; content: string; revision: string }>>(),
    complete: true,
    writes: [] as string[],
    gates: [] as BirthdayGates[],
    /** What a create does on the server, and what the client hears back. */
    create: { lands: true, reply: 'created' as 'created' | 'uncertain' | 'conflict' },
  }
  const transport = (gates: BirthdayGates): BirthdayTransport => ({
    async listInventory() {
      return { complete: server.complete, inventoryToken: server.complete ? 'inv' : null, collections: server.complete ? server.calendars.map((entry) => ({ ...entry })) : [] }
    },
    async listItems(uid) {
      return { complete: true, stoken: 's', items: (server.items.get(uid) ?? []).map((item) => ({ ...item })) }
    },
    async applyChanges(input) {
      if (!gates.canWrite()) throw new Error('write without write access')
      server.writes.push(`apply:${input.collectionUid}`)
      const kept = (server.items.get(input.collectionUid) ?? []).filter((item) => !input.changes.some((change) => change.op === 'remove' && change.itemUid === item.itemUid))
      server.items.set(input.collectionUid, kept)
      return 'saved'
    },
    async retireCalendar(input) {
      if (!gates.canWrite()) throw new Error('write without write access')
      server.writes.push(`retire:${input.collectionUid}`)
      const entry = server.calendars.find((candidate) => candidate.uid === input.collectionUid)
      if (!entry || entry.rootRevision !== input.rootRevision) return { kind: 'conflict' }
      entry.content = input.content
      entry.rootRevision = `${entry.rootRevision}+`
      return { kind: 'retired', rootRevision: entry.rootRevision, root: entry.root }
    },
    async createBirthdayCalendar(input) {
      if (!gates.canWrite()) throw new Error('write without write access')
      server.writes.push('create')
      if (server.create.lands) server.calendars.push(calendar('bday-new', input.content))
      if (server.create.reply !== 'created') return { kind: server.create.reply }
      return { kind: 'created', collectionUid: 'bday-new', rootRevision: 'root-bday-new', root: { uid: 'bday-new' } }
    },
    async checkSourceTokens() {
      return { complete: true, inventoryChanged: false, changedBooks: [] }
    },
  })
  transportMock.createEtebaseBirthdayTransport.mockImplementation((_account: unknown, gates: BirthdayGates) => {
    server.gates.push(gates)
    return transport(gates)
  })
  return server
}

function signIn(fingerprint = 'fp-a') {
  useEtebaseStore.setState({
    account: { user: { username: 'me' } },
    accountFingerprint: fingerprint,
    reconcileCollections: vi.fn(async () => {}),
    refreshCollection: vi.fn(async () => []),
    fetchAllItems: vi.fn(async () => []),
  } as never)
}

describe('Birthdays state check (read-only) and re-read after an action', () => {
  beforeEach(() => {
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useBirthdayMarkerStore.setState({ snapshot: null })
    useAuthStore.setState({ canWrite: () => true } as never)
    useSyncStore.setState({ isOnline: true } as never)
    transportMock.createEtebaseBirthdayTransport.mockReset()
    resetBirthdayCalendarRuns()
    signIn()
  })
  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['on for an active calendar this account administers alone', [calendar('bday-1', birthdayMarkerContent('active'))], 'on'],
    ['off with no Birthdays calendar', [calendar('cal-1', '')], 'off'],
    ['off with only a retired calendar', [calendar('bday-1', birthdayMarkerContent('retired'))], 'off'],
    ['off when the active calendar is shared with someone else', [calendar('bday-1', birthdayMarkerContent('active'), { members: ['me', 'bob'] })], 'off'],
    ['off for an active calendar shared in without Admin access', [calendar('bday-1', birthdayMarkerContent('active'), { accessLevel: 'readWrite', members: [] })], 'off'],
    ['unknown when a calendar cannot be read', [calendar('cal-1', null)], 'unknown'],
    ['unknown when the members of an active calendar cannot be listed', [calendar('bday-1', birthdayMarkerContent('active'), { membersComplete: false })], 'unknown'],
  ] as const)('is %s', async (_label, calendars, expected) => {
    const server = fakeServer([...calendars])
    await expect(checkBirthdayStateFromSession()).resolves.toBe(expected)
    expect(server.writes).toEqual([])
  })

  it('is unknown for an incomplete listing, offline, or without an account', async () => {
    const server = fakeServer([calendar('bday-1', birthdayMarkerContent('active'))])
    server.complete = false
    await expect(checkBirthdayStateFromSession()).resolves.toBe('unknown')
    server.complete = true
    useSyncStore.setState({ isOnline: false } as never)
    await expect(checkBirthdayStateFromSession()).resolves.toBe('unknown')
    useSyncStore.setState({ isOnline: true } as never)
    useEtebaseStore.setState({ account: null, accountFingerprint: null } as never)
    await expect(checkBirthdayStateFromSession()).resolves.toBe('unknown')
  })

  it('needs no write access: a read-only account reads its state, and the check cannot write', async () => {
    useAuthStore.setState({ canWrite: () => false } as never)
    const server = fakeServer([calendar('bday-1', birthdayMarkerContent('active'))])
    await expect(checkBirthdayStateFromSession()).resolves.toBe('on')
    expect(server.gates).toHaveLength(1)
    expect(server.gates[0]!.canWrite()).toBe(false)
    expect(server.gates[0]!.isOnline()).toBe(true)
    expect(server.writes).toEqual([])
    // The explicit actions stay write-gated.
    await expect(disableBirthdayCalendarFromSession()).resolves.toEqual({ status: 'skipped' })
    expect(server.writes).toEqual([])
  })

  it('publishes qualifying consent for this account only, and nothing after the account changed', async () => {
    fakeServer([calendar('bday-1', birthdayMarkerContent('active'))])
    await expect(checkBirthdayStateFromSession()).resolves.toBe('on')
    expect(selectQualifyingBirthdayCalendarIds(useBirthdayMarkerStore.getState().snapshot, getAccountEpoch(), 'fp-a')).toEqual(['bday-1'])

    useBirthdayMarkerStore.setState({ snapshot: null })
    transportMock.createEtebaseBirthdayTransport.mockImplementationOnce(() => ({
      async listInventory() {
        bumpAccountEpoch()
        signIn('fp-b')
        return { complete: true, inventoryToken: 'inv', collections: [calendar('bday-1', birthdayMarkerContent('active'))] }
      },
    }))
    await expect(checkBirthdayStateFromSession()).resolves.toBe('unknown')
    expect(useBirthdayMarkerStore.getState().snapshot).toBeNull()
  })

  it('a lost create response that landed re-reads as on', async () => {
    const server = fakeServer()
    server.create = { lands: true, reply: 'uncertain' }
    await expect(enableBirthdayCalendarFromSession()).resolves.toEqual({ status: 'pending' })
    await expect(checkBirthdayStateFromSession()).resolves.toBe('on')
  })

  it.each(['uncertain', 'conflict'] as const)('a %s create that did not land re-reads as off', async (reply) => {
    const server = fakeServer()
    server.create = { lands: false, reply }
    await expect(enableBirthdayCalendarFromSession()).resolves.toEqual({ status: 'pending' })
    await expect(checkBirthdayStateFromSession()).resolves.toBe('off')
  })

  it('turning off retires the calendar, removes only generated items, and re-reads as off', async () => {
    const server = fakeServer([calendar('bday-1', birthdayMarkerContent('active'))])
    server.items.set('bday-1', [{ itemUid: 'gen-1', content: GENERATED, revision: 'g1' }])
    await expect(disableBirthdayCalendarFromSession()).resolves.toEqual({ status: 'done' })
    expect(server.writes).toEqual(['retire:bday-1', 'apply:bday-1'])
    await expect(checkBirthdayStateFromSession()).resolves.toBe('off')
  })

  it('concurrent on and off both settle, and the re-read shows what the server holds', async () => {
    const server = fakeServer([calendar('bday-1', birthdayMarkerContent('active'))])
    const results = await Promise.all([enableBirthdayCalendarFromSession(), disableBirthdayCalendarFromSession()])
    expect(results.map((result) => typeof result.status)).toEqual(['string', 'string'])
    const own = server.calendars.some((entry) => entry.content === birthdayMarkerContent('active') && entry.members.length === 1)
    await expect(checkBirthdayStateFromSession()).resolves.toBe(own ? 'on' : 'off')
  })
})
