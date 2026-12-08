import { z } from 'zod'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'

// Native exposes this object with WebViewCompat.addWebMessageListener. Both
// directions carry JSON strings. IDs are UUIDs, args are always an object, and
// successful writes/actions return null unless they return a handoff attempt.
export const ANDROID_SETTINGS_BRIDGE = 'silentSuiteAndroidSettings'
export const ANDROID_SETTINGS_VERSION = 1
export const ANDROID_SETTINGS_REQUEST_BYTES = 4096
export const ANDROID_SETTINGS_REPLY_BYTES = 8192

export const integrationTypes = ['calendar', 'contacts', 'tasks'] as const
export const integrationModes = ['both', 'androidOnly', 'webOnly'] as const
export const notesNetworkPolicies = ['wifiOnly', 'any'] as const
export const themeModes = ['system', 'light', 'dark'] as const
export const syncIntervals = [-1, 900, 1800, 3600, 7200, 14400, 86400] as const

type Integration = typeof integrationTypes[number]
type IntegrationMode = typeof integrationModes[number]
type NotesNetwork = typeof notesNetworkPolicies[number]
type Theme = typeof themeModes[number]
type SyncInterval = typeof syncIntervals[number]
type NoArgs = Record<string, never>

export interface AndroidSettingsArgs {
  readPresentation: NoArgs
  readDeviceSettings: NoArgs
  readAccountSettings: NoArgs
  readBirthdaysState: NoArgs
  openSyncOverview: NoArgs
  openAccountPicker: NoArgs
  addAccount: NoArgs
  openSubscription: NoArgs
  setUseWebHome: { enabled: boolean }
  reviewWebAppData: NoArgs
  syncNativeNotesForHandoff: NoArgs
  beginNotesHandoff: { owner: 'native' | 'web' }
  settleWebNotesHandoff: { attemptId: string; result: 'clean' | 'blocked' }
  setNotesEnabled: { enabled: boolean }
  setNotesAutomaticNetwork: { policy: NotesNetwork }
  setNotesSyncNowNetwork: { policy: NotesNetwork }
  setBirthdaysEnabled: { enabled: boolean }
  setWidgetsEnabled: { enabled: boolean }
  setSystemSync: { type: Integration; mode: IntegrationMode }
  openIntegrationPermissions: { type: Integration }
  setSyncInterval: { seconds: SyncInterval }
  setSyncWifiOnly: { enabled: boolean }
  clearLegacyWifiNetwork: NoArgs
  setPreferTasksOrg: { enabled: boolean }
  openNotificationSettings: NoArgs
  setChangeNotifications: { enabled: boolean }
  setTheme: { mode: Theme }
  resetHints: NoArgs
  recoverDeletedContacts: NoArgs
  openUnsyncedNotes: NoArgs
  reportProblem: NoArgs
  setNativeProxy: { enabled: boolean; endpoint?: { host: string; port: number } }
  setDistrustSystemCertificates: { enabled: boolean }
  resetCertificates: NoArgs
  setLogToFile: { enabled: boolean }
  setVerboseLogging: { enabled: boolean }
  openSchedulingDiagnostics: NoArgs
  openDebugInfo: NoArgs
  reviewRemoveAccount: NoArgs
}

export type AndroidSettingsOperation = keyof AndroidSettingsArgs
export type AndroidSettingsCommand<O extends AndroidSettingsOperation = AndroidSettingsOperation> = {
  [K in O]: { operation: K; args: AndroidSettingsArgs[K] }
}[O]
export type AndroidSettingsRequest<O extends AndroidSettingsOperation = AndroidSettingsOperation> =
  AndroidSettingsCommand<O> & { version: 1; id: string }

const notesEditor = z.enum(['native', 'web', 'transition'])
const birthdaysBlockCodes = ['contactsSyncPaused', 'contactsSyncEnabling'] as const
const integration = z.object({
  mode: z.enum(integrationModes),
  availability: z.enum(['ready', 'waiting', 'permissionRequired', 'unavailable']),
  automatic: z.boolean(),
}).strict()

export const androidSettingsReadResults = {
  readPresentation: z.object({
    calendar: z.boolean(), tasks: z.boolean(), contacts: z.boolean(), notesEditor,
  }).strict(),
  readDeviceSettings: z.object({
    preferTasksOrg: z.boolean(),
    notificationsAllowed: z.boolean(),
    showChangeNotification: z.boolean(),
    theme: z.enum(themeModes),
    proxyEnabled: z.boolean(),
    proxyConfigured: z.boolean(),
    distrustSystemCertificates: z.boolean(),
    canResetCertificates: z.boolean(),
    logToFile: z.boolean(),
    verboseLogging: z.boolean(),
  }).strict(),
  readBirthdaysState: z.object({
    enabled: z.boolean().nullable(),
    blockedBy: z.enum(birthdaysBlockCodes).nullable(),
  }).strict(),
  readAccountSettings: z.object({
    matchesBoundAccount: z.boolean(),
    useWebHome: z.boolean(),
    activeConsent: z.boolean(),
    hasEarlierWebData: z.boolean(),
    notesEditor,
    notesEnabled: z.boolean(),
    notesAutomaticNetwork: z.enum(notesNetworkPolicies),
    notesSyncNowNetwork: z.enum(notesNetworkPolicies),
    widgetsEnabled: z.boolean(),
    calendarWidgetsAvailable: z.boolean(),
    integrations: z.object({ calendar: integration, contacts: integration, tasks: integration }).strict(),
    syncInterval: z.union([z.literal(-1), z.literal(900), z.literal(1800), z.literal(3600), z.literal(7200), z.literal(14400), z.literal(86400)]),
    syncWifiOnly: z.boolean(),
    hasLegacyWifiNetwork: z.boolean(),
    canRecoverDeletedContacts: z.boolean(),
    hasUnsyncedNotes: z.boolean(),
    canRemoveAccount: z.boolean(),
  }).strict(),
}

const androidSettingsResults = {
  ...androidSettingsReadResults,
  // Web → native returns the token that the bound view must settle.
  beginNotesHandoff: z.object({ attemptId: z.string().uuid() }).strict().nullable(),
}
type OperationWithResult = keyof typeof androidSettingsResults
export type AndroidSettingsResult<O extends AndroidSettingsOperation> =
  O extends OperationWithResult ? z.infer<typeof androidSettingsResults[O]> : null
export type AndroidDeviceSettings = AndroidSettingsResult<'readDeviceSettings'>
export type AndroidAccountSettings = AndroidSettingsResult<'readAccountSettings'>

const errorCode = z.enum(['invalid', 'unavailable', 'stale', 'cancelled', 'failed', 'blocked', 'webNotes', ...birthdaysBlockCodes])
export type AndroidSettingsErrorCode = z.infer<typeof errorCode>
const envelope = { version: z.literal(ANDROID_SETTINGS_VERSION), id: z.string().uuid() }
const replySchema = z.discriminatedUnion('ok', [
  z.object({ ...envelope, ok: z.literal(true), result: z.unknown() }).strict(),
  z.object({ ...envelope, ok: z.literal(false), error: errorCode }).strict(),
])
export type AndroidSettingsReply = z.infer<typeof replySchema>

export class AndroidSettingsError extends Error {
  constructor(public readonly code: AndroidSettingsErrorCode) {
    super(code)
  }
}

interface AndroidMessagePort {
  postMessage(message: string): void
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

export interface AndroidSettingsClient {
  request<O extends AndroidSettingsOperation>(command: AndroidSettingsCommand<O>): Promise<AndroidSettingsResult<O>>
  close(): void
}

/** A document-owned client. Each settings mount closes its requests on exit. */
export function connectAndroidSettings(): AndroidSettingsClient | null {
  if (!isAndroidBundle || typeof window === 'undefined') return null
  const port = (window as Window & { [ANDROID_SETTINGS_BRIDGE]?: AndroidMessagePort })[ANDROID_SETTINGS_BRIDGE]
  if (typeof port?.postMessage !== 'function' || typeof port.addEventListener !== 'function' ||
    typeof port.removeEventListener !== 'function') return null

  const epoch = getAccountEpoch()
  let closed = false
  const pending = new Map<string, (reply: AndroidSettingsReply | AndroidSettingsError) => void>()
  const onMessage = (event: MessageEvent) => {
    if (typeof event.data !== 'string' || event.data.length > ANDROID_SETTINGS_REPLY_BYTES) return
    try {
      if (new TextEncoder().encode(event.data).length > ANDROID_SETTINGS_REPLY_BYTES) return
      const parsed = replySchema.safeParse(JSON.parse(event.data))
      if (parsed.success) pending.get(parsed.data.id)?.(parsed.data)
    } catch {
      // A malformed reply never settles a request.
    }
  }
  const close = () => {
    if (closed) return
    closed = true
    port.removeEventListener('message', onMessage)
    window.removeEventListener('pagehide', close)
    for (const complete of pending.values()) complete(new AndroidSettingsError('stale'))
  }
  port.addEventListener('message', onMessage)
  window.addEventListener('pagehide', close)

  return {
    async request<O extends AndroidSettingsOperation>(command: AndroidSettingsCommand<O>) {
      if (closed || !isCurrentAccountEpoch(epoch)) throw new AndroidSettingsError('stale')
      const id = crypto.randomUUID()
      const request: AndroidSettingsRequest<O> = { version: ANDROID_SETTINGS_VERSION, id, ...command }
      const raw = JSON.stringify(request)
      if (new TextEncoder().encode(raw).length > ANDROID_SETTINGS_REQUEST_BYTES) {
        throw new AndroidSettingsError('invalid')
      }
      const result = await new Promise<unknown>((resolve, reject) => {
        const complete = (reply: AndroidSettingsReply | AndroidSettingsError) => {
          pending.delete(id)
          clearTimeout(timeout)
          if (reply instanceof AndroidSettingsError) reject(reply)
          else if (closed || !isCurrentAccountEpoch(epoch)) reject(new AndroidSettingsError('stale'))
          else if (!reply.ok) reject(new AndroidSettingsError(reply.error))
          else resolve(reply.result)
        }
        const timeout = setTimeout(() => complete(new AndroidSettingsError('unavailable')), 60_000)
        pending.set(id, complete)
        try {
          port.postMessage(raw)
        } catch {
          complete(new AndroidSettingsError('unavailable'))
        }
      })
      const schema = Object.hasOwn(androidSettingsResults, command.operation)
        ? androidSettingsResults[command.operation as OperationWithResult]
        : z.null()
      const parsed = schema.safeParse(result)
      if (!parsed.success) throw new AndroidSettingsError('invalid')
      return parsed.data as AndroidSettingsResult<O>
    },
    close,
  }
}
