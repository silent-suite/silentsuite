'use client'

import { useSyncExternalStore } from 'react'
import { isAndroidBundle } from './android-bundle'
import type { AndroidAccountSettings, AndroidSettingsResult } from './android-settings-channel'
import { AccountBoundaryChangedError, getAccountEpoch, isCurrentAccountEpoch } from './account-epoch'

type WebDomain = 'calendar' | 'tasks' | 'contacts'
type Presentation = Pick<AndroidSettingsResult<'readPresentation'>, WebDomain>
const domains: readonly WebDomain[] = ['calendar', 'tasks', 'contacts']
const allVisible: Presentation = { calendar: true, tasks: true, contacts: true }
let current = allVisible
let publishedEpoch = -1
let revision = 0
const listeners = new Set<() => void>()
type WritableDomain = WebDomain | 'notes'
const paused = new Map<WritableDomain, number>()
const active = new Map<string, Set<Promise<unknown>>>()
let notesOwner: { epoch: number; readFingerprint: () => string | null } | null = null

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// Only the protected Android shell supplies this proof after reading the native
// presentation. The reader ties it to the SDK session as soon as it is restored.
export function publishAndroidNotesOwner(
  owner: AndroidSettingsResult<'readPresentation'>['notesEditor'],
  readFingerprint: () => string | null,
) {
  const epoch = getAccountEpoch()
  if (owner === 'web' && notesOwner?.epoch === epoch && notesOwner.readFingerprint === readFingerprint) return
  if (owner !== 'web' && !notesOwner) return
  notesOwner = owner === 'web' ? { epoch, readFingerprint } : null
  for (const listener of listeners) listener()
}

function androidNotesFingerprint() {
  return notesOwner && isCurrentAccountEpoch(notesOwner.epoch) ? notesOwner.readFingerprint() : null
}

export function useAndroidNotesVisible() {
  return useSyncExternalStore(subscribe, () => isAndroidBundle && !!androidNotesFingerprint(), () => false)
}

export function captureAndroidNotesAccess(type: string, fingerprint?: string) {
  if (!isAndroidBundle || type !== 'notes') return () => true
  const proof = notesOwner
  const admitted = androidNotesFingerprint()
  return () => !!admitted && (fingerprint === undefined || fingerprint === admitted)
    && proof === notesOwner && androidNotesFingerprint() === admitted
}

export function assertAndroidNotesAccess(current: () => boolean) {
  if (!current()) throw new AccountBoundaryChangedError()
}

export function androidPresentationRevision() {
  return revision
}

export function publishAndroidPresentation(next: Presentation, fromRevision = revision) {
  if (fromRevision !== revision) return
  const epoch = getAccountEpoch()
  if (publishedEpoch === epoch && domains.every(type => current[type] === next[type])) return
  publishedEpoch = epoch
  revision++
  current = { calendar: next.calendar, tasks: next.tasks, contacts: next.contacts }
  for (const listener of listeners) listener()
}

export function publishAndroidIntegrations(integrations: AndroidAccountSettings['integrations']) {
  publishAndroidPresentation({
    calendar: integrations.calendar.mode !== 'androidOnly',
    tasks: integrations.tasks.mode !== 'androidOnly',
    contacts: integrations.contacts.mode !== 'androidOnly',
  })
}

export function useAndroidPresentation() {
  return useSyncExternalStore(subscribe, () => isAndroidBundle ? current : allVisible, () => allVisible)
}

export function androidPageDomain(pathname: string): WebDomain | undefined {
  return domains.find(domain => pathname === '/' + domain || pathname.startsWith('/' + domain + '/'))
}

export function firstAndroidPage(visible: Presentation) {
  const first = domains.find(domain => visible[domain])
  return first ? `/${first}/` : '/settings/'
}

export function androidDomainVisible(type: string): boolean {
  if (!isAndroidBundle) return true
  if (type === 'notes') return !!androidNotesFingerprint()
  if (!domains.includes(type as WebDomain)) return true
  // The protected shell publishes the device snapshot before mounting the data provider.
  if (publishedEpoch < 0) return true
  return isCurrentAccountEpoch(publishedEpoch) && current[type as WebDomain]
}

export function androidDomainCanWrite(type: string): boolean {
  return androidDomainVisible(type) && !paused.has(type as WritableDomain)
}

export function runAndroidDomainWrite<T>(type: string, refused: T, write: () => Promise<T>): Promise<T> {
  if (!isAndroidBundle || (type !== 'notes' && !domains.includes(type as WebDomain))) return write()
  if (!androidDomainCanWrite(type)) return Promise.resolve(refused)
  const pending = active.get(type) ?? new Set<Promise<unknown>>()
  active.set(type, pending)
  const epoch = getAccountEpoch()
  const notesAccess = captureAndroidNotesAccess(type)
  const operation = Promise.resolve().then(() => isCurrentAccountEpoch(epoch) && notesAccess() ? write() : refused)
  pending.add(operation)
  return operation.finally(() => {
    pending.delete(operation)
    if (pending.size === 0) active.delete(type)
  })
}

export async function changeAndroidIntegration<T>(type: WritableDomain, change: () => Promise<T>): Promise<T> {
  paused.set(type, (paused.get(type) ?? 0) + 1)
  try {
    await Promise.allSettled(active.get(type) ?? [])
    return await change()
  } finally {
    const remaining = (paused.get(type) ?? 1) - 1
    if (remaining === 0) paused.delete(type)
    else paused.set(type, remaining)
  }
}
