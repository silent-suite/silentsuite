'use client'

import { useEffect, useState } from 'react'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import {
  checkBirthdayStateFromSession,
  disableBirthdayCalendarFromSession,
  enableBirthdayCalendarFromSession,
  type BirthdayCalendarState,
} from '@/app/lib/birthday-calendar/session'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useSyncStore } from '@/app/stores/use-sync-store'

/** The account's Birthdays calendar setting. The switch always shows what the server says. */
export function BirthdaysSetting() {
  const fingerprint = useEtebaseStore((state) => state.accountFingerprint)
  // A new account starts from a fresh check; nothing from the previous one carries over.
  return <BirthdaysSwitch key={fingerprint ?? 'no-account'} fingerprint={fingerprint} />
}

function BirthdaysSwitch({ fingerprint }: { fingerprint: string | null }) {
  const canWrite = useAuthStore((state) => state.canWrite())
  const isOnline = useSyncStore((state) => state.isOnline)
  const [state, setState] = useState<BirthdayCalendarState>('unknown')
  const [lastChecked, setLastChecked] = useState<'on' | 'off' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  const scope = () => {
    const epoch = getAccountEpoch()
    return () => isCurrentAccountEpoch(epoch) && useEtebaseStore.getState().accountFingerprint === fingerprint
  }

  const show = (next: BirthdayCalendarState) => {
    setState(next)
    if (next !== 'unknown') setLastChecked(next)
  }

  const check = async (isCurrent: () => boolean): Promise<BirthdayCalendarState | null> => {
    let next: BirthdayCalendarState = 'unknown'
    try {
      next = await checkBirthdayStateFromSession()
    } catch {
      next = 'unknown'
    }
    return isCurrent() ? next : null
  }

  useEffect(() => {
    if (!fingerprint) return
    let cancelled = false
    const isCurrent = scope()
    void check(() => !cancelled && isCurrent()).then((next) => {
      if (next !== null) show(next)
    })
    return () => {
      cancelled = true
    }
    // Checked again when the connection comes back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fingerprint, isOnline])

  const toggle = async () => {
    if (busy || state === 'unknown' || !canWrite) return
    const wanted = state === 'on' ? 'off' : 'on'
    const isCurrent = scope()
    setBusy(true)
    setError(false)
    let status = 'failed'
    try {
      status = (wanted === 'on' ? await enableBirthdayCalendarFromSession() : await disableBirthdayCalendarFromSession()).status
    } catch {
      status = 'failed'
    }
    // Never publish a result into the account that replaced the one that started it.
    if (!isCurrent()) return
    const next = await check(isCurrent)
    if (next === null) return
    show(next)
    setError(status !== 'done' && next !== wanted)
    setBusy(false)
  }

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="birthdays-calendar" className="text-sm font-medium text-[rgb(var(--foreground))]">Birthdays calendar</label>
        <input
          id="birthdays-calendar"
          type="checkbox"
          role="switch"
          checked={state === 'unknown' ? lastChecked === 'on' : state === 'on'}
          disabled={busy || state === 'unknown' || !canWrite}
          onChange={() => { void toggle() }}
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500"
        />
      </div>
      {error && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">Couldn&rsquo;t change the Birthdays calendar. Try again.</p>}
    </div>
  )
}
