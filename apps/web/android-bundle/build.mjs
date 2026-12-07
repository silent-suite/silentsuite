#!/usr/bin/env node
// Builds the static copy of the web app that Android carries.
// See README.md in this folder for what the bundle is and what it leaves out.
//
//   node android-bundle/build.mjs            build, then package into dist/
//   node android-bundle/build.mjs --package  package an existing out/ only
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWED_PAGES,
  BUNDLE_NOTICES,
  CONTENT_TYPES,
  NOTES_MARKDOWN_WORKER,
  NOTES_MARKDOWN_WORKER_POLICY,
  THIRD_PARTY_NOTICE,
  contentSecurityPolicy,
  inlineScriptHashes,
  isBundledPath,
  urlPathFor,
} from './bundle-contract.mjs'
import { thirdPartyNotices } from './third-party-notices.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const webRoot = path.dirname(here)
const exportDir = path.join(webRoot, 'out')
const distDir = path.join(here, 'dist', 'webapp')

// The bundle talks to the hosted service only; self-hosted accounts are not
// supported in this view yet.
const SYNC_SERVER = 'https://server.silentsuite.io'
const BILLING_API = 'https://api.silentsuite.io'

function build() {
  rmSync(exportDir, { recursive: true, force: true })
  const env = {
    ...process.env,
    SILENTSUITE_ANDROID_BUNDLE: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_ETEBASE_SERVER_URL: SYNC_SERVER,
    NEXT_PUBLIC_BILLING_API_URL: BILLING_API,
    NEXT_PUBLIC_SENTRY_DSN: '',
    NEXT_PUBLIC_WEB_VITALS_ENABLED: 'false',
  }
  delete env.NEXT_PUBLIC_SELF_HOSTED
  const result = spawnSync('pnpm', ['exec', 'next', 'build'], { cwd: webRoot, env, stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function walk(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((entry) => {
      const full = path.join(dir, entry.name)
      return entry.isDirectory() ? walk(full, base) : [path.relative(base, full).split(path.sep).join('/')]
    })
}

function packageBundle() {
  if (!existsSync(path.join(exportDir, 'index.html'))) {
    throw new Error(`no static export at ${exportDir}; run the build first`)
  }
  rmSync(distDir, { recursive: true, force: true })
  mkdirSync(path.join(distDir, 'files'), { recursive: true })

  const files = {}
  const storedAssets = new Map()
  let rawBytes = 0
  for (const relative of walk(exportDir)) {
    const source = path.join(exportDir, relative)
    rawBytes += statSync(source).size
    if (!isBundledPath(relative)) continue
    const extension = path.extname(relative).toLowerCase()
    const contentType = CONTENT_TYPES[extension]
    if (!contentType) throw new Error(`no content type for bundled file ${relative}`)
    const content = readFileSync(source)
    const sha256 = createHash('sha256').update(content).digest('hex')
    // Files are stored under their hash: the Android packager drops folders
    // whose names start with an underscore, which is where Next keeps scripts.
    const asset = `files/${sha256}${extension}`
    writeFileSync(path.join(distDir, asset), content)
    storedAssets.set(asset, content.length)
    const entry = { asset, contentType, sha256 }
    const urlPath = urlPathFor(relative)
    if (extension === '.html') {
      entry.contentSecurityPolicy = contentSecurityPolicy({
        scriptHashes: inlineScriptHashes(content.toString('utf8')),
        connectSources: [SYNC_SERVER, SYNC_SERVER.replace('https://', 'wss://'), BILLING_API],
      })
    } else if (NOTES_MARKDOWN_WORKER.test(urlPath)) {
      entry.contentSecurityPolicy = NOTES_MARKDOWN_WORKER_POLICY
    }
    if (files[urlPath]) throw new Error(`two bundled files answer ${urlPath}`)
    files[urlPath] = entry
  }

  for (const page of ALLOWED_PAGES) {
    if (!files[page] || !files[`${page}index.txt`]) {
      throw new Error(`the export lacks a page or route data for ${page}`)
    }
  }

  const { notices, javaScriptAttribution } = thirdPartyNotices(webRoot, files)
  for (const [urlPath, attribution] of javaScriptAttribution) files[urlPath].attribution = attribution

  const manifest = {
    schemaVersion: 1,
    inputStamp: process.env.SILENTSUITE_WEB_BUNDLE_INPUT_STAMP,
    origin: 'https://app.silentsuite.io',
    startPath: '/login/',
    notFoundPath: '/404.html',
    syncServerOrigin: SYNC_SERVER,
    connectOrigins: [SYNC_SERVER, BILLING_API],
    thirdPartyNoticesSha256: createHash('sha256').update(notices).digest('hex'),
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  }
  for (const [name, source] of Object.entries(BUNDLE_NOTICES)) {
    cpSync(path.join(webRoot, source), path.join(distDir, name))
  }
  writeFileSync(path.join(distDir, THIRD_PARTY_NOTICE), notices)
  writeFileSync(path.join(distDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  const storedBytes = [...storedAssets.values()].reduce((total, size) => total + size, 0)
  console.log(`android bundle: ${Object.keys(files).length} paths, ${rawBytes} raw export bytes, ${storedBytes} unique stored asset bytes`)
}

if (!process.argv.includes('--package')) build()
packageBundle()
