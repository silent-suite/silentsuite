'use client'

import { useState, useEffect, useMemo, useRef } from 'react'
import { Elements, PaymentElement, useStripe, useElements } from '@stripe/react-stripe-js'
import { loadStripe } from '@stripe/stripe-js/pure'
import type { Stripe, Appearance } from '@stripe/stripe-js'
import { useTheme } from 'next-themes'
import { Button } from '@silentsuite/ui'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { paymentReturnUrl } from '@/app/lib/signup-return'

const STRIPE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY

function getAppearance(theme: string | undefined): Appearance {
  if (theme === 'light') {
    return {
      theme: 'stripe',
      variables: {
        colorPrimary: '#10b981',
        colorBackground: '#ffffff',
        colorText: '#1e293b',
        colorDanger: '#ef4444',
        fontFamily: 'Inter, system-ui, sans-serif',
        borderRadius: '8px',
      },
    }
  }
  return {
    theme: 'night',
    variables: {
      colorPrimary: '#10b981',
      colorBackground: 'rgb(15, 23, 42)',
      colorText: '#e2e8f0',
      colorDanger: '#ef4444',
      fontFamily: 'Inter, system-ui, sans-serif',
      borderRadius: '8px',
    },
  }
}

interface PaymentFormProps {
  clientSecret: string
  onSuccess: () => void
  onError?: (error: string) => void
  submitLabel?: string
  mode?: 'setup' | 'payment'
  /** Annual-only v2 checkout marker to persist before a potential 3DS redirect. */
  selectedInterval?: 'annual'
  /** Same-origin path for non-signup payment redirects. */
  returnPath?: string
  /** True while a submitted card is being confirmed with Stripe. */
  onProcessingChange?: (processing: boolean) => void
}

function PaymentFormInner({ onSuccess, onError, submitLabel, mode, selectedInterval, returnPath, onProcessingChange }: Omit<PaymentFormProps, 'clientSecret'>) {
  const stripe = useStripe()
  const elements = useElements()
  const [loading, setLoading] = useState(false)
  useEffect(() => { onProcessingChange?.(loading) }, [loading, onProcessingChange])
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (ready) return
    const timer = window.setTimeout(() => {
      const msg = 'Payment form is taking longer than expected. Please refresh and try again.'
      setError(msg)
      onError?.(msg)
    }, 15_000)
    return () => window.clearTimeout(timer)
  }, [onError, ready])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!stripe || !elements) return

    setLoading(true)
    setError(null)

    // Persist signup state to localStorage before confirmSetup so it survives
    // a full-page 3DS redirect to the bank and back.
    if (selectedInterval) {
      useAuthStore.getState().saveSignupStateForRedirect(selectedInterval)
    }

    // PaymentElement is rendered with `fields.billingDetails.name = 'never'`,
    // so Stripe requires the billing name be passed explicitly here or it throws
    // an IntegrationError that bubbles out of the await and leaves the button stuck.
    // Fall back to user.email on /settings/subscription and the add-card banner
    // where pendingSignup is null. Use `||` not `??` because degraded/self-hosted
    // states set user.email to '', and we'd rather land on 'Customer' than ''.
    const authState = useAuthStore.getState()
    const billingName = authState.pendingSignup?.email || authState.user?.email || 'Customer'
    const currentReturnTo = new URLSearchParams(window.location.search).get('return_to')
    const confirmParams = {
      return_url: paymentReturnUrl(window.location.origin, returnPath, currentReturnTo),
      payment_method_data: { billing_details: { name: billingName } },
    }

    let result
    try {
      if (mode === 'setup') {
        result = await stripe.confirmSetup({ elements, confirmParams, redirect: 'if_required' })
      } else {
        result = await stripe.confirmPayment({ elements, confirmParams, redirect: 'if_required' })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Payment failed'
      setError(msg)
      onError?.(msg)
      setLoading(false)
      return
    }

    if (result.error) {
      const msg = result.error.message ?? 'Payment failed'
      setError(msg)
      onError?.(msg)
      setLoading(false)
    } else {
      try {
        onSuccess()
      } finally {
        setLoading(false)
      }
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {!ready && !error && (
        <div className="flex flex-col items-center justify-center py-6">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-emerald-500 border-t-transparent" />
          <p className="mt-2 text-xs text-slate-500">Loading payment form...</p>
        </div>
      )}
      <div className={ready ? '' : 'min-h-[180px] opacity-0 pointer-events-none'}>
        <PaymentElement
          onReady={() => { setReady(true); setError(null) }}
          options={{
            layout: { type: 'tabs', defaultCollapsed: false },
            fields: { billingDetails: { name: 'never' } },
            paymentMethodOrder: ['card'],
            // Link is switched off here, not only in the Stripe Dashboard: its optional
            // "save my information" block asks for a phone number, and a trial user took it as
            // required and gave up on the card step.
            wallets: { applePay: 'never', googlePay: 'never', link: 'never' },
          }}
        />
      </div>
      {error && <p className="text-sm text-red-400">{error}</p>}
      {ready && (
        <Button type="submit" disabled={!stripe || loading} className="w-full">
          {loading ? 'Processing...' : (submitLabel ?? 'Confirm payment')}
        </Button>
      )}
    </form>
  )
}

export default function StripePaymentForm(props: PaymentFormProps) {
  const [stripeInstance, setStripeInstance] = useState<Stripe | null>(null)
  const [stripeError, setStripeError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const { resolvedTheme } = useTheme()
  const [themeReady, setThemeReady] = useState(false)
  const capturedTheme = useRef<string | undefined>(undefined)

  // Do not block Stripe Elements forever if next-themes never resolves.
  useEffect(() => {
    if (capturedTheme.current) return
    capturedTheme.current = resolvedTheme
      ?? (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
    setThemeReady(true)
  }, [resolvedTheme])

  const appearance = useMemo(
    () => getAppearance(capturedTheme.current),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [themeReady],
  )

  useEffect(() => {
    if (!STRIPE_KEY) {
      setStripeError('Payment system not configured. Please contact support.')
      setLoading(false)
      return
    }
    loadStripe(STRIPE_KEY).then((s) => {
      if (s) {
        setStripeInstance(s)
      } else {
        setStripeError('Failed to load payment system. Please refresh and try again.')
      }
      setLoading(false)
    }).catch(() => {
      setStripeError('Failed to load payment system. Please refresh and try again.')
      setLoading(false)
    })
  }, [])

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-8">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-emerald-500 border-t-transparent" />
        <p className="mt-3 text-sm text-slate-400">Connecting to payment system...</p>
      </div>
    )
  }

  if (stripeError) {
    return (
      <div className="rounded-lg border border-red-500/20 bg-red-500/5 p-4 text-center">
        <p className="text-sm text-red-400">{stripeError}</p>
        <p className="mt-1 text-xs text-slate-500">Error code: STRIPE_INIT</p>
      </div>
    )
  }

  if (!stripeInstance) {
    return (
      <div className="rounded-lg border border-red-500/20 bg-red-500/5 p-4 text-center">
        <p className="text-sm text-red-400">Payment system unavailable. Please refresh the page.</p>
      </div>
    )
  }

  // Wait for theme to resolve before rendering Stripe Elements
  if (!themeReady) {
    return (
      <div className="flex flex-col items-center justify-center py-8">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-emerald-500 border-t-transparent" />
        <p className="mt-3 text-sm text-slate-400">Preparing payment form...</p>
      </div>
    )
  }

  return (
    <Elements stripe={stripeInstance} options={{ clientSecret: props.clientSecret, appearance }}>
      <PaymentFormInner
        onSuccess={props.onSuccess}
        onError={props.onError}
        submitLabel={props.submitLabel}
        mode={props.mode}
        selectedInterval={props.selectedInterval}
        returnPath={props.returnPath}
        onProcessingChange={props.onProcessingChange}
      />
    </Elements>
  )
}
