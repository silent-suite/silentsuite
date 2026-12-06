import { beforeEach, describe, expect, it, vi } from 'vitest'

const epochs = vi.hoisted(() => ({ current: 1, bindings: {} as Record<number, { epoch: number; value: string }> }))
const access = vi.hoisted(() => vi.fn(async () => ({})))
vi.mock('../account-epoch', () => ({
  getAccountEpoch: () => epochs.current,
  isCurrentAccountEpoch: (epoch: number) => epoch === epochs.current,
  // One binding object per account, as the real module keeps it.
  boundLogoutGeneration: () => (epochs.bindings[epochs.current] ??= { epoch: epochs.current, value: `generation-${epochs.current}` }),
  canUseSession: () => true,
  readLogoutGeneration: () => `generation-${epochs.current}`,
}))
vi.mock('../data-cache', () => ({ accessReportActivity: access, accessActivityLog: vi.fn() }))
vi.mock('../android-bundle', () => ({ isAndroidBundle: false }))
vi.mock('@/app/stores/use-auth-store', () => ({ useAuthStore: { getState: () => ({ isAuthenticated: true }) } }))
vi.mock('@/app/stores/use-etebase-store', () => ({
  useEtebaseStore: { getState: () => ({ accountFingerprint: `account-${epochs.current}` }) },
}))

import { withImportReport } from '../import-report'

describe('import history across an account switch', () => {
  beforeEach(() => {
    epochs.current = 1
    access.mockClear()
  })

  it('records an import that finishes in the account it started in', async () => {
    await withImportReport('calendar', 1, async () => 1)
    expect(access).toHaveBeenCalledTimes(1)
    expect(access.mock.calls[0]![0]).toMatchObject({ fingerprint: 'account-1' })
  })

  it('records nothing in either account when the account changes before the import settles', async () => {
    let finish!: () => void
    const running = withImportReport('calendar', 1, () => new Promise<number>((resolve) => { finish = () => resolve(1) }))
    epochs.current = 2
    finish()
    await running
    expect(access).not.toHaveBeenCalled()
  })
})
