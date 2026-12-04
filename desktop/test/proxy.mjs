import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { startFixtures } from './fixtures/start.mjs'
import { APP_ORIGIN, SYNC_A, HOSTED_SYNC, BILLING, WEB_ORIGIN } from './fixtures/origins.mjs'
import { launch, loadPlaywright, options } from './lib.mjs'

const { values: opt } = parseArgs({ options })
mkdirSync(opt.work)
const evidence = {}
const target = new Map([SYNC_A, HOSTED_SYNC, BILLING].map(origin => {
  const url = new URL(origin)
  return [url.host, Number(url.port)]
}))
const fixtures = await startFixtures(opt)
try {
  for (const kind of [process.platform === 'linux' ? 'system-environment' : 'explicit', 'pac']) {
    const report = evidence[kind] = { connects: [], otherRequests: [], pacRequests: 0 }
    const server = createServer((req, res) => {
      if (req.url !== '/fixture.pac') {
        report.otherRequests.push(req.url)
        res.writeHead(403).end()
        return
      }
      report.pacRequests++
      res.writeHead(200, { 'Content-Type': 'application/x-ns-proxy-autoconfig' })
      res.end(`function FindProxyForURL(url, host) { return "PROXY 127.0.0.1:${server.address().port}"; }`)
    })
    server.on('connect', (req, downstream, pending) => {
      report.connects.push(req.url)
      if (!target.has(req.url)) {
        downstream.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      const upstream = connect(target.get(req.url), '127.0.0.1', () => {
        downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.write(pending)
        downstream.pipe(upstream).pipe(downstream)
      })
      downstream.on('error', () => upstream.destroy())
      upstream.on('error', () => downstream.destroy())
      downstream.on('close', () => upstream.destroy())
    })
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    const local = 'http://127.0.0.1:' + server.address().port
    let app
    try {
      const current = await launch({
        playwright: loadPlaywright(opt['node-modules']), electronPath: opt.electron,
        bundle: opt.bundle, userData: path.join(opt.work, kind), home: opt.home,
        args: kind === 'pac' ? ['--proxy-pac-url=' + local + '/fixture.pac'] :
          kind === 'explicit' ? ['--proxy-server=' + local] : [],
        extraEnv: kind === 'system-environment' ? { http_proxy: local, https_proxy: local } : {},
      })
      app = current.app
      report.resolved = await app.evaluate(async ({ BrowserWindow }, origins) => {
        const ses = BrowserWindow.getAllWindows()[0].webContents.session
        return Object.fromEntries(await Promise.all(origins.map(async origin => [origin, await ses.resolveProxy(origin)])))
      }, [APP_ORIGIN, SYNC_A, BILLING])
      await current.page.locator('#password').waitFor()
      report.loginLoaded = true
      report.status = await current.page.evaluate(async urls => Promise.all(urls.map(async url => (await fetch(url, {
        method: url.endsWith('/summary') ? 'POST' : 'GET', credentials: 'omit',
        headers: url.endsWith('/summary') ? { 'Content-Type': 'application/json' } : {},
        body: url.endsWith('/summary') ? '{}' : undefined,
      })).status)), [BILLING + '/subscription/summary', SYNC_A + '/api/v1/authentication/is_etebase/'])
      assert.deepEqual(report.status, [400, 200])
      if (kind === 'pac') assert(report.pacRequests > 0)
      // Give Chromium's startup background services time to make a connection.
      await new Promise(resolve => setTimeout(resolve, 3000))
      assert(!report.connects.includes(new URL(WEB_ORIGIN).host))
      assert(report.connects.every(host => target.has(host)), 'Unexpected HTTPS background traffic')
      assert.deepEqual(report.otherRequests, [], 'Unexpected HTTP background traffic')
      report.passed = [SYNC_A, BILLING].every(origin => report.connects.includes(new URL(origin).host))
      if (report.passed) {
        console.log(kind, 'passed')
      } else {
        report.error = 'Sync and Billing did not both reach the proxy'
        if (kind === 'pac') console.log('pac known gap:', report.error)
        else throw new Error(report.error)
      }
    } catch (error) {
      report.passed = false
      report.error = error.message.slice(0, 500)
      console.error(kind, report.error)
      process.exitCode = 1
    } finally {
      if (app) await app.close()
      await new Promise(resolve => server.close(resolve))
      writeFileSync(path.join(opt.work, 'proxy-results.json'), JSON.stringify(evidence, null, 2))
    }
  }
} finally { await fixtures.stop() }
