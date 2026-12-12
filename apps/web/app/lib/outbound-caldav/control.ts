import { z } from 'zod'
import {
  byteLength, MAX_SNAPSHOT_BYTES, PublicationError, PUBLISH_FAILURES, SOURCE_FORMAT, SOURCE_KINDS, validHref,
  type PublishFailure, type SourceKind,
} from './kinds'
import type { EncryptedItemWire } from './wire'

const API = '/api/v1/outbound-caldav'
const MAX_CONTROL_BYTES = 4 * 1024 * 1024
const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const timestamp = z.iso.datetime({ offset: true })
const mode = z.enum(['full', 'scheduler'])
const kind = z.enum(SOURCE_KINDS)
const accessLevel = z.enum(['read_only', 'read_write'])
const publishFailure = z.enum(PUBLISH_FAILURES)
export const MAX_SCHEDULER_SOURCES = 8
const source = z.object({ uid: opaque, token: opaque.nullable(), kind: kind.optional(), davPath: z.string().optional() })
const grant = z.object({
  id: opaque, sourceUid: opaque, sourceToken: opaque.nullable(), mode,
  generation: z.number().int().nonnegative(), label: z.string().min(1).max(100), zone: z.string().min(1).max(100),
  phase: z.enum(['unpublished', 'fresh', 'stale', 'conflict']),
  lastPublishedAt: timestamp.nullable(), coverageStart: timestamp.nullable(), coverageEnd: timestamp.nullable(),
  sources: z.array(source).min(1).max(MAX_SCHEDULER_SOURCES).optional(),
  pendingCopies: z.number().int().nonnegative().optional(),
  accessLevel: accessLevel.optional(), publishFailure: publishFailure.nullable().optional(),
}).refine((g) => {
  const sources = g.sources ?? [{ uid: g.sourceUid, token: g.sourceToken }]
  if (sources[0]!.uid !== g.sourceUid || new Set(sources.map((s) => s.uid)).size !== sources.length
    || (sources.length === 1 && sources[0]!.token !== g.sourceToken)
    || sources.some((s) => s.token === null) !== (g.sourceToken === null)) return false
  if (g.accessLevel === undefined) {
    return (g.mode === 'scheduler' || sources.length === 1) && sources.every((s) => s.kind === undefined && s.davPath === undefined)
  }
  if (g.mode === 'scheduler') {
    return g.accessLevel === 'read_write' && sources.every((s) => s.kind === 'events' && s.davPath === undefined)
  }
  return sources.every((s, index) => {
    if (!s.kind) return false
    const name = s.kind === 'events' && sources.length === 1 ? 'full' : `${s.kind}-${index + 1}`
    return s.davPath === `/outbound-caldav/${SOURCE_FORMAT[s.kind].home}/${g.id}/${name}/`
  })
}).transform((g) => ({
  ...g,
  sources: (g.sources ?? [{ uid: g.sourceUid, token: g.sourceToken }]).map((s) => ({ ...s, kind: s.kind ?? 'events' as const })),
  pendingCopies: g.pendingCopies ?? 0,
  accessLevel: g.accessLevel ?? 'read_write' as const,
  publishFailure: g.publishFailure ?? null,
}))

// A legacy server ignores the capability query and omits the per-source DAV paths.
const usesSourceBindings = (g: Grant) => g.mode === 'full' && g.sources[0]?.davPath !== undefined
const binding = z.object({
  href: z.string().max(128), nativeUid: opaque, nativeEtag: opaque, sourceUid: opaque.optional(), sourceKind: kind.optional(),
})
const interval = z.object({ id: opaque, start: timestamp, end: timestamp })
const intent = binding.extend({
  id: opaque, kind: z.enum(['create', 'replace', 'delete']),
  ics: z.string().max(SOURCE_FORMAT.events.maxBytes).nullable().optional(),
  content: z.string().max(SOURCE_FORMAT.notes.maxBytes).nullable().optional(),
  nativeUid: opaque.nullable(), nativeEtag: opaque.nullable(),
  // Full intents expire. Scheduler copy work carries the booking version instead.
  expiresAt: timestamp.optional(), version: z.number().int().positive().optional(),
})
export const MAX_BUSY_INTERVALS = 5000
const grantState = z.object({ grant, full: z.array(binding).max(2000), busy: z.array(interval).max(MAX_BUSY_INTERVALS), work: z.array(intent).max(8) })
  .transform((state, ctx) => {
    const { grant: g } = state
    const scoped = usesSourceBindings(g)
    const scheduler = g.mode === 'scheduler'
    const sources = new Map(g.sources.map((s) => [s.uid, s]))
    function scope(row: Pick<z.infer<typeof binding>, 'href' | 'sourceUid' | 'sourceKind'>) {
      const match = scoped && row.sourceUid ? sources.get(row.sourceUid) : g.sources[0]
      if (!match || !validHref(row.href, match.kind)) return null
      if (scoped ? row.sourceUid !== match.uid || row.sourceKind !== match.kind
        : row.sourceUid !== undefined || row.sourceKind !== undefined) return null
      return { sourceUid: match.uid, sourceKind: match.kind }
    }
    const invalid = () => {
      ctx.addIssue({ code: 'custom', message: 'Invalid share state' })
      return z.NEVER
    }
    const full: FullBinding[] = []
    for (const row of state.full) {
      const source = scope(row)
      if (!source || scheduler) return invalid()
      full.push({ ...row, ...source })
    }
    const work: Intent[] = []
    for (const { ics, content, ...row } of state.work) {
      const source = scope(row)
      const validVersion = scheduler ? row.expiresAt === undefined && row.version !== undefined
        : row.expiresAt !== undefined && row.version === undefined
      if (!source || !validVersion || (scoped ? content === undefined || ics !== undefined : ics === undefined || content !== undefined)) {
        return invalid()
      }
      work.push({ ...row, ...source, content: scoped ? content! : ics! })
    }
    return { ...state, full, work }
  })
const createResult = z.object({ grant, username: opaque, password: z.string().min(1).max(512), davUrl: z.url() })

export type Grant = z.infer<typeof grant>
export type GrantState = z.infer<typeof grantState>
type SourceBinding = { sourceUid: string; sourceKind: SourceKind }
export type FullBinding = Pick<z.infer<typeof binding>, 'href' | 'nativeUid' | 'nativeEtag'> & SourceBinding
export type Intent = Omit<z.infer<typeof intent>, 'ics' | 'content' | 'sourceUid' | 'sourceKind'> & SourceBinding & { content: string | null }
export type BusyInterval = z.infer<typeof interval>
export type GrantSource = Grant['sources'][number]
export type CreateGrant = Pick<Grant, 'label' | 'zone'> & (
  | { mode: 'full' | 'scheduler'; sourceUid: string; busySourceUids?: string[] }
  | { mode: 'full'; sources: Pick<GrantSource, 'uid' | 'kind'>[]; accessLevel?: Grant['accessLevel'] }
)
export type GrantCredentials = z.infer<typeof createResult>
export type Rejection = 'conflict' | 'unsupported' | 'unavailable'

type NativeBinding = Pick<FullBinding, 'sourceUid' | 'nativeUid' | 'nativeEtag'>
export type FullSnapshot = { full: (NativeBinding & { href: string; content: string })[]; skipped?: NativeBinding[] }
export type Snapshot = FullSnapshot | { coverageStart: string; coverageEnd: string; busy: BusyInterval[] }

interface AccountSession { serverUrl: string; authToken: string | null }
export interface ControlScope {
  account: AccountSession
  signal: AbortSignal
  assertCurrent: () => void
}

export class ControlError extends Error {
  constructor(readonly status: number, readonly code?: PublishFailure) {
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

async function boundedJSON(response: Response, maxBytes = MAX_CONTROL_BYTES) {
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
      if (length > maxBytes) throw new ControlError(0)
      result += decoder.decode(value, { stream: true })
    }
  } catch {
    void reader.cancel().catch(() => undefined)
    throw new ControlError(0)
  } finally {
    reader.releaseLock()
  }
}

/** The publish request body. The share cap applies to its serialized JSON, so recipient writes are sized with it too. */
export function publishBody(g: Grant, snapshot: Snapshot) {
  if (!g.sourceToken) throw new ControlError(0)
  const wire = 'full' in snapshot && !usesSourceBindings(g)
    ? { full: snapshot.full.map(({ nativeUid, nativeEtag, href, content }) => ({ nativeUid, nativeEtag, href, ics: content })) }
    : snapshot
  return { generation: g.generation, sourceToken: g.sourceToken, ...wire }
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
      const response = await send(`${origin}${API}${path}?kinds=1`, {
        method, signal: request.signal,
        cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        headers: { Authorization: `Token ${token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      scope.assertCurrent()
      request.signal.throwIfAborted()
      if (!response.ok || (!schema && response.status !== 204)) {
        if (method === 'POST' && path.endsWith('/publish') && [400, 413, 422].includes(response.status)) {
          const data = await boundedJSON(response, 1024).catch(() => undefined)
          const parsed = z.object({ code: publishFailure }).safeParse(data)
          throw new ControlError(response.status, parsed.success ? parsed.data.code : undefined)
        }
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
      return request('/capability', 'GET', z.object({ enabled: z.literal(true), kinds: z.array(kind).max(SOURCE_KINDS.length).optional() }))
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
      const advanced = 'sources' in input
      const extra = advanced ? [] : input.busySourceUids ?? []
      const expected = advanced ? input.sources : [
        { uid: input.sourceUid, kind: 'events' }, ...[...extra].sort().map((uid) => ({ uid, kind: 'events' })),
      ]
      if (!expected.length || expected.length > MAX_SCHEDULER_SOURCES || new Set(expected.map((s) => s.uid)).size !== expected.length
        || (extra.length && input.mode !== 'scheduler')) throw new ControlError(0)
      const body = advanced ? input : {
        sourceUid: input.sourceUid, mode: input.mode, zone: input.zone, label: input.label,
        ...(extra.length ? { busySourceUids: [...extra].sort() } : {}),
      }
      const data = await request('/grants', 'POST', createResult, body)
      const url = new URL(data.davUrl)
      const covered = data.grant.sources
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || data.grant.mode !== input.mode || data.grant.zone !== input.zone
        || (advanced && (!usesSourceBindings(data.grant) || data.grant.accessLevel !== (input.accessLevel ?? 'read_write')))
        || covered.length !== expected.length || !expected.every((s, index) => s.uid === covered[index]!.uid && s.kind === covered[index]!.kind)) {
        throw new ControlError(0)
      }
      return data
    },
    async revoke(id: string) {
      await request(grantPath(id), 'DELETE')
    },
    async publish(g: Grant, snapshot: Snapshot) {
      const body = publishBody(g, snapshot)
      if ('full' in body && byteLength(JSON.stringify(body)) > MAX_SNAPSHOT_BYTES) throw new PublicationError('share_too_large')
      await request(`${grantPath(g.id)}/publish`, 'POST', z.object({ grant }), body)
    },
    async unavailable(g: Grant, reason: PublishFailure) {
      await request(`${grantPath(g.id)}/unavailable`, 'POST', z.object({ grant }), {
        ...version(g), ...(usesSourceBindings(g) ? { reason } : {}),
      })
    },
    async commit(g: Grant, work: Intent, item: EncryptedItemWire) {
      await request(`${workPath(g, work)}/commit`, 'POST', z.object({ committed: z.literal(true) }), {
        ...version(g), item, ...(usesSourceBindings(g) ? { sourceUid: work.sourceUid } : {}),
      })
    },
    async reject(g: Grant, work: Intent, reason: Rejection) {
      await request(`${workPath(g, work)}/reject`, 'POST', rejectResult, {
        generation: g.generation, reason, ...(usesSourceBindings(g) ? { sourceUid: work.sourceUid } : {}),
      })
    },
  }
}

// A rejection's 2xx status confirms the server won its pending-intent CAS.
const rejectResult = z.object({ rejected: z.literal(true) })
export type OwnerControl = ReturnType<typeof createOwnerControl>
