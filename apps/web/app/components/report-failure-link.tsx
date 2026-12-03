import Link from 'next/link'
import { useTranslations } from 'next-intl'

export function ReportFailureLink({ reason }: { reason: 'domain' | 'sync' }) {
  const t = useTranslations('SettingsReport')
  return (
    <Link prefetch={false} href={'/settings/report?reason=' + reason}
      className="inline-flex min-h-11 items-center rounded px-1 text-xs underline focus-visible:ring-2 focus-visible:ring-emerald-500">
      {t('sendReport')}
    </Link>
  )
}
