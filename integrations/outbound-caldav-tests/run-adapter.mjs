import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { verifyUpstream } from './upstream.mjs';

const [repository, sourceDirectory, origin] = process.argv.slice(2);
if (!/^https:\/\/127\.0\.0\.1:[0-9]+$/.test(origin ?? '')) {
  throw new Error('The fixture requires a TLS loopback origin');
}
await verifyUpstream(sourceDirectory);

const here = import.meta.dirname;
const upstreamLib = join(sourceDirectory, 'packages/lib');
const modules = createRequire(import.meta.url);
const directory = await mkdtemp(join(tmpdir(), 'dav-interop-'));
const compiled = join(directory, 'adapter.cjs');

try {
  await build({
    absWorkingDir: here,
    entryPoints: ['scenario.mjs'],
    outfile: compiled,
    bundle: true,
    format: 'cjs',
    sourcemap: 'inline',
    platform: 'node',
    target: 'node22',
    alias: {
      '@calcom/dayjs': join(sourceDirectory, 'packages/dayjs/index.ts'),
      '@calcom/lib/CalendarService': join(upstreamLib, 'CalendarService.ts'),
      '@calcom/lib/sanitizeCalendarObject': join(upstreamLib, 'sanitizeCalendarObject.ts'),
      '@silentsuite/core': resolve(repository, 'packages/core/src/index.ts'),
      'fixture:adapter': join(sourceDirectory, 'packages/app-store/caldavcalendar/lib/CalendarService.ts'),
      'fixture:crypto': join(upstreamLib, 'crypto.ts'),
      'fixture:publisher': resolve(repository, 'apps/web/app/lib/outbound-caldav/publisher.ts'),
      'fixture:control': resolve(repository, 'apps/web/app/lib/outbound-caldav/control.ts'),
      'fixture:approving-control': resolve(repository, 'apps/web/app/lib/outbound-caldav/approving-control.ts'),
      'fixture:projection': resolve(repository, 'apps/web/app/lib/outbound-caldav/projection.ts'),
    },
    plugins: [{
      name: 'fixture imports',
      setup(plugin) {
        plugin.onResolve({ filter: /^(\.\/CalEventParser|\.\/logger|@calcom\/prisma)$/ }, ({ path, importer }) => {
          if (importer !== join(upstreamLib, 'CalendarService.ts')) return;
          const name = path.split('/').at(-1);
          return { path: join(here, 'caldiy-plumbing', `${name}.mjs`) };
        });
        // Keep npm packages intact, including tsdav's transitive HTTP stack.
        // Resolve them from the isolated lock directory even for product sources.
        plugin.onResolve({ filter: /^(@msgpack\/msgpack|dayjs(\/.*)?|etebase|ical\.js|ics|temporal-polyfill|tsdav|uuid|zod)$/ }, ({ path }) => ({
          path: modules.resolve(path),
          external: true,
        }));
      },
    }],
  });
  const key = randomBytes(16).toString('hex');
  process.env.CALENDSO_ENCRYPTION_KEY = key;
  const { run } = modules(compiled);
  await run(origin, key);
} finally {
  await rm(directory, { recursive: true, force: true });
}
