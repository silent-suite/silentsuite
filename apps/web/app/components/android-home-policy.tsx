'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { connectAndroidSettings } from '@/app/lib/android-settings-channel'
import { androidPageDomain, firstAndroidPage, publishAndroidPresentation, useAndroidPresentation } from '@/app/lib/android-presentation'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'

export function AndroidHomePolicy({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false)
  const [retry, setRetry] = useState(0)
  const [failed, setFailed] = useState(false)
  const visible = useAndroidPresentation()
  const router = useRouter()
  const domain = androidPageDomain(usePathname())

  useEffect(() => {
    const client = connectAndroidSettings()
    if (!client) {
      // The debug asset-only entry intentionally has no native channel.
      publishAndroidPresentation({ calendar: true, tasks: true, contacts: true })
      setReady(true)
      return
    }
    let active = true
    let read = 0
    const refresh = async () => {
      const reading = ++read
      try {
        const presentation = await client.request({ operation: 'readPresentation', args: {} })
        if (!active || reading !== read) return
        publishAndroidPresentation(presentation)
        setReady(true)
        setFailed(false)
      } catch {
        if (active && reading === read) setFailed(true)
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      active = false
      client.close()
      window.removeEventListener('focus', refresh)
    }
  }, [retry])

  useEffect(() => {
    if (ready && domain && !visible[domain]) router.replace(firstAndroidPage(visible))
  }, [ready, domain, visible, router])

  useEffect(() => {
    if (ready && useEtebaseStore.getState().isInitialized) {
      void useEtebaseStore.getState().reconcileCollections()
    }
  }, [ready, visible])

  if (!ready) return (
    <div className="p-6 text-sm text-[rgb(var(--foreground))]">
      <p role="status">{failed ? 'Android settings are unavailable. Try again or open the Android sync overview.' : 'Loading Android settings…'}</p>
      {failed && <button type="button" className="mt-3 min-h-11 rounded-lg border px-4" onClick={() => setRetry(value => value + 1)}>Retry</button>}
    </div>
  )
  if (domain && !visible[domain]) return null
  return children
}
