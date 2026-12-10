import type { MouseEvent } from 'react'
import Link from 'next/link'
import { establishReportSelection } from '@/app/lib/sync-activity'
import type { ActivityDomain } from '@/app/lib/activity-log'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import { isDesktopBundle } from '@/app/lib/desktop-bundle'
import { getSessionScope } from '@/app/lib/session-scope'
import type { ReportLinkCode } from '@/app/lib/problem-report'
import { useTranslations } from 'next-intl'

type ReportFailureLinkProps =
  | { reason: 'domain' | 'sync'; domains?: ActivityDomain[]; code?: never; newTab?: never; fullLoad?: never }
  /**
   * An error screen or a failed action: the report form opens with this code in its diagnostics.
   * `newTab` is for links beside unsaved input (a dialog or editor), so opening the form keeps the draft
   * where it can: see opensInNewTab. `fullLoad` is for the root crash screen: the app around it may be
   * broken, so the form opens with a full page load, like that screen's other links, not an in-app route change.
   */
  | { code: ReportLinkCode; newTab?: boolean; fullLoad?: boolean; reason?: never; domains?: never }

export function reportFailureHref(props: ReportFailureLinkProps): string {
  if (props.code) return '/settings/report?code=' + props.code
  const { reason, domains } = props
  return '/settings/report?reason=' + reason + (reason === 'domain' && domains?.length ? '&domains=' + domains.join(',') : '')
}

/**
 * A new tab is used only when the session is stored on this device ("Keep me signed in", or a
 * self-hosted server), so the new tab restores it. Without that the session lives only in this
 * tab's sessionStorage by design; another tab must unlock with the password, and a report sent
 * from that locked tab would describe it rather than the tab that failed. Copying the session
 * into the new tab (rel="opener") would undo that tab scoping, so the form opens in this tab
 * instead. The desktop app always opens it in place.
 */
export function opensInNewTab(): boolean {
  return !isDesktopBundle && getSessionScope() === 'device'
}

/** "Report this problem". The Android app has its own report screen, so the link is never shown there. */
export function ReportFailureLink(props: ReportFailureLinkProps) {
  const t = useTranslations('SettingsReport')
  if (isAndroidBundle) return null
  const linkProps = {
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      if (props.reason && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
        establishReportSelection(props.reason, props.domains)
      }
    },
    href: reportFailureHref(props),
    ...(props.newTab && opensInNewTab() && { target: '_blank', rel: 'noopener noreferrer' }),
    className: 'inline-flex min-h-11 items-center rounded px-1 text-xs underline focus-visible:ring-2 focus-visible:ring-emerald-500',
  }
  return props.fullLoad
    ? <a {...linkProps}>{t('sendReport')}</a>
    : <Link prefetch={false} {...linkProps}>{t('sendReport')}</Link>
}
