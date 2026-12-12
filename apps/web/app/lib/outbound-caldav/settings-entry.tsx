'use client'

import Link from 'next/link'
import { useState } from 'react'
import { verifiedNativeOrigin } from './control'
import { setSharingPreference, useExternalSharingEnabled, useHydratedNativeAccount, useOutboundSession, useOutboundStatus } from './session'

export function ExternalSharingLink() {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const status = useOutboundStatus(session)
  if (!enabled || status?.availability !== 'ready') return null
  return <Link className="text-sm text-[rgb(var(--primary-text))] underline" href="/settings/external-sharing">
    Share with an external app or agent
  </Link>
}

export function ExternalSharingSetting() {
  const account = useHydratedNativeAccount()
  if (!account || !verifiedNativeOrigin(account.serverUrl)) return <SharingPreference checked={false} />
  return <AccountSharingPreference />
}

function AccountSharingPreference() {
  const session = useOutboundSession()
  const enabled = useExternalSharingEnabled(session)
  const [failed, setFailed] = useState(false)
  const toggle = () => {
    if (!session) return
    setFailed(false)
    try { setSharingPreference(session, !enabled) }
    catch { setFailed(true) }
  }
  return <SharingPreference checked={enabled} toggle={session ? toggle : undefined} failed={failed} />
}

function SharingPreference({ checked, toggle, failed }: { checked: boolean; toggle?: () => void; failed?: boolean }) {
  return (
    <div className="space-y-3 rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-4">
      <div className="flex items-center justify-between gap-4">
        <label htmlFor="external-calendar-sharing" className="font-medium text-[rgb(var(--foreground))]">External sharing</label>
        <input id="external-calendar-sharing" type="checkbox" role="switch" checked={checked} onChange={toggle}
          disabled={!toggle} aria-describedby="external-calendar-sharing-description"
          className="h-5 w-5 shrink-0 accent-emerald-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2" />
      </div>
      <p id="external-calendar-sharing-description" className="text-sm text-[rgb(var(--muted))]">
        Share calendars, task lists, address books or notebooks with an app or AI agent. Shared items are not end-to-end encrypted.
        This setting applies to this account in this browser.
        Turning it off pauses updates from this browser. You can revoke each share below.
      </p>
      {failed && <p role="alert" className="text-sm">Could not save this setting in your browser.</p>}
      {toggle && <Link className="text-sm text-[rgb(var(--primary-text))] underline" href="/settings/external-sharing">
        Manage existing shares
      </Link>}
    </div>
  )
}
