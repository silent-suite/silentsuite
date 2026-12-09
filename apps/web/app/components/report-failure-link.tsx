import Link from 'next/link'
import { establishReportSelection } from '@/app/lib/sync-activity'
import type { ActivityDomain } from '@/app/lib/activity-log'
import { isAndroidBundle } from '@/app/lib/android-bundle'
import type { ReportLinkCode } from '@/app/lib/problem-report'
import { useTranslations } from 'next-intl'

type ReportFailureLinkProps =
  | { reason: 'domain' | 'sync'; domains?: ActivityDomain[]; code?: never; newTab?: never }
  /**
   * An error screen or a failed action: the report form opens with this code in its diagnostics.
   * `newTab` is for links beside unsaved input (a dialog or editor), so opening the form keeps the draft.
   */
  | { code: ReportLinkCode; newTab?: boolean; reason?: never; domains?: never }

export function reportFailureHref(props: ReportFailureLinkProps): string {
  if (props.code) return '/settings/report?code=' + props.code
  const { reason, domains } = props
  return '/settings/report?reason=' + reason + (reason === 'domain' && domains?.length ? '&domains=' + domains.join(',') : '')
}

/** "Report this problem". The Android app has its own report screen, so the link is never shown there. */
export function ReportFailureLink(props: ReportFailureLinkProps) {
  const t = useTranslations('SettingsReport')
  if (isAndroidBundle) return null
  return (
    <Link prefetch={false} onClick={(event) => {
      if (props.reason && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
        establishReportSelection(props.reason, props.domains)
      }
    }} href={reportFailureHref(props)}
      {...(props.newTab && { target: '_blank', rel: 'noopener noreferrer' })}
      className="inline-flex min-h-11 items-center rounded px-1 text-xs underline focus-visible:ring-2 focus-visible:ring-emerald-500">
      {t('sendReport')}
    </Link>
  )
}
