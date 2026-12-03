import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// The Docs production workflow must keep its build-side guards.
const docsProductionWorkflows = ['deploy-docs-standalone.yml']

for (const name of docsProductionWorkflows) {
  test(`${name}: docs production workflow verifies both built and downloaded bytes`, async () => {
    const workflow = await readFile(`.github/workflows/${name}`, 'utf8')
    assert.equal((workflow.match(/verify-docs-analytics-build\.mjs/g) ?? []).length, 2)
    assert.match(workflow, /pnpm --filter @silentsuite\/docs exec vitepress build/)
    assert.match(workflow, /Upload admitted docs artifact[\s\S]*path: apps\/docs\/\.vitepress\/dist/)
  })
}

test('CI builds and verifies both docs analytics modes and tests Android distribution docs', async () => {
  const workflow = await readFile('.github/workflows/ci.yml', 'utf8')
  assert.match(workflow, /SILENTSUITE_HOSTED_DOCS_ANALYTICS=1 pnpm --filter @silentsuite\/docs exec vitepress build --outDir \.vitepress\/dist-hosted/)
  assert.match(workflow, /\n\s+pnpm --filter @silentsuite\/docs exec vitepress build --outDir \.vitepress\/dist-self/)
  assert.match(workflow, /verify-docs-analytics-build\.mjs --dir apps\/docs\/\.vitepress\/dist-hosted --mode enabled/)
  assert.match(workflow, /verify-docs-analytics-build\.mjs --dir apps\/docs\/\.vitepress\/dist-self --mode disabled/)
  const cacheRun = workflow.match(/- name: Verify docs Turbo analytics cache isolation\n\s+run: \|\n((?: {10}[^\n]+\n)+)/)?.[1]
  assert.deepEqual(cacheRun?.trim().split('\n').map(line => line.trim()).slice(1), [
    'SILENTSUITE_HOSTED_DOCS_ANALYTICS=1 pnpm run build:docs',
    'node scripts/verify-docs-analytics-build.mjs --dir apps/docs/.vitepress/dist --mode enabled',
    'pnpm run build:docs',
    'node scripts/verify-docs-analytics-build.mjs --dir apps/docs/.vitepress/dist --mode disabled',
    'SILENTSUITE_HOSTED_DOCS_ANALYTICS=1 pnpm run build:docs',
    'node scripts/verify-docs-analytics-build.mjs --dir apps/docs/.vitepress/dist --mode enabled',
  ])
  assert.match(workflow, /run: pnpm --filter @silentsuite\/docs test:android-distribution/)
})

test('production wrangler topology binds the relay Worker and ASSETS fallback', async () => {
  const config = await readFile('apps/docs/wrangler.jsonc', 'utf8')
  assert.match(config, /"main"\s*:\s*"worker\/index\.mts"/)
  assert.match(config, /"assets"\s*:\s*\{[\s\S]*"directory"\s*:\s*"\.vitepress\/dist"[\s\S]*"binding"\s*:\s*"ASSETS"/)
  assert.match(config, /"observability"\s*:\s*\{[\s\S]*"enabled"\s*:\s*false/)
})

test('production Worker source is the sole upstream boundary', async () => {
  const source = await readFile('apps/docs/worker/index.mts', 'utf8')
  assert.equal((source.match(/plausible\.silentsuite\.io/g) ?? []).length, 1)
  assert.match(source, /DOCS_PLAUSIBLE_ENDPOINT\s*=\s*'https:\/\/plausible\.silentsuite\.io\/api\/event'/)
})

test('hosted docs preview has no publisher workflow or Wrangler config', () => {
  assert.equal(existsSync('.github/workflows/preview-docs.yml'), false)
  assert.equal(existsSync('apps/docs/wrangler.preview.jsonc'), false)
})

for (const name of docsProductionWorkflows) {
  test(`${name}: production workflow runs public analytics checks before build and immediately before deploy`, async () => {
    const workflow = await readFile(`.github/workflows/${name}`, 'utf8')
    assert.equal((workflow.match(/pnpm run check:public-analytics/g) ?? []).length, 2)
    assert.match(workflow, /Verify public analytics and relay contract before build[\s\S]*pnpm run check:public-analytics/)
    const analyticsIndex = workflow.indexOf('name: Re-verify public analytics and relay topology immediately before deployment')
    const reauthorizationIndex = workflow.indexOf('name: Re-assert owner approval immediately before deployment')
    const deployIndex = workflow.indexOf('name: Deploy to production Worker')
    assert.ok(analyticsIndex >= 0)
    assert.ok(reauthorizationIndex > analyticsIndex)
    assert.equal(deployIndex, reauthorizationIndex + workflow.slice(reauthorizationIndex).indexOf('name: Deploy to production Worker'))
    assert.match(workflow.slice(reauthorizationIndex), /Re-assert owner approval immediately before deployment[\s\S]*Deploy to production Worker/)
  })

  test(`${name}: both deploy workflow setup-node actions use the exact immutable pin`, async () => {
    const workflow = await readFile(`.github/workflows/${name}`, 'utf8')
    assert.deepEqual(
      [...workflow.matchAll(/uses: actions\/setup-node@([0-9a-f]+)/g)].map((match) => match[1]),
      ['820762786026740c76f36085b0efc47a31fe5020', '820762786026740c76f36085b0efc47a31fe5020'],
    )
  })
}
