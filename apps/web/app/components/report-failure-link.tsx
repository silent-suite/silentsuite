import Link from 'next/link'
import { establishReportSelection } from '@/app/lib/sync-activity'
import type { ActivityDomain } from '@/app/lib/activity-log'
import { useTranslations } from 'next-intl'

export function ReportFailureLink({ reason, domains }: { reason: 'domain' | 'sync'; domains?: ActivityDomain[] }) {
  const t = useTranslations('SettingsReport')
  return (
    <Link prefetch={false} onClick={(event) => {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) establishReportSelection(reason, domains)
    }} href={'/settings/report?reason=' + reason + (reason === 'domain' && domains?.length ? '&domains=' + domains.join(',') : '')}
      className="inline-flex min-h-11 items-center rounded px-1 text-xs underline focus-visible:ring-2 focus-visible:ring-emerald-500">
      {t('sendReport')}
    </Link>
  )
}
