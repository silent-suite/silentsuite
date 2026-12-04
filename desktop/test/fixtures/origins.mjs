export { APP_ORIGIN } from '../../destinations.mjs'
export const WEB_ORIGIN = 'https://app.ss-fixture.test:8443'
export const HOSTED_SYNC = 'https://hosted.ss-fixture.test:8445'
export const SYNC_A = 'https://server.ss-fixture.test:8445'
export const SYNC_B = 'https://appliance.ss-fixture.test:8447'
export const BILLING = 'https://api.ss-fixture.test:8444'
export const BILLING_CROSS_SITE = 'https://api.other-fixture.test:8446'

// Used only on disposable runners or in a private local mount namespace.
export const HOSTS = [WEB_ORIGIN, HOSTED_SYNC, SYNC_A, SYNC_B, BILLING, BILLING_CROSS_SITE]
  .map(origin => new URL(origin).hostname)
