#!/usr/bin/env node
// Checks a packaged bundle (dist/webapp) against the rules in bundle-contract.mjs:
// every file is listed and matches its hash, nothing else is present, every
// page carries its policy, and only the allowed pages are there.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWED_PAGES, BUNDLE_NOTICES, NOTES_MARKDOWN_WORKER, NOTES_MARKDOWN_WORKER_POLICY, STATIC_JAVASCRIPT,
  THIRD_PARTY_NOTICE, hasStaticJavaScriptAttribution, inlineScriptHashes, isBundledPath,
} from './bundle-contract.mjs'

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist', 'webapp')
const manifest = JSON.parse(readFileSync(path.join(dist, 'manifest.json'), 'utf8'))
const problems = []
const listed = new Set()
const pages = []
let notesWorkers = 0
if (manifest.inputStamp !== undefined && !/^[0-9a-f]{64}$/.test(manifest.inputStamp)) {
  problems.push('invalid release input stamp')
}

for (const [urlPath, entry] of Object.entries(manifest.files)) {
  const exportPath = urlPath.slice(1) + (urlPath.endsWith('/') ? 'index.html' : '')
  if (!urlPath.startsWith('/') || !isBundledPath(exportPath)) problems.push(`unexpected bundled path ${urlPath}`)
  listed.add(path.basename(entry.asset))
  const content = readFileSync(path.join(dist, entry.asset))
  const sha256 = createHash('sha256').update(content).digest('hex')
  if (sha256 !== entry.sha256 || !entry.asset.startsWith(`files/${sha256}.`)) problems.push(`${urlPath}: content does not match its hash`)
  if (STATIC_JAVASCRIPT.test(urlPath) && !hasStaticJavaScriptAttribution(urlPath, entry)) {
    problems.push(`${urlPath}: no verified licence attribution`)
  }
  if (NOTES_MARKDOWN_WORKER.test(urlPath)) {
    notesWorkers++
    if (entry.contentType !== 'text/javascript' || entry.contentSecurityPolicy !== NOTES_MARKDOWN_WORKER_POLICY) {
      problems.push(`${urlPath}: invalid Notes Markdown worker response policy`)
    }
    continue
  }
  if (entry.contentType !== 'text/html') {
    if (entry.contentSecurityPolicy !== undefined) problems.push(`${urlPath}: unexpected response policy`)
    continue
  }
  pages.push(urlPath)
  const policy = entry.contentSecurityPolicy ?? ''
  if (!policy.startsWith("default-src 'none'; ")) problems.push(`${urlPath}: page without a deny-by-default policy`)
  if (/'unsafe-eval'|script-src[^;]*'unsafe-inline'|script-src[^;]*https?:/.test(policy)) problems.push(`${urlPath}: policy lets foreign or injected scripts run`)
  for (const hash of inlineScriptHashes(content.toString('utf8'))) {
    if (!policy.includes(hash)) problems.push(`${urlPath}: an inline script is not covered by the policy`)
  }
  const connect = /connect-src ([^;]*)/.exec(policy)?.[1].split(' ') ?? []
  const allowed = new Set(["'self'", 'data:', ...manifest.connectOrigins, manifest.syncServerOrigin.replace('https://', 'wss://')])
  for (const source of connect) if (!allowed.has(source)) problems.push(`${urlPath}: policy lets the page reach ${source}`)
}

const expectedPages = ['/', '/404.html', '/404/', ...ALLOWED_PAGES].sort()
if (JSON.stringify(pages.sort()) !== JSON.stringify(expectedPages)) problems.push(`pages are ${pages.join(' ')}, expected ${expectedPages.join(' ')}`)
const expectedNotesWorkers = ALLOWED_PAGES.includes('/notes/') ? 1 : 0
if (notesWorkers !== expectedNotesWorkers) problems.push(`expected ${expectedNotesWorkers} Notes Markdown worker entries`)
for (const page of ALLOWED_PAGES) {
  if (manifest.files[`${page}index.txt`]?.contentType !== 'text/plain') problems.push(`missing route data for ${page}`)
}
for (const name of readdirSync(path.join(dist, 'files'))) {
  if (!listed.has(name)) problems.push(`files/${name} is not in the manifest`)
}
const expected = ['files', 'manifest.json', THIRD_PARTY_NOTICE, ...Object.keys(BUNDLE_NOTICES)].sort()
if (JSON.stringify(readdirSync(dist).sort()) !== JSON.stringify(expected)) {
  problems.push(`expected exactly ${expected.join(', ')} in the bundle`)
}
const notices = readFileSync(path.join(dist, THIRD_PARTY_NOTICE))
if (!notices.toString('utf8').trim() || createHash('sha256').update(notices).digest('hex') !== manifest.thirdPartyNoticesSha256) {
  problems.push('third-party notices are empty or do not match the manifest')
}
for (const [name, source] of Object.entries(BUNDLE_NOTICES)) {
  const original = readFileSync(path.join(dist, '../../..', source))
  if (!original.equals(readFileSync(path.join(dist, name)))) problems.push(`${name}: notice bytes differ`)
}

if (problems.length > 0) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log(`android bundle verified: ${Object.keys(manifest.files).length} files, pages ${pages.join(' ')}`)
