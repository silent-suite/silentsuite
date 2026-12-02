import { useEffect, useRef, useState } from 'react'
import { referralsAvailable, takeSignupInvite } from '@/app/lib/hosted-referrals'

export function useSignupReferral(hostedForm: boolean) {
  const [enabled, setEnabled] = useState<boolean | null>(false)
  const [attempt, setAttempt] = useState(0)
  const [code, setCode] = useState('')
  const [checking, setChecking] = useState(true)
  const handoffRead = useRef(false)
  useEffect(() => {
    if (!handoffRead.current) {
      handoffRead.current = true
      const invite = takeSignupInvite()
      if (hostedForm) setCode(invite)
    }
    if (!hostedForm) {
      setEnabled(false)
      setCode('')
      return
    }
    let current = true
    setChecking(true)
    // Navigation restores an email or payment checkpoint in its first effect.
    // Let that render retire this read before contacting Billing.
    void Promise.resolve().then(() => current && referralsAvailable()).then(available => {
      if (!current) return
      setEnabled(available)
      if (available === false) setCode('')
      setChecking(false)
    })
    return () => { current = false }
  }, [hostedForm, attempt])

  const readFailed = !!code && !checking && enabled === null
  return { enabled: enabled === true && hostedForm, code, setCode, readFailed,
    retry: () => setAttempt(n => n + 1), waitingForInvite: !!code && (checking || readFailed) }
}
