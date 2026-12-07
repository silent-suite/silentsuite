import { getAccountEpoch } from './account-epoch'
import { recordWebImport } from './sync-activity'
import type { ImportOutcome, ImportService } from './web-sync-context'

/** Filled in by the upload: whether any batch was retried, and the last upload failure. */
export interface ImportFacts {
  retried: boolean
  error?: unknown
}

export interface ImportReport {
  /** Passed to every store call of this import. */
  facts: ImportFacts
  /** Records the outcome the import screen shows; only the first call counts. */
  finish: (outcome: ImportOutcome) => void
}

/**
 * Starts the problem-report record of one import, as the user started it: one row per action,
 * however many files, calendars or store calls it takes. The account and start time are fixed
 * here, before anything is read or sent, so a log cleared or an account switched during the
 * import keeps the import out.
 */
export function startImportReport(service: ImportService): ImportReport {
  const epoch = getAccountEpoch()
  const startedAt = Date.now()
  const facts: ImportFacts = { retried: false }
  let finished = false
  return {
    facts,
    finish: (outcome) => {
      if (finished) return
      finished = true
      recordWebImport(epoch, service, outcome, facts.retried, startedAt, outcome === 'saved' ? undefined : facts.error)
    },
  }
}

/** The outcome for an import that left `unsaved` records behind, as the screen describes it. */
export function importOutcome(saved: number, unsaved: number, uncertain: boolean): ImportOutcome {
  if (unsaved === 0) return 'saved'
  if (uncertain) return 'uncertain'
  return saved > 0 ? 'partly_saved' : 'not_saved'
}
