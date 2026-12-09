// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(path.join(__dirname, 'public/sw-cache-cleanup.js'), 'utf8')

/** Runs the worker script against a fake scope and fires its activate event. */
async function activate(remove: (name: string) => Promise<boolean>) {
  let listener: ((event: { waitUntil: (p: Promise<unknown>) => void }) => void) | undefined
  const self = { addEventListener: (type: string, fn: typeof listener) => { if (type === 'activate') listener = fn } }
  runInNewContext(source, { self, caches: { delete: remove } })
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

  it('still activates when a delete rejects', async () => {
    const remove = vi.fn(async (name: string) => { if (name === 'cross-origin') throw new Error('synthetic storage failure'); return true })
    await expect(activate(remove)).resolves.toBeUndefined()
    expect(remove).toHaveBeenCalledWith('apis')
  })
})
