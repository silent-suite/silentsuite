import { getAccountEpoch } from './account-epoch'
import { ImportIncompleteError, ImportReconcileFailedError } from './import-outcome'
import { recordWebImport } from './sync-activity'
import type { ImportService } from './web-sync-context'

/** Filled in by the upload: whether any batch was retried, and the last upload failure. */
export interface ImportFacts {
  retried: boolean
  error?: unknown
}

/**
 * Runs one import and records its final result for problem reports. The outcome is the one the
 * import screen shows: everything saved, part saved, nothing saved, or not confirmed (which
 * includes work queued offline). The account and start time are fixed before anything is sent,
 * so a log cleared or an account switched during the import keeps that import out.
 */
export async function withImportReport(service: ImportService, inputCount: number,
  run: (facts: ImportFacts) => Promise<number>): Promise<number> {
  const epoch = getAccountEpoch()
  const startedAt = Date.now()
  const facts: ImportFacts = { retried: false }
  try {
    const saved = await run(facts)
    // A file whose records are all on the server already returns 0 and is still a finished import.
    if (inputCount > 0) recordWebImport(epoch, service, 'saved', facts.retried, startedAt)
    return saved
  } catch (error) {
    if (error instanceof ImportIncompleteError) {
      const outcome = error.uncertain ? 'uncertain' : error.saved > 0 ? 'partly_saved' : 'not_saved'
      recordWebImport(epoch, service, outcome, facts.retried, startedAt, facts.error)
    } else if (error instanceof ImportReconcileFailedError) {
      recordWebImport(epoch, service, 'not_saved', facts.retried, startedAt, facts.error)
    }
    throw error
  }
}
