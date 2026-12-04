// Billing's summary v2 and the web origin's credentialed CORS behavior.
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { APP_ORIGIN, HOSTED_SYNC, WEB_ORIGIN } from './origins.mjs'

const { values } = parseArgs({
  options: Object.fromEntries(['ca', 'log', 'state'].map(name => [name, { type: 'string' }])),
})

const SUMMARY = '/subscription/summary'
const AUTH_SESSION = '/auth/session'
const notice = null
const complete = { contractVersion: 2, signup: 'complete', status: 'active', hostedAccess: 'entitled', readOnly: false, notice }
const failures = {
  missing: [404, 'not_found'],
  unavailable: [503, 'unavailable'],
  gateway: [502, 'unavailable'],
  limited: [429, 'rate_limited'],
  expiredProof: [401, 'invalid_proof'],
}
let controlSource
let nextStates = []

function fixtureState() {
  const source = readFileSync(values.state, 'utf8')
  if (source !== controlSource) {
    controlSource = source
    nextStates = JSON.parse(source).states
  }
  return nextStates.length > 1 ? nextStates.shift() : nextStates[0]
}

function summaryState(state) {
  switch (state) {
    case 'incomplete': return { ...complete, signup: 'incomplete', status: null, hostedAccess: null, readOnly: null }
    case 'immediateTrial': return { ...complete, status: 'trialing' }
    case 'annualCardTrial': return { ...complete, status: 'trialing' }
    case 'trialEnded': return { ...complete, status: 'trialing', hostedAccess: 'trial_ended', readOnly: true }
    case 'expired': return { ...complete, status: 'expired', hostedAccess: null, readOnly: true }
    case 'admin': return { ...complete, status: 'expired', hostedAccess: null }
    case 'active': return complete
    default: throw new Error('Unknown fixture Billing state')
  }
}

function cookieNames(header) {
  return (header ?? '').split(';').map(part => part.trim().split('=')[0]).filter(Boolean).sort()
}

function handler(port) {
  return async (req, res) => {
    const url = new URL(req.url, 'https://fixture.invalid')
    const origin = req.headers.origin ?? null
    const summaryPost = url.pathname === SUMMARY && (req.method === 'POST' ||
      (req.method === 'OPTIONS' && req.headers['access-control-request-method'] === 'POST'))
    const headers = { 'Cache-Control': 'no-store', Vary: 'Origin' }
    if (origin === WEB_ORIGIN || (origin === APP_ORIGIN && summaryPost && port === 8444)) {
      headers['Access-Control-Allow-Origin'] = origin
      if (origin === WEB_ORIGIN) headers['Access-Control-Allow-Credentials'] = 'true'
      if (summaryPost) headers['Access-Control-Expose-Headers'] = 'Retry-After'
    }
    const entry = {
      port, method: req.method, path: url.pathname, origin, cookieNames: cookieNames(req.headers.cookie),
      secFetchSite: req.headers['sec-fetch-site'] ?? null,
      allowedOrigin: headers['Access-Control-Allow-Origin'] ?? null,
      allowedCredentials: headers['Access-Control-Allow-Credentials'] ?? null,
      acrMethod: req.headers['access-control-request-method'] ?? null,
      acrHeaders: req.headers['access-control-request-headers'] ?? null,
    }
    appendFileSync(values.log, JSON.stringify(entry) + '\n')
    if (req.method === 'OPTIONS') {
      if (entry.allowedOrigin) {
        headers['Access-Control-Allow-Methods'] = summaryPost && origin === APP_ORIGIN ? 'POST' : 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS'
        if (entry.acrHeaders) headers['Access-Control-Allow-Headers'] = entry.acrHeaders
      }
      res.writeHead(204, headers).end()
      return
    }

    const json = (status, body, type = 'application/json', extra = {}) => {
      res.writeHead(status, { ...headers, 'Content-Type': type, ...extra }).end(JSON.stringify(body))
    }
    const problem = (status, code, extra) => json(status, {
      type: `https://api.silentsuite.io/errors/${code}`, title: code, status, detail: code, instance: url.pathname,
    }, 'application/problem+json', extra)

    if (req.method === 'POST' && summaryPost && port === 8444) {
      let payload
      try {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        return problem(400, 'invalid_request')
      }
      if (!payload || Object.keys(payload).sort().join(',') !== 'contractVersion,statusProof' ||
          payload.contractVersion !== 2 || typeof payload.statusProof !== 'string' || entry.cookieNames.length) {
        return problem(400, 'invalid_request')
      }
      try {
        const identity = await fetch(HOSTED_SYNC + '/api/v1/billing/status-proof/consume/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Etebase-Billing-Key': process.env.SS_FIXTURE_BILLING_KEY },
          body: JSON.stringify({ statusProof: payload.statusProof }),
        })
        if (!identity.ok) return problem(401, 'invalid_proof')
        const state = fixtureState()
        if (Object.hasOwn(failures, state)) {
          const [status, code] = failures[state]
          return problem(status, code, status === 429 ? { 'Retry-After': '2' } : undefined)
        }
        return json(200, summaryState(state))
      } catch {
        return problem(502, 'unavailable')
      }
    }

    switch (`${req.method} ${url.pathname}`) {
      case 'POST /probe/set-cookie':
        headers['Set-Cookie'] = `probe=${port}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`
        return json(200, { ok: true })
      case 'GET /probe/echo':
      case 'POST /probe/echo':
        return json(200, { cookieNames: entry.cookieNames, origin, secFetchSite: entry.secFetchSite })
      case 'GET /probe/redirect': {
        const target = url.searchParams.get('to')
        const permitted = new Set([WEB_ORIGIN + '/login/', APP_ORIGIN + '/login/',
          'https://appliance.ss-fixture.test:8447/api/v1/authentication/is_etebase/'])
        if (!permitted.has(target)) return problem(400, 'invalid_redirect')
        res.writeHead(302, { ...headers, Location: target }).end()
        return
      }
      case 'GET ' + AUTH_SESSION:
      case 'DELETE ' + AUTH_SESSION:
      case 'POST /auth/token-exchange':
      case 'POST /auth/refresh':
      case 'POST /account/onboarded':
      case 'GET /subscription':
        return problem(401, 'unauthenticated')
      default:
        return problem(404, 'not_found')
    }
  }
}

const tls = { cert: readFileSync(path.join(values.ca, 'leaf.pem')), key: readFileSync(path.join(values.ca, 'leaf.key')) }
for (const port of [8444, 8446]) {
  createServer(tls, handler(port)).listen(port, '127.0.0.1')
}
