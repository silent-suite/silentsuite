import { getRequestConfig } from 'next-intl/server'
import { DEFAULT_LOCALE } from './locale'
import { getMessagesForLocale } from './messages'

// Static exports render in English. The bundle providers select the locale
// after hydration, when Android's document marker or desktop storage is available.
export default getRequestConfig(async () => ({
  locale: DEFAULT_LOCALE,
  messages: getMessagesForLocale(DEFAULT_LOCALE),
}))
