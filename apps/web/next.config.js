const path = require('path')
const createNextIntlPlugin = require('next-intl/plugin')
const { default: withPWA, runtimeCaching: nextPwaRuntimeCaching } = require('@ducanh2912/next-pwa')
const { withSentryConfig } = require('@sentry/nextjs')
const { glitchtipSourceMapUpload } = require('./sentry-build-options')
const { withNextPwaDefaults } = require('./pwa-runtime-caching')
const { plainDecodeEntityPlugin } = require('./note-markdown-worker-webpack')

// The Android app bundles a static copy of the login and app pages (see
// android-bundle/README.md). That build has no server: no route handlers, no
// middleware, no cookie-read locale, no service worker and no error reporter.
// Without this variable nothing below changes for the hosted or self-hosted app.
const androidBundle = process.env.SILENTSUITE_ANDROID_BUNDLE === '1'
// The desktop app uses the same static export with its own sign-in flow.
const desktopBundle = process.env.SILENTSUITE_DESKTOP_BUNDLE === '1'
if (androidBundle && desktopBundle) throw new Error('choose one static bundle')
const staticBundle = androidBundle || desktopBundle

const withNextIntl = createNextIntlPlugin(staticBundle ? './i18n/request.android.ts' : './i18n/request.ts')
// `https:` lets users reach their own Etebase server on any host, port or base path.
// It also admits every other HTTPS origin, so these routes no longer deny analytics via CSP.
// `data:` covers libsodium fetching its embedded base64 WASM; the edge policy needs it too.
const hostedConnectSources = "connect-src 'self' https://api.silentsuite.io https://server.silentsuite.io wss://server.silentsuite.io https://*.sentry.io https: data:"
const signupConnectSources = `${hostedConnectSources} https://plausible.silentsuite.io https://api.stripe.com`
const subscriptionConnectSources = `${hostedConnectSources} https://plausible.silentsuite.io`

// Resolve etebase CJS entry — it's a dep of @silentsuite/core,
// not directly in apps/web's node_modules (pnpm strict isolation).
function resolveEtebase() {
  try {
    return require.resolve('etebase')
  } catch {
    // Fallback: resolve through @silentsuite/core's dependency tree
    const corePkg = require.resolve('@silentsuite/core/package.json')
    const coreDir = path.dirname(corePkg)
    return require.resolve('etebase', { paths: [coreDir] })
  }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: staticBundle ? 'export' : 'standalone',
  ...(staticBundle
    ? {
        // Only .tsx files are routes here, which leaves out app/api/**/route.ts
        // and middleware.ts; a static export cannot carry either.
        pageExtensions: ['tsx', 'jsx'],
        trailingSlash: true,
        images: { unoptimized: true },
        // A fixed ID keeps two builds of one commit byte-identical.
        generateBuildId: () => (androidBundle ? 'android-bundle' : 'desktop-bundle'),
      }
    : {}),
  // Both browser telemetry gates are inlined as literals, so a build without
  // them carries neither the error reporter nor the speed reporter.
  env: {
    NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN ?? '',
    NEXT_PUBLIC_WEB_VITALS_ENABLED: process.env.NEXT_PUBLIC_WEB_VITALS_ENABLED === 'true' ? 'true' : 'false',
    NEXT_PUBLIC_ANDROID_BUNDLE: androidBundle ? 'true' : 'false',
    NEXT_PUBLIC_DESKTOP_BUNDLE: desktopBundle ? 'true' : 'false',
  },
  eslint: {
    // ESLint runs as a separate CI step; skip during builds
    ignoreDuringBuilds: true,
  },
  transpilePackages: ['@silentsuite/ui', '@silentsuite/core'],
  async headers() {
    // The app shells set their own policy on bundled responses.
    if (staticBundle) return []
    if (process.env.NEXT_PUBLIC_SELF_HOSTED === 'true') return []
    return [
      {
        source: '/signup/:path*',
        headers: [{ key: 'Content-Security-Policy', value: signupConnectSources }],
      },
      ...['/calendar/:path*', '/contacts/:path*', '/tasks/:path*', '/notes/:path*', '/settings/:path*'].map((source) => ({
        source,
        headers: [{ key: 'Content-Security-Policy', value: hostedConnectSources }],
      })),
      {
        source: '/settings/subscription',
        headers: [{ key: 'Content-Security-Policy', value: subscriptionConnectSources }],
      },
    ]
  },
  webpack: (config, { webpack, isServer }) => {
    config.resolve.extensionAlias = {
      '.js': ['.ts', '.tsx', '.js'],
    }
    config.resolve.alias = {
      ...config.resolve.alias,
      etebase: resolveEtebase(),
      ...(staticBundle ? { '@sentry/nextjs$': path.join(__dirname, 'android-bundle', 'sentry-stub.js') } : {}),
      ...(androidBundle ? {
        // Next resolves tsconfig paths before webpack applies these aliases.
        [path.join(__dirname, 'app/(app)/notes/NoteContactLinks') + '$']:
          path.join(__dirname, 'android-bundle', 'hidden-settings.tsx'),
        ...Object.fromEntries([
          'app/(app)/settings/account/birthdays-setting',
          'app/(app)/settings/account/change-login-email',
          'app/(app)/settings/account/language-setting',
          'app/(app)/settings/experimental/appearance-setting',
          'app/(app)/settings/experimental/browser-experiments',
          'app/(app)/settings/security/delete-account-section',
          'app/lib/outbound-caldav/mount',
          'app/lib/outbound-caldav/settings-entry',
          'app/lib/outbound-caldav/sharing-page',
        ].map(modulePath => [
          path.join(__dirname, modulePath) + '$',
          path.join(__dirname, 'android-bundle', 'hidden-settings.tsx'),
        ])),
      } : {}),
    }
    // The Notes preview's worker has no `document`; see the file.
    config.plugins.push(plainDecodeEntityPlugin(webpack))
    // MapLibre's worker file (app/components/contacts-map-engine.ts) is copied as is, under a name the
    // service worker's contacts map route matches and with a .js extension every app shell serves as JavaScript.
    config.module = {
      ...config.module,
      rules: [...(config.module?.rules ?? []), {
        test: /maplibre-gl-worker\.mjs$/,
        type: 'asset/resource',
        generator: { filename: 'static/chunks/contacts-map-worker.[contenthash].js' },
      }],
    }
    // MapLibre itself would otherwise land in an unnamed shared chunk that every install precaches.
    const cacheGroups = config.optimization?.splitChunks?.cacheGroups
    if (!isServer && cacheGroups) {
      cacheGroups.contactsMapLibrary = {
        test: /[\\/]node_modules[\\/]maplibre-gl[\\/]/,
        name: 'contacts-map-library',
        chunks: 'async',
        priority: 100,
        enforce: true,
      }
      // Its stylesheet goes in that chunk too; name it the same way so the service worker skips it on install.
      const cssExtract = config.plugins.find((plugin) => plugin?.constructor?.name === 'NextMiniCssExtractPlugin' || plugin?.constructor?.name === 'MiniCssExtractPlugin')
      const cssChunkFilename = cssExtract?.options?.chunkFilename
      if (typeof cssChunkFilename === 'string') {
        cssExtract.options.chunkFilename = (pathData) => (pathData.chunk?.name === 'contacts-map-library'
          ? 'static/css/contacts-map-library.[contenthash].css'
          : cssChunkFilename)
      }
    }
    if (androidBundle && isServer) {
      // Next discovers routes concurrently, then injects client entries in the
      // order it visits the server routes. Fix that order before either graph
      // is built: webpack resolves module ID collisions by traversal order.
      const getEntries = config.entry
      config.entry = async () => {
        const entries = await getEntries()
        return Object.fromEntries(Object.keys(entries).sort().map((name) => [name, entries[name]]))
      }
    }
    if (androidBundle && !isServer) config.plugins.push(require('./android-bundle/webpack-inventory.cjs'))
    return config
  },
}

const pwaConfig = withPWA({
  dest: 'public',
  disable: process.env.NODE_ENV === 'development' || staticBundle,
  register: true,
  skipWaiting: true,
  // A reload on reconnect would erase drafts the app keeps only in memory, such as
  // refused typing marked Not saved (#744). Only the offline fallback page reloads.
  reloadOnOnline: false,
  fallbacks: {
    document: '/offline',
  },
  // The start page "/" goes to the "app-shell" route in pwa-runtime-caching.js, which
  // has a network timeout. dynamicStartUrl would add next-pwa's start-URL route, with no
  // timeout, ahead of every other route; cacheStartUrl alone would add the start URL to the
  // precache list, which answers ahead of every runtime route.
  cacheStartUrl: false,
  dynamicStartUrl: false,
  // Our routes first, then next-pwa's defaults in their order, joined in
  // pwa-runtime-caching.js so three of next-pwa's caches refuse addresses with query values.
  extendDefaultRuntimeCaching: false,
  workboxOptions: {
    importScripts: ['/sw-cache-cleanup.js', '/notification-worker.js'],
    // next-pwa's own defaults (an explicit list replaces them), plus the contacts map data,
    // which is cached when first used instead of on install.
    exclude: [/\/_next\/static\/.*(?<!\.p)\.woff2/, /\.map$/, /^manifest.*\.js$/, /contacts-map-(?:countries|cities|outlines|engine|library|worker)\./],
    runtimeCaching: withNextPwaDefaults(nextPwaRuntimeCaching),
  },
})(withNextIntl(nextConfig))

module.exports = staticBundle ? pwaConfig : withSentryConfig(pwaConfig, {
  silent: true,
  // The build plugin sends no usage data of its own.
  telemetry: false,
  ...glitchtipSourceMapUpload(),
  webpack: {
    // Browser error reports only: no server, middleware or component wrapping.
    autoInstrumentServerFunctions: false,
    autoInstrumentMiddleware: false,
    autoInstrumentAppDirectory: false,
    treeshake: {
      removeDebugLogging: true,
      removeTracing: true,
      excludeReplayIframe: true,
      excludeReplayShadowDOM: true,
      excludeReplayCompressionWorker: true,
    },
  },
})
