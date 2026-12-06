'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Button } from '@silentsuite/ui'
import { Input } from '@silentsuite/ui'
import { useAuthStore, type User } from '@/app/stores/use-auth-store'
import { useEtebaseStore } from '@/app/stores/use-etebase-store'
import { isSelfHosted, isCustomServer } from '@/app/lib/self-hosted'
import { BILLING_API_URL, ETEBASE_SERVER_URL } from '@/app/lib/config'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { DeleteAccountSection } from '@/app/(app)/settings/security/delete-account-section'
import { captureAccountOwner, classifyAccountMode, isAccountOwner, readStoredServerUrl, type AccountMode } from './account-mode'
import {
  buildRestoreDiagnosticsCopyText,
  canExposeRestoreDiagnosticsCopy,
  readRestoreDiagnostics,
} from '@/app/lib/sync-restore-diagnostics'

// ---------------------------------------------------------------------------
// Account mode for this session
// ---------------------------------------------------------------------------

/**
 * The Etebase server for this session's account, or null when it cannot be
 * confirmed. Never falls back to the hosted server for a self-hosted account.
 */
function resolveAccountServerUrl(mode: AccountMode): string | null {
  if (mode === 'hosted') return ETEBASE_SERVER_URL
  if (mode !== 'local') return null
  const stored = readStoredServerUrl()
  // Unreadable storage leaves the chosen server unknown; only an absent value
  // means the build's own server.
  if (stored === undefined) return null
  if (isSelfHosted) return stored || ETEBASE_SERVER_URL
  return stored && isCustomServer(stored) ? stored : null
}

/**
 * Server output and the first client render agree ('local' for self-hosted
 * builds, otherwise 'unresolved'); browser storage is only read after mount.
 */
function useAccountMode(user: User | null): AccountMode {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  if (!mounted) return isSelfHosted ? 'local' : 'unresolved'
  return classifyAccountMode(user)
}

// ---------------------------------------------------------------------------
// Validation (same rules as signup)
// ---------------------------------------------------------------------------

const passwordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required'),
    newPassword: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .regex(/[A-Z]/, 'Must contain an uppercase letter')
      .regex(/[a-z]/, 'Must contain a lowercase letter')
      .regex(/[0-9]/, 'Must contain a number'),
    confirmNewPassword: z.string(),
  })
  .refine((data) => data.newPassword === data.confirmNewPassword, {
    message: 'Passwords do not match',
    path: ['confirmNewPassword'],
  })

type PasswordFormData = z.infer<typeof passwordSchema>

// ---------------------------------------------------------------------------
// Account Fingerprint Section
// ---------------------------------------------------------------------------

function AccountFingerprintSection() {
  const t = useTranslations('SettingsSecurity.AccountFingerprint')
  const fingerprint = useEtebaseStore((s) => s.accountFingerprint)
  const [revealed, setRevealed] = useState(false)
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')

  const copyFingerprint = async () => {
    if (!fingerprint) return

    try {
      await navigator.clipboard.writeText(fingerprint)
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }

    window.setTimeout(() => setCopyStatus('idle'), 2000)
  }

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
        <p className="text-xs text-[rgb(var(--muted))]">
          {t('description')}
        </p>
      </div>

      <div className="rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--surface))] p-3 space-y-3">
        <code className="block whitespace-pre-wrap break-words font-mono text-xs text-[rgb(var(--foreground))]">
          {fingerprint ? (revealed ? fingerprint : t('hidden')) : t('unavailable')}
        </code>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm" className="max-md:min-h-[44px]"
            disabled={!fingerprint}
            onClick={() => setRevealed((value) => !value)}
          >
            {revealed ? t('hide') : t('reveal')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm" className="max-md:min-h-[44px]"
            disabled={!fingerprint || !revealed}
            onClick={copyFingerprint}
          >
            {copyStatus === 'copied' ? t('copied') : copyStatus === 'failed' ? t('copyFailed') : t('copy')}
          </Button>
        </div>
      </div>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Restore Diagnostics Section
// ---------------------------------------------------------------------------

function RestoreDiagnosticsSection() {
  const t = useTranslations('SettingsSecurity.RestoreDiagnostics')
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const canCopyDiagnostics = canExposeRestoreDiagnosticsCopy()

  if (!canCopyDiagnostics) return null

  const copyDiagnostics = async () => {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard API unavailable')
      await navigator.clipboard.writeText(buildRestoreDiagnosticsCopyText(readRestoreDiagnostics()))
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }

    window.setTimeout(() => setCopyStatus('idle'), 2000)
  }

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold text-[rgb(var(--foreground))]">{t('title')}</h2>
        <p className="text-xs text-[rgb(var(--muted))]">
          {t('description')}
        </p>
      </div>
      <Button type="button" variant="secondary" size="sm" className="max-md:min-h-[44px]" onClick={copyDiagnostics}>
        {copyStatus === 'copied' ? t('copied') : copyStatus === 'failed' ? t('copyFailed') : t('copy')}
      </Button>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Change Password Section
// ---------------------------------------------------------------------------

function ChangePasswordSection() {
  const [success, setSuccess] = useState(false)
  const [apiError, setApiError] = useState<string | null>(null)

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<PasswordFormData>({
    resolver: zodResolver(passwordSchema) as any,
    mode: 'onBlur',
  })

  const onSubmit = async (data: PasswordFormData) => {
    setSuccess(false)
    setApiError(null)

    try {
      const { user } = useAuthStore.getState()
      // Re-authenticate with the login name of this session (what the server
      // knows), never the Billing contact email, which can differ after a login change.
      const liveUsername = (useEtebaseStore.getState().account as { user?: { username?: unknown } } | null)?.user?.username
      const email = user && typeof liveUsername === 'string' && liveUsername ? liveUsername : null
      if (!email) {
        throw new Error('Unable to determine your account email. Please sign in again.')
      }
      const mode = classifyAccountMode(user)
      const serverUrl = resolveAccountServerUrl(mode)
      if (!serverUrl) {
        throw new Error("We couldn't confirm which server this account uses. Please sign in again.")
      }
      // Every later step must still act for this account; another login or a
      // logout in another tab can happen while this flow is waiting.
      const owner = captureAccountOwner()
      const accountChanged = () => new Error('Your account changed during the password update. Please sign in again.')

      const core = await import('@silentsuite/core')

      // 1. Verify the current password by attempting a login
      let testAccount: Awaited<ReturnType<typeof core.logIn>> | null = null
      try {
        testAccount = await core.logIn(serverUrl, email, data.currentPassword)
      } catch {
        throw new Error('Current password is incorrect')
      }

      // Clean up the test session
      try {
        await core.logout(testAccount)
      } catch {
        // Non-critical — proceed even if cleanup fails
      }

      // 2. Change the Etebase password using the live account
      if (!isAccountOwner(owner)) throw accountChanged()
      const { account } = useEtebaseStore.getState()
      if (!account) {
        throw new Error('Etebase session not available. Please sign in again.')
      }

      try {
        await core.changePassword(account, data.newPassword)
      } catch {
        throw new Error('Failed to change password. Please try again.')
      }

      // 3. Re-save the session after password change
      const { secureSet, secureRemoveIfEqual } = await import('@/app/lib/secure-storage')
      const newSession = await core.saveSession(account)
      if (!isAccountOwner(owner)) throw accountChanged()
      // Keep it where this sign-in was allowed to keep it: on the device only for
      // a local server or a device Billing confirmed as remembered.
      await secureSet('etebase_session', newSession, { persist: mode === 'local' || user?.rememberDevice === true, owner: mode === 'local' ? null : user?.id ?? null })
      if (!isAccountOwner(owner)) {
        // The write cannot be cancelled once started. Remove it only if it is
        // still the stored value, so a newer account's later write survives;
        // a newer value this write already replaced cannot be restored here.
        await secureRemoveIfEqual('etebase_session', newSession)
        throw accountChanged()
      }

      // 4. Notify billing API to invalidate other sessions. Billing has no
      // account for a self-hosted session; on the hosted web app the existing
      // warning stays, since nothing here signs other sessions out.
      const stillHosted = mode === 'hosted' && classifyAccountMode(useAuthStore.getState().user) === 'hosted'
      let billingWarning = (mode === 'local' && !isSelfHosted) || (mode === 'hosted' && !stillHosted)
      if (stillHosted) {
        try {
          const res = await fetch(`${BILLING_API_URL}/account/password`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
            credentials: 'include',
          })

          if (!res.ok) {
            billingWarning = true
          }
        } catch {
          billingWarning = true
        }
      }

      // The success line says other sessions were signed out; when that was not
      // confirmed, the warning alone reports the changed password.
      setSuccess(!billingWarning)
      if (billingWarning) {
        setApiError('Password changed, but other sessions may not have been signed out.')
      }
      reset()
    } catch (err) {
      setApiError(err instanceof Error ? err.message : 'Something went wrong')
    }
  }

  return (
    <section className="rounded-lg border border-[rgb(var(--border))] p-4 space-y-4">
      <h2 className="text-sm font-semibold text-[rgb(var(--foreground))]">Change Password</h2>

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-3">
        <div className="space-y-1">
          <label htmlFor="currentPassword" className="block text-xs text-[rgb(var(--muted))]">
            Current password
          </label>
          <Input id="currentPassword" type="password" {...register('currentPassword')} />
          {errors.currentPassword && (
            <p className="text-xs text-red-400">{errors.currentPassword.message}</p>
          )}
        </div>

        <div className="space-y-1">
          <label htmlFor="newPassword" className="block text-xs text-[rgb(var(--muted))]">
            New password
          </label>
          <Input id="newPassword" type="password" {...register('newPassword')} />
          {errors.newPassword && (
            <p className="text-xs text-red-400">{errors.newPassword.message}</p>
          )}
        </div>

        <div className="space-y-1">
          <label htmlFor="confirmNewPassword" className="block text-xs text-[rgb(var(--muted))]">
            Confirm new password
          </label>
          <Input id="confirmNewPassword" type="password" {...register('confirmNewPassword')} />
          {errors.confirmNewPassword && (
            <p className="text-xs text-red-400">{errors.confirmNewPassword.message}</p>
          )}
        </div>

        {apiError && <p className="text-xs text-red-400">{apiError}</p>}
        {success && <p className="text-xs text-[rgb(var(--success-text))]">Password updated successfully. Other sessions have been signed out.</p>}

        <Button type="submit" disabled={isSubmitting} size="sm" className="max-md:min-h-[44px]">
          {isSubmitting ? 'Updating...' : 'Update password'}
        </Button>
      </form>
    </section>
  )
}

// ---------------------------------------------------------------------------
// Security Page
// ---------------------------------------------------------------------------

export default function SecurityPage() {
  const android = useTranslations('AndroidSettings')
  const user = useAuthStore((s) => s.user)
  const accountMode = useAccountMode(user)
  return (
    <div className="space-y-6">
      <AccountFingerprintSection />
      <RestoreDiagnosticsSection />
      <ChangePasswordSection />
      {isAndroidBundle && (
        <Link href="/settings/android/#account" className="text-sm text-[rgb(var(--primary-text))] underline">{android('removeAccount')}</Link>
      )}
      {!isAndroidBundle && accountMode !== 'unresolved' && (
        // Remount on a mode or account change so an open dialog never carries over.
        <DeleteAccountSection key={`${accountMode}:${user?.id ?? 'none'}`} mode={accountMode} />
      )}
    </div>
  )
}
