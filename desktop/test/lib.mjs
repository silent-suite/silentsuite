// Shared helpers for local and CI runs.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktop = path.join(here, '..')
const localRequire = createRequire(import.meta.url)
export const options = Object.fromEntries(['work', 'ca', 'python', 'node-modules', 'electron', 'bundle', 'home']
  .map(name => [name, { type: 'string' }]))

export const FIXTURE_PASSWORD = 'synthetic-desktop-fixture-password'
export const FIXTURE_EMAIL = 'desktop-fixture@example.test'
export const FORBIDDEN_SWITCHES = [
  '--no-sandbox', '--disable-web-security', '--ignore-certificate-errors', '--allow-insecure-localhost',
  '--disable-site-isolation-trials', '--disable-features=IsolateOrigins', '--allow-running-insecure-content',
  '--disable-gpu-sandbox', '--no-zygote', '--ignore-certificate-errors-spki-list', '--test-type',
  '--host-resolver-rules',
]

export function loadPlaywright(nodeModules) {
  const require = nodeModules ? createRequire(path.join(nodeModules, 'resolver.cjs')) : localRequire
  return require('playwright-core')
}

export async function waitFor(predicate, message) {
  const end = Date.now() + 12000
  while (!(await predicate())) {
    if (Date.now() >= end) throw new Error(message)
    await delay(50)
  }
}

export function lines(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
}

export function second(opt, command, server, email, ...args) {
  return JSON.parse(execFileSync(process.execPath, [path.join(here, 'fixtures', 'second-client.mjs'), command, server, email, ...args], {
    input: FIXTURE_PASSWORD, encoding: 'utf8', env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(opt.ca, 'ca.pem') },
    timeout: 60000,
  }))
}

export function fixtureEnv(home, extraEnv = {}) {
  const env = { ...process.env, ...(home ? { HOME: home } : {}), ...extraEnv }
  for (const name of Object.keys(env)) {
    if (/^(https?|all|no)_proxy$/i.test(name) && !Object.hasOwn(extraEnv, name)) delete env[name]
  }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

export async function launch({ playwright, electronPath, bundle, userData, handlerLog, home, extraEnv, args = [] }) {
  const manifest = JSON.parse(readFileSync(path.join(bundle, 'manifest.json')))
  if (manifest.config !== 'fixture') throw new Error('Tests require the fixture bundle')
  mkdirSync(userData, { recursive: true })
  const env = fixtureEnv(home, {
    SS_DESKTOP_BUNDLE: bundle, SS_DESKTOP_USERDATA: userData, SS_DESKTOP_HIDDEN: '1',
    ...(handlerLog ? { SS_DESKTOP_HANDLER_LOG: handlerLog } : {}), ...extraEnv,
  })
  const app = await playwright._electron.launch({
    executablePath: electronPath ?? localRequire('electron'), args: [...args, desktop],
    env, timeout: 60000, chromiumSandbox: true,
  })
  let page
  try {
    page = await app.firstWindow({ timeout: 60000 })
    await page.waitForFunction(() => location.origin === 'silentsuite-desktop://app', null, { timeout: 60000 })
  } catch (error) {
    await app.close()
    throw error
  }
  page.setDefaultTimeout(20000)
  return { app, page }
}

export async function captureExternal(app) {
  await app.evaluate(({ shell }) => {
    globalThis.fixtureExternalOpens = []
    shell.openExternal = async url => { globalThis.fixtureExternalOpens.push(url) }
  })
}

export const externalOpens = app => app.evaluate(() => globalThis.fixtureExternalOpens.slice())

/** Linux only: seccomp mode and namespace evidence for each Electron child process. */
export async function linuxSandboxEvidence(app) {
  if (process.platform !== 'linux') return null
  const { readFileSync, readlinkSync } = await import('node:fs')
  const metrics = await app.evaluate(({ app: a }) => a.getAppMetrics().map((m) => ({ type: m.type, pid: m.pid })))
  return metrics.map(({ type, pid }) => {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8')
      const field = (name) => (status.match(new RegExp(`^${name}:\\s*(.*)$`, 'm')) ?? [])[1]
      const evidence = { type, seccomp: field('Seccomp'), noNewPrivs: field('NoNewPrivs'),
        cmdlineHasNoSandbox: readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes('--no-sandbox') }
      try {
        evidence.pidNamespaceDiffersFromBrowser = readlinkSync(`/proc/${pid}/ns/pid`) !== readlinkSync(`/proc/${metrics[0].pid}/ns/pid`)
      } catch (error) { evidence.pidNamespaceError = error.code }
      return evidence
    } catch (error) {
      return { type, error: String(error.code ?? error) }
    }
  })
}
