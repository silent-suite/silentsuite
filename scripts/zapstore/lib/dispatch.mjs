// Trigger admission for the Zapstore lane.
//
// The fallback timer and the release signal load the publisher from main.
// The signal's tag and commit never select what the publisher runs or signs.

import { requireStoreReleaseSignal } from '../../store-release-signal.mjs'
import { requireProtectedWorkflow } from './identity.mjs'

export const PROTECTED_REF = 'refs/heads/main'

export function requireProtectedRef(ref, expected = PROTECTED_REF) {
  if (ref !== expected) throw new Error(`refusing run: workflow ref ${String(ref)} is not ${expected}`)
  return true
}

export { requireProtectedWorkflow }

export function admitTrigger(eventName) {
  if (eventName === 'schedule') return 'schedule'
  if (eventName === 'workflow_run') {
    requireStoreReleaseSignal()
    return eventName
  }
  throw new Error(`unsupported event ${String(eventName)}; Zapstore requires a protected-main timer or release signal`)
}

// Returns the protected revision the whole run is bound to.
export function requireProtectedAutomaticRun({ eventName, ref, workflowRef, sha, workflowSha, repository }) {
  admitTrigger(eventName)
  requireProtectedRef(ref)
  requireProtectedWorkflow(workflowRef, { repository })
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error('refusing run: GITHUB_SHA is not a 40-hex commit')
  if (typeof workflowSha !== 'string' || workflowSha !== sha) throw new Error(`refusing run: GITHUB_WORKFLOW_SHA ${String(workflowSha)} is not the run commit ${sha}`)
  return { revision: sha }
}

// Manual, assessment-only rehearsal (.github/workflows/zapstore-rehearsal.yml).
// A separate admission for a separate definition file: it is not an alternative
// to requireProtectedAutomaticRun, admits no schedule, and returns nothing that can
// activate publication. Main-only: the release identity helper refuses any
// other GITHUB_REF, and the definition must come from protected main.
export const REHEARSAL_WORKFLOW_PATH = '.github/workflows/zapstore-rehearsal.yml'

function requireManualDispatch(path, { eventName, ref, workflowRef, sha, workflowSha, repository }, label = 'rehearsal') {
  if (eventName !== 'workflow_dispatch') throw new Error(`refusing ${label}: event ${String(eventName)} is not workflow_dispatch`)
  requireProtectedRef(ref)
  if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error(`refusing ${label}: GITHUB_REPOSITORY is missing or malformed`)
  const expected = `${repository}/${path}@${PROTECTED_REF}`
  if (workflowRef !== expected) throw new Error(`refusing ${label}: GITHUB_WORKFLOW_REF ${String(workflowRef)} is not ${expected}`)
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`refusing ${label}: GITHUB_SHA is not a 40-hex commit`)
  if (typeof workflowSha !== 'string' || workflowSha !== sha) throw new Error(`refusing ${label}: GITHUB_WORKFLOW_SHA ${String(workflowSha)} is not the run commit ${sha}`)
  return { revision: sha }
}

export function requireManualRehearsal(context) {
  return requireManualDispatch(REHEARSAL_WORKFLOW_PATH, context)
}

// Owner-authorized manual publication
// (.github/workflows/zapstore-manual-publish.yml). A third admission for a
// third definition file: main-only like the rehearsals, never an alternative to
// requireProtectedAutomaticRun, and additionally bound to the workflow commit the
// owner named when dispatching. Activation is still decided separately.
export const MANUAL_PUBLISH_WORKFLOW_PATH = '.github/workflows/zapstore-manual-publish.yml'

export function requireManualPublish(context, { workflowSha } = {}) {
  const { revision } = requireManualDispatch(MANUAL_PUBLISH_WORKFLOW_PATH, context, 'manual publication')
  if (typeof workflowSha !== 'string' || workflowSha !== revision) throw new Error(`refusing manual publication: input expected_workflow_sha is not the run commit ${revision}`)
  return { revision }
}

// Manual, environment-gated signing rehearsal
// (.github/workflows/zapstore-signing-rehearsal.yml). Same main-only manual
// admission bound to its own definition file; it signs offline and verifies,
// and returns nothing that can activate publication.
export const SIGNING_REHEARSAL_WORKFLOW_PATH = '.github/workflows/zapstore-signing-rehearsal.yml'

export function requireManualSigningRehearsal(context) {
  return requireManualDispatch(SIGNING_REHEARSAL_WORKFLOW_PATH, context)
}

export function activationState(value) {
  if (value === 'enabled') return { active: true, label: 'ENABLED' }
  if (value === 'rehearsal') return { active: false, rehearsal: true, label: 'REHEARSAL (enumeration and assessment only, no publication)' }
  return { active: false, label: 'DISABLED (ZAPSTORE_AUTOMATION_ENABLED is not "enabled"; nothing will be published)' }
}
