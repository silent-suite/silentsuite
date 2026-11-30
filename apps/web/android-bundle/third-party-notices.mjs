import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const PACKAGE_PATH = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//
const NEXT_VENDOR_PATH = /^dist\/compiled\/([^/]+)\//
const NOTICE_FILE = /^(licen[cs]e|copying|notice|copyright)(?:[._-]|$)/i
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

export function thirdPartyNotices(webRoot, bundledPaths) {
  const sourceFiles = JSON.parse(readFileSync(path.join(webRoot, '.next/android-bundle-sources.json'), 'utf8'))
  const packageRoots = new Map()
  const embeddedNotices = new Map()
  for (const [chunk, resources] of Object.entries(sourceFiles)) {
    if (!bundledPaths.has(`_next/${chunk}`)) continue
    for (const resource of resources) {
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
  const css = [...bundledPaths].filter((name) => name.endsWith('.css'))
  if (css.some((name) => /tailwindcss v\d/.test(readFileSync(path.join(webRoot, 'out', name), 'utf8')))) {
    const require = createRequire(path.join(webRoot, 'package.json'))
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

  const entries = [...packageRoots].map(([root, parent]) => readAttribution(root, parent))
  const sections = [...new Set(entries.map(([header, body]) => `${header}\n\n${body}`))].sort(byName)
  for (const notice of [...embeddedNotices.keys()].sort(byName)) {
    sections.push(readFileSync(path.join(webRoot, 'android-bundle/notices', notice), 'utf8').trimEnd())
  }
  console.log(`android bundle third-party components: ${[...new Set(entries.map(([header]) => header))].sort(byName).join(', ')}`)
  return `${sections.join('\n\n------------------------------------------------------------------------\n\n')}\n`
}
