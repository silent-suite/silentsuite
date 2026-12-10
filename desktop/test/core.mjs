import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { browserDestination } from '../destinations.mjs'
import { startFixtures } from './fixtures/start.mjs'
import { APP_ORIGIN, BILLING, BILLING_CROSS_SITE, HOSTED_SYNC, SYNC_A, SYNC_B, WEB_ORIGIN } from './fixtures/origins.mjs'
import {
  captureExternal, externalOpens, fixtureEnv, FIXTURE_EMAIL, FORBIDDEN_SWITCHES, launch, lines,
  linuxSandboxEvidence, loadPlaywright, options, second, waitFor,
} from './lib.mjs'

const { values: opt } = parseArgs({ options })
const work = path.resolve(opt.work)
mkdirSync(work)
const playwright = loadPlaywright(opt['node-modules'])
const fixtures = await startFixtures({ ...opt, browserBaseline: true })
const evidence = {}
const billing = () => lines(path.join(work, 'logs', 'billing.jsonl'))
const staticHits = () => lines(path.join(work, 'logs', 'static.jsonl')).length

async function pageProbes({ BILLING, BILLING_CROSS_SITE, SYNC_A, SYNC_B, proof }) {
  const out = {}
  const attempt = async (name, action) => {
    try {
      const response = await action()
      const type = response.headers.get('content-type')
      out[name] = { status: response.status, type: response.type, redirected: response.redirected,
        body: type?.includes('json') ? await response.json() : (await response.text()).slice(0, 100) }
    } catch (error) {
      out[name] = { error: error.message }
    }
  }
  const include = { credentials: 'include' }
  await attempt('preflightedPost', () => fetch(BILLING + '/subscription/summary', {
    method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contractVersion: 2, statusProof: proof }),
  }))
  await attempt('setCookie', () => fetch(BILLING + '/probe/set-cookie', { ...include, method: 'POST' }))
  await attempt('echoInclude', () => fetch(BILLING + '/probe/echo', include))
  await attempt('echoOmit', () => fetch(BILLING + '/probe/echo', { credentials: 'omit' }))
  await attempt('echoSameOriginMode', () => fetch(BILLING + '/probe/echo'))
  await attempt('crossSiteSetCookie', () => fetch(BILLING_CROSS_SITE + '/probe/set-cookie', { ...include, method: 'POST' }))
  await attempt('crossSiteEcho', () => fetch(BILLING_CROSS_SITE + '/probe/echo', include))
  await attempt('syncAllowed', () => fetch(SYNC_A + '/api/v1/authentication/is_etebase/'))
  const rejected = SYNC_B + '/api/v1/authentication/is_etebase/'
  await attempt('syncRejectedOrigin', () => fetch(rejected))
  await attempt('syncRejectedCredentialed', () => fetch(rejected, { ...include, headers: { 'X-Requested-With': 'XMLHttpRequest' } }))
  const redirect = target => BILLING + '/probe/redirect?to=' + encodeURIComponent(target)
  await attempt('redirectToApp', () => fetch(redirect(location.origin + '/login/'), include))
  await attempt('redirectToRejected', () => fetch(redirect(rejected)))
  await attempt('missingLocalAsset', () => fetch('/_next/static/chunks/does-not-exist.js'))
  return out
}

async function probe(page, origin) {
  await page.locator('#password').waitFor()
  const { statusProof: proof } = second(opt, 'status-proof', HOSTED_SYNC, FIXTURE_EMAIL)
  const probes = await page.evaluate(pageProbes, { BILLING, BILLING_CROSS_SITE, SYNC_A, SYNC_B, proof })
  const capabilities = await page.evaluate(async () => ({
    origin: location.origin, secure: isSecureContext, documentCookie: document.cookie,
    indexedDB: Array.isArray(await indexedDB.databases()),
    webCrypto: (await crypto.subtle.digest('SHA-256', new Uint8Array(0))).byteLength === 32,
    wasm: (await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))) instanceof WebAssembly.Module,
  }))
  assert.deepEqual(capabilities, { origin, secure: true, documentCookie: '', indexedDB: true, webCrypto: true, wasm: true })
  return { probes, capabilities }
}

function checkResults(report, origin) {
  const { probes, requests } = report
  const desktop = origin === APP_ORIGIN
  assert.equal(Object.keys(probes).length, 13)
  assert.equal(probes.preflightedPost.status, 200)
  assert.equal(probes.preflightedPost.type, 'cors')
  assert.equal(probes.syncAllowed.status, 200)
  assert.equal(probes.missingLocalAsset.status, 404)
  assert.match(probes.missingLocalAsset.body, /<!DOCTYPE html>/i)
  for (const name of ['syncRejectedOrigin', 'syncRejectedCredentialed', 'redirectToApp', 'redirectToRejected']) {
    assert(probes[name].error, name)
  }
  const summary = requests.filter(r => r.path === '/subscription/summary')
  assert.deepEqual(summary.map(r => [r.method, r.origin, r.allowedOrigin, r.allowedCredentials, r.cookieNames]),
    ['OPTIONS', 'POST'].map(method => [method, origin, origin, desktop ? null : 'true', []]))
  assert.equal(summary[0].acrMethod, 'POST')
  assert.equal(summary[0].acrHeaders, 'content-type')
  const cookieProbes = ['setCookie', 'echoInclude', 'echoOmit', 'echoSameOriginMode', 'crossSiteSetCookie', 'crossSiteEcho']
  if (desktop) {
    for (const name of cookieProbes) assert(probes[name].error, name)
    const cookieRequests = requests.filter(r => r.path !== '/subscription/summary' && r.origin === APP_ORIGIN)
    assert(cookieRequests.length >= cookieProbes.length)
    assert(cookieRequests.every(r => !r.allowedOrigin && !r.allowedCredentials && !r.cookieNames.length))
    assert(requests.some(r => r.method === 'OPTIONS' && r.path === '/auth/refresh' && !r.allowedOrigin))
  } else {
    for (const name of cookieProbes) assert.equal(probes[name].status, 200, name)
    assert.deepEqual(probes.echoInclude.body.cookieNames, ['probe'])
    for (const name of ['echoOmit', 'echoSameOriginMode', 'crossSiteEcho']) assert.deepEqual(probes[name].body.cookieNames, [])
  }
}

async function checkShell({ app, page }, handlerLog, bundle) {
  const manifest = JSON.parse(readFileSync(path.join(bundle, 'manifest.json')))
  const { origin, docsOrigin, paths } = manifest.browserDestinations
  const allowed = [...paths.map(route => origin + route), origin + '/signup/example',
    docsOrigin + '/', docsOrigin + '/self-hosting/configuration/']
  const bridgeRelease = 'https://github.com/silentsuite-io/silentsuite/releases/latest'
  const denied = [origin + '/calendar/', origin + '/settings/account/child/', origin + '/signup/%2Foutside',
    'https://app.silentsuite.io.test/signup/', 'https://docs.silentsuite.io.test/', 'http://app.silentsuite.io/signup/',
    'https://user@app.silentsuite.io/signup/', 'file:///tmp/fixture', 'mailto:fixture@example.test', APP_ORIGIN + '/login/']
  const deniedReleaseUrls = [bridgeRelease + '/', bridgeRelease + '/download', bridgeRelease + '?q=1',
    bridgeRelease + '#fragment', 'https://github.com/silentsuite-io/silentsuite/releases',
    bridgeRelease.replace('github.com', 'github.com.test'), bridgeRelease.replace('github.com', 'github.com@test.example')]
  await captureExternal(app)
  await page.evaluate(async url => {
    await fetch(url, { method: 'POST', credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } }).catch(() => {})
  }, BILLING + '/auth/refresh')
  await page.evaluate(targets => {
    for (const target of targets) window.open(target, '_blank', 'noopener')
  }, [...allowed, ...denied].map(target => target + '?fixtureEmail=synthetic%40example.test#synthetic-token')
    .concat(bridgeRelease, deniedReleaseUrls))
  assert.deepEqual(await externalOpens(app), [...allowed, bridgeRelease])
  assert.equal(app.windows().length, 1)
  assert([...denied, ...deniedReleaseUrls].every(target => browserDestination(target, manifest.browserDestinations) === null))
  // Chromium rejects some schemes before dispatching a window-open event.
  const loggedDenials = lines(handlerLog).filter(e => e.kind === 'external-open-denied').length
  assert(loggedDenials >= 7)

  await page.evaluate(target => { location.assign(target) }, WEB_ORIGIN + '/login/')
  await waitFor(() => lines(handlerLog).some(e => e.kind === 'navigation-denied'), 'Off-origin navigation was not denied')
  assert.equal(new URL(page.url()).protocol, 'silentsuite-desktop:')
  const routes = [...paths, '/signup/example/', '/oauth/google-callback.html', '/oauth/microsoft-callback.html']
  const omitted = await page.evaluate(async routes => Promise.all(routes.map(async route =>
    (await fetch(route)).status)), [...routes, ...paths.map(route => route + 'index.txt')])
  assert(omitted.every(status => status === 404))
  const notFound = await page.goto(APP_ORIGIN + '/no-such-page/')
  assert.equal(notFound.status(), 404)
  assert.equal(notFound.headers()['content-security-policy'], manifest.files[manifest.notFoundPath].contentSecurityPolicy)

  const asset = Object.entries(manifest.files).find(([url]) => url.endsWith('.css'))
  const [url, entry] = asset
  const source = path.join(bundle, entry.asset)
  const tampered = path.join(work, 'tampered-bundle')
  mkdirSync(path.join(tampered, 'files'), { recursive: true })
  for (const file of new Set(Object.values(manifest.files).map(entry => entry.asset))) {
    copyFileSync(path.join(bundle, file), path.join(tampered, file))
  }
  copyFileSync(path.join(bundle, 'manifest.json'), path.join(tampered, 'manifest.json'))
  const isolated = await launch({ playwright, electronPath: opt.electron, bundle: tampered,
    userData: path.join(work, 'tampered-profile'), home: opt.home })
  try {
    assert.equal(await isolated.page.evaluate(async url => (await fetch(url)).status, url), 200)
    writeFileSync(path.join(tampered, entry.asset), readFileSync(source, 'utf8') + '\n/* fixture tamper */')
    assert.equal(await isolated.page.evaluate(async url => (await fetch(url)).status, url), 500)
  } finally { await isolated.app.close() }
  return { allowlisted: allowed.length + 1, denied: denied.length + deniedReleaseUrls.length, loggedDenials,
    omitted: omitted.length, modifiedAssetRejected: true }
}

let chromium
let current
try {
  assert(second(opt, 'signup', HOSTED_SYNC, FIXTURE_EMAIL).ok)
  let begin = billing().length
  chromium = await playwright.chromium.launch({ channel: 'chromium', headless: true, chromiumSandbox: true, env: fixtureEnv(opt.home) })
  const browserPage = await chromium.newPage()
  await browserPage.goto(WEB_ORIGIN + '/login/')
  evidence.baseline = { ...await probe(browserPage, WEB_ORIGIN), requests: billing().slice(begin), staticHits: staticHits() }
  checkResults(evidence.baseline, WEB_ORIGIN)
  assert(evidence.baseline.staticHits > 0)
  await chromium.close()
  chromium = null

  // The sync server rate-limits status proof issuance by principal.
  await new Promise(resolve => setTimeout(resolve, 1100))
  begin = billing().length
  const before = staticHits()
  const handlerLog = path.join(work, 'handler.jsonl')
  current = await launch({ playwright, electronPath: opt.electron, bundle: opt.bundle,
    userData: path.join(work, 'desktop-profile'), handlerLog, home: opt.home })
  const { app, page } = current
  const desktop = evidence.desktop = await probe(page, APP_ORIGIN)
  desktop.shell = await checkShell(current, handlerLog, opt.bundle)
  desktop.requests = billing().slice(begin)
  desktop.staticHits = staticHits() - before
  assert.equal(desktop.staticHits, 0)
  assert.deepEqual(desktop.probes.preflightedPost.body, evidence.baseline.probes.preflightedPost.body)
  checkResults(desktop, APP_ORIGIN)

  desktop.forbiddenSwitches = await app.evaluate(() => process.argv)
  desktop.forbiddenSwitches = desktop.forbiddenSwitches.filter(arg =>
    FORBIDDEN_SWITCHES.some(flag => arg === flag || arg.startsWith(flag + '=')))
  assert.deepEqual(desktop.forbiddenSwitches, [])
  desktop.sandbox = await linuxSandboxEvidence(app)
  if (process.platform === 'linux') {
    const renderers = desktop.sandbox.filter(p => p.type === 'Tab')
    assert(renderers.length && renderers.every(p => p.seccomp === '2' && !p.cmdlineHasNoSandbox))
  } else {
    assert(await app.evaluate(({ app }) => {
      const renderers = app.getAppMetrics().filter(metric => metric.type === 'Tab')
      return renderers.length > 0 && renderers.every(metric => metric.sandboxed)
    }))
  }
  desktop.memory = await app.evaluate(({ app }) => app.getAppMetrics().map(({ type, memory }) =>
    ({ type, workingSetBytes: memory.workingSetSize * 1024 })))
  evidence.passed = true
} finally {
  if (current) await current.app.close()
  if (chromium) await chromium.close()
  await fixtures.stop()
  writeFileSync(path.join(work, 'core-results.json'), JSON.stringify(evidence, null, 2))
}
