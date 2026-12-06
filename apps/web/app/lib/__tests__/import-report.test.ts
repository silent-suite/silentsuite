import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ImportIncompleteError, ImportReconcileFailedError } from '../import-outcome'
import { withImportReport } from '../import-report'

const recorded = vi.hoisted(() => vi.fn())
vi.mock('../sync-activity', () => ({ recordWebImport: recorded }))
vi.mock('../account-epoch', () => ({ getAccountEpoch: () => 7 }))

const outcomes = () => recorded.mock.calls.map(([epoch, service, outcome, retried, startedAt, error]) =>
  ({ epoch, service, outcome, retried, early: typeof startedAt === 'number' && startedAt <= Date.now(), error }))

describe('withImportReport', () => {
  beforeEach(() => recorded.mockReset())

  it('maps the result the import screen shows to one report row', async () => {
    const timeout = Object.assign(new Error('Request timed out'), { name: 'FileImportTimeoutError' })
    await withImportReport('calendar', 3, async () => 3)
    await withImportReport('tasks', 2, async (facts) => { facts.retried = true; return 2 })
    for (const error of [
      new ImportIncompleteError(2, [2], false),
      new ImportIncompleteError(0, [0, 1], false),
      new ImportIncompleteError(1, [1], true),
    ]) {
      await expect(withImportReport('contacts', 2, async (facts) => { facts.error = timeout; throw error })).rejects.toBe(error)
    }
    expect(outcomes()).toEqual([
      { epoch: 7, service: 'calendar', outcome: 'saved', retried: false, early: true, error: undefined },
      { epoch: 7, service: 'tasks', outcome: 'saved', retried: true, early: true, error: undefined },
      { epoch: 7, service: 'contacts', outcome: 'partly_saved', retried: false, early: true, error: timeout },
      { epoch: 7, service: 'contacts', outcome: 'not_saved', retried: false, early: true, error: timeout },
      { epoch: 7, service: 'contacts', outcome: 'uncertain', retried: false, early: true, error: timeout },
    ])
  })

  it('records a failed pre-upload read as not saved and ignores empty or refused-to-start imports', async () => {
    await expect(withImportReport('contacts', 1, async () => { throw new ImportReconcileFailedError() })).rejects.toThrow()
    await withImportReport('calendar', 0, async () => 0)
    await expect(withImportReport('calendar', 1, async () => { throw new Error('Your subscription has ended.') })).rejects.toThrow()
    // Every card was already on the server: nothing new saved, but the import finished.
    await withImportReport('contacts', 2, async () => 0)
    expect(outcomes().map(({ outcome }) => outcome)).toEqual(['not_saved', 'saved'])
  })
})
