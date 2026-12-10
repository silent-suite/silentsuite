// Behavioural tests for the dormant Zapstore lane. They use the recorded
// unsigned zsp output, the recorded relay snapshot (real signatures), fake
// GitHub and relay transports, synthetic apksigner text and one recorded real
// apksigner printout. Nothing here
// touches the network, a signer, or a secret.

import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

import { classifyRelease, compareTags, markPublishable, RETIRED_HISTORICAL_FAILURES, retiredHistoricalReason, selectScheduleCandidates } from '../lib/eligibility.mjs'
import { activationState, admitTrigger, requireManualRehearsal, requireProtectedRef, requireProtectedAutomaticRun, requireProtectedWorkflow } from '../lib/dispatch.mjs'
import { bindReleaseAssets, createGitHubClient, EnumerationIncomplete, hashFromChecksumText } from '../lib/github.mjs'
import { buildBinding, revalidateBinding, verifyApkHashes } from '../lib/binding.mjs'
import { parseApksignerOutput, requireSignedBy } from '../lib/apksigner.mjs'
import { generateConfig, loadTemplate, parseZapstoreYaml, resolveChangelog, stageMedia } from '../lib/metadata.mjs'
import * as nostr from '../lib/nostr.mjs'
import { eventId, InvalidRelayEvent, loadSchnorr, queryRelay, RelayIncomplete, tagValues, verifyEvent } from '../lib/nostr.mjs'
import { collectFailures, recordResult } from '../lib/results.mjs'
import { assessRelayState, canonicalTags, compareApk, compareApp, compareRelease, expectedSet, legacyChannelAccepted, publicationAction, readbackMaySettle, requireReadbackComplete, settleReadback } from '../lib/reconcile.mjs'
import { apkFactsFromEvent, parseEventsJsonl, requireApkIdentity, zspArgs, zspEnv, ZSP } from '../lib/zsp.mjs'
import { materializeClientKey } from '../lib/bunker-key.mjs'
import { redact } from '../lib/redact.mjs'
import { buildIssue, createIssueWithReadback, publicationClaim } from '../lib/notify.mjs'
import { verifyReferencedBlobs } from '../lib/cdn.mjs'
import { parseSourceBuildMetadata, SOURCE_BUILD_GRADLE } from '../lib/source-metadata.mjs'
import { helperEnvironment, verifySourceIdentity } from '../lib/identity.mjs'

const here = resolve(new URL('.', import.meta.url).pathname)
const root = resolve(here, '..', '..', '..')
const fixture = (name) => readFileSync(join(here, 'fixtures', name), 'utf8')
const unsigned = expectedSet(parseEventsJsonl(fixture('zsp-unsigned-offline-v0.5.6-beta.jsonl')))
const observed = JSON.parse(fixture('relay-observed-2026-09-12.json'))
const schnorr = await loadSchnorr()
const SHA = '3111352dbccfaaeee3b83ad325906e591343cfa3'
const APK_SHA = '3007b51474f8d646c652576b924aef540e46a200b1db2b283d3b772cd309fdd4'
const CERT = '8035a4ff1511e2045c579c905d26e93af6009b239e741ef78542ae04e7a7ca79'
const WORKFLOW_REF = 'silentsuite-io/silentsuite/.github/workflows/zapstore-publish.yml@refs/heads/main'
const passIdentity = async () => true
const { RELAY_READ_ATTEMPTS, RELAY_RETRY_DELAY_MS } = nostr

const release = (over = {}) => ({ id: 383603104, tag_name: 'v0.5.6-beta', draft: false, prerelease: false, published_at: '2026-09-06T10:00:00Z', assets: [
  { id: 547273876, name: 'silentsuite-android-v0.5.6-beta.apk', size: 26916361, digest: `sha256:${APK_SHA}` },
  { id: 547273877, name: 'silentsuite-android-v0.5.6-beta-installer.sha256' },
  { id: 547273878, name: 'SHA256SUMS.txt' },
  { id: 547273879, name: 'silentsuite-android-v0.5.6-beta.aab' },
], ...over })

test('eligibility: stable and -beta (either GitHub prerelease flag) pass; drafts and other prereleases are refused', () => {
  assert.equal(classifyRelease(release()).eligible, true)
  assert.equal(classifyRelease(release({ prerelease: true })).eligible, true)
  assert.equal(classifyRelease(release({ tag_name: 'v1.2.3' })).kind, 'stable')
  assert.equal(classifyRelease(release()).channel, 'main')
  assert.equal(classifyRelease(release({ draft: true })).eligible, false)
  assert.equal(classifyRelease(release({ tag_name: 'v1.2.3', prerelease: true })).eligible, false)
  for (const tag of ['v1.2.3-rc1', 'v1.2.3-alpha', 'nightly-2026', 'v1.2', '1.2.3', 'v1.2.3-beta.1']) assert.equal(classifyRelease(release({ tag_name: tag })).eligible, false, tag)
  assert.equal(classifyRelease(release({ published_at: null })).eligible, false)
})

test('eligibility: follow-up betas vX.Y.Z-beta.N (N >= 2, no leading zeros) pass; every other suffix stays refused', () => {
  for (const tag of ['v0.5.18-beta.2', 'v0.5.18-beta.9', 'v0.5.18-beta.10', 'v1.2.3-beta.123', 'v0.5.18-beta.999']) {
    const verdict = classifyRelease(release({ tag_name: tag, prerelease: true }))
    assert.equal(verdict.eligible, true, tag)
    assert.equal(verdict.kind, 'beta', tag)
    assert.equal(verdict.version, tag.slice(1), tag)
    assert.equal(verdict.channel, 'main', tag)
  }
  assert.equal(classifyRelease(release({ tag_name: 'v0.5.18-beta.2', prerelease: false })).eligible, true, 'the GitHub prerelease flag does not matter for a beta')
  for (const tag of [
    'v0.5.18-beta.1', 'v0.5.18-beta.0', 'v0.5.18-beta.02', 'v0.5.18-beta.', 'v0.5.18-beta.2.1', 'v0.5.18-beta2', 'v0.5.18-beta-2',
    'v0.5.18-beta.x', 'v0.5.18-beta.-2', 'v0.5.18-Beta.2', 'v0.5.18-rc.2', 'v0.5.18-rc1', 'v0.5.18-alpha.2', 'v0.5.18-alpha',
    'v0.5.18-beta.2-hotfix', 'v0.5.18-beta.2+build', 'v0.5.18-preview', 'v0.5.18-beta.2 ', 'v0.5.18-beta.2\n',
    'v0.5.18-beta.1000', 'v0.5.18-beta.9007199254740992', 'v0.5.18-beta.9007199254740993', `v0.5.18-beta.1${'0'.repeat(308)}`,
  ]) {
    const verdict = classifyRelease(release({ tag_name: tag, prerelease: true }))
    assert.equal(verdict.eligible, false, JSON.stringify(tag))
    assert.match(verdict.reason, /outside the vX\.Y\.Z \/ vX\.Y\.Z-beta \/ vX\.Y\.Z-beta\.N grammar/, JSON.stringify(tag))
  }
})

test('tag order is numeric: -beta < -beta.2 < -beta.10 < stable < next patch, and the newest beta.N is the publishable one', () => {
  const ordered = ['v0.5.17', 'v0.5.18-beta', 'v0.5.18-beta.2', 'v0.5.18-beta.3', 'v0.5.18-beta.10', 'v0.5.18-beta.998', 'v0.5.18-beta.999', 'v0.5.18', 'v0.5.19-beta', 'v0.5.19']
  for (let i = 0; i < ordered.length; i += 1) {
    assert.equal(compareTags(ordered[i], ordered[i]), 0, ordered[i])
    for (let j = i + 1; j < ordered.length; j += 1) {
      assert.equal(Math.sign(compareTags(ordered[i], ordered[j])), -1, `${ordered[i]} < ${ordered[j]}`)
      assert.equal(Math.sign(compareTags(ordered[j], ordered[i])), 1, `${ordered[j]} > ${ordered[i]}`)
    }
  }
  assert.throws(() => compareTags('v0.5.18-beta.1', 'v0.5.18-beta'), /outside the release grammar/)
  assert.throws(() => compareTags('v0.5.18-rc.2', 'v0.5.18'), /outside the release grammar/)
  assert.throws(() => compareTags('v0.5.18-beta.9007199254740992', 'v0.5.18-beta.9007199254740993'), /outside the release grammar/)
  const now = Date.parse('2026-11-12T00:00:00Z')
  const { candidates } = selectScheduleCandidates([
    release({ id: 10, tag_name: 'v0.5.18-beta', published_at: '2026-11-10T00:00:00Z' }),
    release({ id: 11, tag_name: 'v0.5.18-beta.2', published_at: '2026-11-11T00:00:00Z' }),
    release({ id: 12, tag_name: 'v0.5.18-rc.3', published_at: '2026-11-11T12:00:00Z' }),
  ], { now })
  assert.deepEqual(candidates.map((c) => [c.releaseId, c.tag, c.publishable]), [[10, 'v0.5.18-beta', false], [11, 'v0.5.18-beta.2', true]])
  assert.throws(() => markPublishable([{ releaseId: 1, tag: 'v0.5.18-beta.2' }, { releaseId: 2, tag: 'v0.5.18-beta.2' }]), /share tag/)
  assert.deepEqual(markPublishable([{ releaseId: 1, tag: 'v0.5.18-beta.10' }, { releaseId: 2, tag: 'v0.5.18-beta.9' }]).map((c) => c.publishable), [true, false])
})

test('schedule candidates are bounded to the window, every omission carries a reason, and exactly the newest tag is publishable', () => {
  const now = Date.parse('2026-09-12T00:00:00Z')
  const { candidates, omitted } = selectScheduleCandidates([
    release(),
    release({ id: 382146589, tag_name: 'v0.5.5-beta', published_at: '2026-09-03T00:00:00Z' }),
    release({ id: 5, tag_name: 'v0.5.4-beta', published_at: '2026-01-01T00:00:00Z' }),
    release({ id: 6, tag_name: 'v0.5.5-rc1' }),
  ], { now })
  assert.deepEqual(candidates.map((c) => [c.releaseId, c.publishable]), [[382146589, false], [383603104, true]])
  assert.equal(omitted.length, 2)
  assert.ok(omitted.every((o) => o.reason))
  // Deterministic exact retry: the newest eligible release stays a candidate by
  // exact id on every run, however old, because it is the only publishable one.
  // The window bounds verify-only history alone.
  const stale = selectScheduleCandidates([
    release({ published_at: '2026-01-01T00:00:00Z' }),
    release({ id: 382146589, tag_name: 'v0.5.5-beta', published_at: '2025-12-01T00:00:00Z' }),
    release({ id: 7, tag_name: 'v0.5.7-rc1', published_at: '2026-09-10T00:00:00Z' }),
  ], { now })
  assert.deepEqual(stale.candidates.map((c) => [c.releaseId, c.tag, c.publishable]), [[383603104, 'v0.5.6-beta', true]])
  assert.match(stale.omitted.find((o) => o.releaseId === 382146589).reason, /verify-only history published before the 45-day window/)
  const later = selectScheduleCandidates([release({ published_at: '2026-01-01T00:00:00Z' })], { now: now + 300 * 24 * 60 * 60 * 1000 })
  assert.deepEqual(later.candidates.map((c) => c.releaseId), [383603104], 'a later run selects the same exact release')
  const replaced = selectScheduleCandidates([release({ published_at: '2026-01-01T00:00:00Z' }), release({ id: 400000000, tag_name: 'v0.5.7-beta', published_at: '2026-09-11T00:00:00Z' })], { now })
  assert.deepEqual(replaced.candidates.map((c) => [c.releaseId, c.publishable]), [[400000000, true]], 'an older release is never published once a newer eligible one exists')
  assert.ok(compareTags('v0.5.6', 'v0.5.6-beta') > 0, 'stable outranks its beta')
  assert.ok(compareTags('v0.10.0-beta', 'v0.9.9') > 0, 'numeric, not lexical')
  assert.throws(() => markPublishable([{ releaseId: 1, tag: 'v1.0.0' }, { releaseId: 2, tag: 'v1.0.0' }]), /share tag/)
  assert.deepEqual(markPublishable([]), [])
})

test('retired historical failures are omitted by exact id and tag with an auditable reason, and never change which release is publishable', () => {
  const now = Date.parse('2026-10-01T00:00:00Z')
  const current = release({ id: 407577541, tag_name: 'v0.5.13-beta', published_at: '2026-10-05T00:00:00Z' })
  const { candidates, omitted } = selectScheduleCandidates([
    release({ id: 375729540, tag_name: 'v0.5.2-beta', published_at: '2025-05-20T00:00:00Z' }),
    release({ id: 376457006, tag_name: 'v0.5.3-beta', published_at: '2025-05-28T00:00:00Z' }),
    release({ id: 399999999, tag_name: 'v0.5.12-beta', published_at: '2026-09-25T00:00:00Z' }),
    release({ id: 403051319, tag_name: 'v0.5.11-beta', published_at: '2026-09-30T00:00:00Z' }),
    current,
  ], { now })
  assert.deepEqual(candidates.map((c) => [c.releaseId, c.tag, c.publishable]), [[399999999, 'v0.5.12-beta', false], [407577541, 'v0.5.13-beta', true]])
  for (const retiredId of [375729540, 376457006, 403051319]) {
    const entry = omitted.find((o) => o.releaseId === retiredId)
    assert.ok(entry, `release ${retiredId} is omitted`)
    assert.match(entry.reason, /retired historical failure/, `release ${retiredId} carries the retirement reason`)
  }
  // Even inside the 45-day window a retired release is omitted for retirement,
  // not for age (v0.5.11-beta above is recent and still omitted).
  // Retirement is unconditional: a retired tuple is omitted even when the full
  // listing fixes it as the newest eligible release — the older non-retired
  // release stays verify-only and no alternate publishable candidate is chosen.
  const retiredNewest = selectScheduleCandidates([
    release({ id: 403051319, tag_name: 'v0.5.11-beta', published_at: '2026-09-30T00:00:00Z' }),
    release({ id: 383603104, tag_name: 'v0.5.6-beta', published_at: '2026-09-25T00:00:00Z' }),
  ], { now })
  assert.deepEqual(retiredNewest.candidates.map((c) => [c.releaseId, c.publishable]), [[383603104, false]])
  const retiredNewestEntry = retiredNewest.omitted.find((o) => o.releaseId === 403051319)
  assert.ok(retiredNewestEntry, 'the retired newest tuple is omitted')
  assert.match(retiredNewestEntry.reason, /retired historical failure/)
  assert.equal(retiredNewest.candidates.some((c) => c.publishable === true), false, 'no replacement publishable candidate is chosen')
  // An all-retired listing leaves no candidates at all.
  const allRetired = selectScheduleCandidates([
    release({ id: 375729540, tag_name: 'v0.5.2-beta', published_at: '2026-09-20T00:00:00Z' }),
    release({ id: 376457006, tag_name: 'v0.5.3-beta', published_at: '2026-09-21T00:00:00Z' }),
    release({ id: 403051319, tag_name: 'v0.5.11-beta', published_at: '2026-09-30T00:00:00Z' }),
  ], { now })
  assert.deepEqual(allRetired.candidates, [])
  assert.deepEqual(allRetired.omitted.map((o) => o.releaseId).sort((a, b) => a - b), [375729540, 376457006, 403051319])
  assert.ok(allRetired.omitted.every((o) => /retired historical failure/.test(o.reason)))
  // Exact pair only: a retired id carrying a different tag is a different
  // release and is judged by the normal rules.
  const mismatched = selectScheduleCandidates([
    release({ id: 376457006, tag_name: 'v0.5.4-beta', published_at: '2026-09-28T00:00:00Z' }),
    current,
  ], { now })
  assert.deepEqual(mismatched.candidates.map((c) => [c.releaseId, c.tag, c.publishable]), [[376457006, 'v0.5.4-beta', false], [407577541, 'v0.5.13-beta', true]])
  assert.deepEqual(mismatched.omitted, [])
  assert.deepEqual(RETIRED_HISTORICAL_FAILURES.map((entry) => [entry.releaseId, entry.tag]), [
    [375729540, 'v0.5.2-beta'],
    [376457006, 'v0.5.3-beta'],
    [403051319, 'v0.5.11-beta'],
  ])
  assert.match(retiredHistoricalReason(376457006, 'v0.5.3-beta'), /retired historical failure/)
  assert.match(retiredHistoricalReason('403051319', 'v0.5.11-beta'), /retired historical failure/, 'the canonical decimal string form used in CLI and matrix output matches')
  assert.equal(retiredHistoricalReason(376457006, 'v0.5.4-beta'), null, 'the exact tag is required')
  assert.equal(retiredHistoricalReason(999999, 'v0.5.3-beta'), null, 'the exact id is required')
  assert.equal(retiredHistoricalReason('0376457006', 'v0.5.3-beta'), null, 'a leading zero is not the canonical id')
  for (const malformed of [' 376457006', '376457006 ', '+376457006', '376457006.0', 376457006.5, -376457006, null, undefined, {}, ['376457006']]) {
    assert.equal(retiredHistoricalReason(malformed, 'v0.5.3-beta'), null, `malformed id ${JSON.stringify(malformed)} is not the retired release`)
  }
})

test('admission: the fallback schedule binds to its protected-main definition revision; release and dispatch events are refused', () => {
  assert.throws(() => requireProtectedRef('refs/heads/feature'), /not refs\/heads\/main/)
  assert.throws(() => requireProtectedRef('refs/tags/v0.5.6-beta'))
  assert.ok(requireProtectedWorkflow(WORKFLOW_REF, { repository: 'silentsuite-io/silentsuite' }))
  assert.throws(() => requireProtectedWorkflow('silentsuite-io/silentsuite/.github/workflows/zapstore-publish.yml@refs/heads/feat', { repository: 'silentsuite-io/silentsuite' }), /loaded from/)
  assert.throws(() => requireProtectedWorkflow('silentsuite-io/silentsuite/.github/workflows/zapstore-publish.yml@refs/tags/v0.5.6-beta', { repository: 'silentsuite-io/silentsuite' }), /loaded from/)
  assert.equal(admitTrigger('schedule'), 'schedule')
  for (const event of ['release', 'repository_dispatch', 'workflow_dispatch', 'push', undefined]) assert.throws(() => admitTrigger(event), /unsupported event/, String(event))
  const context = { eventName: 'schedule', ref: 'refs/heads/main', workflowRef: WORKFLOW_REF, sha: SHA, workflowSha: SHA, repository: 'silentsuite-io/silentsuite' }
  assert.deepEqual(requireProtectedAutomaticRun(context), { revision: SHA })
  assert.throws(() => requireProtectedAutomaticRun({ ...context, eventName: 'release', ref: 'refs/tags/v0.5.6-beta' }), /unsupported event release/)
  assert.throws(() => requireProtectedAutomaticRun({ ...context, workflowSha: 'a'.repeat(40) }), /GITHUB_WORKFLOW_SHA/)
  assert.throws(() => requireProtectedAutomaticRun({ ...context, sha: 'main' }), /GITHUB_SHA/)
  assert.equal(activationState(undefined).active, false)
  assert.match(activationState(undefined).label, /DISABLED/)
  assert.equal(activationState('true').active, false)
  assert.equal(activationState('rehearsal').active, false)
  assert.equal(activationState('rehearsal').rehearsal, true)
  assert.equal(activationState('enabled').active, true)
})

test('manual rehearsal admission: only a workflow_dispatch of the rehearsal file on protected main; the scheduled admission refuses it', () => {
  const REHEARSAL_REF = 'silentsuite-io/silentsuite/.github/workflows/zapstore-rehearsal.yml@refs/heads/main'
  const context = { eventName: 'workflow_dispatch', ref: 'refs/heads/main', workflowRef: REHEARSAL_REF, sha: SHA, workflowSha: SHA, repository: 'silentsuite-io/silentsuite' }
  assert.deepEqual(requireManualRehearsal(context), { revision: SHA })
  for (const eventName of ['schedule', 'release', 'repository_dispatch', 'push', 'pull_request', undefined]) assert.throws(() => requireManualRehearsal({ ...context, eventName }), /is not workflow_dispatch/, String(eventName))
  for (const ref of ['refs/heads/feat', 'refs/tags/v0.5.6-beta', undefined]) assert.throws(() => requireManualRehearsal({ ...context, ref }), /is not refs\/heads\/main/, String(ref))
  for (const workflowRef of [
    WORKFLOW_REF,
    REHEARSAL_REF.replace('refs/heads/main', 'refs/heads/feat'),
    REHEARSAL_REF.replace('refs/heads/main', 'refs/tags/v0.5.6-beta'),
    'other/repo/.github/workflows/zapstore-rehearsal.yml@refs/heads/main',
    'silentsuite-io/silentsuite/nested/.github/workflows/zapstore-rehearsal.yml@refs/heads/main',
    undefined,
  ]) assert.throws(() => requireManualRehearsal({ ...context, workflowRef }), /GITHUB_WORKFLOW_REF/, String(workflowRef))
  for (const repository of [undefined, '', 'silent-suite']) assert.throws(() => requireManualRehearsal({ ...context, repository }), /GITHUB_REPOSITORY/, String(repository))
  for (const workflowSha of ['a'.repeat(40), undefined, '']) assert.throws(() => requireManualRehearsal({ ...context, workflowSha }), /GITHUB_WORKFLOW_SHA/, String(workflowSha))
  assert.throws(() => requireManualRehearsal({ ...context, sha: 'main', workflowSha: 'main' }), /GITHUB_SHA/)
  assert.throws(() => admitTrigger('workflow_dispatch'), /unsupported event/)
  assert.throws(() => requireProtectedAutomaticRun(context), /unsupported event workflow_dispatch/)
  assert.throws(() => requireProtectedAutomaticRun({ ...context, eventName: 'schedule' }), /is not \.github\/workflows\/zapstore-publish\.yml/)
})

test('the identity helper sees the real GITHUB_REF and is never handed a fabricated one', () => {
  const env = { PATH: '/usr/bin', HOME: '/tmp', GITHUB_REPOSITORY: 'silentsuite-io/silentsuite', GITHUB_REF: 'refs/heads/main', GITHUB_TOKEN: 't' }
  assert.deepEqual(helperEnvironment(env), { PATH: '/usr/bin', HOME: '/tmp', GITHUB_REPOSITORY: 'silentsuite-io/silentsuite', GITHUB_API_URL: 'https://api.github.com', GITHUB_TOKEN: 't', GITHUB_REF: 'refs/heads/main' })
  assert.equal('GITHUB_REF' in helperEnvironment({ PATH: '/usr/bin' }), false, 'absent stays absent')
  assert.throws(() => helperEnvironment({ ...env, GITHUB_REF: 'refs/tags/v0.5.6-beta' }), /refusing identity check/)
  const spawned = []
  const spawn = (cmd, args, options) => { spawned.push({ cmd, args, env: options.env }); return { status: 0, stdout: 'ok' } }
  assert.ok(verifySourceIdentity({ tag: 'v0.5.6-beta', commit: SHA, spawn, env }))
  assert.equal(spawned[0].env.GITHUB_REF, 'refs/heads/main')
  assert.deepEqual(spawned[0].args, ['scripts/verify-release-identity.sh', '--tag', 'v0.5.6-beta', '--commit', SHA, '--stage', 'zapstore-binding'])
  assert.throws(() => verifySourceIdentity({ tag: 'v0.5.6-beta', commit: SHA, spawn, env: { ...env, GITHUB_REF: 'refs/tags/v0.5.6-beta' } }), /refusing identity check/)
  assert.equal(spawned.length, 1, 'the helper is not even started for a non-protected ref')
  const refuse = () => ({ status: 1, stderr: 'Refusing release (probe): not on the protected branch' })
  assert.throws(() => verifySourceIdentity({ tag: 'v0.5.6-beta', commit: SHA, spawn: refuse, env }), /identity helper refused/)
})

function fakeGitHub(routes) {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    const path = url.replace('https://api.github.com/repos/silentsuite-io/silentsuite', '')
    const hit = routes[path]
    if (hit === undefined) return { status: 404, json: async () => ({}), text: async () => '' }
    return { status: 200, json: async () => hit, text: async () => (typeof hit === 'string' ? hit : JSON.stringify(hit)) }
  }
  return { client: createGitHubClient({ fetchImpl }), calls }
}

test('binding uses exact release id and dereferenced tag commit; never latest', async () => {
  const { client, calls } = fakeGitHub({
    '/releases/383603104': release(),
    '/git/ref/tags/v0.5.6-beta': { ref: 'refs/tags/v0.5.6-beta', object: { type: 'tag', sha: 'a'.repeat(40) } },
    [`/git/tags/${'a'.repeat(40)}`]: { object: { type: 'commit', sha: SHA } },
  })
  const binding = await buildBinding({ client, releaseId: 383603104, expectedTag: 'v0.5.6-beta', expectedSourceSha: SHA, verifyIdentity: passIdentity })
  assert.equal(binding.sourceSha, SHA)
  assert.equal(binding.assets.apk.id, 547273876)
  assert.equal(binding.assets.apk.sha256, APK_SHA)
  assert.ok(calls.every((url) => !url.includes('/releases/latest')))
  await assert.rejects(buildBinding({ client, releaseId: 383603104, expectedSourceSha: 'b'.repeat(40), verifyIdentity: passIdentity }), /trigger said/)
  await assert.rejects(buildBinding({ client, releaseId: 383603104, expectedTag: 'v0.5.7', verifyIdentity: passIdentity }), /tagged v0.5.6-beta/)
  const drifted = fakeGitHub({ '/releases/383603104': release({ assets: [...release().assets.map((a) => (a.name.endsWith('.apk') ? { ...a, id: 999 } : a))] }), '/git/ref/tags/v0.5.6-beta': { ref: 'refs/tags/v0.5.6-beta', object: { type: 'commit', sha: SHA } } })
  await assert.rejects(revalidateBinding({ client: drifted.client, binding, verifyIdentity: passIdentity }), /drifted before signing: assets.apk.id/)
})

test('source identity helper is invoked with tag and commit; refusal fails closed without live GitHub', async () => {
  const calls = []
  const { client } = fakeGitHub({
    '/releases/383603104': release(),
    '/git/ref/tags/v0.5.6-beta': { ref: 'refs/tags/v0.5.6-beta', object: { type: 'commit', sha: SHA } },
  })
  const verifyIdentity = async (args) => { calls.push(args); throw new Error('release identity helper refused (zapstore-binding): off-main') }
  await assert.rejects(buildBinding({ client, releaseId: 383603104, verifyIdentity }), /off-main/)
  assert.deepEqual(calls, [{ tag: 'v0.5.6-beta', commit: SHA, stage: 'zapstore-binding', gitAncestry: null }])
})

test('source build.gradle literals bind version name and code; interpolations are refused', () => {
  const meta = parseSourceBuildMetadata('android {\n    defaultConfig {\n        versionCode 20\n        versionName "0.5.6-beta"\n    }\n}\n')
  assert.equal(meta.versionCode, 20)
  assert.equal(meta.versionName, '0.5.6-beta')
  assert.throws(() => parseSourceBuildMetadata('android {\n    defaultConfig {\n        versionCode rootProject.ext.code\n        versionName "0.5.6-beta"\n    }\n}\n'), /literal/)
})

test('asset binding refuses missing assets, ambiguous names and missing digests', () => {
  assert.throws(() => bindReleaseAssets(release({ assets: release().assets.filter((a) => !a.name.endsWith('.apk')) }), 'v0.5.6-beta'), /exactly one asset named silentsuite-android-v0.5.6-beta.apk, found 0/)
  assert.ok(bindReleaseAssets(release({ assets: release().assets.filter((a) => a.name !== 'SHA256SUMS.txt') }), 'v0.5.6-beta'))
  assert.throws(() => bindReleaseAssets(release({ assets: release().assets.filter((a) => !a.name.endsWith('-installer.sha256')) }), 'v0.5.6-beta'), /installer.sha256/)
  assert.throws(() => bindReleaseAssets(release({ assets: release().assets.map((a) => ({ ...a, digest: undefined })) }), 'v0.5.6-beta'), /no sha256 digest/)
  assert.equal(hashFromChecksumText(`${APK_SHA}  silentsuite-android-v0.5.6-beta.apk\n`), APK_SHA)
  assert.equal(hashFromChecksumText(`${'b'.repeat(64)}  other.aab\n${APK_SHA}  silentsuite-android-v0.5.6-beta.apk\n`, { fileName: 'silentsuite-android-v0.5.6-beta.apk' }), APK_SHA)
  assert.throws(() => hashFromChecksumText('nothing here'), /found 0/)
})

test('APK hash binding requires local bytes, GitHub digest and Android sidecar to agree', () => {
  const binding = { assets: { apk: { sha256: APK_SHA, size: 26916361 } } }
  assert.ok(verifyApkHashes({ binding, localSha256: APK_SHA, localSize: 26916361, sidecarSha256: APK_SHA }))
  assert.throws(() => verifyApkHashes({ binding, localSha256: 'c'.repeat(64), localSize: 26916361, sidecarSha256: APK_SHA }), /local bytes/)
  assert.throws(() => verifyApkHashes({ binding, localSha256: APK_SHA, localSize: 1, sidecarSha256: APK_SHA }), /size/)
  assert.throws(() => verifyApkHashes({ binding, localSha256: APK_SHA, localSize: 26916361, sidecarSha256: 'c'.repeat(64) }), /sidecar/)
})

test('release enumeration paginates with a bound and fails instead of truncating', async () => {
  const page = (n, count) => Array.from({ length: count }, (_, i) => release({ id: n * 1000 + i }))
  const ok = fakeGitHub({ '/releases?per_page=100&page=1': page(1, 100), '/releases?per_page=100&page=2': page(2, 3) })
  const listing = await ok.client.listPublishedReleases()
  assert.equal(listing.releases.length, 103)
  assert.equal(listing.complete, true)
  const full = fakeGitHub(Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`/releases?per_page=100&page=${n}`, page(n, 100)])))
  await assert.rejects(full.client.listPublishedReleases(), EnumerationIncomplete)
})

test('apksigner output must say Verifies with only the direct-release certificate', () => {
  const good = parseApksignerOutput(fixture('apksigner-verifies.txt'))
  assert.ok(requireSignedBy(good, CERT))
  assert.throws(() => requireSignedBy(parseApksignerOutput(fixture('apksigner-foreign-signer.txt')), CERT), /signer #2/)
  assert.throws(() => requireSignedBy(parseApksignerOutput(`DOES NOT VERIFY\nERROR: No signature\nSigner #1 certificate SHA-256 digest: ${CERT}`), CERT), /Verifies/)
  assert.throws(() => requireSignedBy(good, 'd'.repeat(64)), /not the direct-release certificate/)
  assert.throws(() => requireSignedBy(parseApksignerOutput('Verifies\nVerified using v1 scheme (JAR signing): true\nSigner #1 certificate SHA-256 digest: ' + CERT), CERT), /neither v2 nor v3/)
})

// Real `apksigner verify --print-certs -v` output from Google build-tools
// 36.0.0 (the workflow pin) for the published v0.5.16-beta APK (#894).
const GOOGLE36 = fixture('apksigner-google36.txt')
const V3_TRUE = 'Verified using v3 scheme (APK Signature Scheme v3): true'
const V31_FALSE = 'Verified using v3.1 scheme (APK Signature Scheme v3.1): false'
const SIGNER1 = `Signer #1 certificate SHA-256 digest: ${CERT}\n`
const google36 = (from, to) => {
  assert.ok(GOOGLE36.includes(from), from)
  return GOOGLE36.replace(from, to)
}

test('apksigner keeps full scheme versions: real build-tools 36 v3=true, v3.1=false passes', () => {
  const parsed = parseApksignerOutput(GOOGLE36)
  assert.deepEqual(parsed.schemes, { v1: false, v2: false, v3: true, 'v3.1': false, v4: false })
  assert.deepEqual(parsed.certs, [{ signer: 1, sha256: CERT }])
  assert.equal(parsed.verifies, true)
  assert.equal(parsed.hasError, false)
  assert.ok(requireSignedBy(parsed, CERT))
  assert.throws(() => requireSignedBy(parsed, 'd'.repeat(64)), /not the direct-release certificate: signer #1$/)
  assert.deepEqual(parseApksignerOutput(fixture('apksigner-verifies.txt')).schemes, { v1: false, v2: true, v3: true, 'v3.1': false, v4: false })
})

test('apksigner v3 and v3.1 results stay separate in either line order', () => {
  const reordered = parseApksignerOutput(google36(`${V3_TRUE}\n${V31_FALSE}`, `${V31_FALSE}\n${V3_TRUE}`))
  assert.deepEqual(reordered.schemes, { v1: false, v2: false, v3: true, 'v3.1': false, v4: false })
  assert.ok(requireSignedBy(reordered, CERT))
})

test('apksigner v3.1 alone does not satisfy the v2/v3 scheme gate', () => {
  const V3_FALSE = V3_TRUE.replace(': true', ': false')
  const V31_TRUE = V31_FALSE.replace(': false', ': true')
  for (const text of [google36(`${V3_TRUE}\n${V31_FALSE}`, `${V3_FALSE}\n${V31_TRUE}`), google36(`${V3_TRUE}\n${V31_FALSE}`, `${V31_TRUE}\n${V3_FALSE}`)]) {
    const parsed = parseApksignerOutput(text)
    assert.equal(parsed.schemes.v3, false)
    assert.equal(parsed.schemes['v3.1'], true)
    assert.throws(() => requireSignedBy(parsed, CERT), /neither v2 nor v3/)
  }
})

test('apksigner refusals still hold on real build-tools 36 output', () => {
  assert.throws(() => requireSignedBy(parseApksignerOutput(google36(V3_TRUE, V3_TRUE.replace(': true', ': false'))), CERT), /neither v2 nor v3/)
  assert.throws(() => requireSignedBy(parseApksignerOutput(google36('Verifies\n', 'DOES NOT VERIFY\nERROR: APK Signature Scheme v3 signer #1: signature over signed-data did not verify\n')), CERT), /Verifies/)
  assert.throws(() => requireSignedBy(parseApksignerOutput(google36('Verifies\n', '')), CERT), /Verifies/)
  assert.throws(() => requireSignedBy(parseApksignerOutput(google36(SIGNER1, '')), CERT), /no signer certificates/)
  const twoForeign = `Signer #1 certificate SHA-256 digest: ${'1'.repeat(64)}\nSigner #2 certificate SHA-256 digest: ${'2'.repeat(64)}\n`
  assert.throws(() => requireSignedBy(parseApksignerOutput(google36(SIGNER1, twoForeign)), CERT), /signer #1, #2/)
})

test('template is repository-relative, carries the six approved screenshots and matches zapstore.yaml copy byte for byte', () => {
  const template = loadTemplate(join(here, '..', 'release-template.json'))
  const store = parseZapstoreYaml(readFileSync(join(root, 'zapstore.yaml'), 'utf8'))
  for (const key of ['name', 'summary', 'description', 'license', 'website', 'repository', 'pubkey']) assert.equal(template[key], store[key], key)
  assert.deepEqual(template.tags, store.tags)
  assert.deepEqual(store.images.map((url) => url.split('/').pop()), template.images.map((p) => p.split('/').pop()))
  assert.equal(store.icon.split('/').pop(), template.icon.split('/').pop())
  assert.equal(template.description, unsigned.app.content, 'description equals the content zsp emitted from the same copy')
  assert.equal(template.pubkeyHex, unsigned.app.pubkey)
  const dir = mkdtempSync(join(tmpdir(), 'zapstore-template-'))
  const bad = { ...template, images: template.images.slice(0, 5) }
  writeFileSync(join(dir, 'five.json'), JSON.stringify(bad))
  assert.throws(() => loadTemplate(join(dir, 'five.json')), /six approved names/)
  writeFileSync(join(dir, 'url.json'), JSON.stringify({ ...template, icon: 'https://raw.githubusercontent.com/x/y/main/icon.png' }))
  assert.throws(() => loadTemplate(join(dir, 'url.json')), /repository-relative/)
  writeFileSync(join(dir, 'chan.json'), JSON.stringify({ ...template, channel: 'beta' }))
  assert.throws(() => loadTemplate(join(dir, 'chan.json')), /channel must stay main/)
})

test('media staged from the checkout hash to the recorded approved hashes; changelog is bound by version code and source commit', () => {
  const template = loadTemplate(join(here, '..', 'release-template.json'))
  const inputs = JSON.parse(fixture('zsp-unsigned-offline-inputs.json'))
  const dir = mkdtempSync(join(tmpdir(), 'zapstore-media-'))
  const media = stageMedia({ template, sourceRoot: root, outDir: join(dir, 'media') })
  const recorded = Object.fromEntries(inputs.map((i) => [i.path, i.sha256]))
  assert.equal(media.icon.sha256, recorded[template.icon])
  media.images.forEach((image, i) => assert.equal(image.sha256, recorded[template.images[i]], template.images[i]))
  const reads = []
  const changelog = resolveChangelog({ template, versionCode: 20, sourceSha: SHA, outDir: dir, readAtSource: (sha, path) => { reads.push([sha, path]); return readFileSync(join(root, path), 'utf8') } })
  assert.deepEqual(reads, [[SHA, 'android/fastlane/metadata/android/en-US/changelogs/20.txt']])
  assert.equal(changelog.sha256, recorded['android/fastlane/metadata/android/en-US/changelogs/20.txt'])
  assert.equal(changelog.text, unsigned.release.content)
  assert.throws(() => resolveChangelog({ template, versionCode: 21, sourceSha: SHA, outDir: dir, readAtSource: () => '   \n' }), /missing or empty/)
  assert.throws(() => resolveChangelog({ template, versionCode: 0, sourceSha: SHA, outDir: dir, readAtSource: () => 'x' }), /positive integer/)
  const { config, text } = generateConfig({ template, apkPath: join(dir, 'silentsuite-android-v0.5.6-beta.apk'), media, changelog })
  assert.equal(config.release_source, join(dir, 'silentsuite-android-v0.5.6-beta.apk'))
  assert.equal(config.images.length, 6)
  assert.doesNotMatch(text, /raw\.githubusercontent|releases\/download/)
  assert.equal(config.description, template.description)
})

test('zsp invocation is exact: pinned binary facts, flags, unsigned vs live, bunker-only signing', () => {
  assert.equal(ZSP.version, '0.4.17')
  assert.equal(ZSP.sha256, '3f241da6a5dc7a85fe851d3b42b77790b651bd36c7029382a701262bda832d20')
  assert.deepEqual(zspArgs({ configPath: '/w/c.yaml', commit: SHA, mode: 'unsigned' }), ['publish', '--json', '--quiet', '--skip-preview', '--skip-metadata', '--no-compress', '--skip-certificate-linking', '--commit', SHA, '--channel', 'main', '--offline', '/w/c.yaml'])
  const live = zspArgs({ configPath: '/w/c.yaml', commit: SHA, mode: 'live' })
  assert.ok(live.includes('--overwrite-release') && !live.includes('--offline') && !live.includes('--indexer-mode') && !live.includes('--pre-release'))
  assert.throws(() => zspArgs({ configPath: '/w/c.yaml', commit: SHA, mode: 'live', channel: 'beta' }), /channel must stay main/)
  assert.throws(() => zspArgs({ configPath: '/w/c.yaml', commit: 'main', mode: 'live' }), /40-hex/)
  const npub = 'npub1zuusadlzq6vehhaqhqpup0mhnx70q9cnf9hs48t79g6qn4wpg2eqsy8m35'
  assert.equal(zspEnv({ mode: 'unsigned', npub, xdgConfigHome: '/w/xdg' }).SIGN_WITH, npub)
  assert.throws(() => zspEnv({ mode: 'live', signWith: undefined, xdgConfigHome: '/w/xdg' }), /missing; refusing/)
  assert.equal(zspEnv({ mode: 'live', signWith: ` nsec1${'q'.repeat(58)}\n`, xdgConfigHome: '/w/xdg' }).SIGN_WITH, 'nsec1' + 'q'.repeat(58))
  assert.throws(() => zspEnv({ mode: 'live', signWith: 'nsec1' + 'q'.repeat(10), xdgConfigHome: '/w/xdg' }), /bunker:\/\/ URL or the publisher nsec1 key/)
  assert.throws(() => zspEnv({ mode: 'live', signWith: 'a'.repeat(64), xdgConfigHome: '/w/xdg' }), /bunker:\/\/ URL or the publisher nsec1 key/)
  assert.throws(() => zspEnv({ mode: 'signed-offline', signWith: 'nsec1' + 'q'.repeat(58), xdgConfigHome: '/w/xdg' }), /signing rehearsal/)
  assert.equal(zspEnv({ mode: 'live', signWith: 'bunker://' + 'a'.repeat(64) + '?relay=wss://r&secret=s', xdgConfigHome: '/w/xdg' }).SIGN_WITH.startsWith('bunker://'), true)
  assert.throws(() => zspEnv({ mode: 'live', signWith: 'bunker://x', xdgConfigHome: '' }), /XDG_CONFIG_HOME/)
})

test('APK identity from the official parser output is bound to package, version, hash, size, certificate, filename and commit', () => {
  const facts = apkFactsFromEvent(unsigned.apk)
  assert.equal(facts.versionCode, 20)
  const expected = { packageId: 'io.silentsuite.android', version: '0.5.6-beta', versionCode: 20, sha256: APK_SHA, size: 26916361, certificateSha256: CERT, filename: 'ss-zapstore-source.apk', commit: SHA }
  assert.ok(requireApkIdentity(facts, expected))
  assert.throws(() => requireApkIdentity(facts, { ...expected, versionCode: 19 }), /version_code 20 != 19/)
  assert.throws(() => requireApkIdentity(facts, { packageId: expected.packageId, version: expected.version, sha256: expected.sha256, size: expected.size, certificateSha256: expected.certificateSha256, filename: expected.filename, commit: expected.commit }), /expected versionCode is missing/)
  assert.throws(() => requireApkIdentity(facts, { ...expected, filename: 'silentsuite-android-v0.5.6-beta.apk' }), /filename ss-zapstore-source.apk/)
  assert.throws(() => requireApkIdentity(facts, { ...expected, certificateSha256: 'd'.repeat(64) }), /direct-release certificate/)
  assert.throws(() => requireApkIdentity(facts, { ...expected, sha256: 'd'.repeat(64) }), /hash mismatch/)
  assert.throws(() => requireApkIdentity(facts, { ...expected, packageId: 'io.other' }), /package/)
  assert.throws(() => requireApkIdentity(facts, { ...expected, version: '0.5.7' }), /version 0.5.6-beta/)
})

test('real relay events verify; tampered ids, signatures or content are refused', () => {
  assert.equal(observed.length, 20)
  for (const event of observed) assert.ok(verifyEvent(event, schnorr))
  const tampered = { ...observed[0], content: 'changed' }
  assert.throws(() => verifyEvent(tampered, schnorr), InvalidRelayEvent)
  const badSig = { ...observed[0], sig: observed[0].sig.replace(/^./, (c) => (c === '0' ? '1' : '0')) }
  assert.throws(() => verifyEvent(badSig, schnorr), /invalid signature/)
  const rekeyed = { ...observed[0], pubkey: 'b'.repeat(64) }
  rekeyed.id = eventId(rekeyed)
  assert.throws(() => verifyEvent(rekeyed, schnorr), /invalid signature/)
  assert.throws(() => verifyEvent({ ...observed[0], sig: undefined }, schnorr), /sig missing/)
})

function fakeSocketFactory(script) {
  return class FakeSocket {
    constructor() {
      this.listeners = {}
      queueMicrotask(() => this.emit('open', {}))
    }
    addEventListener(name, fn) { this.listeners[name] = fn }
    emit(name, payload) { this.listeners[name]?.(payload) }
    send(raw) {
      const [, sub] = JSON.parse(raw)
      const frames = script(sub)
      for (const frame of frames) {
        if (frame === 'CLOSE') { this.emit('close', {}); return }
        if (frame === 'HANG') return
        this.emit('message', { data: JSON.stringify(frame) })
      }
    }
    close() {}
  }
}

test('relay subscription completes only on EOSE; timeout, close and truncation are incomplete, never absent', async () => {
  const filters = [{ kinds: [3063] }]
  const complete = await queryRelay({ filters, WebSocketImpl: fakeSocketFactory((sub) => [['EVENT', sub, observed[0]], ['EOSE', sub]]) })
  assert.equal(complete.events.length, 1)
  await assert.rejects(queryRelay({ filters, timeoutMs: 50, retryDelayMs: 0, WebSocketImpl: fakeSocketFactory((sub) => [['EVENT', sub, observed[0]], 'HANG']) }), RelayIncomplete)
  await assert.rejects(queryRelay({ filters, retryDelayMs: 0, WebSocketImpl: fakeSocketFactory(() => ['CLOSE']) }), /closed before EOSE/)
  await assert.rejects(queryRelay({ filters, limit: 1, WebSocketImpl: fakeSocketFactory((sub) => [['EVENT', sub, observed[0]], ['EOSE', sub]]) }), /truncated/)
  await assert.rejects(queryRelay({ filters, WebSocketImpl: fakeSocketFactory((sub) => [['CLOSED', sub, 'auth-required']]) }), /closed the subscription/)
  assert.equal(publicationAction({ assessment: { outcome: 'incomplete', detail: 'no EOSE' }, publishable: true }).action, 'fail')
})

// Signed copies of the expected set under a test key, so relay-state tests
// exercise real id and signature verification with controlled mutations.
async function signedCopies(mutate = (e) => e) {
  const priv = Uint8Array.from(Buffer.from('1'.repeat(64), 'hex'))
  const pub = Buffer.from(schnorr.getPublicKey(priv)).toString('hex')
  const sign = (event) => { const e = { ...event, pubkey: pub }; e.id = eventId(e); e.sig = Buffer.from(schnorr.sign(Uint8Array.from(Buffer.from(e.id, 'hex')), priv)).toString('hex'); return e }
  const apk = sign(mutate({ ...unsigned.apk, tags: unsigned.apk.tags.map((t) => [...t]) }, 'apk'))
  const releaseTags = unsigned.release.tags.map((t) => (t[0] === 'e' ? ['e', apk.id, t[2]] : [...t]))
  const rel = sign(mutate({ ...unsigned.release, tags: releaseTags }, 'release'))
  const app = sign(mutate({ ...unsigned.app, tags: unsigned.app.tags.map((t) => [...t]) }, 'app'))
  const expected = { app: { ...unsigned.app, pubkey: pub }, release: { ...unsigned.release, pubkey: pub }, apk: { ...unsigned.apk, pubkey: pub } }
  return { expected, apk, release: rel, app, pub, sign }
}

// A minimal local relay speaking real RFC 6455 framing over node:http, so relay
// reads run through Node's own WebSocket client. Each connection is a fresh
// socket; `perConnection` scripts the answer by connection index.
async function localRelay(perConnection) {
  const connections = []
  const sockets = new Set()
  const server = createServer((_, response) => { response.writeHead(426); response.end() })
  server.on('upgrade', (request, socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const index = connections.length
    const record = { subscriptions: [] }
    connections.push(record)
    const send = (frame) => {
      const payload = Buffer.from(typeof frame === 'string' ? frame : JSON.stringify(frame))
      let header
      if (payload.length < 126) header = Buffer.from([0x81, payload.length])
      else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2) }
      else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2) }
      socket.write(Buffer.concat([header, payload]))
    }
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f
        let length = buffer[1] & 0x7f
        let offset = 2
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4 }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10 }
        if (buffer.length < offset + 4 + length) return
        const mask = buffer.subarray(offset, offset + 4)
        const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length)).map((byte, i) => byte ^ mask[i % 4])
        buffer = buffer.subarray(offset + 4 + length)
        if (opcode === 8) { socket.destroy(); return }
        if (opcode !== 1) continue
        const [type, sub] = JSON.parse(payload.toString('utf8'))
        if (type !== 'REQ') continue
        record.subscriptions.push(sub)
        perConnection(index, { sub, send, drop: () => socket.destroy() })
      }
    })
  })
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    connections,
    close: () => new Promise((resolveClose) => { for (const socket of sockets) socket.destroy(); server.close(resolveClose) }),
  }
}

test('relay reads retry an EOSE timeout or dropped socket on a fresh socket and subscription, discard the partial answer, and recover without a false absence or issue (local relay, real WebSocket client)', async () => {
  const { expected, apk, release: rel, app, sign } = await signedCopies()
  const stray = sign({ ...unsigned.apk, created_at: unsigned.apk.created_at + 60 })
  const filters = [{ kinds: [3063] }]
  const full = ({ sub, send }) => { for (const event of [app, rel, apk]) send(['EVENT', sub, event]); send(['EOSE', sub]) }
  for (const [name, firstAttempt] of [
    // The #857 shape: events arrive, EOSE never does.
    ['EOSE timeout', ({ sub, send }) => { send(['EVENT', sub, stray]); send(['EVENT', sub, apk]) }],
    ['dropped socket', ({ sub, send, drop }) => { send(['EVENT', sub, stray]); setTimeout(drop, 20) }],
  ]) {
    const relay = await localRelay((index, io) => (index === 0 ? firstAttempt(io) : full(io)))
    try {
      const started = Date.now()
      const result = await queryRelay({ url: relay.url, filters, timeoutMs: 300, retryDelayMs: 50 })
      assert.equal(relay.connections.length, 2, `${name}: exactly one retry on a new socket`)
      const [first, second] = relay.connections.map((c) => c.subscriptions)
      assert.equal(first.length, 1, name)
      assert.equal(second.length, 1, name)
      assert.notEqual(first[0], second[0], `${name}: the retry uses a fresh subscription id`)
      assert.deepEqual(result.events.map((e) => e.id), [app.id, rel.id, apk.id], `${name}: first-attempt partial events never leak into the retry`)
      assert.ok(Date.now() - started >= 50, `${name}: the fixed delay is applied before retrying`)
      // Fed to the real consumers: a complete match, skipped with CDN check, no failure evidence.
      const assessment = assessRelayState({ expected, observed: result.events, schnorr })
      assert.equal(assessment.outcome, 'complete-match', `${name}: a leaked stray APK would have been a conflict`)
      const decision = publicationAction({ assessment, publishable: true })
      assert.deepEqual(decision, { action: 'skip', reason: 'complete-match', verifyCdn: true })
      const evidence = recordResult({ job: 'assess', phases: { checkout: 'success', bind: 'success', apk: 'success', apksigner: 'success', prepare: 'success', reconcile: 'success', cdn: 'success' }, binding: { releaseId: 418222556, tag: 'v0.5.14-beta', sourceSha: SHA }, reconcile: { ...assessment, ...decision }, cdn: { status: 'success' } })
      assert.equal(evidence.status, 'success')
      assert.equal(evidence.publication, 'already-published')
      assert.deepEqual(collectFailures({ candidates: [{ releaseId: 418222556, tag: 'v0.5.14-beta', publishable: true }], assessments: [evidence], jobs: { enumerate: 'success', assess: 'success' } }), [], `${name}: no issue`)
    } finally {
      await relay.close()
    }
  }
})

test('relay read retries are bounded and fail closed: exhausted transport failures stay incomplete, never absent, and name the attempts', async () => {
  const { apk } = await signedCopies()
  const filters = [{ kinds: [3063] }]
  const relay = await localRelay((index, { sub, send }) => send(['EVENT', sub, apk]))
  try {
    const started = Date.now()
    const error = await queryRelay({ url: relay.url, filters, timeoutMs: 150, retryDelayMs: 30 }).then(() => null, (e) => e)
    const elapsed = Date.now() - started
    assert.ok(error instanceof RelayIncomplete, 'exhaustion is RelayIncomplete')
    assert.match(error.message, /did not send EOSE within 150 ms/)
    assert.match(error.message, /3 of 3 read-only attempts/)
    assert.equal(relay.connections.length, RELAY_READ_ATTEMPTS, 'no attempt beyond the fixed budget')
    assert.ok(elapsed < 3 * 150 + 2 * 30 + 1500, `bounded wall time (${elapsed} ms)`)
    // The CLI maps the rejection to `incomplete`, which fails and is never absence.
    assert.deepEqual(publicationAction({ assessment: { outcome: 'incomplete', detail: error.message }, publishable: true }), { action: 'fail', reason: 'incomplete', verifyCdn: false })
  } finally {
    await relay.close()
  }
  // Fixed production budget: 3 attempts, 5 s apart, each bounded by the 20 s EOSE timeout.
  assert.equal(RELAY_READ_ATTEMPTS, 3)
  assert.equal(RELAY_RETRY_DELAY_MS, 5000)
  assert.ok(RELAY_READ_ATTEMPTS * 20000 + (RELAY_READ_ATTEMPTS - 1) * RELAY_RETRY_DELAY_MS <= 70000)
})

test('relay protocol refusals, malformed frames, truncation, invalid events and conflicts are not retried or hidden', async () => {
  const { expected, apk, release: rel, app, sign } = await signedCopies()
  const filters = [{ kinds: [3063] }]
  for (const [name, script, pattern] of [
    ['CLOSED refusal', ({ sub, send }) => send(['CLOSED', sub, 'auth-required: sign in']), /closed the subscription: auth-required/],
    ['non-JSON frame', ({ send }) => send('not json'), /non-JSON frame/],
    ['non-array frame', ({ send }) => send({ EVENT: 1 }), /non-array frame/],
    ['truncated', ({ sub, send }) => { send(['EVENT', sub, apk]); send(['EOSE', sub]) }, /truncated/],
  ]) {
    const relay = await localRelay((index, io) => script(io))
    try {
      await assert.rejects(queryRelay({ url: relay.url, filters, limit: 1, timeoutMs: 300, retryDelayMs: 10 }), pattern, name)
      assert.equal(relay.connections.length, 1, `${name}: a single attempt, no retry`)
    } finally {
      await relay.close()
    }
  }
  // A complete answer is never retried; its security and semantic checks still decide.
  const tampered = { ...apk, content: 'tampered' }
  const duplicate = sign({ ...unsigned.apk, created_at: unsigned.apk.created_at + 60 })
  for (const [name, events, check] of [
    ['invalid signature', [app, rel, tampered], (result) => assert.throws(() => assessRelayState({ expected, observed: result.events, schnorr }), InvalidRelayEvent)],
    ['conflict', [app, rel, apk, duplicate], (result) => assert.equal(assessRelayState({ expected, observed: result.events, schnorr }).outcome, 'conflict')],
    ['absent', [], (result) => assert.equal(assessRelayState({ expected, observed: result.events, schnorr }).outcome, 'absent')],
  ]) {
    const relay = await localRelay((index, { sub, send }) => { for (const event of events) send(['EVENT', sub, event]); send(['EOSE', sub]) })
    try {
      check(await queryRelay({ url: relay.url, filters, timeoutMs: 300, retryDelayMs: 10 }))
      assert.equal(relay.connections.length, 1, `${name}: a complete answer is used once`)
    } finally {
      await relay.close()
    }
  }
  // The relay module never reaches signing, upload or publication code.
  const source = readFileSync(join(here, '..', 'lib', 'nostr.mjs'), 'utf8')
  assert.doesNotMatch(source, /from '\.\/(nip46|nip44|publish|upload-auth|zsp|bunker-key|signing-rehearsal)\.mjs'|child_process/)
  assert.doesNotMatch(source, /send\(JSON\.stringify\(\[\s*'(EVENT|AUTH)'/, 'only REQ frames are ever sent')
})

test('reconciliation outcomes: absent, complete-match, partial (never recovered), conflict, superseded, invalid signatures', async () => {
  const { expected, apk, release: rel, app, sign } = await signedCopies()
  assert.equal(assessRelayState({ expected, observed: [], schnorr }).outcome, 'absent')
  assert.equal(assessRelayState({ expected, observed: [app], schnorr }).outcome, 'absent', 'equal app metadata alone does not block a new version')
  const complete = assessRelayState({ expected, observed: [app, rel, apk], schnorr })
  assert.equal(complete.outcome, 'complete-match')
  assert.deepEqual(complete.present, { apk: apk.id, release: rel.id, app: app.id })
  // An accepted immutable APK event can never be reused by the official
  // publisher, so any partial state that contains one is refused, not regenerated.
  for (const [name, events] of [['apk only', [apk]], ['apk+release', [rel, apk]], ['apk+app', [apk, app]]]) {
    const partial = assessRelayState({ expected, observed: events, schnorr })
    assert.equal(partial.outcome, 'partial', name)
    assert.equal(partial.recoverable, false, name)
    assert.ok(partial.missing.length > 0, name)
    assert.equal(partial.present.apk, apk.id, `${name}: the accepted APK id is preserved and named`)
    for (const publishable of [true, false]) assert.deepEqual(publicationAction({ assessment: partial, publishable }), { action: 'fail', reason: 'partial-unrecoverable', verifyCdn: false }, `${name}: never regenerated`)
    for (const id of Object.values(partial.present).filter(Boolean)) assert.match(partial.detail, new RegExp(id), 'the exact present ids are named for manual recovery')
  }
  const otherHash = sign({ ...unsigned.apk, tags: unsigned.apk.tags.map((t) => (t[0] === 'x' ? ['x', 'e'.repeat(64)] : [...t])) })
  assert.equal(assessRelayState({ expected, observed: [otherHash], schnorr }).outcome, 'conflict')
  const duplicate = sign({ ...unsigned.apk, created_at: unsigned.apk.created_at + 60 })
  const dup = assessRelayState({ expected, observed: [app, rel, apk, duplicate], schnorr })
  assert.equal(dup.outcome, 'conflict', 'a second lane APK event for one version is interference, not history')
  assert.match(dup.detail, /exactly one/)
  const newer = sign({ ...unsigned.apk, tags: unsigned.apk.tags.map((t) => (t[0] === 'version_code' ? ['version_code', '21'] : t[0] === 'version' ? ['version', '0.5.7-beta'] : t[0] === 'x' ? ['x', 'f'.repeat(64)] : [...t])) })
  const superseded = assessRelayState({ expected, observed: [newer], schnorr })
  assert.equal(superseded.outcome, 'superseded')
  assert.equal(publicationAction({ assessment: superseded, publishable: true }).action, 'skip')
  assert.equal(assessRelayState({ expected, observed: [newer, app, rel, apk], schnorr }).outcome, 'complete-match', 'an already-complete historical set is not a downgrade incident')
  const foreign = { ...apk, pubkey: observed[0].pubkey }
  assert.throws(() => assessRelayState({ expected, observed: [foreign], schnorr }), InvalidRelayEvent, 'a foreign pubkey with our signature is corrupt, not ignorable')
  assert.throws(() => assessRelayState({ expected, observed: [{ ...apk, sig: 'a'.repeat(128) }], schnorr }), /invalid signature/)
})

test('partial recovery: a release left without its APK event is completed by one publisher run, and the recovered relay state reads back as an exact match', async () => {
  const { expected, apk, release: rel, app, sign } = await signedCopies()
  // The state a failed asset publish leaves behind: upstream publishes app,
  // release, then asset. The stranded release links an APK id the relay never
  // accepted.
  const strandedTags = unsigned.release.tags.map((t) => (t[0] === 'e' ? ['e', 'd'.repeat(64), t[2]] : [...t]))
  const stranded = sign({ ...unsigned.release, created_at: unsigned.release.created_at - 600, tags: strandedTags })
  for (const [name, events] of [['release only', [stranded]], ['release+app', [stranded, app]]]) {
    const partial = assessRelayState({ expected, observed: events, schnorr })
    assert.equal(partial.outcome, 'partial', name)
    assert.equal(partial.recoverable, true, name)
    assert.ok(partial.missing.includes('apk'), name)
    assert.equal(partial.present.apk, undefined, `${name}: no immutable APK event exists to preserve`)
    assert.deepEqual(publicationAction({ assessment: partial, publishable: true }), { action: 'publish', reason: 'partial-recovery', verifyCdn: false })
    assert.deepEqual(publicationAction({ assessment: partial, publishable: false }), { action: 'fail', reason: 'partial-not-newest', verifyCdn: false }, 'only the newest eligible release is ever published')
  }
  // After the run the relay holds the regenerated APK, and the regenerated
  // release has superseded the stranded one under its d tag: exact match, one
  // APK event, no duplicate.
  const recovered = assessRelayState({ expected, observed: [app, rel, apk], schnorr })
  assert.equal(recovered.outcome, 'complete-match')
  // A relay that kept both releases is reported truthfully rather than accepted.
  assert.equal(assessRelayState({ expected, observed: [app, rel, stranded, apk], schnorr }).outcome, 'conflict')
  // Guards: the stranded release must already equal the expected tuples, the
  // listing must equal the template, and recovery must not regress a newer version.
  const wrongNotes = sign({ ...unsigned.release, content: 'other notes', tags: strandedTags })
  assert.equal(assessRelayState({ expected, observed: [wrongNotes], schnorr }).outcome, 'conflict')
  const wrongHint = sign({ ...unsigned.release, tags: unsigned.release.tags.map((t) => (t[0] === 'e' ? ['e', 'd'.repeat(64), 'wss://other.example'] : [...t])) })
  assert.equal(assessRelayState({ expected, observed: [wrongHint], schnorr }).outcome, 'conflict')
  const twoLinks = sign({ ...unsigned.release, tags: [...strandedTags, ['e', 'c'.repeat(64), 'wss://relay.zapstore.dev']] })
  assert.equal(assessRelayState({ expected, observed: [twoLinks], schnorr }).outcome, 'conflict')
  const driftedApp = sign({ ...unsigned.app, content: 'Newer owner-published store description' })
  const drift = assessRelayState({ expected, observed: [stranded, driftedApp], schnorr })
  assert.equal(drift.outcome, 'app-drift')
  assert.equal(publicationAction({ assessment: drift, publishable: true }).action, 'fail', 'recovery never overwrites a differing listing')
  const newer = sign({ ...unsigned.apk, tags: unsigned.apk.tags.map((t) => (t[0] === 'version_code' ? ['version_code', '21'] : t[0] === 'version' ? ['version', '0.5.7-beta'] : t[0] === 'x' ? ['x', 'f'.repeat(64)] : [...t])) })
  const regress = assessRelayState({ expected, observed: [stranded, app, newer], schnorr })
  assert.equal(regress.outcome, 'partial')
  assert.equal(regress.recoverable, false)
  assert.equal(publicationAction({ assessment: regress, publishable: true }).action, 'fail')
  // A release whose link names a different APK event that does exist is a conflict, not a recovery.
  const otherApk = sign({ ...unsigned.apk, tags: unsigned.apk.tags.map((t) => (t[0] === 'version' ? ['version', '0.5.5-beta'] : t[0] === 'version_code' ? ['version_code', '19'] : [...t])) })
  const pointsElsewhere = sign({ ...unsigned.release, tags: unsigned.release.tags.map((t) => (t[0] === 'e' ? ['e', otherApk.id, t[2]] : [...t])) })
  assert.equal(assessRelayState({ expected, observed: [pointsElsewhere, otherApk], schnorr }).outcome, 'conflict')
})

test('publication is bounded to the newest eligible release and to an absent relay state', async () => {
  const { expected, apk, release: rel, app } = await signedCopies()
  const absent = assessRelayState({ expected, observed: [app], schnorr })
  assert.deepEqual(publicationAction({ assessment: absent, publishable: true }), { action: 'publish', reason: 'absent', verifyCdn: false })
  assert.deepEqual(publicationAction({ assessment: absent, publishable: false }), { action: 'skip', reason: 'not-newest-eligible', verifyCdn: false })
  assert.deepEqual(publicationAction({ assessment: absent, publishable: 'true' }).action, 'publish')
  const complete = assessRelayState({ expected, observed: [app, rel, apk], schnorr })
  assert.deepEqual(publicationAction({ assessment: complete, publishable: true }), { action: 'skip', reason: 'complete-match', verifyCdn: true })
})

test('absent path never overwrites app metadata that differs from the template; the difference is named tuple by tuple', async () => {
  const { expected, apk, release: rel, sign } = await signedCopies()
  const newerListing = sign({ ...unsigned.app, created_at: unsigned.app.created_at + 3600, content: 'Newer owner-published store description' })
  const drift = assessRelayState({ expected, observed: [newerListing], schnorr })
  assert.equal(drift.outcome, 'app-drift')
  assert.match(drift.detail, /app\.content/)
  assert.equal(publicationAction({ assessment: drift, publishable: true }).action, 'fail')
  assert.equal(publicationAction({ assessment: drift, publishable: false }).action, 'skip')
  const community = sign({ ...unsigned.app, tags: unsigned.app.tags.map((t) => (t[0] === 'h' ? ['h', 'f'.repeat(64)] : [...t])) })
  const communityDrift = assessRelayState({ expected, observed: [community], schnorr })
  assert.equal(communityDrift.outcome, 'app-drift')
  assert.match(communityDrift.detail, /app\.tags\[\d+\] expected \["h"/)
  const withRelease = assessRelayState({ expected, observed: [community, rel, apk], schnorr })
  assert.equal(withRelease.outcome, 'app-drift', 'release and APK match but the listing differs')
  assert.equal(publicationAction({ assessment: withRelease, publishable: true }).action, 'fail')
})

test('exact comparison covers content, every tag tuple, ordering and the release e-link tuple', async () => {
  const { apk, release: rel, sign } = await signedCopies()
  assert.deepEqual(compareApk(unsigned.apk, { ...unsigned.apk }), [])
  assert.deepEqual(compareApk(unsigned.apk, { ...unsigned.apk, content: 'unexpected content' }), ['apk.content'])
  assert.match(compareApk(unsigned.apk, { ...unsigned.apk, tags: [...unsigned.apk.tags, ['min_allowed_version_code', '999']] })[0], /apk\.tags\[\d+\] extra \["min_allowed_version_code","999"\]/)
  assert.match(compareApk(unsigned.apk, { ...unsigned.apk, tags: unsigned.apk.tags.slice(0, -1) })[0], /missing \["apk_certificate_hash"/)
  assert.match(compareApk(unsigned.apk, { ...unsigned.apk, tags: [...unsigned.apk.tags].reverse() })[0], /expected .* observed/)
  assert.match(compareApk(unsigned.apk, { ...unsigned.apk, tags: unsigned.apk.tags.map((t) => (t[0] === 'commit' ? ['commit', 'a'.repeat(40)] : t)) })[0], /"commit"/)
  assert.deepEqual(compareRelease(unsigned.release, { ...unsigned.release, tags: unsigned.release.tags.map((t) => (t[0] === 'e' ? ['e', apk.id, 'wss://relay.zapstore.dev'] : t)) }, apk.id), [])
  assert.match(compareRelease(unsigned.release, { ...unsigned.release, tags: unsigned.release.tags.map((t) => (t[0] === 'e' ? ['e', apk.id, 'wss://different.example'] : t)) }, apk.id)[0], /relay\.zapstore\.dev.*different\.example/)
  assert.match(compareRelease(unsigned.release, { ...unsigned.release, tags: unsigned.release.tags.map((t) => (t[0] === 'e' ? ['e', apk.id, 'wss://relay.zapstore.dev', 'unexpected'] : t)) }, apk.id)[0], /unexpected/)
  assert.deepEqual(compareApp(unsigned.app, { ...unsigned.app, created_at: 1, id: 'x', sig: 'y' }), [], 'id, sig and created_at are the only permitted differences')
  assert.match(compareApp(unsigned.app, { ...unsigned.app, tags: unsigned.app.tags.map((t) => (t[0] === 'image' ? ['image', 'https://cdn.zapstore.dev/' + '0'.repeat(64)] : t)) })[0], /"image"/)
  const { expected } = await signedCopies()
  const extraE = sign({ ...unsigned.release, tags: [...rel.tags, ['e', 'f'.repeat(64)]] })
  const extraEState = assessRelayState({ expected, observed: [extraE, apk], schnorr })
  assert.equal(extraEState.outcome, 'conflict')
  assert.match(extraEState.detail, /e-links/)
  const extraUrl = sign({ ...unsigned.apk, tags: [...unsigned.apk.tags.map((t) => [...t]), ['url', 'https://cdn.zapstore.dev/' + 'e'.repeat(64)]] })
  const extraUrlState = assessRelayState({ expected, observed: [extraUrl], schnorr })
  assert.equal(extraUrlState.outcome, 'conflict')
  assert.match(extraUrlState.detail, /extra \["url"/)
})

// The pinned publisher collects native architectures in a Go map, so two runs
// over one APK emit the four platform `f` tags in different orders. Rotating
// them among their own positions covers every order a run can produce for a
// given starting point; the mutations below must still be differences.
const ROTATIONS = [0, 1, 2, 3]
function rotateF(tags, k) {
  const platforms = tags.filter((t) => t[0] === 'f')
  let next = 0
  return tags.map((t) => (t[0] === 'f' ? [...platforms[(next++ + k) % platforms.length]] : [...t]))
}
const F_MUTATIONS = {
  replaced: (tags) => tags.map((t) => (t[0] === 'f' && t[1] === 'android-x86' ? ['f', 'android-riscv64'] : t)),
  removed: (tags) => tags.filter((t) => !(t[0] === 'f' && t[1] === 'android-x86')),
  added: (tags) => { const last = tags.findLastIndex((t) => t[0] === 'f'); return [...tags.slice(0, last + 1), ['f', 'android-riscv64'], ...tags.slice(last + 1)] },
  duplicated: (tags) => { const last = tags.findLastIndex((t) => t[0] === 'f'); return [...tags.slice(0, last + 1), [...tags[last]], ...tags.slice(last + 1)] },
  // One `f` tuple leaves the block: after `license` on the app, at the end otherwise.
  relocated: (tags) => {
    const first = tags.findIndex((t) => t[0] === 'f')
    const rest = tags.filter((_, i) => i !== first)
    const license = rest.findIndex((t) => t[0] === 'license')
    const at = license >= 0 ? license + 1 : rest.length
    return [...rest.slice(0, at), tags[first], ...rest.slice(at)]
  },
}

test('platform f tag order is not significant; which f values exist, how many, and where the block sits still are', () => {
  const apkId = 'a'.repeat(64)
  const linked = unsigned.release.tags.map((t) => (t[0] === 'e' ? ['e', apkId, t[2]] : [...t]))
  for (const event of [unsigned.app, unsigned.release, unsigned.apk]) assert.equal(event.tags.filter((t) => t[0] === 'f').length, 4, `kind ${event.kind} carries four platforms`)
  for (const k of ROTATIONS) {
    assert.deepEqual(compareApp(unsigned.app, { ...unsigned.app, tags: rotateF(unsigned.app.tags, k) }), [], `app rotation ${k}`)
    assert.deepEqual(compareApp({ ...unsigned.app, tags: rotateF(unsigned.app.tags, k) }, unsigned.app), [], `app rotation ${k}, expected side`)
    assert.deepEqual(compareRelease(unsigned.release, { ...unsigned.release, tags: rotateF(linked, k) }, apkId), [], `release rotation ${k}`)
    assert.deepEqual(compareApk(unsigned.apk, { ...unsigned.apk, tags: rotateF(unsigned.apk.tags, k) }), [], `apk rotation ${k}`)
    const canonical = canonicalTags(rotateF(unsigned.app.tags, k))
    assert.deepEqual(canonical.map((t) => t[0]), unsigned.app.tags.map((t) => t[0]), 'positions are kept')
    assert.deepEqual(canonical.filter((t) => t[0] !== 'f'), unsigned.app.tags.filter((t) => t[0] !== 'f'), 'every other tuple is untouched')
    for (const [name, mutate] of Object.entries(F_MUTATIONS)) {
      assert.notDeepEqual(compareApp(unsigned.app, { ...unsigned.app, tags: mutate(rotateF(unsigned.app.tags, k)) }), [], `app ${name}, rotation ${k}`)
      assert.notDeepEqual(compareRelease(unsigned.release, { ...unsigned.release, tags: mutate(rotateF(linked, k)) }, apkId), [], `release ${name}, rotation ${k}`)
      assert.notDeepEqual(compareApk(unsigned.apk, { ...unsigned.apk, tags: mutate(rotateF(unsigned.apk.tags, k)) }), [], `apk ${name}, rotation ${k}`)
    }
  }
  assert.match(compareApk(unsigned.apk, { ...unsigned.apk, tags: F_MUTATIONS.replaced(unsigned.apk.tags) }).join('; '), /android-riscv64/)
})

test('relay state: a set signed with another f order is complete; a differing f value is drift or conflict', async () => {
  const rotate = (kinds, k) => (event, kind) => (kinds.includes(kind) ? { ...event, tags: rotateF(event.tags, k) } : event)
  for (const k of ROTATIONS) {
    const all = await signedCopies(rotate(['app', 'release', 'apk'], k))
    const complete = assessRelayState({ expected: all.expected, observed: [all.app, all.release, all.apk], schnorr })
    assert.equal(complete.outcome, 'complete-match', `rotation ${k}: ${complete.detail}`)
    assert.deepEqual(publicationAction({ assessment: complete, publishable: true }), { action: 'skip', reason: 'complete-match', verifyCdn: true })
    assert.ok(requireReadbackComplete(complete), 'post-publication read-back accepts the publisher order')
    const appOnly = await signedCopies(rotate(['app'], k))
    const absent = assessRelayState({ expected: appOnly.expected, observed: [appOnly.app], schnorr })
    assert.equal(absent.outcome, 'absent', `app-only rotation ${k}: ${absent.detail}`)
    assert.deepEqual(publicationAction({ assessment: absent, publishable: true }), { action: 'publish', reason: 'absent', verifyCdn: false })
  }
  for (const [name, mutate] of Object.entries(F_MUTATIONS)) {
    const change = (kind) => (event, eventKind) => (eventKind === kind ? { ...event, tags: mutate(rotateF(event.tags, 1)) } : event)
    const app = await signedCopies(change('app'))
    assert.equal(assessRelayState({ expected: app.expected, observed: [app.app], schnorr }).outcome, 'app-drift', `app ${name}`)
    assert.equal(assessRelayState({ expected: app.expected, observed: [app.app, app.release, app.apk], schnorr }).outcome, 'app-drift', `app ${name} with release and APK`)
    for (const kind of ['release', 'apk']) {
      const lane = await signedCopies(change(kind))
      const state = assessRelayState({ expected: lane.expected, observed: [lane.app, lane.release, lane.apk], schnorr })
      assert.equal(state.outcome, 'conflict', `${kind} ${name}: ${state.detail}`)
      assert.equal(publicationAction({ assessment: state, publishable: true }).action, 'fail')
    }
  }
})

test('recorded relay history: the newest candidate is absent and published whatever f order the publisher emits', () => {
  for (const k of ROTATIONS) {
    const expected = { app: { ...unsigned.app, tags: rotateF(unsigned.app.tags, k) }, release: { ...unsigned.release, tags: rotateF(unsigned.release.tags, k) }, apk: { ...unsigned.apk, tags: rotateF(unsigned.apk.tags, k) } }
    const state = assessRelayState({ expected, observed, schnorr })
    assert.equal(state.outcome, 'absent', `rotation ${k}: ${state.detail}`)
    assert.equal(publicationAction({ assessment: state, publishable: true }).action, 'publish')
    for (const [name, mutate] of Object.entries(F_MUTATIONS)) {
      const drifted = assessRelayState({ expected: { ...expected, app: { ...expected.app, tags: mutate(expected.app.tags) } }, observed, schnorr })
      assert.equal(drifted.outcome, 'app-drift', `rotation ${k}, ${name}`)
    }
  }
})

// The recorded relay history was published by hand before this lane existed:
// no commit tags, and several versions with duplicate same-hash APK events.
function historicalExpected(version) {
  const apk = observed.find((e) => e.kind === 3063 && e.tags.some((t) => t[0] === 'version' && t[1] === version))
  const rel = observed.find((e) => e.kind === 30063 && e.tags.some((t) => t[0] === 'version' && t[1] === version))
  // The lane's expected APK always carries exactly the CDN url (unsigned offline
  // zsp output from a local file) plus the commit tag; hand publications from a
  // GitHub source additionally carried the original download url.
  const laneTags = apk.tags.filter((t) => t[0] !== 'url' || t[1].startsWith('https://cdn.zapstore.dev/'))
  return { app: unsigned.app, release: rel, apk: { ...apk, tags: [...laneTags, ['commit', '0'.repeat(40)]] } }
}

test('historical relay state (no commit tags, duplicate APK events) is legacy-complete: verified, skipped, never rewritten, never an incident', () => {
  const state54 = assessRelayState({ expected: historicalExpected('0.5.4-beta'), observed, schnorr })
  assert.equal(state54.outcome, 'legacy-complete')
  assert.equal(state54.duplicateApks, 0)
  assert.equal(state54.present.apk, '50abb429c1488ab32350243fbc2fa4231ac0d3533485df622aaf12fd867bdc0f')
  assert.deepEqual(publicationAction({ assessment: state54, publishable: false }), { action: 'skip', reason: 'legacy-complete', verifyCdn: true })
  const state50 = assessRelayState({ expected: historicalExpected('0.5.0-beta'), observed, schnorr })
  assert.equal(state50.outcome, 'legacy-complete')
  assert.equal(state50.duplicateApks, 1, 'two same-hash APK events from earlier manual publications are tolerated')
  assert.equal(state50.present.apk, '23ccc69f5815a25a179f05de4fc263808e574684fca2b83bfc985ed6aca4b955', 'the e-linked event is the canonical one')
  const state20 = assessRelayState({ expected: historicalExpected('0.2.0-beta'), observed, schnorr })
  assert.equal(state20.outcome, 'legacy-complete', 'an extra legacy a tag on the release is tolerated in legacy mode')
  assert.equal(state20.duplicateApks, 2)
  const tamperedHash = historicalExpected('0.5.4-beta')
  tamperedHash.apk = { ...tamperedHash.apk, tags: tamperedHash.apk.tags.map((t) => (t[0] === 'size' ? ['size', '1'] : t)) }
  assert.equal(assessRelayState({ expected: tamperedHash, observed, schnorr }).outcome, 'conflict', 'legacy identity still has to match')
  const current = assessRelayState({ expected: unsigned, observed, schnorr })
  assert.equal(current.outcome, 'absent', 'the recorded app metadata equals the trusted template, so 0.5.6-beta is absent, not drifted')
  assert.equal(current.newestVersionCode, 18)
  assert.equal(publicationAction({ assessment: current, publishable: true }).action, 'publish')
  const olderMissing = { ...unsigned, apk: { ...unsigned.apk, tags: unsigned.apk.tags.map((t) => (t[0] === 'version' ? ['version', '0.5.1-beta'] : t[0] === 'version_code' ? ['version_code', '15'] : t)) }, release: { ...unsigned.release, tags: unsigned.release.tags.map((t) => (t[0] === 'd' ? ['d', 'io.silentsuite.android@0.5.1-beta'] : t[0] === 'version' ? ['version', '0.5.1-beta'] : t)) } }
  const superseded = assessRelayState({ expected: olderMissing, observed, schnorr })
  assert.equal(superseded.outcome, 'superseded', 'a never-published older version is skipped, not backfilled')
  assert.equal(publicationAction({ assessment: superseded, publishable: false }).action, 'skip')
})

// historicalExpected reuses the relay's own release, so it cannot see the
// channel: the lane always writes `c` = main (zspArgs --channel main), while
// 0.5.0-beta and 0.5.3-beta were published by hand on channel beta.
function laneExpected(version, channel = 'main') {
  const set = historicalExpected(version)
  return { ...set, release: { ...set.release, tags: set.release.tags.map((t) => (t[0] === 'c' ? ['c', channel] : t)) } }
}

test('pre-lane beta-channel releases are legacy-complete against the lane main-channel candidate, and nowhere else', () => {
  for (const [version, apkId] of [['0.5.3-beta', 'e569ce28e3f8647fa98e665185a96b267cf933370dc3481f4d40b2f5c9fb01db'], ['0.5.0-beta', '23ccc69f5815a25a179f05de4fc263808e574684fca2b83bfc985ed6aca4b955']]) {
    const state = assessRelayState({ expected: laneExpected(version), observed, schnorr })
    assert.equal(state.outcome, 'legacy-complete', `${version}: ${state.detail}`)
    assert.equal(state.channel, 'beta')
    assert.equal(state.present.apk, apkId)
    for (const publishable of [true, false]) assert.deepEqual(publicationAction({ assessment: state, publishable }), { action: 'skip', reason: 'legacy-complete', verifyCdn: true }, 'never an overwrite candidate, newest or not')
  }
  assert.equal(assessRelayState({ expected: laneExpected('0.5.4-beta'), observed, schnorr }).outcome, 'legacy-complete', 'a main-channel pre-lane release still matches')
  for (const channel of ['beta', 'nightly', 'dev']) {
    const state = assessRelayState({ expected: laneExpected('0.5.4-beta', channel), observed, schnorr })
    assert.equal(state.outcome, 'conflict', `relay main vs expected ${channel}`)
    assert.match(state.detail, /pre-lane release identity differs: release\.c/)
  }
  for (const channel of ['nightly', 'dev', 'beta ']) {
    const state = assessRelayState({ expected: laneExpected('0.5.3-beta', channel), observed, schnorr })
    assert.equal(state.outcome, 'conflict', `relay beta vs expected ${JSON.stringify(channel)}`)
  }
  const tampered = laneExpected('0.5.3-beta')
  tampered.apk = { ...tampered.apk, tags: tampered.apk.tags.map((t) => (t[0] === 'size' ? ['size', '1'] : t)) }
  assert.equal(assessRelayState({ expected: tampered, observed, schnorr }).outcome, 'conflict', 'the channel exception does not relax APK identity')
  const orphaned = observed.filter((e) => e.id !== 'e569ce28e3f8647fa98e665185a96b267cf933370dc3481f4d40b2f5c9fb01db')
  const orphan = assessRelayState({ expected: laneExpected('0.5.3-beta'), observed: orphaned, schnorr })
  assert.equal(orphan.outcome, 'conflict', 'a beta-channel release without its APK is never a recovery candidate')
  assert.match(orphan.detail, /release\.tags\[\d+\] expected \["c","main"\] observed \["c","beta"\]/)
  const rel53 = observed.find((e) => e.id.startsWith('cf7cf99a650e'))
  assert.ok(compareRelease(laneExpected('0.5.3-beta').release, rel53, 'e569ce28e3f8647fa98e665185a96b267cf933370dc3481f4d40b2f5c9fb01db').some((d) => d.includes('"c"')), 'lane-path exact comparison still rejects a channel difference')
  assert.equal(legacyChannelAccepted('main', 'beta', '0.5.3-beta'), true)
  for (const [e, o, v] of [['main', 'beta', '0.5.3'], ['main', 'beta', '0.5.3-beta.1'], ['main', 'beta', '0.5.18-beta.2'], ['main', 'nightly', '0.5.3-beta'], ['beta', 'main', '0.5.3-beta'], ['main', 'Beta', '0.5.3-beta'], ['main', undefined, '0.5.3-beta']]) {
    assert.equal(legacyChannelAccepted(e, o, v), false, `${e}/${o}/${v}`)
  }
})

test('signed end to end: the channel exception needs a commit-less APK and exactly one beta c tag, and only ever skips', async () => {
  const preLane = (channels) => (e, kind) => {
    if (kind === 'apk') return { ...e, tags: e.tags.filter((t) => t[0] !== 'commit') }
    if (kind === 'release') return { ...e, tags: e.tags.flatMap((t) => (t[0] === 'c' ? channels.map((c) => ['c', c]) : [t])) }
    return e
  }
  const beta = await signedCopies(preLane(['beta']))
  assert.equal(tagValues(beta.apk, 'commit').length, 0)
  const state = assessRelayState({ expected: beta.expected, observed: [beta.app, beta.release, beta.apk], schnorr })
  assert.equal(state.outcome, 'legacy-complete', state.detail)
  assert.equal(state.channel, 'beta')
  for (const publishable of [true, false]) assert.deepEqual(publicationAction({ assessment: state, publishable }), { action: 'skip', reason: 'legacy-complete', verifyCdn: true })
  for (const channels of [[], ['beta', 'beta'], ['main', 'beta']]) {
    const s = await signedCopies(preLane(channels))
    const out = assessRelayState({ expected: s.expected, observed: [s.app, s.release, s.apk], schnorr })
    assert.equal(out.outcome, 'conflict', `c tags ${JSON.stringify(channels)}`)
    assert.match(out.detail, /release\.c\.cardinality/)
  }
  const lane = await signedCopies((e, kind) => (kind === 'release' ? { ...e, tags: e.tags.map((t) => (t[0] === 'c' ? ['c', 'beta'] : t)) } : e))
  assert.equal(tagValues(lane.apk, 'commit').length, 1)
  const laneState = assessRelayState({ expected: lane.expected, observed: [lane.app, lane.release, lane.apk], schnorr })
  assert.equal(laneState.outcome, 'conflict', 'a lane-owned (commit-tagged) set on channel beta is not legacy')
  assert.match(laneState.detail, /published release differs.*\["c","beta"\]/)
})

test('CDN read-back fetches every referenced blob and compares hashes', async () => {
  const { createHash } = await import('node:crypto')
  const blobs = new Map()
  const put = (bytes) => { const h = createHash('sha256').update(bytes).digest('hex'); blobs.set(`https://cdn.zapstore.dev/${h}`, bytes); return h }
  const apkBytes = Buffer.from('apk'); const iconBytes = Buffer.from('icon'); const shot = Buffer.from('shot')
  const app = { tags: [['icon', `https://cdn.zapstore.dev/${put(iconBytes)}`], ['image', `https://cdn.zapstore.dev/${put(shot)}`]] }
  const apk = { tags: [['x', put(apkBytes)], ['url', `https://cdn.zapstore.dev/${createHash('sha256').update(apkBytes).digest('hex')}`]] }
  const fetchImpl = async (url) => (blobs.has(url) ? { status: 200, arrayBuffer: async () => blobs.get(url) } : { status: 404 })
  const results = await verifyReferencedBlobs({ app, apk, fetchImpl })
  assert.equal(results.length, 3)
  const corrupt = async (url) => ({ status: 200, arrayBuffer: async () => Buffer.from('wrong') })
  await assert.rejects(verifyReferencedBlobs({ app, apk, fetchImpl: corrupt }), /hash to/)
  await assert.rejects(verifyReferencedBlobs({ app, apk: { tags: [['x', 'a'.repeat(64)], ['url', 'https://example.com/x']] }, fetchImpl }), /not a Zapstore CDN URL/)
})

test('bunker client key is written 0600 under the zsp path, refuses bad input, and is destroyed on cleanup', () => {
  const xdg = mkdtempSync(join(tmpdir(), 'zapstore-xdg-'))
  const target = 'c'.repeat(64)
  const bunkerUrl = `bunker://${target}?relay=wss%3A%2F%2Frelay.example&secret=s3`
  assert.throws(() => materializeClientKey({ xdgConfigHome: xdg, bunkerUrl, clientKey: 'short' }), /64-hex/)
  assert.throws(() => materializeClientKey({ xdgConfigHome: xdg, bunkerUrl: `nsec://${target}`, clientKey: 'a'.repeat(64) }), /bunker:\/\/ scheme/)
  const key = materializeClientKey({ xdgConfigHome: xdg, bunkerUrl, clientKey: 'a'.repeat(64) })
  assert.equal(key.path, join(xdg, 'zsp', 'bunker-keys', `${target}.key`))
  assert.equal(statSync(key.path).mode & 0o777, 0o600)
  assert.equal(readFileSync(key.path, 'utf8'), 'a'.repeat(64) + '\n')
  assert.throws(() => materializeClientKey({ xdgConfigHome: xdg, bunkerUrl, clientKey: 'b'.repeat(64) }), /already exists/)
  key.cleanup()
  assert.equal(existsSync(key.path), false)
})

test('redaction removes bunker URLs, connection requests, nsec and secrets from any text', () => {
  const raw = `Bunker connection request: nostrconnect://abc?relay=wss://r&secret=zzz\nSIGN_WITH=bunker://${'a'.repeat(64)}?relay=wss://relay.example&secret=topsecret failed nsec1qqqq`
  const out = redact(raw)
  assert.doesNotMatch(out, /topsecret|zzz|nsec1qqqq|nostrconnect:\/\/abc/)
  assert.match(out, /SIGN_WITH=\[redacted\]/)
  assert.equal(redact(`failed to connect to bunker://${'a'.repeat(64)}?relay=wss://relay.example&secret=topsecret`), 'failed to connect to bunker://[redacted]')
  assert.equal(redact('event 3007b514 ok'), 'event 3007b514 ok')
})

test('failure issue is structured, quotes untrusted text safely, names the re-run retry, dedupes, and is read back', async () => {
  assert.equal(publicationClaim({ publishAttempted: true, signExit: 1, readbackOutcome: 'incomplete' }), 'unknown')
  const issue = buildIssue({ releaseId: '383603104', tag: 'v0.5.6-beta', sourceSha: SHA, runUrl: 'https://github.com/silentsuite-io/silentsuite/actions/runs/1/attempts/2', phase: 'sign', outcome: 'partial', detail: 'x ``` @owner bunker://' + 'a'.repeat(64) + '?secret=s', publication: 'unknown' })
  assert.equal(issue.title, 'Zapstore publication failed: v0.5.6-beta (release 383603104)')
  assert.doesNotMatch(issue.body, /secret=s\b/)
  assert.doesNotMatch(issue.body, /\n```\n@owner/)
  assert.match(issue.body, /GitHub release id 383603104/)
  assert.match(issue.body, /source commit 3111352dbccfaaeee3b83ad325906e591343cfa3/)
  assert.match(issue.body, /Do not assume nothing was published/)
  assert.match(issue.body, /Re-run failed jobs/)
  assert.doesNotMatch(issue.body, /PATCH|tag_name|client_payload|workflow_dispatch retry/)
  const hostile = buildIssue({ releaseId: 'x', tag: 'v1.0.0; rm -rf', runUrl: 'https://evil', phase: '<script>', outcome: 'ok', detail: '' })
  assert.match(hostile.body, /\[tag failed validation\]/)
  assert.match(hostile.body, /\[run url failed validation\]/)
  assert.doesNotMatch(hostile.body, /<script>/)
  const betaN = buildIssue({ releaseId: '400000000', tag: 'v0.5.18-beta.2', sourceSha: SHA, runUrl: 'https://github.com/silentsuite-io/silentsuite/actions/runs/1/attempts/1', phase: 'sign', outcome: 'failure', detail: '' })
  assert.match(betaN.title, /v0\.5\.18-beta\.2/)
  assert.doesNotMatch(betaN.body, /\[tag failed validation\]/)
  const stored = {}
  const fetchImpl = async (url, init) => {
    if (!init?.method || init.method === 'GET') {
      if (url.includes('/issues?')) return { status: 200, json: async () => [] }
      return { status: 200, json: async () => ({ ...stored.issue, html_url: 'https://github.com/silentsuite-io/silentsuite/issues/7' }) }
    }
    if (init.method === 'POST') { stored.issue = JSON.parse(init.body); return { status: 201, json: async () => ({ number: 7 }) } }
    return { status: 200, json: async () => ({ ...stored.issue, html_url: 'https://github.com/silentsuite-io/silentsuite/issues/7' }) }
  }
  const created = await createIssueWithReadback({ fetchImpl, token: 't', issue })
  assert.equal(created.number, 7)
  assert.equal(created.deduped, false)
  const open = [{ title: issue.title, number: 9, html_url: 'https://github.com/silentsuite-io/silentsuite/issues/9' }]
  const dedupeFetch = async (url, init) => {
    if (!init?.method || init.method === 'GET') return { status: 200, json: async () => open }
    throw new Error('must not POST when an open issue exists')
  }
  const reused = await createIssueWithReadback({ fetchImpl: dedupeFetch, token: 't', issue })
  assert.equal(reused.number, 9)
  assert.equal(reused.deduped, true)
  const drift = async (url, init) => {
    if (!init?.method || init.method === 'GET') {
      if (url.includes('/issues?')) return { status: 200, json: async () => [] }
      return { status: 200, json: async () => ({ title: 'other', body: 'other' }) }
    }
    return { status: 201, json: async () => ({ number: 8 }) }
  }
  await assert.rejects(createIssueWithReadback({ fetchImpl: drift, token: 't', issue }), /different content/)
})

test('an exhausted pre-sign read-only relay check is reported as incomplete verification, not a publication failure, with a deterministic per-release title', () => {
  const base = { releaseId: '418222556', tag: 'v0.5.14-beta', sourceSha: 'a91fcdb7e99bf00a1f2305f08d94e8d76c631ce5', runUrl: 'https://github.com/silentsuite-io/silentsuite/actions/runs/39902659420/attempts/1', phase: 'reconcile', outcome: 'incomplete', reason: 'incomplete', publication: 'not-attempted', detail: 'relay wss://relay.zapstore.dev did not send EOSE within 20000 ms (3 of 3 read-only attempts)' }
  const issue = buildIssue(base)
  assert.equal(issue.title, 'Zapstore relay verification incomplete: v0.5.14-beta (release 418222556)')
  assert.match(issue.body, /^## Zapstore relay verification did not complete\n/)
  assert.doesNotMatch(issue.body, /publication did not complete|publication failed/i)
  assert.match(issue.body, /No signer\/upload attempt ran for this candidate/)
  assert.match(issue.body, /not evidence that the release is absent or unpublished/)
  assert.match(issue.body, /- Outcome: incomplete/)
  assert.match(issue.body, /- Publication claim: not-attempted/)
  assert.match(issue.body, /### Exact retry/)
  assert.match(issue.body, /GitHub release id 418222556/)
  assert.equal(buildIssue(base).title, issue.title, 'repeated failures of the same release share one title and dedupe')
  assert.notEqual(buildIssue({ ...base, releaseId: '407577541', tag: 'v0.5.13-beta' }).title, issue.title, 'the title stays exact per release')
  // After any signer/upload attempt an incomplete read-back is a publication failure with unknown state.
  for (const publication of ['unknown', 'partial', undefined]) {
    const readback = buildIssue({ ...base, phase: 'readback', publication })
    assert.equal(readback.title, 'Zapstore publication failed: v0.5.14-beta (release 418222556)', String(publication))
    assert.match(readback.body, /^## Zapstore publication did not complete/, String(publication))
  }
  // Other refusals and failures keep the publication title.
  for (const [outcome, reason] of [['conflict', 'conflict'], ['app-drift', 'app-drift'], ['partial', 'partial-unrecoverable'], ['evidence-missing', undefined]]) {
    assert.match(buildIssue({ ...base, outcome, reason }).title, /^Zapstore publication failed: v0\.5\.14-beta \(release 418222556\)$/, outcome)
  }
  assert.equal(buildIssue({ ...base, releaseId: 'x', tag: 'bad tag' }).title, 'Zapstore lane failed: reconcile', 'lane-level titles are unchanged')
})

test('a pre-sign incomplete that was never retried (refusal, malformed, truncated, invalid event) makes no retry claim', () => {
  const base = { releaseId: '418222556', tag: 'v0.5.14-beta', sourceSha: 'a91fcdb7e99bf00a1f2305f08d94e8d76c631ce5', runUrl: 'https://github.com/silentsuite-io/silentsuite/actions/runs/39902659420/attempts/1', phase: 'reconcile', outcome: 'incomplete', reason: 'incomplete', publication: 'not-attempted' }
  for (const detail of [
    'relay closed the subscription: auth-required: sign in',
    'relay sent a non-JSON frame',
    'relay returned 500 events, reaching the limit; result may be truncated',
    `event ${'a'.repeat(64)} carries an invalid signature`,
  ]) {
    const issue = buildIssue({ ...base, detail })
    assert.equal(issue.title, 'Zapstore relay verification incomplete: v0.5.14-beta (release 418222556)', detail)
    assert.doesNotMatch(issue.body, /bounded retries|after (its|the) .*retr/i, `${detail}: no false retry claim`)
    assert.match(issue.body, /not evidence that the release is absent or unpublished/, detail)
    assert.ok(issue.body.includes(detail), `${detail}: the real error is preserved`)
  }
})

test('issues for states a re-run cannot fix say stop, preserve the event ids, and never advise a re-run or a hand-run publisher as the remedy', () => {
  const apkId = 'a'.repeat(64)
  const base = { releaseId: '383603104', tag: 'v0.5.6-beta', sourceSha: SHA, runUrl: 'https://github.com/silentsuite-io/silentsuite/actions/runs/1/attempts/1', phase: 'reconcile', outcome: 'partial', publication: 'not-attempted', detail: `present: apk ${apkId}; missing: release; the accepted APK event cannot be reused by the official publisher` }
  const stop = buildIssue({ ...base, reason: 'partial-unrecoverable' })
  assert.match(stop.body, /- Decision: partial-unrecoverable/)
  assert.match(stop.body, new RegExp(apkId), 'the preserved immutable event id is in the issue')
  assert.match(stop.body, /### Manual handling required \(do not re-run as a fix\)/)
  assert.match(stop.body, /STOP: outcome partial-unrecoverable is not fixed by a re-run/)
  assert.match(stop.body, /Do not run the publisher by hand and do not use --overwrite-release/)
  assert.match(stop.body, /Collect evidence/)
  assert.match(stop.body, /section 5\.3/)
  assert.match(stop.body, /accepted limitation/)
  assert.doesNotMatch(stop.body, /### Exact retry|choose "Re-run failed jobs"|wait for the next schedule/)
  assert.doesNotMatch(stop.body, /recover(ed|y) automatically|will be recovered/i, 'no false automatic-recovery claim')
  for (const reason of ['conflict', 'app-drift']) assert.match(buildIssue({ ...base, outcome: reason, reason }).body, /STOP: outcome/, reason)
  // Transient and recoverable failures keep the exact-retry guidance.
  for (const reason of ['incomplete', 'partial-not-newest', undefined, 'partial-unrecoverable; rm -rf']) {
    const retry = buildIssue({ ...base, outcome: 'incomplete', reason })
    assert.match(retry.body, /### Exact retry/, String(reason))
    assert.match(retry.body, /open the failed run .*next three-hour fallback/)
    assert.doesNotMatch(retry.body, /STOP: outcome/, String(reason))
  }
  assert.match(buildIssue({ ...base, reason: '<script>' }).body, /- Decision: script/, 'the decision text is sanitised')
  // The procedure the issue points at exists and does not instruct duplication.
  const runbook = readFileSync(join(root, 'runbooks', 'zapstore-automation.md'), 'utf8')
  const section = runbook.slice(runbook.indexOf('### 5.3 '), runbook.indexOf('## 6. '))
  assert.match(section, /\*\*Stop\.\*\*/)
  assert.match(section, /Do not run `zsp` by hand for this version, with or\s+without `--overwrite-release`/)
  assert.match(section, /Collect evidence/)
  assert.match(section, /will not sign events itself/)
  assert.doesNotMatch(runbook, /publishes the missing replaceable release event by hand/)
  assert.match(runbook, /Accepted first-version scope/, 'the accepted reduced scope is recorded')
  assert.match(runbook, /no\s+on-demand trigger for an arbitrary exact release id/)
  assert.match(runbook, /replay has not been demonstrated on a\s+live run/, 'acceptance of scope does not turn the replay into proven behaviour')
  assert.match(runbook, /Until then the replay is unverified/)
  assert.doesNotMatch(runbook, /acceptance decision that has not been made/)
})

test('cli publish refuses without signer credentials before touching any key material or the publisher', () => {
  const noCreds = spawnSync(process.execPath, [join(here, '..', 'cli.mjs'), 'publish', '--binding', '/nonexistent.json', '--config', 'x', '--zsp', 'x', '--work-dir', tmpdir()], { env: { PATH: process.env.PATH }, encoding: 'utf8' })
  assert.notEqual(noCreds.status, 0)
  const unknown = spawnSync(process.execPath, [join(here, '..', 'cli.mjs'), 'nope'], { env: { PATH: process.env.PATH }, encoding: 'utf8' })
  assert.equal(unknown.status, 2)
})

test('read-back re-reads only while the relay may still be indexing, bounded, and never past a final outcome', async () => {
  const sequence = (outcomes) => {
    const calls = { reads: 0, sleeps: [] }
    const read = async () => ({ outcome: outcomes[Math.min(calls.reads++, outcomes.length - 1)], detail: 'test' })
    const sleep = async (ms) => { calls.sleeps.push(ms) }
    return { read, sleep, calls }
  }
  // Indexed after two re-reads: complete-match, three reads, two waits.
  let s = sequence(['absent', 'partial', 'complete-match'])
  let result = await settleReadback(s.read, { sleep: s.sleep })
  assert.equal(result.assessment.outcome, 'complete-match')
  assert.equal(result.reads, 3)
  assert.deepEqual(s.calls.sleeps, [10000, 10000])
  assert.ok(requireReadbackComplete(result.assessment))
  // Never indexed: stops at the bound and still fails closed.
  s = sequence(['absent'])
  result = await settleReadback(s.read, { sleep: s.sleep })
  assert.equal(result.reads, 6)
  assert.equal(s.calls.sleeps.length, 5)
  assert.throws(() => requireReadbackComplete(result.assessment), /read-back after publication is absent/)
  // Final outcomes are not re-read.
  for (const outcome of ['complete-match', 'conflict', 'incomplete', 'app-drift', 'superseded', 'legacy-complete']) {
    s = sequence([outcome, 'complete-match'])
    result = await settleReadback(s.read, { sleep: s.sleep })
    assert.equal(result.reads, 1, outcome)
    assert.equal(result.assessment.outcome, outcome)
    assert.equal(readbackMaySettle({ outcome }), false, outcome)
  }
})

test('nsec preflight: derives the account locally, binds only the approved publisher and never echoes the key', async () => {
  const { decodeNsec, requireNsecAccount } = await import('../lib/nsec.mjs')
  const schnorr = await loadSchnorr()
  // NIP-19 test vector.
  const vector = 'nsec180cvv07tjdrrgpa0j7j7tmnyl2yr6yr7l8j4s3evf6u64th6gkwsgyumg0'
  assert.equal(Buffer.from(decodeNsec(vector)).toString('hex'), '3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d')
  const expected = Buffer.from(schnorr.getPublicKey(decodeNsec(vector))).toString('hex')
  assert.deepEqual(await requireNsecAccount({ nsec: vector, expectedPubkeyHex: expected, schnorr }), { accountPubkey: expected, remoteSigner: 'local nsec' })
  await assert.rejects(requireNsecAccount({ nsec: vector, expectedPubkeyHex: 'b'.repeat(64), schnorr }), (error) => /not the approved publisher/.test(error.message) && !error.message.includes(vector))
  const flipped = vector.slice(0, -1) + (vector.endsWith('0') ? '2' : '0')
  assert.throws(() => decodeNsec(flipped), (error) => /checksum/.test(error.message) && !error.message.includes(flipped))
  assert.throws(() => decodeNsec('npub1' + vector.slice(5)), /well-formed nsec1/)
  assert.throws(() => decodeNsec('nsec1' + 'q'.repeat(10)), /well-formed nsec1/)
})
