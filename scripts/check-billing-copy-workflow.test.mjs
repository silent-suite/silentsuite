import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('public CI invokes the non-noop annual billing copy guard', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.scripts['check:billing-copy'], 'node --test scripts/check-billing-copy.test.mjs scripts/check-billing-copy-workflow.test.mjs && node scripts/check-billing-copy.mjs')
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.match(workflow, /pnpm run check:billing-copy/)
})

test('the web PR image enforces the root copy guard and covers its inputs', () => {
  const workflow = readFileSync(new URL('../.github/workflows/preview-web.yml', import.meta.url), 'utf8')
  const guard = workflow.indexOf('run: pnpm run check:billing-copy')
  const build = workflow.indexOf('uses: docker/build-push-action@')
  assert.ok(guard >= 0 && build > guard, 'the copy guard must run before the PR image build')
  for (const path of ['apps/web/**', 'packages/**', 'Dockerfile.web', 'pnpm-lock.yaml', 'package.json',
    'README.md', 'docs/**', 'apps/docs/**', 'android/**', 'scripts/check-billing-copy*.mjs', '.github/workflows/**']) {
    assert.ok(workflow.includes("      - '" + path + "'\n"), 'the PR image workflow must trigger on ' + path)
  }
})

test('the standalone Docs production workflow enforces the root guard', () => {
  const workflow = readFileSync(new URL('../.github/workflows/deploy-docs-standalone.yml', import.meta.url), 'utf8')
  assert.match(workflow, /pnpm run check:billing-copy/, 'deploy-docs-standalone.yml must run the root copy guard')
})

test('the standalone Web production workflow enforces the root guard before building the image', () => {
  const workflow = readFileSync(new URL('../.github/workflows/deploy-web-standalone.yml', import.meta.url), 'utf8')
  const guard = workflow.search(/run: "?pnpm run check:billing-copy"?\n/)
  const build = workflow.indexOf('uses: "docker/build-push-action@')
  assert.ok(guard >= 0, 'deploy-web-standalone.yml must run the root copy guard')
  assert.ok(build > guard, 'the copy guard must run before the production image build')
})

test('public CI workflows trigger only from main while protected release and manual paths remain available', () => {
  const root = new URL('../', import.meta.url)
  const workflows = new Map(
    ['ci.yml', 'ci-server.yml', 'build-android.yml', 'test-bridge-linux.yml', 'test-bridge-windows.yml']
      .map(name => [name, readFileSync(new URL(`.github/workflows/${name}`, root), 'utf8')]),
  )

  for (const [name, workflow] of workflows) {
    assert.match(workflow, /push:\n\s+branches: \[main\]/, `${name} push must target only main`)
    assert.match(workflow, /pull_request:\n\s+branches: \[main\]/, `${name} PRs must target only main`)
    assert.doesNotMatch(workflow, /branches: \[[^\]]*\bdev\b/, `${name} must not retain dev branch triggers`)
  }
  const android = workflows.get('build-android.yml')
  const controller = readFileSync(new URL('.github/workflows/release-controller.yml', root), 'utf8')
  const androidRelease = readFileSync(new URL('.github/workflows/release-android.yml', root), 'utf8')
  assert.doesNotMatch(android, /tags:\n\s+- 'v\*'/, 'untrusted Android CI must not load from a release tag')
  assert.match(controller, /repository_dispatch:\n\s+types: \[silentsuite_release\]/, 'the protected-main release controller must remain enabled')
  assert.match(controller, /android:\n[\s\S]*?uses: \.\/\.github\/workflows\/release-android\.yml/, 'the controller must invoke the Android release lane')
  assert.match(androidRelease, /workflow_call:/, 'the Android release lane must remain callable only through the controller')
  assert.match(android, /\n  workflow_dispatch:\n/, 'Android manual dispatch must remain enabled')
  for (const name of ['test-bridge-linux.yml', 'test-bridge-windows.yml']) {
    assert.match(workflows.get(name), /\n  workflow_dispatch:\n/, `${name} manual dispatch must remain enabled`)
  }
})

test('the annual billing guard inventories all production source and copy roots', () => {
  const source = readFileSync(new URL('./check-billing-copy.mjs', import.meta.url), 'utf8')
  for (const root of ['apps/web', 'apps/docs', 'docs', 'android/app/src', 'README.md', 'runbooks', 'scripts', '.github/workflows']) {
    assert.match(source, new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${root} must be part of the inventory`)
  }
  assert.match(source, /tests and fixtures are only/i)
  assert.match(source, /production-imports-excluded-test-module/)
  assert.match(source, /production-imports-prohibited-fixture/)
})
