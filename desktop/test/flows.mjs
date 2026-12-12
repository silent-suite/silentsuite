import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { startFixtures } from './fixtures/start.mjs'
import { APP_ORIGIN, HOSTED_SYNC, SYNC_A } from './fixtures/origins.mjs'
import { captureExternal, externalOpens, FIXTURE_EMAIL, FIXTURE_PASSWORD, launch, lines, loadPlaywright, options, second, waitFor } from './lib.mjs'
import { memory, snapshot } from './session.mjs'

const { values: opt } = parseArgs({ options })
const work = path.resolve(opt.work)
mkdirSync(work)
const playwright = loadPlaywright(opt['node-modules'])
const fixtures = await startFixtures(opt)
const results = {}
const billing = () => lines(path.join(work, 'logs', 'billing.jsonl')).filter(entry => entry.method !== 'OPTIONS')
const sync = () => lines(path.join(work, 'logs', 'sync-a.jsonl'))
const summary = () => billing().filter(entry => entry.path === '/subscription/summary').length
const calendar = page => page.getByRole('button', { name: 'New event', exact: true }).filter({ visible: true }).first()
const calendarSearch = page => page.getByRole('textbox', { name: 'Search events' }).filter({ visible: true })
const login = page => page.getByRole('button', { name: 'Log in', exact: true })
const retry = page => page.getByRole('button', { name: 'Check again', exact: true })
const unfinished = page => page.getByText("Your account isn't finished", { exact: true })
const unavailable = page => page.getByText("Can't check your subscription right now", { exact: true })
const secondEmail = 'desktop-second@example.test'
const proofPath = '/api/v1/billing/status-proof/'
const whoamiPath = '/api/v1/authentication/whoami/'
const collectionPath = '/api/v1/collection/'

async function signIn(page, { email = FIXTURE_EMAIL, remember = true, selfHosted = false } = {}) {
  await page.getByLabel('Email address').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(FIXTURE_PASSWORD)
  if (selfHosted) {
    await page.getByText('Advanced Settings', { exact: true }).click()
    await page.locator('input[type=url]').fill(SYNC_A)
  } else {
    await page.getByRole('checkbox', { name: /Keep me signed in/ }).setChecked(remember)
  }
  await login(page).click()
}

async function event(page, title) {
  await calendar(page).click()
  // The default start follows the wall clock, so a late-evening run creates an event that
  // crosses midnight or lands in the next week. Use midday today in the app's own zone.
  const titleField = page.getByRole('textbox', { name: 'Event title' })
  const startDate = page.getByRole('textbox', { name: 'Start date' })
  const endDate = page.getByRole('textbox', { name: 'End date' })
  const startTime = page.getByRole('textbox', { name: 'Start time' })
  const endTime = page.getByRole('textbox', { name: 'End time' })
  const today = await page.evaluate(() => {
    const now = new Date()
    return { 2026: String(now.getFullYear()), '06': String(now.getMonth() + 1).padStart(2, '0'), '09': String(now.getDate()).padStart(2, '0') }
  })
  // The placeholder is 2026-06-09 in the user's date format; swap in today's parts in one pass.
  const day = (await startDate.getAttribute('placeholder')).replace(/2026|06|09/g, part => today[part])
  // The dialog moves focus to the title after it opens, which can redirect a fill in progress,
  // so fill the title last and retry until every field, times included, holds its value.
  await waitFor(async () => {
    await startDate.fill(day)
    await endDate.fill(day)
    await startTime.fill('12:00 PM')
    await endTime.fill('1:00 PM')
    await titleField.fill(title)
    return await startDate.inputValue() === day && await endDate.inputValue() === day &&
      await startTime.inputValue() === '12:00 PM' && await endTime.inputValue() === '1:00 PM' &&
      await titleField.inputValue() === title
  }, 'New event fields did not keep their values')
  await page.getByRole('button', { name: 'Done', exact: true }).click()
  await page.getByRole('dialog', { name: 'New event' }).waitFor({ state: 'hidden' })
}

async function signOut(page, { discardQueued = false } = {}) {
  await page.getByRole('button', { name: 'User menu' }).click()
  await page.getByRole('menuitem', { name: 'Log out' }).click()
  if (discardQueued) {
    const unsynced = page.getByRole('dialog', { name: 'Log out with changes on this device?' })
    await unsynced.locator('[aria-live="polite"]')
      .filter({ hasText: '1 change is only on this device. Logging out deletes it.' }).waitFor()
    await unsynced.getByRole('button', { name: 'Log out and delete', exact: true }).click()
    await page.getByRole('dialog', { name: 'Delete these changes?' })
      .getByRole('button', { name: 'Delete and log out', exact: true }).click()
  }
  await login(page).waitFor()
}

async function offlineMutations(page) {
  return page.evaluate(async () => {
    if (!(await indexedDB.databases()).some(db => db.name === 'silentsuite-offline-queue')) return []
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('silentsuite-offline-queue')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const db = request.result
        const entries = db.transaction('mutations').objectStore('mutations').getAll()
        entries.onerror = () => { db.close(); reject(entries.error) }
        entries.onsuccess = () => {
          db.close()
          resolve(entries.result.map(({ type, collectionType, accountFingerprint, content }) =>
            ({ type, collectionType, accountScoped: Boolean(accountFingerprint), hasContent: content !== undefined })))
        }
      }
    })
  })
}

async function scenario(name, run) {
  const report = results[name] = { passed: false }
  const userData = path.join(work, name, 'profile')
  let current
  async function close() {
    if (current) { await current.app.close(); current = undefined }
  }
  async function open() {
    await close()
    // Exercise native clicks in a visible window, just as a user would.
    current = await launch({ playwright, electronPath: opt.electron, bundle: opt.bundle, userData, home: opt.home,
      extraEnv: { SS_DESKTOP_HIDDEN: '0' } })
    assert.equal(await current.page.evaluate(() => location.origin), APP_ORIGIN)
    return current
  }

  fixtures.setBilling('active')
  fixtures.changePrincipal(false)
  const before = billing().length
  try {
    await run({ open, report })
    assert(billing().slice(before).every(entry => entry.method === 'POST' && entry.path === '/subscription/summary' &&
      entry.origin === APP_ORIGIN && entry.cookieNames.length === 0), 'Desktop used a cookie-based Billing route')
    report.passed = true
    console.log(name, 'passed')
  } catch (error) {
    report.error = error.message.replaceAll(FIXTURE_PASSWORD, '[fixture password]').slice(0, 1000)
    console.error(name, report.error)
    process.exitCode = 1
  } finally {
    await close()
    writeFileSync(path.join(work, 'flow-results.json'), JSON.stringify(results, null, 2))
  }
}

function assertUnadmitted(state) {
  assert(!state.localAdmission && !state.tabAdmission && !state.wrapped && !state.nonextractable &&
    !state.tabSession && state.cookies.length === 0)
}

try {
  assert(second(opt, 'signup', HOSTED_SYNC, FIXTURE_EMAIL).ok)
  assert(second(opt, 'signup', HOSTED_SYNC, secondEmail).ok)

  await scenario('remembered-degraded-logout', async ({ open, report }) => {
    const current = await open()
    report.loginMemory = await memory(current.app)
    const begin = sync().length
    await signIn(current.page)
    await calendar(current.page).waitFor()
    const before = await snapshot(current)
    assert(before.wrapped && before.nonextractable && before.localAdmission && !before.tabAdmission)
    assert.deepEqual(before.cookies, [])
    const requests = sync().slice(begin).filter(entry => entry.origin === APP_ORIGIN && entry.method !== 'OPTIONS')
    const whoami = requests.findIndex(entry => entry.path === whoamiPath && entry.authenticated)
    const proof = requests.findIndex(entry => entry.path === proofPath && entry.authenticated)
    assert(whoami >= 0 && proof > whoami)
    await delay(5000)
    report.calendarMemory = await memory(current.app)

    await captureExternal(current.app)
    await current.page.goto(APP_ORIGIN + '/settings/desktop/')
    await current.page.getByRole('link', { name: 'View latest release on GitHub' }).click()
    await waitFor(async () => (await externalOpens(current.app)).length === 1, 'Bridge release did not open in the browser')
    assert.deepEqual(await externalOpens(current.app), ['https://github.com/silentsuite-io/silentsuite/releases/latest'])

    fixtures.setBilling('unavailable')
    const restoring = summary()
    const restored = await open()
    await calendar(restored.page).waitFor()
    assert(summary() > restoring)
    await event(restored.page, 'Fixture event while Billing is unavailable')
    await waitFor(() => second(opt, 'find', HOSTED_SYNC, FIXTURE_EMAIL, 'while Billing is unavailable').matches.length === 1,
      'Previously admitted account could not write with Billing down')

    const beforeLogout = sync().length
    await signOut(restored.page)
    await waitFor(async () => {
      const state = await snapshot(restored)
      return !state.wrapped && !state.nonextractable && !state.tabSession && !state.localAdmission && !state.tabAdmission
    }, 'Logout left a stored session or admission')
    await waitFor(() => sync().slice(beforeLogout).some(entry => entry.path === '/api/v1/authentication/logout/' && entry.method === 'POST'),
      'Logout did not reach the sync server')
    const reopened = await open()
    await login(reopened.page).waitFor()
    assertUnadmitted(await snapshot(reopened))
  })

  await scenario('temporary', async ({ open }) => {
    const current = await open()
    await signIn(current.page, { remember: false })
    await calendar(current.page).waitFor()
    const state = await snapshot(current)
    assert(state.tabSession && state.tabAdmission && !state.wrapped && !state.localAdmission)
    const reopened = await open()
    await login(reopened.page).waitFor()
    assertUnadmitted(await snapshot(reopened))
  })

  await scenario('desktop-language', async ({ open }) => {
    const { page } = await open()
    await signIn(page)
    await calendar(page).waitFor()
    await page.getByRole('link', { name: 'Settings', exact: true }).filter({ visible: true }).first().click()
    await page.getByRole('navigation', { name: 'Settings' }).filter({ visible: true }).first()
      .getByRole('link', { name: /^Language/ }).click()
    await page.waitForURL(/\/settings\/language\/?$/)

    await page.locator('html[lang="en"]').waitFor()
    const timeOrigin = await page.evaluate(() => performance.timeOrigin)
    await page.getByRole('group', { name: 'Language' }).getByRole('button', { name: 'Italiano' }).click()
    await page.locator('html[lang="it"]').waitFor()
    const italian = page.getByRole('group', { name: 'Lingua' }).getByRole('button', { name: 'Italiano' })
    assert.equal(await italian.getAttribute('aria-pressed'), 'true')
    assert.equal(await page.evaluate(() => performance.timeOrigin), timeOrigin)

    const restored = await open()
    await restored.page.locator('html[lang="it"]').waitFor()
    await restored.page.waitForURL(/\/calendar\/?$/)
    await restored.page.goto(APP_ORIGIN + '/settings/language/')
    const restoredGroup = restored.page.getByRole('group', { name: 'Lingua' })
    assert.equal(await restoredGroup.getByRole('button', { name: 'Italiano' }).getAttribute('aria-pressed'), 'true')
    const restoredTimeOrigin = await restored.page.evaluate(() => performance.timeOrigin)
    await restoredGroup.getByRole('button', { name: 'English' }).click()
    await restored.page.locator('html[lang="en"]').waitFor()
    const english = restored.page.getByRole('group', { name: 'Language' }).getByRole('button', { name: 'English' })
    assert.equal(await english.getAttribute('aria-pressed'), 'true')
    assert.equal(await restored.page.evaluate(() => performance.timeOrigin), restoredTimeOrigin)
  })

  for (const state of ['missing', 'incomplete', 'unavailable', 'gateway']) {
    await scenario('first-sign-in-' + state, async ({ open }) => {
      const current = await open()
      fixtures.setBilling(state)
      const before = sync().length
      await signIn(current.page)
      const pending = state === 'missing' || state === 'incomplete'
      await (pending ? unfinished(current.page) : unavailable(current.page)).waitFor()
      assertUnadmitted(await snapshot(current))
      assert.equal(await calendar(current.page).count(), 0)
      assert(!sync().slice(before).some(entry => entry.origin === APP_ORIGIN && entry.path.startsWith(collectionPath)),
        'An unadmitted session accessed synced collections')
      if (pending) {
        await captureExternal(current.app)
        await current.page.getByText('Finish in browser', { exact: true }).click()
        await waitFor(async () => (await externalOpens(current.app)).length === 1, 'Browser launch was absent')
        assert.deepEqual(await externalOpens(current.app), ['https://app.silentsuite.io/signup/'])
      }
      fixtures.setBilling('active')
      // The sync server permits one proof per principal per second.
      await delay(1100)
      await retry(current.page).click()
      await calendar(current.page).waitFor()
    })
  }

  for (const [state, writable] of [['immediateTrial', true], ['annualCardTrial', true], ['admin', true], ['trialEnded', false], ['expired', false]]) {
    await scenario(state, async ({ open }) => {
      fixtures.setBilling(state)
      const current = await open()
      await signIn(current.page)
      await calendarSearch(current.page).waitFor()
      assert.equal(new URL(current.page.url()).pathname.replace(/\/$/, ''), '/calendar')
      const session = await snapshot(current)
      assert(session.localAdmission)
      if (writable) {
        await event(current.page, 'Fixture edit ' + state)
        await waitFor(() => second(opt, 'find', HOSTED_SYNC, FIXTURE_EMAIL, 'Fixture edit ' + state).matches.length === 1,
          'Writable Billing state did not permit a synced edit')
      } else {
        await current.page.getByText('Your data is safe and read-only.', { exact: false }).waitFor()
        const button = calendar(current.page)
        const denied = await button.count() === 0 || !await button.isEnabled()
        assert(denied, 'Read-only account can invoke calendar write')
      }
    })
  }

  await scenario('restore-mismatched-principal', async ({ open }) => {
    const current = await open()
    await signIn(current.page)
    await calendar(current.page).waitFor()
    const begin = sync().length
    const before = summary()
    fixtures.changePrincipal(true)
    const restored = await open()
    await restored.page.getByText(/signed in to a different account/i).waitFor()
    assert.equal(await calendar(restored.page).count(), 0)
    assert.equal(summary(), before)
    assert(!sync().slice(begin).some(entry => entry.path.startsWith(collectionPath)))
  })

  await scenario('retry-after-and-coalescing', async ({ open }) => {
    const initial = summary()
    fixtures.setBilling('limited', 'active')
    const { page } = await open()
    await signIn(page)
    await unavailable(page).waitFor()
    assert.equal(summary(), initial + 1)
    if (await retry(page).isEnabled()) await retry(page).click()
    assert.equal(summary(), initial + 1, 'Retried before Retry-After')
    await delay(2100)
    // Trigger overlapping requests through the same user-facing entry point.
    await retry(page).evaluate(button => { button.click(); button.click() })
    await calendar(page).waitFor()
    assert.equal(summary(), initial + 2)
  })

  await scenario('expired-proof-retry', async ({ open }) => {
    const start = sync().length
    const initial = summary()
    fixtures.setBilling('expiredProof', 'active')
    const { page } = await open()
    await signIn(page)
    await calendar(page).waitFor()
    assert.equal(summary(), initial + 2)
    assert.equal(sync().slice(start).filter(entry => entry.path === proofPath && entry.method === 'POST').length, 2)
  })

  await scenario('switch-with-offline-queue', async ({ open }) => {
    const { page } = await open()
    await signIn(page)
    await calendar(page).waitFor()
    const title = 'Fixture event queued for deletion by the first account'
    await event(page, title)
    const firstAccountEvent = () => second(opt, 'find', HOSTED_SYNC, FIXTURE_EMAIL, title).matches
    await waitFor(() => firstAccountEvent().length === 1, 'First account did not sync the event')
    await calendarSearch(page).fill(title)
    await page.getByRole('button', { name: /Fixture event queued for deletion by the first account.*Fixture calendar/ }).click()
    // The production queue admits content-free deletes and refuses plaintext event creation.
    await page.context().setOffline(true)
    await page.getByRole('dialog', { name: 'Edit event' }).getByRole('button', { name: 'Delete event' }).click()
    await waitFor(async () => (await offlineMutations(page)).length > 0, 'Offline delete did not enter the queue')
    assert.deepEqual(await offlineMutations(page), [{ type: 'delete', collectionType: 'calendar', accountScoped: true, hasContent: false }])
    await signOut(page, { discardQueued: true })
    await page.context().setOffline(false)
    await signIn(page, { email: secondEmail })
    await calendar(page).waitFor()
    assert.deepEqual(await offlineMutations(page), [])
    await event(page, 'Fixture event on the second account')
    await waitFor(() => second(opt, 'find', HOSTED_SYNC, secondEmail, 'Fixture event on the second account').matches.length === 1,
      'Second account did not sync')
    assert.deepEqual(second(opt, 'find', HOSTED_SYNC, secondEmail, title).matches, [])
    assert.deepEqual(firstAccountEvent(), [title])
    assert.equal(await page.getByText(title, { exact: true }).count(), 0)
  })

  await scenario('self-hosted-two-client', async ({ open }) => {
    const start = billing().length
    const { page } = await open()
    await signIn(page, { selfHosted: true })
    await calendar(page).waitFor()
    const original = 'Synthetic desktop event'
    const edited = 'Synthetic desktop event edited by second client'
    await event(page, original)
    assert.deepEqual(second(opt, 'find', SYNC_A, FIXTURE_EMAIL, original).matches, [original])
    assert(second(opt, 'edit', SYNC_A, FIXTURE_EMAIL, original, edited).ok)
    await page.reload()
    await page.getByRole('button', { name: edited }).filter({ visible: true }).waitFor()
    await calendarSearch(page).fill(edited)
    await page.getByRole('button', { name: /Synthetic desktop event edited by second client.*Fixture calendar/ }).waitFor()
    assert.equal(billing().length, start)
    await page.screenshot({ path: path.join(work, 'calendar.png'), animations: 'disabled' })
  })
} finally { await fixtures.stop() }
