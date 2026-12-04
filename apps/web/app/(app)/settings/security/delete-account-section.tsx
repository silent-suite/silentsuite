'use client'

import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Button, Input } from '@silentsuite/ui'
import { useAuthStore } from '@/app/stores/use-auth-store'
import { BILLING_API_URL } from '@/app/lib/config'
import { SignOutDialog } from '@/app/components/SignOutDialog'
import {
  captureSignOutAccount,
  isSignOutAccountCurrent,
  readLocalOnlyChanges,
  type LocalOnlyChanges,
  type SignOutAccount,
} from '@/app/lib/local-only-changes'
import { captureAccountOwner, classifyAccountMode, isAccountOwner, type AccountOwner } from './account-mode'

export function DeleteAccountSection({ mode }: { mode: 'hosted' | 'local' }) {
  const router = useRouter()
  const { logout } = useAuthStore()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ownerRef = useRef<AccountOwner | null>(null)
  // A device sign-out deletes this device's offline changes and held note text, so it counts
  // them first, as the header's Log out does (#1113 D1).
  const [signOutCheck, setSignOutCheck] = useState<{ account: SignOutAccount; changes: LocalOnlyChanges | null } | null>(null)
  // Self-hosted accounts cannot be erased from here; the action only signs out.
  const isLocal = mode === 'local'
  const confirmToken = isLocal ? 'SIGNOUT' : 'DELETE'

  // logout() clears the user before it yields, so a signed-in user after it
  // returns is a newer account that must not be redirected.
  const signOutAndLeave = async () => {
    await logout()
    if (useAuthStore.getState().user === null) router.push('/')
  }

  const handleDelete = async () => {
    // The dialog was opened for one account; act only if it is still current
    // and still classified the same way.
    const owner = ownerRef.current
    if (!owner || !isAccountOwner(owner) || classifyAccountMode(owner.user) !== mode) {
      setError('Your account changed. Close this dialog and try again.')
      return
    }

    setDeleting(true)
    setError(null)

    try {
      if (isLocal) {
        const account = captureSignOutAccount()
        const changes = await readLocalOnlyChanges(account)
        if (!isSignOutAccountCurrent(account) || !isAccountOwner(owner)) {
          setDeleting(false)
          return
        }
        // Changes only on this device, or a count that failed: the same dialog as Log out decides.
        if (changes?.count !== 0) {
          setDialogOpen(false)
          setConfirmText('')
          setDeleting(false)
          setSignOutCheck({ account, changes })
          return
        }
        await signOutAndLeave()
        return
      }

      const res = await fetch(`${BILLING_API_URL}/account`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: confirmText }),
        credentials: 'include',
      })

      if (!res.ok) {
        const body = await res.json().catch(() => null)
        throw new Error(body?.detail ?? 'Failed to delete account')
      }

      // The DELETE already went out with the session it was sent under; never
      // sign out an account that became current while it was pending. Clear
      // the pending state so a still-mounted dialog can be used again.
      if (!isAccountOwner(owner)) {
        setDeleting(false)
        return
      }

      // Clear local auth state
      await signOutAndLeave()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong')
      setDeleting(false)
    }
  }

  return (
    <>
      <section className="rounded-lg border border-red-500/30 bg-red-500/5 p-4 space-y-3">
        <h2 className="text-sm font-semibold text-red-400">Danger Zone</h2>
        <p className="text-xs text-[rgb(var(--muted))]">
          {isLocal
            ? "Self-hosted accounts can't be deleted from here. Signing out removes this device's session and locally cached data, including changes not yet synced. Your account and data on your server are not deleted."
            : 'This permanently deletes your SilentSuite account and cancels any active subscription. Your encrypted calendar, contacts, tasks and notes are stored separately and are not erased by this step. Email info@silentsuite.io if you want them erased too.'}
        </p>
        <Button
          variant="destructive"
          size="sm" className="max-md:min-h-[44px]"
          onClick={() => {
            ownerRef.current = captureAccountOwner()
            setDialogOpen(true)
          }}
        >
          {isLocal ? 'Sign out of this device' : 'Delete my account'}
        </Button>
      </section>

      {dialogOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-sm rounded-lg border border-[rgb(var(--border))] bg-[rgb(var(--background))] p-6 shadow-xl space-y-4">
            <h3 className="text-sm font-semibold text-[rgb(var(--foreground))]">
              {isLocal ? 'Confirm sign out' : 'Confirm Account Deletion'}
            </h3>
            <p className="text-xs text-[rgb(var(--muted))]">
              Type <span className="font-mono font-semibold text-red-400">{confirmToken}</span> to confirm.
            </p>

            <Input
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={`Type ${confirmToken}`}
              autoFocus
            />

            {error && <p className="text-xs text-red-400">{error}</p>}

            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm" className="max-md:min-h-[44px]"
                onClick={() => {
                  setDialogOpen(false)
                  setConfirmText('')
                  setError(null)
                }}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm" className="max-md:min-h-[44px]"
                disabled={confirmText !== confirmToken || deleting}
                onClick={handleDelete}
              >
                {isLocal
                  ? (deleting ? 'Signing out...' : 'Sign out')
                  : (deleting ? 'Deleting...' : 'Confirm Delete')}
              </Button>
            </div>
          </div>
        </div>
      )}
      {signOutCheck && (
        <SignOutDialog
          account={signOutCheck.account}
          changes={signOutCheck.changes}
          onLogout={signOutAndLeave}
          onClose={() => setSignOutCheck(null)}
        />
      )}
    </>
  )
}
