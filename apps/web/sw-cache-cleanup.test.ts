// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(path.join(__dirname, 'public/sw-cache-cleanup.js'), 'utf8')

/** Runs the worker script against a fake scope and fires its activate event. */
async function activate(remove: (name: string) => Promise<boolean>, pages = new Set<string>()) {
  let listener: ((event: { waitUntil: (p: Promise<unknown>) => void }) => void) | undefined
  const self = { addEventListener: (type: string, fn: typeof listener) => { if (type === 'activate') listener = fn } }
  const pagesCache = {
    keys: async () => [...pages].map((url) => new Request(url)),
    delete: async (request: Request) => pages.delete(request.url),
  }
  const caches = { delete: remove, has: async (name: string) => name === 'pages', open: async () => pagesCache }
  runInNewContext(source, { self, caches, URL })
  let pending: Promise<unknown> = Promise.resolve()
  listener!({ waitUntil: (p) => { pending = p } })
  await pending
}

describe('service worker activation cleanup', () => {
  it('deletes the legacy cross-origin and same-origin API caches', async () => {
    const names = new Set(['cross-origin', 'apis', 'images', 'workbox-precache'])
    const remove = vi.fn(async (name: string) => names.delete(name))
    await activate(remove)
    expect(remove.mock.calls).toEqual([['cross-origin'], ['apis']])
    expect([...names]).toEqual(['images', 'workbox-precache'])
  })

  it('drops sync server replies under a base path from "pages" and keeps the pages', async () => {
    const pages = new Set(['https://app.example.invalid/sync/api/v1/collection/', 'https://app.example.invalid/calendar'])
    await activate(vi.fn(async () => true), pages)
    expect([...pages]).toEqual(['https://app.example.invalid/calendar'])
  })

  it('still activates when a delete rejects', async () => {
    const remove = vi.fn(async (name: string) => { if (name === 'cross-origin') throw new Error('synthetic storage failure'); return true })
    await expect(activate(remove)).resolves.toBeUndefined()
    expect(remove).toHaveBeenCalledWith('apis')
  })
})
