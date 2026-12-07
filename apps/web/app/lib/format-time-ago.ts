/** Translates the relative-time fragments; the SharedSync messages in the app catalogs. */
export type TimeAgoTranslate = (
  key: 'timeAgoJustNow' | 'timeAgoSeconds' | 'timeAgoMinutes' | 'timeAgoHours' | 'timeAgoDays',
  values?: { count: number },
) => string

export function formatTimeAgo(date: Date, t: TimeAgoTranslate): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000)

  if (seconds < 5) return t('timeAgoJustNow')
  if (seconds < 60) return t('timeAgoSeconds', { count: seconds })

  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('timeAgoMinutes', { count: minutes })

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('timeAgoHours', { count: hours })

  const days = Math.floor(hours / 24)
  return t('timeAgoDays', { count: days })
}
