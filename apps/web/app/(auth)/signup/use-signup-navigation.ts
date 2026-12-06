'use client'

import { useEffect, useRef, useState } from 'react'

type Checkpoint = { step: string; view: string; request?: string }
type Recovery = 'review' | 'setup' | 'payment'
const KEY = 'silentsuiteSignup'

/** Retire presentation checkpoints only after an exact payment release receipt. */
export function retireSignupPaymentCheckpoints() {
  const saved = window.history.state?.[KEY]
  if (saved?.journey) {
    try { sessionStorage.setItem(`${KEY}:${saved.journey}`, 'retired') } catch { /* Current history is still retired below. */ }
  }
  const state = { ...window.history.state }
  delete state[KEY]
  const url = new URL(window.location.href)
  url.searchParams.delete('recovery')
  window.history.replaceState(state, '', url.pathname + url.search + url.hash)
}

/** History contains presentation state only, never proof, password or payment capabilities. */
export function useSignupNavigation({ enabled, warnOnLeave = true, step, view, request, restore, resume, intercept }: {
  enabled: boolean
  warnOnLeave?: boolean
  step: string
  view: string
  /** Non-secret id of the verification request a waiting screen names. */
  request?: string | null
  intercept?: () => boolean
  restore: (checkpoint: Checkpoint) => boolean
  /** After a reload before any write, may reopen the same pre-write screen instead of recovery. */
  resume?: (checkpoint: Checkpoint) => boolean
}) {
  const journey = useRef<string | null>(null)
  const phase = useRef<Recovery>('review')
  const latest = useRef({ step, view, restore, resume, intercept })
  latest.current = { step, view, restore, resume, intercept }
  const [recovery, setRecovery] = useState<Recovery | null>(null)
  const [notice, setNotice] = useState(false)

  useEffect(() => {
    const saved = window.history.state?.[KEY]
    const params = new URLSearchParams(window.location.search)
    // A fresh delivered link has its own validated continuation. Never replay
    // the old link or a mutation merely because the page was refreshed.
    if (!params.has('token') && !params.has('email_verification_token') && saved?.version === 1) {
      let mutation: string | null = null
      try { mutation = sessionStorage.getItem(`${KEY}:${saved.journey}`) } catch { /* Fall back to the current checkpoint. */ }
      if (mutation === 'retired') return
      const previousPhase = mutation ?? saved.phase
      // Only a checkpoint from before any write may reopen its screen; setup
      // and payment always keep their recovery.
      if (previousPhase !== 'setup' && previousPhase !== 'payment' && latest.current.resume?.(saved)) {
        journey.current = saved.journey
        return
      }
      setRecovery(previousPhase === 'setup' || previousPhase === 'payment' ? previousPhase : 'review')
    }
  }, [])

  useEffect(() => {
    if (!enabled || recovery) return
    if (!journey.current) journey.current = crypto.randomUUID()
    const saved = window.history.state?.[KEY]
    const checkpoint = { version: 1, journey: journey.current, step, view, phase: phase.current, ...(request ? { request } : {}) }
    if (saved?.journey !== journey.current || (saved.step === step && saved.view === view && saved.request !== checkpoint.request)) {
      window.history.replaceState({ ...window.history.state, [KEY]: checkpoint }, '')
    } else if (saved.step !== step || saved.view !== view) {
      window.history.pushState({ ...window.history.state, [KEY]: checkpoint }, '')
    }
  }, [enabled, recovery, step, view, request])

  useEffect(() => {
    if (!enabled || recovery) return
    const onPop = (event: PopStateEvent) => {
      const saved = event.state?.[KEY]
      if (!latest.current.intercept?.() && saved?.journey === journey.current && latest.current.restore(saved)) {
        setNotice(false)
        return
      }
      // Unsupported/irreversible checkpoints are not permission to rerun setup.
      setNotice(true)
      window.history.replaceState({ ...window.history.state, [KEY]: {
        version: 1, journey: journey.current, step: latest.current.step,
        view: latest.current.view, phase: phase.current,
      } }, '')
    }
    const onLeave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('popstate', onPop)
    if (warnOnLeave) window.addEventListener('beforeunload', onLeave)
    return () => {
      window.removeEventListener('popstate', onPop)
      window.removeEventListener('beforeunload', onLeave)
    }
  }, [enabled, recovery, warnOnLeave])

  const markMutation = (next: 'setup' | 'payment') => {
    try {
      sessionStorage.setItem(`${KEY}:${journey.current}`, next)
    } catch {
      throw new Error('Unable to save signup recovery progress. Free up browser storage or enable site storage, then retry.')
    }
    phase.current = next
    // Synchronous: a refresh during the very first request must be recovery,
    // even before React publishes loading state. This marker grants no authority.
    window.history.replaceState({ ...window.history.state, [KEY]: {
      version: 1, journey: journey.current, step, view, phase: next,
    } }, '')
  }
  const clear = ({ retirePayment = false }: { retirePayment?: boolean } = {}) => {
    if (retirePayment) retireSignupPaymentCheckpoints()
    const state = { ...window.history.state }
    try { if (!retirePayment) sessionStorage.removeItem(`${KEY}:${journey.current ?? state[KEY]?.journey}`) } catch { /* No authority is stored here. */ }
    delete state[KEY]
    window.history.replaceState(state, '')
    journey.current = null
    phase.current = 'review'
    setRecovery(null)
  }
  const retireCheckpoints = () => {
    // Retire stale Back/Forward presentation without forgetting possible account creation.
    journey.current = crypto.randomUUID()
    window.history.replaceState({ ...window.history.state, [KEY]: {
      version: 1, journey: journey.current, step: latest.current.step,
      view: latest.current.view, phase: phase.current,
    } }, '')
    setNotice(false)
  }
  const currentPhase = () => phase.current
  return { recovery, notice, markMutation, clear, retireCheckpoints, currentPhase }
}
