import { useEffect, useRef, useState } from 'react'
import { Button } from '@silentsuite/ui'
import { getAccountEpoch } from '@/app/lib/account-epoch'
import { createAuthenticatedPaymentFetch } from '@/app/lib/authenticated-payment-fetch'
import { fetchReferralSummary, type ReferralSummary } from '@/app/lib/hosted-referrals'
import { useAuthStore } from '@/app/stores/use-auth-store'

export function ReferralSettings({ account, epoch }: { account: string; epoch: number }) {
  const [summary, setSummary] = useState<ReferralSummary | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const mounted = useRef(false)
  const creating = useRef(false)
  const ownsPage = () => mounted.current && getAccountEpoch() === epoch && useAuthStore.getState().user?.id === account

  useEffect(() => {
    mounted.current = true
    let cancelled = false
    const fetcher = createAuthenticatedPaymentFetch(account, epoch)
    void fetchReferralSummary(fetcher, false).then(result => {
      if (!cancelled && getAccountEpoch() === epoch && useAuthStore.getState().user?.id === account) setSummary(result)
    }).catch(() => {})
    return () => { cancelled = true; mounted.current = false }
  }, [account, epoch])

  if (!summary || (!summary.eligible && !summary.pendingCount && !summary.earnedCount)) return null

  async function createCode() {
    if (!ownsPage() || creating.current) return
    creating.current = true
    setBusy(true)
    setMessage('')
    try {
      const result = await fetchReferralSummary(createAuthenticatedPaymentFetch(account, epoch), true)
      if (!ownsPage()) return
      if (!result || (result.eligible && !result.code)) throw new Error()
      setSummary(result)
    } catch {
      if (ownsPage()) setMessage('Could not get your invitation code. Try again.')
    } finally {
      creating.current = false
      if (ownsPage()) setBusy(false)
    }
  }

  async function copy(code: string, link: boolean) {
    if (!ownsPage()) return
    try {
      await navigator.clipboard.writeText(link ? `${window.location.origin}/invite#${code}` : code)
      if (ownsPage()) setMessage(link ? 'Invitation link copied.' : 'Invitation code copied.')
    } catch {
      if (ownsPage()) setMessage('Select and copy the code below to share it.')
    }
  }

  const code = summary.code
  return <section aria-labelledby="referrals-title" className="space-y-3 rounded-xl border border-[rgb(var(--border))] p-4">
    <h2 id="referrals-title" className="font-semibold">Invite a friend</h2>
    <p className="text-sm">A new customer who signs up with your code gets 30 extra days after their first annual payment.
      You can earn 30 days per referral, up to {summary.cap} times in a rolling year. Your reward stays pending for at least 30 days while refund and dispute checks are completed.</p>
    <p className="text-sm">{summary.pendingCount} pending · {summary.earnedCount} earned</p>
    {summary.eligible && (code ? <>
      <p className="text-sm">Your invitation code <code className="select-all">{code}</code></p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void copy(code, true)}>Copy invitation link</Button>
        <Button size="sm" variant="outline" onClick={() => void copy(code, false)}>Copy code</Button>
      </div>
    </> : <Button size="sm" disabled={busy} onClick={() => void createCode()}>Get invitation code</Button>)}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>
}
