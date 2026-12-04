// Run two local sync servers, Billing, and the HTTPS browser baseline.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { APP_ORIGIN, WEB_ORIGIN } from './origins.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const serverDir = path.resolve(here, '../../../server')

function waitForPort(port, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = connect(port, '127.0.0.1')
      socket.once('connect', () => { socket.destroy(); resolve() })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() > deadline) reject(new Error(`Fixture port ${port} did not open`))
        else setTimeout(attempt, 250)
      })
    }
    attempt()
  })
}

function syncServer({ name, port, hosts, cors, work, python, ca, machineKey, control }) {
  const dir = path.join(work, `sync-${name}`)
  for (const sub of ['media', 'static']) mkdirSync(path.join(dir, sub), { recursive: true })
  writeFileSync(path.join(dir, 'etebase-server.ini'), [
    '[global]', `secret_file = ${path.join(dir, 'secret.txt')}`, 'debug = false',
    `static_root = ${path.join(dir, 'static')}`, `media_root = ${path.join(dir, 'media')}`, '',
    '[allowed_hosts]', ...hosts.map((host, index) => `host${index} = ${host}`), '',
    '[database]', 'engine = django.db.backends.sqlite3', `name = ${path.join(dir, 'db.sqlite3')}`, '',
  ].join('\n'))
  const env = {
    ...process.env,
    ETEBASE_EASY_CONFIG_PATH: path.join(dir, 'etebase-server.ini'),
    ETEBASE_BILLING_LINK_PROOF_MACHINE_KEY: machineKey,
    CORS_ALLOWED_ORIGINS: cors,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: [here, serverDir].join(path.delimiter),
    SS_FIXTURE_SYNC_CONTROL: control,
    SS_FIXTURE_SYNC_LOG: path.join(work, 'logs', `sync-${name}.jsonl`),
  }
  const migrate = spawnSync(python, ['manage.py', 'migrate', '--noinput', '-v', '0'], { cwd: serverDir, env, encoding: 'utf8' })
  if (migrate.status !== 0) throw new Error(`Fixture migration ${name} failed: ${migrate.stderr}`)
  return spawn(python, ['-m', 'uvicorn', 'sync_fixture:application', '--host', '127.0.0.1', '--port', String(port),
    '--ssl-certfile', path.join(ca, 'leaf.pem'), '--ssl-keyfile', path.join(ca, 'leaf.key'), '--log-level', 'warning'],
  { cwd: serverDir, env, stdio: ['ignore', 'inherit', 'inherit'] })
}

export async function startFixtures({ work, ca, python, bundle, browserBaseline = false }) {
  const logs = path.join(work, 'logs')
  mkdirSync(logs, { recursive: true })
  const billingState = path.join(work, 'billing-state.json')
  const syncState = path.join(work, 'sync-state.json')
  const machineKey = randomBytes(32).toString('hex')
  const children = []
  let revision = 0
  const setBilling = (...states) => writeFileSync(billingState, JSON.stringify({ revision: revision++, states }))
  const changePrincipal = value => writeFileSync(syncState, JSON.stringify({ changePrincipal: value }))
  async function stop() {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const ended = once(child, 'exit')
      child.kill('SIGTERM')
      await ended
    }))
  }
  try {
    setBilling('active')
    changePrincipal(false)
    children.push(syncServer({ name: 'a', port: 8445, hosts: ['server.ss-fixture.test', 'hosted.ss-fixture.test'],
      cors: [APP_ORIGIN, WEB_ORIGIN].join(','), work, python, ca, machineKey, control: syncState }))
    children.push(syncServer({ name: 'b', port: 8447, hosts: ['appliance.ss-fixture.test'], cors: '',
      work, python, ca, machineKey, control: syncState }))
    children.push(spawn(process.execPath, [path.join(here, 'billing-fixture.mjs'),
      '--ca', ca, '--log', path.join(logs, 'billing.jsonl'), '--state', billingState], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(ca, 'ca.pem'), SS_FIXTURE_BILLING_KEY: machineKey },
      stdio: ['ignore', 'inherit', 'inherit'],
    }))
    if (browserBaseline) {
      children.push(spawn(process.execPath, [path.join(here, 'static-server.mjs'), '--bundle', bundle,
        '--cert', path.join(ca, 'leaf.pem'), '--key', path.join(ca, 'leaf.key'),
        '--port', '8443', '--log', path.join(logs, 'static.jsonl')], { stdio: ['ignore', 'inherit', 'inherit'] }))
    }
    await Promise.all([8444, 8445, 8446, 8447, ...(browserBaseline ? [8443] : [])].map(port => waitForPort(port)))
  } catch (error) {
    await stop()
    throw error
  }
  return { stop, setBilling, changePrincipal }
}
