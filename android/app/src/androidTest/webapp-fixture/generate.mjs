// Writes the fixture bundle that WebAppActivityRuntimeTest serves in place of the
// real web app: ../assets/webapp/manifest.json and the files it names.
//
// Run by hand after changing a fixture input; CI never runs it. Install the
// workspace dependencies first with pnpm install --frozen-lockfile.
//   node android/app/src/androidTest/webapp-fixture/generate.mjs
//
// The format and the page policy are the real bundle's (apps/web/android-bundle).
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  contentSecurityPolicy, inlineScriptHashes, NOTES_MARKDOWN_WORKER, NOTES_MARKDOWN_WORKER_POLICY,
} from '../../../../../apps/web/android-bundle/bundle-contract.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.join(here, '..', 'assets', 'webapp')
const webDir = path.resolve(here, '../../../../../apps/web')

const connectOrigins = ['https://server.silentsuite.io', 'https://api.silentsuite.io']

// The policy lists this script's hash, so it runs.
const hashedInline = '<script>window.fixtureHashedInline = true</script>'
// The policy does not list this one, so it must not run.
const unhashedInline = '<script>window.fixtureUnhashedInline = true</script>'

function page(title, script = '') {
  const head = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${title}</title>\n${hashedInline}\n`
  const rest = `<script src="/probe.js"></script>\n${script}</head>\n<body>\n<p>${title}</p>\n</body>\n</html>\n`
  return {
    html: `${head}${unhashedInline}\n${rest}`,
    scriptHashes: inlineScriptHashes(`${head}${rest}`),
  }
}

async function buildOverlayFixture() {
  const require = createRequire(path.join(webDir, 'package.json'))
  const packageDir = (name) => path.dirname(require.resolve(`${name}/package.json`))
  const { build } = await import(pathToFileURL(require.resolve('vite')).href)
  const hook = readFileSync(path.join(webDir, 'app/lib/use-android-overlay-back.ts'))
  const hookSha = createHash('sha256').update(hook).digest('hex')
  // React, React DOM and their scheduler carry the same MIT notice.
  const reactLicense = readFileSync(path.join(packageDir('react'), 'LICENSE'), 'utf8').trim()
  const result = await build({
    configFile: false,
    root: webDir,
    resolve: { alias: { '@': webDir, 'react-dom': packageDir('react-dom'), react: packageDir('react') } },
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.NEXT_PUBLIC_ANDROID_BUNDLE': '"true"',
    },
    oxc: { jsx: { runtime: 'automatic' } },
    build: {
      lib: { entry: path.join(here, 'overlay-back.tsx'), name: 'OverlayBackFixture', formats: ['iife'] },
      minify: true,
      target: 'chrome105',
      write: false,
    },
  })
  if (result.length !== 1 || result[0].output.length !== 1 || result[0].output[0].type !== 'chunk') {
    throw new Error('Expected one script for the overlay Back fixture')
  }
  return Buffer.from(`/*! Generated overlay-back fixture. Hook SHA-256: ${hookSha}\n\n${reactLicense}\n*/\n` +
    result[0].output[0].code)
}

const frameScript = `<script>
window.addEventListener('message', function (event) {
  if (event.source !== parent || event.origin !== location.origin) return
  const port = window.silentSuiteAndroidSettings
  if (port) {
    port.onmessage = function (reply) { window.fixtureFrameReply = reply.data }
    port.postMessage(event.data)
  }
  parent.postMessage(port ? 'posted from frame' : 'no frame port', location.origin)
})
</script>\n`

const sources = [
  { urlPath: '/login/', extension: '.html', contentType: 'text/html', ...page('fixture start') },
  { urlPath: '/calendar/', extension: '.html', contentType: 'text/html', ...page('fixture second') },
  { urlPath: '/tasks/', extension: '.html', contentType: 'text/html',
    ...page('fixture tasks', '<script defer src="/overlay-back.js"></script>\n') },
  { urlPath: '/contacts/', extension: '.html', contentType: 'text/html', ...page('fixture contacts') },
  { urlPath: '/notes/', extension: '.html', contentType: 'text/html', ...page('fixture notes') },
  { urlPath: '/notes/index.txt', extension: '.txt', contentType: 'text/plain', content: Buffer.from('fixture notes payload') },
  { urlPath: '/_next/static/chunks/note-markdown-probe.feed.js', extension: '.js', contentType: 'text/javascript',
    content: Buffer.from(`
      importScripts('./note-probe-dependency.js');
      const connectOrigin = ${JSON.stringify(connectOrigins[1])};
      const violation = new Promise(resolve => {
        self.addEventListener('securitypolicyviolation', event => {
          if (event.effectiveDirective === 'connect-src' && event.blockedURI.startsWith(connectOrigin)) resolve(true);
        });
      });
      const refused = fetch(connectOrigin + '/.well-known/worker-csp-fixture', { credentials: 'omit' })
        .then(() => false, () => true);
      Promise.all([violation, refused]).then(([blockedByCsp, fetchRefused]) => {
        self.postMessage({ chunk: self.fixtureChunk, blockedByCsp, fetchRefused });
      });
    `.trim() + "\n") },
  { urlPath: '/_next/static/chunks/note-probe-dependency.js', extension: '.js', contentType: 'text/javascript',
    content: Buffer.from("self.fixtureChunk = 'worker chunk ran'") },
  { urlPath: '/settings/android/', extension: '.html', contentType: 'text/html', ...page('fixture settings'),
    cspOverride: ["frame-src 'none'", "frame-src 'self'"] },
  { urlPath: '/settings/channel-test-frame.html', extension: '.html', contentType: 'text/html', ...page('fixture frame', frameScript),
    cspOverride: ["frame-ancestors 'none'", "frame-ancestors 'self'"] },
  { urlPath: '/404.html', extension: '.html', contentType: 'text/html', ...page('fixture not found') },
  { urlPath: '/probe.js', extension: '.js', contentType: 'text/javascript', content: readFileSync(path.join(here, 'probe.js')) },
  { urlPath: '/overlay-back.js', extension: '.js', contentType: 'text/javascript', content: await buildOverlayFixture() },
]

rmSync(outDir, { recursive: true, force: true })
mkdirSync(path.join(outDir, 'files'), { recursive: true })

const files = {}
for (const source of sources) {
  const content = source.content ?? Buffer.from(source.html, 'utf8')
  const sha256 = createHash('sha256').update(content).digest('hex')
  const asset = `files/${sha256}${source.extension}`
  const entry = { asset, contentType: source.contentType, sha256 }
  if (source.html) {
    entry.contentSecurityPolicy = contentSecurityPolicy({
      scriptHashes: source.scriptHashes,
      // As in the real bundle: the sync server also over WebSocket.
      connectSources: [connectOrigins[0], connectOrigins[0].replace('https://', 'wss://'), connectOrigins[1]],
    })
    // Test the listener's own frame check even if a fixture is allowed to embed a same-origin frame.
    if (source.cspOverride) entry.contentSecurityPolicy = entry.contentSecurityPolicy.replace(...source.cspOverride)
  } else if (NOTES_MARKDOWN_WORKER.test(source.urlPath)) {
    entry.contentSecurityPolicy = NOTES_MARKDOWN_WORKER_POLICY
  }
  writeFileSync(path.join(outDir, asset), content)
  files[source.urlPath] = entry
}

const manifest = {
  schemaVersion: 1,
  origin: 'https://app.silentsuite.io',
  startPath: '/login/',
  notFoundPath: '/404.html',
  syncServerOrigin: 'https://server.silentsuite.io',
  connectOrigins,
  files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
}
writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
