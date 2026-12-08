import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  contentSecurityPolicy, hasStaticJavaScriptAttribution, inlineScriptHashes, isBundledPath,
  NEXT_NOMODULE_SHA256, NOTES_MARKDOWN_WORKER, NOTES_MARKDOWN_WORKER_POLICY, urlPathFor,
} from './bundle-contract.mjs'

test('the Android runtime Back fixture is built from the current production hook', () => {
  const assets = new URL('../../../android/app/src/androidTest/assets/webapp/', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', assets), 'utf8'))
  const entry = manifest.files['/overlay-back.js']
  const script = readFileSync(new URL(entry.asset, assets))
  const hook = readFileSync(new URL('../app/lib/use-android-overlay-back.ts', import.meta.url))
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
  assert.equal(digest(script), entry.sha256)
  assert.ok(script.toString('utf8').startsWith(`/*! Generated overlay-back fixture. Hook SHA-256: ${digest(hook)}\n`),
    'Regenerate with node android/app/src/androidTest/webapp-fixture/generate.mjs')
})

test('bundled scripts need module sources or a matching explicit attribution', () => {
  const chunk = '/_next/static/chunks/1-123abc.js'
  const polyfills = '/_next/static/chunks/polyfills-123abc.js'
  const runtime = '/_next/static/chunks/webpack-123abc.js'
  const manifest = '/_next/static/android-bundle/_buildManifest.js'
  assert.equal(hasStaticJavaScriptAttribution(chunk, {}), false)
  assert.equal(hasStaticJavaScriptAttribution(chunk, { attribution: { source: 'webpack-chunk', resources: 0 } }), false)
  assert.equal(hasStaticJavaScriptAttribution(chunk, { attribution: { source: 'webpack-chunk', resources: 1 } }), true)
  assert.equal(hasStaticJavaScriptAttribution(chunk, { attribution: { source: 'webpack-runtime' } }), false)
  assert.equal(hasStaticJavaScriptAttribution(runtime, {}), false)
  assert.equal(hasStaticJavaScriptAttribution(runtime, { attribution: { source: 'webpack-runtime' } }), true)
  const nextPolyfills = { sha256: NEXT_NOMODULE_SHA256, attribution: { source: 'next-nomodule' } }
  assert.equal(hasStaticJavaScriptAttribution(polyfills, nextPolyfills), true)
  assert.equal(hasStaticJavaScriptAttribution(polyfills, { ...nextPolyfills, sha256: 'different' }), false)
  assert.equal(hasStaticJavaScriptAttribution(manifest, { attribution: { source: 'next-generated-manifest' } }), true)
})

test('only the exact login, data and Settings routes and payloads are bundled', () => {
  for (const kept of [
    'index.html', 'index.txt', '404.html', '404/index.html', 'login/index.html', 'login/index.txt',
    'calendar/index.html', 'tasks/index.html', 'tasks/index.txt', 'contacts/index.html', 'contacts/index.txt',
    'notes/index.html', 'notes/index.txt',
    'settings/index.html', 'settings/index.txt',
    ...['account', 'security', 'sharing', 'experimental', 'android'].flatMap(page => [
      `settings/${page}/index.html`, `settings/${page}/index.txt`,
    ]),
    'favicon.ico', 'logo-shield.svg', 'manifest.json',
  ]) {
    assert.equal(isBundledPath(kept), true, kept)
  }
  for (const left of [
    'signup/index.html', 'signup/plan/index.html', 'verify-email/index.html', 'confirm-login-email/index.html',
    'admin/index.html', 'settings/subscription/index.html', 'settings/subscription/index.txt',
    'settings/external-sharing/index.html', 'settings/external-sharing/index.txt',
    'settings/language/index.html', 'settings/language/index.txt',
    'settings/report/index.html', 'settings/report/index.txt',
    'settings/security/unknown/index.html', 'settings/unknown/index.txt', 'tasks/other/index.html',
    'notes/other/index.html', 'notes/other/index.txt', 'offline/index.html', 'offline.html', 'oauth/callback/index.html',
    'channel-icons/x.png',
  ]) {
    assert.equal(isBundledPath(left), false, left)
  }
})

test('route code of left-out pages stays out, shared code stays in', () => {
  const chunk = (route) => `_next/static/chunks/app/${route}`
  for (const kept of [
    'layout-1.js', 'error-1.js', '(app)/layout-1.js', '_not-found/page-1.js',
    '(auth)/login/page-1.js', '(app)/calendar/page-1.js', '(app)/tasks/page-1.js',
    '(app)/tasks/error-1.js', '(app)/contacts/page-1.js', '(app)/contacts/error-1.js', '(app)/notes/page-1.js',
    '(app)/settings/layout-1.js', '(app)/settings/page-1.js',
    ...['account', 'security', 'sharing', 'experimental', 'android'].map(page => `(app)/settings/${page}/page-1.js`),
  ]) {
    assert.equal(isBundledPath(chunk(kept)), true, kept)
  }
  for (const left of [
    '(app)/settings/language/page-1.js', '(app)/settings/subscription/page-1.js', '(app)/settings/security/unknown/page-1.js',
    '(app)/settings/external-sharing/page-1.js', '(app)/settings/report/page-1.js',
    '(app)/notes/other/page-1.js', '(app)/settings/export/page-1.js',
    '(auth)/signup/page-1.js', '(app)/admin/page-1.js', 'offline/page-1.js',
  ]) {
    assert.equal(isBundledPath(chunk(left)), false, left)
  }
  assert.equal(isBundledPath('_next/static/chunks/123-abc.js'), true)
  assert.equal(isBundledPath('_next/static/css/a.css'), true)
  assert.equal(isBundledPath('_next/static/chunks/123-abc.js.map'), false)
})

test('the Android webpack resolver replaces browser-only component imports', async (t) => {
  const previous = process.env.SILENTSUITE_ANDROID_BUNDLE
  process.env.SILENTSUITE_ANDROID_BUNDLE = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.SILENTSUITE_ANDROID_BUNDLE
    else process.env.SILENTSUITE_ANDROID_BUNDLE = previous
  })

  const require = createRequire(import.meta.url)
  const webDir = fileURLToPath(new URL('..', import.meta.url))
  const nextWebpack = require('next/dist/compiled/webpack/webpack')
  nextWebpack.init()
  const { webpack } = nextWebpack
  const config = require('../next.config.js')
  const { JsConfigPathsPlugin } = require('next/dist/build/webpack/plugins/jsconfig-paths-plugin')
  const { paths } = require('../tsconfig.json').compilerOptions
  const { resolve } = config.webpack({ context: webDir, resolve: { alias: {} }, plugins: [] }, {
    webpack, config, isServer: false, dev: false,
  })
  const compiler = webpack({
    mode: 'none',
    resolve: {
      ...resolve,
      extensions: ['.tsx'],
      plugins: [new JsConfigPathsPlugin(paths, { baseUrl: webDir, isImplicit: true })],
    },
  })
  const resolver = compiler.resolverFactory.get('normal', { fileSystem: compiler.inputFileSystem })
  const resolveImport = promisify(resolver.resolve.bind(resolver))
  const stub = join(webDir, 'android-bundle', 'hidden-settings.tsx')

  for (const modulePath of [
    'app/(app)/notes/NoteContactLinks',
    'app/(app)/settings/account/birthdays-setting',
    'app/(app)/settings/account/change-login-email',
    'app/(app)/settings/account/language-setting',
    'app/(app)/settings/experimental/appearance-setting',
    'app/(app)/settings/experimental/browser-experiments',
    'app/(app)/settings/security/delete-account-section',
    'app/lib/outbound-caldav/mount',
    'app/lib/outbound-caldav/settings-entry',
    'app/lib/outbound-caldav/sharing-page',
  ]) {
    const importer = join(webDir, dirname(modulePath))
    for (const request of [`@/${modulePath}`, `./${basename(modulePath)}`]) {
      assert.equal(await resolveImport({}, importer, request, {}), stub, request)
    }
  }
})

test('only the named Notes worker entry selects the fixed worker policy', () => {
  const entry = '/_next/static/chunks/note-markdown-probe.123abc.js'
  assert.equal(isBundledPath(entry.slice(1)), true)
  assert.match(entry, NOTES_MARKDOWN_WORKER)
  assert.doesNotMatch('/_next/static/chunks/123-123abc.js', NOTES_MARKDOWN_WORKER)
  assert.doesNotMatch('/_next/static/chunks/app/(app)/notes/page-123abc.js', NOTES_MARKDOWN_WORKER)
  assert.equal(NOTES_MARKDOWN_WORKER_POLICY, "default-src 'none'; script-src 'self'")
})

test('no service worker file is bundled', () => {
  for (const worker of ['sw.js', 'sw-cache-cleanup.js', 'workbox-1a2b.js', 'fallback-xyz.js', 'swe-worker-1.js', 'notification-worker.js']) {
    assert.equal(isBundledPath(worker), false, worker)
  }
})

test('files answer the URL a static host would give them', () => {
  assert.equal(urlPathFor('index.html'), '/')
  assert.equal(urlPathFor('calendar/index.html'), '/calendar/')
  assert.equal(urlPathFor('calendar/index.txt'), '/calendar/index.txt')
  assert.equal(urlPathFor('404.html'), '/404.html')
  assert.equal(urlPathFor('_next/static/css/a.css'), '/_next/static/css/a.css')
})

test('inline scripts are hashed; external and empty ones are not', () => {
  const html = '<script src="/a.js"></script><script>one()</script><script id="x">two()</script><script>one()</script><script async src="/b.js"></script><script></script>'
  const hash = (body) => `'sha256-${createHash('sha256').update(body).digest('base64')}'`
  assert.deepEqual(inlineScriptHashes(html), [hash('one()'), hash('two()')])
})

test('the page policy runs bundled scripts only and reaches the named servers only', () => {
  const policy = contentSecurityPolicy({ scriptHashes: ["'sha256-abc='"], connectSources: ['https://server.example', 'wss://server.example'] })
  const directives = Object.fromEntries(policy.split('; ').map((directive) => [directive.split(' ')[0], directive.split(' ').slice(1)]))
  assert.deepEqual(directives['default-src'], ["'none'"])
  assert.deepEqual(directives['script-src'], ["'self'", "'wasm-unsafe-eval'", "'sha256-abc='"])
  assert.deepEqual(directives['connect-src'], ["'self'", 'data:', 'https://server.example', 'wss://server.example'])
  assert.deepEqual(directives['frame-src'], ["'none'"])
  assert.deepEqual(directives['frame-ancestors'], ["'none'"])
  assert.deepEqual(directives['object-src'], ["'none'"])
  assert.deepEqual(directives['base-uri'], ["'none'"])
  assert.equal(policy.includes("'unsafe-eval'"), false)
})
