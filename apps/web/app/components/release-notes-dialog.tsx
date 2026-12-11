'use client'

import { useEffect } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { X } from 'lucide-react'
import { resolveLocale } from '@/i18n/locale'
import releaseNotes from '@/release-notes/current.json'
import { getAccountEpoch, isCurrentAccountEpoch } from '@/app/lib/account-epoch'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { DISPLAY_VERSION } from '@/app/lib/constants'
import { markSessionPopupShown } from '@/app/lib/session-popup'
import { usePreferencesStore } from '@/app/stores/use-preferences-store'
import { usePreferencesSyncStore } from '@/app/stores/use-preferences-sync-store'
import { showWarningToast } from '@/app/stores/use-toast-store'
import { ModalDialog } from './modal-dialog'

// A tab still running a previous release must not roll back a newer dismissal.
function hasSeenRelease(seen: string) {
  if (!seen) return false
  const [seenVersion = '', seenPrerelease] = seen.split('-')
  const [version = '', prerelease] = DISPLAY_VERSION.split('-')
  const compare = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })
  const order = compare(seenVersion, version)
  if (order !== 0) return order > 0
  return !seenPrerelease || (!!prerelease && compare(seenPrerelease, prerelease) >= 0)
}

export function ReleaseNotesDialog() {
  const seen = usePreferencesStore((state) => state.lastSeenReleaseNotes)
  const epoch = getAccountEpoch()
  const ready = usePreferencesSyncStore((state) => state.status === 'ready' && state.operationEpoch === epoch)

  if (isAndroidBundle || isDesktopBundle || !ready || hasSeenRelease(seen)) return null

  return <ReleaseNotesContent epoch={epoch} />
}

function ReleaseNotesContent({ epoch }: { epoch: number }) {
  const t = useTranslations('ReleaseNotes')
  const notes = releaseNotes[resolveLocale(useLocale())]
  // Take this page load's popup slot, so the feedback card does not follow these notes.
  useEffect(() => { markSessionPopupShown() }, [])

  function dismiss() {
    if (!isCurrentAccountEpoch(epoch) || hasSeenRelease(usePreferencesStore.getState().lastSeenReleaseNotes)) return
    usePreferencesStore.getState().markReleaseNotesSeen(DISPLAY_VERSION)
    const warn = () => {
      if (isCurrentAccountEpoch(epoch)) showWarningToast(t('syncFailed'))
    }
    // This warning replaces the generic save toasts, so a failure shows one message.
    void usePreferencesSyncStore.getState().pushNow({ suppressErrorToast: true }).then((saved) => {
      if (!saved) warn()
    }, warn)
  }

  return (
    <ModalDialog
      title={t('title', { version: DISPLAY_VERSION })}
      description={t('description')}
      onClose={dismiss}
      closeOnEscape
      closeOnBackdrop
      className="max-h-[90dvh] overflow-y-auto [&>h2]:pr-9"
    >
      <button
        type="button"
        aria-label={t('close')}
        onClick={dismiss}
        className="absolute right-3 top-3 rounded-lg p-2 text-[rgb(var(--muted))] hover:bg-[rgb(var(--background))]"
      >
        <X aria-hidden="true" className="h-5 w-5" />
      </button>
      <ul className="mt-4 list-disc space-y-2 pl-5 text-sm">
        {notes.changes.map((change) => <li key={change}>{change}</li>)}
      </ul>
      {notes.experimental.length > 0 && (
        <>
          <h3 className="mt-5 font-semibold">{t('experimental')}</h3>
          <ul className="mt-2 list-disc space-y-2 pl-5 text-sm">
            {notes.experimental.map(({ text, href }) => (
              <li key={href}>
                <div className="flex items-baseline justify-between gap-3">
                  {text}
                  <Link
                    href={href}
                    prefetch={false}
                    onClick={dismiss}
                    aria-label={`${t('turnOn')} ${text}`}
                    className="shrink-0 text-[rgb(var(--primary-text))] underline"
                  >
                    {t('turnOn')} <span aria-hidden="true">→</span>
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="mt-6 flex flex-wrap items-center justify-end gap-4 text-sm">
        <a
          href={`https://github.com/silentsuite-io/silentsuite/releases/tag/v${DISPLAY_VERSION}`}
          target="_blank"
          rel="noopener noreferrer"
          onClick={dismiss}
          className="text-[rgb(var(--primary-text))] underline"
        >
          {t('fullNotes')}
        </a>
        <button type="button" onClick={dismiss} className="rounded-lg bg-[rgb(var(--primary-strong))] px-4 py-2 font-medium text-white">
          {t('ok')}
        </button>
      </div>
    </ModalDialog>
  )
}
