import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'

import {
  CONTENT_TYPES as ANDROID_CONTENT_TYPES,
  contentSecurityPolicy,
  inlineScriptHashes,
  urlPathFor,
} from '../apps/web/android-bundle/bundle-contract.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const webRoot = path.join(root, 'apps', 'web')
const configs = {
  production: {
    sync: 'https://server.silentsuite.io',
    billing: 'https://api.silentsuite.io',
  },
  fixture: {
    sync: 'https://hosted.ss-fixture.test:8445',
    billing: 'https://api.ss-fixture.test:8444',
  },
}
const contentTypes = { ...ANDROID_CONTENT_TYPES, '.map': 'application/json' }
const { positionals: [configName, output], values } = parseArgs({
  allowPositionals: true,
  options: { export: { type: 'string' } },
})
if (!Object.hasOwn(configs, configName) || !output) {
  throw new Error('Usage: build-bundle.mjs <production|fixture> <output> [--export <next-export>]')
}
const config = configs[configName]
const exportDir = path.resolve(values.export ?? path.join(webRoot, 'out'))
const outDir = path.resolve(output)
const browserDestinations = JSON.parse(readFileSync(path.join(webRoot, 'app', 'lib', 'desktop-browser-paths.json'), 'utf8'))

if (!values.export) {
  const env = {
    ...process.env,
    SILENTSUITE_DESKTOP_BUNDLE: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_ETEBASE_SERVER_URL: config.sync,
    NEXT_PUBLIC_BILLING_API_URL: config.billing,
    NEXT_PUBLIC_SENTRY_DSN: '',
    NEXT_PUBLIC_WEB_VITALS_ENABLED: 'false',
  }
  delete env.SILENTSUITE_ANDROID_BUNDLE
  delete env.NEXT_PUBLIC_SELF_HOSTED
  const result = spawnSync(process.execPath, [path.join(webRoot, 'node_modules', 'next', 'dist', 'bin', 'next'), 'build'],
    { cwd: webRoot, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

function* walk(dir, base = dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full, base)
    else if (entry.isFile()) yield path.relative(base, full).split(path.sep).join('/')
    else throw new Error(`Unexpected export entry ${full}`)
  }
}

function isBrowserOnly(relative) {
  const chunkPrefix = '_next/static/chunks/app/'
  const route = relative.startsWith(chunkPrefix)
    ? '/' + relative.slice(chunkPrefix.length).split('/').slice(0, -1).filter(part => !/^\(.*\)$/.test(part)).join('/') + '/'
    : '/' + relative
  return browserDestinations.paths.some(prefix => route.startsWith(prefix)) ||
    // These public files implement the registered browser OAuth redirects.
    route.startsWith('/oauth/')
}

mkdirSync(outDir, { recursive: true })
if (readdirSync(outDir).length) throw new Error('Choose an empty desktop bundle output directory')
mkdirSync(path.join(outDir, 'files'))
const files = Object.create(null)
// Self-hosted users can choose their own HTTPS sync origin.
const connectSources = ['https:', 'wss:']
for (const relative of walk(exportDir)) {
  if (isBrowserOnly(relative)) continue
  const extension = path.extname(relative).toLowerCase()
  const contentType = contentTypes[extension]
  if (!contentType) throw new Error(`No content type for exported file ${relative}`)
  const body = readFileSync(path.join(exportDir, relative))
  const sha256 = createHash('sha256').update(body).digest('hex')
  const asset = `files/${sha256}${extension}`
  const urlPath = urlPathFor(relative)
  if (Object.hasOwn(files, urlPath)) throw new Error(`Two exported files answer ${urlPath}`)
  const entry = files[urlPath] = { asset, contentType, sha256 }
  if (extension === '.html') {
    entry.contentSecurityPolicy = contentSecurityPolicy({
      scriptHashes: inlineScriptHashes(body.toString('utf8')), connectSources,
    })
  }
  writeFileSync(path.join(outDir, asset), body)
}

for (const page of ['/', '/login/', '/calendar/', '/settings/language/', '/404.html']) {
  if (!files[page]?.contentSecurityPolicy) throw new Error(`Missing exported page ${page}`)
}

cpSync(path.join(root, 'LICENSE'), path.join(outDir, 'LICENSE-AGPL-3.0.txt'))
cpSync(path.join(webRoot, 'app', 'fonts', 'inter', 'OFL.txt'), path.join(outDir, 'OFL.txt'))
const manifest = {
  schemaVersion: 1, config: configName, startPath: '/login/', notFoundPath: '/404.html',
  browserDestinations, files,
}
writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(`Packaged ${Object.keys(files).length} desktop export paths in ${outDir}`)
