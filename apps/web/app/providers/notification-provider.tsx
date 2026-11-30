'use client'

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { NOTIFICATION_LOOKAHEAD_MS, NOTIFICATION_MAX_FUTURE_MS, MS_PER_MINUTE } from '@/app/lib/constants'
import { resolveTimeZone, parseICalDurationSeconds } from '@silentsuite/core'
import type { CalendarEvent } from '@silentsuite/core'
import { expandEventsForRange } from '@/app/(app)/calendar/lib/calendar-grid-events'

interface NotificationContextValue {
  permission: NotificationPermission | 'unsupported'
  requestPermission: () => Promise<NotificationPermission>
}

const NotificationContext = createContext<NotificationContextValue>({
  permission: 'unsupported',
  requestPermission: async () => 'denied',
})

export function useNotifications() {
  return useContext(NotificationContext)
}

function formatNotificationTime(date: Date): string {
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function formatTimeLabel(triggerMs: number): string {
  const triggerMinutes = triggerMs / (60 * 1000)
  if (triggerMinutes >= 1440) return `${triggerMinutes / 1440} day(s)`
  if (triggerMinutes >= 60) return `${triggerMinutes / 60} hour(s)`
  return `${triggerMinutes} minutes`
}

/** Play a notification sound using the Web Audio API */
function playNotificationSound(): void {
  try {
    const ctx = new (window.AudioContext || (window as any).webkitAudioContext)()
    const oscillator = ctx.createOscillator()
    const gain = ctx.createGain()

    oscillator.connect(gain)
    gain.connect(ctx.destination)

    // Two-tone chime: C5 then E5
    oscillator.type = 'sine'
    oscillator.frequency.setValueAtTime(523.25, ctx.currentTime) // C5
    oscillator.frequency.setValueAtTime(659.25, ctx.currentTime + 0.15) // E5

    gain.gain.setValueAtTime(0.2, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.4)

    oscillator.start(ctx.currentTime)
    oscillator.stop(ctx.currentTime + 0.4)

    // Clean up
    oscillator.onended = () => {
      gain.disconnect()
      oscillator.disconnect()
      ctx.close()
    }
  } catch {
    // AudioContext may not be available or may be blocked by autoplay policy
  }
}

const REMINDER_REFRESH_MS = 60 * MS_PER_MINUTE

type AlarmOccurrence = { start: Date; end: Date; instance: Date; title: string }

interface Reminder {
  id: string
  event: CalendarEvent
  alarmIndex: number
  occurrence: AlarmOccurrence
  triggerAt: number
  triggerLabel: string
  time: string
  title: string
  body: string
}

type PendingReminder = { reminder: Reminder; handle: ReturnType<typeof setTimeout> }

function alarmTiming(event: CalendarEvent, index: number) {
  const alarm = event.alarms[index]
  if (!alarm || alarm.action.toUpperCase() !== 'DISPLAY' || event.status?.toUpperCase() === 'CANCELLED') return null
  const param = (key: string) => alarm.triggerParams?.[key]?.replace(/^"(.*)"$/, '$1').toUpperCase()
  if (param('VALUE') === 'DATE-TIME') {
    const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(alarm.trigger)
    if (!match) return null
    const absoluteAt = Date.UTC(+match[1]!, +match[2]! - 1, +match[3]!, +match[4]!, +match[5]!, +match[6]!)
    if (new Date(absoluteAt).toISOString().replace(/[-:]/g, '').replace('.000', '') !== alarm.trigger) return null
    return { trigger: alarm.trigger, absoluteAt, relatedEnd: false, offset: 0 }
  }
  if (event.timezone && !resolveTimeZone(event.timezone)) return null
  const seconds = parseICalDurationSeconds(alarm.trigger)
  if (seconds === null) return null
  return { trigger: alarm.trigger, absoluteAt: undefined, relatedEnd: param('RELATED') === 'END', offset: seconds * 1000 }
}

function singleOccurrence(event: CalendarEvent): AlarmOccurrence {
  return { start: event.startDate, end: event.endDate, instance: event.startDate, title: event.title }
}

function expandAlarmOccurrences(event: CalendarEvent, range: { start: Date; end: Date }): AlarmOccurrence[] {
  return expandEventsForRange([event], range).map((occurrence) => ({
    start: occurrence.startDate, end: occurrence.endDate, title: occurrence.title, instance: occurrence.instanceDate,
  }))
}

function makeReminder(event: CalendarEvent, alarmIndex: number, timing: NonNullable<ReturnType<typeof alarmTiming>>, occurrence: AlarmOccurrence): Reminder {
  const { absoluteAt, offset, relatedEnd, trigger } = timing
  const { start, end, instance, title } = occurrence
  const triggerAt = absoluteAt ?? (relatedEnd ? end : start).getTime() + offset
  // A moved occurrence keeps its recurrence identity, even if it lands on another slot.
  const id = absoluteAt !== undefined
    ? `${event.id}_absolute_${alarmIndex}_${trigger}`
    : `${event.id}_${instance.getTime()}_${trigger}${relatedEnd ? `_end_${alarmIndex}` : alarmIndex ? `_${alarmIndex}` : ''}`
  const time = formatNotificationTime(absoluteAt !== undefined ? new Date(absoluteAt) : start)
  return {
    id, event, alarmIndex, occurrence, triggerAt, time, triggerLabel: trigger,
    title: offset < 0 && !relatedEnd ? `Event in ${formatTimeLabel(-offset)}` : title,
    body: `${title} · ${time}`,
  }
}

/** Resolve a still-pending alarm from the slot it was scheduled for, even outside the forward window. */
function checkOverdue(previous: Reminder, event: CalendarEvent): Reminder | null {
  if (event === previous.event) return previous
  const timing = alarmTiming(event, previous.alarmIndex)
  if (!timing) return null
  let occurrence = singleOccurrence(event)
  if (timing.absoluteAt === undefined && event.recurrenceRule) {
    const { start, end, instance } = previous.occurrence
    try {
      const slot = expandAlarmOccurrences(event, { start, end })
        .find((candidate) => candidate.instance.getTime() === instance.getTime())
      if (!slot) return null
      occurrence = slot
    } catch {
      return null
    }
  }
  const current = makeReminder(event, previous.alarmIndex, timing, occurrence)
  return current.id === previous.id && current.triggerAt === previous.triggerAt ? current : null
}

function matchesNotification(a: Reminder, b: Reminder): boolean {
  return a.triggerAt === b.triggerAt && a.title === b.title && a.body === b.body
    && a.occurrence.start.getTime() === b.occurrence.start.getTime()
}

export function NotificationProvider({ children }: { children: React.ReactNode }) {
  const events = useCalendarStore((s) => s.events)
  const notificationSound = usePreferencesStore((s) => s.notificationSound)
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('unsupported')
  const pending = useRef(new Map<string, PendingReminder>())
  const eventsRef = useRef(events)
  const lifecycle = useRef(0)
  const notificationSoundRef = useRef(notificationSound)

  // Keep sound preference ref in sync
  useEffect(() => {
    notificationSoundRef.current = notificationSound
  }, [notificationSound])

  // Check notification support
  useEffect(() => {
    if (typeof window !== 'undefined' && 'Notification' in window) {
      setPermission(Notification.permission)
    }
  }, [])

  const requestPermission = useCallback(async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'denied' as NotificationPermission
    }
    const result = await Notification.requestPermission()
    setPermission(result)
    return result
  }, [])

  const schedule = useCallback(() => {
    if (Notification.permission !== 'granted') {
      setPermission(Notification.permission)
      return
    }
    const now = Date.now()
    const desired = new Map<string, Reminder>()
    const swAlarmData = []
    const currentEvents = new Map<string, CalendarEvent>()

    for (const event of eventsRef.current) {
      currentEvents.set(event.id, event)
      for (let index = 0; index < (event.alarms?.length ?? 0); index++) {
        const timing = alarmTiming(event, index)
        if (!timing) continue
        let occurrences = [singleOccurrence(event)]
        if (timing.absoluteAt === undefined && event.recurrenceRule) {
          // End anchors can belong to starts before the window. The margin covers nominal
          // durations that change across an offset transition.
          const length = timing.relatedEnd ? event.endDate.getTime() - event.startDate.getTime() : 0
          const margin = timing.relatedEnd ? 2 * NOTIFICATION_LOOKAHEAD_MS : 0
          const start = new Date(now - timing.offset - length - margin)
          const end = new Date(now + NOTIFICATION_MAX_FUTURE_MS - timing.offset - length + margin)
          if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) continue
          try {
            occurrences = expandAlarmOccurrences(event, { start, end })
          } catch {
            // Keep the base occurrence when the series cannot be expanded.
          }
        }
        for (const occurrence of occurrences) {
          const reminder = makeReminder(event, index, timing, occurrence)
          const { id, time, triggerAt, triggerLabel } = reminder
          if (triggerAt > now && triggerAt < now + NOTIFICATION_LOOKAHEAD_MS) desired.set(id, reminder)
          if (triggerAt > now && triggerAt < now + NOTIFICATION_MAX_FUTURE_MS) {
            swAlarmData.push({ id, title: occurrence.title, time, triggerAt, triggerLabel })
          }
        }
      }
    }

    // A timer may be queued by the browser but waiting to run. Keep it if the
    // same alarm still exists. Only previously pending alarms can fire overdue.
    const timers = pending.current
    for (const [id, entry] of timers) {
      if (entry.reminder.triggerAt <= now && !desired.has(id)) {
        const event = currentEvents.get(entry.reminder.event.id)
        const current = event && checkOverdue(entry.reminder, event)
        if (current) desired.set(id, current)
      }
      const current = desired.get(id)
      if (current && matchesNotification(entry.reminder, current)) {
        entry.reminder = current
        desired.delete(id)
      } else {
        clearTimeout(entry.handle)
        timers.delete(id)
      }
    }

    for (const [id, reminder] of desired) {
      const generation = lifecycle.current
      const handle = setTimeout(async () => {
        const entry = timers.get(id)
        if (!entry || entry.handle !== handle) return
        timers.delete(id)
        const { event, occurrence, title, body } = entry.reminder
        const canDeliver = () => lifecycle.current === generation && Notification.permission === 'granted'
        if (!canDeliver()) return
        if (notificationSoundRef.current) playNotificationSound()
        const options = { body, icon: '/icon-192.svg', tag: id, silent: !notificationSoundRef.current }
        if ('serviceWorker' in navigator) {
          try {
            const registration = await navigator.serviceWorker.ready
            if (!canDeliver()) return
            await registration.showNotification(title, {
              ...options,
              actions: [
                { action: 'snooze', title: 'Snooze 5 min' },
                { action: 'dismiss', title: 'Dismiss' },
              ],
              data: { eventId: event.id, eventStart: occurrence.start.getTime() },
            } as NotificationOptions)
            return
          } catch {
            // Fall back to the basic browser notification.
          }
        }
        if (canDeliver()) new Notification(title, options)
      }, Math.max(0, reminder.triggerAt - now))
      timers.set(id, { reminder, handle })
    }

    navigator.serviceWorker?.controller?.postMessage({ type: 'SCHEDULE_ALARMS', alarms: swAlarmData })
  }, [])

  useEffect(() => {
    if (permission !== 'granted') return
    const timers = pending.current
    const interval = setInterval(schedule, REMINDER_REFRESH_MS)
    const onVisible = () => { if (document.visibilityState === 'visible') schedule() }
    document.addEventListener('visibilitychange', onVisible)

    let active = true
    void navigator.serviceWorker?.ready.then(async (registration) => {
      if (!active || !('periodicSync' in registration)) return
      await (registration as any).periodicSync.register('check-alarms', { minInterval: MS_PER_MINUTE })
    }).catch(() => {
      // Periodic sync is optional and may be denied.
    })

    return () => {
      active = false
      lifecycle.current++
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
      for (const { handle } of timers.values()) clearTimeout(handle)
      timers.clear()
    }
  }, [permission, schedule])

  useEffect(() => {
    eventsRef.current = events
    if (permission === 'granted') schedule()
  }, [events, permission, schedule])

  return (
    <NotificationContext.Provider value={{ permission, requestPermission }}>
      {children}
    </NotificationContext.Provider>
  )
}
