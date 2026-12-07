import { beforeEach, describe, expect, it, vi } from 'vitest'
import { importOutcome, startImportReport } from '../import-report'

const recorded = vi.hoisted(() => vi.fn())
const epoch = vi.hoisted(() => ({ current: 7 }))
vi.mock('../sync-activity', () => ({ recordWebImport: recorded }))
vi.mock('../account-epoch', () => ({ getAccountEpoch: () => epoch.current }))

describe('import reports', () => {
  beforeEach(() => {
    recorded.mockReset()
    epoch.current = 7
  })

  it('maps what the import screen shows to an outcome', () => {
    expect(importOutcome(3, 0, false)).toBe('saved')
    expect(importOutcome(0, 0, false)).toBe('saved')
    expect(importOutcome(2, 1, false)).toBe('partly_saved')
    expect(importOutcome(0, 2, false)).toBe('not_saved')
    expect(importOutcome(1, 1, true)).toBe('uncertain')
    expect(importOutcome(0, 2, true)).toBe('uncertain')
  })

  it('fixes the account and start time when the import starts and records one row with the facts', () => {
    const before = Date.now()
    const report = startImportReport('contacts')
    epoch.current = 8
    const timeout = Object.assign(new Error('Request timed out'), { name: 'FileImportTimeoutError' })
    report.facts.retried = true
    report.facts.error = timeout
    report.finish('uncertain')
    report.finish('saved')
    expect(recorded).toHaveBeenCalledTimes(1)
    const [startEpoch, service, outcome, retried, startedAt, error] = recorded.mock.calls[0]!
    expect([startEpoch, service, outcome, retried, error]).toEqual([7, 'contacts', 'uncertain', true, timeout])
    expect(startedAt).toBeGreaterThanOrEqual(before)
  })

  it('leaves an earlier failure out of a saved row', () => {
    const report = startImportReport('calendar')
    report.facts.error = new Error('retried and then saved')
    report.finish('saved')
    expect(recorded.mock.calls[0]!.slice(1, 4)).toEqual(['calendar', 'saved', false])
    expect(recorded.mock.calls[0]![5]).toBeUndefined()
  })
})
