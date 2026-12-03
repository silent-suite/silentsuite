import { beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ loads: 0, scheduleBirthdayReconcile: vi.fn() }))
vi.mock('@/app/lib/birthday-calendar/session', () => {
  session.loads += 1
  return { scheduleBirthdayReconcile: session.scheduleBirthdayReconcile }
})

import { getAccountEpoch } from '@/app/lib/account-epoch'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useBirthdayMarkerStore } from '../markers'
import { requestBirthdayReconcile } from '../trigger'

const ADMIN = 1
const READ_WRITE = 2

const settled = async () => {
  await vi.dynamicImportSettled()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function account(calendars: Array<{ uid: string; accessLevel: number }>, activeIds: string[], fingerprint = 'fp-a') {
  useEtebaseStore.setState({
    accountFingerprint: 'fp-a',
    collections: { ...useEtebaseStore.getInitialState().collections, calendar: calendars },
  } as never)
  useBirthdayMarkerStore.setState({ snapshot: { epoch: getAccountEpoch(), fingerprint, activeIds } })
}

beforeEach(() => {
  localStorage.clear()
  session.scheduleBirthdayReconcile.mockReset()
  useBirthdayMarkerStore.setState({ snapshot: null })
})

describe('requestBirthdayReconcile account gate', () => {
  it('loads no Birthdays session code without an active Birthdays calendar', async () => {
    account([{ uid: 'cal-1', accessLevel: ADMIN }], [])
    requestBirthdayReconcile(getAccountEpoch())
    await settled()
    expect(session.loads).toBe(0)
    expect(session.scheduleBirthdayReconcile).not.toHaveBeenCalled()
  })

  it('ignores the old per-browser experiment flag', async () => {
    localStorage.setItem('silentsuite-experimental-birthdays-v1', '["fp-a"]')
    account([{ uid: 'cal-1', accessLevel: ADMIN }], [])
    requestBirthdayReconcile(getAccountEpoch())
    await settled()
    expect(session.loads).toBe(0)
    expect(localStorage.getItem('silentsuite-experimental-birthdays-v1')).toBe('["fp-a"]')
  })

  it('does not run for an active Birthdays calendar shared in without Admin access', async () => {
    account([{ uid: 'bday-shared', accessLevel: READ_WRITE }], ['bday-shared'])
    requestBirthdayReconcile(getAccountEpoch())
    await settled()
    expect(session.loads).toBe(0)
  })

  it('does not run on another account’s marker projection', async () => {
    account([{ uid: 'bday-1', accessLevel: ADMIN }], ['bday-1'], 'fp-other')
    requestBirthdayReconcile(getAccountEpoch())
    await settled()
    expect(session.loads).toBe(0)
  })

  it('schedules a run when this account administers an active Birthdays calendar', async () => {
    account([{ uid: 'bday-1', accessLevel: ADMIN }], ['bday-1'])
    requestBirthdayReconcile(getAccountEpoch())
    await settled()
    expect(session.scheduleBirthdayReconcile).toHaveBeenCalledTimes(1)
  })

  it('does nothing for a stale account epoch', async () => {
    account([{ uid: 'bday-1', accessLevel: ADMIN }], ['bday-1'])
    requestBirthdayReconcile(getAccountEpoch() - 1)
    await settled()
    expect(session.scheduleBirthdayReconcile).not.toHaveBeenCalled()
  })
})
