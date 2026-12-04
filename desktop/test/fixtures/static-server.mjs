#!/usr/bin/env node
// Normal-browser baseline: serves a packaged desktop bundle over real HTTPS at
// its fixture origin, with the same per-page CSP the shell sends. Requests are
// logged so the harness can prove the Electron run never reaches this port.
//
//   node static-server.mjs --bundle <dir> --cert leaf.pem --key leaf.key --port 8443 --log static.jsonl
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import path from 'node:path'
import { parseArgs } from 'node:util'

const { values } = parseArgs({
  options: {
    bundle: { type: 'string' }, cert: { type: 'string' }, key: { type: 'string' },
    port: { type: 'string' }, log: { type: 'string' },
  },
})
const manifest = JSON.parse(readFileSync(path.join(values.bundle, 'manifest.json'), 'utf8'))


createServer({ cert: readFileSync(values.cert), key: readFileSync(values.key) }, (req, res) => {
  const url = new URL(req.url, 'https://placeholder')
  if (values.log) appendFileSync(values.log, `${JSON.stringify({ t: Date.now(), method: req.method, path: url.pathname })}\n`)
  let entry = manifest.files[url.pathname]
  let status = 200
  if (!entry && manifest.files[`${url.pathname}/`]) {
    res.writeHead(308, { Location: `${url.pathname}/${url.search}` }).end()
    return
  }
  if (!entry) { entry = manifest.files[manifest.notFoundPath]; status = 404 }
  const headers = { 'Content-Type': entry.contentType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' }
  if (entry.contentSecurityPolicy) headers['Content-Security-Policy'] = entry.contentSecurityPolicy
  res.writeHead(status, headers).end(req.method === 'HEAD' ? undefined : readFileSync(path.join(values.bundle, entry.asset)))
}).listen(Number(values.port), '127.0.0.1', () => console.log(`static baseline on 127.0.0.1:${values.port}`))
