'use client'

import { useSyncExternalStore } from 'react'
import { isAndroidBundle, appPageHref } from './android-bundle'
import type { AndroidAccountSettings, AndroidSettingsResult } from './android-settings-channel'
import { getAccountEpoch } from './account-epoch'

type WebDomain = 'calendar' | 'tasks' | 'contacts'
type Presentation = Pick<AndroidSettingsResult<'readPresentation'>, WebDomain>
const domains: readonly WebDomain[] = ['calendar', 'tasks', 'contacts']
const allVisible: Presentation = { calendar: true, tasks: true, contacts: true }
let current = allVisible
let publishedEpoch = -1
const listeners = new Set<() => void>()
const paused = new Set<string>()
const active = new Map<string, Set<Promise<unknown>>>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function publishAndroidPresentation(next: Presentation) {
  const epoch = getAccountEpoch()
  if (publishedEpoch === epoch && domains.every(type => current[type] === next[type])) return
  publishedEpoch = epoch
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
  return appPageHref(first ? '/' + first : '/settings')
}

export function androidDomainVisible(type: string): boolean {
  if (!isAndroidBundle || !domains.includes(type as WebDomain)) return true
  return publishedEpoch === getAccountEpoch() && current[type as WebDomain]
}

export function androidDomainCanWrite(type: string): boolean {
  return androidDomainVisible(type) && !paused.has(type)
}

export function runAndroidDomainWrite<T>(type: string, refused: T, write: () => Promise<T>): Promise<T> {
  if (!isAndroidBundle || !domains.includes(type as WebDomain)) return write()
  if (!androidDomainCanWrite(type)) return Promise.resolve(refused)
  const pending = active.get(type) ?? new Set<Promise<unknown>>()
  active.set(type, pending)
  const operation = write()
  pending.add(operation)
  return operation.finally(() => {
    pending.delete(operation)
    if (pending.size === 0) active.delete(type)
  })
}

export async function changeAndroidIntegration<T>(type: WebDomain, change: () => Promise<T>): Promise<T> {
  paused.add(type)
  try {
    await Promise.allSettled(active.get(type) ?? [])
    return await change()
  } finally {
    paused.delete(type)
  }
}
