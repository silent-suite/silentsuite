import { app, BrowserWindow, protocol, session, shell } from 'electron'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { APP_ORIGIN, APP_SCHEME, browserDestination, isAppUrl } from './destinations.mjs'

const partition = 'persist:silentsuite'
const bundleDir = process.env.SS_DESKTOP_BUNDLE ?? path.join(app.getAppPath(), 'bundle')
const manifest = JSON.parse(readFileSync(path.join(bundleDir, 'manifest.json'), 'utf8'))
const fixture = manifest.config === 'fixture'
const handlerLog = fixture && process.env.SS_DESKTOP_HANDLER_LOG
if (fixture && process.env.SS_DESKTOP_USERDATA) app.setPath('userData', process.env.SS_DESKTOP_USERDATA)

// Leave normal Chromium TLS, CORS and system proxy handling in place.
app.enableSandbox()
for (const name of ['disable-background-networking', 'disable-component-update', 'disable-domain-reliability',
  'disable-component-extensions-with-background-pages', 'no-pings']) {
  app.commandLine.appendSwitch(name)
}
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

function log(entry) {
  if (handlerLog) appendFileSync(handlerLog, JSON.stringify(entry) + '\n')
  if (entry.kind.endsWith('-denied')) console.warn(entry.kind)
}

function serveBundled({ url: target, method }) {
  const url = new URL(target)
  if (!isAppUrl(url)) return new Response(null, { status: 404 })
  if (method !== 'GET' && method !== 'HEAD') return new Response(null, { status: 405 })

  // Next emits links with and without a trailing slash. Serve both directly
  // so the only files the scheme can resolve are those in the manifest.
  const key = [url.pathname, url.pathname + '/'].find(candidate => Object.hasOwn(manifest.files, candidate))
  const status = key ? 200 : 404
  const entry = manifest.files[key ?? manifest.notFoundPath]
  if (!entry || !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      !/^files\/[a-f0-9]{64}\.[a-z0-9]+$/.test(entry.asset) ||
      !entry.asset.startsWith(`files/${entry.sha256}.`)) {
    return new Response(null, { status: 500 })
  }

  let body
  try {
    body = readFileSync(path.join(bundleDir, entry.asset))
  } catch {
    return new Response(null, { status: 500 })
  }
  if (createHash('sha256').update(body).digest('hex') !== entry.sha256) {
    log({ kind: 'local', path: url.pathname, status: 500 })
    return new Response(null, { status: 500 })
  }

  const headers = { 'Content-Type': entry.contentType, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }
  if (entry.contentSecurityPolicy) headers['Content-Security-Policy'] = entry.contentSecurityPolicy
  log({ kind: 'local', path: url.pathname, status })
  return new Response(method === 'HEAD' ? null : body, { status, headers })
}

function createWindow(openExternal = url => shell.openExternal(url)) {
  const window = new BrowserWindow({
    width: 1280,
    height: 900,
    show: !fixture || process.env.SS_DESKTOP_HIDDEN !== '1',
    webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  })
  const contents = window.webContents
  const guard = event => {
    const url = URL.parse(event.url)
    if (url && isAppUrl(url)) return
    event.preventDefault()
    log({ kind: 'navigation-denied' })
  }
  contents.on('will-frame-navigate', guard)
  contents.on('will-redirect', guard)
  contents.setWindowOpenHandler(({ url }) => {
    const target = browserDestination(url, manifest.browserDestinations)
    if (target) {
      // Only a sanitized URL crosses into the system browser. Popup creation
      // is denied even when the external launch succeeds.
      Promise.resolve().then(() => openExternal(target)).catch(() => {
        console.warn('external-open-failed')
      })
    } else {
      log({ kind: 'external-open-denied' })
    }
    return { action: 'deny' }
  })
  window.loadURL(APP_ORIGIN + manifest.startPath).catch(() => console.error('desktop-page-load-failed'))
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.whenReady().then(() => {
    const desktop = session.fromPartition(partition)
    // Clearing the default dictionary list also cancels Chromium's queued
    // dictionary load. Disabling renderer spellcheck alone leaves it running.
    desktop.setSpellCheckerLanguages([])
    desktop.setSpellCheckerEnabled(false)
    desktop.setPermissionCheckHandler(() => false)
    desktop.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    desktop.setDevicePermissionHandler(() => false)
    desktop.protocol.handle(APP_SCHEME, serveBundled)
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  }).catch(() => {
    console.error('desktop-startup-failed')
    app.exit(1)
  })
  app.on('window-all-closed', () => app.quit())
}
