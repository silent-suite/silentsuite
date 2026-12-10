import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  hasStaticJavaScriptAttribution, NEXT_GENERATED_MANIFEST, NEXT_NOMODULE, NOTES_MARKDOWN_WORKER,
  STATIC_JAVASCRIPT, WEBPACK_RUNTIME,
} from './bundle-contract.mjs'

const PACKAGE_PATH = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//
const NEXT_VENDOR_PATH = /^dist\/compiled\/([^/]+)\//
const NOTICE_FILE = /^(licen[cs]e|copying|notice|copyright)(?:[._-]|$)/i
const BROWSER_ONLY_SETTINGS = /^app\/\(app\)\/settings\/(account\/(birthdays-setting|change-login-email|language-setting)|experimental\/(appearance-setting|browser-experiments)|security\/delete-account-section)\.tsx$/
const OUTBOUND_CALDAV = 'app/lib/outbound-caldav/'
const BROWSER_ONLY_NOTES = new Set(['app/(app)/notes/NoteContactLinks.tsx', 'app/lib/notes-export.ts'])
const NOTES_WORKER_SOURCE = 'app/(app)/notes/note-markdown-probe.worker.ts'
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
// These files contain code already bundled by their publishers. Bind the
// extra notices to the exact files they cover so an update needs review.
const EMBEDDED_NOTICES = {
  'argon2-webworker/dist/argon2-webworker.js': {
    sha256: 'c40bbe44d4d0f9e485d180726d7dcd81d03b33f6c39723a5d3a69129b3de4501',
    notice: 'argon2-webworker.txt',
  },
  'jszip/dist/jszip.min.js': {
    sha256: 'acc7e41455a80765b5fd9c7ee1b8078a6d160bbbca455aeae854de65c947d59e',
    notice: 'jszip-pako.txt',
  },
  // MapLibre's dist files bundle its runtime dependencies (see below).
  'maplibre-gl/dist/maplibre-gl.mjs': {
    sha256: '3e7652abcc851c11130c2cf8420466a6406fa21005b7dead60c3cbd822daf5f9',
    notice: 'maplibre-murmurhash-js.txt',
  },
  'maplibre-gl/dist/maplibre-gl-worker.mjs': {
    sha256: '03106a5a6e0cff7d459d36f6ca0c3fdea15cfcacec85b5ad19370a49512de598',
    notice: 'maplibre-murmurhash-js.txt',
  },
}

function readAttribution(root, bundledIn = null) {
  const metadataFile = path.join(root, 'package.json')
  const { name, version, license } = existsSync(metadataFile)
    ? JSON.parse(readFileSync(metadataFile, 'utf8')) : { name: path.basename(root) }
  const identity = [name, version].filter(Boolean).join(' ')
  const notices = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && NOTICE_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort(byName)
  if (notices.length === 0) throw new Error(`No licence notice found for bundled code: ${identity}`)
  const body = notices.map((name) => readFileSync(path.join(root, name), 'utf8').trimEnd()).join('\n\n')
  const spdx = license ?? (body.includes('Permission is hereby granted, free of charge') ? 'MIT' : null)
  const header = [identity, spdx, bundledIn && `(included in ${bundledIn})`].filter(Boolean).join(' ')
  return [header, body]
}

export function thirdPartyNotices(webRoot, files) {
  const sourceFiles = JSON.parse(readFileSync(path.join(webRoot, '.next/android-bundle-sources.json'), 'utf8'))
  const require = createRequire(path.join(webRoot, 'package.json'))
  const nextRoot = path.dirname(require.resolve('next/package.json'))
  const packageRoots = new Map()
  const embeddedNotices = new Map()
  const javaScriptAttribution = new Map()
  for (const [urlPath, asset] of Object.entries(files)) {
    if (!urlPath.startsWith('/_next/')) continue
    const chunk = sourceFiles[urlPath.slice('/_next/'.length)]
    const resources = chunk?.resources ?? []
    if (NOTES_MARKDOWN_WORKER.test(urlPath) &&
      (!chunk?.runtime || !resources.includes(path.join(webRoot, NOTES_WORKER_SOURCE)))) {
      throw new Error(`The Notes Markdown worker entry does not contain its runtime and source: ${urlPath}`)
    }
    if (STATIC_JAVASCRIPT.test(urlPath)) {
      let attribution = { source: 'webpack-chunk', resources: resources.length }
      if (NEXT_NOMODULE.test(urlPath)) {
        attribution = { source: 'next-nomodule' }
        packageRoots.set(nextRoot, null)
        embeddedNotices.set('next-nomodule.txt', nextRoot)
      } else if (WEBPACK_RUNTIME.test(urlPath) && chunk?.runtime) {
        attribution = { source: 'webpack-runtime' }
        packageRoots.set(path.join(nextRoot, 'dist/compiled/webpack'), 'Next.js')
      } else if (NEXT_GENERATED_MANIFEST.test(urlPath)) {
        // Next emits these route-data scripts outside its chunk graph.
        const emitted = readFileSync(path.join(webRoot, '.next', urlPath.slice('/_next/'.length)))
        if (createHash('sha256').update(emitted).digest('hex') === asset.sha256) {
          attribution = { source: 'next-generated-manifest' }
          packageRoots.set(nextRoot, null)
        }
      }
      if (!hasStaticJavaScriptAttribution(urlPath, { sha256: asset.sha256, attribution })) {
        throw new Error(`No verified licence attribution for ${urlPath}`)
      }
      javaScriptAttribution.set(urlPath, attribution)
    }
    for (const resource of resources) {
      const relativeResource = path.relative(webRoot, resource)
      if (BROWSER_ONLY_NOTES.has(relativeResource)) {
        throw new Error(`Browser-only Notes code found in ${urlPath}: ${relativeResource}`)
      }
      if (BROWSER_ONLY_SETTINGS.test(relativeResource) || relativeResource.startsWith(OUTBOUND_CALDAV)) {
        throw new Error(`Browser-only Settings code found in ${urlPath}: ${relativeResource}`)
      }
      const resolved = realpathSync(resource)
      const root = PACKAGE_PATH.exec(resolved)?.[1]
      if (!root || statSync(resolved).size === 0) continue
      packageRoots.set(root, null)
      const relative = path.relative(root, resolved)
      const vendor = path.basename(root) === 'next' && NEXT_VENDOR_PATH.exec(relative)?.[1]
      if (vendor) packageRoots.set(path.join(root, 'dist/compiled', vendor), 'Next.js')
      const embedded = EMBEDDED_NOTICES[`${path.basename(root)}/${relative}`]
      if (embedded) {
        const digest = createHash('sha256').update(readFileSync(resolved)).digest('hex')
        if (digest !== embedded.sha256) throw new Error(`Review the embedded licences for ${path.basename(root)}/${relative}`)
        embeddedNotices.set(embedded.notice, root)
      }
    }
  }
  if (packageRoots.size === 0) throw new Error('The Android web bundle has no recorded client dependencies')

  // Tailwind generates CSS rather than a module in the client chunk graph.
  const css = Object.keys(files).filter((name) => name.endsWith('.css'))
  if (css.some((name) => /tailwindcss v\d/.test(readFileSync(path.join(webRoot, 'out', name.slice(1)), 'utf8')))) {
    packageRoots.set(path.dirname(require.resolve('tailwindcss/package.json')), null)
  }

  const jszip = embeddedNotices.get('jszip-pako.txt')
  if (jszip) {
    const fromZip = createRequire(path.join(jszip, 'package.json'))
    const lie = fromZip.resolve('lie/package.json')
    const immediate = createRequire(lie).resolve('immediate/package.json')
    for (const dependency of [lie, immediate, fromZip.resolve('setimmediate/package.json')]) {
      packageRoots.set(path.dirname(dependency), 'JSZip')
    }
  }

  // MapLibre's runtime dependencies carry their own licence files, except murmurhash-js, whose notice is in
  // notices/maplibre-murmurhash-js.txt. Type-only packages add no code.
  const maplibre = embeddedNotices.get('maplibre-murmurhash-js.txt')
  if (maplibre) {
    const { dependencies } = JSON.parse(readFileSync(path.join(maplibre, 'package.json'), 'utf8'))
    for (const name of Object.keys(dependencies).sort(byName)) {
      if (name.startsWith('@types/') || name === 'murmurhash-js') continue
      const root = realpathSync(path.join(path.dirname(maplibre), name))
      if (!packageRoots.has(root)) packageRoots.set(root, 'MapLibre GL JS')
    }
  }

  const entries = [...packageRoots].map(([root, parent]) => readAttribution(root, parent))
  const sections = [...new Set(entries.map(([header, body]) => `${header}\n\n${body}`))].sort(byName)
  for (const notice of [...embeddedNotices.keys()].sort(byName)) {
    sections.push(readFileSync(path.join(webRoot, 'android-bundle/notices', notice), 'utf8').trimEnd())
  }
  console.log(`android bundle third-party components: ${[...new Set(entries.map(([header]) => header))].sort(byName).join(', ')}`)
  return { notices: `${sections.join('\n\n------------------------------------------------------------------------\n\n')}\n`, javaScriptAttribution }
}
