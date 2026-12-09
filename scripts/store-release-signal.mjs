// The GitHub-generated completion event can wake a publisher. It supplies no
// release, revision, inputs or artifacts to the publication jobs.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const repository = 'silentsuite-io/silentsuite'
const signalPath = '.github/workflows/store-release-signal.yml'

export function requireStoreReleaseSignal(env = process.env) {
  if (env.GITHUB_EVENT_NAME !== 'workflow_run' || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_REPOSITORY !== repository) {
    throw new Error('store release signal requires a workflow_run on protected main')
  }
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  const workflow = event.workflow
  const run = event.workflow_run
  const repoId = event.repository?.id
  const repositories = [event.repository, run?.repository, run?.head_repository]
  if (!Number.isSafeInteger(repoId) || repoId <= 0 || String(repoId) !== env.GITHUB_REPOSITORY_ID ||
      !repositories.every(repo => repo?.id === repoId && repo.full_name === repository)) {
    throw new Error('store release signal repository mismatch')
  }
  if (event.action !== 'completed' || run.status !== 'completed' || run.conclusion !== 'success' || run.event !== 'release') {
    throw new Error('expected successful completion of a release workflow')
  }
  if (workflow?.path !== signalPath || run.path !== signalPath || workflow.name !== 'Store Release Signal' ||
      !Number.isSafeInteger(workflow.id) || workflow.id <= 0 || run.workflow_id !== workflow.id) {
    throw new Error('store release signal workflow identity mismatch')
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) requireStoreReleaseSignal()
