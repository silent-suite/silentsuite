import { z } from 'zod'
import type { EncryptedItemWire } from './wire'

const API = '/api/v1/outbound-caldav'
const MAX_CONTROL_BYTES = 4 * 1024 * 1024
const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const href = z.string().regex(/^[A-Za-z0-9._~-]{1,124}\.ics$/)
const timestamp = z.iso.datetime({ offset: true })
const mode = z.enum(['full', 'scheduler'])
export const MAX_SCHEDULER_SOURCES = 8
const source = z.object({ uid: opaque, token: opaque.nullable() })
const grant = z.object({
  id: opaque, sourceUid: opaque, sourceToken: opaque.nullable(), mode,
  generation: z.number().int().nonnegative(), label: z.string().min(1).max(100), zone: z.string().min(1).max(100),
  phase: z.enum(['unpublished', 'fresh', 'stale', 'conflict']),
  lastPublishedAt: timestamp.nullable(), coverageStart: timestamp.nullable(), coverageEnd: timestamp.nullable(),
  sources: z.array(source).min(1).max(MAX_SCHEDULER_SOURCES).optional(),
  pendingCopies: z.number().int().nonnegative().optional(),
}).refine((g) => !g.sources || (g.sources[0]!.uid === g.sourceUid && new Set(g.sources.map((s) => s.uid)).size === g.sources.length
  && (g.mode === 'scheduler' || g.sources.length === 1) && (g.sources.length > 1 || g.sources[0]!.token === g.sourceToken)))
  // A server without multi-calendar support reports only the destination.
  .transform((g) => ({ ...g, sources: g.sources ?? [{ uid: g.sourceUid, token: g.sourceToken }], pendingCopies: g.pendingCopies ?? 0 }))
const binding = z.object({ href, nativeUid: opaque, nativeEtag: opaque })
const interval = z.object({ id: opaque, start: timestamp, end: timestamp })
const intent = z.object({
  id: opaque, kind: z.enum(['create', 'replace', 'delete']), href,
  ics: z.string().max(128 * 1024).nullable(), nativeUid: opaque.nullable(), nativeEtag: opaque.nullable(),
  // Full-access intents expire; scheduler copy work is durable and carries the booking version instead.
  expiresAt: timestamp.optional(), version: z.number().int().positive().optional(),
})
export const MAX_BUSY_INTERVALS = 5000
const grantState = z.object({ grant, full: z.array(binding).max(2000), busy: z.array(interval).max(MAX_BUSY_INTERVALS), work: z.array(intent).max(8) })
  .refine((s) => s.work.every((w) => s.grant.mode === 'scheduler'
    ? w.expiresAt === undefined && w.version !== undefined
    : w.expiresAt !== undefined && w.version === undefined))
const createResult = z.object({ grant, username: opaque, password: z.string().min(1).max(512), davUrl: z.url() })

export type Grant = z.infer<typeof grant>
export type GrantState = z.infer<typeof grantState>
export type Intent = z.infer<typeof intent>
export type FullBinding = z.infer<typeof binding>
export type BusyInterval = z.infer<typeof interval>
export type GrantSource = Grant['sources'][number]
/** `busySourceUids` adds busy-only calendars to a scheduler share; the destination is `sourceUid`. */
export type CreateGrant = Pick<Grant, 'sourceUid' | 'mode' | 'label' | 'zone'> & { busySourceUids?: string[] }
export type GrantCredentials = z.infer<typeof createResult>
export type Rejection = 'conflict' | 'unsupported' | 'unavailable'

export type Snapshot = { full: (FullBinding & { ics: string })[] }
  | { coverageStart: string; coverageEnd: string; busy: BusyInterval[] }

interface AccountSession { serverUrl: string; authToken: string | null }
export interface ControlScope {
  account: AccountSession
  signal: AbortSignal
  assertCurrent: () => void
}

export class ControlError extends Error {
  constructor(readonly status: number) {
    super('External calendar sharing request failed')
  }
}

export function verifiedNativeOrigin(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash && parsed.pathname === '/') {
      return parsed.origin
    }
  } catch {
    // Invalid native endpoints are ineligible.
  }
  return null
}

function grantPath(id: string) {
  return `/grants/${opaque.parse(id)}`
}

async function boundedJSON(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new ControlError(0)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let length = 0
  let result = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(result + decoder.decode()) as unknown
      length += value.byteLength
      if (length > MAX_CONTROL_BYTES) throw new ControlError(0)
      result += decoder.decode(value, { stream: true })
    }
  } catch {
    void reader.cancel().catch(() => undefined)
    throw new ControlError(0)
  } finally {
    reader.releaseLock()
  }
}

export function createOwnerControl(scope: ControlScope, send: typeof fetch = (...args) => fetch(...args)) {
  const origin = verifiedNativeOrigin(scope.account.serverUrl)

  async function request<T>(path: string, method: 'GET' | 'POST' | 'DELETE', schema?: z.ZodType<T>, body?: unknown): Promise<T> {
    scope.assertCurrent()
    scope.signal.throwIfAborted()
    const token = scope.account.authToken
    if (!origin || verifiedNativeOrigin(scope.account.serverUrl) !== origin || !token || !/^[\x21-\x7e]{1,512}$/.test(token)) {
      throw new ControlError(0)
    }
    const request = new AbortController()
    const abort = () => request.abort()
    scope.signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, 8_000)
    try {
      const response = await send(`${origin}${API}${path}`, {
        method, signal: request.signal,
        cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { Authorization: `Token ${token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      scope.assertCurrent()
      request.signal.throwIfAborted()
      if (!response.ok || (!schema && response.status !== 204)) {
        void response.body?.cancel().catch(() => undefined)
        throw new ControlError(response.status)
      }
      if (!schema) return undefined as T
      const data = await boundedJSON(response)
      scope.assertCurrent()
      request.signal.throwIfAborted()
      const parsed = schema.safeParse(data)
      if (!parsed.success) throw new ControlError(0)
      return parsed.data
    } finally {
      clearTimeout(timer)
      scope.signal.removeEventListener('abort', abort)
    }
  }

  function version(g: Grant) {
    if (!g.sourceToken) throw new ControlError(0)
    return { generation: g.generation, sourceToken: g.sourceToken }
  }

  function workPath(g: Grant, work: Intent) {
    return `${grantPath(g.id)}/work/${opaque.parse(work.id)}`
  }

  return {
    async capability() {
      await request('/capability', 'GET', z.object({ enabled: z.literal(true) }))
      return true
    },
    async sources() {
      return (await request('/sources', 'GET', z.object({ sourceUids: z.array(opaque).max(5000) }))).sourceUids
    },
    async list() {
      return (await request('/grants', 'GET', z.object({ grants: z.array(grant).max(16) }))).grants
    },
    async state(id: string) {
      const state = await request(`${grantPath(id)}/state`, 'GET', grantState)
      if (state.grant.id !== id) throw new ControlError(0)
      return state
    },
    async create(input: CreateGrant): Promise<GrantCredentials> {
      const extra = input.busySourceUids ?? []
      if (extra.length && (input.mode !== 'scheduler' || extra.length >= MAX_SCHEDULER_SOURCES
        || new Set([input.sourceUid, ...extra]).size !== extra.length + 1)) throw new ControlError(0)
      const body = extra.length ? { ...input, busySourceUids: [...extra].sort() } : { sourceUid: input.sourceUid, mode: input.mode, zone: input.zone, label: input.label }
      const data = await request('/grants', 'POST', createResult, body)
      const url = new URL(data.davUrl)
      const covered = data.grant.sources.map((s) => s.uid)
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || data.grant.sourceUid !== input.sourceUid || data.grant.mode !== input.mode || data.grant.zone !== input.zone
        || covered.length !== extra.length + 1 || !extra.every((uid) => covered.includes(uid))) throw new ControlError(0)
      return data
    },
    async revoke(id: string) {
      await request(grantPath(id), 'DELETE')
    },
    async publish(g: Grant, snapshot: Snapshot) {
      await request(`${grantPath(g.id)}/publish`, 'POST', z.object({ grant }), { ...version(g), ...snapshot })
    },
    async unavailable(g: Grant) {
      await request(`${grantPath(g.id)}/unavailable`, 'POST', z.object({ grant }), version(g))
    },
    async commit(g: Grant, work: Intent, item: EncryptedItemWire) {
      await request(`${workPath(g, work)}/commit`, 'POST', z.object({ committed: z.literal(true) }), { ...version(g), item })
    },
    async reject(g: Grant, work: Intent, reason: Rejection) {
      await request(`${workPath(g, work)}/reject`, 'POST', rejectResult, { generation: g.generation, reason })
    },
  }
}

// A rejection's 2xx status confirms the server won its pending-intent CAS.
const rejectResult = z.object({ rejected: z.literal(true) })
export type OwnerControl = ReturnType<typeof createOwnerControl>
